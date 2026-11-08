/**
 * The MCP tool `odi_releasenote_confirm`: a session that has drafted an ODI
 * release note (a `releasenotes/<date>-<slug>/` folder with en.md, sv.md and
 * release.json) shows it to the reader on prifly's confirm card before
 * anything lands. The three files sit in one editable box; Confirm approves
 * them as they are or as the reader edited them (the edit is written back to
 * the folder), and feedback or Cancel sends the session back to revise.
 */

import { basename, join, resolve } from "node:path";
import type { ConfirmSpec, ExtensionApi, ExtensionTool } from "./prifly-api";

export type NoteCardApi = Pick<ExtensionApi, "features" | "confirm" | "confirmEdit">;

const FILES = ["en.md", "sv.md", "release.json"] as const;
type FileName = (typeof FILES)[number];
export type NoteFiles = Record<FileName, string>;

const REQUIRED = ["audience", "level", "summary_en", "summary_sv"] as const;
const MARKER = /^=== (en\.md|sv\.md|release\.json) ===$/;

/** The three files in one box, each under its marker line. */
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

async function readNote(folder: string): Promise<NoteFiles> {
  const files = {} as NoteFiles;
  for (const name of FILES) {
    const file = Bun.file(join(folder, name));
    if (!(await file.exists())) throw new Error(`Not done: ${join(folder, name)} does not exist.`);
    files[name] = await file.text();
  }
  return files;
}

/** The card for a drafted note: its box holds the three files. */
export function noteSpec(folder: string, files: NoteFiles): ConfirmSpec & { content: string } {
  const json = checkJson(files["release.json"]);
  const picture =
    typeof json["picture"] === "string" && json["picture"] !== "" ? json["picture"] : "none";
  return {
    title: `Release note: ${basename(folder)}`,
    summary:
      "Approve this release note; it ships with the next ODI deploy once landed, and staff approve it in Artemis",
    content: noteBox(files),
    details: [
      `Folder: ${folder}`,
      `Audience: ${String(json["audience"])}`,
      `Level: ${String(json["level"])}`,
      `Picture: ${picture}`,
    ].join("\n"),
  };
}

const changed = (a: NoteFiles, b: NoteFiles): FileName[] =>
  FILES.filter((name) => a[name] !== b[name]);

async function confirmNote(api: NoteCardApi, folder: string): Promise<string> {
  const features = api.features ?? [];
  const edit = api.confirmEdit !== undefined && features.includes("confirm-edit");
  if (!edit && (api.confirm === undefined || !features.includes("confirm")))
    throw new Error(
      "Not done: this prifly window cannot show a confirm card, so the reader cannot approve the note. Nothing may land unconfirmed.",
    );
  const original = await readNote(folder);
  const spec = noteSpec(folder, original);
  let result: NoteFiles = original;
  if (edit) {
    const answer = await api.confirmEdit?.(spec);
    if (answer === null || answer === undefined)
      return "Not done: the reader did not approve the release note. Revise it as they said, then call odi_releasenote_confirm again. Land nothing.";
    result = parseBox(answer);
    checkJson(result["release.json"]);
  } else {
    const ok = await api.confirm?.(spec);
    if (ok !== true)
      return "Not done: the reader did not approve the release note. Revise it as they said, then call odi_releasenote_confirm again. Land nothing.";
  }
  const edited = changed(
    // Compare against what the box showed, so trailing newlines alone are not an edit.
    parseBox(spec.content),
    result,
  );
  if (edited.length === 0)
    return "The reader approved the release note. Commit the files as they are.";
  for (const name of edited) await Bun.write(join(folder, name), result[name]);
  const now = edited.map((name) => `--- ${name} ---\n${result[name]}`).join("\n");
  return `The reader approved the release note.\nThe reader edited it first (${edited.join(", ")}); the files now read:\n${now}\nCommit exactly these files.`;
}

/** The tool; the session drafts the folder first and calls it before landing. */
export function releaseNoteTools(api: NoteCardApi): ExtensionTool[] {
  return [
    {
      name: "odi_releasenote_confirm",
      description:
        "Show a drafted ODI release note to the reader for approval BEFORE landing it. The reader sees en.md, sv.md and release.json in an editable box and either confirms (possibly after editing; the edit is written into the folder) or writes feedback, which comes back as the answer: revise and call again. Land the note only after the answer says the reader approved it.",
      inputSchema: {
        type: "object",
        properties: {
          folder: {
            type: "string",
            description:
              "Absolute path of the drafted releasenotes/<YYYY-MM-DD>-<slug>/ folder in your worktree or checkout.",
          },
        },
        required: ["folder"],
      },
      async call(args) {
        const folder = args["folder"];
        if (typeof folder !== "string" || folder === "")
          throw new Error("folder is the absolute path of the releasenotes/<date>-<slug>/ folder.");
        return confirmNote(api, resolve(folder));
      },
    },
  ];
}
