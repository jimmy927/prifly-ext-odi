import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { mkdtemp, readFile, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { setRunner } from "../git";
import type {
  ConfirmFormField,
  ConfirmPicked,
  ConfirmSpec,
  ExtensionToolContext,
} from "../prifly-api";
import { type NoteCardApi, releaseNoteTools } from "../release-note-card";
import { NO_TOKEN, type PostSpawn, skipCommits } from "../release-note-post";
import { CHECKOUT_DIR, fakeSpawn, TOKEN, withToken } from "./note-token";

const SHA = "0123abc4567";
const OTHER = "89abcde";
const PAGES = ["email", "todo", "web"]
  .map((name) => `\n@@@odi-preview@@@ ${name}.html\n<p>${name}</p>`)
  .join("");
const JSON_TEXT = `${JSON.stringify({ audience: "all", level: "small", summary_en: "A" }, null, 2)}\n`;
const EN = "# A\n\nText.\n";

/** git as the tools see it: subjects, the user's name, the checkout top, and the previews. */
let userName: string | null = "Jane Dev";
beforeEach(() => {
  userName = "Jane Dev";
  setRunner(async (cwd, args) => {
    if (args[0] === "rev-parse")
      return { code: 0, out: cwd.startsWith(tmpdir()) ? tmpdir() : cwd, err: "" };
    if (args[0] === "log")
      return { code: 0, out: `subject of ${args.at(-1)?.slice(0, 7)}`, err: "" };
    if (args[0] === "config")
      return userName === null
        ? { code: 1, out: "", err: "" }
        : { code: 0, out: userName, err: "" };
    return { code: 0, out: PAGES, err: "" };
  });
});
afterEach(() => setRunner(null));

const at = { cwd: CHECKOUT_DIR, machine: null };
const skipped = (sha: string) => `skipped ${sha}\n`;

describe("skipCommits", () => {
  test("argv, env and one answer line per sha", async () => {
    const spawn = fakeSpawn({ code: 0, output: `${skipped(SHA)}already skipped ${OTHER}\n` });
    const text = await skipCommits(
      spawn.spawn,
      TOKEN,
      at,
      [SHA, OTHER],
      "backend only",
      "Jane Dev",
      undefined,
      "linux",
    );
    expect(spawn.calls).toHaveLength(1);
    expect(spawn.calls[0]?.cmd).toEqual([
      `${CHECKOUT_DIR}/.venv/bin/python`,
      "manage.py",
      "skip_release_note",
      SHA,
      OTHER,
      "--reason=backend only",
      "--decided-by=Jane Dev",
    ]);
    expect(spawn.calls[0]?.cwd).toBe(CHECKOUT_DIR);
    expect(spawn.calls[0]?.env["ODI_RELEASE_NOTES_TOKEN"]).toBe(TOKEN);
    expect(spawn.calls[0]?.cmd.join(" ")).not.toContain(TOKEN);
    expect(text).toContain("Recorded on prod");
    expect(text).toContain("0123abc: skipped on prod");
    expect(text).toContain("89abcde: already skipped on prod");
  });

  test("a cwd in a subfolder runs manage.py at the checkout top", async () => {
    setRunner(async (_cwd, args) =>
      args[0] === "rev-parse"
        ? { code: 0, out: CHECKOUT_DIR, err: "" }
        : { code: 0, out: "", err: "" },
    );
    const spawn = fakeSpawn({ code: 0, output: skipped(SHA) });
    const sub = { cwd: `${CHECKOUT_DIR}/core/logic`, machine: null };
    const text = await skipCommits(spawn.spawn, TOKEN, sub, [SHA], "r", "d", undefined, "linux");
    expect(spawn.calls[0]?.cwd).toBe(CHECKOUT_DIR);
    expect(spawn.calls[0]?.cmd[0]).toBe(`${CHECKOUT_DIR}/.venv/bin/python`);
    expect(text).toContain("Recorded on prod");
  });

  test("a subject goes along as --subject", async () => {
    const spawn = fakeSpawn({ code: 0, output: skipped(SHA) });
    await skipCommits(spawn.spawn, TOKEN, at, [SHA], "r", "d", "Fix the thing", "linux");
    expect(spawn.calls[0]?.cmd.slice(-1)).toEqual(["--subject=Fix the thing"]);
  });

  test("a sha with no answer line is not confirmed", async () => {
    const spawn = fakeSpawn({ code: 0, output: skipped(SHA) });
    const text = await skipCommits(
      spawn.spawn,
      TOKEN,
      at,
      [SHA, OTHER],
      "r",
      "d",
      undefined,
      "linux",
    );
    expect(text).toContain("Not all recorded");
    expect(text).toContain("0123abc: skipped on prod");
    expect(text).toContain("89abcde: not confirmed");
  });

  test("an old checkout says to merge origin/master", async () => {
    const spawn = fakeSpawn({ code: 1, output: "Unknown command: 'skip_release_note'\n" });
    const text = await skipCommits(spawn.spawn, TOKEN, at, [SHA], "r", "d", undefined, "linux");
    expect(text).toContain("Not recorded");
    expect(text).toContain("predates `skip_release_note`");
    expect(text).toContain("erge origin/master");
  });

  test("a failure shows the scrubbed output and the exit code", async () => {
    const spawn = fakeSpawn({ code: 1, output: `CommandError: bad ${TOKEN}\n` });
    const text = await skipCommits(spawn.spawn, TOKEN, at, [SHA], "r", "d", undefined, "linux");
    expect(text).toContain("Not recorded");
    expect(text).toContain("exited with code 1");
    expect(text).toContain("CommandError: bad [redacted]");
    expect(text).not.toContain(TOKEN);
  });

  test("a spawn that throws is not recorded and the token stays out", async () => {
    const spawn: PostSpawn = async () => {
      throw new Error(`boom ${TOKEN}`);
    };
    const text = await skipCommits(spawn, TOKEN, at, [SHA], "r", "d", undefined, "linux");
    expect(text).toContain("Not recorded");
    expect(text).toContain("could not run (Error: boom [redacted])");
  });

  test("a WSL checkout goes through wsl.exe with the token in WSLENV", async () => {
    const spawn = fakeSpawn({ code: 0, output: skipped(SHA) });
    const where = { cwd: "/home/j/odi", machine: "wsl-Ubuntu" };
    const text = "needs `x` $(y) $HOME !z";
    await skipCommits(spawn.spawn, TOKEN, where, [SHA], text, "d", text, "win32");
    const call = spawn.calls[0];
    // No shell between wsl.exe and python, so the free text arrives as plain arguments.
    expect(call?.cmd).toContain("--exec");
    expect(call?.cmd).not.toContain("--");
    expect(call?.cmd).toContain(`--reason=${text}`);
    expect(call?.cmd.slice(0, 6)).toEqual([
      "wsl.exe",
      "-d",
      "Ubuntu",
      "--cd",
      "/home/j/odi",
      "--exec",
    ]);
    expect(call?.env["WSLENV"]).toContain("ODI_RELEASE_NOTES_TOKEN");
    expect(call?.cmd.join(" ")).not.toContain(TOKEN);
  });

  test("a machine this host cannot reach records nothing", async () => {
    const spawn = fakeSpawn();
    const text = await skipCommits(
      spawn.spawn,
      TOKEN,
      { cwd: "/x", machine: "mac" },
      [SHA],
      "r",
      "d",
      undefined,
      "linux",
    );
    expect(spawn.calls).toHaveLength(0);
    expect(text).toContain("Not recorded");
    expect(text).toContain("cannot run a command on");
  });
});

type Seen = { specs: ConfirmSpec[] };

function skipApi(
  answer: boolean | ConfirmPicked,
  extra: string[] = [],
): { api: NoteCardApi } & Seen {
  const specs: ConfirmSpec[] = [];
  return {
    specs,
    api: {
      features: ["confirm", "confirm-previews", ...extra],
      confirm: async (spec) => {
        specs.push(spec);
        return answer;
      },
    },
  };
}

async function skip(
  api: NoteCardApi,
  args: Record<string, unknown>,
  spawn: { spawn: PostSpawn } = fakeSpawn(),
): Promise<string> {
  const tool = releaseNoteTools(withToken(api), spawn.spawn).find(
    (one) => one.name === "odi_releasenote_skip",
  );
  return (await tool?.call(args, { session: "s" } as ExtensionToolContext)) ?? "";
}

describe("odi_releasenote_skip", () => {
  test("is registered beside odi_releasenote_confirm", () => {
    const names = releaseNoteTools(skipApi(true).api).map((tool) => tool.name);
    expect(names).toEqual(["odi_releasenote_confirm", "odi_releasenote_skip"]);
  });

  test("Confirm shows the card and runs skip with the checkout's git user", async () => {
    const card = skipApi(true);
    const spawn = fakeSpawn({ code: 0, output: `${skipped(SHA)}${skipped(OTHER)}` });
    const answer = await skip(card.api, { commits: [SHA, OTHER], reason: "backend only" }, spawn);
    expect(card.specs).toHaveLength(1);
    expect(card.specs[0]?.title).toBe("No release note");
    expect(card.specs[0]?.summary).toContain("recorded on prod");
    expect(card.specs[0]?.details).toContain("0123abc subject of 0123abc");
    expect(card.specs[0]?.details).toContain("89abcde subject of 89abcde");
    expect(card.specs[0]?.details).toContain("Reason: backend only");
    expect(spawn.calls).toHaveLength(1);
    expect(spawn.calls[0]?.cmd.slice(1, 4)).toEqual(["manage.py", "skip_release_note", SHA]);
    expect(spawn.calls[0]?.cmd).toContain("--decided-by=Jane Dev");
    expect(spawn.calls[0]?.cmd).toContain("--reason=backend only");
    expect(spawn.calls[0]?.cmd.some((arg) => arg.startsWith("--subject"))).toBe(false);
    expect(spawn.calls[0]?.cwd).toBe(CHECKOUT_DIR);
    expect(answer).toContain("Recorded on prod");
  });

  test("one commit passes its subject along", async () => {
    const spawn = fakeSpawn({ code: 0, output: skipped(SHA) });
    await skip(skipApi(true).api, { commits: [SHA], reason: "r" }, spawn);
    expect(spawn.calls[0]?.cmd).toContain("--subject=subject of 0123abc");
  });

  test("without a git user name it is decided by developer", async () => {
    userName = null;
    const spawn = fakeSpawn({ code: 0, output: skipped(SHA) });
    await skip(skipApi(true).api, { commits: [SHA], reason: "r" }, spawn);
    expect(spawn.calls[0]?.cmd).toContain("--decided-by=developer");
  });

  test("Cancel runs nothing", async () => {
    const spawn = fakeSpawn();
    const answer = await skip(skipApi(false).api, { commits: [SHA], reason: "r" }, spawn);
    expect(answer).toBe(
      "Not done: the reader did not confirm skipping the release note. Nothing was recorded.",
    );
    expect(spawn.calls).toHaveLength(0);
  });

  test("a bad sha, no commits or a bad reason is refused before any card", async () => {
    const card = skipApi(true);
    const spawn = fakeSpawn();
    for (const args of [
      { commits: ["--evil"], reason: "r" },
      { commits: ["abc"], reason: "r" },
      { commits: [], reason: "r" },
      { commits: SHA, reason: "r" },
      { commits: [SHA, 5], reason: "r" },
      { commits: [SHA], reason: "" },
      { commits: [SHA], reason: "two\nlines" },
      { commits: [SHA] },
    ])
      await expect(skip(card.api, args, spawn)).rejects.toThrow();
    expect(card.specs).toHaveLength(0);
    expect(spawn.calls).toHaveLength(0);
  });

  test("with no token the answer is the one line, no card, no spawn", async () => {
    const card = skipApi(true);
    const spawn = fakeSpawn();
    const tool = releaseNoteTools(withToken(card.api, null), spawn.spawn)[1];
    const answer = await tool?.call({ commits: [SHA], reason: "r" }, {
      session: "s",
    } as ExtensionToolContext);
    expect(answer).toBe(NO_TOKEN);
    expect(card.specs).toHaveLength(0);
    expect(spawn.calls).toHaveLength(0);
  });

  test("a window without confirm cannot record anything", async () => {
    const spawn = fakeSpawn();
    await expect(skip({ features: [] }, { commits: [SHA], reason: "r" }, spawn)).rejects.toThrow(
      /cannot show a confirm card/,
    );
    expect(spawn.calls).toHaveLength(0);
  });
});

async function draft(): Promise<string> {
  const folder = await mkdtemp(join(tmpdir(), "2026-11-19-decline-"));
  await writeFile(join(folder, "en.md"), EN);
  await writeFile(join(folder, "release.json"), JSON_TEXT);
  return folder;
}

const PICKED: ConfirmPicked = { alternative: "skip" };

async function confirmCall(
  api: NoteCardApi,
  args: Record<string, unknown>,
  spawn: { spawn: PostSpawn } = fakeSpawn(),
): Promise<string> {
  const [tool] = releaseNoteTools(withToken(api), spawn.spawn);
  return (await tool?.call(args, { session: "s" } as ExtensionToolContext)) ?? "";
}

describe("the approval card's No release note button", () => {
  test("confirm: picked posts nothing and skips the commit", async () => {
    const folder = await draft();
    const specs: ConfirmSpec[] = [];
    const api: NoteCardApi = {
      features: ["confirm", "confirm-previews", "confirm-alternatives"],
      confirm: async (spec) => {
        specs.push(spec);
        return PICKED;
      },
    };
    const spawn = fakeSpawn({ code: 0, output: skipped(SHA) });
    const answer = await confirmCall(api, { folder, commit: SHA }, spawn);
    expect(specs[0]?.alternatives).toEqual([
      {
        id: "skip",
        label: "No release note",
        detail: "Record on prod that this change needs none; you are not asked again",
      },
    ]);
    expect(spawn.calls).toHaveLength(1);
    expect(spawn.calls[0]?.cmd.slice(1, 4)).toEqual(["manage.py", "skip_release_note", SHA]);
    expect(spawn.calls[0]?.cmd).toContain("--reason=Declined on the release-note card");
    expect(spawn.calls[0]?.cmd).toContain("--decided-by=Jane Dev");
    expect(spawn.calls.some((call) => call.cmd.includes("post_release_note"))).toBe(false);
    expect(answer).toContain(
      "The reader declined a release note for this change: no note is posted.",
    );
    expect(answer).toContain("Recorded on prod");
  });

  test("confirmEdit: picked writes nothing to the folder and posts nothing", async () => {
    const folder = await draft();
    const api: NoteCardApi = {
      features: ["confirm", "confirm-edit", "confirm-previews", "confirm-alternatives"],
      confirmEdit: async (spec) => {
        expect(spec.alternatives).toHaveLength(1);
        return PICKED;
      },
    };
    const spawn = fakeSpawn({ code: 0, output: skipped(SHA) });
    const answer = await confirmCall(api, { folder, commit: SHA }, spawn);
    expect(answer).toContain("The reader declined a release note");
    expect(spawn.calls).toHaveLength(1);
    expect(spawn.calls[0]?.cmd).toContain("skip_release_note");
    expect(await readFile(join(folder, "en.md"), "utf8")).toBe(EN);
    expect(await readFile(join(folder, "release.json"), "utf8")).toBe(JSON_TEXT);
  });

  test("confirmForm: picked writes nothing to the folder and posts nothing", async () => {
    const folder = await draft();
    const api: NoteCardApi = {
      features: [
        "confirm",
        "confirm-edit",
        "confirm-form",
        "confirm-previews",
        "confirm-alternatives",
      ],
      confirmForm: async (spec: ConfirmSpec & { form: ConfirmFormField[] }) => {
        expect(spec.alternatives).toHaveLength(1);
        return PICKED;
      },
    };
    const spawn = fakeSpawn({ code: 0, output: skipped(SHA) });
    const answer = await confirmCall(api, { folder, commit: SHA }, spawn);
    expect(answer).toContain("The reader declined a release note");
    expect(spawn.calls.map((call) => call.cmd[2])).toEqual(["skip_release_note"]);
    expect(await readFile(join(folder, "release.json"), "utf8")).toBe(JSON_TEXT);
  });

  test("without a commit nothing is recorded and the answer says so", async () => {
    const folder = await draft();
    const api: NoteCardApi = {
      features: ["confirm", "confirm-previews", "confirm-alternatives"],
      confirm: async () => PICKED,
    };
    const spawn = fakeSpawn();
    const answer = await confirmCall(api, { folder }, spawn);
    expect(spawn.calls).toHaveLength(0);
    expect(answer).toContain(
      "The reader declined a release note for this change: no note is posted.",
    );
    expect(answer).toContain("Nothing could be recorded on prod (no commit was given).");
  });

  test("an old checkout's skip failure is passed on", async () => {
    const folder = await draft();
    const api: NoteCardApi = {
      features: ["confirm", "confirm-previews", "confirm-alternatives"],
      confirm: async () => PICKED,
    };
    const spawn = fakeSpawn({ code: 1, output: "Unknown command: 'skip_release_note'" });
    const answer = await confirmCall(api, { folder, commit: SHA }, spawn);
    expect(answer).toContain("The reader declined a release note");
    expect(answer).toContain("Not recorded");
    expect(answer).toContain("erge origin/master");
  });

  test("without confirm-alternatives no alternatives are passed", async () => {
    const folder = await draft();
    const specs: ConfirmSpec[] = [];
    const api: NoteCardApi = {
      features: ["confirm", "confirm-previews"],
      confirm: async (spec) => {
        specs.push(spec);
        return true;
      },
    };
    await confirmCall(api, { folder, commit: SHA });
    expect(specs).toHaveLength(1);
    expect("alternatives" in (specs[0] ?? {})).toBe(false);
  });
});
