/**
 * The Staging chip's I/O: the PR through the reader's `gh` on the checkout's
 * machine, the environment's healthcheck from this host, a cache per branch,
 * and one timer that re-reads what is starting or being removed, looks for the
 * PR of each queued branch (`staging-queue.ts`) and wakes the sessions snoozed
 * until staging is up (`staging-snooze.ts`).
 *
 * GitHub is read beside the deploy poll, never in it: a slow or failing `gh`
 * only leaves the chip as it was (or shows the error on the chip).
 */

import * as git from "./git";
import { openUrl } from "./open-url";
import type { Decoration, ExtensionApi, LaunchItem } from "./prifly-api";
import {
  healthUrl,
  isStagingKey,
  LABEL,
  OPEN_PR,
  type Pr,
  SNOOZE,
  START,
  STOP,
  type StagingState,
  sessionOfStagingKey,
  stagingChip,
  stagingState,
  stagingUrl,
} from "./staging";
import { findPr, setLabel } from "./staging-gh";
import { type QueueState, StagingQueue } from "./staging-queue";
import { type Look, type SnoozeState, StagingSnoozes } from "./staging-snooze";
import { type Row, Starter } from "./staging-start";

export type { Row };

/** How long a branch's state is trusted: settled, in transition (starting, removing), and after a gh failure. */
export const TTL = { settled: 5 * 60_000, transient: 30_000, failed: 60_000 } as const;

const HEALTH_TIMEOUT_MS = 10_000;

type Entry = {
  pr: Pr | null;
  healthSha: string | null;
  at: number;
  /** gh's first line when the PR could not be read. */
  error: string | undefined;
  /** The reader just took the label off: shown until the next read. */
  removing: boolean;
  cwd: string;
  machine: string | null;
};

export type StagingDeps = {
  api: ExtensionApi;
  /** "artemisrec/odi". */
  repo: string;
  /** The chips changed: show them. */
  onChange: () => void;
  /** Where the queued branches and the snoozes are kept, and how to write it at once. */
  state: QueueState & SnoozeState;
  save: () => Promise<void>;
  fetcher?: typeof fetch;
  now?: () => number;
  /** How long a transition waits for its next read; tests shorten it. */
  transientMs?: number;
};

export type Staging = {
  chip(sessionId: string): Decoration;
  refresh(rows: Row[]): Promise<void>;
  /** Whether a chip key is a Staging chip's. */
  owns(key: string): boolean;
  /** A click on a chip's menu item, by the chip's key. */
  action(key: string, actionId: string): Promise<string | undefined>;
  /** The chip, whole, for a click on it, by its key. */
  item(key: string): LaunchItem;
  dispose(): void;
};

const firstLine = (text: string): string => text.trim().split("\n")[0] ?? "";

/** The environment's commit: 200 and an `x-app-version`; anything else (Traefik's 404, a timeout) is null. */
export async function readHealth(
  url: string,
  fetcher: typeof fetch = fetch,
): Promise<string | null> {
  try {
    const response = await fetcher(url, {
      redirect: "manual",
      signal: AbortSignal.timeout(HEALTH_TIMEOUT_MS),
    });
    const sha = response.headers.get("x-app-version");
    return response.status === 200 && sha !== null && sha !== "" ? sha : null;
  } catch {
    return null;
  }
}

const keyOf = (branch: string | null): string => branch ?? "";

class Reader implements Staging {
  private readonly fetcher: typeof fetch;
  private readonly now: () => number;
  private readonly transientMs: number;
  private readonly deps: StagingDeps;
  /** By branch: sessions on one branch share a PR. "" is no branch (detached). */
  private readonly entries = new Map<string, Entry>();
  private readonly branches = new Map<string, string | null>();
  private readonly reading = new Map<string, Promise<void>>();
  /** Sessions whose branch git could not name: their chip says why. */
  private readonly branchErrors = new Map<string, string>();
  /** By branch, how many times the label was toggled: a read that began before the latest toggle is dropped. */
  private readonly toggles = new Map<string, number>();
  private rows: Row[] = [];
  private timer: ReturnType<typeof setTimeout> | undefined;
  private stopped = false;
  private readonly queue: StagingQueue;
  private readonly starter: Starter;
  private readonly snoozes: StagingSnoozes;

  constructor(deps: StagingDeps) {
    this.deps = deps;
    this.fetcher = deps.fetcher ?? fetch;
    this.now = deps.now ?? Date.now;
    this.transientMs = deps.transientMs ?? TTL.transient;
    const { api, repo, state, save } = deps;
    this.queue = new StagingQueue({
      api,
      repo,
      state,
      save,
      now: this.now,
      waitMs: this.transientMs,
      failedMs: TTL.failed,
      stopped: () => this.stopped,
      seen: (branch, pr, cwd, machine) => this.seen(branch, pr, cwd, machine),
      label: (branch, cwd, machine, pr) => this.edit(branch, cwd, machine, pr, true),
      changed: () => this.changed(),
    });
    this.starter = new Starter({
      api,
      repo,
      queue: this.queue,
      stopped: () => this.stopped,
      changed: () => this.changed(),
      apply: (branch, row, pr, starting) => this.apply(branch, row, pr, starting),
      wait: async (branch, row) => {
        await this.queue.add(branch, row.cwd, row.machine);
        this.schedule();
      },
    });
    this.snoozes = new StagingSnoozes({
      api,
      repo,
      state,
      save,
      now: this.now,
      waitMs: this.transientMs,
      stopped: () => this.stopped,
      look: (branch, cwd, machine) => this.look(branch, cwd, machine),
    });
    // A queue or a snooze saved before a restart is looked for even if no poll ever succeeds.
    this.schedule();
  }

  private changed(): void {
    if (!this.stopped) this.deps.onChange();
  }

  private stateOf(entry: Entry): StagingState {
    return stagingState({ pr: entry.pr, healthSha: entry.healthSha, removing: entry.removing });
  }

  private transient(entry: Entry): boolean {
    if (entry.error !== undefined) return false;
    const state = this.stateOf(entry);
    return state === "starting" || state === "removing";
  }

  private due(entry: Entry | undefined): boolean {
    if (entry === undefined) return true;
    let ttl: number = TTL.settled;
    if (entry.error !== undefined) ttl = TTL.failed;
    else if (this.transient(entry)) ttl = this.transientMs;
    return this.now() - entry.at >= ttl;
  }

  private async read(branch: string | null, cwd: string, machine: string | null): Promise<Entry> {
    const base = { at: this.now(), removing: false, cwd, machine, error: undefined };
    // Master and a detached HEAD have no PR of their own: gh is not asked.
    if (branch === null || branch === "master" || branch === "main") {
      return { ...base, pr: null, healthSha: null };
    }
    const pr = await findPr(this.deps.repo, branch, cwd, machine);
    const answers = pr !== null && !pr.fork;
    const healthSha = answers ? await readHealth(healthUrl(pr.number), this.fetcher) : null;
    return { ...base, pr, healthSha };
  }

  /** Read a branch once at a time; a failure becomes the chip's note and a log line. */
  private load(branch: string | null, cwd: string, machine: string | null): Promise<void> {
    const key = keyOf(branch);
    const running = this.reading.get(key);
    if (running !== undefined) return running;
    const began = this.toggles.get(key) ?? 0;
    const stale = (): boolean => (this.toggles.get(key) ?? 0) !== began;
    const job = this.read(branch, cwd, machine)
      .then((entry) => {
        if (!stale()) this.entries.set(key, entry);
      })
      .catch((caught: unknown) => {
        const message = caught instanceof Error ? caught.message : String(caught);
        this.deps.api.log("staging_read_failed", { branch, message });
        if (stale()) return;
        this.entries.set(key, {
          pr: null,
          healthSha: null,
          at: this.now(),
          error: firstLine(message),
          removing: false,
          cwd,
          machine,
        });
      })
      .finally(() => {
        this.reading.delete(key);
      });
    this.reading.set(key, job);
    return job;
  }

  /** A branch as of now for a snooze: the last read while it is fresh, else a new one. */
  private async look(branch: string, cwd: string, machine: string | null): Promise<Look> {
    const known = this.entries.get(branch);
    const fresh = known !== undefined && this.now() - known.at < this.transientMs;
    if (!fresh) await this.load(branch, cwd, machine);
    return this.entries.get(branch) ?? { pr: null, healthSha: null, error: "not read yet" };
  }

  /** One timer for the whole extension, set only while some branch is starting, being removed or queued, or a session sleeps on one. */
  private schedule(): void {
    if (this.stopped || this.timer !== undefined) return;
    const transient = [...this.entries.values()].some((entry) => this.transient(entry));
    if (!transient && this.queue.branches().length === 0 && !this.snoozes.any()) return;
    this.timer = setTimeout(() => {
      this.timer = undefined;
      void this.rereadTransient();
    }, this.transientMs);
  }

  private async rereadTransient(): Promise<void> {
    const jobs: Promise<void>[] = [this.queue.settleDue()];
    for (const [key, entry] of this.entries) {
      if (this.transient(entry) && this.due(entry)) {
        jobs.push(this.load(key === "" ? null : key, entry.cwd, entry.machine));
      }
    }
    await Promise.all(jobs);
    // After the reads above, so a snooze goes by them and asks for none of its own.
    await this.snoozes.settle();
    if (this.stopped) return;
    this.deps.onChange();
    this.schedule();
  }

  private note(sessionId: string, note: string, checkedAt: number): Decoration {
    return stagingChip({ sessionId, state: "no-pr", pr: null, healthSha: null, checkedAt, note });
  }

  chip(sessionId: string): Decoration {
    const branchError = this.branchErrors.get(sessionId);
    if (branchError !== undefined) return this.note(sessionId, branchError, this.now());
    const branch = this.branches.get(sessionId);
    const entry = branch === undefined ? undefined : this.entries.get(keyOf(branch));
    const waiting = this.waitingState(branch);
    if (waiting !== null && branch !== undefined && branch !== null) {
      return stagingChip({
        sessionId,
        state: waiting,
        branch,
        pr: entry?.pr ?? null,
        healthSha: null,
        checkedAt: this.now(),
        error: this.queue.error(branch),
      });
    }
    if (branch === undefined || entry === undefined) {
      return this.note(sessionId, "Reading the pull request…", this.now());
    }
    if (entry.error !== undefined) return this.note(sessionId, entry.error, entry.at);
    return stagingChip({
      sessionId,
      state: this.stateOf(entry),
      branch,
      pr: entry.pr,
      healthSha: entry.healthSha,
      checkedAt: entry.at,
    });
  }

  /** The reader's own waiting on a branch, which outranks what was last read of its PR. */
  private waitingState(branch: string | null | undefined): "queued" | "creating" | null {
    if (branch === undefined || branch === null) return null;
    if (this.queue.has(branch)) return "queued";
    return this.starter.isCreating(branch) ? "creating" : null;
  }

  private async refreshRow(row: Row): Promise<void> {
    let branch: string | null;
    try {
      branch = await git.branchName(row.cwd, row.machine);
      this.branchErrors.delete(row.id);
    } catch (caught) {
      // Not a detached HEAD: git could not be asked, and the chip says so.
      const message = caught instanceof Error ? caught.message : String(caught);
      this.deps.api.log("staging_branch_failed", { session: row.id, message });
      this.branchErrors.set(row.id, firstLine(message));
      this.branches.set(row.id, null);
      return;
    }
    this.branches.set(row.id, branch);
    if (branch !== null && this.queue.has(branch)) {
      // Queued shows as soon as the branch is known, not after gh answers.
      this.changed();
      await this.queue.settleIfDue(branch);
      return;
    }
    if (this.due(this.entries.get(keyOf(branch)))) await this.load(branch, row.cwd, row.machine);
  }

  async refresh(next: Row[]): Promise<void> {
    this.rows = next;
    await Promise.all(next.map((row) => this.refreshRow(row)));
    // A branch no session is on any more is forgotten.
    const wanted = new Set(next.map((row) => keyOf(this.branches.get(row.id) ?? null)));
    for (const key of [...this.entries.keys()]) if (!wanted.has(key)) this.entries.delete(key);
    for (const key of [...this.toggles.keys()]) if (!wanted.has(key)) this.toggles.delete(key);
    const ids = new Set(next.map((row) => row.id));
    for (const id of [...this.branchErrors.keys()]) if (!ids.has(id)) this.branchErrors.delete(id);
    for (const id of [...this.branches.keys()]) if (!ids.has(id)) this.branches.delete(id);
    if (!this.stopped) this.deps.onChange();
    this.schedule();
  }

  owns(key: string): boolean {
    return isStagingKey(key);
  }

  async action(key: string, actionId: string): Promise<string | undefined> {
    const sessionId = sessionOfStagingKey(key);
    const branch = this.branches.get(sessionId);
    const row = this.rows.find((one) => one.id === sessionId);
    if (branch === undefined || row === undefined) {
      throw new Error("The pull request has not been read yet.");
    }
    if (actionId === OPEN_PR) return this.openPr(this.entries.get(keyOf(branch)));
    if (actionId === START) return this.starter.start(branch, row);
    if (actionId === SNOOZE) return this.snooze(branch, row);
    if (actionId !== STOP) throw new Error(`Nothing to do for ${actionId}`);
    if (branch !== null && this.queue.has(branch)) return this.starter.cancel(branch, row);
    if (branch === null) throw new Error("There is no open PR for this branch.");
    return this.stop(branch, row);
  }

  /** Snooze on what staging does now, not on what the chip last saw of it. */
  private async snooze(branch: string | null, row: Row): Promise<string> {
    if (branch === null) throw new Error("There is no open PR for this branch.");
    await this.load(branch, row.cwd, row.machine);
    this.changed();
    const entry = this.entries.get(branch);
    if (entry?.error !== undefined) throw new Error(entry.error);
    const pr = entry?.pr ?? null;
    if (entry === undefined || pr === null) throw new Error(`No open PR for ${branch}.`);
    const state = this.stateOf(entry);
    if (state === "live") return `Staging is already up: ${stagingUrl(pr.number)}`;
    if (state !== "starting") throw new Error(`Staging for PR #${pr.number} is not starting.`);
    const said = await this.snoozes.add(row.id, branch, row.cwd, row.machine, pr);
    this.schedule();
    return said;
  }

  private async openPr(entry: Entry | undefined): Promise<string> {
    if (!entry?.pr) throw new Error("There is no open PR for this branch.");
    const opened = await openUrl(this.deps.api, entry.pr.url);
    return opened ? `Opened ${entry.pr.url}` : `Could not open ${entry.pr.url}`;
  }

  /** Stop on a PR's chip, read live: the label comes off. */
  private async stop(branch: string, row: Row): Promise<string> {
    const pr = await findPr(this.deps.repo, branch, row.cwd, row.machine);
    if (pr === null) throw new Error(`No open PR for ${branch}.`);
    return this.apply(branch, row, pr, false);
  }

  /** Keep what was just read of a branch's PR; a read begun earlier no longer counts. */
  private seen(branch: string, pr: Pr | null, cwd: string, machine: string | null): void {
    const key = keyOf(branch);
    if (pr !== null) this.toggles.set(key, (this.toggles.get(key) ?? 0) + 1);
    this.entries.set(key, {
      pr,
      healthSha: this.entries.get(key)?.healthSha ?? null,
      at: this.now(),
      error: undefined,
      removing: false,
      cwd,
      machine,
    });
  }

  /** Add or remove the label on the PR as just read (not as the chip last saw it), and show the transition at once. */
  private async apply(branch: string, row: Row, pr: Pr, starting: boolean): Promise<string> {
    if (pr.fork) throw new Error(`PR #${pr.number} comes from a fork: it cannot get staging.`);
    if (pr.labeled === starting) {
      this.seen(branch, pr, row.cwd, row.machine);
      this.changed();
      this.schedule();
      return `PR #${pr.number} already ${starting ? "has" : "lacks"} the label "${LABEL}".`;
    }
    await this.edit(branch, row.cwd, row.machine, pr, starting);
    return starting
      ? `Added the label "${LABEL}" to PR #${pr.number}. ${stagingUrl(pr.number)} comes up about 4 min after the image is built.`
      : `Removed the label "${LABEL}" from PR #${pr.number}. The environment is being deleted.`;
  }

  private async edit(
    branch: string,
    cwd: string,
    machine: string | null,
    pr: Pr,
    starting: boolean,
  ): Promise<void> {
    await setLabel(this.deps.repo, pr.number, starting, cwd, machine);
    this.seen(branch, { ...pr, labeled: starting }, cwd, machine);
    const entry = this.entries.get(keyOf(branch));
    if (entry !== undefined) entry.removing = !starting;
    this.deps.api.log("staging_toggled", { pr: pr.number, label: starting ? "added" : "removed" });
    this.changed();
    // The next read, in 30 s, says how far it is.
    this.schedule();
  }

  item(key: string): LaunchItem {
    const decoration = this.chip(sessionOfStagingKey(key));
    return {
      title: decoration.label,
      ...(decoration.url === undefined ? {} : { url: decoration.url }),
      markdown: decoration.details.join("\n\n"),
    };
  }

  dispose(): void {
    this.stopped = true;
    if (this.timer !== undefined) clearTimeout(this.timer);
    this.timer = undefined;
  }
}

export const createStaging = (deps: StagingDeps): Staging => new Reader(deps);

/**
 * The sessions' PRs, read again where due; a failure is logged and the chips
 * keep what was last seen. The deploy poll starts it and does not wait for it:
 * GitHub being slow or down never holds the poll up.
 */
export async function refreshSessions(
  staging: Staging,
  api: ExtensionApi,
  ids: { id: string; cwd: string }[],
): Promise<void> {
  const sessions = api.sessions();
  const rows = ids.map(({ id, cwd }) => ({
    id,
    cwd,
    machine: sessions.find((one) => one.id === id)?.machine ?? null,
  }));
  try {
    await staging.refresh(rows);
  } catch (caught) {
    api.log("staging_refresh_failed", {
      message: caught instanceof Error ? caught.message : String(caught),
    });
  }
}
