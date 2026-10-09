/**
 * A support ticket as words: the card on the board, the ticket opened over it,
 * and the first prompt of a session started from it.
 *
 * The prompt's body is ODI's own hand-off — the text "Export to workflow"
 * sends: the conversation, then every finished AI analysis and every answered
 * follow-up, and none of the drafted customer replies. `handoffOf` writes the
 * same thing from the ticket for an ODI that does not serve it yet.
 */

import type {
  DecorationTone,
  LaunchBadges,
  LaunchChoice,
  LauncherFlag,
  LaunchItem,
  LaunchItemFile,
  LaunchItemNote,
} from "./prifly-api";
import { type SupportSummary, type SupportTicket, statusName, ticketUrl } from "./support-api";

/**
 * A ticket's key, on its card and on its chip alike: prifly puts a chip that
 * opens the session on every card whose key a session's chip carries. The
 * prefix keeps it apart from the deploy chip's keys.
 */
const KEY_PREFIX = "support:";

export function ticketKey(id: number | string): string {
  return `${KEY_PREFIX}${id}`;
}

/** The ticket's number from a card's or chip's key; a bare number, from an older prifly, as is. */
export function ticketOf(key: string): string {
  return key.startsWith(KEY_PREFIX) ? key.slice(KEY_PREFIX.length) : key;
}

export function isTicketKey(key: string): boolean {
  return key.startsWith(KEY_PREFIX);
}

/** "2026-10-05T16:39:…" → "05 Oct", as /support writes a date. */
export function shortDate(iso: string): string {
  const at = new Date(iso);
  if (Number.isNaN(at.getTime())) return "";
  return `${String(at.getDate()).padStart(2, "0")} ${at.toLocaleString("en", { month: "short" })}`;
}

/** "2026-10-05 16:39", in the reader's own zone. */
export function stamp(iso: string): string {
  const at = new Date(iso);
  if (Number.isNaN(at.getTime())) return "";
  const pad = (n: number) => String(n).padStart(2, "0");
  return `${at.getFullYear()}-${pad(at.getMonth() + 1)}-${pad(at.getDate())} ${pad(at.getHours())}:${pad(at.getMinutes())}`;
}

/** What a ticket is called: the short label ODI wrote for it, else the reporter's first line. */
export function ticketName(row: { label: string; title: string }): string {
  return row.label.trim() === "" ? row.title.trim() : row.label.trim();
}

export function short(text: string, max: number): string {
  return text.length <= max ? text : `${text.slice(0, max - 1)}…`;
}

/** Finished as far as the queue is concerned: drawn in the quiet colour. */
const FINISHED = new Set(["stalled", "ended_by_reporter", "resolved"]);

export function toneOf(status: string): DecorationTone {
  if (FINISHED.has(status)) return "muted";
  return status === "new" ? "warning" : "info";
}

/** The statuses where the next move is support's. */
const ON_SUPPORT = new Set(["new", "waiting_on_support"]);

/**
 * The launcher button's glow: red while any open ticket has no session, blue
 * once every open ticket has one, out when nothing is open. Open is what waits
 * on support: new or waiting for support. Waiting for customer does not.
 */
export function launcherFlag(
  rows: readonly SupportSummary[],
  worked: ReadonlySet<string>,
): LauncherFlag | null {
  const open = rows.filter((row) => ON_SUPPORT.has(row.effective_status));
  const unworked = open.filter((row) => !worked.has(String(row.id)));
  if (unworked.length > 0)
    return { tone: "critical", hint: `${tickets(unworked.length)} without a session` };
  if (open.length > 0) return { tone: "info", hint: `${tickets(open.length)}, all with a session` };
  return null;
}

function tickets(n: number): string {
  return `${n} open ticket${n === 1 ? "" : "s"}`;
}

/** One ticket as a card: number and name, the reporter's group and date, the counts, the reporter. */
export function ticketFace(row: SupportSummary): LaunchChoice {
  const badges: LaunchBadges = { comments: row.message_count, attachments: row.picture_count };
  return {
    key: ticketKey(row.id),
    title: `#${row.id} ${ticketName(row)}`,
    group: row.effective_status,
    detail: [row.reporter_group, shortDate(row.created)].filter((part) => part !== "").join(" · "),
    tone: toneOf(row.effective_status),
    // A purple stripe: an AI analysis is waiting on it.
    stripes: row.has_analysis ? ["purple"] : [],
    people: row.reporter_name === "" ? [] : [row.reporter_name],
    badges,
  };
}

/** Title, reporter, group and number: what a person would filter by. */
export function matches(row: SupportSummary, words: string): boolean {
  if (words === "") return true;
  const haystack = [
    `#${row.id}`,
    String(row.id),
    row.title,
    row.label,
    row.reporter_name,
    row.reporter_group,
  ]
    .join(" ")
    .toLowerCase();
  return words.split(/\s+/).every((word) => haystack.includes(word));
}

/** The pictures fetched for showing, by ODI's attachment id, as `data:` URIs. */
export type Shown = ReadonlyMap<number, string>;

/**
 * One ticket, read: the opening message as the description, everything said
 * after it as the conversation, then each analysis and each follow-up. Every
 * picture is drawn where it was attached and listed under Files.
 */
export function ticketItem(base: string, full: SupportTicket, shown: Shown): LaunchItem {
  const [first, ...rest] = full.messages;
  const files: LaunchItemFile[] = full.messages.flatMap((message) =>
    message.attachments.map((file) => ({
      id: String(file.id),
      name: file.name,
      data: shown.get(file.id) ?? "",
      at: shortDate(file.created),
    })),
  );
  const notes: LaunchItemNote[] = [
    ...rest.map((message) => ({
      by: message.author_name,
      at: shortDate(message.created),
      text: messageText(message, shown),
    })),
    ...analyses(full).map((row) => ({
      by: `AI analysis · ${row.model}`,
      at: shortDate(row.created),
      text: row.analysis,
    })),
    ...answered(full).map((turn) => ({
      by: `Support asked${turn.asked_by_name === "" ? "" : ` · ${turn.asked_by_name}`}`,
      at: shortDate(turn.created),
      text: `**${turn.question}**\n\n${turn.answer}`,
    })),
  ];
  return {
    title: `#${full.id} ${ticketName(full)}`,
    url: ticketUrl(base, full.id),
    column: full.effective_status,
    columnName: statusName(full.effective_status),
    labels: full.reporter_group === "" ? [] : [{ colour: "blue", name: full.reporter_group }],
    people: full.reporter_name === "" ? [] : [full.reporter_name],
    markdown: first === undefined ? "" : messageText(first, shown),
    files,
    notes,
  };
}

function messageText(message: SupportTicket["messages"][number], shown: Shown): string {
  const pictures = message.attachments.map((file) => {
    const data = shown.get(file.id);
    const caption = file.caption === "" ? "" : `\n\n*${file.caption}*`;
    return data === undefined
      ? `*Attached: ${file.name}*${caption}`
      : `![${file.name}](${data})${caption}`;
  });
  const context =
    message.context === undefined || message.context.trim() === ""
      ? []
      : [`*${message.context.trim()}*`];
  return [message.body, ...pictures, ...context].join("\n\n");
}

function analyses(full: SupportTicket) {
  return full.ai_suggestions
    .filter((row) => row.state === "done" && row.analysis !== "")
    .sort((a, b) => a.id - b.id);
}

function answered(full: SupportTicket) {
  return full.research_turns
    .filter((turn) => turn.state === "done" && turn.answer !== "")
    .sort((a, b) => a.id - b.id);
}

/**
 * ODI's hand-off (`core/logic/support/workflow_handoff.py`), written here from
 * the ticket, for an ODI that does not serve `/handoff/` yet. The same
 * sections in the same order, so a session cannot tell which it got.
 */
export function handoffOf(full: SupportTicket): string {
  const thread = [
    `# ${full.title}`,
    ...full.messages.map((message) => {
      const lines = [`## ${message.author_name} · ${stamp(message.created)}`, "", message.body];
      for (const file of message.attachments) {
        lines.push(
          "",
          `Attached picture: ${file.name}${file.caption === "" ? "" : ` — ${file.caption}`}`,
        );
      }
      return lines.join("\n");
    }),
  ].join("\n\n");
  const investigation = [
    ...analyses(full).map(
      (row) => `### Analysis · ${stamp(row.created)} · ${row.model}\n\n${row.analysis}`,
    ),
    ...answered(full).map(
      (turn) =>
        `### Support asked · ${stamp(turn.created)}\n\n**${turn.question}**\n\n${turn.answer}`,
    ),
  ];
  if (investigation.length === 0) return thread;
  return [
    thread,
    "## What the support investigation found\n\n" +
      "Written by the AI session on the support ticket, which had read-only production access — the database, " +
      "the logs, Sentry and the search index. Findings, not decisions: nothing here has been agreed with the " +
      "customer, and no promise about it has been made to them.",
    ...investigation,
  ].join("\n\n");
}

export type PromptParts = {
  base: string;
  full: SupportTicket;
  /** ODI's hand-off text, or `handoffOf`'s. */
  handoff: string;
  /** Where the pictures were saved, and what landed there. */
  folder: string;
  files: string[];
  /** Pictures that could not be fetched, by name. */
  missing: string[];
  /** How many of the pictures travel in the message itself. */
  carried: number;
};

/** The ticket as the first thing a session is told. */
export function ticketPrompt(parts: PromptParts): string {
  const { full } = parts;
  const who = [full.reporter_name, full.reporter_group].filter((part) => part !== "").join(" · ");
  const facts = [
    ticketUrl(parts.base, full.id),
    statusName(full.effective_status),
    who === "" ? "" : `reported by ${who}`,
    `opened ${stamp(full.created)}`,
    full.trello_card_url === "" ? "" : `Trello: ${full.trello_card_url}`,
  ].filter((fact) => fact !== "");
  const contexts = full.messages
    .filter((message) => (message.context ?? "").trim() !== "")
    .map((message) => `- ${stamp(message.created)}: ${(message.context ?? "").trim()}`)
    .join("\n");
  const blocks = [
    `ODI support ticket #${full.id}: ${ticketName(full)}`,
    facts.join(" · "),
    "---",
    parts.handoff.trim(),
    "---",
    contexts === "" ? "" : `## Where the reporter was\n\n${contexts}`,
    attachmentsSection(parts),
    instruction(parts),
  ];
  return blocks.filter((block) => block !== "").join("\n\n");
}

function attachmentsSection(parts: PromptParts): string {
  const saved = parts.files
    .map((file, at) => `- ${file}${at < parts.carried ? " (in this message)" : ""}`)
    .join("\n");
  const missing = parts.missing.map((name) => `- ${name}`).join("\n");
  const body = [
    saved === "" ? "" : `Saved in ${parts.folder}:\n${saved}`,
    missing === ""
      ? ""
      : `Could not be fetched from ODI (open the ticket to see them):\n${missing}`,
  ]
    .filter((part) => part !== "")
    .join("\n\n");
  return body === "" ? "" : `## Pictures\n\n${body}`;
}

/** What to do first. Reading the pictures is spelled out because it is the step that gets skipped. */
function instruction(parts: PromptParts): string {
  const n = parts.carried;
  const carried =
    n === 0
      ? ""
      : ` The ${n === 1 ? "picture is" : `${n} pictures are`} in this message: look at ${n === 1 ? "it" : "them"} first — a screenshot on a support ticket is usually half of what the reporter is saying.`;
  const rest =
    parts.files.length > n
      ? " The rest are saved beside them; open one with the Read tool when you need it."
      : "";
  return `This session is for that ticket.${carried}${rest} The AI analysis, where there is one, is findings to check, not a decision. Do not reply to the reporter or change the ticket's status yourself. Start by saying briefly what you take the task to be and what you plan to do; then do it.`;
}
