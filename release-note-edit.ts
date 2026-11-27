/**
 * The MCP tool `odi_releasenote_edit`: change a release note already on prod
 * (words, level, audience, lead picture, pictures added) while staff have not
 * approved it, a staff-edited one included. The card shows each view (news
 * email, To Do, release notes page) as it is on prod now beside the view after
 * Confirm, both rendered by ODI's own renderer, then a Changes tab field by
 * field, then the editable text. Confirm edits prod only if prod still holds
 * the revision the card showed; it never creates a note.
 */

import { basename } from "node:path";
import type { ExtensionTool } from "./prifly-api";
import {
  cardKind,
  changed,
  editOnce,
  failureError,
  type NoteCardApi,
  needPreviews,
  noteSpec,
  type View,
} from "./release-note-card";
import { compareTabs } from "./release-note-compare";
import { changesPage } from "./release-note-diff";
import { type NoteFiles, placeOf } from "./release-note-place";
import { bunSpawn, NO_TOKEN, type PostSpawn, storedToken } from "./release-note-post";
import { locate, renderPreviews } from "./release-note-preview";
import { editNote, prodCopyDir, showNote } from "./release-note-prod";

const TOOL = "odi_releasenote_edit";

const declinedAnswer =
  "Not done: the reader did not approve the edit. They cancelled the card, wrote feedback on it, or sent a message in the chat in its place; a note or a message comes to you as well. Read it before revising, then call odi_releasenote_edit again. Nothing was changed on prod.";

/** "2026-11-27T14:02:31.123+01:00" as "2026-11-27 14:02". */
const when = (iso: string | null): string =>
  iso === null ? "" : iso.replace("T", " ").slice(0, 16);

/** Render the draft and prod's copy side by side; throws "Not done: ..." when either cannot be drawn. */
async function previewsOf(
  draft: { folder: string; machine: string | null },
  prod: { path: string; machine: string | null },
  checkout: string,
  nowNote: string,
): Promise<View["previews"]> {
  const [next, now] = await Promise.all([
    renderPreviews(draft.folder, draft.machine, checkout),
    renderPreviews(prod.path, prod.machine, checkout),
  ]);
  if ("failed" in next) throw failureError(next.failed, undefined, TOOL);
  if ("failed" in now)
    throw failureError(
      now.failed,
      `the note as it is on prod now (copied to ${prod.path}) could not be rendered, so no card was shown and the reader has seen nothing`,
      TOOL,
    );
  return compareTabs(now.previews, next.previews, {
    now: "On prod now",
    nowNote,
    next: "After Confirm",
    nextNote: "your folder",
  });
}

function answerOf(original: NoteFiles, current: NoteFiles, result: string): string {
  const lines = ["The reader approved the edit."];
  const edited = changed(original, current);
  if (edited.length > 0) {
    const now = edited.map((name) => `--- ${name} ---\n${current[name]}`).join("\n");
    lines.push(`The reader edited it first (${edited.join(", ")}); the files now read:\n${now}`);
  }
  lines.push(result);
  return lines.join("\n");
}

async function editCard(
  api: NoteCardApi,
  spawn: PostSpawn,
  token: string,
  folder: string,
  session: { machine: string | null; checkout: string },
): Promise<string> {
  const { form, edit } = cardKind(api);
  needPreviews(api, TOOL);
  const { machine, checkout } = session;
  const at = locate(folder, machine);
  const runAt = { cwd: checkout, machine: at.machine };
  const shown = await showNote(spawn, token, runAt, at.dir, prodCopyDir(at.dir));
  if (!shown.ok) return shown.message;
  const place = placeOf(folder, machine);
  const [original, prod] = await Promise.all([
    place.read(),
    placeOf(shown.path, at.machine).read(),
  ]);
  const name = basename(at.dir.replaceAll("\\", "/"));
  const by =
    shown.editedBy === null
      ? "not edited or approved by staff yet"
      : `edited by ${shown.editedBy}${shown.editedAt === null ? "" : ` ${when(shown.editedAt)}`}, not approved`;
  const pages = await previewsOf(
    { folder, machine },
    { path: shown.path, machine: at.machine },
    checkout,
    by,
  );
  const changes = changesPage(name, prod, original, {
    editedBy: shown.editedBy,
    editedAt: when(shown.editedAt) || null,
    pictures: shown.pictures,
  });
  const view: View = {
    title: `Edit release note: ${name}`,
    summary: `Confirming changes the note ${name} on prod (${by}) to this folder, only if nobody changes it on prod meanwhile. Its commit, ticket and approval state stay as they are; nothing is created.`,
    previews: [...(pages ?? []), { label: "Changes", html: changes }],
    contentLabel: edit ? "Edit text" : "Text",
    omit: ["ticket", "date"],
  };
  const run = () => editNote(spawn, token, runAt, at.dir, shown.revision);
  if (!edit) {
    const answer = await api.confirm?.(noteSpec(folder, original, view));
    return answer === true ? answerOf(original, original, await run()) : declinedAnswer;
  }
  const done = await editOnce(api, place, { machine, checkout }, original, form, view, TOOL);
  if ("alternative" in done || !done.approved) return declinedAnswer;
  return answerOf(original, done.current, await run());
}

/** The tool; the session revises the note's folder in its scratchpad and calls it. */
export function editTool(api: NoteCardApi, spawn: PostSpawn = bunSpawn): ExtensionTool {
  return {
    name: TOOL,
    description:
      "Change an ODI release note that is already on prod, while staff have not approved it (also one staff have edited). Give the note's <YYYY-MM-DD>-<slug> folder with the new en.md, release.json and pictures; the folder name is the note's. The reader sees each view (news email, To Do card, release notes page) as it is on prod now beside how it will look after Confirm, a Changes tab listing every changed field and the pictures kept or added, and the text to edit; Confirm changes the note on prod (words, level, audience, lead picture; pictures in the folder are uploaded, a picture with a name the note has is replaced) only if nobody changed it on prod after the card opened. It never creates a note, never changes the commit, ticket or date, and refuses an approved note. Feedback or Cancel comes back as the answer: revise and call again. Uses the release-notes token this extension keeps; do not run post_release_note or use the vault. Commit nothing.",
    inputSchema: {
      type: "object",
      properties: {
        folder: {
          type: "string",
          description:
            "Absolute path of the note's <YYYY-MM-DD>-<slug> folder (en.md, release.json, pictures) in your scratchpad, named exactly like the note on prod.",
        },
      },
      required: ["folder"],
    },
    async call(args, ctx) {
      const folder = args["folder"];
      if (typeof folder !== "string" || folder === "")
        throw new Error("folder is the absolute path of the <date>-<slug> note folder.");
      const token = await storedToken(api);
      if (token === null) return NO_TOKEN;
      const session = api.sessions?.().find((one) => one.id === ctx.session);
      const checkout = session?.cwd ? session.cwd : null;
      if (checkout === null)
        return "Not done: this session's ODI checkout is unknown, so prod's note could not be read. No card was shown.";
      return editCard(api, spawn, token, folder, { machine: session?.machine ?? null, checkout });
    },
  };
}
