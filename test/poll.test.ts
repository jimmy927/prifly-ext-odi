import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import * as git from "../git";
import { newPollCache, poll } from "../poll";
import type { ExtensionSession } from "../prifly-api";
import { parseState } from "../state";

const config = { healthcheckUrl: "http://prod.test/", repo: "artemisrec/odi", refreshSeconds: 60 };
const PROD = "a".repeat(40);

/** A fake `git`: answers like an unchanged ODI checkout, and counts spawns and the most at once. */
function fakeGit() {
  const calls: { cwd: string; args: string }[] = [];
  let inFlight = 0;
  let maxInFlight = 0;
  const answers: [string, { code: number; out: string }][] = [
    ["remote get-url origin", { code: 0, out: "git@github.com:artemisrec/odi.git" }],
    ["rev-parse HEAD", { code: 0, out: "1".repeat(40) }],
    ["rev-parse --path-format", { code: 0, out: "/odi/.git" }],
    ["rev-parse origin/master", { code: 0, out: "2".repeat(40) }],
    ["symbolic-ref", { code: 1, out: "" }],
    ["merge-base --is-ancestor", { code: 1, out: "" }],
    ["merge-base HEAD", { code: 0, out: "3".repeat(40) }],
    ["log -1", { code: 0, out: "a subject" }],
  ];
  const answer = (args: string): { code: number; out: string } =>
    answers.find(([prefix]) => args.startsWith(prefix))?.[1] ?? { code: 0, out: "" };
  git.setRunner(async (cwd, args) => {
    const joined = args.join(" ");
    calls.push({ cwd, args: joined });
    inFlight++;
    maxInFlight = Math.max(maxInFlight, inFlight);
    await new Promise((resolve) => setTimeout(resolve, 1));
    inFlight--;
    return { ...answer(joined), err: "" };
  });
  return {
    calls,
    maxInFlight: () => maxInFlight,
    count: (prefix: string, cwd?: string) =>
      calls.filter((c) => c.args.startsWith(prefix) && (cwd === undefined || c.cwd === cwd)).length,
    reset: () => calls.splice(0),
  };
}

function folders(n: number): string[] {
  const root = mkdtempSync(join(tmpdir(), "poll-"));
  return Array.from({ length: n }, (_, i) => {
    const dir = join(root, `f${i}`);
    mkdirSync(dir);
    return dir;
  });
}

const session = (id: string, cwd: string): ExtensionSession => ({
  id,
  title: id,
  cwd,
  state: "idle",
});

const realFetch = globalThis.fetch;

beforeEach(() => {
  globalThis.fetch = (async () =>
    new Response("", { headers: { "x-app-version": PROD } })) as unknown as typeof fetch;
});

afterEach(() => {
  globalThis.fetch = realFetch;
  git.setRunner(null);
});

describe("a poll over many sessions", () => {
  test("sessions in one folder ask for its origin once and each get a row", async () => {
    const fake = fakeGit();
    const [dir = ""] = folders(1);
    const sessions = Array.from({ length: 30 }, (_, i) => session(`s${i}`, dir));
    const { snapshot } = await poll(config, parseState({}), sessions, 0, newPollCache());
    expect(fake.count("remote get-url")).toBe(1);
    expect(fake.count("rev-parse HEAD")).toBe(1);
    expect(snapshot.sessions.map((row) => row.id)).toEqual(sessions.map((s) => s.id));
    expect(snapshot.sessions.every((row) => row.subject === "a subject")).toBe(true);
  });

  test("a folder that is gone, or no folder, costs no spawn", async () => {
    const fake = fakeGit();
    const [dir = ""] = folders(1);
    const sessions = [session("a", dir), session("b", `${dir}-gone`), session("c", "")];
    const { snapshot } = await poll(config, parseState({}), sessions, 0, newPollCache());
    expect(fake.calls.some((c) => c.cwd === `${dir}-gone` || c.cwd === "")).toBe(false);
    expect(snapshot.sessions.map((row) => row.id)).toEqual(["a"]);
  });

  test("a folder that disappears is dropped from the cache", async () => {
    fakeGit();
    const [dir = ""] = folders(1);
    const cache = newPollCache();
    await poll(config, parseState({}), [session("a", dir)], 0, cache);
    expect(cache.folders.has(dir)).toBe(true);
    await expect(
      poll(config, parseState({}), [session("a", `${dir}-gone`)], 1, cache),
    ).rejects.toThrow();
    expect(cache.folders.size).toBe(0);
    expect(cache.decided.size).toBe(0);
  });

  test("a remembered checkout missing on this machine is not fetched", async () => {
    fakeGit();
    const state = parseState({ repoDir: "/home/nobody/src/odi/.git" });
    await expect(poll(config, state, [], 0, newPollCache())).rejects.toThrow(
      "No ODI session is open and no ODI checkout is remembered.",
    );
  });

  test("a second tick with nothing changed does only the cheap per-folder calls", async () => {
    const fake = fakeGit();
    const dirs = folders(5);
    const sessions = dirs.flatMap((dir, i) => [session(`a${i}`, dir), session(`b${i}`, dir)]);
    const cache = newPollCache();
    const state = parseState({});
    await poll(config, state, sessions, 0, cache);
    expect(fake.count("log --topo-order")).toBe(5);
    fake.reset();

    const { snapshot } = await poll(config, state, sessions, 60_000, cache);
    expect(fake.count("remote get-url")).toBe(0);
    expect(fake.count("rev-parse --path-format")).toBe(0);
    expect(fake.count("merge-base")).toBe(0);
    expect(fake.count("log --topo-order")).toBe(0);
    expect(fake.count("reflog")).toBe(0);
    expect(fake.count("symbolic-ref")).toBe(0);
    expect(fake.count("log -1")).toBe(0);
    expect(fake.count("rev-parse HEAD")).toBe(5);
    expect(fake.count("status --porcelain")).toBe(5);
    expect(fake.count("rev-parse origin/master")).toBe(1);
    expect(snapshot.sessions).toHaveLength(10);
  });

  test("a changed HEAD in one folder is decided again, the others are not", async () => {
    const fake = fakeGit();
    const dirs = folders(3);
    const sessions = dirs.map((dir, i) => session(`s${i}`, dir));
    const cache = newPollCache();
    const state = parseState({});
    await poll(config, state, sessions, 0, cache);
    fake.reset();
    const decided = cache.decided.get(dirs[0] ?? "");
    if (decided === undefined) throw new Error("no decision cached");
    decided.key = "an older HEAD";
    await poll(config, state, sessions, 60_000, cache);
    expect(fake.count("log --topo-order", dirs[0])).toBe(1);
    expect(fake.count("log --topo-order", dirs[1])).toBe(0);
  });

  test("origin is asked again after an hour", async () => {
    const fake = fakeGit();
    const [dir = ""] = folders(1);
    const cache = newPollCache();
    const state = parseState({});
    await poll(config, state, [session("a", dir)], 0, cache);
    await poll(config, state, [session("a", dir)], 59 * 60_000, cache);
    expect(fake.count("remote get-url")).toBe(1);
    await poll(config, state, [session("a", dir)], 61 * 60_000, cache);
    expect(fake.count("remote get-url")).toBe(2);
  });

  test("never more git at once than the limit, with 200 sessions in 200 folders", async () => {
    const fake = fakeGit();
    const sessions = folders(200).map((dir, i) => session(`s${i}`, dir));
    const { snapshot } = await poll(config, parseState({}), sessions, 0, newPollCache());
    expect(snapshot.sessions).toHaveLength(200);
    expect(fake.maxInFlight()).toBeGreaterThan(1);
    expect(fake.maxInFlight()).toBeLessThanOrEqual(git.CONCURRENCY);
  });
});
