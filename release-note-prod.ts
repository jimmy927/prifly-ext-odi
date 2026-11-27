/**
 * Reading and editing a release note already on prod, through the session's
 * ODI checkout: `post_release_note <folder> --show --into <dir>` writes prod's
 * current note as a draft folder, and `--edit --if-revision <r>` changes it
 * only when prod still holds that revision. Both end with one
 * `ODI-RESULT {json}` line (parseResult); the token stays in the child's
 * environment, as for a post.
 */

import { folderName, orNone, type PostSpawn, parseResult, runManage } from "./release-note-post";

export type At = { cwd: string; machine: string | null };

/** What `--show` found: prod's note as a folder at `path` and its revision, or why not ("Not done: ..."). */
export type Shown =
  | {
      ok: true;
      path: string;
      revision: string;
      editedBy: string | null;
      editedAt: string | null;
      pictures: string[];
    }
  | { ok: false; message: string };

const text = (value: unknown): string | null =>
  typeof value === "string" && value !== "" ? value : null;

/** The folder `--show` writes into: `.on-prod/` beside the draft, on the draft's own machine. */
export function prodCopyDir(draft: string): string {
  const trimmed = draft.replace(/[\\/]+$/, "");
  const sep = trimmed.includes("/") ? "/" : "\\";
  const parent = trimmed.replace(/[\\/][^\\/]+$/, "");
  return `${parent}${sep}.on-prod`;
}

/** Why an older checkout or prod cannot do this: a one-line reason, or null. */
function outdated(output: string, result: Record<string, unknown> | null): string | null {
  if (result?.["code"] === "prod_outdated")
    return "prod predates editing release notes (no GET for one note); it needs a deploy of ODI's master first.";
  if (/unrecognized arguments?: .*--(show|edit|into|if-revision)/.test(output))
    return "the session's ODI checkout predates `post_release_note --show/--edit`; merge origin/master into it and call odi_releasenote_edit again.";
  return null;
}

const notEditable = (name: string): string =>
  `Not done: no note ${name} that can still be edited is on prod: it is not there, or staff have approved it (an approved note is never changed from here). Nothing was changed; no card was shown.`;

/** Write prod's current note into `<into>/<name>/` and return where, with its revision. */
export async function showNote(
  spawn: PostSpawn,
  token: string,
  at: At,
  folder: string,
  into: string,
  platform: string = process.platform,
): Promise<Shown> {
  const name = folderName(folder);
  const args = ["manage.py", "post_release_note", folder, "--show", "--into", into];
  const ran = await runManage(spawn, token, at, args, platform);
  if (!ran.started) return { ok: false, message: `Not done: ${ran.why} No card was shown.` };
  const result = parseResult(ran.output);
  const old = outdated(ran.output, result);
  if (old !== null) return { ok: false, message: `Not done: ${old} No card was shown.` };
  if (result?.["status"] === "not_editable") return { ok: false, message: notEditable(name) };
  const revision = text(result?.["revision"]);
  if (ran.code !== 0 || result?.["status"] !== "shown" || revision === null)
    return {
      ok: false,
      message: `Not done: ${ran.shown} could not read ${name} from prod (exit code ${ran.code}); no card was shown. Output:\n${orNone(ran.output)}`,
    };
  const sep = into.includes("/") ? "/" : "\\";
  const pictures = Array.isArray(result["pictures"])
    ? result["pictures"].filter((one): one is string => typeof one === "string")
    : [];
  return {
    ok: true,
    path: `${into.replace(/[\\/]+$/, "")}${sep}${name}`,
    revision,
    editedBy: text(result["edited_by_name"]),
    editedAt: text(result["edited_at"]),
    pictures,
  };
}

const list = (value: unknown): string[] =>
  Array.isArray(value) ? value.filter((one): one is string => typeof one === "string") : [];

/** Change the note on prod to the folder, only if prod still holds `revision`; the answer is text for the session. */
export async function editNote(
  spawn: PostSpawn,
  token: string,
  at: At,
  folder: string,
  revision: string,
  platform: string = process.platform,
): Promise<string> {
  const name = folderName(folder);
  // The equals form keeps a value from ever being read as an option.
  const args = ["manage.py", "post_release_note", folder, "--edit", `--if-revision=${revision}`];
  const ran = await runManage(spawn, token, at, args, platform);
  if (!ran.started)
    return `Not changed: ${ran.why} The reader approved the edit, but prod still holds the old note.`;
  const result = parseResult(ran.output);
  const status = result?.["status"];
  if (status === "conflict")
    return `Not changed: someone changed ${name} on prod after the card opened, so it was left as they made it. Call odi_releasenote_edit again to see the new version beside yours.`;
  if (status === "not_editable")
    return `Not changed: ${name} was approved or removed on prod after the card opened. Nothing was changed.`;
  const old = outdated(ran.output, result);
  if (old !== null) return `Not changed: ${old}`;
  if (ran.code !== 0 || result === null || status !== "edited")
    return `Not changed: ${ran.shown} exited with code ${ran.code}; the reader approved the edit, but it may not be on prod. Output:\n${orNone(ran.output)}`;
  const fields = list(result["fields"]);
  const added = list(result["added"]);
  const replaced = list(result["replaced"]);
  return [
    `Edited on prod: ${name} (${ran.shown}, exit code 0).`,
    `Fields changed: ${fields.length === 0 ? "none" : fields.join(", ")}.`,
    `Pictures added: ${added.length === 0 ? "none" : added.join(", ")}; sent again under the same name: ${replaced.length === 0 ? "none" : replaced.join(", ")}.`,
    "Its commit, ticket and approval state are as they were. Commit nothing; the note lives on prod, not in git.",
  ].join("\n");
}
