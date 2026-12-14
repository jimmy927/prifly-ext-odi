/**
 * What a click on Start (and on Stop while queued) does. It always reads the
 * PR live: with one, it is labelled at once; without one, the reader is asked
 * whether to create it (`staging-create.ts`) or to queue the branch until it
 * appears (`staging-queue.ts`). One start per branch runs at a time, so two
 * sessions on a branch get one card and one label.
 */

import type { ExtensionApi } from "./prifly-api";
import { cannotQueue, LABEL, type Pr } from "./staging";
import { askCreate, create, type Plan, planPr, push } from "./staging-create";
import { failure, findPr, type Ran } from "./staging-gh";
import type { StagingQueue } from "./staging-queue";

export type Row = { id: string; cwd: string; machine: string | null };

export type StarterHooks = {
  api: ExtensionApi;
  repo: string;
  queue: StagingQueue;
  stopped: () => boolean;
  changed: () => void;
  /** Add or remove the label on the PR as just read; returns what to say. */
  apply: (branch: string, row: Row, pr: Pr, starting: boolean) => Promise<string>;
  /** Queue the branch and set the timer. */
  wait: (branch: string, row: Row) => Promise<void>;
};

/** gh's exit code from `git.shell` when it outlasted its time: the command may still be going. */
const TIMED_OUT = 124;

export class Starter {
  private readonly hooks: StarterHooks;
  private readonly starting = new Set<string>();
  /** Branches whose PR is being pushed and created now. */
  private readonly creating = new Set<string>();
  /** Stopped while their PR was being created: no queue afterwards. */
  private readonly cancelled = new Set<string>();

  constructor(hooks: StarterHooks) {
    this.hooks = hooks;
  }

  isCreating(branch: string): boolean {
    return this.creating.has(branch);
  }

  async start(branch: string | null, row: Row): Promise<string> {
    const reason = cannotQueue(branch);
    if (branch === null || reason !== null) throw new Error(reason ?? "No branch.");
    const { queue } = this.hooks;
    // The PR is on its way: wait for it, and ask nothing.
    if (this.creating.has(branch)) {
      this.cancelled.delete(branch);
      await this.hooks.wait(branch, row);
      return `A PR for ${branch} is being created: staging is queued.`;
    }
    if (queue.has(branch)) {
      await queue.settle(branch);
      return this.outcome(branch);
    }
    if (this.starting.has(branch)) return `Staging is already being started for ${branch}.`;
    this.starting.add(branch);
    try {
      return await this.live(branch, row);
    } finally {
      this.starting.delete(branch);
    }
  }

  /** Stop on a queued branch: the queue goes, and a label that got on meanwhile comes off. */
  async cancel(branch: string, row: Row): Promise<string> {
    const { queue, repo, apply } = this.hooks;
    if (this.creating.has(branch)) this.cancelled.add(branch);
    if (await queue.cancel(branch)) {
      const pr = await findPr(repo, branch, row.cwd, row.machine);
      if (pr !== null) return apply(branch, row, pr, false);
    }
    return `Cancelled the queued staging for ${branch}.`;
  }

  /** What became of a queued branch that was just looked for. */
  private outcome(branch: string): string {
    const { queue } = this.hooks;
    if (!queue.has(branch)) return `Staging is no longer queued for ${branch}: see the chip.`;
    const error = queue.error(branch);
    if (error !== undefined) throw new Error(error);
    return `No PR for ${branch} yet: staging stays queued.`;
  }

  private async live(branch: string, row: Row): Promise<string> {
    const { api, repo, apply, wait, stopped } = this.hooks;
    const pr = await findPr(repo, branch, row.cwd, row.machine);
    if (pr !== null) return apply(branch, row, pr, true);
    const { plan, base } = await planPr(repo, branch, row.cwd, row.machine);
    if (plan === null) {
      return `Branch ${branch} has no commits beyond ${base}, so there is nothing to make a PR of. Nothing was queued.`;
    }
    const choice = await askCreate(api, row.id, plan);
    if (choice === null || stopped()) return "Nothing was created or queued.";
    if (choice === "wait") {
      await wait(branch, row);
      return `Staging queued: the label "${LABEL}" is added when a PR for ${branch} is found.`;
    }
    // Opened while the card was up (by the session, say): label that one.
    const opened = await findPr(repo, branch, row.cwd, row.machine);
    if (opened !== null) return apply(branch, row, opened, true);
    return this.open(branch, row, plan);
  }

  /** Push, create, queue: the queue then labels the new PR, once. */
  private async open(branch: string, row: Row, plan: Plan): Promise<string> {
    const { api, queue, wait, changed } = this.hooks;
    this.creating.add(branch);
    this.cancelled.delete(branch);
    changed();
    try {
      await push(plan).catch((caught: unknown) => this.give(branch, caught));
      const ran = await create(plan);
      if (ran.code !== 0) await this.failed(branch, row, ran);
      api.log("staging_pr_created", { branch });
      if (this.cancelled.has(branch)) return `Created the PR for ${branch}. Staging was cancelled.`;
      await wait(branch, row);
    } finally {
      this.creating.delete(branch);
      changed();
    }
    await queue.settle(branch);
    if (queue.has(branch)) {
      return `Created the PR for ${branch}. The label is added as soon as GitHub lists it.`;
    }
    return `Created the PR for ${branch} and added the label "${LABEL}".`;
  }

  /** Nothing was created: a queue another click made while it ran goes too. */
  private async give(branch: string, caught: unknown): Promise<never> {
    await this.hooks.queue.cancel(branch);
    throw caught;
  }

  /**
   * `gh pr create` said no. Returns when the PR is there after all; else
   * throws, with the branch queued only when the PR may exist.
   */
  private async failed(branch: string, row: Row, ran: Ran): Promise<void> {
    const { repo, wait } = this.hooks;
    const said = failure(ran);
    if (/already exists/i.test(said)) return;
    let found: Pr | null = null;
    let unknown = ran.code === TIMED_OUT;
    try {
      found = await findPr(repo, branch, row.cwd, row.machine);
    } catch {
      unknown = true;
    }
    if (found !== null) return;
    if (!unknown) await this.give(branch, new Error(said));
    await wait(branch, row);
    throw new Error(`${said}\nThe PR may exist, so staging stays queued for ${branch}.`);
  }
}
