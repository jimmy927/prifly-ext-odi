/**
 * One preview tab of the edit card: the page as it is on prod now beside the
 * page after Confirm. Both are ODI's own renders, each in a nested
 * `<iframe srcdoc>` so their styles never meet; prifly's preview frame
 * (sandbox="", no scripts) draws nested frames with no script.
 */

import type { Preview } from "./release-note-preview";

/** Text for HTML content. */
export const escapeHtml = (value: string): string =>
  value.replaceAll("&", "&amp;").replaceAll("<", "&lt;").replaceAll(">", "&gt;");

/** Text for a double-quoted attribute, such as srcdoc. */
export const escapeAttr = (value: string): string => escapeHtml(value).replaceAll('"', "&quot;");

const CSS = `html,body{height:100%;margin:0}
body{font:13px/1.4 'Segoe UI',system-ui,sans-serif;color:#1f2328;background:#fff}
.ba{display:grid;grid-template-columns:1fr 1fr;gap:10px;padding:8px;height:100%;box-sizing:border-box}
.pane{display:flex;flex-direction:column;min-height:0;border:1px solid #d1d9e0;border-radius:8px;overflow:hidden}
.cap{display:flex;justify-content:space-between;gap:8px;align-items:center;padding:6px 10px;font-weight:600;border-bottom:1px solid #d1d9e0}
.cap small{font-weight:400;color:#59636e}
.now{background:#f6f8fa}
.new{background:#dafbe1;color:#116329}
iframe{flex:1;border:0;width:100%;min-height:0;display:block;background:#fff}`;

export type Captions = { now: string; nowNote: string; next: string; nextNote: string };

/** The side-by-side page for one view. */
export function comparePage(now: string, next: string, captions: Captions): string {
  const pane = (kind: string, title: string, note: string, html: string) =>
    `<div class="pane"><div class="cap ${kind}">${escapeHtml(title)}<small>${escapeHtml(note)}</small></div><iframe title="${escapeAttr(title)}" srcdoc="${escapeAttr(html)}"></iframe></div>`;
  return [
    "<!doctype html>",
    `<html><head><meta charset="utf-8"><style>${CSS}</style></head><body>`,
    '<div class="ba">',
    pane("now", captions.now, captions.nowNote, now),
    pane("new", captions.next, captions.nextNote, next),
    "</div></body></html>",
  ].join("");
}

/** Each view of `next` beside the same view of `now`, by label; a view prod lacks shows only the new one. */
export function compareTabs(now: Preview[], next: Preview[], captions: Captions): Preview[] {
  return next.map((page) => {
    const before = now.find((one) => one.label === page.label);
    return {
      label: page.label,
      html: before === undefined ? page.html : comparePage(before.html, page.html, captions),
    };
  });
}
