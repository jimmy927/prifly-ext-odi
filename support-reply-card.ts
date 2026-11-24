/**
 * The reply on prifly's mail card: drawn as the reporter will get it, with its
 * pictures in place, and the reader picks Save as draft (posted for staff to
 * review in ODI) or Send now (emailed to the reporter). The drawing is the
 * email ODI's preview route renders for that text; only where that call fails
 * is it our own escaped drawing, and the card says so. Where the card lets the
 * reader edit the text, `askReply` gives back the text as they left it; the
 * drawing is not redrawn meanwhile, since prifly resolves an edit only on the
 * final choice.
 * Where the window has no such card, `askReply` answers "unavailable" and the
 * tools keep their old ways.
 */

import type { ExtensionApi } from "./prifly-api";
import {
  type Creds,
  type EmailPreview,
  mediaTypeOf,
  previewReply,
  type ReplyPicture,
  ticket,
  ticketUrl,
} from "./support-api";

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

/** ODI's `cid:` of the Nth picture in its preview html (`picture_content_id`). */
const ODI_CID = /cid:support-picture-(\d+)@odi/g;

/** ODI's preview html with each picture's `cid:` replaced by where `source` loads it from. */
export function withPictures(
  html: string,
  pictures: ReplyPicture[],
  source: PictureSource,
): string {
  return html.replace(ODI_CID, (whole, digits: string) => {
    const picture = pictures[Number(digits) - 1];
    return picture === undefined ? whole : source(picture, Number(digits));
  });
}

/** What the card shows: ODI's own email, or, when its preview failed, our drawing and why. */
export type Shown = { subject: string | null; html: string; notice: string | null };

/** The notice a fallback card carries, with ODI's error. */
export function fallbackNotice(error: unknown): string {
  const why = error instanceof Error ? error.message : String(error);
  return `Fallback drawing: ODI's preview failed (${why}), so this is not exactly the email the customer gets; Markdown such as tables is not rendered here.`;
}

/** The preview of the reply, or the escaped drawing with the error where ODI could not be asked. */
export async function shownReply(auth: Creds, reply: Reply): Promise<Shown> {
  let email: EmailPreview;
  try {
    email = await previewReply(auth, reply.ticket, reply.text, reply.pictures);
  } catch (error) {
    return {
      subject: null,
      html: replyHtml(reply.text, reply.pictures),
      notice: fallbackNotice(error),
    };
  }
  return {
    subject: email.subject,
    html: withPictures(email.html, reply.pictures, (_picture, number) => `cid:picture-${number}`),
    notice: null,
  };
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
  const shown = await shownReply(auth, reply);
  const lead = `Reply to ${about.reporter_name} on "${about.title}": save it as a draft for staff to review in ODI, or send it now.`;
  const notice = shown.notice === null ? [] : ["", shown.notice];
  const spec = {
    title: `Reply on ODI support ticket #${reply.ticket}`,
    summary: [lead, ...notice].join("\n"),
    content: reply.text,
    details: [details(auth, reply, edit), ...notice].join("\n"),
    mail: {
      from: "Artemis support",
      to: about.reporter_name,
      subject: shown.subject ?? `Re: ${about.title} (#${reply.ticket})`,
      text: reply.text,
      html: shown.html,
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
