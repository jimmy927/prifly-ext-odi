/**
 * What a staff reply may contain, in one place: the tool descriptions, the
 * refusal of raw HTML and the card's preview all follow ODI's own rules
 * (`core/logic/email_markdown.py`).
 */

/**
 * The reply format as the tools state it. `prompt.md` mirrors this wording by
 * hand: change both together. An ODI unit test pins `email_markdown`'s rules
 * and points here, so a rule changed there is changed here.
 */
export const REPLY_FORMAT =
  "Markdown: paragraphs, **bold**, *italics*, lists, GFM pipe tables, inline code, http(s) links (absolute: https://odi.artemisrec.com/...). Raw HTML, headings, quotes and code blocks are shown as typed. A line reading exactly [picture N] places the Nth picture.";

export const HTML_REFUSAL = "Write Markdown: raw HTML is shown to the customer as typed.";

/** An opening or closing tag of letters, or a well-known tag name cut off before its `>`. `a < b` and `<3` are not tags. */
const HTML_TAG =
  /<\/?[A-Za-z][A-Za-z0-9-]*(?:\s[^<>]*)?\/?>|<\/?(?:table|thead|tbody|tr|td|th|div|span|p|br|hr|b|i|u|a|img|ul|ol|li|h[1-6]|pre|code|strong|em|script|style|blockquote)(?=[\s/>]|$)/i;

/** The refusal when the text holds an HTML tag, else null. */
export function checkNoHtml(text: string): string | null {
  return HTML_TAG.test(text) ? HTML_REFUSAL : null;
}
