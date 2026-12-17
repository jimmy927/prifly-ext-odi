/**
 * The Staging chip's `gh` calls, run on the checkout's machine. Each is given
 * `--repo`, so any checkout folder of that machine will do to run it in.
 */

import * as git from "./git";
import { LABEL, type Pr, parsePrList } from "./staging";

const FIND_SCRIPT =
  'gh pr list --repo "$1" --head "$2" --state open --json number,url,headRefOid,isCrossRepository,labels,baseRefName,mergeable,mergeStateStatus,statusCheckRollup --limit 30';
const EDIT_SCRIPT = 'gh pr edit "$1" --repo "$2" "$3" "$4"';

export type Ran = { code: number; out: string; err: string };

/** What a failed gh said, whole: it names the cause (not logged in, no permission). */
export function failure(ran: Ran): string {
  return ran.err.trim() || ran.out.trim() || `gh exited ${ran.code}`;
}

/** The open PR of a branch; null when there is none. Throws gh's first line. */
export async function findPr(
  repo: string,
  branch: string,
  cwd: string,
  machine: string | null,
): Promise<Pr | null> {
  const ran = await git.shell(cwd, FIND_SCRIPT, [repo, branch], machine);
  if (ran.code !== 0) throw new Error(failure(ran).split("\n")[0]);
  return parsePrList(ran.out);
}

/** Add or remove the `staging` label. Throws gh's whole message. */
export async function setLabel(
  repo: string,
  number: number,
  add: boolean,
  cwd: string,
  machine: string | null,
): Promise<void> {
  const flag = add ? "--add-label" : "--remove-label";
  const ran = await git.shell(cwd, EDIT_SCRIPT, [String(number), repo, flag, LABEL], machine);
  if (ran.code !== 0) throw new Error(failure(ran));
}

/** A CI job on a PR's head, as far as staging goes. `conclusion` is "" while it is not done. */
export type Job = { workflow: string; name: string; conclusion: string; url: string };

/**
 * The jobs staging needs, as "workflow/job": the image build, and the two that
 * write the sha into hz-infra (after a push's build, and on the label). Every
 * other job, a red test included, leaves staging alone.
 */
const STAGING_JOBS = new Set([
  "CI/build / build",
  "CI/staging-tag / update",
  "Staging environment/environment / update",
]);

/** Conclusions that let staging go on. */
const PASSED = new Set(["", "SUCCESS", "SKIPPED", "NEUTRAL"]);

const JOBS_SCRIPT = 'gh pr view "$1" --repo "$2" --json statusCheckRollup';

type Check = Record<string, unknown>;

/**
 * Staging's jobs out of `gh pr view --json statusCheckRollup`, the newest of
 * each: the label put on twice ran its workflow twice on one commit.
 */
export function parseJobs(out: string): Job[] {
  const rollup = (JSON.parse(out) as { statusCheckRollup?: unknown }).statusCheckRollup;
  const checks: Check[] = Array.isArray(rollup) ? rollup : [];
  const text = (check: Check, key: string): string => {
    const value = check[key];
    return typeof value === "string" ? value : "";
  };
  const newest = new Map<string, Check>();
  for (const check of checks) {
    const key = `${text(check, "workflowName")}/${text(check, "name")}`;
    if (!STAGING_JOBS.has(key)) continue;
    const known = newest.get(key);
    // One not started yet has no start time, or year 1: it is the newest there is.
    const waiting = text(check, "status") !== "COMPLETED";
    if (
      known === undefined ||
      waiting ||
      (text(known, "status") === "COMPLETED" && text(check, "startedAt") > text(known, "startedAt"))
    ) {
      newest.set(key, check);
    }
  }
  return [...newest.values()].map((check) => ({
    workflow: text(check, "workflowName"),
    name: text(check, "name"),
    conclusion: text(check, "status") === "COMPLETED" ? text(check, "conclusion") : "",
    url: text(check, "detailsUrl"),
  }));
}

/** The job that stops staging from coming up, if one does. */
export const failedJob = (jobs: Job[]): Job | null =>
  jobs.find((job) => !PASSED.has(job.conclusion)) ?? null;

export const jobRuns = (jobs: Job[]): boolean => jobs.some((job) => job.conclusion === "");

/** Staging's CI jobs on the PR's head. Throws gh's first line. */
export async function findJobs(
  repo: string,
  number: number,
  cwd: string,
  machine: string | null,
): Promise<Job[]> {
  const ran = await git.shell(cwd, JOBS_SCRIPT, [String(number), repo], machine);
  if (ran.code !== 0) throw new Error(failure(ran).split("\n")[0]);
  return parseJobs(ran.out);
}
