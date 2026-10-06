import { expect, test } from "bun:test";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { watchBranches } from "../ref-watch";

async function git(cwd: string, ...args: string[]): Promise<void> {
  const child = Bun.spawn(["git", "-c", "user.name=t", "-c", "user.email=t@t", ...args], {
    cwd,
    stdout: "ignore",
    stderr: "pipe",
  });
  if ((await child.exited) !== 0) throw new Error(await new Response(child.stderr).text());
}

async function repo(): Promise<string> {
  const dir = mkdtempSync(join(tmpdir(), "ref-watch-"));
  await git(dir, "init", "-q", "-b", "master");
  await git(dir, "commit", "-q", "--allow-empty", "-m", "first");
  return dir;
}

/** Resolves with how many times `changed` was called by the time `ms` have passed. */
function callsWithin(ms: number, calls: () => number): Promise<number> {
  return new Promise((done) => setTimeout(() => done(calls()), ms));
}

test("a burst of branch moves, a commit then a branch made, polls once after it settles", async () => {
  const dir = await repo();
  let calls = 0;
  const stop = watchBranches(join(dir, ".git"), () => (calls += 1), 150);
  await git(dir, "commit", "-q", "--allow-empty", "-m", "second");
  await git(dir, "branch", "feature/nested");
  expect(calls).toBe(0);
  expect(await callsWithin(600, () => calls)).toBe(1);
  stop();
});

test("a fetch that only moves remote refs does not poll", async () => {
  const origin = await repo();
  const clone = mkdtempSync(join(tmpdir(), "ref-watch-clone-"));
  await git(clone, "clone", "-q", origin, ".");
  let calls = 0;
  const stop = watchBranches(join(clone, ".git"), () => (calls += 1), 50);
  await git(origin, "commit", "-q", "--allow-empty", "-m", "upstream");
  await git(clone, "fetch", "-q", "origin");
  expect(await callsWithin(400, () => calls)).toBe(0);
  stop();
});

test("a git dir with no branch reflogs is not watched, and stopping is a no-op", () => {
  const stop = watchBranches(mkdtempSync(join(tmpdir(), "ref-watch-none-")), () => undefined);
  expect(stop()).toBeUndefined();
});
