import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { mkdtemp, readFile, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { setRunner } from "../git";
import type { ConfirmFormField, ConfirmSpec, ExtensionToolContext } from "../prifly-api";
import { type NoteCardApi, noteSpec, parseBox, releaseNoteTools } from "../release-note-card";
import { fakeSpawn, withToken } from "./note-token";

const JSON_TEXT = `${JSON.stringify(
  {
    audience: "all",
    level: "minor",
    summary_en: "Votes show on the role card",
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
  await writeFile(join(folder, "release.json"), JSON_TEXT);
  return folder;
}

const read = (folder: string, name: string) => readFile(join(folder, name), "utf8");

const NAMES = ["email", "todo", "web"];
/** The renderer's output: the three pages. The card needs them; these tests are about the box. */
const PAGES = NAMES.map((name) => `\n@@@odi-preview@@@ ${name}.html\n<p>${name}</p>`).join("");

/**
 * The checkout the drafts are in, as `git rev-parse --show-toplevel` answers:
 * the temp folder holds them. On Windows the render needs the note inside it.
 */
const TOP = tmpdir();
const IN_TOP = { code: 0, out: TOP, err: "" };

beforeEach(() =>
  setRunner(async (_cwd, args) =>
    args[0] === "rev-parse" ? IN_TOP : { code: 0, out: PAGES, err: "" },
  ),
);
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

let fake = fakeSpawn();
beforeEach(() => {
  fake = fakeSpawn();
});

async function run(api: NoteCardApi, folder: string): Promise<string> {
  const [tool] = releaseNoteTools(withToken(api), fake.spawn);
  return (await tool?.call({ folder }, { session: "s" } as ExtensionToolContext)) ?? "";
}

const FORM_JSON = {
  audience: "all",
  level: "medium",
  date: "2026-11-08",
  ticket: null,
  extra: { keep: true },
  summary_en: "Votes show on the role card",
  picture: "votes.png",
};

async function formDraft(): Promise<string> {
  const folder = await draft();
  await writeFile(join(folder, "release.json"), `${JSON.stringify(FORM_JSON, null, 2)}\n`);
  return folder;
}

type FormFake = { api: NoteCardApi; specs: (ConfirmSpec & { form: ConfirmFormField[] })[] };

/** A window with confirm-form answering `answer(values)`; confirmEdit must stay unused. */
function formApi(
  answer: (values: Record<string, string>) => Record<string, string> | null,
): FormFake {
  const specs: FormFake["specs"] = [];
  return {
    specs,
    api: {
      features: ["confirm", "confirm-edit", "confirm-form", "confirm-previews"],
      confirmEdit: async () => {
        throw new Error("confirmEdit must not be used");
      },
      confirmForm: async (spec) => {
        specs.push(spec);
        return answer(Object.fromEntries(spec.form.map((field) => [field.key, field.value])));
      },
    },
  };
}

describe("odi_releasenote_confirm form", () => {
  test("the form shows the fields with kinds, options, required and the file's values", async () => {
    const folder = await formDraft();
    const fake = formApi((values) => values);
    await run(fake.api, folder);
    const spec = fake.specs[0];
    expect(spec?.form.map((f) => [f.key, f.kind ?? "text", f.required ?? false])).toEqual([
      ["en.md", "textarea", false],
      ["summary_en", "textarea", true],
      ["audience", "choice", true],
      ["level", "choice", true],
      ["date", "date", true],
      ["ticket", "text", false],
      ["picture", "text", false],
    ]);
    const field = (key: string) => spec?.form.find((f) => f.key === key);
    expect(field("en.md")?.label).toBe("English text");
    expect(field("sv.md")).toBeUndefined();
    expect(field("summary_sv")).toBeUndefined();
    expect(field("audience")?.options?.map((o) => o.value)).toEqual(["all", "staff"]);
    expect(field("level")?.options?.map((o) => o.value)).toEqual(["small", "medium", "large"]);
    expect(field("ticket")?.hint).toBe("Empty for none");
    expect(field("picture")?.hint).toContain("audience is all");
    expect(spec?.form.map((f) => f.value)).toEqual([
      EN,
      "Votes show on the role card",
      "all",
      "medium",
      "2026-11-08",
      "",
      "votes.png",
    ]);
    // The box text stays for a prifly without confirm-form.
    expect(spec?.content).toContain("=== release.json ===");
  });

  test("an unchanged form is an approval writing nothing", async () => {
    const folder = await formDraft();
    const before = await read(folder, "release.json");
    const answer = await run(formApi((values) => values).api, folder);
    expect(answer).toContain("The reader approved the release note");
    expect(answer).toContain("Posted as a draft on prod");
    expect(await read(folder, "release.json")).toBe(before);
    expect(await read(folder, "en.md")).toBe(EN);
  });

  test("a changed field rebuilds release.json keeping unknown keys, order and null ticket", async () => {
    const folder = await formDraft();
    const fake = formApi((values) =>
      values["level"] === "medium" ? { ...values, level: "large" } : values,
    );
    const answer = await run(fake.api, folder);
    const written = await read(folder, "release.json");
    expect(JSON.parse(written)).toEqual({ ...FORM_JSON, level: "large" });
    expect(Object.keys(JSON.parse(written))).toEqual(Object.keys(FORM_JSON));
    expect(written).toBe(`${JSON.stringify({ ...FORM_JSON, level: "large" }, null, 2)}\n`);
    expect(await read(folder, "en.md")).toBe(EN);
    expect(answer).toContain("The reader edited it first (release.json); the files now read:");
    expect(answer).toContain("The reader approved the release note");
    expect(answer).toContain("Posted as a draft on prod");
    // One Confirm approves the edit: the card is not shown a second time.
    expect(fake.specs).toHaveLength(1);
  });

  test("a ticket emptied is null, a ticket typed is kept, a text edit writes only that file", async () => {
    const folder = await formDraft();
    await writeFile(
      join(folder, "release.json"),
      `${JSON.stringify({ ...FORM_JSON, ticket: "ODI-12" }, null, 2)}\n`,
    );
    let first = true;
    const fake = formApi((values) => {
      if (!first) return values;
      first = false;
      return { ...values, ticket: "", "en.md": "# New\n\nText\n\n" };
    });
    const answer = await run(fake.api, folder);
    expect(JSON.parse(await read(folder, "release.json")).ticket).toBeNull();
    expect(await read(folder, "en.md")).toBe("# New\n\nText\n");
    expect(answer).toContain("(en.md, release.json)");
  });

  test("cancel on the form is not approval and writes nothing", async () => {
    const folder = await formDraft();
    const answer = await run(formApi(() => null).api, folder);
    expect(answer).toContain("did not approve");
    expect(await read(folder, "en.md")).toBe(EN);
  });

  test("without confirm-form it falls back to confirmEdit", async () => {
    const folder = await formDraft();
    const fake = editApi((box) => box);
    fake.api.confirmForm = async () => {
      throw new Error("confirmForm must not be used");
    };
    const answer = await run(fake.api, folder);
    expect(answer).toContain("The reader approved the release note");
    expect(fake.specs).toHaveLength(1);
    expect((fake.specs[0] as ConfirmSpec).form).toBeUndefined();
  });
});

describe("odi_releasenote_confirm English only", () => {
  test("a folder without sv.md or summary_sv passes and the card never mentions Swedish", async () => {
    const folder = await draft();
    const fake = formApi((values) => values);
    const answer = await run(fake.api, folder);
    expect(answer).toContain("The reader approved the release note");
    expect(fake.specs[0]?.content).not.toContain("sv.md");
    expect(JSON.stringify(fake.specs[0]?.form)).not.toContain("Swedish");
  });

  test("a stray sv.md is ignored: not shown, not required, not rewritten", async () => {
    const folder = await formDraft();
    await writeFile(join(folder, "sv.md"), SV);
    const fake = formApi((values) => ({ ...values, "en.md": "# New\n\nText\n" }));
    await run(fake.api, folder);
    expect(fake.specs[0]?.form.some((f) => f.key === "sv.md")).toBe(false);
    expect(fake.specs[0]?.content).not.toContain("Röster");
    expect(await read(folder, "sv.md")).toBe(SV);
    expect(await read(folder, "en.md")).toBe("# New\n\nText\n");
  });

  test("a release.json still carrying summary_sv passes, is not shown and survives a rewrite", async () => {
    const folder = await formDraft();
    const legacy = { ...FORM_JSON, summary_sv: "Röster visas på rollkortet" };
    await writeFile(join(folder, "release.json"), `${JSON.stringify(legacy, null, 2)}\n`);
    const fake = formApi((values) =>
      values["level"] === "medium" ? { ...values, level: "large" } : values,
    );
    await run(fake.api, folder);
    expect(fake.specs[0]?.form.some((f) => f.key === "summary_sv")).toBe(false);
    expect(JSON.parse(await read(folder, "release.json"))).toEqual({ ...legacy, level: "large" });
  });
});

describe("odi_releasenote_confirm", () => {
  test("the card shows the two files under markers, with title, summary and details", async () => {
    const folder = await draft();
    const fake = editApi((box) => box);
    await run(fake.api, folder);
    const spec = fake.specs[0] as ConfirmSpec & { content: string };
    expect(spec.title).toContain("Release note: 2026-11-08-vote-count-on-role-card-");
    expect(spec.summary).toBe(
      "Approve this release note. Once posted and its commit is deployed, product management or sales review and approve it in Artemis before customers see it.",
    );
    expect(spec.content).toContain("=== en.md ===\n# Votes on the role card");
    expect(spec.content).not.toContain("sv.md");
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
    const api = editApi((box) => box.replace("=== release.json ===", "release.json")).api;
    await expect(run(api, folder)).rejects.toThrow(/"=== release.json ===" is missing/);
    expect(await read(folder, "en.md")).toBe(EN);
  });

  test("cancel or feedback is not approval and writes nothing", async () => {
    const folder = await draft();
    const answer = await run(editApi(() => null).api, folder);
    expect(answer).toContain("Not done");
    expect(answer).toContain("did not approve");
    // The extension cannot tell Cancel, feedback and a chat message apart: the answer names all three.
    expect(answer).toContain("sent a message in the chat in its place");
    expect(answer).not.toContain("as they said");
    expect(answer).toContain("Post nothing");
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
    const crlf = JSON_TEXT.replaceAll("\n", "\r\n");
    await writeFile(join(folder, "en.md"), bare);
    await writeFile(join(folder, "release.json"), crlf);
    const answer = await run(plainApi(true).api, folder);
    expect(answer).toContain("The reader approved the release note");
    expect(answer).not.toContain("edited");
    expect(await read(folder, "en.md")).toBe(bare);
    expect(await read(folder, "release.json")).toBe(crlf);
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
    const inCheckout = (code: number, err: string) => async (_cwd: string, args: string[]) =>
      args[0] === "rev-parse" ? IN_TOP : { code, out: "", err };
    setRunner(inCheckout(3, "boom"));
    await expect(run(fake.api, await draft())).rejects.toThrow(/Exit code: 3\nstderr:\nboom/);
    setRunner(inCheckout(20, "bin/release-note-preview: not found"));
    await expect(run(fake.api, await draft())).rejects.toThrow(
      `bin/release-note-preview is not in the ODI checkout ${TOP}`,
    );
    expect(fake.specs).toHaveLength(0);
  });

  test("a window without confirm-previews gets an error, not a card, and nothing is rendered", async () => {
    const fake = editApi((box) => box);
    fake.api.features = ["confirm", "confirm-edit"];
    let rendered = 0;
    setRunner(async (_cwd, args) =>
      args[0] === "rev-parse" ? IN_TOP : { code: 0, out: PAGES, err: `${++rendered}` },
    );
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
    const files = { "en.md": EN, "release.json": JSON_TEXT };
    expect(parseBox(noteSpec("/x/2026-11-08-a", files).content)).toEqual(files);
  });
});
