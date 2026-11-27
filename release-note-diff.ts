/**
 * The edit card's Changes tab: what differs between the note on prod now and
 * the folder after Confirm, field by field, with a word diff of the text and
 * which pictures are kept or added. Self-contained HTML, every value escaped.
 */

import { escapeHtml } from "./release-note-compare";
import type { NoteFiles } from "./release-note-place";

type Fields = {
  title: string;
  summary: string;
  level: string;
  audience: string;
  picture: string;
  body: string;
};

/** A note's title (its first `# ` line) and the text after it, as ODI's split_title reads them. */
export function splitTitle(markdown: string): { title: string; body: string } {
  const lines = markdown.replaceAll("\r\n", "\n").split("\n");
  const at = lines.findIndex((line) => line.startsWith("# "));
  if (at < 0) return { title: "", body: markdown.trim() };
  return {
    title: (lines[at] ?? "").slice(2).trim(),
    body: lines
      .slice(at + 1)
      .join("\n")
      .trim(),
  };
}

const str = (value: unknown): string => (typeof value === "string" ? value : "");

function fieldsOf(files: NoteFiles): Fields {
  let json: Record<string, unknown> = {};
  try {
    const parsed: unknown = JSON.parse(files["release.json"]);
    if (typeof parsed === "object" && parsed !== null) json = parsed as Record<string, unknown>;
  } catch {
    // A broken release.json shows as empty fields; the card refuses it elsewhere.
  }
  const { title, body } = splitTitle(files["en.md"]);
  return {
    title,
    body,
    summary: str(json["summary_en"]),
    level: str(json["level"]),
    audience: str(json["audience"]),
    picture: str(json["picture"]),
  };
}

/** Past this many words a side, the text is shown whole, struck and inserted, instead of diffed. */
const MAX_WORDS = 1500;

/** The two texts as HTML, removed words marked in `before` and added ones in `after`. */
export function wordDiff(before: string, after: string): { before: string; after: string } {
  const a = before.split(/(\s+)/);
  const b = after.split(/(\s+)/);
  if (a.length > MAX_WORDS || b.length > MAX_WORDS)
    return {
      before: `<del>${escapeHtml(before)}</del>`,
      after: `<ins>${escapeHtml(after)}</ins>`,
    };
  const lcs = lcsOf(a, b);
  const left: string[] = [];
  const right: string[] = [];
  let i = 0;
  let j = 0;
  while (i < a.length || j < b.length) {
    const x = a[i] ?? "";
    const y = b[j] ?? "";
    if (i < a.length && j < b.length && x === y) {
      left.push(escapeHtml(x));
      right.push(escapeHtml(y));
      i++;
      j++;
    } else if (j < b.length && (i >= a.length || lcs(i, j + 1) >= lcs(i + 1, j))) {
      right.push(marked("ins", y));
      j++;
    } else {
      left.push(marked("del", x));
      i++;
    }
  }
  return { before: left.join(""), after: right.join("") };
}

/** A word in `<ins>` or `<del>`; whitespace stays bare. */
const marked = (tag: string, word: string): string =>
  /^\s+$/.test(word) ? word : `<${tag}>${escapeHtml(word)}</${tag}>`;

/** The longest common subsequence's length of a[i..] and b[j..], as a lookup. */
function lcsOf(a: string[], b: string[]): (i: number, j: number) => number {
  const width = b.length + 1;
  const table = new Int32Array((a.length + 1) * width);
  const at = (i: number, j: number): number => table[i * width + j] ?? 0;
  for (let i = a.length - 1; i >= 0; i--)
    for (let j = b.length - 1; j >= 0; j--)
      table[i * width + j] =
        a[i] === b[j] ? at(i + 1, j + 1) + 1 : Math.max(at(i + 1, j), at(i, j + 1));
  return at;
}

/** The pictures a folder's text names: the lead picture and every `](name)` image reference. */
export function referencedPictures(files: NoteFiles): string[] {
  const { picture, body } = fieldsOf(files);
  const names = [...body.matchAll(/!\[[^\]]*\]\(([^)\s]+)\)/g)].map((match) => match[1] ?? "");
  return [...new Set([picture, ...names].filter((name) => name !== "" && !name.includes("/")))];
}

/** ODI keeps every picture as WebP under its stem: `a.png` on prod is `a.webp`. */
const stem = (name: string): string => name.replace(/\.[^.]+$/, "").toLowerCase();

function pictureRow(prodPictures: string[], next: NoteFiles): string {
  const onProd = new Set(prodPictures.map(stem));
  const named = referencedPictures(next);
  const chip = (kind: string, label: string) =>
    `<span class="pic ${kind}">${escapeHtml(label)}</span>`;
  const now =
    prodPictures.map((name) => chip("keep", name)).join("") || '<span class="same">none</span>';
  const after = [
    ...named.map((name) =>
      onProd.has(stem(name)) ? chip("keep", `${name} · kept`) : chip("add", `${name} · added`),
    ),
    ...prodPictures
      .filter((name) => !named.some((one) => stem(one) === stem(name)))
      .map((name) => chip("keep", `${name} · stays, unused`)),
  ].join("");
  return `<div class="row"><div class="k">Pictures</div><div class="pics">${now}</div><div class="pics">${after || '<span class="same">none</span>'}</div></div>`;
}

const LABELS: [keyof Fields, string][] = [
  ["title", "Title"],
  ["summary", "Summary"],
  ["level", "Level"],
  ["audience", "Audience"],
  ["picture", "Lead picture"],
  ["body", "Body"],
];

const CSS = `body{margin:0;font:14px/1.5 'Segoe UI',system-ui,sans-serif;background:#fff;color:#1f2328}
.wrap{max-width:1100px;margin:0 auto;padding:16px 20px}
h1{font-size:16px;margin:0 0 4px}
.meta{color:#59636e;font-size:12px;margin-bottom:14px}
.badge{display:inline-block;padding:1px 8px;border-radius:10px;font-size:12px;margin-right:6px;background:#fff8c5;color:#7d4e00;border:1px solid #d4a72c}
.row{display:grid;grid-template-columns:120px 1fr 1fr;border-top:1px solid #d1d9e0}
.row>div{padding:8px 10px;white-space:pre-wrap;overflow-wrap:anywhere}
.head>div{font-weight:600;font-size:12px;color:#59636e;background:#f6f8fa}
.k{font-weight:600}
.same{color:#59636e}
del{background:#ffebe9;color:#82071e}
ins{background:#dafbe1;color:#116329;text-decoration:none}
.row>div.pics{display:flex;gap:8px;flex-wrap:wrap;align-items:flex-start;white-space:normal}
.pic{border:1px solid #d1d9e0;border-radius:6px;padding:3px 8px;font-size:12px}
.pic.add{border-color:#1a7f37;background:#dafbe1}
.pic.keep{color:#59636e}`;

export type ProdMeta = { editedBy: string | null; editedAt: string | null; pictures: string[] };

/** The Changes tab for `name`: prod's files beside the new ones. */
export function changesPage(
  name: string,
  prod: NoteFiles,
  next: NoteFiles,
  meta: ProdMeta,
): string {
  const was = fieldsOf(prod);
  const will = fieldsOf(next);
  const rows = LABELS.map(([key, label]) => {
    if (was[key] === will[key])
      return `<div class="row"><div class="k">${label}</div><div class="same">${escapeHtml(was[key]) || "(empty)"}</div><div class="same">unchanged</div></div>`;
    const diff =
      key === "body" || key === "title" || key === "summary"
        ? wordDiff(was[key], will[key])
        : {
            before: `<del>${escapeHtml(was[key])}</del>`,
            after: `<ins>${escapeHtml(will[key])}</ins>`,
          };
    return `<div class="row"><div class="k">${label}</div><div>${diff.before}</div><div>${diff.after}</div></div>`;
  });
  const badge =
    meta.editedBy === null
      ? '<span class="badge">Not edited or approved by staff yet</span>'
      : `<span class="badge">Edited by ${escapeHtml(meta.editedBy)}${meta.editedAt === null ? "" : ` on ${escapeHtml(meta.editedAt)}`}, not approved</span>`;
  return [
    "<!doctype html>",
    `<html><head><meta charset="utf-8"><style>${CSS}</style></head><body><div class="wrap">`,
    `<h1>Changes to ${escapeHtml(name)}</h1>`,
    `<div class="meta">${badge}Prod as it was when this card opened. Confirm changes it only if nobody changes it on prod meanwhile.</div>`,
    '<div class="row head"><div>Field</div><div>On prod now</div><div>After Confirm</div></div>',
    ...rows,
    pictureRow(meta.pictures, next),
    "</div></body></html>",
  ].join("");
}
