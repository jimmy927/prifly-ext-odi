/**
 * ODI's staff view of an Ask Artemis chat, and the correction of one of its
 * answers (`core/endpoints/assistant_staff.py`). A correction never edits the
 * answer: ODI stores it and sends it to the customer as a staff reply on the
 * support ticket linked to the chat, opening one when the chat has none.
 *
 * The same sign-in as the ticket calls (`support-api.ts`, `auth.ts`).
 */

import {
  type Creds,
  call,
  type EmailPreview,
  mediaTypeOf,
  previewForm,
  type ReplyPicture,
  readPreview,
} from "./support-api";

/** Who corrected an answer, when, and on which ticket the customer got it. */
export type AssistantCorrection = {
  author_first_name: string;
  created: string;
  ticket_id: number;
};

export type AssistantMessage = {
  id: number;
  role: "user" | "assistant";
  text: string;
  created: string;
  /** Present on an assistant answer; null until it is corrected. */
  correction?: AssistantCorrection | null;
};

export type AssistantChat = {
  id: number;
  created: string;
  user_name: string;
  user_group: string;
  page: string;
  outcome: string;
  ticket_id: number | null;
  messages: AssistantMessage[];
};

export const REASONS = [
  "wrong_facts",
  "contradicts_analysis",
  "unusable_advice",
  "update",
  "other",
] as const;
export type Reason = (typeof REASONS)[number];

export const REASON_NAMES: Record<Reason, string> = {
  wrong_facts: "Wrong facts",
  contradicts_analysis: "Contradicts the analysis",
  unusable_advice: "Advice that cannot be used",
  update: "Update: right when given, Artemis changed since",
  other: "Other",
};

function chatPath(id: string): string {
  return `/api/v2/assistant-conversations-staff/${encodeURIComponent(id)}/`;
}

export async function chat(creds: Creds, id: string): Promise<AssistantChat> {
  const response = await call(creds, chatPath(id));
  if (response.status === 404) throw new Error(`No Ask Artemis chat ${id}.`);
  if (!response.ok) throw new Error(`ODI answered ${response.status} to chat ${id}`);
  return (await response.json()) as AssistantChat;
}

export type Correction = { message: number; reason: Reason; text: string };

/**
 * The request body: JSON without pictures, multipart with them — `message`,
 * `reason`, `text`, then per picture in order a `file`, its `caption` (empty
 * when it has none) and its `name`.
 */
export function correctionBody(correction: Correction, pictures: ReplyPicture[]): RequestInit {
  if (pictures.length === 0)
    return { headers: { "Content-Type": "application/json" }, body: JSON.stringify(correction) };
  const form = new FormData();
  form.append("message", String(correction.message));
  form.append("reason", correction.reason);
  form.append("text", correction.text);
  for (const picture of pictures) {
    const blob = new Blob([picture.bytes], { type: mediaTypeOf(picture.name) });
    form.append("file", blob, picture.name);
    form.append("caption", picture.caption);
    form.append("name", picture.name);
  }
  return { body: form };
}

/**
 * The correction as stored; ODI's 400 (not an answer of this chat, already
 * corrected, empty, a file that is not an image; nothing stored) is the error.
 */
export async function correct(
  creds: Creds,
  id: string,
  correction: Correction,
  pictures: ReplyPicture[] = [],
): Promise<AssistantCorrection> {
  const response = await call(creds, `${chatPath(id)}correct/`, {
    method: "POST",
    ...correctionBody(correction, pictures),
  });
  if (response.status === 400) {
    const detail = (await response.text().catch(() => "")).trim();
    throw new Error(`Artemis Web refused the correction${detail === "" ? "." : `: ${detail}`}`);
  }
  if (!response.ok) throw new Error(`ODI answered ${response.status} to the correction`);
  return (await response.json()) as AssistantCorrection;
}

/** The email the correction would send the customer, as ODI renders it; nothing is stored or sent. */
export async function previewCorrection(
  creds: Creds,
  id: string,
  message: number,
  reason: Reason,
  text: string,
  pictures: ReplyPicture[],
): Promise<EmailPreview> {
  const route = `${chatPath(id)}correction-preview/`;
  const response = await call(creds, route, {
    method: "POST",
    body: previewForm({ message: String(message), reason, text }, pictures),
  });
  return await readPreview(response, route);
}

/** The customer's question an answer replies to: the nearest user message before it. */
export function questionOf(messages: AssistantMessage[], answer: AssistantMessage): string {
  const before = messages.slice(0, messages.indexOf(answer));
  return before.findLast((message) => message.role === "user")?.text ?? "";
}

/**
 * The staff reply the customer gets, as ODI writes it
 * (`core/logic/assistant/correction.py`, `reply_body`): a fixed English
 * lead-in naming the day of the original answer, in Stockholm time, then the
 * text. The lead-in says the answer was not right, except for reason `update`
 * (it was right when given; Artemis has changed since), which gets its own.
 */
export function replyBody(answer: AssistantMessage, reason: Reason, text: string): string {
  const parts = new Intl.DateTimeFormat("en-GB", {
    timeZone: "Europe/Stockholm",
    day: "numeric",
    month: "short",
    year: "numeric",
  }).formatToParts(new Date(answer.created));
  const part = (type: string): string => parts.find((p) => p.type === type)?.value ?? "";
  const date = `${part("day")} ${part("month")} ${part("year")}`;
  const leadIn =
    reason === "update"
      ? `Ask Artemis answered a question of yours on ${date}. Artemis has changed since, so here is an update to that answer:`
      : `We reviewed an answer Ask Artemis gave you on ${date} and it was not right. Here is the corrected answer:`;
  return `${leadIn}\n\n${text}`;
}

function quote(text: string): string {
  return text
    .split("\n")
    .map((line) => `> ${line}`)
    .join("\n");
}

/** The chat as Markdown: each question, each answer with its message id, and corrections. */
export function chatMarkdown(base: string, chat: AssistantChat): string {
  const ticket = chat.ticket_id === null ? "none" : `${base}/support/${chat.ticket_id}`;
  const head = [
    `# Ask Artemis chat ${chat.id}`,
    "",
    `- Customer: ${chat.user_name} (${chat.user_group})`,
    `- Started: ${chat.created}, on ${chat.page || "an unknown page"}`,
    `- Outcome: ${chat.outcome}`,
    `- Support ticket: ${ticket}`,
  ];
  const body = chat.messages.map((message) => {
    if (message.role === "user")
      return `## Question (${message.created})\n\n${quote(message.text)}`;
    const fixed = message.correction;
    const note =
      fixed === null || fixed === undefined
        ? "Not corrected."
        : `Corrected by ${fixed.author_first_name} at ${fixed.created}, sent on ticket #${fixed.ticket_id}.`;
    return `## Answer, message ${message.id} (${message.created})\n\n${quote(message.text)}\n\n${note}`;
  });
  return [head.join("\n"), ...body].join("\n\n");
}
