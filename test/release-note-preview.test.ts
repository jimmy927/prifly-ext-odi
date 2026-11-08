import { afterEach, describe, expect, test } from "bun:test";
import { mkdtemp, readFile, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { setRunner } from "../git";
import type { ConfirmSpec, ExtensionToolContext } from "../prifly-api";
import { type NoteCardApi, releaseNoteTools } from "../release-note-card";
import { locate } from "../release-note-preview";

const JSON_TEXT = `${JSON.stringify(
  { audience: "all", level: "minor", summary_en: "Votes", summary_sv: "Röster" },
  null,
  2,
)}\n`;
const EN = "# Votes on the role card\n\nThe role card now shows its vote count.\n";
const SV = "# Röster på rollkortet\n\nRollkortet visar nu antalet röster.\n";

async function draft(): Promise<string> {
  const folder = await mkdtemp(join(tmpdir(), "2026-11-08-vote-count-"));
  await writeFile(join(folder, "en.md"), EN);
  await writeFile(join(folder, "sv.md"), SV);
  await writeFile(join(folder, "release.json"), JSON_TEXT);
  return folder;
}

const read = (folder: string, name: string) => readFile(join(folder, name), "utf8");

type Ran = { code: number; out: string; err: string };
const NAMES = ["email", "todo", "web", "email.sv", "todo.sv", "web.sv"];
const pages = (tag: string): Ran => ({
  code: 0,
  out: NAMES.map((name) => `\n@@@odi-preview@@@ ${name}.html\n<p>${tag} ${name}</p>`).join(""),
  err: "",
});

let calls: string[][] = [];
/** The fake git runner: every call is recorded and answered by `answer(call number)`. */
function fakeGit(answer: (n: number) => Ran = () => pages("v1")): void {
  calls = [];
  setRunner(async (_cwd, args) => {
    calls.push(args);
    return answer(calls.length);
  });
}

/** A window with confirm-edit (and confirm-previews unless `previews` is false); `edit` answers each showing. */
function windowWith(edit: (box: string, shown: number) => string | null, previews = true) {
  const specs: ConfirmSpec[] = [];
  const api: NoteCardApi = {
    features: previews
      ? ["confirm", "confirm-edit", "confirm-previews"]
      : ["confirm", "confirm-edit"],
    confirmEdit: async (spec) => {
      specs.push(spec);
      return edit(spec.content, specs.length);
    },
  };
  return { api, specs };
}

async function run(api: NoteCardApi, folder: string): Promise<string> {
  const [tool] = releaseNoteTools(api);
  return (await tool?.call({ folder }, {} as ExtensionToolContext)) ?? "";
}

afterEach(() => setRunner(null));

describe("odi_releasenote_confirm previews", () => {
  test("six tabs with labels, English then Swedish, and the edit tab label", async () => {
    fakeGit();
    const win = windowWith((box) => box);
    const answer = await run(win.api, await draft());
    const spec = win.specs[0];
    expect(spec?.previews?.map((tab) => tab.label)).toEqual([
      "News email",
      "To Do",
      "Release notes page",
      "News email (sv)",
      "To Do (sv)",
      "Release notes page (sv)",
    ]);
    expect(spec?.previews?.[3]?.html).toBe("<p>v1 email.sv</p>");
    expect(spec?.contentLabel).toBe("Edit text");
    expect(calls).toHaveLength(1);
    const [flag, alias, name, dir] = calls[0] ?? [];
    expect(flag).toBe("-c");
    expect(alias).toStartWith("alias.odi-shell=!f() {");
    expect(alias).toContain('bin/release-note-preview "$1" "$out"');
    expect(name).toBe("odi-shell");
    expect(dir).toContain("2026-11-08-vote-count-");
    expect(answer).toContain("The reader approved the release note");
    expect(answer).not.toContain("Previews unavailable");
  });

  test("an edit is written, re-rendered, and the card shown again until confirmed", async () => {
    fakeGit((n) => pages(`v${n}`));
    const win = windowWith((box, shown) =>
      shown === 1 ? box.replace("now shows its vote count", "now shows how many voted") : box,
    );
    const folder = await draft();
    const answer = await run(win.api, folder);
    expect(win.specs).toHaveLength(2);
    expect(calls).toHaveLength(2);
    expect(win.specs[0]?.summary).toContain("Approve this release note");
    expect(win.specs[1]?.summary).toContain("You edited the note — check how it looks now");
    expect(win.specs[1]?.content).toContain("how many voted");
    expect(win.specs[1]?.previews?.[0]?.html).toBe("<p>v2 email</p>");
    expect(await read(folder, "en.md")).toContain("how many voted");
    expect(await read(folder, "sv.md")).toBe(SV);
    expect(answer).toContain("The reader edited it first (en.md)");
  });

  test("feedback on the second showing is not approval, and the edit stays in the folder", async () => {
    fakeGit();
    const win = windowWith((box, shown) =>
      shown === 1 ? box.replace("vote count", "tally") : null,
    );
    const folder = await draft();
    const answer = await run(win.api, folder);
    expect(answer).toContain("did not approve");
    expect(answer).toContain("the edit was written to the folder (en.md)");
    expect(await read(folder, "en.md")).toContain("tally");
  });

  test("a failing command gives the text card and the reason in the answer", async () => {
    fakeGit(() => ({ code: 3, out: "", err: "no template for level\nmore" }));
    const win = windowWith((box) => box);
    const answer = await run(win.api, await draft());
    expect(win.specs[0]?.previews).toBeUndefined();
    expect(win.specs[0]?.contentLabel).toBeUndefined();
    expect(answer).toContain("The reader approved the release note");
    expect(answer).toContain("Previews unavailable: no template for level");
  });

  test("a failed re-render still shows the edited note, as text, with the reason", async () => {
    fakeGit((n) => (n === 1 ? pages("v1") : { code: 3, out: "", err: "boom" }));
    const win = windowWith((box, shown) => (shown === 1 ? box.replace("vote", "ballot") : box));
    const answer = await run(win.api, await draft());
    expect(win.specs).toHaveLength(2);
    expect(win.specs[1]?.previews).toBeUndefined();
    expect(answer).toContain("Previews unavailable: boom");
  });

  test("a missing command names odi-189", async () => {
    fakeGit(() => ({ code: 127, out: "", err: "bin/release-note-preview: not found" }));
    const answer = await run(windowWith((box) => box).api, await draft());
    expect(answer).toContain("Previews unavailable: bin/release-note-preview is not in that ODI");
  });

  test("without confirm-previews the command is not run", async () => {
    fakeGit();
    const win = windowWith((box) => box, false);
    const answer = await run(win.api, await draft());
    expect(calls).toHaveLength(0);
    expect(win.specs[0]?.previews).toBeUndefined();
    expect(answer).toContain("Previews unavailable: this prifly window cannot draw previews");
  });

  test("a WSL share path runs on that distro's machine with its own path", () => {
    expect(locate("\\\\wsl.localhost\\Ubuntu-20.04\\home\\j\\odi\\releasenotes\\x", null)).toEqual({
      dir: "/home/j/odi/releasenotes/x",
      machine: "wsl-ubuntu-20.04",
    });
    expect(locate("\\\\wsl.localhost\\Ubuntu-20.04\\home\\j\\x", "wsl-ubuntu-20.04")).toEqual({
      dir: "/home/j/x",
      machine: "wsl-ubuntu-20.04",
    });
    expect(locate("/home/j/odi", "wsl-u")).toEqual({ dir: "/home/j/odi", machine: "wsl-u" });
  });
});
