import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { mkdtemp, readFile, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { setRunner } from "../git";
import type { ConfirmSpec, ExtensionToolContext } from "../prifly-api";
import { type NoteCardApi, releaseNoteTools } from "../release-note-card";
import { checkCommit, checkNote, NO_TOKEN, type PostSpawn, postNote } from "../release-note-post";
import { CHECKOUT_DIR, fakeSpawn, NOT_THERE, TOKEN, withToken } from "./note-token";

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
  setRunner(async (_cwd, args) =>
    args[0] === "rev-parse"
      ? { code: 0, out: tmpdir(), err: "" }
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

  describe("which python runs it", () => {
    const WT = "/work/odi.worktrees/odi-9";
    const MAIN = "/work/odi";
    const target = (machine: string | null) => ({
      folder: "/n",
      cwd: WT,
      machine,
      commit: null,
    });
    const commonIs = (dir: string | null) =>
      setRunner(async () =>
        dir === null ? { code: 128, out: "", err: "no" } : { code: 0, out: dir, err: "" },
      );

    test("the checkout's own venv wins", async () => {
      commonIs(`${MAIN}/.git`);
      const spawn = fakeSpawn(undefined, undefined, [`${MAIN}/.venv/bin/python`]);
      await postNote(spawn.spawn, TOKEN, target(null), "linux");
      expect(spawn.calls[0]?.cmd[0]).toBe(`${WT}/.venv/bin/python`);
    });

    test("without its own venv, the main checkout's is used", async () => {
      commonIs(`${MAIN}/.git`);
      const spawn = fakeSpawn(undefined, undefined, [`${WT}/.venv/bin/python`]);
      const text = await postNote(spawn.spawn, TOKEN, target(null), "linux");
      expect(spawn.calls[0]?.cmd[0]).toBe(`${MAIN}/.venv/bin/python`);
      expect(spawn.calls[0]?.cwd).toBe(WT);
      expect(text).toContain("Posted as a draft");
    });

    test("a WSL checkout falls back too, probing through wsl.exe", async () => {
      commonIs(`${MAIN}/.git`);
      const spawn = fakeSpawn(undefined, undefined, [`${WT}/.venv/bin/python`]);
      await postNote(spawn.spawn, TOKEN, target("wsl-Ubuntu"), "win32");
      expect(spawn.calls[0]?.cmd.slice(0, 7)).toEqual([
        "wsl.exe",
        "-d",
        "Ubuntu",
        "--cd",
        WT,
        "--exec",
        `${MAIN}/.venv/bin/python`,
      ]);
    });

    test("neither: refused with a plain message, nothing spawned, no bare python", async () => {
      commonIs(`${MAIN}/.git`);
      const spawn = fakeSpawn(undefined, undefined, [
        `${WT}/.venv/bin/python`,
        `${MAIN}/.venv/bin/python`,
      ]);
      const text = await postNote(spawn.spawn, TOKEN, target(null), "linux");
      expect(spawn.calls).toHaveLength(0);
      expect(text).toContain(`no Python environment in ${WT} or ${MAIN}`);
      expect(text).toContain("Not posted");
    });

    test("no git answer and no own venv is refused too", async () => {
      commonIs(null);
      const spawn = fakeSpawn(undefined, undefined, [`${WT}/.venv/bin/python`]);
      const text = await postNote(spawn.spawn, TOKEN, target(null), "linux");
      expect(spawn.calls).toHaveLength(0);
      expect(text).toContain(`no Python environment in ${WT}.`);
    });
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

const REPLACEABLE = { code: 0, output: "replaceable X\n" };

describe("checkNote parses --check", () => {
  const target = { folder: "/home/j/2026-11-17-x", cwd: "/home/j/odi", machine: null, commit: SHA };
  const run = (answer: { code: number; output: string }) =>
    checkNote(fakeSpawn(undefined, answer).spawn, TOKEN, target, "linux");

  test("both lines, and the argv is --check with no --commit and no token", async () => {
    expect(await run({ code: 0, output: "replaceable 2026-11-17-x\n" })).toEqual({
      replaceable: true,
    });
    expect(await run({ code: 0, output: "not replaceable 2026-11-17-x\n" })).toEqual({
      replaceable: false,
      failed: null,
    });
    const spawn = fakeSpawn(undefined, REPLACEABLE);
    await checkNote(spawn.spawn, TOKEN, target, "linux");
    expect(spawn.checks[0]?.cmd).toEqual([
      "/home/j/odi/.venv/bin/python",
      "manage.py",
      "post_release_note",
      target.folder,
      "--check",
    ]);
    expect(spawn.checks[0]?.cmd.join(" ")).not.toContain(TOKEN);
    expect(spawn.checks[0]?.env["ODI_RELEASE_NOTES_TOKEN"]).toBe(TOKEN);
  });

  test("a non-zero exit, other output or a throwing spawn is a failed check, scrubbed", async () => {
    const old = await run({ code: 2, output: `error: unrecognized arguments: --check ${TOKEN}` });
    expect(old).toMatchObject({ replaceable: false });
    const failed = "failed" in old ? String(old.failed) : "";
    expect(failed).toContain("unrecognized arguments: --check");
    expect(failed).not.toContain(TOKEN);
    for (const output of ["maybe\n", "replaceable a\nreplaceable b\n"]) {
      const other = (await run({ code: 0, output })) as { failed: string | null };
      expect(other.failed).toContain('answered neither "replaceable <folder>"');
    }
    const thrown = await checkNote(
      async () => {
        throw new Error(`boom ${TOKEN}`);
      },
      TOKEN,
      target,
      "linux",
    );
    expect(JSON.stringify(thrown)).not.toContain(TOKEN);
    expect(thrown).toMatchObject({ replaceable: false });
  });

  test("a WSL checkout runs --check and --replace through wsl.exe with the token in WSLENV", async () => {
    const wsl = { folder: "/home/j/note", cwd: "/home/j/odi", machine: "wsl-Ubuntu", commit: SHA };
    const spawn = fakeSpawn({ code: 0, output: "ok\n" }, REPLACEABLE);
    expect(await checkNote(spawn.spawn, TOKEN, wsl, "win32")).toEqual({ replaceable: true });
    const text = await postNote(spawn.spawn, TOKEN, wsl, "win32", "replace");
    expect(text).toContain("Replaced on prod");
    for (const call of [spawn.checks[0], spawn.calls[0]]) {
      expect(call?.cmd.slice(0, 6)).toEqual([
        "wsl.exe",
        "-d",
        "Ubuntu",
        "--cd",
        "/home/j/odi",
        "--exec",
      ]);
      expect(call?.cmd.join(" ")).not.toContain(TOKEN);
      expect(call?.env["WSLENV"]).toContain("ODI_RELEASE_NOTES_TOKEN");
      expect(call?.env["ODI_RELEASE_NOTES_TOKEN"]).toBe(TOKEN);
    }
    expect(spawn.calls[0]?.cmd).toContain("--replace");
    expect(spawn.calls[0]?.cmd).not.toContain("--commit");
  });
});

describe("odi_releasenote_confirm replaces an unedited note", () => {
  test("replaceable: the card says so, Confirm spawns --replace without --commit", async () => {
    const folder = await draft();
    const name = folder.split("/").pop();
    const card = window((box) => box);
    const spawn = fakeSpawn(
      { code: 0, output: `${name}: replaced with 1 picture(s) ${TOKEN}\n` },
      REPLACEABLE,
    );
    const answer = await call(withToken(card.api), { folder, commit: SHA }, spawn);
    const summary = card.specs[0]?.summary ?? "";
    expect(summary.startsWith(`Confirming replaces the note ${name} already on prod`)).toBe(true);
    expect(summary).toContain("no person has edited or approved yet");
    expect(summary).toContain("its commit and ticket stay as they are");
    expect(spawn.checks).toHaveLength(1);
    expect(spawn.calls).toHaveLength(1);
    expect(spawn.calls[0]?.cmd).toEqual([
      `${CHECKOUT_DIR}/.venv/bin/python`,
      "manage.py",
      "post_release_note",
      folder,
      "--replace",
    ]);
    expect(spawn.calls[0]?.cmd.join(" ")).not.toContain(TOKEN);
    expect(answer).toContain(`Replaced on prod: ${name}`);
    expect(answer).toContain("replaced with 1 picture(s) [redacted]");
    expect(answer).toContain("Commit nothing");
    expect(answer).not.toContain(TOKEN);
  });

  test("cancel after a replaceable check spawns no replace", async () => {
    const folder = await draft();
    const spawn = fakeSpawn(undefined, REPLACEABLE);
    await call(withToken(window(() => null).api), { folder }, spawn);
    expect(spawn.calls).toHaveLength(0);
  });

  test("not replaceable: the card and the create are exactly as before", async () => {
    const folder = await draft();
    const card = window((box) => box);
    const spawn = fakeSpawn(undefined, { code: 0, output: "not replaceable x\n" });
    const answer = await call(withToken(card.api), { folder, commit: SHA }, spawn);
    expect(card.specs[0]?.summary).not.toContain("replaces");
    expect(spawn.calls[0]?.cmd.slice(-2)).toEqual(["--commit", SHA]);
    expect(spawn.calls[0]?.cmd).not.toContain("--replace");
    expect(answer).toContain("Posted as a draft on prod");
  });

  test("a failed check is create mode and is logged, the card still shows", async () => {
    const folder = await draft();
    const logged: string[] = [];
    const card = window((box) => box);
    const spawn = fakeSpawn(undefined, {
      code: 2,
      output: `manage.py: error: unrecognized arguments: --check ${TOKEN}`,
    });
    const answer = await call(
      withToken({
        ...card.api,
        log: (event, fields) => logged.push(`${event} ${JSON.stringify(fields)}`),
      }),
      { folder },
      spawn,
    );
    expect(card.specs).toHaveLength(1);
    expect(card.specs[0]?.summary).not.toContain("replaces");
    expect(answer).toContain("Posted as a draft on prod");
    expect(logged).toHaveLength(1);
    expect(logged[0]).toContain("release_note_check_failed");
    expect(logged[0]).toContain("unrecognized arguments");
    expect(logged[0]).not.toContain(TOKEN);
  });

  test("replace refused: a person edited it meanwhile", async () => {
    const folder = await draft();
    const name = folder.split("/").pop();
    const spawn = fakeSpawn(
      { code: 1, output: "CommandError: not replaceable: edited\n" },
      REPLACEABLE,
    );
    const answer = await call(withToken(window((box) => box).api), { folder }, spawn);
    expect(answer).toContain(
      `Not replaced: a person edited or approved ${name} on prod after the card was shown, so it was left as it is. Nothing was changed.`,
    );
    expect(answer).not.toContain("Replaced on prod");
  });

  test("create refused: the note exists and a person touched it", async () => {
    const folder = await draft();
    const name = folder.split("/").pop();
    const body = {
      code: 1,
      output: "draft refused (400): {'folder': ['release note with this folder already exists.']}",
    };
    const plain = await call(withToken(window((box) => box).api), { folder }, fakeSpawn(body));
    expect(plain).toContain(
      `Not posted: a note ${name} is already on prod and a person has edited or approved it, so it cannot be replaced. Nothing was changed; use a new folder name for a new note.`,
    );
    expect(plain).not.toContain("predate");
    const old = await call(
      withToken(window((box) => box).api),
      { folder },
      fakeSpawn(body, { code: 2, output: "unrecognized arguments: --check" }),
    );
    expect(old).toContain("use a new folder name for a new note.");
    expect(old).toContain("may predate `post_release_note --replace`; merge origin/master");
  });

  test("other failures keep today's text in both modes", async () => {
    const folder = await draft();
    const fail = { code: 3, output: `boom ${TOKEN}` };
    for (const check of [NOT_THERE, REPLACEABLE]) {
      const answer = await call(
        withToken(window((box) => box).api),
        { folder },
        fakeSpawn(fail, check),
      );
      expect(answer).toContain(
        "exited with code 3; the reader approved the note, but it is not on prod",
      );
      expect(answer).toContain("boom [redacted]");
      expect(answer).not.toContain(TOKEN);
    }
  });
});
