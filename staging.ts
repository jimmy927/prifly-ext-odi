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
};

export type StagingState = "no-pr" | "fork" | "off" | "starting" | "live" | "removing";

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
};

/**
 * The output of `gh pr list --json number,url,headRefOid,isCrossRepository,labels
 * --limit 30`: null for an empty list, else the first PR of the repo itself (a
 * fork's only when no other). Throws on anything
 * that is not that JSON.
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
  return {
    number: first.number,
    url: first.url,
    headSha: typeof first.headRefOid === "string" ? first.headRefOid : "",
    fork: first.isCrossRepository === true,
    labeled: labels.some((label) => (label as { name?: unknown } | null)?.name === LABEL),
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
};

export const stagingKey = (sessionId: string): string => `staging:${sessionId}`;

export const isStagingKey = (key: string): boolean => key.startsWith("staging:");

export const sessionOfStagingKey = (key: string): string => key.slice("staging:".length);

export const START = "staging-start";
export const STOP = "staging-stop";
export const OPEN_PR = "staging-pr";

function actions(state: StagingState, pr: Pr | null): DecorationAction[] {
  const n = pr === null ? "" : ` #${pr.number}`;
  const url = pr === null ? "" : stagingUrl(pr.number);
  const noPr = pr === null ? "" : `PR #${pr.number}`;
  return [
    {
      id: START,
      label: pr === null ? "Start staging…" : `Start staging for PR #${pr.number}…`,
      confirm:
        pr === null
          ? ""
          : `Adds the label "${LABEL}" to ${noPr} on artemisrec/odi. CI then deploys the branch to ${url} (about 4 min after the image is built); every push rolls out.`,
      disabled: state !== "off",
    },
    {
      id: STOP,
      label: "Stop staging…",
      destructive: true,
      confirm:
        pr === null
          ? ""
          : `Removes the label "${LABEL}" from ${noPr}. The environment pr-${pr.number} and its data are deleted.`,
      disabled: state !== "starting" && state !== "live",
    },
    ...(pr === null ? [] : [{ id: OPEN_PR, label: `Open PR${n}` }]),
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
  const acts = actions(state, pr);
  if (state === "no-pr" || pr === null) {
    return {
      ...base,
      label: "Staging",
      tone: "muted",
      details: ["Open a PR first: staging runs per pull request"],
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
