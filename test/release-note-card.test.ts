import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { mkdtemp, readFile, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { setRunner } from "../git";
import type { ConfirmSpec, ExtensionToolContext } from "../prifly-api";
import { type NoteCardApi, noteSpec, parseBox, releaseNoteTools } from "../release-note-card";

const JSON_TEXT = `${JSON.stringify(
  {
    audience: "all",
    level: "minor",
    summary_en: "Votes show on the role card",
    summary_sv: "Röster visas på rollkortet",
    picture: "votes.png",
  },
  null,
  2,
)}\n`;
const EN = "# Votes on the role card\n\nThe role card now shows its vote count.\n";
const SV = "# Röster på rollkortet\n\nRollkortet visar nu antalet röster.\n";

async function draft(): Promise<string> {
  const folder = await mkdtemp(join(tmpdir(), "2026-11-08-vote-count-on-role-card-"));
  await writeFile(join(folder, "en.md"), EN);
  await writeFile(join(folder, "sv.md"), SV);
  await writeFile(join(folder, "release.json"), JSON_TEXT);
  return folder;
}

const read = (folder: string, name: string) => readFile(join(folder, name), "utf8");

const NAMES = ["email", "todo", "web", "email.sv", "todo.sv", "web.sv"];
/** The renderer's output: the six pages. The card needs them; these tests are about the box. */
const PAGES = NAMES.map((name) => `\n@@@odi-preview@@@ ${name}.html\n<p>${name}</p>`).join("");

beforeEach(() => setRunner(async () => ({ code: 0, out: PAGES, err: "" })));
afterEach(() => setRunner(null));

type Fake = { api: NoteCardApi; specs: ConfirmSpec[] };

/** A window with confirm-edit answering `edit(box)`, or with plain confirm answering `ok`. */
function editApi(edit: (box: string) => string | null): Fake {
  const specs: ConfirmSpec[] = [];
  return {
    specs,
    api: {
      features: ["confirm", "confirm-edit", "confirm-previews"],
      confirmEdit: async (spec) => {
        specs.push(spec);
        return edit(spec.content);
      },
    },
  };
}

function plainApi(ok: boolean): Fake {
  const specs: ConfirmSpec[] = [];
  return {
    specs,
    api: {
      features: ["confirm", "confirm-previews"],
      confirm: async (spec) => {
        specs.push(spec);
        return ok;
      },
    },
  };
}

async function run(api: NoteCardApi, folder: string): Promise<string> {
  const [tool] = releaseNoteTools(api);
  return (await tool?.call({ folder }, {} as ExtensionToolContext)) ?? "";
}

describe("odi_releasenote_confirm", () => {
  test("the card shows the three files under markers, with title, summary and details", async () => {
    const folder = await draft();
    const fake = editApi((box) => box);
    await run(fake.api, folder);
    const spec = fake.specs[0] as ConfirmSpec & { content: string };
    expect(spec.title).toContain("Release note: 2026-11-08-vote-count-on-role-card-");
    expect(spec.summary).toBe(
      "Approve this release note. Once landed and deployed, product management or sales review and approve it in Artemis before customers see it.",
    );
    expect(spec.content).toContain("=== en.md ===\n# Votes on the role card");
    expect(spec.content).toContain("=== sv.md ===\n# Röster");
    expect(spec.content).toContain("=== release.json ===\n{");
    expect(spec.details).toContain(`Folder: ${folder}`);
    expect(spec.details).toContain("Audience: all");
    expect(spec.details).toContain("Level: minor");
    expect(spec.details).toContain("Picture: votes.png");
  });

  test("confirmed unchanged: approved answer, files untouched", async () => {
    const folder = await draft();
    const answer = await run(editApi((box) => box).api, folder);
    expect(answer).toContain("The reader approved the release note");
    expect(answer).not.toContain("edited");
    expect(await read(folder, "en.md")).toBe(EN);
    expect(await read(folder, "sv.md")).toBe(SV);
    expect(await read(folder, "release.json")).toBe(JSON_TEXT);
  });

  test("an edited box rewrites only the changed files and the answer lists them", async () => {
    const folder = await draft();
    const answer = await run(
      editApi((box) => box.replace("now shows its vote count", "now shows how many voted")).api,
      folder,
    );
    expect(answer).toContain("The reader approved the release note");
    expect(answer).toContain("The reader edited it first (en.md); the files now read:");
    expect(answer).toContain("now shows how many voted");
    expect(await read(folder, "en.md")).toBe(
      "# Votes on the role card\n\nThe role card now shows how many voted.\n",
    );
    expect(await read(folder, "sv.md")).toBe(SV);
    expect(await read(folder, "release.json")).toBe(JSON_TEXT);
  });

  test("bad JSON in the edited release.json is an error and nothing is written", async () => {
    const folder = await draft();
    const api = editApi((box) =>
      box
        .replace('"level": "minor",', '"level": "minor"')
        .replace("en.md ===\n", "en.md ===\nEDITED\n"),
    ).api;
    await expect(run(api, folder)).rejects.toThrow(/Not done: release.json is not valid JSON/);
    expect(await read(folder, "en.md")).toBe(EN);
    expect(await read(folder, "release.json")).toBe(JSON_TEXT);
  });

  test("a release.json missing a required field is refused", async () => {
    const folder = await draft();
    const api = editApi((box) => box.replace('"audience": "all",', "")).api;
    await expect(run(api, folder)).rejects.toThrow(/needs a non-empty "audience"/);
    expect(await read(folder, "release.json")).toBe(JSON_TEXT);
  });

  test("a missing marker is refused and nothing is written", async () => {
    const folder = await draft();
    const api = editApi((box) => box.replace("=== sv.md ===", "sv.md")).api;
    await expect(run(api, folder)).rejects.toThrow(/"=== sv.md ===" is missing/);
    expect(await read(folder, "en.md")).toBe(EN);
  });

  test("cancel or feedback is not approval and writes nothing", async () => {
    const folder = await draft();
    const answer = await run(editApi(() => null).api, folder);
    expect(answer).toContain("Not done");
    expect(answer).toContain("did not approve");
    expect(answer).toContain("Land nothing");
    expect(await read(folder, "en.md")).toBe(EN);
  });

  test("without confirm-edit it falls back to confirm: approved, no edit", async () => {
    const folder = await draft();
    const fake = plainApi(true);
    const answer = await run(fake.api, folder);
    expect(answer).toContain("The reader approved the release note");
    expect(fake.specs).toHaveLength(1);
    expect(await read(folder, "en.md")).toBe(EN);
  });

  test("plain confirm keeps files byte for byte: no final newline, CRLF", async () => {
    const folder = await draft();
    const bare = "# No final newline";
    const crlf = "# Röster\r\n\r\nText\r\n";
    await writeFile(join(folder, "en.md"), bare);
    await writeFile(join(folder, "sv.md"), crlf);
    const answer = await run(plainApi(true).api, folder);
    expect(answer).toContain("The reader approved the release note");
    expect(answer).not.toContain("edited");
    expect(await read(folder, "en.md")).toBe(bare);
    expect(await read(folder, "sv.md")).toBe(crlf);
  });

  test("a declined confirm is not approval", async () => {
    const answer = await run(plainApi(false).api, await draft());
    expect(answer).toContain("did not approve");
  });

  test("a window with neither card refuses", async () => {
    const folder = await draft();
    await expect(run({}, folder)).rejects.toThrow(/cannot show a confirm card/);
    await expect(run({ features: ["confirm-edit"] }, folder)).rejects.toThrow(/cannot show/);
  });

  test("a failing render shows no plain card either, and a missing command names odi-189", async () => {
    const fake = plainApi(true);
    setRunner(async () => ({ code: 3, out: "", err: "boom" }));
    await expect(run(fake.api, await draft())).rejects.toThrow(/Exit code: 3\nstderr:\nboom/);
    setRunner(async () => ({ code: 127, out: "", err: "bin/release-note-preview: not found" }));
    await expect(run(fake.api, await draft())).rejects.toThrow(
      "bin/release-note-preview is not in that ODI",
    );
    expect(fake.specs).toHaveLength(0);
  });

  test("a window without confirm-previews gets an error, not a card, and nothing is rendered", async () => {
    const fake = editApi((box) => box);
    fake.api.features = ["confirm", "confirm-edit"];
    let rendered = 0;
    setRunner(async () => ({ code: 0, out: PAGES, err: `${++rendered}` }));
    await expect(run(fake.api, await draft())).rejects.toThrow(
      /cannot draw previews \(no confirm-previews\)[\s\S]*call odi_releasenote_confirm again/,
    );
    expect(fake.specs).toHaveLength(0);
    expect(rendered).toBe(0);
  });

  test("a missing file in the folder is an error", async () => {
    const empty = await mkdtemp(join(tmpdir(), "empty-note-"));
    await expect(run(editApi((box) => box).api, empty)).rejects.toThrow(/does not exist/);
  });

  test("parseBox and noteSpec round trip", () => {
    const files = { "en.md": EN, "sv.md": SV, "release.json": JSON_TEXT };
    expect(parseBox(noteSpec("/x/2026-11-08-a", files).content)).toEqual(files);
  });
});
