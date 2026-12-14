/**
 * ODI deploys, in prifly.
 *
 * Every session in an ODI checkout carries a deploy chip: not merged, on
 * master and waiting for a deploy, or live since a time. The chip's menu snoozes
 * the session until its commit is live; the poll that sees it live wakes the
 * session with a message that asks it to check Loki, Sentry and the prod DB.
 * `odi-snooze-until-deployed` (bin/) does the same from inside a session. The
 * Undeployed window lists what master has that prod does not, by session.
 *
 * "From an ODI support ticket…" (`support.ts`) starts a session from a /support
 * ticket, and keeps the ticket on that session's banner beside its deploy chip.
 */

import { watch } from "node:fs";
import { mkdir } from "node:fs/promises";
import { queueAll } from "./ask-snooze";
import {
  CUSTOM,
  cetDateTime,
  delayByAction,
  delayByEntry,
  deployChip,
  ENTRY_IDS,
  fillMessage,
  parseWait,
  sessionOfKey,
  short,
  snoozeLabel,
  snoozeOption,
  WAIT_FIELDS,
  waitFromFields,
  waitText,
  wakingLabel,
} from "./deploy";
import * as git from "./git";
import { openUrl } from "./open-url";
import { commitUrl, poll, type Snapshot } from "./poll";
import type {
  ActionPicked,
  Decoration,
  ExtensionApi,
  Launch,
  LaunchBoard,
  LaunchChoice,
  LaunchItem,
  PanelRequest,
  SnoozeOption,
} from "./prifly-api";
import { addProdDataChips } from "./prod-data";
import { drain, queueDir, type Snooze } from "./queue";
import { watchCheckout } from "./ref-watch";
import { nudgeReleaseNotes } from "./release-note";
import { usePreviewMachine } from "./release-note-preview";
import { createStaging, refreshSessions, type Staging } from "./staging-io";
import { type Config, odiBase, readConfig, readState, type State, writeState } from "./state";
import {
  checkoutOf,
  isLinkAction,
  isSupportChip,
  LAUNCHER,
  loadSupport,
  refreshTickets,
  type Support,
  supportAction,
  supportChips,
  supportChoices,
  supportFlag,
  supportLaunch,
  supportLaunched,
  supportMove,
  supportOpen,
} from "./support";
import { odiTools } from "./tools";
import { wakeMessage } from "./wake-message";

type World = {
  api: ExtensionApi;
  config: Config;
  state: State;
  snapshot: Snapshot | null;
  error: string | null;
  running: boolean;
  /** A tick was asked for while one ran: it runs once more when that one ends. */
  again: boolean;
  /** The git dir (and its machine) whose branches `unwatchBranches` stops following; "" for none. */
  watchedRepo: string;
  watchedMachine: string | null;
  unwatchBranches: () => void;
  /** The support-ticket launcher and the tickets on banners. */
  support: Support;
  staging: Staging;
};

let world: World | null = null;

export async function activate(api: ExtensionApi): Promise<() => void> {
  const config = await readConfig(api.folder);
  usePreviewMachine(config.previewMachine);
  const state = await readState(api.folder);
  const current: World = {
    api,
    config,
    state,
    snapshot: null,
    error: null,
    running: false,
    again: false,
    watchedRepo: "",
    watchedMachine: null,
    unwatchBranches: () => undefined,
    support: await loadSupport(api, odiBase(config), () => show(current)),
    staging: createStaging({
      api,
      repo: config.repo,
      state,
      save: () => writeState(api.folder, state),
      onChange: () => show(current),
    }),
  };
  world = current;
  git.useHost(api);
  api.log("activated", await git.version(import.meta.dir));
  await mkdir(queueDir(api.folder), { recursive: true });
  // A request from `odi-snooze-until-deployed` is picked up at once, not at the next poll.
  const watcher = watch(queueDir(api.folder), () => void tick(current));
  api.tools?.register(odiTools(api, current.support.auth));
  // The Prod data chip follows an app starting or stopping at once, not at the next poll.
  api.onSessionApps?.(() => show(current));
  await tick(current);
  const timer = setInterval(() => void tick(current), current.config.refreshSeconds * 1000);
  return () => {
    clearInterval(timer);
    watcher.close();
    current.unwatchBranches();
    current.staging.dispose();
    git.useHost(null);
    world = null;
  };
}

/**
 * A commit or a land in the ODI checkout is polled for a moment later, not at
 * the next timer tick, so the chip and the snooze entries follow it at once.
 */
function followBranches(at: World): void {
  const { repoDir, repoMachine } = at.state;
  if (repoDir === at.watchedRepo && repoMachine === at.watchedMachine) return;
  at.unwatchBranches();
  at.watchedRepo = repoDir;
  at.watchedMachine = repoMachine;
  at.unwatchBranches = watchCheckout(repoDir, repoMachine, () => void tick(at));
}

async function tick(at: World): Promise<void> {
  if (at.running) {
    // Whatever asked for this one changed after the running poll read it.
    at.again = true;
    return;
  }
  at.running = true;
  at.again = false;
  try {
    // Not awaited: a snooze card can stay up for hours, and its answer is handled when it comes.
    void queueAll(at, await drain(at.api.folder));
    await refreshSupport(at);
    const { snapshot, prod, repoDir, repoMachine } = await poll(
      at.config,
      at.state,
      at.api.sessions(),
      Date.now(),
    );
    at.snapshot = snapshot;
    void refreshSessions(at.staging, at.api, snapshot.sessions);
    at.error = null;
    at.state.repoDir = repoDir;
    at.state.repoMachine = repoMachine;
    followBranches(at);
    await wake(at, prod, repoDir, repoMachine);
    await nudgeReleaseNotes(at, snapshot.groups, repoDir, repoMachine);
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
    if (at.again) void tick(at);
  }
}

/**
 * The tickets on banners, read again; a failure is logged and the chips keep
 * what was last seen. Apart from the deploy poll, so neither stops the other.
 */
async function refreshSupport(at: World): Promise<void> {
  try {
    await refreshTickets(at.support);
  } catch (caught) {
    at.api.log("support_refresh_failed", {
      message: caught instanceof Error ? caught.message : String(caught),
    });
  }
  show(at);
}

/**
 * Every snooze whose commit prod now contains, and whose delay since the
 * deploy has run out, is woken with its message and dropped. One still inside
 * its delay is relabelled with when it wakes, once.
 */
export async function wake(
  at: Pick<World, "api" | "state">,
  prod: string,
  repoDir: string,
  repoMachine: string | null,
): Promise<void> {
  const now = Date.now();
  const kept: Snooze[] = [];
  for (const entry of at.state.snoozes) {
    const session = at.api.sessions().find((one) => one.id === entry.sessionId);
    const cwd = session?.cwd || repoDir;
    // The machine goes with the folder: a session without a cwd is checked in the repo's.
    const machine = session?.cwd ? (session.machine ?? null) : repoMachine;
    let live = false;
    try {
      live = await git.isAncestor(cwd, entry.sha, prod, machine);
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
    if (delayed(at, entry, since, now)) {
      kept.push(entry);
      continue;
    }
    const { delivered } = await at.api.prompt(
      entry.sessionId,
      fillMessage(entry.message, entry.sha, since),
      { kind: "deploy", sha: entry.sha },
    );
    if (delivered) at.api.log("woke", { session: entry.sessionId, sha: entry.sha });
    else kept.push(entry);
  }
  at.state.snoozes = kept;
}

/**
 * Whether a snooze whose commit is live since `since` still sleeps out its
 * delay. The first poll that says so saves when it wakes and puts that time on
 * the snooze's label.
 */
function delayed(at: Pick<World, "api">, entry: Snooze, since: number, now: number): boolean {
  const wakeAt = entry.wakeAt ?? since + entry.delayMs;
  if (now >= wakeAt) return false;
  if (entry.wakeAt === undefined) {
    entry.wakeAt = wakeAt;
    at.api.snooze(entry.sessionId, { until: null, label: wakingLabel(entry.sha, since, wakeAt) });
  }
  return true;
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
  const bySession: Record<string, Decoration[]> = supportChips(at.support);
  at.api.flag(LAUNCHER, supportFlag(at.support));
  addProdDataChips(bySession, at.api);
  if (snapshot === null) {
    at.api.show(bySession, []);
    return;
  }
  for (const row of snapshot.sessions) {
    bySession[row.id] = [
      ...(bySession[row.id] ?? []),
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
        eachTime: at.api.features?.includes("each-time") === true,
      }),
      at.staging.chip(row.id),
    ];
  }
  const total: Decoration = {
    key: "undeployed",
    icon: "cloud",
    label: snapshot.count === 0 ? "All deployed" : `${snapshot.count} undeployed`,
    tone: snapshot.count === 0 ? "good" : "warning",
    details: [`Prod runs ${short(snapshot.prodSha)}`],
    url: snapshot.compareUrl,
    panel: "undeployed",
  };
  at.api.show(bySession, [total]);
  at.api.snoozeOptions(snoozeOptions(at, snapshot));
}

/** The "… deploy" entries for every ODI session: choosable only while its commit waits for a deploy. */
function snoozeOptions(at: World, snapshot: Snapshot): Record<string, SnoozeOption[]> {
  const snoozed = new Set(at.state.snoozes.map((entry) => entry.sessionId));
  return Object.fromEntries(
    snapshot.sessions.map((row) => [
      row.id,
      ENTRY_IDS.map((entry) => snoozeOption(row.state, snoozed.has(row.id), row.sha, entry)),
    ]),
  );
}

export async function action(
  key: string,
  actionId: string,
  picked?: ActionPicked,
): Promise<string | undefined> {
  const at = here();
  if (at.staging.owns(key)) return at.staging.action(key, actionId);
  // A ticket's menu, on its chip or on its card on the board.
  if (isSupportChip(key) || actionId.startsWith("status:") || isLinkAction(actionId))
    return supportAction(at.support, key, actionId, picked);
  const snapshot = at.snapshot;
  if (snapshot === null) throw new Error("Prod has not been read yet.");
  if (actionId === "log") {
    const opened = await openUrl(at.api, snapshot.compareUrl);
    return opened ? `Opened ${snapshot.compareUrl}` : `Could not open ${snapshot.compareUrl}`;
  }
  if (actionId === "wake-message") {
    return snoozeUntilDeployed(at, snapshot, sessionOfKey(key), 0, true);
  }
  const sessionId = sessionOfKey(key);
  const delayMs =
    actionId === CUSTOM.action ? await askWait(at, sessionId) : delayByAction(actionId);
  if (delayMs === null) return undefined;
  if (delayMs === undefined) throw new Error(`Nothing to do for ${actionId}`);
  return snoozeUntilDeployed(at, snapshot, sessionId, delayMs);
}

/** The Snooze submenu's "… deploy" entries: the same flow as the chip's "Snooze until … deploy". */
export async function snooze(entryId: string, sessionId: string): Promise<void> {
  const at = here();
  const snapshot = at.snapshot;
  if (snapshot === null) throw new Error("Prod has not been read yet.");
  const delayMs = entryId === CUSTOM.entry ? await askWait(at, sessionId) : delayByEntry(entryId);
  if (delayMs === null) return;
  if (delayMs === undefined) throw new Error(`Nothing to do for ${entryId}`);
  await snoozeUntilDeployed(at, snapshot, sessionId, delayMs);
}

/**
 * "Custom delay after deploy…": how long after the deploy to wake, as days,
 * hours and minutes (`WAIT_FIELDS`); null when the reader cancelled. A prifly
 * without number fields answers with the text box's text instead, which is
 * then read, and asked again, as a typed wait.
 */
async function askWait(at: World, sessionId: string): Promise<number | null> {
  const answer = await at.api.dialog({
    sessionId,
    title: "Snooze until a while after deploy",
    description: "How long after prod's x-app-version contains this session's commit to wake it.",
    text: "2",
    rows: 1,
    hint: "Wakes that long after it is live.",
    confirm: "Next",
    numbers: WAIT_FIELDS,
  });
  if (answer === null) return null;
  if (typeof answer !== "string") return waitFromFields(answer.numbers);
  return askTypedWait(at, sessionId, answer);
}

/** The text box: a number of days, or with a unit (`parseWait`), asked until it reads as one. */
async function askTypedWait(at: World, sessionId: string, typed: string): Promise<number | null> {
  let text = typed;
  let problem = "";
  for (;;) {
    const ms = parseWait(text);
    if (ms !== null) return ms;
    problem = `"${text.trim()}" is not a wait. `;
    const answer = await at.api.dialog({
      sessionId,
      title: "Snooze until a while after deploy",
      description: `${problem}How long after the deploy to wake this session: a number of days, or with a unit.`,
      text,
      rows: 1,
      hint: "2 = two days · 1.5 · 3d · 12h · 90m — at most 60 days.",
      confirm: "Next",
    });
    if (answer === null) return null;
    text = answer;
  }
}

/**
 * Snooze the session until its commit is live, and `delayMs` after. The wake
 * message is the standing one when saved, else asked for (`wake-message.ts`);
 * `change` always asks, on the standing message — the chip's "Change wake
 * message…". Where the commit cannot be snoozed on (live, no commits),
 * `change` only saves it.
 */
async function snoozeUntilDeployed(
  at: World,
  snapshot: Snapshot,
  sessionId: string,
  delayMs: number,
  change = false,
): Promise<string | undefined> {
  const row = snapshot.sessions.find((entry) => entry.id === sessionId);
  if (row === undefined) throw new Error(`No ODI session ${sessionId}`);
  const sha8 = short(row.sha);
  const when = delayMs === 0 ? "once" : `${waitText(delayMs)} after`;
  const message = await wakeMessage(
    at.state,
    (spec) => at.api.dialog(spec),
    {
      sessionId,
      title: `Snooze ${snoozeLabel(row.sha, delayMs).replace("Until", "until")}`,
      description: `Wakes this session with the message below ${when} prod's x-app-version contains ${sha8}.`,
      rows: 10,
      hint: "{sha} and {deployed_at} are filled in at wake time.",
      confirm: "Snooze",
    },
    change,
  );
  if (message === null) return undefined;
  const snoozable = row.state === "waiting";
  if (snoozable) {
    // The reader's own click: no card, the host allows `snooze` here.
    const request = { sessionId: row.id, sha: row.sha, message, delayMs };
    at.state.snoozes = [...at.state.snoozes.filter((entry) => entry.sessionId !== row.id), request];
    at.api.snooze(row.id, { until: null, label: snoozeLabel(row.sha, delayMs) });
  }
  await writeState(at.api.folder, at.state);
  show(at);
  if (snoozable) return `Snoozed ${snoozeLabel(row.sha, delayMs).replace("Until", "until")}.`;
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

/** The support-ticket launcher's board: one row about signing in to Artemis Web until there is a valid sign-in. */
export function choices(_launchId: string, query: string): Promise<LaunchChoice[] | LaunchBoard> {
  return supportChoices(here().support, query);
}

/** A click on any of this extension's chips lands here, the deploy chip's too: only a ticket's key is a ticket. */
export function open(_launchId: string, key: string): Promise<LaunchItem> {
  const at = here();
  if (at.staging.owns(key)) return Promise.resolve(at.staging.item(key));
  if (!key.startsWith("deploy:")) return supportOpen(at.support, key);
  const snapshot = at.snapshot;
  const row = snapshot?.sessions.find((session) => session.id === sessionOfKey(key));
  if (snapshot === null || row === undefined) {
    return Promise.resolve({ title: "Deploy", markdown: "Prod has not been read yet." });
  }
  return Promise.resolve({
    title: `Deploy · ${short(row.sha)} ${row.subject}`.trim(),
    url: snapshot.compareUrl,
    markdown: [
      `Commit ${short(row.sha)}: ${row.state}`,
      `Prod runs ${short(snapshot.prodSha)}; ${snapshot.count} undeployed commits on master.`,
    ].join("\n\n"),
  });
}

export function move(_launchId: string, key: string, column: string): Promise<void> {
  return supportMove(here().support, key, column);
}

/** A ticket's session starts in the ODI checkout this extension already follows. */
export function launch(
  _launchId: string,
  key: string,
  input: string,
  how?: { again: boolean },
): Promise<Launch> {
  const at = here();
  return supportLaunch(
    at.support,
    key,
    input,
    how?.again === true,
    checkoutOf(at.state.repoDir),
    at.state.repoMachine,
  );
}

export function launched(_launchId: string, key: string, sessionId: string): Promise<void> {
  return supportLaunched(here().support, key, sessionId);
}

function here(): World {
  if (world === null) throw new Error("The ODI deploys extension is not running");
  return world;
}
