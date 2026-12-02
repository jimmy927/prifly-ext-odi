/**
 * ODI's support-ticket API, as the launcher reads it: the queue, one ticket
 * whole, its hand-off text, its pictures, and setting its status.
 *
 * Every call carries the reader's own sign-in (`Authorization: Bearer <access
 * token>`, see `auth.ts`): a staff account, which is what lets it see every
 * ticket rather than only the ones it reported, and the staff view of Ask
 * Artemis chats (`assistant-api.ts`). An access token ODI refuses is renewed
 * once through `Creds.renew` and the call repeated. Two of the calls are newer than some ODI deploys: the
 * compact queue (`?compact=true`) and the hand-off (`/handoff/`). Where prod
 * does not have them yet the full queue and a hand-off written here
 * (`support-text.ts`) stand in.
 */

export type Creds = {
  base: string;
  /** The access token; replaced by `renew`'s answer after a 401. */
  token: string;
  /** A fresh access token for a call refused with `stale`; throws when the sign-in has ended. */
  renew?: (stale: string) => Promise<string>;
};

export type SupportAttachment = {
  id: number;
  created: string;
  message: number;
  caption: string;
  name: string;
  content_type: string;
};

export type SupportMessage = {
  id: number;
  created: string;
  author_name: string;
  is_from_reporter: boolean;
  body: string;
  /** The reporter's browser and page when they wrote; staff only. */
  context?: string;
  attachments: SupportAttachment[];
};

export type SupportSuggestion = {
  id: number;
  created: string;
  model: string;
  state: string;
  analysis: string;
};

export type SupportResearchTurn = {
  id: number;
  created: string;
  question: string;
  answer: string;
  state: string;
  asked_by_name: string;
};

/** One row of the queue: what a card on the board needs. */
export type SupportSummary = {
  id: number;
  created: string;
  updated: string;
  title: string;
  label: string;
  status: string;
  effective_status: string;
  reporter_name: string;
  reporter_group: string;
  trello_card_url: string;
  message_count: number;
  picture_count: number;
  has_analysis: boolean;
  /**
   * When a snoozed ticket wakes, ISO; null when it is not snoozed. Absent from
   * an ODI that has no snooze yet.
   */
  snoozed_until?: string | null;
};

/** One ticket whole, as staff see it. */
export type SupportTicket = Omit<
  SupportSummary,
  "message_count" | "picture_count" | "has_analysis"
> & {
  messages: SupportMessage[];
  ai_suggestions: SupportSuggestion[];
  research_turns: SupportResearchTurn[];
};

/** The statuses a ticket can be set to; the others are worked out from the clock by ODI. */
export const SETTABLE = ["waiting_on_support", "waiting_on_user", "resolved"] as const;

/** ODI's statuses in the queue's order, as /support names them. */
export const STATUSES: { id: string; name: string }[] = [
  { id: "new", name: "New" },
  { id: "waiting_on_support", name: "Waiting for support" },
  { id: "waiting_on_user", name: "Waiting for customer" },
  { id: "stalled", name: "Stalled" },
  { id: "snoozed", name: "Snoozed" },
  { id: "ended_by_reporter", name: "Ended by reporter" },
  { id: "resolved", name: "Closed" },
];

export function statusName(id: string): string {
  return STATUSES.find((status) => status.id === id)?.name ?? id;
}

export function ticketUrl(base: string, id: number | string): string {
  return `${base}/support/${id}`;
}

/** Artemis Web answered 401 even to a freshly renewed access token. */
export class SignInRefused extends Error {
  constructor() {
    super(
      "Artemis Web refused the sign-in even after renewing it. Sign out and in again with odi_support_sign_in.",
    );
  }
}

/** Artemis Web answered 403: the signed-in account is not staff, or may not use this part. */
export class NotStaff extends Error {
  constructor() {
    super(
      "Artemis Web refused this call: the signed-in account is not a staff account, or may not use this part of Artemis Web. Check the Artemis Web username in Settings → Extensions → ODI deploys.",
    );
  }
}

export async function call(creds: Creds, path: string, init: RequestInit = {}): Promise<Response> {
  const send = () =>
    fetch(`${creds.base}${path}`, {
      ...init,
      headers: {
        ...init.headers,
        Authorization: `Bearer ${creds.token}`,
        Accept: "application/json",
      },
    });
  let response = await send();
  if (response.status === 401 && creds.renew !== undefined) {
    // Expired or revoked: one silent renewal, then the same call again.
    creds.token = await creds.renew(creds.token);
    response = await send();
  }
  if (response.status === 401) throw new SignInRefused();
  if (response.status === 403) throw new NotStaff();
  return response;
}

async function json<T>(creds: Creds, path: string, init?: RequestInit): Promise<T> {
  const response = await call(creds, path, init);
  if (!response.ok) throw new Error(`ODI answered ${response.status} to ${path}`);
  return (await response.json()) as T;
}

/** A list endpoint's rows, whether or not pagination wrapped them. */
function rows<T>(body: T[] | { results: T[] }): T[] {
  return Array.isArray(body) ? body : body.results;
}

/** The whole queue, newest activity first. */
export async function queue(creds: Creds): Promise<SupportSummary[]> {
  const body = await json<
    (SupportSummary | SupportTicket)[] | { results: (SupportSummary | SupportTicket)[] }
  >(creds, "/api/v2/support-tickets/?compact=true");
  return rows(body).map(summary);
}

/**
 * A row as the board wants it. An ODI without the compact queue sends every
 * ticket whole, and the counts are then taken from what it sent.
 */
export function summary(row: SupportSummary | SupportTicket): SupportSummary {
  if (!("messages" in row)) return row;
  const { messages, ai_suggestions, research_turns: _turns, ...rest } = row;
  return {
    ...rest,
    message_count: messages.length,
    picture_count: messages.reduce((sum, message) => sum + message.attachments.length, 0),
    has_analysis: ai_suggestions.some(
      (suggestion) => suggestion.state === "done" && suggestion.analysis !== "",
    ),
  };
}

export function ticket(creds: Creds, id: string): Promise<SupportTicket> {
  return json<SupportTicket>(creds, `/api/v2/support-tickets/${encodeURIComponent(id)}/`);
}

/** The text "Export to workflow" sends; null where this ODI has no such endpoint yet. */
export async function handoff(creds: Creds, id: string): Promise<string | null> {
  const response = await call(creds, `/api/v2/support-tickets/${encodeURIComponent(id)}/handoff/`);
  if (response.status === 404 || response.status === 405) return null;
  if (!response.ok) throw new Error(`ODI answered ${response.status} to the hand-off of #${id}`);
  return ((await response.json()) as { markdown: string }).markdown;
}

export type Bytes = { mediaType: string; bytes: ArrayBuffer };

/** A picture's bytes, from the private bucket behind ODI. Null when it has none. */
export async function attachment(creds: Creds, id: number): Promise<Bytes | null> {
  const response = await call(creds, `/api/v2/support-ticket-attachment/${id}/download/`);
  if (!response.ok) return null;
  const mediaType = (response.headers.get("content-type") ?? "").split(";")[0] ?? "";
  return { mediaType, bytes: await response.arrayBuffer() };
}

export async function setStatus(creds: Creds, id: string, status: string): Promise<void> {
  await json(creds, `/api/v2/support-tickets/${encodeURIComponent(id)}/set_status/`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ status }),
  });
}

/** Artemis Web answered 404 or 405 to a snooze: it is an ODI from before snooze. */
export class SnoozeUnsupported extends Error {
  constructor() {
    super("This Artemis Web version has no snooze yet.");
  }
}

async function snoozeCall(creds: Creds, id: string, init: RequestInit): Promise<void> {
  const response = await call(
    creds,
    `/api/v2/support-tickets/${encodeURIComponent(id)}/snooze/`,
    init,
  );
  if (response.status === 404 || response.status === 405) throw new SnoozeUnsupported();
  if (response.status === 400) {
    const detail = (await response.text().catch(() => "")).trim();
    throw new Error(`Artemis Web refused the snooze${detail === "" ? "." : `: ${detail}`}`);
  }
  if (!response.ok) throw new Error(`ODI answered ${response.status} to the snooze of #${id}`);
}

/** Snoozes the ticket until `until` (an ISO datetime in the future). */
export function snooze(creds: Creds, id: string, until: string): Promise<void> {
  return snoozeCall(creds, id, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ until }),
  });
}

export function unsnooze(creds: Creds, id: string): Promise<void> {
  return snoozeCall(creds, id, { method: "DELETE" });
}

/** A picture for a reply: its bytes, a file name and the caption shown with it. */
export type ReplyPicture = { name: string; bytes: Uint8Array; caption: string };

export const MODELS = ["claude-opus-5", "claude-sonnet-5", "claude-fable-5"] as const;

export type Suggestion = {
  text: string;
  /** Notes for staff, Markdown. */
  analysis?: string | undefined;
  model?: string | undefined;
  pictures: ReplyPicture[];
};

function pictureBlob(picture: ReplyPicture): Blob {
  return new Blob([picture.bytes], { type: mediaTypeOf(picture.name) });
}

const MEDIA_TYPES: Record<string, string> = {
  png: "image/png",
  jpg: "image/jpeg",
  jpeg: "image/jpeg",
  gif: "image/gif",
  webp: "image/webp",
};

export function mediaTypeOf(name: string): string {
  return MEDIA_TYPES[name.split(".").pop()?.toLowerCase() ?? ""] ?? "application/octet-stream";
}

/**
 * A draft reply staff review in ODI and send themselves. Pictures go as
 * repeated `picture` fields with one `caption` per picture, in the same order.
 */
export async function suggest(creds: Creds, id: string, draft: Suggestion): Promise<unknown> {
  const form = new FormData();
  form.append("text", draft.text);
  if (draft.analysis !== undefined) form.append("analysis", draft.analysis);
  if (draft.model !== undefined) form.append("model", draft.model);
  for (const picture of draft.pictures) {
    form.append("picture", pictureBlob(picture), picture.name);
    form.append("caption", picture.caption);
  }
  return await json(creds, `/api/v2/support-tickets/${encodeURIComponent(id)}/suggestion/`, {
    method: "POST",
    body: form,
  });
}

/** The email ODI would send for a reply, built by the code that sends it; nothing is stored or sent. */
export type EmailPreview = { subject: string; html: string };

/**
 * A preview route's form: `fields` first, then per picture in order a `file`,
 * its `caption` and its `name`, as ODI's preview routes read them.
 */
export function previewForm(fields: Record<string, string>, pictures: ReplyPicture[]): FormData {
  const form = new FormData();
  for (const [name, value] of Object.entries(fields)) form.append(name, value);
  for (const picture of pictures) {
    form.append("file", pictureBlob(picture), picture.name);
    form.append("caption", picture.caption);
    form.append("name", picture.name);
  }
  return form;
}

/** A preview route's answer, or an error naming what ODI said. */
export async function readPreview(response: Response, route: string): Promise<EmailPreview> {
  if (!response.ok) {
    const detail = (await response.text().catch(() => "")).trim().slice(0, 300);
    throw new Error(
      `ODI answered ${response.status} to ${route}${detail === "" ? "" : `: ${detail}`}`,
    );
  }
  const body = (await response.json()) as Partial<EmailPreview>;
  if (typeof body.html !== "string" || body.html === "")
    throw new Error(`ODI's ${route} answered without html`);
  return { subject: String(body.subject ?? ""), html: body.html };
}

/** The email a reply on the ticket would send, as ODI renders it. */
export async function previewReply(
  creds: Creds,
  id: string,
  body: string,
  pictures: ReplyPicture[],
): Promise<EmailPreview> {
  const route = `/api/v2/support-tickets/${encodeURIComponent(id)}/reply-preview/`;
  const response = await call(creds, route, {
    method: "POST",
    body: previewForm({ body }, pictures),
  });
  return await readPreview(response, route);
}

/** A reply sent to the reporter at once, then its pictures one after the other: the order numbers them. */
export async function sendReply(
  creds: Creds,
  id: string,
  body: string,
  pictures: ReplyPicture[],
): Promise<{ message: number; sent: number }> {
  const message = await json<{ id: number }>(
    creds,
    `/api/v2/support-tickets/${encodeURIComponent(id)}/reply/`,
    {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      // `pictures` makes ODI hold its email until that many uploads have arrived.
      body: JSON.stringify({ body, pictures: pictures.length }),
    },
  );
  let sent = 0;
  for (const picture of pictures) {
    const form = new FormData();
    form.append("message", String(message.id));
    form.append("name", picture.name);
    form.append("caption", picture.caption);
    form.append("file", pictureBlob(picture), picture.name);
    const response = await call(creds, "/api/v2/support-ticket-attachment/", {
      method: "POST",
      body: form,
    });
    if (!response.ok) {
      throw new Error(
        `The reply (message ${message.id}) was sent, but picture ${sent + 1} was refused with ${response.status}; ${sent} of ${pictures.length} pictures went.`,
      );
    }
    sent += 1;
  }
  return { message: message.id, sent };
}
