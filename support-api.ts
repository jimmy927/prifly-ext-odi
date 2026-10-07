/**
 * ODI's support-ticket API, as the launcher reads it: the queue, one ticket
 * whole, its hand-off text, its pictures, and setting its status.
 *
 * Every call carries the reader's support API key (`Authorization: Token …`),
 * issued in Artemis Web → Settings → API keys for a staff account and kept in
 * prifly's Vault, which is what lets it see every ticket rather than only the
 * ones it reported. Artemis Web accepts such a key only on the support-ticket
 * endpoints, which is everything called here. Two of the calls are newer than some ODI deploys: the
 * compact queue (`?compact=true`) and the hand-off (`/handoff/`). Where prod
 * does not have them yet the full queue and a hand-off written here
 * (`support-text.ts`) stand in.
 */

export type Creds = { base: string; token: string };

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
  { id: "ended_by_reporter", name: "Ended by reporter" },
  { id: "resolved", name: "Closed" },
];

export function statusName(id: string): string {
  return STATUSES.find((status) => status.id === id)?.name ?? id;
}

export function ticketUrl(base: string, id: number | string): string {
  return `${base}/support/${id}`;
}

/** Artemis Web answered 401: the key was revoked, or is not one of its keys. */
export class KeyRefused extends Error {
  constructor() {
    super(
      "Artemis Web refused the support API key (revoked or wrong). Replace it in the Vault with a fresh one from Artemis Web → Settings → API keys.",
    );
  }
}

/** Artemis Web answered 403: not a staff account, or a call outside what the key reaches. */
export class KeyForbidden extends Error {
  constructor() {
    super(
      "Artemis Web refused this call: the key's account is not staff, or the key does not reach this part of Artemis Web. Issue a support API key from a staff account in Artemis Web → Settings → API keys.",
    );
  }
}

async function call(creds: Creds, path: string, init: RequestInit = {}): Promise<Response> {
  const response = await fetch(`${creds.base}${path}`, {
    ...init,
    headers: { ...init.headers, Authorization: `Token ${creds.token}`, Accept: "application/json" },
  });
  if (response.status === 401) throw new KeyRefused();
  if (response.status === 403) throw new KeyForbidden();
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
