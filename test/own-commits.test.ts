/** Which commits are the branch's own, and what the chip makes of them, on real repositories. */

import { afterEach, describe, expect, setDefaultTimeout, test } from "bun:test";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { deployState } from "../deploy";
import * as git from "../git";
import { newPollCache, poll } from "../poll";
import { parseState } from "../state";

// Every case spawns git a few dozen times, which outlasts the default on a busy machine.
setDefaultTimeout(60_000);

const MASTER = "origin/master";

function sh(cwd: string, ...args: string[]): string {
  const done = Bun.spawnSync(["git", "-C", cwd, ...args], { stdout: "pipe", stderr: "pipe" });
  if (done.exitCode !== 0) throw new Error(done.stderr.toString());
  return done.stdout.toString().trim();
}

function commit(dir: string, message: string): string {
  sh(dir, "commit", "-q", "--allow-empty", "-m", message);
  return sh(dir, "rev-parse", "HEAD");
}

/** A repository on master with one commit, which prod runs. */
function repo(): { dir: string; prod: string } {
  const dir = mkdtempSync(join(tmpdir(), "own-"));
  sh(dir, "init", "-q", "-b", "master");
  sh(dir, "config", "user.email", "t@t");
  sh(dir, "config", "user.name", "t");
  const prod = commit(dir, "base");
  publish(dir, prod);
  return { dir, prod };
}

/** origin/master is at `ref`, as after a push and a fetch. */
function publish(dir: string, ref: string): void {
  sh(dir, "update-ref", "refs/remotes/origin/master", ref);
}

/** Another session's commit lands on origin/master; the checkout stays on its branch. */
function others(dir: string, message: string): string {
  const was = sh(dir, "symbolic-ref", "--short", "HEAD");
  sh(dir, "checkout", "-q", "--detach", MASTER);
  const sha = commit(dir, message);
  publish(dir, sha);
  sh(dir, "checkout", "-q", was);
  return sha;
}

function branch(dir: string, name = "work", from = MASTER): void {
  sh(dir, "checkout", "-q", "--no-track", "-b", name, from);
}

function mergeMaster(dir: string): void {
  sh(dir, "merge", "-q", "--no-ff", "--no-edit", MASTER);
}

async function chip(dir: string, prod: string) {
  const own = await git.ownWork(dir, await git.head(dir), prod, MASTER);
  return {
    state: deployState(own.sha !== null, !own.unmerged, own.pending.length === 0),
    sha: own.sha,
    pending: own.pending.map(({ subject }) => subject),
  };
}

describe("a branch without commits of its own", () => {
  test("fresh at an undeployed master tip", async () => {
    const { dir, prod } = repo();
    others(dir, "theirs");
    branch(dir);
    expect(await chip(dir, prod)).toEqual({ state: "no-commits", sha: null, pending: [] });
  });

  test("fast-forwarded to a newer master", async () => {
    const { dir, prod } = repo();
    branch(dir);
    others(dir, "theirs");
    sh(dir, "merge", "-q", "--ff-only", MASTER);
    expect((await chip(dir, prod)).state).toBe("no-commits");
    others(dir, "theirs too");
    sh(dir, "merge", "-q", "--ff-only", "refs/remotes/origin/master");
    expect((await chip(dir, prod)).state).toBe("no-commits");
  });

  test("master merged into it, or reset to it", async () => {
    const { dir, prod } = repo();
    branch(dir);
    others(dir, "theirs");
    mergeMaster(dir);
    expect((await chip(dir, prod)).state).toBe("no-commits");
    others(dir, "theirs too");
    sh(dir, "reset", "-q", "--hard", MASTER);
    expect((await chip(dir, prod)).state).toBe("no-commits");
  });

  test("detached, or master itself", async () => {
    const { dir, prod } = repo();
    publish(dir, commit(dir, "theirs"));
    expect((await chip(dir, prod)).state).toBe("no-commits");
    sh(dir, "checkout", "-q", "--detach");
    expect((await chip(dir, prod)).state).toBe("no-commits");
  });
});

describe("a branch's own commits", () => {
  test("not on master are not merged", async () => {
    const { dir, prod } = repo();
    branch(dir);
    const mine = commit(dir, "mine");
    expect(await chip(dir, prod)).toEqual({ state: "unmerged", sha: mine, pending: ["mine"] });
  });

  test("one landed and one not is not merged, speaking of the one that is not", async () => {
    const { dir, prod } = repo();
    branch(dir);
    publish(dir, commit(dir, "landed"));
    const mine = commit(dir, "new");
    expect(await chip(dir, prod)).toEqual({
      state: "unmerged",
      sha: mine,
      pending: ["new", "landed"],
    });
  });

  test("landed (HEAD = origin/master) while prod lacks them wait, as odi-149 did", async () => {
    const { dir, prod } = repo();
    branch(dir);
    commit(dir, "first");
    const second = commit(dir, "second");
    publish(dir, second);
    expect(await chip(dir, prod)).toEqual({
      state: "waiting",
      sha: second,
      pending: ["second", "first"],
    });
  });

  test("landed and deployed are live", async () => {
    const { dir } = repo();
    branch(dir);
    const mine = commit(dir, "mine");
    publish(dir, mine);
    expect(await chip(dir, mine)).toEqual({ state: "live", sha: mine, pending: [] });
  });

  test("live stays live with a newer master merged in that prod lacks", async () => {
    const { dir } = repo();
    branch(dir);
    const mine = commit(dir, "mine");
    publish(dir, mine);
    others(dir, "theirs");
    mergeMaster(dir);
    expect(await chip(dir, mine)).toEqual({ state: "live", sha: mine, pending: [] });
  });

  test("waiting under a merge of master speaks of the branch's commit, not of HEAD", async () => {
    const { dir, prod } = repo();
    branch(dir);
    const mine = commit(dir, "mine");
    publish(dir, mine);
    others(dir, "theirs");
    mergeMaster(dir);
    expect(await chip(dir, prod)).toEqual({ state: "waiting", sha: mine, pending: ["mine"] });
  });

  test("an amended commit no longer counts", async () => {
    const { dir } = repo();
    branch(dir);
    commit(dir, "before");
    sh(dir, "commit", "-q", "--amend", "--allow-empty", "-m", "after");
    const after = await git.head(dir);
    expect((await chip(dir, MASTER)).pending).toEqual(["after"]);
    publish(dir, after);
    expect(await chip(dir, after)).toEqual({ state: "live", sha: after, pending: [] });
  });

  test("after a rebase the rebased commits count, not master's", async () => {
    const { dir, prod } = repo();
    branch(dir);
    await Bun.write(join(dir, "f"), "x");
    sh(dir, "add", "f");
    sh(dir, "commit", "-q", "-m", "mine");
    others(dir, "theirs");
    sh(dir, "rebase", "-q", MASTER);
    const rebased = await git.head(dir);
    expect(await chip(dir, prod)).toEqual({ state: "unmerged", sha: rebased, pending: ["mine"] });
  });

  test("a rebase of a branch with nothing of its own gives it nothing", async () => {
    const { dir, prod } = repo();
    branch(dir);
    others(dir, "theirs");
    sh(dir, "rebase", "-q", MASTER);
    expect((await chip(dir, prod)).state).toBe("no-commits");
  });

  test("a commit reset away no longer counts", async () => {
    const { dir, prod } = repo();
    branch(dir);
    commit(dir, "dropped");
    sh(dir, "reset", "-q", "--hard", MASTER);
    expect(await chip(dir, prod)).toEqual({ state: "no-commits", sha: null, pending: [] });
  });

  test("a writer's branch fast-forwarded in counts", async () => {
    const { dir, prod } = repo();
    branch(dir);
    branch(dir, "writer", "work");
    const written = commit(dir, "written");
    sh(dir, "checkout", "-q", "work");
    sh(dir, "merge", "-q", "--ff-only", written);
    publish(dir, written);
    expect(await chip(dir, prod)).toEqual({
      state: "waiting",
      sha: written,
      pending: ["written"],
    });
    expect((await chip(dir, written)).sha).toBe(written);
  });

  test("a writer's branch merged in counts, its merge of master does not", async () => {
    const { dir, prod } = repo();
    branch(dir);
    branch(dir, "writer", "work");
    commit(dir, "written");
    others(dir, "theirs");
    mergeMaster(dir);
    sh(dir, "checkout", "-q", "work");
    sh(dir, "merge", "-q", "--no-ff", "--no-edit", "writer");
    publish(dir, await git.head(dir));
    const subjects = (await chip(dir, prod)).pending;
    expect(subjects).toContain("written");
    expect(subjects).toContain("Merge branch 'writer' into work");
    expect(subjects).not.toContain("theirs");
  });

  test("without a reflog, what HEAD has since it left master", async () => {
    const { dir, prod } = repo();
    branch(dir);
    const mine = commit(dir, "mine");
    sh(dir, "reflog", "expire", "--expire=now", "--all");
    expect(await chip(dir, prod)).toEqual({ state: "unmerged", sha: mine, pending: ["mine"] });
  });

  test("a truncated reflog still knows its landed commits", async () => {
    const { dir, prod } = repo();
    branch(dir);
    sh(dir, "reflog", "expire", "--expire=now", "refs/heads/work");
    const mine = commit(dir, "mine");
    publish(dir, mine);
    expect(await chip(dir, prod)).toEqual({ state: "waiting", sha: mine, pending: ["mine"] });
    expect((await chip(dir, mine)).state).toBe("live");
  });
});

describe("a poll over a real checkout", () => {
  const realFetch = globalThis.fetch;
  afterEach(() => {
    globalThis.fetch = realFetch;
  });

  test("the row, the undeployed group and Live since go by the branch's own commit", async () => {
    const { dir, prod } = repo();
    // A local origin whose path ends as ODI's URL does.
    const origin = join(mkdtempSync(join(tmpdir(), "origin-")), "artemisrec", "odi.git");
    sh(dir, "init", "-q", "--bare", "-b", "master", origin);
    sh(dir, "remote", "add", "origin", origin);
    branch(dir);
    const mine = commit(dir, "mine");
    publish(dir, mine);
    const theirs = others(dir, "theirs");
    mergeMaster(dir);
    sh(dir, "push", "-q", "origin", `${theirs}:refs/heads/master`);

    let runs = prod;
    globalThis.fetch = (async () =>
      new Response("", { headers: { "x-app-version": runs } })) as unknown as typeof fetch;
    const config = {
      healthcheckUrl: "http://prod.test/",
      repo: "artemisrec/odi",
      refreshSeconds: 60,
    };
    const state = parseState({});
    const sessions = [{ id: "s", title: "s", cwd: dir, state: "idle" as const }];
    const cache = newPollCache();
    const before = await poll(config, state, sessions, 1, cache);
    expect(before.snapshot.sessions[0]).toMatchObject({
      state: "waiting",
      sha: mine,
      subject: "mine",
    });
    expect(
      before.snapshot.groups.map((group) => [
        group.session?.id ?? null,
        group.commits.map((one) => one.subject),
      ]),
    ).toEqual([
      ["s", ["mine"]],
      [null, ["theirs"]],
    ]);

    runs = mine;
    const after = await poll(config, state, sessions, 2, cache);
    expect(after.snapshot.sessions[0]).toMatchObject({ state: "live", sha: mine });
    expect(state.liveSince[mine]).toBe(2);
  });
});
