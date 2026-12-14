/**
 * The pure parts: whether a commit is live, how times read (CET, never UTC),
 * the wake-up message, and the chip that says it.
 */

import type { OwnCommit } from "./git";
import type { Decoration, DecorationAction, DialogNumber, SnoozeOption } from "./prifly-api";

const MINUTE = 60_000;
const HOUR = 60 * MINUTE;
const DAY = 24 * HOUR;

/*
 * How long after the deploy a snooze wakes the session: at once, or later,
 * since right after a deploy there is usually nothing to see yet. Each choice
 * is an entry in the session's Snooze submenu (the manifest's `snooze`, by
 * `entry`) and an item in the chip's menu (by `action`).
 */
export const UNTIL_DEPLOYED = { entry: "deployed", action: "snooze" } as const;

/**
 * Drawn by prifly once per period in the reader's Snooze times (`eachTime`),
 * which makes its ids `<id>:<period>`, as in "deployed-after:3h".
 */
export const AFTER_DEPLOY = { entry: "deployed-after", action: "snooze-after" } as const;

/** The last entry: "Custom delay after deploy…", which asks for days, hours and minutes. */
export const CUSTOM = { entry: "deployed-custom", action: "snooze-custom" } as const;

/** The manifest's Snooze entries, in its order. */
export const ENTRY_IDS = [UNTIL_DEPLOYED.entry, AFTER_DEPLOY.entry, CUSTOM.entry] as const;

/** The custom delay's dialog fields, two days to start from; at most 60 days in all. */
export const WAIT_FIELDS: DialogNumber[] = [
  { key: "days", label: "Days", value: 2, min: 0, max: 60 },
  { key: "hours", label: "Hours", value: 0, min: 0, max: 23 },
  { key: "minutes", label: "Minutes", value: 0, min: 0, max: 59 },
];

/** The custom delay's answer as ms, each field clamped to its range; a missing one is 0. */
export function waitFromFields(numbers: Record<string, number>): number {
  const part = (key: string, max: number): number => {
    const value = numbers[key];
    return typeof value === "number" && Number.isFinite(value)
      ? Math.min(max, Math.max(0, Math.floor(value)))
      : 0;
  };
  return Math.min(
    60 * DAY,
    part("days", 60) * DAY + part("hours", 23) * HOUR + part("minutes", 59) * MINUTE,
  );
}

/** "5 min", "1 h", "1 day", "3 days", "1 day 6 h": a wait, as the menus and labels say it. */
export function waitText(ms: number): string {
  const days = Math.floor(ms / DAY);
  const hours = Math.floor((ms % DAY) / HOUR);
  const minutes = Math.round((ms % HOUR) / MINUTE);
  const parts = [
    days === 0 ? "" : `${days} day${days === 1 ? "" : "s"}`,
    hours === 0 ? "" : `${hours} h`,
    minutes === 0 ? "" : `${minutes} min`,
  ];
  return parts.filter((part) => part !== "").join(" ");
}

/**
 * A wait as typed into "Days after deploy…" or given to `--after`: a number
 * of days ("3", "1.5"), or with a unit ("3d", "12h", "90m"); "0" is none.
 * Null for anything else, or for more than 60 days.
 */
export function parseWait(text: string): number | null {
  const match = /^\s*(\d+(?:\.\d+)?)\s*(d|days?|h|hours?|m|min|minutes?)?\s*$/i.exec(text);
  if (match === null) return null;
  const unit = (match[2] ?? "d").toLowerCase()[0];
  const ms = Math.round(Number(match[1]) * (unit === "h" ? HOUR : unit === "m" ? MINUTE : DAY));
  return ms > 60 * DAY ? null : ms;
}

/** The delay of an after-deploy id an older prifly passes bare, drawing "5 min after deploy". */
const BARE_AFTER_MS = 5 * MINUTE;

function delayOf(id: string, untilDeployed: string, after: string): number | undefined {
  if (id === untilDeployed) return 0;
  if (id === after) return BARE_AFTER_MS;
  if (!id.startsWith(`${after}:`)) return undefined;
  const period = id.slice(after.length + 1);
  // prifly's periods are whole minutes, hours or days; a typed wait's other forms are not ids.
  return /^\d+[mhd]$/.test(period) ? (parseWait(period) ?? undefined) : undefined;
}

/** A Snooze submenu entry's delay in ms; undefined for an id that is none. */
export const delayByEntry = (entry: string): number | undefined =>
  delayOf(entry, UNTIL_DEPLOYED.entry, AFTER_DEPLOY.entry);
/** The same for a chip menu item's id. */
export const delayByAction = (action: string): number | undefined =>
  delayOf(action, UNTIL_DEPLOYED.action, AFTER_DEPLOY.action);

/** "Until 83b9e407 is live", "Until 3 days after 83b9e407 is live". */
export function snoozeLabel(sha: string, delayMs: number): string {
  if (delayMs === 0) return `Until ${short(sha)} is live`;
  return `Until ${waitText(delayMs)} after ${short(sha)} is live`;
}

/** Live since `since`, asleep until "Wakes 15:05 CET · 83b9e407 live since 14:05". */
export function wakingLabel(sha: string, since: number, wakeAt: number): string {
  const day = cetDateTime(wakeAt).slice(0, 10) === cetDateTime(since).slice(0, 10);
  const at = day ? cetTime(wakeAt) : cetDateTime(wakeAt);
  return `Wakes ${at} CET · ${short(sha)} live since ${cetTime(since)}`;
}

export type DeployState = "no-commits" | "unmerged" | "waiting" | "live";

/**
 * About the commits the session's own branch made (`git.ownWork`) and no
 * others, wherever HEAD is: "No commits yet" when it made none; "Live" once
 * prod has them all; else "Not merged" while one is not on origin/master, and
 * "waiting" once all are.
 */
export function deployState(
  ownCommits: boolean,
  allOnMaster: boolean,
  allInProd: boolean,
): DeployState {
  if (!ownCommits) return "no-commits";
  if (allInProd) return "live";
  return allOnMaster ? "waiting" : "unmerged";
}

/** How many commits the waiting chip names. */
const LISTED = 5;

/**
 * Which of the branch's commits wait for a deploy, as the chip's hover says it.
 * Merge commits are left out unless there is nothing else.
 */
export function waitingLines(pending: readonly OwnCommit[]): string[] {
  const plain = pending.filter((commit) => !commit.merge);
  const waiting = plain.length === 0 ? pending : plain;
  const more = waiting.length - LISTED;
  return [
    `${waiting.length} of this branch's commits ${waiting.length === 1 ? "waits" : "wait"} for a deploy`,
    ...waiting.slice(0, LISTED).map(({ sha, subject }) => `${short(sha)} ${subject}`.trim()),
    ...(more > 0 ? [`and ${more} more`] : []),
  ];
}

/**
 * Whether a poll saw the deploy of a live commit: prod moved since the last
 * poll and its previous commit did not contain it. A commit already live at the
 * first poll (no previous prod) was deployed at a time nobody saw.
 */
export function sawDeploy(
  previousProd: string | null,
  prod: string,
  inPreviousProd: boolean,
): boolean {
  return previousProd !== null && previousProd !== prod && !inPreviousProd;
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
  /** The branch's own commit the chip speaks of (`git.ownWork`); unused without commits of its own. */
  sha: string;
  subject: string;
  prodSha: string;
  /** The branch's own commits that prod lacks, newest first. */
  pending: readonly OwnCommit[];
  /** Epoch ms of the poll that saw prod move to contain the commit; undefined if it was already live. */
  liveSince: number | undefined;
  compareUrl: string;
  /** The working tree has changes that are not committed. */
  uncommitted: boolean;
  /** A standing wake message is saved: the chip's menu can change it. */
  standingMessage?: boolean;
  /** prifly draws an action's `eachTime` ("each-time"); an older one drops a chip that carries it. */
  eachTime?: boolean;
};

export const chipKey = (sessionId: string): string => `deploy:${sessionId}`;

export function sessionOfKey(key: string): string {
  return key.slice("deploy:".length);
}

function actions(
  state: DeployState,
  standingMessage: boolean,
  eachTime: boolean,
): DecorationAction[] {
  const disabled = state === "live" || state === "no-commits";
  return [
    { id: UNTIL_DEPLOYED.action, label: "Snooze until deployed", disabled },
    {
      id: AFTER_DEPLOY.action,
      label: `Snooze until ${waitText(BARE_AFTER_MS)} after deploy`,
      ...(eachTime ? { eachTime: "Snooze until {time} after deploy" } : {}),
      disabled,
    },
    { id: CUSTOM.action, label: "Snooze until a custom delay after deploy…", disabled },
    ...(standingMessage ? [{ id: "wake-message", label: "Change wake message…" }] : []),
    { id: "log", label: "Open deploy log" },
  ];
}

export function deployChip(input: ChipInput): Decoration {
  const { state, sha, prodSha } = input;
  const commit = `Commit ${short(sha)} ${input.subject}`.trim();
  const base = {
    key: chipKey(input.sessionId),
    icon: "cloud",
    actions: actions(state, input.standingMessage === true, input.eachTime === true),
    // Beside the branch and commit too: whether that commit is live is read there.
    gitRow: true,
  } as const;
  if (state === "no-commits") {
    const details = ["The branch has no commits of its own"];
    if (input.uncommitted) details.push("uncommitted changes");
    return { ...base, label: "No commits yet", tone: "muted", details };
  }
  if (state === "unmerged") {
    return { ...base, label: "Not merged", tone: "muted", details: [commit] };
  }
  const status =
    state === "waiting"
      ? "On master · waiting for deploy"
      : input.liveSince === undefined
        ? "Live"
        : `Live since ${cetTime(input.liveSince)} CET`;
  const details =
    state === "waiting"
      ? [...waitingLines(input.pending), `Prod runs ${short(prodSha)}`]
      : [commit, `Prod runs ${short(prodSha)}`];
  // The commit's status says nothing about work not yet committed on top of it.
  if (input.uncommitted) {
    return {
      ...base,
      label: "Uncommitted changes",
      tone: "muted",
      details: [`Last commit ${short(sha)}: ${status}`, ...details],
    };
  }
  return { ...base, label: status, tone: state === "waiting" ? "warning" : "good", details };
}

/**
 * One of the "… deploy" entries of a session's Snooze submenu: choosable only
 * while the commit waits for a deploy and no such snooze is pending; the
 * detail is the short commit, or why it is not.
 */
export function snoozeOption(
  state: DeployState,
  snoozed: boolean,
  sha: string,
  id: string = UNTIL_DEPLOYED.entry,
): SnoozeOption {
  if (snoozed) return { id, enabled: false, detail: "snoozed" };
  if (state === "waiting") return { id, enabled: true, detail: short(sha) };
  const detail = { "no-commits": "no commits yet", unmerged: "not merged", live: "live" }[state];
  return { id, enabled: false, detail };
}
