/**
 * The MCP tools `odi_assistant_chat` and `odi_assistant_correct`: a session
 * reads an Ask Artemis chat, then proposes a corrected answer for one of its
 * answers. The reader sees the customer's question, the original answer, the
 * reason and the correction as the customer will get it on a confirm card,
 * may edit the correction there, and only on Confirm is it posted. Pictures
 * go with it as `odi_support_suggest`'s do: a `[picture N]` line places the
 * Nth, the rest follow the text, and the card shows them in place. ODI sends
 * it to the customer as a staff reply on the chat's support ticket (a new one
 * when the chat has none); the original answer is never changed.
 */

import {
  type AssistantChat,
  type AssistantMessage,
  chat,
  chatMarkdown,
  correct,
  previewCorrection,
  questionOf,
  REASON_NAMES,
  REASONS,
  type Reason,
  replyBody,
} from "./assistant-api";
import type { ExtensionApi, ExtensionTool, ExtensionToolContext } from "./prifly-api";
import { checkNoHtml, REPLY_FORMAT } from "./reply-format";
import { type Creds, type ReplyPicture, ticketUrl } from "./support-api";
import { checkPictureLines, PICTURES_SCHEMA, picturesOf, readPictures } from "./support-reply";
import { dataSource, fallbackNotice, replyHtml, withPictures } from "./support-reply-card";

export type ConfirmCardApi = Pick<ExtensionApi, "features" | "confirm" | "confirmEdit">;

function chatOf(args: Record<string, unknown>): string {
  const id = String(args["chat"] ?? "");
  if (!/^\d+$/.test(id)) throw new Error("chat is the Ask Artemis chat's id, e.g. 812.");
  return id;
}

type Proposal = {
  chat: string;
  message: number;
  reason: Reason;
  text: string;
  pictures: ReplyPicture[];
};

async function proposalOf(args: Record<string, unknown>): Promise<Proposal> {
  const message = Number(args["message"]);
  if (!Number.isInteger(message) || message < 1)
    throw new Error("message is the id of the assistant answer to correct.");
  const reason = String(args["reason"] ?? "");
  if (!REASONS.includes(reason as Reason))
    throw new Error(`reason is one of ${REASONS.join(", ")}.`);
  const text = args["text"];
  if (typeof text !== "string" || text.trim() === "")
    throw new Error("text is the correction or update for the customer, and is required.");
  const html = checkNoHtml(text);
  if (html !== null) throw new Error(html);
  const chat = chatOf(args);
  const pictures = await readPictures(text, picturesOf(args));
  return { chat, message, reason: reason as Reason, text, pictures };
}

/** The answer to correct, or why it cannot be: checked before the reader is asked. */
export function answerToCorrect(about: AssistantChat, id: number): AssistantMessage {
  const answer = about.messages.find((message) => message.id === id);
  if (answer === undefined || answer.role !== "assistant")
    throw new Error(
      `Message ${id} is not an answer in chat ${about.id}. Read it with odi_assistant_chat.`,
    );
  const done = answer.correction;
  if (done !== null && done !== undefined)
    throw new Error(
      `Message ${id} was already corrected by ${done.author_first_name} at ${done.created} (ticket #${done.ticket_id}); one correction per answer.`,
    );
  return answer;
}

function escapeHtml(value: string): string {
  return value
    .replaceAll("&", "&amp;")
    .replaceAll("<", "&lt;")
    .replaceAll(">", "&gt;")
    .replaceAll('"', "&quot;");
}

function block(label: string, html: string, style: string): string {
  return `<p style="margin:16px 0 4px;font:600 12px sans-serif;color:#666">${label}</p><div style="white-space:pre-wrap;padding:10px 12px;border-radius:8px;${style}">${html}</div>`;
}

/** The correction beside what it corrects, as staff compare them; its pictures inline where they go. */
export function correctionHtml(
  question: string,
  original: AssistantMessage,
  reason: Reason,
  text: string,
  pictures: ReplyPicture[] = [],
): string {
  const reply = replyHtml(replyBody(original, reason, text), pictures, dataSource);
  return `<div style="font:14px/1.5 sans-serif;color:#222">${[
    block("The customer asked", escapeHtml(question), "background:#f1f3f5"),
    block(
      "Artemis answered (stays as it is)",
      escapeHtml(original.text),
      "background:#fdf2f2;color:#666",
    ),
    block("The customer gets this staff reply", reply, "background:#eef6ee"),
  ].join("")}</div>`;
}

type Card = {
  about: AssistantChat;
  answer: AssistantMessage;
  proposal: Proposal;
  auth: Creds;
  /** What the card draws as sent: ODI's own email, or our drawing and why. */
  shown: { html: string; notice: string | null };
};

/**
 * The email ODI's preview route renders for the correction, with its pictures
 * inline; where that call fails, our own escaped drawing and the error.
 */
async function shownCorrection(
  auth: Creds,
  about: AssistantChat,
  answer: AssistantMessage,
  proposal: Proposal,
): Promise<Card["shown"]> {
  try {
    const email = await previewCorrection(
      auth,
      proposal.chat,
      proposal.message,
      proposal.reason,
      proposal.text,
      proposal.pictures,
    );
    return { html: withPictures(email.html, proposal.pictures, dataSource), notice: null };
  } catch (error) {
    return {
      html: correctionHtml(
        questionOf(about.messages, answer),
        answer,
        proposal.reason,
        proposal.text,
        proposal.pictures,
      ),
      notice: fallbackNotice(error),
    };
  }
}

function spec(card: Card): {
  title: string;
  summary: string;
  content: string;
  details: string;
  contentLabel: string;
  previews: { label: string; html: string }[];
} {
  const { about, answer, proposal, auth, shown } = card;
  const news = proposal.reason === "update";
  const summary = `Send ${about.user_name} ${news ? "an update to the answer" : "a corrected answer"} as a staff reply: they are emailed and see it in the support bubble. The original answer stays as it is.`;
  const question = questionOf(about.messages, answer);
  const ticket =
    about.ticket_id === null
      ? "A new support ticket is opened for the chat."
      : `Support ticket: ${ticketUrl(auth.base, about.ticket_id)}`;
  return {
    title: `${news ? "Update" : "Correct"} an Ask Artemis answer for ${about.user_name}`,
    summary: shown.notice === null ? summary : `${summary}\n\n${shown.notice}`,
    content: proposal.text,
    contentLabel: news ? "Update to the answer" : "Corrected answer",
    details: [
      ...(shown.notice === null ? [] : [shown.notice, ""]),
      `Chat ${about.id}, answer message ${answer.id}`,
      `Reason: ${REASON_NAMES[proposal.reason]} (${proposal.reason})`,
      ticket,
      `Pictures: ${proposal.pictures.map((p) => `${p.name} (${p.caption})`).join(", ") || "none"}`,
      "",
      "The customer asked:",
      question,
      "",
      "Artemis answered:",
      answer.text,
    ].join("\n"),
    previews: [{ label: "As sent", html: shown.html }],
  };
}

/** The text the reader confirmed, null when they cancelled or wrote feedback. */
async function ask(
  api: ConfirmCardApi,
  ctx: ExtensionToolContext,
  card: Card,
): Promise<string | null> {
  const features = api.features ?? [];
  const shown = spec(card);
  const news = card.proposal.reason === "update";
  // No alternatives are passed, so an object answer cannot come; it counts as no.
  if (api.confirmEdit !== undefined && features.includes("confirm-edit")) {
    const edited = await api.confirmEdit(shown);
    return typeof edited === "string" ? edited : null;
  }
  if (api.confirm !== undefined && features.includes("confirm"))
    return (await api.confirm(shown)) === true ? shown.content : null;
  const picked = await ctx.pick({
    title: `Send ${card.about.user_name} this ${news ? "update to the answer" : "corrected answer"} as a staff reply? They are emailed at once.`,
    columns: ["Reason", "Original answer", news ? "Update" : "Corrected answer", "Pictures"],
    rows: [
      [
        REASON_NAMES[card.proposal.reason],
        card.answer.text,
        card.proposal.text,
        card.proposal.pictures.map((p) => p.name).join(", ") || "none",
      ],
    ],
    action: news ? "Send update" : "Send correction",
  });
  return picked === null ? null : shown.content;
}

async function correctTool(
  api: ConfirmCardApi,
  creds: () => Promise<Creds>,
  args: Record<string, unknown>,
  ctx: ExtensionToolContext,
): Promise<string> {
  const proposal = await proposalOf(args);
  const auth = await creds();
  const about = await chat(auth, proposal.chat);
  const answer = answerToCorrect(about, proposal.message);
  const shown = await shownCorrection(auth, about, answer, proposal);
  const confirmed = await ask(api, ctx, { about, answer, proposal, auth, shown });
  if (confirmed === null) return "Not done: you cancelled. Nothing was sent.";
  if (confirmed.trim() === "")
    throw new Error("Not done: the reader emptied the text. Nothing was sent.");
  const problem = checkNoHtml(confirmed) ?? checkPictureLines(confirmed, proposal.pictures.length);
  if (problem !== null)
    throw new Error(
      `Not done, the reader's edited text is not usable: ${problem} Nothing was sent.`,
    );
  const { message, reason, pictures } = proposal;
  const stored = await correct(auth, proposal.chat, { message, reason, text: confirmed }, pictures);
  const edited =
    confirmed === proposal.text
      ? ""
      : `\nThe reader edited the text first; the final text was:\n${confirmed}`;
  return `The reader confirmed: the ${reason === "update" ? "update" : "correction"} was sent to ${about.user_name} as a staff reply on support ticket #${stored.ticket_id} (${ticketUrl(auth.base, stored.ticket_id)}). They were emailed and see it in the support bubble; the original answer is unchanged.${edited}`;
}

/** The two tools; `creds` gives the sign-in's access token at each call. */
export function assistantTools(api: ConfirmCardApi, creds: () => Promise<Creds>): ExtensionTool[] {
  return [
    {
      name: "odi_assistant_chat",
      description:
        "Read an Ask Artemis chat (the AI assistant in ODI) as staff see it: the customer, the linked support ticket, each question, and each answer with its message id and any correction. Read-only.",
      inputSchema: {
        type: "object",
        properties: { chat: { type: "string", description: "The chat's id." } },
        required: ["chat"],
      },
      async call(args) {
        const auth = await creds();
        return chatMarkdown(auth.base, await chat(auth, chatOf(args)));
      },
    },
    {
      name: "odi_assistant_correct",
      description:
        "Follow up on an Ask Artemis answer for the customer, in one of two ways. An answer that was wrong when it was given is a correction (reason wrong_facts, contradicts_analysis, unusable_advice or other). Something that changed after the answer (a new feature, a fix, a changed setting) is news, not a correction: reason `update`, and the text must never say or imply the answer was wrong and must not apologise; say what is new and how to use it. When the chat already has a support ticket, a plain reply there with odi_support_suggest is the other way to bring news. Either way it is an additional staff reply, never an edit of the answer: ODI sends it on the chat's support ticket (opening one if the chat has none), so the customer is emailed. The reader sees the question, the original answer, the reason and your text on a card, may edit it, and it is sent only on Confirm. Screenshots go in `pictures`: a line reading exactly [picture N] in the text places the Nth (1-based), pictures no line names follow the text, and the card shows them in place. One correction or update per answer. Read the chat with odi_assistant_chat first.",
      inputSchema: {
        type: "object",
        properties: {
          chat: { type: "string", description: "The chat's id." },
          message: { type: "integer", description: "The id of the assistant answer to correct." },
          reason: { type: "string", enum: [...REASONS] },
          text: {
            type: "string",
            description: `For a correction, the corrected answer; for reason update, what is new and how to use it, never saying or implying the answer was wrong and without an apology. In the customer's language. ${REPLY_FORMAT}`,
          },
          pictures: PICTURES_SCHEMA,
        },
        required: ["chat", "message", "reason", "text"],
      },
      call: (args, ctx) => correctTool(api, creds, args, ctx),
    },
  ];
}
