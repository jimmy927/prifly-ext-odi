/**
 * The MCP tools `odi_support_suggest` and `odi_support_send`: a session
 * proposes a reply on a support ticket, and the reader sees it on prifly's
 * mail card as the reporter will get it and picks Save as draft (posted for
 * staff to review in ODI) or Send now (emailed to the reporter), whichever
 * tool was called. A prifly without that card keeps the old ways: suggest
 * posts the draft at once, send asks on the pick card. The calls are made
 * here, in the host, with the reader's own Artemis Web sign-in (`auth.ts`). Where the card
 * lets the reader edit the text, the edited text is what is posted or sent.
 */

import { basename, resolve } from "node:path";
import type { ExtensionTool } from "./prifly-api";
import { checkNoHtml, REPLY_FORMAT } from "./reply-format";
import {
  type Creds,
  MODELS,
  type ReplyPicture,
  sendReply,
  suggest,
  ticketUrl,
} from "./support-api";
import { askReply, type MailCardApi } from "./support-reply-card";

const PICTURE_LINE = /^\[picture (\d+)\]$/;

type PictureArg = { path: string; caption: string };

/** Why the text cannot go with this many pictures, or null. A `[picture N]` line beyond the count is the one error. */
export function checkPictureLines(text: string, count: number): string | null {
  for (const [index, line] of text.split("\n").entries()) {
    const found = PICTURE_LINE.exec(line.trimEnd());
    if (found === null) continue;
    const number = Number(found[1]);
    if (number < 1 || number > count) {
      return `Line ${index + 1} is "[picture ${number}]" but ${count} picture${count === 1 ? " was" : "s were"} passed (1-based).`;
    }
  }
  return null;
}

function text(args: Record<string, unknown>, name: string): string | undefined {
  const value = args[name];
  if (value === undefined) return undefined;
  if (typeof value !== "string") throw new Error(`${name} must be a string.`);
  return value;
}

function ticketOf(args: Record<string, unknown>): string {
  const ticket = String(args["ticket"] ?? "");
  if (!/^\d+$/.test(ticket)) throw new Error("ticket is the ticket number, e.g. 1234.");
  return ticket;
}

export function picturesOf(args: Record<string, unknown>): PictureArg[] {
  const raw = args["pictures"] ?? [];
  if (!Array.isArray(raw)) throw new Error("pictures is a list of {path, caption}.");
  return raw.map((entry) => {
    const { path, caption } = (entry ?? {}) as Record<string, unknown>;
    if (typeof path !== "string" || path === "") throw new Error("Every picture needs a path.");
    return { path: resolve(path), caption: typeof caption === "string" ? caption : "" };
  });
}

/** The validated reply: ticket, text and pictures with their bytes read. */
async function reply(
  args: Record<string, unknown>,
): Promise<{ ticket: string; text: string; pictures: ReplyPicture[]; picturePaths: PictureArg[] }> {
  const ticket = ticketOf(args);
  const body = text(args, "text");
  if (body === undefined || body.trim() === "")
    throw new Error("text is the reply, and is required.");
  const html = checkNoHtml(body);
  if (html !== null) throw new Error(html);
  const picturePaths = picturesOf(args);
  const pictures = await readPictures(body, picturePaths);
  return { ticket, text: body, pictures, picturePaths };
}

/** The pictures' bytes, after the text's `[picture N]` lines are checked against how many there are. */
export async function readPictures(body: string, paths: PictureArg[]): Promise<ReplyPicture[]> {
  const problem = checkPictureLines(body, paths.length);
  if (problem !== null) throw new Error(problem);
  return await Promise.all(
    paths.map(async ({ path, caption }) => {
      const file = Bun.file(path);
      if (!(await file.exists())) throw new Error(`No such picture: ${path}`);
      return { name: basename(path), caption, bytes: new Uint8Array(await file.arrayBuffer()) };
    }),
  );
}

export const PICTURES_SCHEMA = {
  type: "array",
  description:
    "Pictures in order: the Nth is placed by a line reading exactly [picture N] in the text; pictures no line names follow the text.",
  items: {
    type: "object",
    properties: {
      path: { type: "string", description: "Absolute path of an image file." },
      caption: { type: "string", description: "Shown with the picture; may be empty." },
    },
    required: ["path"],
  },
};

const TEXT_SCHEMA = {
  type: "string",
  description: `The reply to the customer. ${REPLY_FORMAT}`,
};

type Draft = Awaited<ReturnType<typeof reply>>;

async function postDraft(auth: Creds, args: Record<string, unknown>, draft: Draft): Promise<void> {
  await suggest(auth, draft.ticket, {
    text: draft.text,
    analysis: text(args, "analysis"),
    model: text(args, "model"),
    pictures: draft.pictures,
  });
}

async function send(auth: Creds, draft: Draft): Promise<string> {
  const sent = await sendReply(auth, draft.ticket, draft.text, draft.pictures);
  return `message ${sent.message}, ${sent.sent} picture${sent.sent === 1 ? "" : "s"}`;
}

/**
 * Shows the reply on the mail card and does what the reader picked; the
 * tool's answer, or null on a prifly without the card.
 */
async function onCard(
  api: MailCardApi,
  auth: Creds,
  args: Record<string, unknown>,
  original: Draft,
): Promise<string | null> {
  let draft = original;
  const analysis = text(args, "analysis");
  const choice = await askReply(api, auth, {
    ticket: draft.ticket,
    text: draft.text,
    pictures: draft.pictures,
    ...(analysis === undefined ? {} : { analysis }),
  });
  const url = ticketUrl(auth.base, draft.ticket);
  if (choice === "unavailable") return null;
  if (choice === null) return "Not done: you cancelled. Nothing was posted or sent.";
  const edited = choice.text !== draft.text;
  if (edited) {
    // The edit is checked like the proposed text, before anything is posted or sent.
    const problem =
      choice.text.trim() === ""
        ? "The text is empty."
        : (checkNoHtml(choice.text) ?? checkPictureLines(choice.text, draft.pictures.length));
    if (problem !== null)
      throw new Error(
        `Not done, the reader's edited text is not usable: ${problem} Nothing was posted or sent.`,
      );
    draft = { ...draft, text: choice.text };
  }
  const final = edited
    ? `\nThe reader edited the text first; the final text was:\n${draft.text}`
    : "";
  if (choice.choice === "draft") {
    await postDraft(auth, args, draft);
    return `The reader saved it as a draft for staff to review in ODI; nothing reached the reporter: ${url}${final}`;
  }
  const notes =
    analysis === undefined || analysis === ""
      ? ""
      : " The staff notes were not posted: they go only with a draft.";
  return `The reader sent it to the reporter (${await send(auth, draft)}): ${url}.${notes}${final}`;
}

/** The two tools; `creds` gives the sign-in's access token at each call. */
export function replyTools(api: MailCardApi, creds: () => Promise<Creds>): ExtensionTool[] {
  return [
    {
      name: "odi_support_suggest",
      description:
        "Propose a reply on an ODI support ticket (with optional pictures and staff notes). The reader sees it on a card as the reporter will get it and chooses: Save as draft (posted for staff to review in ODI) or Send now (emailed to the reporter). The answer says which. This is the default way to answer a ticket.",
      inputSchema: {
        type: "object",
        properties: {
          ticket: { type: "string", description: "The ticket number." },
          text: TEXT_SCHEMA,
          analysis: { type: "string", description: "Notes for staff, Markdown. Optional." },
          model: {
            type: "string",
            enum: [...MODELS],
            description: "Optional; the server picks a default.",
          },
          pictures: PICTURES_SCHEMA,
        },
        required: ["ticket", "text"],
      },
      async call(args) {
        const draft = await reply(args);
        const auth = await creds();
        const chosen = await onCard(api, auth, args, draft);
        if (chosen !== null) return chosen;
        await postDraft(auth, args, draft);
        return `Draft posted for staff to review: ${ticketUrl(auth.base, draft.ticket)}`;
      },
    },
    {
      name: "odi_support_send",
      description:
        "SEND a reply on an ODI support ticket to the reporter, by email; it cannot be undone. Only when the user explicitly told you to send this exact text: otherwise use odi_support_suggest. Pass confirm: true. The reader still sees it on the same card as odi_support_suggest and may save it as a draft instead; the answer says which.",
      inputSchema: {
        type: "object",
        properties: {
          ticket: { type: "string", description: "The ticket number." },
          text: TEXT_SCHEMA,
          pictures: PICTURES_SCHEMA,
          confirm: {
            type: "boolean",
            description: "Must be true: the user approved sending exactly this text.",
          },
        },
        required: ["ticket", "text", "confirm"],
      },
      async call(args, ctx) {
        if (args["confirm"] !== true) {
          throw new Error(
            "Not sent: confirm must be true, and only after the user approved this exact text. Use odi_support_suggest to draft.",
          );
        }
        const draft = await reply(args);
        const auth = await creds();
        const chosen = await onCard(api, auth, args, draft);
        if (chosen !== null) return chosen;
        const answer = await ctx.pick({
          title: `Send this reply to the reporter of ticket #${draft.ticket}? It is emailed at once.`,
          columns: ["Ticket", "Reply", "Pictures"],
          rows: [
            [
              `#${draft.ticket}`,
              draft.text,
              draft.picturePaths.map((p) => `${basename(p.path)} (${p.caption})`).join(", ") ||
                "none",
            ],
          ],
          action: "Send",
        });
        if (answer === null) return "The reader declined: nothing was sent.";
        return `Sent to the reporter (${await send(auth, draft)}): ${ticketUrl(auth.base, draft.ticket)}`;
      },
    },
  ];
}
