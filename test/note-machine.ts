import { writeFile } from "node:fs/promises";
import { join } from "node:path";

type Ran = { code: number; out: string; err: string };

/**
 * Stand-in for a session machine's disk in tests: the note files are read and
 * written through the machine's shell (git.shell), so a fake git runner hands
 * those calls here, over a local folder. null: not a note-file script.
 */
export async function answerNoteScript(args: string[]): Promise<Ran | null> {
  const script = args[1] ?? "";
  if (script.includes("@@@odi-note@@@")) {
    let out = "";
    for (const name of ["en.md", "release.json"]) {
      const file = Bun.file(join(args[3] ?? "", name));
      out += (await file.exists())
        ? `\n@@@odi-note@@@ ${name} present\n${Buffer.from(await file.arrayBuffer()).toString("base64")}`
        : `\n@@@odi-note@@@ ${name} missing`;
    }
    return { code: 0, out: out.trim(), err: "" };
  }
  if (script.includes("base64 -d")) {
    await writeFile(args[3] ?? "", Buffer.from(args[4] ?? "", "base64"));
    return { code: 0, out: "", err: "" };
  }
  return null;
}
export { fakeSpawn, withToken } from "./note-token";
