/**
 * Start staging before there is a pull request: the branch is queued, and the
 * label is added as soon as its PR is found.
 *
 * The queue lives in `state.json` (`State.stagingQueue`), so it survives a
 * restart of the extension or the host. Its rules:
 *
 * - One entry per repo and branch, whichever session asked: sessions on one
 *   branch share the PR, and it is labelled once.
 * - It is not tied to a loaded session. A branch no session is on keeps its
 *   entry, and so does an archived session's: the click asked for staging on
 *   that branch, and the host's session list may simply not hold it.
 * - An entry ends when the PR is found (labelled, already labelled, or a
 *   fork's, which can never have staging), when Stop cancels it, or after
 *   `QUEUE_MAX_MS` (7 days). Nothing else ends it: a failing `gh` keeps it.
 * - It stores the checkout's folder and machine. An archived session's
 *   worktree can be deleted; then the remembered ODI checkout
 *   (`State.repoDir` / `repoMachine`) is used. `gh` is given `--repo`, so any
 *   checkout folder of that machine will do.
 */

import * as git from "./git";
import type { ExtensionApi } from "./prifly-api";
import type { Pr } from "./staging";
import { findPr } from "./staging-gh";
import { checkoutOf } from "./support";

export const QUEUE_MAX_MS = 7 * 24 * 3600_000;

export type QueuedStaging = {
  repo: string;
  branch: string;
  cwd: string;
  machine: string | null;
  /** Epoch ms of the click. */
  queuedAt: number;
};

/** A saved entry, or null for anything else. */
export function parseQueued(raw: unknown): QueuedStaging | null {
  if (typeof raw !== "object" || raw === null) return null;
  const { repo, branch, cwd, machine, queuedAt } = raw as Record<string, unknown>;
  if (typeof repo !== "string" || typeof branch !== "string" || typeof cwd !== "string") {
    return null;
  }
  if (repo === "" || branch === "" || typeof queuedAt !== "number") return null;
  return {
    repo,
    branch,
    cwd,
    machine: typeof machine === "string" && machine !== "" ? machine : null,
    queuedAt,
  };
}

/** The parts of the extension's state the queue reads and writes. */
export type QueueState = {
  stagingQueue: QueuedStaging[];
  repoDir: string;
  repoMachine: string | null;
};

export type QueueHooks = {
  api: ExtensionApi;
  repo: string;
  state: QueueState;
  /** Write the state now, not at the next poll. */
  save: () => Promise<void>;
  now: () => number;
  /** How long between two looks for a PR, and after a failed one. */
  waitMs: number;
  failedMs: number;
  stopped: () => boolean;
  /** What a look found, for the chip. */
  seen: (branch: string, pr: Pr | null, cwd: string, machine: string | null) => void;
  /** Add the label; throws gh's message. */
  label: (branch: string, cwd: string, machine: string | null, pr: Pr) => Promise<void>;
  changed: () => void;
};

export class StagingQueue {
  private readonly hooks: QueueHooks;
  /** By branch: when it was last looked for, its last failure, the look under way. */
  private readonly tried = new Map<string, number>();
  private readonly errors = new Map<string, string>();
  private readonly looking = new Map<string, Promise<void>>();
  /** By branch, the label being added: whether it was. */
  private readonly labelling = new Map<string, Promise<boolean>>();

  constructor(hooks: QueueHooks) {
    this.hooks = hooks;
  }

  private find(branch: string): QueuedStaging | undefined {
    const { state, repo } = this.hooks;
    return state.stagingQueue.find((one) => one.repo === repo && one.branch === branch);
  }

  has(branch: string): boolean {
    return this.find(branch) !== undefined;
  }

  branches(): string[] {
    const { state, repo } = this.hooks;
    return state.stagingQueue.filter((one) => one.repo === repo).map((one) => one.branch);
  }

  error(branch: string): string | undefined {
    return this.errors.get(branch);
  }

  /** Queue the branch and save it; one already queued keeps its time. */
  async add(branch: string, cwd: string, machine: string | null): Promise<void> {
    const { state, repo, now, api, save, changed } = this.hooks;
    if (this.has(branch)) return;
    state.stagingQueue.push({ repo, branch, cwd, machine, queuedAt: now() });
    this.errors.delete(branch);
    this.tried.set(branch, now());
    api.log("staging_queued", { branch });
    changed();
    await save();
  }

  private async drop(item: QueuedStaging, why: string): Promise<void> {
    const { state, api, save } = this.hooks;
    if (!state.stagingQueue.includes(item)) return;
    state.stagingQueue = state.stagingQueue.filter((one) => one !== item);
    this.errors.delete(item.branch);
    this.tried.delete(item.branch);
    api.log("staging_unqueued", { branch: item.branch, why });
    await save();
  }

  /**
   * Stop on a queued chip. True when the label was being added as the reader
   * cancelled and did get on: the caller takes it off again.
   */
  async cancel(branch: string): Promise<boolean> {
    const item = this.find(branch);
    if (item === undefined) return false;
    const running = this.labelling.get(branch);
    await this.drop(item, "cancelled");
    this.hooks.changed();
    return running === undefined ? false : await running;
  }

  /** Look for the branch's PR once at a time, and label it when it is there. */
  settle(branch: string): Promise<void> {
    const running = this.looking.get(branch);
    if (running !== undefined) return running;
    const job = this.look(branch).finally(() => {
      this.looking.delete(branch);
    });
    this.looking.set(branch, job);
    return job;
  }

  settleIfDue(branch: string): Promise<void> {
    const at = this.tried.get(branch);
    const wait = this.errors.has(branch) ? this.hooks.failedMs : this.hooks.waitMs;
    if (at !== undefined && this.hooks.now() - at < wait) return Promise.resolve();
    return this.settle(branch);
  }

  async settleDue(): Promise<void> {
    await Promise.all(this.branches().map((branch) => this.settleIfDue(branch)));
  }

  /** The entry's own folder, or the remembered ODI checkout when that folder is gone. */
  private async folderOf(item: QueuedStaging): Promise<{ cwd: string; machine: string | null }> {
    const { repoDir, repoMachine } = this.hooks.state;
    if (repoDir === "" || (await git.topLevel(item.cwd, item.machine)) !== null) return item;
    return { cwd: checkoutOf(repoDir), machine: repoMachine };
  }

  private async look(branch: string): Promise<void> {
    const item = this.find(branch);
    if (item === undefined || this.hooks.stopped()) return;
    const { api, now, changed } = this.hooks;
    try {
      if (now() - item.queuedAt >= QUEUE_MAX_MS) await this.drop(item, "expired");
      else await this.labelWhenThere(item);
    } catch (caught) {
      const message = caught instanceof Error ? caught.message : String(caught);
      api.log("staging_queue_failed", { branch, message });
      if (this.find(branch) === item) this.errors.set(branch, message.split("\n")[0] ?? "");
    } finally {
      changed();
    }
  }

  private async labelWhenThere(item: QueuedStaging): Promise<void> {
    const { repo, now } = this.hooks;
    const { branch } = item;
    this.tried.set(branch, now());
    const { cwd, machine } = await this.folderOf(item);
    const pr = await findPr(repo, branch, cwd, machine);
    // Cancelled (or queued anew) while gh was asked: this answer labels nothing.
    if (this.hooks.stopped() || this.find(branch) !== item) return;
    this.errors.delete(branch);
    this.hooks.seen(branch, pr, cwd, machine);
    if (pr === null) return;
    if (!pr.fork && !pr.labeled) await this.addLabel(branch, cwd, machine, pr);
    await this.drop(item, pr.fork ? "fork" : "labelled");
  }

  private async addLabel(
    branch: string,
    cwd: string,
    machine: string | null,
    pr: Pr,
  ): Promise<void> {
    const adding = this.hooks.label(branch, cwd, machine, pr);
    this.labelling.set(
      branch,
      adding.then(
        () => true,
        () => false,
      ),
    );
    try {
      await adding;
    } finally {
      this.labelling.delete(branch);
    }
  }
}
