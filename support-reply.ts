/**
 * The MCP tools `odi_support_suggest` and `odi_support_send`: a session drafts
 * a reply on a support ticket for staff to review, or sends one to the reporter
 * after the reader confirms it on prifly's pick card. The calls are made here,
 * in the host, with the support API key from the Vault.
 */

import { basename, resolve } from "node:path";
import type { ExtensionTool } from "./prifly-api";
import {
  type Creds,
  MODELS,
  type ReplyPicture,
  sendReply,
  suggest,
  ticketUrl,
} from "./support-api";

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

function picturesOf(args: Record<string, unknown>): PictureArg[] {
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
  const picturePaths = picturesOf(args);
  const problem = checkPictureLines(body, picturePaths.length);
  if (problem !== null) throw new Error(problem);
  const pictures = await Promise.all(
    picturePaths.map(async ({ path, caption }) => {
      const file = Bun.file(path);
      if (!(await file.exists())) throw new Error(`No such picture: ${path}`);
      return { name: basename(path), caption, bytes: new Uint8Array(await file.arrayBuffer()) };
    }),
  );
  return { ticket, text: body, pictures, picturePaths };
}

const PICTURES_SCHEMA = {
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
  description:
    "The reply to the customer, plain text. A line reading exactly [picture N] places the Nth picture there (1-based).",
};

/** The two tools; `creds` reads the key from the Vault at each call. */
export function replyTools(creds: () => Promise<Creds>): ExtensionTool[] {
  return [
    {
      name: "odi_support_suggest",
      description:
        "Post a DRAFT reply on an ODI support ticket (with optional pictures and staff notes) for staff to review in ODI and send themselves. Nothing reaches the reporter. This is the default way to answer a ticket.",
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
        await suggest(auth, draft.ticket, {
          text: draft.text,
          analysis: text(args, "analysis"),
          model: text(args, "model"),
          pictures: draft.pictures,
        });
        return `Draft posted for staff to review: ${ticketUrl(auth.base, draft.ticket)}`;
      },
    },
    {
      name: "odi_support_send",
      description:
        "SEND a reply on an ODI support ticket to the reporter, by email, at once; it cannot be undone. Only when the user explicitly told you to send this exact text: otherwise use odi_support_suggest. Pass confirm: true; the reader is also asked to confirm on a card before it goes.",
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
        const sent = await sendReply(auth, draft.ticket, draft.text, draft.pictures);
        return `Sent to the reporter (message ${sent.message}, ${sent.sent} picture${sent.sent === 1 ? "" : "s"}): ${ticketUrl(auth.base, draft.ticket)}`;
      },
    },
  ];
}
