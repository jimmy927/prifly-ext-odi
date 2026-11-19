/**
 * Where a drafted release note's folder is, and reading and writing its two
 * files there (see odi_releasenote_confirm in release-note-card.ts).
 */

import { join, resolve } from "node:path";
import * as git from "./git";
import { locate } from "./release-note-preview";

export const FILES = ["en.md", "release.json"] as const;
export type FileName = (typeof FILES)[number];
export type NoteFiles = Record<FileName, string>;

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
