/**
 * The reply on prifly's mail card: drawn as the reporter will get it, with its
 * pictures in place, and the reader picks Save as draft (posted for staff to
 * review in ODI) or Send now (emailed to the reporter). Where the card lets
 * the reader edit the text, `askReply` gives back the text as they left it.
 * Where the window has no such card, `askReply` answers "unavailable" and the
 * tools keep their old ways.
 */

import type { ExtensionApi } from "./prifly-api";
import { type Creds, mediaTypeOf, type ReplyPicture, ticket, ticketUrl } from "./support-api";

const PICTURE_LINE = /^\[picture (\d+)\]$/;

/** What the card needs from prifly: whether it can draw a mail, and the call that does. */
export type MailCardApi = Pick<ExtensionApi, "features" | "chooseMail" | "chooseMailEdit">;

/** A reply to ask about: the ticket, the text and its pictures, and the staff notes a draft carries. */
export type Reply = { ticket: string; text: string; pictures: ReplyPicture[]; analysis?: string };

function escapeHtml(value: string): string {
  return value
    .replaceAll("&", "&amp;")
    .replaceAll("<", "&lt;")
    .replaceAll(">", "&gt;")
    .replaceAll('"', "&quot;");
}

/** Where a picture's `<img>` loads from: by default the mail card's `cid:` image. */
type PictureSource = (picture: ReplyPicture, number: number) => string;

const cidSource: PictureSource = (_picture, number) => `cid:picture-${number}`;

/** The picture inline as a `data:` URI, for a self-contained preview page. */
export const dataSource: PictureSource = (picture) =>
  `data:${mediaTypeOf(picture.name)};base64,${Buffer.from(picture.bytes).toString("base64")}`;

function figure(picture: ReplyPicture, number: number, source: PictureSource): string {
  const caption =
    picture.caption === "" ? "" : `<figcaption>${escapeHtml(picture.caption)}</figcaption>`;
  return `<figure style="margin:12px 0"><img src="${source(picture, number)}" alt="${escapeHtml(picture.name)}" style="max-width:100%">${caption}</figure>`;
}

/**
 * The reply as HTML: its lines as written, each `[picture N]` line replaced by
 * that picture and its caption, and the pictures no line names after the text.
 */
export function replyHtml(
  text: string,
  pictures: ReplyPicture[],
  source: PictureSource = cidSource,
): string {
  const placed = new Set<number>();
  const parts = text.split("\n").map((line) => {
    const found = PICTURE_LINE.exec(line.trimEnd());
    const number = Number(found?.[1]);
    const picture = pictures[number - 1];
    if (found === null || picture === undefined) return escapeHtml(line);
    placed.add(number);
    return figure(picture, number, source);
  });
  const rest = pictures.flatMap((picture, index) =>
    placed.has(index + 1) ? [] : [figure(picture, index + 1, source)],
  );
  return `<div style="white-space:pre-wrap">${[...parts, ...rest].join("\n")}</div>`;
}

function details(auth: Creds, reply: Reply, editable: boolean): string {
  const lines = [
    `Ticket: ${ticketUrl(auth.base, reply.ticket)}`,
    `Pictures: ${reply.pictures.map((p) => `${p.name} (${p.caption})`).join(", ") || "none"}`,
  ];
  if (editable) lines.push("Only the text is used; an edited subject is ignored.");
  if (reply.analysis !== undefined && reply.analysis !== "") {
    lines.push("", "Staff notes (posted with a draft only):", reply.analysis);
  }
  return lines.join("\n");
}

/**
 * Asks the reader what becomes of the reply: the choice ("draft" or "send")
 * with the text as they left it (edited, where the card allows), null when
 * they cancelled or wrote feedback instead, or "unavailable" on a prifly
 * without the mail card.
 */
export async function askReply(
  api: MailCardApi,
  auth: Creds,
  reply: Reply,
): Promise<{ choice: "draft" | "send"; text: string } | null | "unavailable"> {
  const features = api.features ?? [];
  const edit = api.chooseMailEdit !== undefined && features.includes("choose-mail-edit");
  if (!edit && (api.chooseMail === undefined || !features.includes("choose-mail")))
    return "unavailable";
  const about = await ticket(auth, reply.ticket);
  const spec = {
    title: `Reply on ODI support ticket #${reply.ticket}`,
    summary: `Reply to ${about.reporter_name} on "${about.title}": save it as a draft for staff to review in ODI, or send it now.`,
    content: reply.text,
    details: details(auth, reply, edit),
    mail: {
      from: "Artemis support",
      to: about.reporter_name,
      subject: `Re: ${about.title} (#${reply.ticket})`,
      text: reply.text,
      html: replyHtml(reply.text, reply.pictures),
      images: reply.pictures.map((picture, index) => ({
        id: `picture-${index + 1}`,
        mimeType: mediaTypeOf(picture.name),
        bytes: picture.bytes,
      })),
    },
  };
  if (edit) {
    const edited = await api.chooseMailEdit?.(spec);
    return edited === null || edited === undefined
      ? null
      : { choice: edited.choice, text: edited.text };
  }
  const choice = await api.chooseMail?.(spec);
  return choice === null || choice === undefined ? null : { choice, text: reply.text };
}
