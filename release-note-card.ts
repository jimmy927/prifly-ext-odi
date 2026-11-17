/**
 * The MCP tool `odi_releasenote_confirm`: a session that has drafted an ODI
 * release note (a `<date>-<slug>` draft folder with en.md and
 * release.json) shows it to the reader on prifly's confirm card before
 * it is posted to prod (nothing about the note is committed). Where the window has "confirm-form", the files are edited in a
 * form (the text, and release.json's fields as labelled fields and
 * dropdowns); otherwise the two files sit in one editable box. Confirm
 * approves them as they are or as the reader edited them (the edit is written
 * back to the folder), and feedback or Cancel sends the session back to revise.
 */

import { basename, join, resolve } from "node:path";
import * as git from "./git";
import type { ConfirmFormField, ConfirmSpec, ExtensionApi, ExtensionTool } from "./prifly-api";
import {
  bunSpawn,
  type Check,
  checkCommit,
  folderName,
  NO_TOKEN,
  type PostSpawn,
  postPlan,
  storedToken,
} from "./release-note-post";
import { type Failure, locate, type Preview, renderPreviews } from "./release-note-preview";

export type NoteCardApi = Pick<
  ExtensionApi,
  "features" | "confirm" | "confirmEdit" | "confirmForm" | "secrets"
> &
  Partial<Pick<ExtensionApi, "sessions" | "log">>;

const FILES = ["en.md", "release.json"] as const;
type FileName = (typeof FILES)[number];
export type NoteFiles = Record<FileName, string>;

const REQUIRED = ["audience", "level", "summary_en"] as const;
const MARKER = /^=== (en\.md|release\.json) ===$/;

/** The two files in one box, each under its marker line. */
export function noteBox(files: NoteFiles): string {
  return FILES.map((name) => `=== ${name} ===\n${files[name].replace(/\n+$/, "")}\n`).join("\n");
}

/** The files back out of the box; throws "Not done: ..." on a missing or repeated marker. */
export function parseBox(box: string): NoteFiles {
  const found: Partial<Record<FileName, string[]>> = {};
  let current: string[] | null = null;
  for (const line of box.replaceAll("\r\n", "\n").split("\n")) {
    const marker = MARKER.exec(line.trimEnd());
    if (marker !== null) {
      const name = marker[1] as FileName;
      if (found[name] !== undefined)
        throw new Error(
          `Not done: the marker "=== ${name} ===" appears twice. Nothing was written.`,
        );
      current = [];
      found[name] = current;
    } else current?.push(line);
  }
  const files = {} as NoteFiles;
  for (const name of FILES) {
    const lines = found[name];
    if (lines === undefined)
      throw new Error(`Not done: the marker "=== ${name} ===" is missing. Nothing was written.`);
    files[name] = `${lines.join("\n").replace(/^\n+|\n+$/g, "")}\n`;
  }
  return files;
}

/** The parsed release.json when it is JSON with the required fields; throws "Not done: ..." otherwise. */
export function checkJson(text: string): Record<string, unknown> {
  let parsed: unknown;
  try {
    parsed = JSON.parse(text);
  } catch (caught) {
    throw new Error(
      `Not done: release.json is not valid JSON (${String(caught)}). Nothing was written.`,
    );
  }
  if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed))
    throw new Error("Not done: release.json must be a JSON object. Nothing was written.");
  const object = parsed as Record<string, unknown>;
  for (const key of REQUIRED) {
    if (typeof object[key] !== "string" || object[key] === "")
      throw new Error(`Not done: release.json needs a non-empty "${key}". Nothing was written.`);
  }
  return object;
}

/**
 * Where the note folder is: on this host's own disk, or on the calling session's
 * machine, reached only through that machine's shell (never a cross-OS file access).
 */
export type Place = {
  /** The folder as the session gave it, for messages. */
  shown: string;
  read(): Promise<NoteFiles>;
  write(name: FileName, text: string): Promise<void>;
};

const NOTE_MARK = "@@@odi-note@@@";
/** Print each file as base64 under a marker line, or marked "missing"; $1 is the folder. */
const READ_SCRIPT = `d=$1; for f in ${FILES.join(" ")}; do if [ -f "$d/$f" ]; then printf '\\n${NOTE_MARK} %s present\\n' "$f"; base64 < "$d/$f" | tr -d '\\n'; else printf '\\n${NOTE_MARK} %s missing\\n' "$f"; fi; done`;
/** Write the base64 in $2 as the exact bytes of the file $1. */
const WRITE_SCRIPT = 'printf %s "$2" | base64 -d > "$1"';
/** Neither script depends on where it starts; /tmp exists on every machine we reach. */
const SHELL_CWD = "/tmp";

/** The files out of READ_SCRIPT's output; throws "Not done: <path> does not exist." for a missing one. */
export function parseRead(out: string, shown: (name: FileName) => string): NoteFiles {
  const seen = new Map<string, string | null>();
  for (const part of `\n${out}`.split(`\n${NOTE_MARK} `).slice(1)) {
    const end = part.indexOf("\n");
    const head = (end < 0 ? part : part.slice(0, end)).split(" ");
    const body = end < 0 ? "" : part.slice(end + 1).trim();
    seen.set(head[0] ?? "", head[1] === "present" ? body : null);
  }
  const files = {} as NoteFiles;
  for (const name of FILES) {
    const body = seen.get(name);
    if (body === undefined || body === null)
      throw new Error(`Not done: ${shown(name)} does not exist.`);
    files[name] = Buffer.from(body, "base64").toString("utf8");
  }
  return files;
}

function remotePlace(dir: string, shown: string, machine: string): Place {
  const sep = shown.includes("\\") ? "\\" : "/";
  const path = (name: string) => `${shown.replace(/[\\/]+$/, "")}${sep}${name}`;
  const at = (name: string) => `${dir.replace(/\/+$/, "")}/${name}`;
  return {
    shown,
    async read() {
      const ran = await git.shell(SHELL_CWD, READ_SCRIPT, [dir], machine);
      if (ran.code !== 0)
        throw new Error(
          `Not done: could not read ${shown} on ${machine} (${ran.code}): ${ran.err || "no message"}`,
        );
      return parseRead(ran.out, path);
    },
    async write(name, text) {
      const body = Buffer.from(text, "utf8").toString("base64");
      const ran = await git.shell(SHELL_CWD, WRITE_SCRIPT, [at(name), body], machine);
      if (ran.code !== 0)
        throw new Error(
          `Not done: could not write ${path(name)} on ${machine} (${ran.code}): ${ran.err || "no message"}`,
        );
    },
  };
}

function localPlace(dir: string): Place {
  return {
    shown: dir,
    async read() {
      const files = {} as NoteFiles;
      for (const name of FILES) {
        const file = Bun.file(join(dir, name));
        if (!(await file.exists())) throw new Error(`Not done: ${join(dir, name)} does not exist.`);
        files[name] = await file.text();
      }
      return files;
    },
    async write(name, text) {
      await Bun.write(join(dir, name), text);
    },
  };
}

/** The folder where the session is: only a path on this host's own OS is resolve()d. */
export function placeOf(folder: string, machine: string | null): Place {
  const at = locate(folder, machine);
  return at.machine === null
    ? localPlace(resolve(at.dir))
    : remotePlace(at.dir, folder, at.machine);
}

const SUMMARY =
  "Approve this release note. Once posted and its commit is deployed, product management or sales review and approve it in Artemis before customers see it.";

/** The card's summary: in replace mode it first says what Confirm does to the note already on prod. */
export function summaryOf(folder: string, check: Check): string {
  return check.replaceable
    ? `Confirming replaces the note ${folderName(folder)} already on prod, which no person has edited or approved yet; its commit and ticket stay as they are. ${SUMMARY}`
    : SUMMARY;
}

/** What the card shows besides the files: the rendered pages. */
export type View = {
  summary?: string;
  previews?: Preview[];
  /** The content tab's label; "Edit text" unless the box cannot be edited. */
  contentLabel?: string;
};

/** The card for a drafted note: its box holds the two files. */
export function noteSpec(
  folder: string,
  files: NoteFiles,
  view: View = {},
): ConfirmSpec & { content: string } {
  const json = checkJson(files["release.json"]);
  const picture =
    typeof json["picture"] === "string" && json["picture"] !== "" ? json["picture"] : "none";
  const details = [
    `Folder: ${folder}`,
    `Audience: ${String(json["audience"])}`,
    `Level: ${String(json["level"])}`,
    `Picture: ${picture}`,
  ];
  const shown =
    view.previews === undefined
      ? {}
      : { previews: view.previews, contentLabel: view.contentLabel ?? "Edit text" };
  return {
    title: `Release note: ${basename(folder)}`,
    summary: view.summary ?? SUMMARY,
    content: noteBox(files),
    details: details.join("\n"),
    ...shown,
  };
}

const text = (value: unknown): string =>
  typeof value === "string" ? value : typeof value === "number" ? String(value) : "";

/** The form for a drafted note: the text, then release.json's fields (rules: the releasenotes skill). */
export function noteForm(files: NoteFiles): ConfirmFormField[] {
  const json = checkJson(files["release.json"]);
  const value = (key: string) => text(json[key]);
  return [
    { key: "en.md", label: "English text", kind: "textarea", value: files["en.md"] },
    {
      key: "summary_en",
      label: "Summary (English)",
      kind: "textarea",
      value: value("summary_en"),
      required: true,
      hint: "Exactly one sentence: the line the news email shows for the note.",
    },
    {
      key: "audience",
      label: "Audience",
      kind: "choice",
      value: value("audience"),
      required: true,
      options: [
        { value: "all", label: "All users (customers see it once staff approve it)" },
        { value: "staff", label: "Staff only" },
      ],
    },
    {
      key: "level",
      label: "Level",
      kind: "choice",
      value: value("level"),
      required: true,
      options: [
        { value: "small", label: "Small: a tweak" },
        { value: "medium", label: "Medium: a visible improvement" },
        { value: "large", label: "Large: a new screen or workflow" },
      ],
    },
    { key: "date", label: "Release date", kind: "date", value: value("date"), required: true },
    {
      key: "ticket",
      label: "Ticket",
      kind: "text",
      value: value("ticket"),
      hint: "Empty for none",
    },
    {
      key: "picture",
      label: "Lead picture",
      kind: "text",
      value: value("picture"),
      hint: "The picture's filename in the draft folder; required when the audience is all.",
    },
  ];
}

/** The card with its form; `content` stays the box text for a prifly without "confirm-form". */
export function formSpec(
  folder: string,
  files: NoteFiles,
  view: View = {},
): ConfirmSpec & { form: ConfirmFormField[] } {
  return { ...noteSpec(folder, files, view), form: noteForm(files) };
}

/**
 * The files after the reader's form answer, compared with what the form showed:
 * only a changed field is touched, release.json keeps its other keys and its
 * key order (a new key goes last), an empty ticket is null and an emptied
 * picture drops its key.
 */
export function applyForm(
  shown: ConfirmFormField[],
  answer: Record<string, string>,
  files: NoteFiles,
): NoteFiles {
  const next = { ...files };
  const json = checkJson(files["release.json"]);
  let jsonChanged = false;
  for (const field of shown) {
    const now = answer[field.key] ?? field.value;
    if (now === field.value) continue;
    if (field.key === "en.md") {
      next[field.key] = `${now.replaceAll("\r\n", "\n").replace(/^\n+|\n+$/g, "")}\n`;
      continue;
    }
    jsonChanged = true;
    if (field.key === "ticket" && now === "") json[field.key] = null;
    else if (field.key === "picture" && now === "") delete json[field.key];
    else json[field.key] = now;
  }
  if (jsonChanged) {
    next["release.json"] = `${JSON.stringify(json, null, 2)}\n`;
    checkJson(next["release.json"]);
  }
  return next;
}

const FIX_AND_CALL_AGAIN = "Fix the cause, then call odi_releasenote_confirm again. Post nothing.";

/** The error for a render that failed: the reason, the exit code where there is one, and the whole stderr. */
function failureError(
  { reason, stderr, code }: Failure,
  head = "the previews could not be rendered, so no card was shown and the reader has seen nothing",
): Error {
  const lines = [`Not done: ${head} (${reason}).`];
  if (code !== null) lines.push(`Exit code: ${code}`);
  lines.push(`stderr:\n${stderr.trim() === "" ? "(empty)" : stderr.replace(/\n+$/, "")}`);
  lines.push(FIX_AND_CALL_AGAIN);
  return new Error(lines.join("\n"));
}

/** Render the note for the card; throws "Not done: ..." when it cannot be drawn: the reader cannot judge a note they cannot see. */
async function viewOf(
  api: NoteCardApi,
  folder: string,
  machine: string | null,
  checkout: string | null,
  summary: Promise<string>,
): Promise<View> {
  if (!(api.features ?? []).includes("confirm-previews"))
    throw new Error(
      "Not done: this prifly window cannot draw previews (no confirm-previews), so no card was shown and the reader has seen nothing. Use a prifly window that has it, then call odi_releasenote_confirm again. Post nothing.",
    );
  const rendered = await renderPreviews(folder, machine, checkout);
  if ("failed" in rendered) throw failureError(rendered.failed);
  // The check ran beside the render; the card needs both.
  return { summary: await summary, previews: rendered.previews };
}

const changed = (a: NoteFiles, b: NoteFiles): FileName[] =>
  FILES.filter((name) => a[name] !== b[name]);

/**
 * A no is Cancel, feedback, or a message the reader sent in the chat while the
 * card waited (prifly's window turns the card down for it): the extension is
 * told none of these apart, so the answer names them all.
 */
const declinedAnswer =
  "Not done: the reader did not approve the release note. They cancelled the card, wrote feedback on it, or sent a message in the chat in its place; a note or a message comes to you as well. Read it before revising: if they meant to approve, ask them rather than revising. Then call odi_releasenote_confirm again. Post nothing.";

/** The answer to the session, with what the reader changed. */
function answerOf(
  original: NoteFiles,
  current: NoteFiles,
  approved: boolean,
  posted: string,
): string {
  const edited = changed(original, current);
  const lines = [approved ? "The reader approved the release note." : declinedAnswer];
  // Only a Confirm writes an edit, so an edited note is always an approved one.
  if (edited.length > 0) {
    const now = edited.map((name) => `--- ${name} ---\n${current[name]}`).join("\n");
    lines.push(`The reader edited it first (${edited.join(", ")}); the files now read:\n${now}`);
  }
  if (approved) lines.push(posted);
  return lines.join("\n");
}

/** The files as the reader left them on the editable card, and as it showed them; null: feedback or cancel. */
async function askEdit(
  api: NoteCardApi,
  folder: string,
  original: NoteFiles,
  view: View,
  form: boolean,
): Promise<{ shown: NoteFiles; result: NoteFiles } | null> {
  if (form) {
    const spec = formSpec(folder, original, view);
    const answer = await api.confirmForm?.(spec);
    if (answer === null || answer === undefined) return null;
    return { shown: original, result: applyForm(spec.form, answer, original) };
  }
  const spec = noteSpec(folder, original, view);
  const answer = await api.confirmEdit?.(spec);
  if (answer === null || answer === undefined) return null;
  const result = parseBox(answer);
  checkJson(result["release.json"]);
  // Compare against what the box showed, so trailing newlines alone are not an edit.
  return { shown: parseBox(spec.content), result };
}

/**
 * Show the editable card once: Confirm approves the note as the reader left it.
 * An edit is written to the folder and rendered once more, only to check that it
 * still renders; the card is not shown again (a second card, almost the same as
 * the first, read as approving everything twice: 2026-11-16).
 */
async function editOnce(
  api: NoteCardApi,
  place: Place,
  machine: string | null,
  checkout: string | null,
  original: NoteFiles,
  form: boolean,
  summary: Promise<string>,
): Promise<{ current: NoteFiles; approved: boolean }> {
  const folder = place.shown;
  const view = await viewOf(api, folder, machine, checkout, summary);
  const asked = await askEdit(api, folder, original, view, form);
  if (asked === null) return { current: original, approved: false };
  const edited = changed(asked.shown, asked.result);
  const current = { ...original };
  for (const name of edited) {
    await place.write(name, asked.result[name]);
    current[name] = asked.result[name];
  }
  // A failed render of the edited note is an error, not an approval: it could not be posted as it is.
  if (edited.length > 0) {
    const rendered = await renderPreviews(folder, machine, checkout);
    if ("failed" in rendered)
      throw failureError(
        rendered.failed,
        `the reader confirmed an edit (${edited.join(", ")}, written to the folder), but the edited note could not be rendered, so it is not approved`,
      );
  }
  return { current, approved: true };
}

async function confirmNote(
  api: NoteCardApi,
  place: Place,
  machine: string | null,
  checkout: string | null,
  checking: Promise<Check>,
  post: (check: Check) => Promise<string>,
): Promise<string> {
  const folder = place.shown;
  const summary = checking.then((check) => summaryOf(folder, check));
  const posted = async () => post(await checking);
  const features = api.features ?? [];
  const form = api.confirmForm !== undefined && features.includes("confirm-form");
  const edit = form || (api.confirmEdit !== undefined && features.includes("confirm-edit"));
  if (!edit && (api.confirm === undefined || !features.includes("confirm")))
    throw new Error(
      "Not done: this prifly window cannot show a confirm card, so the reader cannot approve the note. Nothing may be posted unconfirmed.",
    );
  const original = await place.read();
  if (!edit) {
    // No editable box: nothing can have changed, so the files are left byte for byte.
    const view = {
      ...(await viewOf(api, folder, machine, checkout, summary)),
      contentLabel: "Text",
    };
    const approved = (await api.confirm?.(noteSpec(folder, original, view))) === true;
    return answerOf(original, original, approved, approved ? await posted() : "");
  }
  const done = await editOnce(api, place, machine, checkout, original, form, summary);
  return answerOf(original, done.current, done.approved, done.approved ? await posted() : "");
}

/** The tool; the session drafts the folder in its scratchpad and calls it before posting it to prod. */
export function releaseNoteTools(api: NoteCardApi, spawn: PostSpawn = bunSpawn): ExtensionTool[] {
  return [
    {
      name: "odi_releasenote_confirm",
      description:
        "Show a drafted ODI release note to the reader for approval BEFORE posting it to prod. The reader sees the note as customers will see it (news email, To Do card, release notes page), and en.md as an editable text with release.json's fields as labelled fields and dropdowns in a form (an older prifly shows both files in one editable box); they confirm (possibly after editing: one Confirm approves the note as they left it, the edit is written into the folder and listed in the answer) or write feedback, which comes back as the answer: revise and call again. Without previews there is no card: when this prifly or the ODI checkout cannot draw them, an error comes back with the render's full stderr and exit code, and you must fix the cause and call again, posting nothing. When the reader confirms, this tool itself posts the note to prod as a draft (with the release-notes token the reader keeps in this extension's settings, which you never see) and the answer says whether it was posted; do not run post_release_note or use the vault. A folder named like an existing ODI release note that no person has edited or approved yet replaces that note on prod (the card says so; its commit and ticket stay as they are) instead of creating one; once a person has edited or approved it, it is refused and you use a new folder name. Commit nothing.",
      inputSchema: {
        type: "object",
        properties: {
          folder: {
            type: "string",
            description:
              "Absolute path of the drafted <YYYY-MM-DD>-<slug> folder (en.md, release.json, pictures) in your scratchpad.",
          },
          commit: {
            type: "string",
            description:
              "The sha (7 to 40 hex digits) of your landed commit on master that the note describes. Leave it out only when the change is already live.",
          },
        },
        required: ["folder"],
      },
      async call(args, ctx) {
        const folder = args["folder"];
        if (typeof folder !== "string" || folder === "")
          throw new Error("folder is the absolute path of the <date>-<slug> draft folder.");
        const commit = checkCommit(args["commit"]);
        const token = await storedToken(api);
        if (token === null) return NO_TOKEN;
        const session = api.sessions?.().find((one) => one.id === ctx.session);
        const machine = session?.machine ?? null;
        // A note drafted in the scratchpad is outside every checkout: the session's own renders it.
        const checkout = session?.cwd ? session.cwd : null;
        const place = placeOf(folder, machine);
        const at = locate(folder, machine);
        // The check starts now, beside the previews; the post reads the reader's edits from the folder.
        const { checking, post } = postPlan(spawn, token, at, checkout, commit, api.log?.bind(api));
        return confirmNote(api, place, machine, checkout, checking, post);
      },
    },
  ];
}
