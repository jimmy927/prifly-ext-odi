import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { mkdir, mkdtemp, readFile, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { basename, join } from "node:path";
import { setRunner } from "../git";
import type { ConfirmSpec, ExtensionToolContext } from "../prifly-api";
import type { NoteCardApi } from "../release-note-card";
import { editTool } from "../release-note-edit";
import type { PostSpawn } from "../release-note-post";
import { CHECKOUT_DIR, type SpawnCall, TOKEN, withToken } from "./note-token";

const json = (fields: Record<string, unknown>) => `${JSON.stringify(fields, null, 2)}\n`;
const NEW_JSON = json({ audience: "all", level: "medium", summary_en: "Logo.", picture: "b.png" });
const PROD_JSON = json({
  audience: "all",
  level: "medium",
  summary_en: "Logo.",
  picture: "a.webp",
});
const NEW_EN = "# Show your logo\n\nPick your logo.\n\n![](b.png)\n";
const PROD_EN = "# Your logo\n\nUpload your logo.\n\n![](a.webp)\n";

async function draft(): Promise<string> {
  const scratch = await mkdtemp(join(tmpdir(), "edit-"));
  const folder = join(scratch, "2026-11-27-logo-in-your-email-signature");
  await mkdir(folder);
  await writeFile(join(folder, "en.md"), NEW_EN);
  await writeFile(join(folder, "release.json"), NEW_JSON);
  return folder;
}

/** Each render answers pages naming whether it rendered prod's copy or the draft. */
beforeEach(() =>
  setRunner(async (cwd, args) => {
    if (args[0] === "rev-parse") return { code: 0, out: cwd, err: "" };
    const which = (args.at(-1) ?? "").includes(".on-prod") ? "PROD" : "NEW";
    const pages = ["email", "todo", "web"]
      .map((name) => `\n@@@odi-preview@@@ ${name}.html\n<p>${which} ${name}</p>`)
      .join("");
    return { code: 0, out: pages, err: "" };
  }),
);
afterEach(() => setRunner(null));

type Answers = {
  show?: { code: number; output: string } | "write";
  edit?: { code: number; output: string };
};

const SHOWN = (name: string) =>
  `Unable to find local_settings.py\nODI-RESULT ${JSON.stringify({
    status: "shown",
    folder: name,
    revision: "rev1",
    edited_by_name: "Anna S.",
    edited_at: "2026-11-27T14:02:31+01:00",
    pictures: ["a.webp"],
  })}\n`;

/** A spawn for --show (writing prod's copy where asked) and --edit; `calls` holds every manage.py run. */
function fakeSpawn(answers: Answers = {}): { spawn: PostSpawn; calls: SpawnCall[] } {
  const calls: SpawnCall[] = [];
  return {
    calls,
    spawn: async (cmd, { cwd, env }) => {
      if (cmd.includes("test")) return { code: 0, output: "" };
      calls.push({ cmd, cwd, env });
      const folder = cmd[cmd.indexOf("post_release_note") + 1] ?? "";
      const name = basename(folder);
      if (cmd.includes("--show")) {
        const show = answers.show ?? "write";
        if (show !== "write") return show;
        const into = join(cmd[cmd.indexOf("--into") + 1] ?? "", name);
        await mkdir(into, { recursive: true });
        await writeFile(join(into, "en.md"), PROD_EN);
        await writeFile(join(into, "release.json"), PROD_JSON);
        return { code: 0, output: SHOWN(name) };
      }
      return (
        answers.edit ?? {
          code: 0,
          output: `ODI-RESULT ${JSON.stringify({ status: "edited", folder: name, revision: "rev2", added: ["b.webp"], replaced: [], fields: ["title_en", "body_en", "picture"] })}\n`,
        }
      );
    },
  };
}

function window(edit: (box: string) => string | null): { api: NoteCardApi; specs: ConfirmSpec[] } {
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

async function call(api: NoteCardApi, folder: string, spawn = fakeSpawn()) {
  return (await editTool(api, spawn.spawn).call({ folder }, {
    session: "s",
  } as ExtensionToolContext)) as string;
}

describe("odi_releasenote_edit", () => {
  test("the card shows each view on prod beside the new one, then Changes, and Confirm edits with the revision", async () => {
    const folder = await draft();
    const card = window((box) => box);
    const spawn = fakeSpawn();
    const answer = await call(withToken(card.api), folder, spawn);
    const spec = card.specs[0];
    expect(spec?.title).toBe("Edit release note: 2026-11-27-logo-in-your-email-signature");
    expect(spec?.summary).toContain("edited by Anna S. 2026-11-27 14:02, not approved");
    expect(spec?.previews?.map((page) => page.label)).toEqual([
      "News email",
      "To Do",
      "Release notes page",
      "Changes",
    ]);
    const email = spec?.previews?.[0]?.html ?? "";
    expect(email).toContain("On prod now");
    expect(email).toContain("After Confirm");
    expect(email).toContain("&lt;p&gt;PROD email&lt;/p&gt;");
    expect(email).toContain("&lt;p&gt;NEW email&lt;/p&gt;");
    expect(email.indexOf("PROD email")).toBeLessThan(email.indexOf("NEW email"));
    const changes = spec?.previews?.[3]?.html ?? "";
    expect(changes).toContain("<del>Your</del>");
    expect(changes).toContain("b.png · added");
    expect(changes).toContain("a.webp · stays, unused");
    expect(spawn.calls.map((one) => one.cmd.slice(3))).toEqual([
      [folder, "--show", "--into", join(folder, "..", ".on-prod")],
      [folder, "--edit", "--if-revision=rev1"],
    ]);
    expect(spawn.calls[1]?.cwd).toBe(CHECKOUT_DIR);
    expect(spawn.calls[1]?.env["ODI_RELEASE_NOTES_TOKEN"]).toBe(TOKEN);
    expect(answer).toContain("The reader approved the edit.");
    expect(answer).toContain("Edited on prod: 2026-11-27-logo-in-your-email-signature");
    expect(answer).toContain("Fields changed: title_en, body_en, picture.");
    expect(answer).toContain("Pictures added: b.webp");
  });

  test("cancel runs no edit", async () => {
    const folder = await draft();
    const spawn = fakeSpawn();
    const answer = await call(withToken(window(() => null).api), folder, spawn);
    expect(spawn.calls.map((one) => one.cmd.includes("--edit"))).toEqual([false]);
    expect(answer).toContain("did not approve the edit");
    expect(answer).toContain("Nothing was changed on prod.");
  });

  test("a note that is missing or approved shows no card", async () => {
    const folder = await draft();
    const card = window((box) => box);
    const spawn = fakeSpawn({
      show: { code: 3, output: 'noise\nODI-RESULT {"status":"not_editable","folder":"x"}\n' },
    });
    const answer = await call(withToken(card.api), folder, spawn);
    expect(card.specs).toHaveLength(0);
    expect(answer).toContain("staff have approved it");
    expect(answer).toContain("no card was shown");
  });

  test("an old checkout or an old prod says so in one line, with no card", async () => {
    const folder = await draft();
    const old = await call(
      withToken(window((box) => box).api),
      folder,
      fakeSpawn({
        show: { code: 2, output: "manage.py: error: unrecognized arguments: --show --into /x" },
      }),
    );
    expect(old).toContain("predates `post_release_note --show/--edit`; merge origin/master");
    const prod = await call(
      withToken(window((box) => box).api),
      folder,
      fakeSpawn({
        show: {
          code: 1,
          output: 'ODI-RESULT {"status":"error","message":"405","code":"prod_outdated"}\n',
        },
      }),
    );
    expect(prod).toContain("prod predates editing release notes");
  });

  test("someone changed it on prod meanwhile: not changed, call again", async () => {
    const folder = await draft();
    const answer = await call(
      withToken(window((box) => box).api),
      folder,
      fakeSpawn({ edit: { code: 4, output: 'ODI-RESULT {"status":"conflict","folder":"x"}\n' } }),
    );
    expect(answer).toContain("Not changed: someone changed");
    expect(answer).toContain("Call odi_releasenote_edit again");
  });

  test("the reader's edit is written before the edit runs, and listed", async () => {
    const folder = await draft();
    let onDisk = "";
    const inner = fakeSpawn();
    const spawn: PostSpawn = async (cmd, options) => {
      if (cmd.includes("--edit")) onDisk = await readFile(join(folder, "en.md"), "utf8");
      return inner.spawn(cmd, options);
    };
    const answer = await call(
      withToken(window((box) => box.replace("Pick your logo.", "Pick a logo.")).api),
      folder,
      { spawn, calls: inner.calls },
    );
    expect(onDisk).toContain("Pick a logo.");
    expect(answer).toContain("The reader edited it first (en.md)");
  });

  test("no token: the one line, nothing run", async () => {
    const folder = await draft();
    const spawn = fakeSpawn();
    const answer = await call(withToken(window((box) => box).api, null), folder, spawn);
    expect(answer).toContain("No release-notes token");
    expect(spawn.calls).toHaveLength(0);
  });
});
