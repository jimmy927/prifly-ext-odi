/**
 * ODI deploys, in prifly.
 *
 * Every session in an ODI checkout carries a deploy chip: not merged, on
 * master and waiting for a deploy, or live since a time. The chip's menu snoozes
 * the session until its commit is live; the poll that sees it live wakes the
 * session with a message that asks it to check Loki, Sentry and the prod DB.
 * `odi-snooze-until-deployed` (bin/) does the same from inside a session. The
 * Undeployed window lists what master has that prod does not, by session.
 */

import { watch } from "node:fs";
import { mkdir } from "node:fs/promises";
import {
  cetDateTime,
  deployChip,
  fillMessage,
  SNOOZE_ENTRY,
  sessionOfKey,
  short,
  snoozeOption,
} from "./deploy";
import * as git from "./git";
import { openBrowser } from "./open-browser";
import { commitUrl, poll, type Snapshot } from "./poll";
import type { Decoration, ExtensionApi, PanelRequest, SnoozeOption } from "./prifly-api";
import { drain, queueDir, type Snooze } from "./queue";
import { type Config, readConfig, readState, type State, writeState } from "./state";
import { wakeMessage } from "./wake-message";

type World = {
  api: ExtensionApi;
  config: Config;
  state: State;
  snapshot: Snapshot | null;
  error: string | null;
  running: boolean;
};

let world: World | null = null;

export async function activate(api: ExtensionApi): Promise<() => void> {
  const current: World = {
    api,
    config: await readConfig(api.folder),
    state: await readState(api.folder),
    snapshot: null,
    error: null,
    running: false,
  };
  world = current;
  await mkdir(queueDir(api.folder), { recursive: true });
  // A request from `odi-snooze-until-deployed` is picked up at once, not at the next poll.
  const watcher = watch(queueDir(api.folder), () => void tick(current));
  await tick(current);
  const timer = setInterval(() => void tick(current), current.config.refreshSeconds * 1000);
  return () => {
    clearInterval(timer);
    watcher.close();
    world = null;
  };
}

async function tick(at: World): Promise<void> {
  if (at.running) return;
  at.running = true;
  try {
    for (const request of await drain(at.api.folder)) queue(at, request);
    const { snapshot, prod, repoDir } = await poll(
      at.config,
      at.state,
      at.api.sessions(),
      Date.now(),
    );
    at.snapshot = snapshot;
    at.error = null;
    at.state.repoDir = repoDir;
    await wake(at, prod, repoDir);
    prune(at);
    show(at);
  } catch (caught) {
    // Prod unreachable, a failed fetch, a commit this checkout lacks: said in
    // the panel and the log, and tried again on the next tick.
    at.error = caught instanceof Error ? caught.message : String(caught);
    at.api.log("poll_failed", { message: at.error });
  } finally {
    await writeState(at.api.folder, at.state);
    at.running = false;
  }
}

/** A snooze, taken from the chip or from the tool: the session sleeps until its commit is live. */
function queue(at: World, request: Snooze): void {
  at.state.snoozes = [
    ...at.state.snoozes.filter((entry) => entry.sessionId !== request.sessionId),
    request,
  ];
  at.api.snooze(request.sessionId, { until: null, label: `Until ${short(request.sha)} is live` });
}

/** Every snooze whose commit prod now contains is woken with its message, and dropped. */
async function wake(at: World, prod: string, repoDir: string): Promise<void> {
  const now = Date.now();
  const kept: Snooze[] = [];
  for (const entry of at.state.snoozes) {
    const cwd = at.api.sessions().find((session) => session.id === entry.sessionId)?.cwd || repoDir;
    let live = false;
    try {
      live = await git.isAncestor(cwd, entry.sha, prod);
    } catch (caught) {
      // A commit this checkout does not have: it stays snoozed, and the log says why.
      at.api.log("snooze_check_failed", { sha: entry.sha, message: String(caught) });
    }
    if (!live) {
      kept.push(entry);
      continue;
    }
    at.state.liveSince[entry.sha] ??= now;
    const since = at.state.liveSince[entry.sha] ?? now;
    const { delivered } = await at.api.prompt(
      entry.sessionId,
      fillMessage(entry.message, entry.sha, since),
    );
    if (delivered) at.api.log("woke", { session: entry.sessionId, sha: entry.sha });
    else kept.push(entry);
  }
  at.state.snoozes = kept;
}

/** `liveSince` only keeps commits a session or a snooze still points at. */
function prune(at: World): void {
  const wanted = new Set([
    ...(at.snapshot?.sessions.map((row) => row.sha) ?? []),
    ...at.state.snoozes.map((entry) => entry.sha),
  ]);
  for (const sha of Object.keys(at.state.liveSince)) {
    if (!wanted.has(sha)) delete at.state.liveSince[sha];
  }
}

function show(at: World): void {
  const snapshot = at.snapshot;
  if (snapshot === null) return;
  const bySession: Record<string, Decoration[]> = {};
  for (const row of snapshot.sessions) {
    bySession[row.id] = [
      deployChip({
        sessionId: row.id,
        state: row.state,
        sha: row.sha,
        subject: row.subject,
        prodSha: snapshot.prodSha,
        undeployed: snapshot.count,
        liveSince: at.state.liveSince[row.sha],
        compareUrl: snapshot.compareUrl,
        uncommitted: row.uncommitted,
        standingMessage: at.state.wakeMessage !== null,
      }),
    ];
  }
  const total: Decoration = {
    key: "undeployed",
    icon: "cloud",
    label: `${snapshot.count} undeployed`,
    tone: snapshot.count === 0 ? "good" : "warning",
    details: [`Prod runs ${short(snapshot.prodSha)}`],
    url: snapshot.compareUrl,
  };
  at.api.show(bySession, [total]);
  at.api.snoozeOptions(snoozeOptions(at, snapshot));
}

/** "Until deployed" for every ODI session: choosable only while its commit waits for a deploy. */
function snoozeOptions(at: World, snapshot: Snapshot): Record<string, SnoozeOption[]> {
  const snoozed = new Set(at.state.snoozes.map((entry) => entry.sessionId));
  return Object.fromEntries(
    snapshot.sessions.map((row) => [
      row.id,
      [snoozeOption(row.state, snoozed.has(row.id), row.sha)],
    ]),
  );
}

export async function action(key: string, actionId: string): Promise<string | undefined> {
  const at = here();
  const snapshot = at.snapshot;
  if (snapshot === null) throw new Error("Prod has not been read yet.");
  if (actionId === "log") {
    await openBrowser(snapshot.compareUrl);
    return `Opened ${snapshot.compareUrl}`;
  }
  if (actionId === "wake-message") {
    return snoozeUntilDeployed(at, snapshot, sessionOfKey(key), true);
  }
  if (actionId !== "snooze") throw new Error(`Nothing to do for ${actionId}`);
  return snoozeUntilDeployed(at, snapshot, sessionOfKey(key));
}

/** The Snooze submenu's "Until deployed": the same flow as the chip's "Snooze until deployed". */
export async function snooze(entryId: string, sessionId: string): Promise<void> {
  const at = here();
  const snapshot = at.snapshot;
  if (snapshot === null) throw new Error("Prod has not been read yet.");
  if (entryId !== SNOOZE_ENTRY) throw new Error(`Nothing to do for ${entryId}`);
  await snoozeUntilDeployed(at, snapshot, sessionId);
}

/**
 * Snooze the session until its commit is live. The wake message is the
 * standing one when saved, else asked for (`wake-message.ts`); `change` always
 * asks, on the standing message — the chip's "Change wake message…". Where the
 * commit cannot be snoozed on (live, no commits), `change` only saves it.
 */
async function snoozeUntilDeployed(
  at: World,
  snapshot: Snapshot,
  sessionId: string,
  change = false,
): Promise<string | undefined> {
  const row = snapshot.sessions.find((entry) => entry.id === sessionId);
  if (row === undefined) throw new Error(`No ODI session ${sessionId}`);
  const sha8 = short(row.sha);
  const message = await wakeMessage(
    at.state,
    (spec) => at.api.dialog(spec),
    {
      sessionId,
      title: `Snooze until ${sha8} is live`,
      description: `Wakes this session with the message below once prod's x-app-version contains ${sha8}.`,
      rows: 10,
      hint: "{sha} and {deployed_at} are filled in at wake time.",
      confirm: "Snooze",
    },
    change,
  );
  if (message === null) return undefined;
  const snoozable = row.state === "waiting";
  if (snoozable) queue(at, { sessionId: row.id, sha: row.sha, message });
  await writeState(at.api.folder, at.state);
  show(at);
  if (snoozable) return `Snoozed until ${sha8} is live.`;
  return at.state.wakeMessage === null ? "Wake message cleared." : "Wake message saved.";
}

/** The Undeployed window's one request, `api/status`: the last poll, times in CET. */
export function panel(_panelId: string, request: PanelRequest): unknown {
  const at = here();
  if (request.path !== "status") throw new Error(`No such request: ${request.path}`);
  const snapshot = at.snapshot;
  const base = { error: at.error, loading: snapshot === null && at.error === null };
  if (snapshot === null) return base;
  return {
    ...base,
    prodSha: snapshot.prodSha,
    prodSince: snapshot.prodSince === null ? null : cetDateTime(snapshot.prodSince),
    readAt: cetDateTime(snapshot.at),
    count: snapshot.count,
    compareUrl: snapshot.compareUrl,
    groups: snapshot.groups.map((group) => ({
      session: group.session,
      commits: group.commits.map((commit) => ({
        sha: commit.sha,
        short: short(commit.sha),
        author: commit.author,
        subject: commit.subject,
        url: commitUrl(at.config.repo, commit.sha),
      })),
    })),
  };
}

function here(): World {
  if (world === null) throw new Error("The ODI deploys extension is not running");
  return world;
}
