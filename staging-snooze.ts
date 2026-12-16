/**
 * "Snooze until staging is up", from the Staging chip's menu: the session
 * sleeps until its PR's environment runs the PR head, or until it is known
 * that it will not, and is woken with a message that says which.
 *
 * What ends it, looked at every 30 s while a session waits:
 *
 * - up: the environment answers with the PR head.
 * - failed: the CI job that builds the image, or the one that hands the sha to
 *   the cluster, failed. Seen at two looks in a row, since a job that has just
 *   been started again can still show its last failure.
 * - stopped: the label is off, or the PR is merged or closed.
 * - late: no such job runs and nothing is up after `GIVE_UP_MS`. A failure
 *   inside the cluster (migrate, seed, a crashing pod) is not on GitHub, so
 *   this is the only sign of it. The time is counted in looks, not read off
 *   the clock: a laptop that slept has not waited.
 *
 * The snoozes live in `state.json` (`State.stagingSnoozes`), so they survive a
 * restart of the extension or the host.
 */

import { short } from "./deploy";
import type { ExtensionApi } from "./prifly-api";
import type { Snooze } from "./queue";
import { type Pr, sameSha, stagingUrl } from "./staging";
import { failedJob, findJobs, type Job, jobRuns } from "./staging-gh";

/** How long staging may take once CI has nothing left to do; it is usually about 4 min. */
export const GIVE_UP_MS = 20 * 60_000;

/** A wake that cannot be delivered (the session is gone) is given up after this. */
const UNDELIVERED_MS = 24 * 3600_000;

export type StagingSnooze = {
  sessionId: string;
  branch: string;
  cwd: string;
  machine: string | null;
  /** Epoch ms of the click. */
  since: number;
  /** How long it has been looked at with no CI job running and nothing up. */
  waitedMs: number;
};

/** A saved entry, or null for anything else. */
export function parseStagingSnooze(raw: unknown): StagingSnooze | null {
  if (typeof raw !== "object" || raw === null) return null;
  const { sessionId, branch, cwd, machine, since, waitedMs } = raw as Record<string, unknown>;
  if (typeof sessionId !== "string" || typeof branch !== "string" || typeof cwd !== "string") {
    return null;
  }
  if (sessionId === "" || branch === "" || typeof since !== "number") return null;
  return {
    sessionId,
    branch,
    cwd,
    machine: typeof machine === "string" && machine !== "" ? machine : null,
    since,
    waitedMs: typeof waitedMs === "number" ? waitedMs : 0,
  };
}

/** The parts of the extension's state the snoozes read and write. */
export type SnoozeState = { stagingSnoozes: StagingSnooze[]; snoozes: Snooze[] };

/** A session sleeps on one thing: a new snooze, for a deploy or for staging, replaces either. */
export function clearSnoozes(state: SnoozeState, sessionId: string): void {
  state.snoozes = state.snoozes.filter((one) => one.sessionId !== sessionId);
  state.stagingSnoozes = state.stagingSnoozes.filter((one) => one.sessionId !== sessionId);
}

/** What a look at a branch found; `error` is gh's first line. */
export type Look = { pr: Pr | null; healthSha: string | null; error: string | undefined };

export type Outcome =
  | { kind: "up"; pr: Pr }
  | { kind: "failed"; pr: Pr; job: Job }
  | { kind: "stopped"; pr: Pr | null }
  | { kind: "late"; pr: Pr | null; error: string | undefined };

/** The message a session is woken with. */
export function wakeText(branch: string, outcome: Outcome): string {
  const { pr } = outcome;
  const what = pr === null ? `branch ${branch}` : `PR #${pr.number}`;
  const asked = "The reader snoozed this session until staging was up.";
  if (outcome.kind === "up") {
    return `Staging for ${what} is up: ${stagingUrl(outcome.pr.number)} runs ${short(outcome.pr.headSha)}, the PR head. ${asked} Tell them it is up, with the link, and carry on with what waited for it.`;
  }
  if (outcome.kind === "failed") {
    return `Staging for ${what} failed: the CI job "${outcome.job.name}" (${outcome.job.workflow}) ended as ${outcome.job.conclusion.toLowerCase()} for ${short(outcome.pr.headSha)}. ${outcome.job.url}\n${asked} Read that job's log and tell them why it failed and what would fix it.`;
  }
  if (outcome.kind === "stopped") {
    const why =
      pr === null ? `${what} has no open PR any more` : `the staging label is off ${what}`;
    return `Staging will not come up: ${why}. ${asked} Tell them so in a line.`;
  }
  const minutes = GIVE_UP_MS / 60_000;
  if (outcome.error !== undefined) {
    return `Whether staging for ${what} is up is not known: GitHub could not be read for ${minutes} min (${outcome.error}). ${asked} Find out where staging stands and tell them.`;
  }
  const where = pr === null ? "" : ` ${stagingUrl(pr.number)} does not run ${short(pr.headSha)}.`;
  return `Staging for ${what} has not come up, ${minutes} min after CI had nothing left to do for it.${where} ${asked} GitHub shows no failed job, so look in the cluster (docs/infrastructure/staging.md; read only: the migrate and seed job, then the pods) and tell them what stops it.`;
}

export type SnoozeHooks = {
  api: ExtensionApi;
  repo: string;
  state: SnoozeState;
  save: () => Promise<void>;
  now: () => number;
  /** The longest that one look counts as waiting. */
  waitMs: number;
  stopped: () => boolean;
  /** The branch's PR and environment as of now, through the chip's own cache. */
  look: (branch: string, cwd: string, machine: string | null) => Promise<Look>;
};

export class StagingSnoozes {
  private readonly hooks: SnoozeHooks;
  private settling: Promise<void> | undefined;
  /** Per snooze since this start: its last look, the head it saw, the failed job it saw. */
  private readonly looked = new WeakMap<
    StagingSnooze,
    { at: number; head: string; failure: string }
  >();

  constructor(hooks: SnoozeHooks) {
    this.hooks = hooks;
  }

  any(): boolean {
    return this.hooks.state.stagingSnoozes.length > 0;
  }

  /** The reader's click: snooze the session, in place of any other snooze of this extension. */
  async add(
    sessionId: string,
    branch: string,
    cwd: string,
    machine: string | null,
    pr: Pr,
  ): Promise<string> {
    const { api, state, save, now } = this.hooks;
    api.snooze(sessionId, { until: null, label: `Until staging for PR #${pr.number} is up` });
    clearSnoozes(state, sessionId);
    state.stagingSnoozes.push({ sessionId, branch, cwd, machine, since: now(), waitedMs: 0 });
    api.log("staging_snoozed", { session: sessionId, pr: pr.number });
    await save();
    return `Snoozed until staging for PR #${pr.number} is up, or has failed.`;
  }

  /** Look at every snooze once, and wake the sessions whose staging is settled. */
  settle(): Promise<void> {
    this.settling ??= this.settleAll().finally(() => {
      this.settling = undefined;
    });
    return this.settling;
  }

  private async settleAll(): Promise<void> {
    if (!this.any()) return;
    await Promise.all(
      this.hooks.state.stagingSnoozes.map(async (item) => {
        try {
          await this.settleOne(item);
        } catch (caught) {
          this.hooks.api.log("staging_snooze_failed", {
            session: item.sessionId,
            message: String(caught),
          });
        }
      }),
    );
    await this.hooks.save();
  }

  /** Woken, replaced by another snooze, or the extension is going: this look counts for nothing. */
  private gone(item: StagingSnooze): boolean {
    return this.hooks.stopped() || !this.hooks.state.stagingSnoozes.includes(item);
  }

  private async settleOne(item: StagingSnooze): Promise<void> {
    const { api, state, now } = this.hooks;
    const outcome = await this.outcome(item);
    if (outcome === null || this.gone(item)) return;
    const { delivered } = await api.prompt(item.sessionId, wakeText(item.branch, outcome));
    if (!delivered && now() - item.since < UNDELIVERED_MS) return;
    state.stagingSnoozes = state.stagingSnoozes.filter((one) => one !== item);
    api.log("staging_woke", { session: item.sessionId, outcome: outcome.kind, delivered });
  }

  /** What became of the staging a session waits for; null while it may still come. */
  private async outcome(item: StagingSnooze): Promise<Outcome | null> {
    const { pr, healthSha, error } = await this.hooks.look(item.branch, item.cwd, item.machine);
    if (error !== undefined) return this.wait(item, null, error);
    if (pr === null || pr.fork || !pr.labeled) return { kind: "stopped", pr };
    if (healthSha !== null && sameSha(healthSha, pr.headSha)) return { kind: "up", pr };
    let jobs: Job[];
    try {
      jobs = await findJobs(this.hooks.repo, pr.number, item.cwd, item.machine);
    } catch (caught) {
      const message = caught instanceof Error ? caught.message : String(caught);
      return this.wait(item, pr, message);
    }
    const job = failedJob(jobs);
    if (job !== null) {
      const seen = this.looked.get(item)?.failure === job.url;
      this.mark(item, pr.headSha, job.url);
      return seen ? { kind: "failed", pr, job } : null;
    }
    // CI is at it, or a push started it over: the wait for the cluster begins again.
    const head = this.looked.get(item)?.head;
    if (jobRuns(jobs) || (head !== undefined && head !== "" && head !== pr.headSha)) {
      item.waitedMs = 0;
      this.mark(item, pr.headSha);
      return null;
    }
    return this.wait(item, pr, undefined);
  }

  private mark(item: StagingSnooze, head: string, failure = ""): void {
    this.looked.set(item, { at: this.hooks.now(), head, failure });
  }

  private wait(item: StagingSnooze, pr: Pr | null, error: string | undefined): Outcome | null {
    const last = this.looked.get(item);
    if (last !== undefined) {
      item.waitedMs += Math.min(this.hooks.now() - last.at, 2 * this.hooks.waitMs);
    }
    this.mark(item, pr?.headSha ?? last?.head ?? "");
    return item.waitedMs >= GIVE_UP_MS ? { kind: "late", pr, error } : null;
  }
}
