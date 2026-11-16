import { afterEach, describe, expect, spyOn, test } from "bun:test";
import { mkdtemp, readFile, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import * as git from "../git";
import type { ConfirmSpec, ExtensionToolContext } from "../prifly-api";
import { type NoteCardApi, releaseNoteTools } from "../release-note-card";
import { fakeSpawn, withToken } from "./note-token";

const JSON_TEXT = `${JSON.stringify(
  { audience: "all", level: "minor", summary_en: "Votes" },
  null,
  2,
)}\n`;
const EN = "# Votes on the role card\n\nThe role card now shows its vote count.\n";

const WSL = "wsl-ubuntu-20.04";
const HOME = "/home/jimmy/src/odi.worktrees/x/releasenotes/2026-11-09-preview-test";

async function draft(): Promise<string> {
  const folder = await mkdtemp(join(tmpdir(), "2026-11-09-machine-"));
  await writeFile(join(folder, "en.md"), EN);
  await writeFile(join(folder, "release.json"), JSON_TEXT);
  return folder;
}

const read = (folder: string, name: string) => readFile(join(folder, name), "utf8");

type Call = { machine: string | null | undefined; cwd: string };

const NAMES = ["email", "todo", "web"];
/** What the preview script prints: the three pages. */
const PAGES = NAMES.map((name) => `\n@@@odi-preview@@@ ${name}.html\n<p>${name}</p>`).join("");

/** Run the real scripts with sh, over a local folder standing in for the machine's /home folder. */
function machineAt(root: string, calls: Call[] = []): void {
  const toSh = (arg: string) =>
    arg.startsWith(HOME)
      ? root.replaceAll("\\", "/").replace(/^([A-Za-z]):/, "/$1") + arg.slice(HOME.length)
      : arg;
  git.setRunner(async (cwd, args, machine) => {
    const alias = args[1] ?? "";
    // The previews are not what these tests are about: answer the render, count only the note's own calls.
    // The note folder counts as inside a checkout, its parent, so the render runs in it
    // (on Windows the render also needs the note inside the checkout git names).
    if (args[0] === "rev-parse") return { code: 0, out: dirname(cwd), err: "" };
    // The Windows render asks the branch for its image tag: none, master's image.
    if (args[0] === "symbolic-ref") return { code: 1, out: "", err: "" };
    if (alias.includes("bin/release-note-preview")) return { code: 0, out: PAGES, err: "" };
    calls.push({ machine, cwd });
    const script = alias.slice(alias.indexOf("{ ") + 2, alias.lastIndexOf("\n}; f"));
    const child = Bun.spawn(
      ["sh", "-c", `f() { ${script}\n}; f "$@"`, "sh", ...args.slice(3).map(toSh)],
      { stdout: "pipe", stderr: "pipe", stdin: "ignore", windowsHide: true },
    );
    const [out, err, code] = await Promise.all([
      new Response(child.stdout).text(),
      new Response(child.stderr).text(),
      child.exited,
    ]);
    return { code, out: out.trim(), err: err.trim() };
  });
}

/** A confirm-edit window whose session runs on `machine`; `edit` answers the box. */
function windowOn(machine: string | null, edit: (box: string) => string) {
  const specs: ConfirmSpec[] = [];
  const api: NoteCardApi = {
    sessions: () => [{ id: "s1", title: "", cwd: "", state: "", machine }],
    features: ["confirm", "confirm-edit", "confirm-previews"],
    confirmEdit: async (spec) => {
      specs.push(spec);
      return edit(spec.content);
    },
  };
  return { api, specs };
}

async function run(api: NoteCardApi, folder: string): Promise<string> {
  const [tool] = releaseNoteTools(withToken(api), fakeSpawn().spawn);
  return (await tool?.call({ folder }, { session: "s1" } as ExtensionToolContext)) ?? "";
}

afterEach(() => git.setRunner(null));

describe("odi_releasenote_confirm on the session's own machine", () => {
  test("a /home folder is read and written through the machine's shell, never Bun.file", async () => {
    const root = await draft();
    const calls: Call[] = [];
    machineAt(root, calls);
    const file = spyOn(Bun, "file");
    const write = spyOn(Bun, "write");
    try {
      const win = windowOn(WSL, (box) =>
        box.replace("now shows its vote count", "visar röster, åäö"),
      );
      const answer = await run(win.api, HOME);
      expect(answer).toContain("The reader edited it first (en.md)");
      expect(win.specs[0]?.details).toContain(`Folder: ${HOME}`);
      expect(win.specs[0]?.content).toContain("=== release.json ===\n{");
      expect(win.specs[0]?.content).not.toContain("sv.md");
      expect(calls.length).toBeGreaterThanOrEqual(2);
      expect(calls.every((call) => call.machine === WSL)).toBe(true);
      expect(file.mock.calls.some((call) => String(call[0]).includes("home"))).toBe(false);
      expect(write.mock.calls).toHaveLength(0);
    } finally {
      file.mockRestore();
      write.mockRestore();
    }
    expect(await read(root, "en.md")).toBe(
      "# Votes on the role card\n\nThe role card visar röster, åäö.\n",
    );
    expect(await read(root, "release.json")).toBe(JSON_TEXT);
  });

  test("an edit is written byte for byte, and files not edited stay as they were", async () => {
    const root = await draft();
    const crlf = JSON_TEXT.replaceAll("\n", "\r\n");
    await writeFile(join(root, "release.json"), crlf);
    const stray = "# Röster\r\n";
    await writeFile(join(root, "sv.md"), stray); // a stray sv.md: ignored, never rewritten
    machineAt(root);
    await run(windowOn(WSL, (box) => box.replace("# Votes", "# Åsa, Ärlä och Örjan")).api, HOME);
    expect(await read(root, "en.md")).toBe(
      "# Åsa, Ärlä och Örjan on the role card\n\nThe role card now shows its vote count.\n",
    );
    expect(await readFile(join(root, "release.json"))).toEqual(Buffer.from(crlf));
    expect(await readFile(join(root, "sv.md"))).toEqual(Buffer.from(stray));
  });

  test("a missing file says so, with the path as the session gave it", async () => {
    machineAt(await mkdtemp(join(tmpdir(), "empty-remote-")));
    await expect(run(windowOn(WSL, (box) => box).api, `${HOME}/`)).rejects.toThrow(
      `Not done: ${HOME}/en.md does not exist.`,
    );
  });

  test("a local session is read and written on this host, not through a shell", async () => {
    const folder = await draft();
    const calls: Call[] = [];
    machineAt(folder, calls);
    const answer = await run(
      windowOn(null, (box) => box.replace("now shows", "shows")).api,
      folder,
    );
    expect(answer).toContain("edited it first (en.md)");
    expect(calls).toHaveLength(0);
    expect(await read(folder, "en.md")).toContain("The role card shows its vote count.");
  });
});
