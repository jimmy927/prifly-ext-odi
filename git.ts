/** Read-only git, plus the one fetch. Every function takes the checkout to run in. */

import type { Commit, Introduced } from "./grouping";

type Ran = { code: number; out: string; err: string };
export type Runner = (cwd: string, args: string[]) => Promise<Ran>;

async function spawnGit(cwd: string, args: string[]): Promise<Ran> {
  const child = Bun.spawn(["git", "-C", cwd, ...args], {
    stdin: "ignore",
    stdout: "pipe",
    stderr: "pipe",
    // The host runs detached with no console: without this every git.exe opens a window.
    windowsHide: true,
  });
  const [out, err, code] = await Promise.all([
    new Response(child.stdout).text(),
    new Response(child.stderr).text(),
    child.exited,
  ]);
  return { code, out: out.trim(), err: err.trim() };
}

/** How many git processes run at once: a poll over hundreds of sessions must not fork them all together. */
export const CONCURRENCY = 4;

let spawn: Runner = spawnGit;
let running = 0;
const waiting: (() => void)[] = [];

/** Tests swap in a fake `git`; null puts the real one back. */
export function setRunner(runner: Runner | null): void {
  spawn = runner ?? spawnGit;
}

async function run(cwd: string, args: string[]): Promise<Ran> {
  if (running >= CONCURRENCY) await new Promise<void>((resolve) => waiting.push(resolve));
  else running++;
  try {
    return await spawn(cwd, args);
  } finally {
    // Hand the slot straight to the next waiter, else free it.
    const next = waiting.shift();
    if (next === undefined) running--;
    else next();
  }
}

async function ok(cwd: string, args: string[]): Promise<string> {
  const { code, out, err } = await run(cwd, args);
  if (code !== 0) throw new Error(`git ${args.join(" ")} failed (${code}): ${err}`);
  return out;
}

/** The commit a ref (`origin/master`) points at. */
export function revParse(cwd: string, ref: string): Promise<string> {
  return ok(cwd, ["rev-parse", ref]);
}

export function head(cwd: string): Promise<string> {
  return ok(cwd, ["rev-parse", "HEAD"]);
}

/** The checked-out branch, or null when HEAD is detached. */
export async function branchName(cwd: string): Promise<string | null> {
  const { code, out } = await run(cwd, ["symbolic-ref", "--short", "-q", "HEAD"]);
  return code === 0 ? out : null;
}

/**
 * Where the session's work starts: the commit the branch was created from (its
 * first reflog entry), else where HEAD leaves origin/master. A HEAD equal to it
 * means the session has no commits of its own. Master itself has no such start.
 */
export async function forkPoint(cwd: string, master: string): Promise<string> {
  const branch = await branchName(cwd);
  if (branch !== null && `origin/${branch}` !== master) {
    const { code, out } = await run(cwd, [
      "reflog",
      "show",
      "--format=%H%x1f%gs",
      `refs/heads/${branch}`,
    ]);
    const [sha = "", message = ""] = (out.split("\n").at(-1) ?? "").split("\x1f");
    if (code === 0 && message.startsWith("branch: Created from")) return sha;
  }
  return ok(cwd, ["merge-base", "HEAD", master]);
}

/** Whether the working tree has uncommitted changes (tracked or untracked). */
export async function hasUncommitted(cwd: string): Promise<boolean> {
  return (await ok(cwd, ["status", "--porcelain"])) !== "";
}

export function subject(cwd: string, sha: string): Promise<string> {
  return ok(cwd, ["log", "-1", "--format=%s", sha]);
}

/** The one place all worktrees of a checkout share; a fetch there serves every one. */
export async function commonDir(cwd: string): Promise<string | null> {
  const { code, out } = await run(cwd, ["rev-parse", "--path-format=absolute", "--git-common-dir"]);
  return code === 0 ? out : null;
}

export async function originUrl(cwd: string): Promise<string | null> {
  const { code, out } = await run(cwd, ["remote", "get-url", "origin"]);
  return code === 0 ? out : null;
}

/** The remote's default branch: `origin/HEAD` when set, else master, then main; null when neither exists. */
export async function defaultBranch(cwd: string): Promise<string | null> {
  const head = await run(cwd, ["symbolic-ref", "--short", "refs/remotes/origin/HEAD"]);
  if (head.code === 0 && head.out.startsWith("origin/")) return head.out.slice("origin/".length);
  for (const name of ["master", "main"]) {
    const { code } = await run(cwd, [
      "rev-parse",
      "--verify",
      "--quiet",
      `refs/remotes/origin/${name}`,
    ]);
    if (code === 0) return name;
  }
  return null;
}

/** Fetch one branch of origin; throws with git's message when that fails (offline, no such branch). */
export async function fetchBranch(cwd: string, branch: string): Promise<void> {
  await ok(cwd, ["fetch", "--quiet", "origin", branch]);
}

/** Files with uncommitted changes to tracked files (untracked files are not counted). */
export async function trackedChanges(cwd: string): Promise<string[]> {
  const out = await ok(cwd, ["status", "--porcelain", "--untracked-files=no"]);
  // The runner trims the output, so the first line may have lost its leading space: drop the status by pattern.
  return out === "" ? [] : out.split("\n").map((line) => line.replace(/^\s*\S+\s+/, ""));
}

export async function fetchMaster(cwd: string): Promise<void> {
  await ok(cwd, ["fetch", "--quiet", "origin", "master"]);
}

/** `git merge-base --is-ancestor`: 0 yes, 1 no; anything else (a commit this checkout lacks) throws. */
export async function isAncestor(cwd: string, ancestor: string, of: string): Promise<boolean> {
  const { code, err } = await run(cwd, ["merge-base", "--is-ancestor", ancestor, of]);
  if (code === 0) return true;
  if (code === 1) return false;
  throw new Error(`git merge-base --is-ancestor ${ancestor} ${of} failed (${code}): ${err}`);
}

export async function countBetween(cwd: string, from: string, to: string): Promise<number> {
  return Number(await ok(cwd, ["rev-list", "--count", `${from}..${to}`]));
}

/** Newest first. */
export async function commitsBetween(cwd: string, from: string, to: string): Promise<Commit[]> {
  const out = await ok(cwd, ["log", "--format=%H%x1f%an%x1f%s%x1f%cI", `${from}..${to}`]);
  return out === ""
    ? []
    : out.split("\n").map((line) => {
        const [sha = "", author = "", subject = "", date = ""] = line.split("\x1f");
        return { sha, author, subject, date };
      });
}

/** Each first-parent step between from and to, with the commits it brought in. */
export async function stepsBetween(cwd: string, from: string, to: string): Promise<Introduced[]> {
  const list = await ok(cwd, ["rev-list", "--first-parent", `${from}..${to}`]);
  if (list === "") return [];
  return Promise.all(
    list.split("\n").map(async (sha) => {
      const brought = await ok(cwd, ["rev-list", sha, `^${sha}^1`]);
      return { sha, commits: brought === "" ? [] : brought.split("\n") };
    }),
  );
}
