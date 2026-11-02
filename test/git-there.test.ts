import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, readdirSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import * as git from "../git";
import { newPollCache, poll } from "../poll";
import type { ExtensionApi, ExtensionSession } from "../prifly-api";
import { watchCheckout } from "../ref-watch";
import { parseState, readState, writeState } from "../state";

const config = { healthcheckUrl: "http://prod.test/", repo: "artemisrec/odi", refreshSeconds: 60 };
const PROD = "a".repeat(40);
const WSL = "wsl-ubuntu-20.04";
const WSL_CWD = "/home/jimmy/src/odi.worktrees/odi-123";

type Call = { cwd: string; args: string; machine: string | null | undefined };

/** Answers like an unchanged ODI checkout, whoever runs it. */
function answer(args: string): { code: number; out: string; err: string } {
  const answers: [string, { code: number; out: string }][] = [
    ["remote get-url origin", { code: 0, out: "git@github.com:artemisrec/odi.git" }],
    ["rev-parse HEAD", { code: 0, out: "1".repeat(40) }],
    ["rev-parse --path-format", { code: 0, out: "/home/jimmy/src/odi/.git" }],
    ["rev-parse origin/master", { code: 0, out: "2".repeat(40) }],
    ["symbolic-ref", { code: 1, out: "" }],
    ["merge-base --is-ancestor", { code: 1, out: "" }],
    ["merge-base HEAD", { code: 0, out: "3".repeat(40) }],
    ["log -1", { code: 0, out: "a subject" }],
  ];
  const found = answers.find(([prefix]) => args.startsWith(prefix))?.[1];
  return { ...(found ?? { code: 0, out: "" }), err: "" };
}

/** A prifly with "git-there" (unless `features` says otherwise) whose `api.git` records its calls. */
function host(features: string[] = ["git-there"]): { api: ExtensionApi; calls: Call[] } {
  const calls: Call[] = [];
  const api = {
    features,
    git: async (cwd: string, args: string[], machine?: string | null) => {
      calls.push({ cwd, args: args.join(" "), machine });
      return answer(args.join(" "));
    },
  } as unknown as ExtensionApi;
  return { api, calls };
}

const session = (id: string, cwd: string, machine?: string | null): ExtensionSession => ({
  id,
  title: id,
  cwd,
  state: "idle",
  ...(machine === undefined ? {} : { machine }),
});

const realFetch = globalThis.fetch;

beforeEach(() => {
  globalThis.fetch = (async () =>
    new Response("", { headers: { "x-app-version": PROD } })) as unknown as typeof fetch;
});

afterEach(() => {
  globalThis.fetch = realFetch;
  git.useHost(null);
  git.setRunner(null);
});

describe("git through the host", () => {
  test("a session on a machine has fetch, rev-parse and merge-base run there", async () => {
    const { api, calls } = host();
    git.useHost(api);
    const { snapshot, repoDir, repoMachine } = await poll(
      config,
      parseState({}),
      [session("a", WSL_CWD, WSL)],
      0,
      newPollCache(),
    );
    const on = (prefix: string): Call[] => calls.filter((call) => call.args.startsWith(prefix));
    expect(on("fetch --quiet origin master").length).toBeGreaterThan(0);
    expect(on("rev-parse origin/master").length).toBeGreaterThan(0);
    expect(on("merge-base").length).toBeGreaterThan(0);
    expect(calls.every((call) => call.machine === WSL)).toBe(true);
    // The checkout is asked in its own folder, never the git dir, except for the fetch and the log.
    expect(on("rev-parse HEAD").map((call) => call.cwd)).toEqual([WSL_CWD]);
    expect(on("fetch").map((call) => call.cwd)).toEqual(["/home/jimmy/src/odi/.git"]);
    expect(snapshot.sessions.map((row) => row.id)).toEqual(["a"]);
    expect(repoDir).toBe("/home/jimmy/src/odi/.git");
    expect(repoMachine).toBe(WSL);
  });

  test("a session with no machine runs on this host", async () => {
    const { api, calls } = host();
    git.useHost(api);
    const dir = mkdtempSync(join(tmpdir(), "git-there-"));
    const { repoMachine } = await poll(
      config,
      parseState({}),
      [session("a", dir), session("b", dir, null)],
      0,
      newPollCache(),
    );
    expect(calls.length).toBeGreaterThan(0);
    expect(calls.every((call) => call.machine == null)).toBe(true);
    expect(repoMachine).toBeNull();
  });

  test("sessions on this host and on a machine each run git where they are", async () => {
    const { api, calls } = host();
    git.useHost(api);
    const dir = mkdtempSync(join(tmpdir(), "git-there-"));
    await poll(
      config,
      parseState({}),
      [session("a", dir), session("b", WSL_CWD, WSL)],
      0,
      newPollCache(),
    );
    expect(calls.filter((call) => call.cwd === dir).every((call) => call.machine == null)).toBe(
      true,
    );
    expect(calls.filter((call) => call.cwd === WSL_CWD).every((call) => call.machine === WSL)).toBe(
      true,
    );
  });

  test("a remembered checkout on a machine is trusted without a look at this disk", async () => {
    const { api, calls } = host();
    git.useHost(api);
    const state = parseState({ repoDir: "/home/jimmy/src/odi/.git", repoMachine: WSL });
    const { repoDir, repoMachine } = await poll(config, state, [], 0, newPollCache());
    expect(repoDir).toBe("/home/jimmy/src/odi/.git");
    expect(repoMachine).toBe(WSL);
    expect(calls.map((call) => call.args)).toContain("fetch --quiet origin master");
    expect(calls.every((call) => call.machine === WSL)).toBe(true);
  });

  test("a remembered checkout on this host that is gone is still not used", async () => {
    git.useHost(host().api);
    const state = parseState({ repoDir: "/home/nobody/src/odi/.git" });
    await expect(poll(config, state, [], 0, newPollCache())).rejects.toThrow(
      "No ODI session is open and no ODI checkout is remembered.",
    );
  });

  test("a prifly without git-there spawns git as before, machine or not", async () => {
    const { api, calls } = host([]);
    git.useHost(api);
    const spawned: Call[] = [];
    git.setRunner(async (cwd, args, machine) => {
      spawned.push({ cwd, args: args.join(" "), machine });
      return answer(args.join(" "));
    });
    const dir = mkdtempSync(join(tmpdir(), "git-there-"));
    await poll(config, parseState({}), [session("a", dir)], 0, newPollCache());
    expect(calls).toEqual([]);
    expect(spawned.length).toBeGreaterThan(0);
  });

  test("a host that lists git-there but has no git is not used", async () => {
    const { api, calls } = host();
    git.useHost({ ...api, git: undefined } as unknown as ExtensionApi);
    const spawned: string[] = [];
    git.setRunner(async (_cwd, args) => {
      spawned.push(args.join(" "));
      return answer(args.join(" "));
    });
    expect(await git.head("/x")).toBe("1".repeat(40));
    expect(calls).toEqual([]);
    expect(spawned).toEqual(["rev-parse HEAD"]);
  });

  test("the host's output is trimmed like a spawned git's", async () => {
    git.useHost({
      features: ["git-there"],
      git: async () => ({ code: 0, out: " abc\n", err: "" }),
    } as unknown as ExtensionApi);
    expect(await git.head("/x", WSL)).toBe("abc");
  });
});

describe("the remembered checkout", () => {
  test("keeps its machine across a save and a load", async () => {
    const folder = mkdtempSync(join(tmpdir(), "git-there-state-"));
    const state = parseState({});
    state.repoDir = "/home/jimmy/src/odi/.git";
    state.repoMachine = WSL;
    await writeState(folder, state);
    const loaded = await readState(folder);
    expect(loaded.repoDir).toBe("/home/jimmy/src/odi/.git");
    expect(loaded.repoMachine).toBe(WSL);
  });

  test("a state file from before it loads as this host", async () => {
    const folder = mkdtempSync(join(tmpdir(), "git-there-state-"));
    mkdirSync(folder, { recursive: true });
    writeFileSync(join(folder, "state.json"), JSON.stringify({ repoDir: "/odi/.git" }));
    const loaded = await readState(folder);
    expect(loaded.repoDir).toBe("/odi/.git");
    expect(loaded.repoMachine).toBeNull();
  });

  test("an empty or garbled state file loads as a fresh state", async () => {
    for (const text of ["", '{"repoDir": "/od']) {
      const folder = mkdtempSync(join(tmpdir(), "git-there-state-"));
      writeFileSync(join(folder, "state.json"), text);
      const loaded = await readState(folder);
      expect(loaded.repoDir).toBe("");
      expect(loaded.snoozes).toEqual([]);
    }
  });

  test("a save leaves no temp file behind", async () => {
    const folder = mkdtempSync(join(tmpdir(), "git-there-state-"));
    await writeState(folder, parseState({}));
    expect(readdirSync(folder)).toEqual(["state.json"]);
  });

  test("anything but a non-empty string loads as null", () => {
    for (const bad of [undefined, null, 5, "", {}, ["x"]]) {
      expect(parseState({ repoDir: "/odi/.git", repoMachine: bad }).repoMachine).toBeNull();
    }
  });
});

describe("watching a checkout", () => {
  async function run(dir: string, ...args: string[]): Promise<void> {
    const child = Bun.spawn(["git", "-c", "user.name=t", "-c", "user.email=t@t", ...args], {
      cwd: dir,
      stdout: "ignore",
      stderr: "pipe",
    });
    if ((await child.exited) !== 0) throw new Error(await new Response(child.stderr).text());
  }

  const commit = (dir: string): Promise<void> =>
    run(dir, "commit", "-q", "--allow-empty", "-m", "x");

  async function repo(): Promise<string> {
    const dir = mkdtempSync(join(tmpdir(), "git-there-watch-"));
    await run(dir, "init", "-q", "-b", "master");
    await commit(dir);
    return dir;
  }

  const wait = (ms: number): Promise<void> => new Promise((done) => setTimeout(done, ms));

  test("a checkout on this host is watched, one on a machine is not", async () => {
    const dir = await repo();
    let here = 0;
    let there = 0;
    const stopHere = watchCheckout(join(dir, ".git"), null, () => (here += 1), 50);
    const stopThere = watchCheckout(join(dir, ".git"), WSL, () => (there += 1), 50);
    await commit(dir);
    await wait(400);
    expect(here).toBe(1);
    expect(there).toBe(0);
    stopHere();
    expect(stopThere()).toBeUndefined();
  });

  test("no checkout is nothing to watch", () => {
    expect(watchCheckout("", null, () => undefined)()).toBeUndefined();
  });
});
