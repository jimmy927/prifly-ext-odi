import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { groupCommits, mergesMaster } from "../grouping";
import { newPollCache, poll } from "../poll";
import type { ExtensionSession } from "../prifly-api";
import { parseState } from "../state";

const config = { healthcheckUrl: "http://prod.test/", repo: "artemisrec/odi", refreshSeconds: 60 };

function sh(cwd: string, ...args: string[]): string {
  const done = Bun.spawnSync(["git", "-C", cwd, ...args], { stdout: "pipe", stderr: "pipe" });
  if (done.exitCode !== 0) throw new Error(done.stderr.toString());
  return done.stdout.toString().trim();
}

/**
 * A bare origin named like ODI's, a clone of it on master holding one commit
 * (what prod runs), and session worktrees made the way prifly makes them.
 */
function world() {
  const root = mkdtempSync(join(tmpdir(), "grouping-"));
  mkdirSync(join(root, "artemisrec"));
  const origin = join(root, "artemisrec", "odi.git");
  sh(root, "init", "-q", "--bare", "-b", "master", origin);
  const main = join(root, "main");
  sh(root, "clone", "-q", origin, main);
  sh(main, "config", "user.email", "t@t");
  sh(main, "config", "user.name", "t");
  sh(main, "commit", "-q", "--allow-empty", "-m", "prod");
  sh(main, "push", "-q", "origin", "HEAD:master");
  const prod = sh(main, "rev-parse", "HEAD");
  const commit = (dir: string, subject: string) =>
    sh(dir, "commit", "-q", "--allow-empty", "-m", subject);
  return {
    prod,
    commit,
    /** A session's worktree on a new branch, from origin/master as it is now (or `from`). */
    session(name: string, from = "origin/master"): string {
      const dir = join(root, name);
      sh(main, "worktree", "add", "-q", "-b", name, dir, from);
      return dir;
    },
    /** Someone else's commit straight on master. */
    onMaster(subject: string): void {
      sh(main, "pull", "-q", "--ff-only", "origin", "master");
      commit(main, subject);
      sh(main, "push", "-q", "origin", "HEAD:master");
    },
    /** `git merge --no-edit origin/master` in the session's checkout. */
    mergeMaster(dir: string): void {
      sh(dir, "fetch", "-q", "origin");
      sh(dir, "merge", "-q", "--no-edit", "origin/master");
    },
    /** prifly's Land: master fast-forwards onto the session's merge of master. */
    land(dir: string): void {
      this.mergeMaster(dir);
      sh(dir, "push", "-q", "origin", "HEAD:master");
    },
    /** The old shape: master gets a merge commit of the session's branch. */
    mergeIntoMaster(branch: string): void {
      sh(main, "pull", "-q", "--ff-only", "origin", "master");
      sh(main, "merge", "-q", "--no-ff", "--no-edit", branch);
      sh(main, "push", "-q", "origin", "HEAD:master");
    },
    async groups(sessions: [string, string][]): Promise<[string | null, string[]][]> {
      globalThis.fetch = (async () =>
        new Response("", { headers: { "x-app-version": prod } })) as unknown as typeof fetch;
      const open: ExtensionSession[] = sessions.map(([id, cwd]) => ({
        id,
        title: id,
        cwd,
        state: "idle",
      }));
      const { snapshot } = await poll(config, parseState({}), open, 0, newPollCache());
      return snapshot.groups.map((group) => [
        group.session?.id ?? null,
        group.commits.map((one) => one.subject).sort(),
      ]);
    },
  };
}

const realFetch = globalThis.fetch;
beforeEach(() => {
  globalThis.fetch = realFetch;
});
afterEach(() => {
  globalThis.fetch = realFetch;
});

const MERGE = (branch: string) => `Merge remote-tracking branch 'origin/master' into ${branch}`;

/** Each history costs a few dozen git spawns, slow on WSL. */
const SLOW = 30_000;

describe("which session made the undeployed commits", () => {
  test(
    "a session fast-forward-landed on its merge of master gets only its own commits",
    async () => {
      const w = world();
      const a = w.session("a");
      w.commit(a, "a1");
      w.commit(a, "a2");
      w.onMaster("other");
      w.land(a);
      expect(await w.groups([["a", a]])).toEqual([
        ["a", ["a1", "a2"]],
        [null, [MERGE("a"), "other"]],
      ]);
    },
    SLOW,
  );

  test(
    "two sessions landed back to back each get their own",
    async () => {
      const w = world();
      const a = w.session("a");
      const b = w.session("b");
      w.commit(a, "a1");
      w.commit(a, "a2");
      w.commit(b, "b1");
      w.onMaster("other");
      w.land(a);
      w.land(b);
      expect(
        await w.groups([
          ["a", a],
          ["b", b],
        ]),
      ).toEqual([
        ["a", ["a1", "a2"]],
        ["b", ["b1"]],
        [null, [MERGE("a"), MERGE("b"), "other"]],
      ]);
    },
    SLOW,
  );

  test(
    "the old shape: master merges the session's branch, whose tip is the session's HEAD",
    async () => {
      const w = world();
      const a = w.session("a");
      w.commit(a, "a1");
      w.commit(a, "a2");
      w.onMaster("other");
      w.mergeIntoMaster("a");
      expect(await w.groups([["a", a]])).toEqual([
        ["a", ["a1", "a2"]],
        [null, ["Merge branch 'a'", "other"]],
      ]);
    },
    SLOW,
  );

  test(
    "a writer's branch merged into the session's is the session's",
    async () => {
      const w = world();
      const a = w.session("a");
      w.commit(a, "a1");
      const writer = w.session("writer", "a");
      w.commit(writer, "w1");
      sh(a, "merge", "-q", "--no-ff", "--no-edit", "writer");
      w.onMaster("other");
      w.land(a);
      expect(await w.groups([["a", a]])).toEqual([
        ["a", ["Merge branch 'writer' into a", "a1", "w1"]],
        [null, [MERGE("a"), "other"]],
      ]);
    },
    SLOW,
  );

  test(
    "a branch that merged master twice before landing takes none of master's commits",
    async () => {
      const w = world();
      const a = w.session("a");
      w.commit(a, "a1");
      w.onMaster("m1");
      w.mergeMaster(a);
      w.commit(a, "a2");
      w.onMaster("m2");
      w.land(a);
      const groups = await w.groups([["a", a]]);
      expect(groups[0]).toEqual(["a", ["a1", "a2"]]);
      expect(groups[1]?.[0]).toBeNull();
      expect(groups[1]?.[1]).toEqual(["m1", "m2", MERGE("a"), MERGE("a")].sort());
    },
    SLOW,
  );
});

describe("groupCommits", () => {
  const c = (sha: string) => ({ sha, author: "a", subject: sha, date: "" });
  test("a commit two sessions claim goes to the first; the unclaimed go last", () => {
    const groups = groupCommits(
      [c("x"), c("b1"), c("a1"), c("m")],
      [
        { id: "a", title: "A", owned: ["a1", "shared-old"] },
        { id: "b", title: "B", owned: ["b1", "a1"] },
        { id: "none", title: "N", owned: ["gone"] },
      ],
    );
    expect(groups.map((g) => [g.session?.id ?? null, g.commits.map((k) => k.sha)])).toEqual([
      ["a", ["a1"]],
      ["b", ["b1"]],
      [null, ["x", "m"]],
    ]);
  });
});

describe("mergesMaster", () => {
  test("git's and prifly's merges of master, not of other branches", () => {
    expect(mergesMaster("Merge remote-tracking branch 'origin/master' into odi-1")).toBe(true);
    expect(mergesMaster("Merge remote-tracking branch 'origin/main'")).toBe(true);
    expect(mergesMaster("Merge branch 'master' of github.com:artemisrec/odi")).toBe(true);
    expect(mergesMaster("Merge branch 'main' into x")).toBe(true);
    expect(mergesMaster("Merge origin/master into odi-1")).toBe(true);
    expect(mergesMaster("Merge branch 'odi-219' into worktree-agent-a1")).toBe(false);
    expect(mergesMaster("Merge branch 'master-fix' into x")).toBe(false);
    expect(mergesMaster("Merge remote-tracking branch 'origin/odi-2'")).toBe(false);
  });
});
