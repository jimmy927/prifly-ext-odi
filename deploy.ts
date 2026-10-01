/**
 * The pure parts: whether a commit is live, how times read (CET, never UTC),
 * the wake-up message, and the chip that says it.
 */

import type { Decoration, DecorationAction } from "./prifly-api";

export type DeployState = "unmerged" | "waiting" | "live";

/** "Not merged" until the commit is on origin/master, then waiting until prod's commit contains it. */
export function deployState(onMaster: boolean, inProd: boolean): DeployState {
  if (!onMaster && !inProd) return "unmerged";
  return inProd ? "live" : "waiting";
}

const CET = "Europe/Stockholm";

function parts(at: number): Record<string, string> {
  const out: Record<string, string> = {};
  const format = new Intl.DateTimeFormat("en-GB", {
    timeZone: CET,
    year: "numeric",
    month: "2-digit",
    day: "2-digit",
    hour: "2-digit",
    minute: "2-digit",
    hourCycle: "h23",
  });
  for (const part of format.formatToParts(at)) out[part.type] = part.value;
  return out;
}

/** The Stockholm wall clock, as "14:05"; the caller says "CET". */
export function cetTime(at: number): string {
  const p = parts(at);
  return `${p["hour"]}:${p["minute"]}`;
}

/** "2026-10-01 14:05", the Stockholm wall clock; the caller says "CET". */
export function cetDateTime(at: number): string {
  const p = parts(at);
  return `${p["year"]}-${p["month"]}-${p["day"]} ${p["hour"]}:${p["minute"]}`;
}

export const DEFAULT_MESSAGE = `{sha} is live on prod since {deployed_at} CET. Check whether the code this session changed broke anything since then:
1. Loki: prod errors since {deployed_at} in gunicorn, celery-generic and any service this change touches.
2. Sentry: new issues first seen after {deployed_at} (prod sets no release, so go by first-seen time).
3. Prod DB, read-only: the migrations this change added are applied, and the rows it writes or reads look right. Show one query and its counts.
Report what you found. If something broke, say so and propose a fix.`;

/** `{sha}` and `{deployed_at}` filled in; `deployedAt` is epoch ms. */
export function fillMessage(message: string, sha: string, deployedAt: number): string {
  return message.replaceAll("{sha}", sha).replaceAll("{deployed_at}", cetDateTime(deployedAt));
}

export const short = (sha: string): string => sha.slice(0, 8);

export type ChipInput = {
  sessionId: string;
  state: DeployState;
  sha: string;
  subject: string;
  prodSha: string;
  undeployed: number;
  /** Epoch ms the poll first saw prod contain the commit. */
  liveSince: number | undefined;
  compareUrl: string;
};

export const chipKey = (sessionId: string): string => `deploy:${sessionId}`;

export function sessionOfKey(key: string): string {
  return key.slice("deploy:".length);
}

function actions(state: DeployState): DecorationAction[] {
  return [
    { id: "snooze", label: "Snooze until deployed", disabled: state === "live" },
    { id: "log", label: "Open deploy log" },
  ];
}

export function deployChip(input: ChipInput): Decoration {
  const { state, sha, prodSha } = input;
  const commit = `Commit ${short(sha)} ${input.subject}`.trim();
  const base = { key: chipKey(input.sessionId), icon: "cloud", actions: actions(state) } as const;
  if (state === "unmerged") {
    return { ...base, label: "Not merged", tone: "muted", details: [commit] };
  }
  if (state === "waiting") {
    return {
      ...base,
      label: "On master · waiting for deploy",
      tone: "warning",
      details: [
        commit,
        `Prod runs ${short(prodSha)}`,
        `${input.undeployed} undeployed commits on master`,
      ],
    };
  }
  const label =
    input.liveSince === undefined ? "Live" : `Live since ${cetTime(input.liveSince)} CET`;
  return { ...base, label, tone: "good", details: [commit, `Prod runs ${short(prodSha)}`] };
}
