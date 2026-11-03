/**
 * "From an ODI support ticket…": the /support queue as a board, and a ticket
 * picked from it as a session that starts knowing the whole conversation, the
 * AI analysis and every picture — the Trello import, for ODI's own tickets.
 *
 * The board has a column per status, as /support has them. A ticket opens
 * over it to be read; picking one saves its pictures under `tickets/<id>/`,
 * hands up to twenty of them to the first turn, and starts the session in the
 * ODI checkout. The ticket then rides on that session's banner, where its menu
 * sets its status.
 *
 * There is no login. The queue is read with the support API key in prifly's
 * Vault: an api-token entry `odi-support-api-key` at level 1, issued from
 * Artemis Web → Settings → API keys and named under `vault` in the manifest.
 * It is read from the Vault for every call and never kept. Without it, or
 * when Artemis Web refuses it, the board is one row saying what to do in the
 * Vault. Which tickets each session was started from or linked to — a card's
 * "Link to session…" opens prifly's session picker — is `support.json`.
 */

import { dirname, join } from "node:path";
import type {
  ActionPicked,
  Decoration,
  DecorationAction,
  ExtensionApi,
  ExtensionSession,
  Launch,
  LaunchBoard,
  LaunchChoice,
  LauncherFlag,
  LaunchItem,
} from "./prifly-api";
import {
  attachment,
  type Creds,
  handoff,
  KeyForbidden,
  KeyRefused,
  queue,
  SETTABLE,
  STATUSES,
  type SupportSummary,
  setStatus,
  snooze,
  statusName,
  ticket,
  ticketUrl,
  unsnooze,
} from "./support-api";
import {
  handoffOf,
  isTicketKey,
  launcherFlag,
  matches,
  type SnoozeKind,
  safeName,
  short,
  snoozeActions,
  statusLabel,
  ticketFace,
  ticketItem,
  ticketKey,
  ticketName,
  ticketOf,
  ticketPrompt,
  toneOf,
  wakeLabel,
  wakeTime,
} from "./support-text";

/** The manifest's `launch` id. */
export const LAUNCHER = "support";

/** The Vault entry the support API key is read from; the manifest names it under `vault`. */
export const VAULT_ENTRY = "odi-support-api-key";

/** The one row of the board while there is no usable key. */
const SETUP_KEY = "setup:odi-vault-key";

/** There is no key to read: no such Vault entry, or this prifly has no Vault. */
export class KeyMissing extends Error {
  constructor() {
    super(MISSING_TEXT);
  }
}

const MISSING_TEXT =
  "Add the support API key to prifly's Vault as an api-token entry named odi-support-api-key at level 1. Issue it from Artemis Web → Settings → API keys.";

/** Big enough for a phone screenshot, small enough for a frame on the socket. */
const PICTURE_LIMIT = 4_000_000;
/** What one opening message will carry: how many pictures, and how much of them. */
const MOST_PICTURES = 20;
const PICTURES_LIMIT = 16_000_000;
const INLINE = new Set(["image/png", "image/jpeg", "image/gif", "image/webp"]);

/** The tickets (by number) each session was started from or linked to, oldest first. */
type Saved = { links: Record<string, string[]> };

export type Support = {
  api: ExtensionApi;
  /** ODI's address, "https://odi.artemisrec.com". */
  base: string;
  saved: Saved;
  tickets: SupportSummary[];
  /** Asked for again whenever the board or a chip changes. */
  redraw: () => void;
};

export async function loadSupport(
  api: ExtensionApi,
  base: string,
  redraw: () => void,
): Promise<Support> {
  const saved = (await Bun.file(join(api.folder, "support.json"))
    .json()
    .catch(() => null)) as { links?: unknown } | null;
  return {
    api,
    base,
    saved: { links: ticketLists(saved?.links) },
    tickets: [],
    redraw,
  };
}

/**
 * Each session's ticket numbers. A `support.json` from before a session could
 * carry several tickets holds one number as a string; it is read as a list of one.
 */
export function ticketLists(raw: unknown): Record<string, string[]> {
  const kept: Record<string, string[]> = {};
  if (typeof raw !== "object" || raw === null) return kept;
  for (const [session, value] of Object.entries(raw)) {
    const ids = (Array.isArray(value) ? value : [value]).filter(
      (id): id is string => typeof id === "string" && id !== "",
    );
    if (ids.length > 0) kept[session] = [...new Set(ids)];
  }
  return kept;
}

/** The ticket added to the session's, once; the ones it already carries stay. */
export function linkTicket(saved: Saved, sessionId: string, id: string): void {
  const ids = saved.links[sessionId] ?? [];
  if (!ids.includes(id)) saved.links[sessionId] = [...ids, id];
}

/** The ticket taken off the session; a session left with none is forgotten. */
export function unlinkTicket(saved: Saved, sessionId: string, id: string): void {
  const ids = (saved.links[sessionId] ?? []).filter((kept) => kept !== id);
  if (ids.length === 0) delete saved.links[sessionId];
  else saved.links[sessionId] = ids;
}

/** The key, read from the Vault now: never kept, so a replaced or removed entry takes effect at once. */
export async function creds(at: Support): Promise<Creds> {
  const token = (await at.api.vault?.read(VAULT_ENTRY))?.trim();
  if (token === undefined || token === "") throw new KeyMissing();
  return { base: at.base, token };
}

async function save(at: Support): Promise<void> {
  await Bun.write(join(at.api.folder, "support.json"), `${JSON.stringify(at.saved, null, 2)}\n`);
}

/** The queue as it is now; what was last seen stays when Artemis Web cannot be asked. */
export async function reloadSupport(at: Support): Promise<void> {
  at.tickets = await queue(await creds(at));
}

/**
 * The queue read again for the chips and the launcher's glow. Without a key
 * nothing is asked and nothing is shown: no tickets, no glow.
 */
export async function refreshTickets(at: Support): Promise<void> {
  await pruneLinks(at);
  try {
    await reloadSupport(at);
  } catch (caught) {
    if (caught instanceof KeyMissing) {
      at.tickets = [];
      return;
    }
    throw caught;
  }
}

/** The launcher's glow: red for an open ticket no session is working on, blue when each has one. */
export function supportFlag(at: Support): LauncherFlag | null {
  const known = new Set(at.api.sessions().map((session) => session.id));
  const worked = new Set(
    Object.entries(at.saved.links).flatMap(([sessionId, ids]) => (known.has(sessionId) ? ids : [])),
  );
  return launcherFlag(at.tickets, worked);
}

/** The chips: one per ticket the session was started from or linked to. */
export function supportChips(at: Support): Record<string, Decoration[]> {
  const known = new Set(at.api.sessions().map((session) => session.id));
  const byId = new Map(at.tickets.map((row) => [String(row.id), row]));
  const chips: Record<string, Decoration[]> = {};
  for (const [sessionId, ids] of Object.entries(at.saved.links)) {
    if (!known.has(sessionId)) continue;
    const drawn = ids.flatMap((id) => {
      const row = byId.get(id);
      if (row === undefined) return [];
      const face = chip(at, row);
      return [{ ...face, actions: [...(face.actions ?? []), unlinkAction(sessionId)] }];
    });
    if (drawn.length > 0) chips[sessionId] = drawn;
  }
  return chips;
}

/**
 * "Link to session…": prifly opens its session picker — every session,
 * searchable — and the action gets the chosen one, so a session that was not
 * started from the ticket can carry its chip.
 */
const LINK_ACTION: DecorationAction = { id: "link", label: "Link to session…", pick: "session" };

/** The chip's menu id prefix for taking it off its session; the full session id follows. */
const UNLINK_PREFIX = "unlink:";

function unlinkAction(sessionId: string): DecorationAction {
  return { id: `${UNLINK_PREFIX}${sessionId}`, label: "Unlink from this session" };
}

/** Whether a menu id is one of the ticket menu's link rows, on its card or its chip. */
export function isLinkAction(actionId: string): boolean {
  return actionId === LINK_ACTION.id || actionId.startsWith(UNLINK_PREFIX);
}

function chip(at: Support, row: SupportSummary): Decoration {
  return {
    key: ticketKey(row.id),
    // An older prifly without it draws its "dot" fallback.
    icon: "artemis",
    label: `${statusLabel(row)}: #${row.id} ${short(ticketName(row), 40)}`,
    tone: toneOf(row.effective_status),
    details: [
      `#${row.id} ${ticketName(row)}`,
      [row.reporter_name, row.reporter_group].filter((part) => part !== "").join(" · "),
      `${count(row.message_count, "message")} · ${count(row.picture_count, "picture")}${row.has_analysis ? " · AI analysis" : ""}`,
    ].filter((line) => line !== ""),
    url: ticketUrl(at.base, row.id),
    actions: [...statusActions(row.status), ...snoozeActions(row.effective_status)],
    launcher: LAUNCHER,
  };
}

function count(n: number, word: string): string {
  return `${n} ${word}${n === 1 ? "" : "s"}`;
}

/** "Set status → …" for every status a ticket can be set to, but the one it has. */
function statusActions(current: string) {
  return SETTABLE.filter((status) => status !== current).map((status) => ({
    id: `status:${status}`,
    label: `Set status → ${statusName(status)}`,
  }));
}

export function isSupportChip(key: string): boolean {
  return isTicketKey(key);
}

/** The board: a column per status, or the one row that says what is wrong with the key. */
export async function supportChoices(
  at: Support,
  query: string,
): Promise<LaunchChoice[] | LaunchBoard> {
  try {
    await reloadSupport(at);
  } catch (caught) {
    if (caught instanceof KeyMissing)
      return [setupRow("Add the support API key to the Vault", MISSING_TEXT)];
    if (caught instanceof KeyRefused)
      return [setupRow("Artemis Web refused the support API key", caught.message)];
    if (caught instanceof KeyForbidden)
      return [setupRow("Artemis Web refused this call", caught.message)];
    throw caught;
  }
  const words = query.trim().toLowerCase();
  return {
    columns: STATUSES,
    items: at.tickets
      .filter((row) => matches(row, words))
      .map((row) => started(ticketFace(row), sessionsOf(at, String(row.id)))),
  };
}

/** A row that is not a ticket: picking it only repeats what to do. */
function setupRow(title: string, detail: string): LaunchChoice {
  return { key: SETUP_KEY, title, group: "Set up", detail, tone: "warning" };
}

/** A ticket that already has a session: tinted, and picking it asks first. */
function started(face: LaunchChoice, sessions: ExtensionSession[]): LaunchChoice {
  const menu = {
    ...face,
    actions: [...statusActions(face.group ?? ""), ...snoozeActions(face.group ?? ""), LINK_ACTION],
  };
  if (sessions.length === 0) return menu;
  const names = sessions.map((session) => `“${short(session.title, 50)}”`).join(", ");
  return {
    ...menu,
    started: true,
    detail: `Already a session: ${names}`,
    input: {
      title: `Already a session: ${names}. Type “again” to start another one anyway.`,
      placeholder: "again",
    },
  };
}

function sessionsOf(at: Support, id: string): ExtensionSession[] {
  return at.api.sessions().filter((session) => at.saved.links[session.id]?.includes(id) === true);
}

/** One ticket, read whole, its pictures carried across to be looked at. */
export async function supportOpen(at: Support, key: string): Promise<LaunchItem> {
  const auth = await creds(at);
  const full = await ticket(auth, ticketOf(key));
  const shown = new Map<number, string>();
  for (const message of full.messages) {
    for (const file of message.attachments) {
      const got = await attachment(auth, file.id).catch(() => null);
      if (
        got === null ||
        !got.mediaType.startsWith("image/") ||
        got.bytes.byteLength > PICTURE_LIMIT
      )
        continue;
      shown.set(
        file.id,
        `data:${got.mediaType};base64,${Buffer.from(got.bytes).toString("base64")}`,
      );
    }
  }
  return ticketItem(at.base, full, shown);
}

/** Dragged into another column: the status it names, where Artemis Web lets a status be set. */
export async function supportMove(at: Support, key: string, column: string): Promise<void> {
  const id = ticketOf(key);
  if (!(SETTABLE as readonly string[]).includes(column)) {
    throw new Error(
      `“${statusName(column)}” is worked out by Artemis Web from the clock; it cannot be set by hand.`,
    );
  }
  await setStatus(await creds(at), id, column);
  at.api.log("support_status", { ticket: id, status: column });
  await reloadSupport(at);
  at.redraw();
}

/** The set-up row's reminder, or the ticket as a session's first prompt with its pictures. */
export async function supportLaunch(
  at: Support,
  key: string,
  input: string,
  again: boolean,
  cwd: string,
  machine: string | null = null,
): Promise<Launch> {
  if (key === SETUP_KEY) return { prompt: "", message: MISSING_TEXT };
  const id = ticketOf(key);
  const already = sessionsOf(at, id);
  if (already.length > 0 && input === "" && !again) {
    return {
      prompt: "",
      message: `#${id} is already a session: “${already[0]?.title ?? ""}”. Pick it on the board to start another one anyway.`,
    };
  }
  return await ticketLaunch(at, id, cwd, machine);
}

/**
 * A ticket, as a session starts from it: the hand-off as its first prompt,
 * every picture saved, and the pictures handed over with the message too —
 * in the turn because a session that has to go and open a screenshot often
 * does not, on disk because that is how it looks again later.
 */
async function ticketLaunch(
  at: Support,
  id: string,
  cwd: string,
  machine: string | null,
): Promise<Launch> {
  const auth = await creds(at);
  const [full, served] = await Promise.all([ticket(auth, id), handoff(auth, id)]);
  const folder = join(at.api.folder, "tickets", String(full.id));
  const files: string[] = [];
  const missing: string[] = [];
  const images: NonNullable<Launch["images"]> = [];
  let carried = 0;
  const all = full.messages.flatMap((message) => message.attachments);
  for (const [index, file] of all.entries()) {
    const got = await attachment(auth, file.id).catch(() => null);
    if (got === null) {
      missing.push(file.name);
      continue;
    }
    const path = join(folder, `${index + 1}-${safeName(file.name)}`);
    await Bun.write(path, got.bytes);
    files.push(path);
    if (!INLINE.has(got.mediaType) || images.length >= MOST_PICTURES) continue;
    const data = Buffer.from(got.bytes).toString("base64");
    if (carried + data.length > PICTURES_LIMIT) continue;
    carried += data.length;
    images.push({ mediaType: got.mediaType as "image/png", data });
  }
  at.api.log("support_launch", {
    ticket: full.id,
    files: files.length,
    carried: images.length,
    served: served !== null,
  });
  return {
    prompt: ticketPrompt({
      base: at.base,
      full,
      handoff: served ?? handoffOf(full),
      folder,
      files,
      missing,
      carried: images.length,
    }),
    cwd,
    // The checkout is often in WSL while prifly runs on Windows: the folder only exists there.
    machine,
    name: short(ticketName(full), 60),
    images,
  };
}

/** The ticket that session came from: remembered, so the chip finds its row. */
export async function supportLaunched(at: Support, key: string, sessionId: string): Promise<void> {
  const id = ticketOf(key);
  linkTicket(at.saved, sessionId, id);
  await save(at);
  if (!at.tickets.some((row) => String(row.id) === id))
    await reloadSupport(at).catch(() => undefined);
  at.redraw();
}

/**
 * A ticket's menu, from its chip or its card on the board: "Set status → …",
 * "Link to session…" with the session the reader picked, or "Unlink from
 * this session".
 */
export async function supportAction(
  at: Support,
  key: string,
  actionId: string,
  picked?: ActionPicked,
): Promise<string> {
  const id = ticketOf(key);
  if (actionId === LINK_ACTION.id) {
    // A prifly without the session picker calls this with nothing picked.
    if (picked === undefined) throw new Error("This prifly cannot pick a session yet: update it.");
    return await link(at, id, picked.sessionId);
  }
  if (actionId.startsWith(UNLINK_PREFIX))
    return await unlink(at, id, actionId.slice(UNLINK_PREFIX.length));
  if (actionId === "unsnooze") {
    await unsnooze(await creds(at), id);
    at.api.log("support_unsnooze", { ticket: id });
    await reloadSupport(at);
    at.redraw();
    return `#${id} is awake again.`;
  }
  if (actionId === "snooze:tomorrow" || actionId === "snooze:monday") {
    const kind: SnoozeKind = actionId === "snooze:monday" ? "monday" : "tomorrow";
    const until = wakeTime(kind);
    await snooze(await creds(at), id, until.toISOString());
    at.api.log("support_snooze", { ticket: id, until: until.toISOString() });
    await reloadSupport(at);
    at.redraw();
    return `#${id} snoozed until ${wakeLabel(until)}.`;
  }
  if (!actionId.startsWith("status:")) throw new Error(`Nothing to do for ${actionId}`);
  const status = actionId.slice("status:".length);
  await setStatus(await creds(at), id, status);
  at.api.log("support_status", { ticket: id, status });
  await reloadSupport(at);
  at.redraw();
  return `#${id} is now “${statusName(status)}”.`;
}

/**
 * A session that was not started from the ticket, given its chip anyway —
 * beside the tickets it already carries: one session often answers several
 * tickets about the same problem.
 */
async function link(at: Support, id: string, sessionId: string): Promise<string> {
  linkTicket(at.saved, sessionId, id);
  await save(at);
  if (!at.tickets.some((row) => String(row.id) === id))
    await reloadSupport(at).catch(() => undefined);
  at.redraw();
  at.api.log("support_linked", { ticket: id, session: sessionId.slice(0, 8) });
  return `Linked #${id} to ${sessionName(at, sessionId)}.`;
}

/** A link made by mistake, undone from the chip: the ticket itself is left alone in Artemis Web. */
async function unlink(at: Support, id: string, sessionId: string): Promise<string> {
  unlinkTicket(at.saved, sessionId, id);
  await save(at);
  at.redraw();
  at.api.log("support_unlinked", { ticket: id, session: sessionId.slice(0, 8) });
  return `Unlinked #${id} from ${sessionName(at, sessionId)}.`;
}

function sessionName(at: Support, sessionId: string): string {
  const title = at.api.sessions().find((session) => session.id === sessionId)?.title;
  return title === undefined ? sessionId.slice(0, 8) : `“${short(title, 50)}”`;
}

/** Forget links to sessions that no longer exist, so the file does not grow forever. */
export async function pruneLinks(at: Support): Promise<void> {
  const sessions = at.api.sessions();
  // Right after the host starts it may know no sessions yet; that is not "all deleted".
  if (sessions.length === 0) return;
  const known = new Set(sessions.map((session) => session.id));
  const kept = Object.fromEntries(
    Object.entries(at.saved.links).filter(([sessionId]) => known.has(sessionId)),
  );
  if (Object.keys(kept).length === Object.keys(at.saved.links).length) return;
  at.saved.links = kept;
  await save(at);
}

/** The ODI checkout a ticket's session starts in: the main worktree of the remembered git dir. */
export function checkoutOf(repoDir: string): string {
  if (repoDir === "") return "";
  return repoDir.endsWith("/.git") ? dirname(repoDir) : repoDir;
}
