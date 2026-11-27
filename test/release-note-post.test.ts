import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { mkdtemp, readFile, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { setRunner } from "../git";
import type { ConfirmSpec, ExtensionToolContext } from "../prifly-api";
import { type NoteCardApi, releaseNoteTools } from "../release-note-card";
import { checkCommit, NO_TOKEN, type PostSpawn, parseResult, postNote } from "../release-note-post";
import { CHECKOUT_DIR, fakeSpawn, TOKEN, withToken } from "./note-token";

const JSON_TEXT = `${JSON.stringify({ audience: "all", level: "small", summary_en: "A" }, null, 2)}\n`;
const EN = "# A\n\nText.\n";
const SHA = "0123abc";
const PAGES = ["email", "todo", "web"]
  .map((name) => `\n@@@odi-preview@@@ ${name}.html\n<p>${name}</p>`)
  .join("");

async function draft(): Promise<string> {
  const folder = await mkdtemp(join(tmpdir(), "2026-11-16-post-"));
  await writeFile(join(folder, "en.md"), EN);
  await writeFile(join(folder, "release.json"), JSON_TEXT);
  return folder;
}

beforeEach(() =>
  setRunner(async (cwd, args) =>
    args[0] === "rev-parse"
      ? { code: 0, out: cwd.startsWith(tmpdir()) ? tmpdir() : cwd, err: "" }
      : { code: 0, out: PAGES, err: "" },
  ),
);
afterEach(() => setRunner(null));

type Card = { api: NoteCardApi; specs: ConfirmSpec[] };

/** A confirm-edit window answering `edit(box)`; null is Cancel or feedback. */
function window(edit: (box: string) => string | null): Card {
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

async function call(
  api: NoteCardApi,
  args: Record<string, unknown>,
  spawn: { spawn: PostSpawn } = fakeSpawn(),
) {
  const [tool] = releaseNoteTools(api, spawn.spawn);
  return (await tool?.call(args, { session: "s" } as ExtensionToolContext)) ?? "";
}

describe("odi_releasenote_confirm posts on Confirm", () => {
  test("Confirm spawns post_release_note with --commit, the token in env, in the session's checkout", async () => {
    const folder = await draft();
    const spawn = fakeSpawn({ code: 0, output: `Created draft 7 (token ${TOKEN})\n` });
    const answer = await call(withToken(window((box) => box).api), { folder, commit: SHA }, spawn);
    expect(spawn.calls).toHaveLength(1);
    expect(spawn.calls[0]?.cmd).toEqual([
      `${CHECKOUT_DIR}/.venv/bin/python`,
      "manage.py",
      "post_release_note",
      folder,
      "--commit",
      SHA,
    ]);
    expect(spawn.calls[0]?.cwd).toBe(CHECKOUT_DIR);
    expect(spawn.calls[0]?.env["ODI_RELEASE_NOTES_TOKEN"]).toBe(TOKEN);
    expect(answer).toContain("The reader approved the release note");
    expect(answer).toContain("Posted as a draft on prod");
    expect(answer).toContain(`${CHECKOUT_DIR}/.venv/bin/python manage.py post_release_note`);
    expect(answer).toContain("exit code 0");
    expect(answer).toContain("Created draft 7 (token [redacted])");
    expect(answer).not.toContain(TOKEN);
  });

  test("without commit there is no --commit", async () => {
    const folder = await draft();
    const spawn = fakeSpawn();
    await call(withToken(window((box) => box).api), { folder }, spawn);
    expect(spawn.calls[0]?.cmd).toEqual([
      `${CHECKOUT_DIR}/.venv/bin/python`,
      "manage.py",
      "post_release_note",
      folder,
    ]);
  });

  test("the edited files are on disk when it posts", async () => {
    const folder = await draft();
    let onDisk = "";
    const spawn = fakeSpawn();
    const reading = {
      ...spawn,
      spawn: async (...args: Parameters<typeof spawn.spawn>) => {
        onDisk = await readFile(join(folder, "en.md"), "utf8");
        return spawn.spawn(...args);
      },
    };
    const answer = await call(
      withToken(window((box) => box.replace("Text.", "Edited text.")).api),
      { folder, commit: SHA },
      reading,
    );
    expect(onDisk).toBe("# A\n\nEdited text.\n");
    expect(answer).toContain("The reader edited it first (en.md)");
    expect(answer).toContain("Posted as a draft on prod");
  });

  test("a failing command is reported as not posted, with its exit code and scrubbed output", async () => {
    const folder = await draft();
    const spawn = fakeSpawn({ code: 2, output: `CommandError: 401 for ${TOKEN}\n` });
    const answer = await call(withToken(window((box) => box).api), { folder, commit: SHA }, spawn);
    expect(answer).toContain("Not posted");
    expect(answer).toContain("exited with code 2");
    expect(answer).toContain("CommandError: 401 for [redacted]");
    expect(answer).not.toContain(TOKEN);
    expect(answer).not.toContain("Posted as a draft");
  });

  test("a spawn that throws is not posted and the token stays out of the message", async () => {
    const folder = await draft();
    const spawn = {
      calls: [],
      spawn: async () => {
        throw new Error(`ENOENT with ${TOKEN}`);
      },
    };
    const answer = await call(withToken(window((box) => box).api), { folder }, spawn);
    expect(answer).toContain("Not posted");
    expect(answer).not.toContain(TOKEN);
  });
});

describe("odi_releasenote_confirm without posting", () => {
  test("cancel or feedback spawns nothing", async () => {
    const folder = await draft();
    const spawn = fakeSpawn();
    const answer = await call(withToken(window(() => null).api), { folder, commit: SHA }, spawn);
    expect(answer).toContain("did not approve");
    expect(spawn.calls).toHaveLength(0);
  });

  test("a declined plain confirm spawns nothing", async () => {
    const folder = await draft();
    const spawn = fakeSpawn();
    const api: NoteCardApi = {
      features: ["confirm", "confirm-previews"],
      confirm: async () => false,
    };
    await call(withToken(api), { folder, commit: SHA }, spawn);
    expect(spawn.calls).toHaveLength(0);
  });

  test("with no token the answer is the one line, no card, no spawn", async () => {
    const folder = await draft();
    const card = window((box) => box);
    const spawn = fakeSpawn();
    const answer = await call(withToken(card.api, null), { folder, commit: SHA }, spawn);
    expect(answer).toBe(NO_TOKEN);
    expect(answer.split("\n")).toHaveLength(1);
    expect(card.specs).toHaveLength(0);
    expect(spawn.calls).toHaveLength(0);
  });

  test("a prifly without secrets counts as no token", async () => {
    const folder = await draft();
    const card = window((box) => box);
    const answer = await call(card.api, { folder }, fakeSpawn());
    expect(answer).toBe(NO_TOKEN);
    expect(card.specs).toHaveLength(0);
  });

  test("a commit that is not a hex sha is refused before any card", async () => {
    const folder = await draft();
    const card = window((box) => box);
    for (const commit of ["--foo", "abc", "g123456", `${"a".repeat(41)}`, "abc1234; rm -rf /"]) {
      await expect(call(withToken(card.api), { folder, commit })).rejects.toThrow(/commit must be/);
    }
    expect(card.specs).toHaveLength(0);
  });
});

describe("checkCommit and postNote", () => {
  test("checkCommit accepts 7 to 40 hex digits and an absent value", () => {
    expect(checkCommit("0123abc")).toBe("0123abc");
    expect(checkCommit("A".repeat(40))).toBe("A".repeat(40));
    expect(checkCommit(undefined)).toBeNull();
  });

  test("a WSL checkout goes through wsl.exe with the token in WSLENV, not an argument", async () => {
    const spawn = fakeSpawn();
    const target = {
      folder: "/home/j/note",
      cwd: "/home/j/odi",
      machine: "wsl-Ubuntu",
      commit: SHA,
    };
    const text = await postNote(spawn.spawn, TOKEN, target, "win32");
    expect(text).toContain("Posted as a draft");
    const call = spawn.calls[0];
    expect(call?.cmd.slice(0, 6)).toEqual([
      "wsl.exe",
      "-d",
      "Ubuntu",
      "--cd",
      "/home/j/odi",
      "--exec",
    ]);
    expect(call?.cmd.slice(6, 7)).toEqual(["/home/j/odi/.venv/bin/python"]);
    expect(call?.cwd).not.toBe("/home/j/odi");
    expect(call?.cmd.join(" ")).not.toContain(TOKEN);
    expect(call?.env["WSLENV"]).toContain("ODI_RELEASE_NOTES_TOKEN");
    expect(call?.env["ODI_RELEASE_NOTES_TOKEN"]).toBe(TOKEN);
  });

  test("placeholder settings secrets and a localhost DB host fill what the env lacks, WSLENV lists them", async () => {
    const names = [
      "DJANGO_SECRET_KEY",
      "DJANGO_SALT_KEY",
      "DATABASES_DEFAULT_PASSWORD",
      "DATABASES_DEFAULT_HOST",
    ];
    const saved = names.map((n) => process.env[n]);
    for (const n of names) delete process.env[n];
    try {
      const spawn = fakeSpawn();
      const target = { folder: "/f", cwd: "/home/j/odi", machine: "wsl-Ubuntu", commit: null };
      await postNote(spawn.spawn, TOKEN, target, "win32");
      const env = spawn.calls[0]?.env ?? {};
      expect(env["DJANGO_SECRET_KEY"]).toBeTruthy();
      expect(env["DJANGO_SALT_KEY"]).toBeTruthy();
      expect(env["DATABASES_DEFAULT_PASSWORD"]).toBeTruthy();
      expect(env["DATABASES_DEFAULT_HOST"]).toBe("127.0.0.1");
      const wslenv = (env["WSLENV"] ?? "").split(":");
      for (const n of ["ODI_RELEASE_NOTES_TOKEN", ...names]) expect(wslenv).toContain(n);
    } finally {
      names.forEach((n, i) => {
        const v = saved[i];
        if (v === undefined) delete process.env[n];
        else process.env[n] = v;
      });
    }
  });

  test("values already in the env are kept, empty ones are replaced, and kept ones stay out of WSLENV", async () => {
    const names = ["DJANGO_SECRET_KEY", "DATABASES_DEFAULT_HOST", "DJANGO_SALT_KEY"];
    const saved = names.map((n) => process.env[n]);
    process.env["DJANGO_SECRET_KEY"] = "real-secret";
    process.env["DATABASES_DEFAULT_HOST"] = "db.example";
    process.env["DJANGO_SALT_KEY"] = "";
    try {
      const spawn = fakeSpawn();
      const target = { folder: "/f", cwd: "/home/j/odi", machine: "wsl-Ubuntu", commit: null };
      await postNote(spawn.spawn, TOKEN, target, "win32");
      const env = spawn.calls[0]?.env ?? {};
      expect(env["DJANGO_SECRET_KEY"]).toBe("real-secret");
      expect(env["DATABASES_DEFAULT_HOST"]).toBe("db.example");
      expect(env["DJANGO_SALT_KEY"]).toBe("unused-by-post_release_note");
      const wslenv = (env["WSLENV"] ?? "").split(":");
      expect(wslenv).not.toContain("DJANGO_SECRET_KEY");
      expect(wslenv).not.toContain("DATABASES_DEFAULT_HOST");
      expect(wslenv).toContain("DJANGO_SALT_KEY");
    } finally {
      names.forEach((n, i) => {
        const v = saved[i];
        if (v === undefined) delete process.env[n];
        else process.env[n] = v;
      });
    }
  });

  test("a remote machine this host cannot reach is not posted", async () => {
    const spawn = fakeSpawn();
    const target = { folder: "/f", cwd: "/c", machine: "wsl-ubuntu", commit: null };
    expect(await postNote(spawn.spawn, TOKEN, target, "linux")).toContain("Not posted");
    expect(spawn.calls).toHaveLength(0);
  });
});

/** What manage.py printed on 2026-11-27: Django's settings warnings and a log line around the answer. */
const NOISY = [
  "Unable to find local_settings.py",
  "Unable to find local_passwords.py",
  "INFO 2026-11-27 16:33:02 core.logic: starting",
  'ODI-RESULT {"status":"shown","folder":"2026-11-27-x","revision":"abc"}',
  "",
].join("\n");

describe("parseResult reads the ODI-RESULT line", () => {
  test("the noise around it is ignored", () => {
    expect(parseResult(NOISY)).toEqual({
      status: "shown",
      folder: "2026-11-27-x",
      revision: "abc",
    });
  });

  test("the last result line wins; none, or broken JSON, is null", () => {
    expect(parseResult('ODI-RESULT {"status":"a"}\nODI-RESULT {"status":"b"}')).toEqual({
      status: "b",
    });
    expect(parseResult("replaceable x\n")).toBeNull();
    expect(parseResult("ODI-RESULT {oops")).toBeNull();
    expect(parseResult('ODI-RESULT ["a"]')).toBeNull();
  });
});

describe("odi_releasenote_confirm only creates", () => {
  test("no --check or --replace is ever run, and the card summary says nothing of replacing", async () => {
    const folder = await draft();
    const card = window((box) => box);
    const spawn = fakeSpawn();
    await call(withToken(card.api), { folder, commit: SHA }, spawn);
    expect(spawn.checks).toHaveLength(0);
    expect(spawn.calls).toHaveLength(1);
    expect(spawn.calls[0]?.cmd).not.toContain("--replace");
    expect(card.specs[0]?.summary).not.toContain("replaces");
  });

  test("a folder already on prod points at odi_releasenote_edit, new and old checkouts alike", async () => {
    const folder = await draft();
    const name = folder.split("/").pop();
    const answers = [
      { code: 3, output: `noise\nODI-RESULT {"status":"exists","folder":"${name}"}\n` },
      {
        code: 1,
        output:
          "draft refused (400): {'folder': ['release note with this folder already exists.']}",
      },
    ];
    for (const body of answers) {
      const answer = await call(withToken(window((box) => box).api), { folder }, fakeSpawn(body));
      expect(answer).toContain(`Not posted: a note ${name} is already on prod.`);
      expect(answer).toContain("call odi_releasenote_edit with this folder");
      expect(answer).not.toContain("a person has edited");
    }
  });

  test("other failures are not posted, with the exit code and scrubbed output", async () => {
    const folder = await draft();
    const answer = await call(
      withToken(window((box) => box).api),
      { folder },
      fakeSpawn({ code: 3, output: `boom ${TOKEN}` }),
    );
    expect(answer).toContain(
      "exited with code 3; the reader approved the note, but it is not on prod",
    );
    expect(answer).toContain("boom [redacted]");
    expect(answer).not.toContain(TOKEN);
  });
});
