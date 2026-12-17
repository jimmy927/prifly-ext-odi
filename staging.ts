/**
 * The pure parts of the Staging chip: ODI's CI deploys a pull request to
 * https://pr-<n>.staging.artemisrec.com while the PR (a branch of the repo
 * itself, not a fork) carries the GitHub label `staging`. What `gh` says about
 * the PR and what the environment's healthcheck answers give the state; the
 * state gives the chip. The I/O (gh, fetch, cache, timer) is `staging-io.ts`.
 */

import { cetTime, short } from "./deploy";
import type { Decoration, DecorationAction } from "./prifly-api";

/** The GitHub label that asks CI for an environment. */
export const LABEL = "staging";

/** The open pull request of a session's branch, as `gh pr list --json` gives it. */
export type Pr = {
  number: number;
  url: string;
  /** The commit the PR's branch is at. */
  headSha: string;
  /** From a fork: CI deploys no environment for it. */
  fork: boolean;
  /** Carries the `staging` label. */
  labeled: boolean;
  /**
   * The base branch, set only when the PR conflicts with it and its head has no
   * checks at all: GitHub runs no `pull_request` workflow on a conflicting PR,
   * so no image is built and staging cannot start until the conflict is gone.
   */
  conflictBase?: string;
};

/**
 * `queued` (Start clicked before there is a PR, `staging-queue.ts`) and
 * `creating` (its PR is being created, `staging-create.ts`) are the reader's
 * own doing, not something `stagingState` reads off GitHub.
 */
export type StagingState =
  | "no-pr"
  | "queued"
  | "creating"
  | "fork"
  | "off"
  | "starting"
  | "live"
  | "removing";

/** Why a branch can never have staging queued; null when it can (null branch: a detached HEAD). */
export function cannotQueue(branch: string | null): string | null {
  if (branch === null) return "No branch is checked out (detached HEAD): staging cannot be queued";
  if (branch === "master" || branch === "main") {
    return `${branch} has no pull request of its own: staging cannot be queued`;
  }
  return null;
}

export const stagingUrl = (number: number): string => `https://pr-${number}.staging.artemisrec.com`;

export const healthUrl = (number: number): string => `${stagingUrl(number)}/api/v2/healthcheck/`;

/** Two commits are the same when one is the start of the other (either may be short). */
export function sameSha(a: string, b: string): boolean {
  return a !== "" && b !== "" && (a.startsWith(b) || b.startsWith(a));
}

/**
 * Where a session's PR stands. `healthSha` is the `x-app-version` the
 * environment answers, null when it does not answer (Traefik's 404 while
 * nothing is deployed). `removing` is the reader's own just-clicked Stop, which
 * shows until the next read, since the environment may not have answered yet.
 */
export function stagingState(input: {
  pr: Pr | null;
  healthSha: string | null;
  removing?: boolean;
}): StagingState {
  const { pr, healthSha } = input;
  if (pr === null) return "no-pr";
  if (pr.fork) return "fork";
  if (pr.labeled) {
    return healthSha !== null && sameSha(healthSha, pr.headSha) ? "live" : "starting";
  }
  return healthSha !== null || input.removing === true ? "removing" : "off";
}

export type GhPr = {
  number?: unknown;
  url?: unknown;
  headRefOid?: unknown;
  isCrossRepository?: unknown;
  labels?: unknown;
  baseRefName?: unknown;
  mergeable?: unknown;
  mergeStateStatus?: unknown;
  statusCheckRollup?: unknown;
};

/** The base branch when the PR conflicts with it and nothing ran on its head; else undefined. */
function conflictBaseOf(pr: GhPr): string | undefined {
  const conflicting = pr.mergeable === "CONFLICTING" || pr.mergeStateStatus === "DIRTY";
  const ran = Array.isArray(pr.statusCheckRollup) && pr.statusCheckRollup.length > 0;
  if (!conflicting || ran) return undefined;
  return typeof pr.baseRefName === "string" && pr.baseRefName !== "" ? pr.baseRefName : "master";
}

/**
 * The output of `gh pr list --json number,url,headRefOid,isCrossRepository,labels,
 * baseRefName,mergeable,mergeStateStatus,statusCheckRollup --limit 30`: null for
 * an empty list, else the first PR of the repo itself (a fork's only when no
 * other). Throws on anything that is not that JSON.
 */
export function parsePrList(out: string): Pr | null {
  let list: unknown;
  try {
    list = JSON.parse(out);
  } catch {
    throw new Error(`gh pr list did not answer JSON: ${out.slice(0, 80)}`);
  }
  if (!Array.isArray(list)) throw new Error("gh pr list did not answer a list");
  if (list.length === 0) return null;
  // A fork's PR from a branch of the same name must not hide the repo's own.
  const own = list.find((one) => (one as GhPr).isCrossRepository !== true);
  const first = (own ?? list[0]) as GhPr;
  if (typeof first.number !== "number" || typeof first.url !== "string") {
    throw new Error("gh pr list answered a PR without a number or url");
  }
  const labels = Array.isArray(first.labels) ? first.labels : [];
  const conflictBase = conflictBaseOf(first);
  return {
    number: first.number,
    url: first.url,
    headSha: typeof first.headRefOid === "string" ? first.headRefOid : "",
    fork: first.isCrossRepository === true,
    labeled: labels.some((label) => (label as { name?: unknown } | null)?.name === LABEL),
    ...(conflictBase === undefined ? {} : { conflictBase }),
  };
}

export type StagingInput = {
  sessionId: string;
  state: StagingState;
  pr: Pr | null;
  healthSha: string | null;
  /** Epoch ms of the read that gave the state. */
  checkedAt: number;
  /** A muted `Staging` chip with just this line: the PR could not be read (gh), or is not read yet. */
  note?: string;
  /** The session's branch, null for a detached HEAD: what Start, queued and creating go by. */
  branch?: string | null;
  /** A queued branch's last failure, gh's first line. */
  error?: string | undefined;
};

export const stagingKey = (sessionId: string): string => `staging:${sessionId}`;

export const isStagingKey = (key: string): boolean => key.startsWith("staging:");

export const sessionOfStagingKey = (key: string): string => key.slice("staging:".length);

export const START = "staging-start";
export const SNOOZE = "staging-snooze";
export const STOP = "staging-stop";
export const OPEN_PR = "staging-pr";

function stopConfirm(state: StagingState, pr: Pr | null, branch: string | null): string {
  if (state === "queued") return `Cancels the queued staging for ${branch}. No label is added.`;
  if (pr === null) return "";
  return `Removes the label "${LABEL}" from PR #${pr.number}. The environment pr-${pr.number} and its data are deleted.`;
}

/**
 * The menu: always the same four items in the same places, enabled or not.
 * Start without a PR has no confirm of its own: the click asks, on a card
 * (`staging-create.ts`), and a second question would be one too many.
 */
function actions(
  state: StagingState,
  pr: Pr | null,
  branch: string | null = null,
): DecorationAction[] {
  const startable =
    state === "off" || (state === "no-pr" && pr === null && cannotQueue(branch) === null);
  return [
    {
      id: START,
      label: pr === null ? "Start staging…" : `Start staging for PR #${pr.number}…`,
      confirm:
        pr === null || state === "queued"
          ? ""
          : `Adds the label "${LABEL}" to PR #${pr.number} on artemisrec/odi. CI then deploys the branch to ${stagingUrl(pr.number)} (about 4 min after the image is built); every push rolls out.`,
      disabled: !startable,
    },
    { id: SNOOZE, label: "Snooze until staging is up", disabled: state !== "starting" },
    {
      id: STOP,
      label: "Stop staging…",
      destructive: true,
      confirm: stopConfirm(state, pr, branch),
      disabled: state !== "queued" && state !== "starting" && state !== "live",
    },
    {
      id: OPEN_PR,
      label: pr === null ? "Open PR" : `Open PR #${pr.number}`,
      disabled: pr === null,
    },
  ];
}

type Base = Pick<Decoration, "key" | "icon" | "gitRow">;

/** The chips of a branch whose PR the reader is waiting for: queued, or being created. */
function waitingChip(input: StagingInput, base: Base): Decoration {
  const branch = input.branch ?? null;
  const acts = actions(input.state, input.pr, branch);
  if (input.state === "creating") {
    return {
      ...base,
      label: "Staging creating PR…",
      tone: "info",
      details: [`Pushing ${branch} and opening its pull request`],
      actions: acts.map((action) => ({ ...action, disabled: true })),
    };
  }
  return {
    ...base,
    label: "Staging queued",
    tone: input.error === undefined ? "info" : "warning",
    details: [
      ...(input.error === undefined ? [] : [input.error]),
      `Waits for a PR on branch ${branch}`,
      `The label "${LABEL}" is added when it is found; Stop cancels`,
    ],
    actions: acts,
  };
}

function noPrDetails(branch: string | null): string[] {
  const reason = cannotQueue(branch);
  if (reason !== null) return [reason];
  return [
    `No pull request for branch ${branch} yet`,
    "Start staging asks whether to create one, or to wait for one",
  ];
}

export function stagingChip(input: StagingInput): Decoration {
  const { state, pr, healthSha } = input;
  const base = {
    key: stagingKey(input.sessionId),
    icon: "server",
    gitRow: true,
  } as const;
  if (input.note !== undefined) {
    return {
      ...base,
      label: "Staging",
      tone: "muted",
      details: [input.note],
      actions: actions("no-pr", pr).map((action) => ({ ...action, disabled: true })),
    };
  }
  if (state === "queued" || state === "creating") return waitingChip(input, base);
  const branch = input.branch ?? null;
  const acts = actions(state, pr, branch);
  if (state === "no-pr" || pr === null) {
    return {
      ...base,
      label: "Staging",
      tone: "muted",
      details: noPrDetails(branch),
      actions: acts,
    };
  }
  const url = stagingUrl(pr.number);
  const checked = `checked ${cetTime(input.checkedAt)} CET`;
  if (state === "fork") {
    return {
      ...base,
      label: "Staging",
      tone: "muted",
      details: [`PR #${pr.number} comes from a fork`, "A PR from a fork cannot get staging"],
      actions: acts,
    };
  }
  if (state === "off") {
    return {
      ...base,
      label: "Staging off",
      tone: "muted",
      details: [`PR #${pr.number} has no staging environment`, "Start it from this chip's menu"],
      url: pr.url,
      actions: acts,
    };
  }
  if (state === "starting" && pr.conflictBase !== undefined) {
    return {
      ...base,
      label: `Staging cannot start: merge conflict with ${pr.conflictBase}`,
      tone: "warning",
      details: [
        `PR #${pr.number} conflicts with ${pr.conflictBase}, and ${short(pr.headSha)} (PR head) has no workflow runs`,
        "GitHub runs no workflows on a conflicting PR, so no image is built and staging never starts",
        `Fix: merge ${pr.conflictBase} into the branch, resolve the conflict and push · ${checked}`,
      ],
      url: pr.url,
      actions: acts.map((action) =>
        action.id === SNOOZE ? { ...action, disabled: true } : action,
      ),
    };
  }
  if (state === "starting") {
    return {
      ...base,
      label: "Staging starting…",
      tone: "info",
      details: [
        `Label "${LABEL}" on PR #${pr.number}`,
        healthSha === null ? `${url} does not answer yet` : `${url} runs ${short(healthSha)}`,
        `Waiting for ${short(pr.headSha)} (PR head) · ${checked}`,
      ],
      url: pr.url,
      actions: acts,
    };
  }
  if (state === "removing") {
    return {
      ...base,
      label: "Staging removing…",
      tone: "muted",
      details: [`Label "${LABEL}" taken off PR #${pr.number}`, `${url} is being deleted`],
      url: pr.url,
      actions: acts,
    };
  }
  return {
    ...base,
    label: `Staging ${short(pr.headSha)}`,
    tone: "good",
    details: [url, `Runs ${short(pr.headSha)}, the PR head`, `PR #${pr.number} · ${checked}`],
    url,
    actions: acts,
  };
}
