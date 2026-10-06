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
 * Logging in is one row: paste a DRF token of a staff account. It is checked
 * against ODI before it is kept, in `auth.json` beside this file, readable
 * only by its owner. Which session came from which ticket is `support.json`.
 */

import { chmod } from "node:fs/promises";
import { dirname, join } from "node:path";
import type {
  Decoration,
  ExtensionApi,
  ExtensionSession,
  Launch,
  LaunchBoard,
  LaunchChoice,
  LaunchItem,
} from "./prifly-api";
import {
  attachment,
  type Creds,
  check,
  handoff,
  queue,
  SETTABLE,
  STATUSES,
  type SupportSummary,
  setStatus,
  statusName,
  ticket,
  ticketUrl,
} from "./support-api";
import {
  handoffOf,
  matches,
  short,
  ticketFace,
  ticketItem,
  ticketName,
  ticketPrompt,
  toneOf,
} from "./support-text";

/** The manifest's `launch` id. */
const LAUNCHER = "support";

/** A chip's key: the ticket's number behind this, so the deploy chip's keys never collide with it. */
const CHIP = "support:";

const KEYS = { token: "setup:odi-token", logout: "setup:odi-log-out" } as const;

/** Big enough for a phone screenshot, small enough for a frame on the socket. */
const PICTURE_LIMIT = 4_000_000;
/** What one opening message will carry: how many pictures, and how much of them. */
const MOST_PICTURES = 20;
const PICTURES_LIMIT = 16_000_000;
const INLINE = new Set(["image/png", "image/jpeg", "image/gif", "image/webp"]);

type Saved = { links: Record<string, string> };

export type Support = {
  api: ExtensionApi;
  /** ODI's address, "https://odi.artemisrec.com". */
  base: string;
  token: string | null;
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
  const auth = (await Bun.file(join(api.folder, "auth.json"))
    .json()
    .catch(() => null)) as { token?: string } | null;
  const saved = (await Bun.file(join(api.folder, "support.json"))
    .json()
    .catch(() => null)) as Partial<Saved> | null;
  return {
    api,
    base,
    token: auth?.token ?? null,
    saved: { links: saved?.links ?? {} },
    tickets: [],
    redraw,
  };
}

function creds(at: Support): Creds {
  if (at.token === null) throw new Error("Not logged in to ODI.");
  return { base: at.base, token: at.token };
}

async function save(at: Support): Promise<void> {
  await Bun.write(join(at.api.folder, "support.json"), `${JSON.stringify(at.saved, null, 2)}\n`);
}

/** The queue as it is now; what was last seen stays when ODI cannot be asked. */
export async function reloadSupport(at: Support): Promise<void> {
  if (at.token === null) return;
  at.tickets = await queue(creds(at));
}

/**
 * Whether there is anything on a banner that wants the queue kept fresh. Without
 * one, ODI is asked only when the board is opened: an enabled extension with
 * nothing to show should not ask every minute.
 */
export function hasLinks(at: Support): boolean {
  return Object.keys(at.saved.links).length > 0;
}

/** The chips: one ticket on each session started from it. */
export function supportChips(at: Support): Record<string, Decoration[]> {
  const known = new Set(at.api.sessions().map((session) => session.id));
  const byId = new Map(at.tickets.map((row) => [String(row.id), row]));
  const chips: Record<string, Decoration[]> = {};
  for (const [sessionId, id] of Object.entries(at.saved.links)) {
    const row = byId.get(id);
    if (row === undefined || !known.has(sessionId)) continue;
    chips[sessionId] = [chip(at, row)];
  }
  return chips;
}

function chip(at: Support, row: SupportSummary): Decoration {
  return {
    key: `${CHIP}${row.id}`,
    // An older prifly without it draws its "dot" fallback.
    icon: "life-buoy",
    label: `${statusName(row.effective_status)}: #${row.id} ${short(ticketName(row), 40)}`,
    tone: toneOf(row.effective_status),
    details: [
      `#${row.id} ${ticketName(row)}`,
      [row.reporter_name, row.reporter_group].filter((part) => part !== "").join(" · "),
      `${count(row.message_count, "message")} · ${count(row.picture_count, "picture")}${row.has_analysis ? " · AI analysis" : ""}`,
    ].filter((line) => line !== ""),
    url: ticketUrl(at.base, row.id),
    actions: statusActions(row.status),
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
  return key.startsWith(CHIP);
}

/** The board: the login row until there is a token, then a column per status. */
export async function supportChoices(
  at: Support,
  query: string,
): Promise<LaunchChoice[] | LaunchBoard> {
  if (at.token === null) return [loginRow()];
  await reloadSupport(at);
  const words = query.trim().toLowerCase();
  return {
    columns: STATUSES,
    items: at.tickets
      .filter((row) => matches(row, words))
      .map((row) => started(ticketFace(row), sessionsOf(at, String(row.id)))),
    actions: [
      {
        key: KEYS.logout,
        title: "Log out of ODI",
        group: "prifly",
        tone: "muted",
        detail: at.base,
      },
    ],
  };
}

function loginRow(): LaunchChoice {
  return {
    key: KEYS.token,
    title: "Paste your ODI API token",
    group: "Log in",
    detail:
      "A DRF token of a staff account: Django admin → Auth Token → Tokens. Checked against ODI, then kept on this machine only.",
    tone: "info",
    input: { title: "Your ODI API token", placeholder: "40 hex characters" },
  };
}

/** A ticket that already has a session: tinted, and picking it asks first. */
function started(face: LaunchChoice, sessions: ExtensionSession[]): LaunchChoice {
  const menu = { ...face, actions: statusActions(face.group ?? "") };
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
  return at.api.sessions().filter((session) => at.saved.links[session.id] === id);
}

/** One ticket, read whole, its pictures carried across to be looked at. */
export async function supportOpen(at: Support, key: string): Promise<LaunchItem> {
  const auth = creds(at);
  const full = await ticket(auth, key);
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

/** Dragged into another column: the status it names, where ODI lets a status be set. */
export async function supportMove(at: Support, key: string, column: string): Promise<void> {
  if (!(SETTABLE as readonly string[]).includes(column)) {
    throw new Error(
      `“${statusName(column)}” is worked out by ODI from the clock; it cannot be set by hand.`,
    );
  }
  await setStatus(creds(at), key, column);
  at.api.log("support_status", { ticket: key, status: column });
  await reloadSupport(at);
  at.redraw();
}

/** The login rows, or the ticket as a session's first prompt with its pictures. */
export async function supportLaunch(
  at: Support,
  key: string,
  input: string,
  again: boolean,
  cwd: string,
): Promise<Launch> {
  if (key === KEYS.token) return await logIn(at, input);
  if (key === KEYS.logout) return await logOut(at);
  const already = sessionsOf(at, key);
  if (already.length > 0 && input === "" && !again) {
    return {
      prompt: "",
      message: `#${key} is already a session: “${already[0]?.title ?? ""}”. Pick it on the board to start another one anyway.`,
    };
  }
  return await ticketLaunch(at, key, cwd);
}

async function logIn(at: Support, input: string): Promise<Launch> {
  const token = input.trim().replace(/^Token\s+/i, "");
  if (!/^[A-Za-z0-9]{20,}$/.test(token))
    throw new Error("That is not a token: paste the 40-character key.");
  // Asked of ODI before it is kept: a token that does not work fails here, where the reader is looking.
  await check({ base: at.base, token });
  at.token = token;
  const path = join(at.api.folder, "auth.json");
  await Bun.write(path, JSON.stringify({ token }, null, 2));
  await chmod(path, 0o600);
  at.api.log("support_logged_in", { base: at.base });
  await reloadSupport(at);
  return { prompt: "", message: "Logged in to ODI." };
}

async function logOut(at: Support): Promise<Launch> {
  await Bun.file(join(at.api.folder, "auth.json"))
    .delete()
    .catch(() => undefined);
  at.token = null;
  at.tickets = [];
  at.redraw();
  return { prompt: "", message: "Logged out. The token on this machine is gone." };
}

/**
 * A ticket, as a session starts from it: the hand-off as its first prompt,
 * every picture saved, and the pictures handed over with the message too —
 * in the turn because a session that has to go and open a screenshot often
 * does not, on disk because that is how it looks again later.
 */
async function ticketLaunch(at: Support, key: string, cwd: string): Promise<Launch> {
  const auth = creds(at);
  const [full, served] = await Promise.all([ticket(auth, key), handoff(auth, key)]);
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
    name: short(ticketName(full), 60),
    images,
  };
}

/** The ticket that session came from: remembered, so the chip finds its row. */
export async function supportLaunched(at: Support, key: string, sessionId: string): Promise<void> {
  at.saved.links[sessionId] = key;
  await save(at);
  if (!at.tickets.some((row) => String(row.id) === key))
    await reloadSupport(at).catch(() => undefined);
  at.redraw();
}

/** "Set status → …", from a chip or from a card's menu on the board. */
export async function supportAction(at: Support, key: string, actionId: string): Promise<string> {
  const id = key.startsWith(CHIP) ? key.slice(CHIP.length) : key;
  if (!actionId.startsWith("status:")) throw new Error(`Nothing to do for ${actionId}`);
  const status = actionId.slice("status:".length);
  await setStatus(creds(at), id, status);
  at.api.log("support_status", { ticket: id, status });
  await reloadSupport(at);
  at.redraw();
  return `#${id} is now “${statusName(status)}”.`;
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

/** A file name that is only a file name: no folders, no surprises. */
function safeName(name: string): string {
  const cleaned = name.replaceAll(/[^A-Za-z0-9._-]+/g, "-").replace(/^[-.]+/, "");
  return cleaned === "" ? "attachment" : cleaned.slice(0, 80);
}
