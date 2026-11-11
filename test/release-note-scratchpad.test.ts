import { afterEach, describe, expect, test } from "bun:test";
import { mkdtemp, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { setRunner } from "../git";
import type { ExtensionToolContext } from "../prifly-api";
import { type NoteCardApi, releaseNoteTools } from "../release-note-card";
import { renderPreviews } from "../release-note-preview";
import { answerNoteScript } from "./note-machine";

type Ran = { code: number; out: string; err: string };
type Call = { cwd: string; args: string[]; machine: string | null | undefined };

const NAMES = ["email", "todo", "web", "email.sv", "todo.sv", "web.sv"];
const pages = (tag: string): Ran => ({
  code: 0,
  out: NAMES.map((name) => `\n@@@odi-preview@@@ ${name}.html\n<p>${tag} ${name}</p>`).join(""),
  err: "",
});
const shellCall = (seen: Call[]) => seen.find((call) => call.args[0] === "-c");

const SCRATCH = "/tmp/claude-1000/x/scratchpad/2026-11-11-grading-web-evidence";
const CHECKOUT = "/home/j/odi";
const WSL = "wsl-ubuntu-20.04";
const TOP = "C:/Users/jimmy/src/odi.worktrees/odi-42";

afterEach(() => setRunner(null));

/** Git finds no checkout above the scratchpad; the render script gets `script`. */
function scratchGit(script: Ran): Call[] {
  const seen: Call[] = [];
  setRunner(async (cwd, args, machine) => {
    seen.push({ cwd, args, machine });
    return args[0] === "rev-parse"
      ? { code: 128, out: "", err: "fatal: not a git repository" }
      : script;
  });
  return seen;
}

describe("renderPreviews for a note drafted outside every checkout", () => {
  test("runs the script in the session's checkout with the folder as $1", async () => {
    const seen = scratchGit(pages("s"));
    const rendered = await renderPreviews(SCRATCH, WSL, CHECKOUT);
    expect("previews" in rendered && rendered.previews).toHaveLength(6);
    const call = shellCall(seen);
    expect(call?.cwd).toBe(CHECKOUT);
    expect(call?.machine).toBe(WSL);
    expect(call?.args.slice(2)).toEqual(["odi-shell", SCRATCH]);
  });

  test("a folder inside a checkout still runs in itself", async () => {
    const seen: Call[] = [];
    setRunner(async (cwd, args, machine) => {
      seen.push({ cwd, args, machine });
      return args[0] === "rev-parse" ? { code: 0, out: "/home/j/other", err: "" } : pages("i");
    });
    await renderPreviews("/home/j/other/releasenotes/x", WSL, CHECKOUT);
    expect(shellCall(seen)?.cwd).toBe("/home/j/other/releasenotes/x");
  });

  test("a WSL share path checkout is located on its distro", async () => {
    const seen = scratchGit(pages("s"));
    await renderPreviews(SCRATCH, WSL, "\\\\wsl.localhost\\Ubuntu-20.04\\home\\j\\odi");
    expect(shellCall(seen)?.cwd).toBe(CHECKOUT);
  });

  test("a checkout on another machine than the folder is refused", async () => {
    scratchGit(pages("s"));
    const rendered = await renderPreviews(SCRATCH, WSL, "\\\\wsl.localhost\\Debian\\home\\j\\odi");
    expect("failed" in rendered && rendered.failed.reason).toContain("is on wsl-ubuntu-20.04 but");
  });

  test("a missing script names the checkout it looked in", async () => {
    scratchGit({ code: 20, out: "", err: "bin/release-note-preview: not found" });
    expect(await renderPreviews(SCRATCH, WSL, CHECKOUT)).toEqual({
      failed: {
        reason: `bin/release-note-preview is not in the ODI checkout ${CHECKOUT} (odi-189 is not on its branch yet)`,
        stderr: "bin/release-note-preview: not found",
        code: 20,
      },
    });
  });

  test("a plain 127 from the renderer reports its own stderr, not a missing script", async () => {
    scratchGit({ code: 127, out: "", err: "sh: 1: python: not found" });
    const rendered = await renderPreviews(SCRATCH, WSL, CHECKOUT);
    expect("failed" in rendered && rendered.failed.reason).toBe("sh: 1: python: not found");
  });

  test("no session checkout is a clear reason", async () => {
    scratchGit(pages("s"));
    const rendered = await renderPreviews(SCRATCH, WSL, null);
    expect("failed" in rendered && rendered.failed.reason).toContain(
      "the calling session has no ODI checkout",
    );
  });

  test("the script checks for the renderer before anything else", async () => {
    const seen = scratchGit(pages("s"));
    await renderPreviews(SCRATCH, WSL, CHECKOUT);
    const script = shellCall(seen)?.args[1] ?? "";
    expect(script).toContain("[ -f bin/release-note-preview ] ||");
    expect(script).toContain("exit 20");
  });

  test("the confirm tool renders a scratchpad draft from the calling session's checkout", async () => {
    const seen: Call[] = [];
    setRunner(async (cwd, args, machine) => {
      const note = await answerNoteScript(args);
      if (note !== null) return note;
      seen.push({ cwd, args, machine });
      return args[0] === "rev-parse" ? { code: 128, out: "", err: "fatal" } : pages("t");
    });
    const folder = await mkdtemp(join(tmpdir(), "2026-11-11-scratch-"));
    const json = { audience: "all", level: "minor", summary_en: "A", summary_sv: "B" };
    await writeFile(join(folder, "en.md"), "# A\n\nText.\n");
    await writeFile(join(folder, "sv.md"), "# B\n\nText.\n");
    await writeFile(join(folder, "release.json"), `${JSON.stringify(json, null, 2)}\n`);
    const api: NoteCardApi = {
      sessions: () => [{ id: "s", title: "", cwd: CHECKOUT, state: "", machine: WSL }],
      features: ["confirm", "confirm-edit", "confirm-previews"],
      confirmEdit: async (spec) => spec.content,
    };
    const [tool] = releaseNoteTools(api);
    const answer = await tool?.call({ folder }, { session: "s" } as ExtensionToolContext);
    expect(answer).toContain("The reader approved");
    expect(shellCall(seen)?.cwd).toBe(CHECKOUT);
  });
});

describe("renderPreviews for a Windows note outside the checkout", () => {
  const outside = "C:\\Users\\jimmy\\AppData\\Local\\Temp\\claude\\scratchpad\\2026-11-11-x";

  test("is mounted read-only beside the session's Windows checkout", async () => {
    const seen: Call[] = [];
    setRunner(async (cwd, args, machine) => {
      seen.push({ cwd, args, machine });
      if (args[0] === "rev-parse")
        return cwd === outside
          ? { code: 128, out: "", err: "fatal" }
          : { code: 0, out: TOP, err: "" };
      if (args[0] === "symbolic-ref") return { code: 0, out: "feature/odi-42", err: "" };
      return pages("w");
    });
    const rendered = await renderPreviews(
      outside,
      null,
      "C:\\Users\\jimmy\\src\\odi.worktrees\\odi-42",
    );
    expect("previews" in rendered && rendered.previews).toHaveLength(6);
    const call = shellCall(seen);
    expect(call?.args.slice(2)).toEqual([
      "odi-shell",
      "/mnt/c/Users/jimmy/src/odi.worktrees/odi-42",
      "",
      "feature-odi-42",
      "/mnt/c/Users/jimmy/AppData/Local/Temp/claude/scratchpad/2026-11-11-x",
    ]);
    expect(call?.args[1]).toContain('${ext:+-v "$ext:/note:ro"}');
    expect(call?.args[1]).toContain('bin/release-note-preview "$arg" /out');
  });

  test("with no Windows session checkout keeps the old reason", async () => {
    setRunner(async () => ({ code: 128, out: "", err: "fatal" }));
    expect(await renderPreviews("C:\\Temp\\x", null, CHECKOUT)).toEqual({
      failed: { reason: "C:\\Temp\\x is not in a git checkout", stderr: "", code: null },
    });
  });
});
