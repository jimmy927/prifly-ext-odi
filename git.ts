/**
 * Read-only git, plus the one fetch. Every function takes the checkout to run
 * in and the machine it is on (null or left out: this host).
 */

import { type Commit, mergesMaster } from "./grouping";
import type { ExtensionApi } from "./prifly-api";

type Ran = { code: number; out: string; err: string };
type Machine = string | null | undefined;
export type Runner = (cwd: string, args: string[], machine: Machine) => Promise<Ran>;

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
/** The host's `api.git` while this prifly has "git-there"; else git is spawned here. */
let there: Runner | null = null;
let running = 0;
const waiting: (() => void)[] = [];

/** Tests swap in a fake `git`; null puts the real one back. */
export function setRunner(runner: Runner | null): void {
  spawn = runner ?? spawnGit;
}

/**
 * Run git through the host where it offers that ("git-there"): a checkout on
 * another machine (WSL) does not exist on this one. An older prifly keeps
 * spawning git here. Null stops using a host.
 */
export function useHost(api: ExtensionApi | null): void {
  if (api?.features?.includes("git-there") !== true || typeof api.git !== "function") {
    there = null;
    return;
  }
  const hostGit = api.git.bind(api);
  there = async (cwd, args, machine) => {
    const { code, out, err } = await hostGit(cwd, args, machine);
    return { code, out: out.trim(), err: err.trim() };
  };
}

async function run(cwd: string, args: string[], machine: Machine): Promise<Ran> {
  if (running >= CONCURRENCY) await new Promise<void>((resolve) => waiting.push(resolve));
  else running++;
  try {
    return await (there ?? spawn)(cwd, args, machine);
  } finally {
    // Hand the slot straight to the next waiter, else free it.
    const next = waiting.shift();
    if (next === undefined) running--;
    else next();
  }
}

/**
 * Run a shell script at the top of the checkout holding `cwd` (a git alias
 * runs there), through the same runner as git, so it works on a WSL machine
 * too. `args` are its $1, $2 ... A script that outlasts `timeoutMs` gives code
 * 124 (it is not killed on a machine reached through the host).
 */
export async function shell(
  cwd: string,
  script: string,
  args: string[],
  machine: Machine,
  timeoutMs = 60_000,
): Promise<Ran> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  const late = new Promise<Ran>((resolve) => {
    timer = setTimeout(
      () => resolve({ code: 124, out: "", err: `timed out after ${timeoutMs / 1000} s` }),
      timeoutMs,
    );
  });
  const alias = `alias.odi-shell=!f() { ${script}\n}; f`;
  try {
    return await Promise.race([run(cwd, ["-c", alias, "odi-shell", ...args], machine), late]);
  } finally {
    clearTimeout(timer);
  }
}

async function ok(cwd: string, args: string[], machine: Machine): Promise<string> {
  const { code, out, err } = await run(cwd, args, machine);
  if (code !== 0) throw new Error(`git ${args.join(" ")} failed (${code}): ${err}`);
  return out;
}

/** The commit a ref (`origin/master`) points at. */
export function revParse(cwd: string, ref: string, machine?: Machine): Promise<string> {
  return ok(cwd, ["rev-parse", ref], machine);
}

export function head(cwd: string, machine?: Machine): Promise<string> {
  return ok(cwd, ["rev-parse", "HEAD"], machine);
}

/** The commit a checkout is at and whether it has uncommitted edits; null and false when that cannot be read (not a git checkout, no git). */
export async function version(
  cwd: string,
  machine?: Machine,
): Promise<{ sha: string | null; dirty: boolean }> {
  try {
    return { sha: await head(cwd, machine), dirty: await hasUncommitted(cwd, machine) };
  } catch {
    return { sha: null, dirty: false };
  }
}

/** The checked-out branch, or null when HEAD is detached. */
export async function branchName(cwd: string, machine?: Machine): Promise<string | null> {
  const { code, out } = await run(cwd, ["symbolic-ref", "--short", "-q", "HEAD"], machine);
  return code === 0 ? out : null;
}

/** The top folder of the checkout holding `cwd`, as that machine's git writes paths; null when it is not in one. */
export async function topLevel(cwd: string, machine?: Machine): Promise<string | null> {
  const { code, out } = await run(cwd, ["rev-parse", "--show-toplevel"], machine);
  return code === 0 && out !== "" ? out : null;
}

/**
 * Where the session's work starts: the commit of the branch's oldest reflog
 * entry when that entry moved the branch to a point outside it ("branch:
 * Created from", or a fast-forward merge or pull, which is what older entries
 * expiring leaves first), else where HEAD leaves origin/master. Entries that
 * record the session's own work ("commit: ...", amend, rebase, cherry-pick),
 * a branch with no fork ("commit (initial)", "clone:") and a missing reflog all
 * take the fallback. A HEAD equal to the result means the session has no
 * commits of its own. Master itself has no such start.
 */
export async function forkPoint(cwd: string, master: string, machine?: Machine): Promise<string> {
  const branch = await branchName(cwd, machine);
  if (branch !== null && `origin/${branch}` !== master) {
    const { code, out } = await run(
      cwd,
      ["reflog", "show", "--format=%H%x1f%gs", `refs/heads/${branch}`],
      machine,
    );
    const [sha = "", message = ""] = (out.split("\n").at(-1) ?? "").split("\x1f");
    const outside =
      message.startsWith("branch: Created from") || message.endsWith(": Fast-forward");
    if (code === 0 && sha !== "" && outside) return sha;
  }
  return ok(cwd, ["merge-base", "HEAD", master], machine);
}

/** Whether the working tree has uncommitted changes (tracked or untracked). */
export async function hasUncommitted(cwd: string, machine?: Machine): Promise<boolean> {
  return (await ok(cwd, ["status", "--porcelain"], machine)) !== "";
}

export function subject(cwd: string, sha: string, machine?: Machine): Promise<string> {
  return ok(cwd, ["log", "-1", "--format=%s", sha], machine);
}

/** The branch HEAD tracks ("origin/master"), or null when it tracks none. */
export async function upstream(cwd: string, machine?: Machine): Promise<string | null> {
  const { code, out } = await run(cwd, ["rev-parse", "--abbrev-ref", "@{u}"], machine);
  return code === 0 && out !== "" ? out : null;
}

/** The messages of the commits `to` has that `from` lacks, merges left out, oldest first. */
export async function messages(
  cwd: string,
  from: string,
  to: string,
  machine?: Machine,
): Promise<{ subject: string; body: string }[]> {
  const range = `${from}..${to}`;
  const out = await ok(
    cwd,
    ["log", "--no-merges", "--reverse", "--format=%s%x1f%b%x1e", range],
    machine,
  );
  return out
    .split("\x1e")
    .map((one) => one.trim())
    .filter((one) => one !== "")
    .map((one) => {
      const [subject = "", body = ""] = one.split("\x1f");
      return { subject, body: body.trim() };
    });
}

/** The checkout's `user.name`, or null when none is set. */
export async function userName(cwd: string, machine?: Machine): Promise<string | null> {
  const { code, out } = await run(cwd, ["config", "user.name"], machine);
  return code === 0 && out !== "" ? out : null;
}

/** The one place all worktrees of a checkout share; a fetch there serves every one. */
export async function commonDir(cwd: string, machine?: Machine): Promise<string | null> {
  const { code, out } = await run(
    cwd,
    ["rev-parse", "--path-format=absolute", "--git-common-dir"],
    machine,
  );
  return code === 0 ? out : null;
}

export async function originUrl(cwd: string, machine?: Machine): Promise<string | null> {
  const { code, out } = await run(cwd, ["remote", "get-url", "origin"], machine);
  return code === 0 ? out : null;
}

/** The remote's default branch: `origin/HEAD` when set, else master, then main; null when neither exists. */
export async function defaultBranch(cwd: string, machine?: Machine): Promise<string | null> {
  const head = await run(cwd, ["symbolic-ref", "--short", "refs/remotes/origin/HEAD"], machine);
  if (head.code === 0 && head.out.startsWith("origin/")) return head.out.slice("origin/".length);
  for (const name of ["master", "main"]) {
    const { code } = await run(
      cwd,
      ["rev-parse", "--verify", "--quiet", `refs/remotes/origin/${name}`],
      machine,
    );
    if (code === 0) return name;
  }
  return null;
}

/** Fetch one branch of origin; throws with git's message when that fails (offline, no such branch). */
export async function fetchBranch(cwd: string, branch: string, machine?: Machine): Promise<void> {
  await ok(cwd, ["fetch", "--quiet", "origin", branch], machine);
}

/** Files with uncommitted changes to tracked files (untracked files are not counted). */
export async function trackedChanges(cwd: string, machine?: Machine): Promise<string[]> {
  const out = await ok(cwd, ["status", "--porcelain", "--untracked-files=no"], machine);
  // The runner trims the output, so the first line may have lost its leading space: drop the status by pattern.
  return out === "" ? [] : out.split("\n").map((line) => line.replace(/^\s*\S+\s+/, ""));
}

export async function fetchMaster(cwd: string, machine?: Machine): Promise<void> {
  await ok(cwd, ["fetch", "--quiet", "origin", "master"], machine);
}

/** `git merge-base --is-ancestor`: 0 yes, 1 no; anything else (a commit this checkout lacks) throws. */
export async function isAncestor(
  cwd: string,
  ancestor: string,
  of: string,
  machine?: Machine,
): Promise<boolean> {
  const { code, err } = await run(cwd, ["merge-base", "--is-ancestor", ancestor, of], machine);
  if (code === 0) return true;
  if (code === 1) return false;
  throw new Error(`git merge-base --is-ancestor ${ancestor} ${of} failed (${code}): ${err}`);
}

export async function countBetween(
  cwd: string,
  from: string,
  to: string,
  machine?: Machine,
): Promise<number> {
  return Number(await ok(cwd, ["rev-list", "--count", `${from}..${to}`], machine));
}

/** Newest first. */
export async function commitsBetween(
  cwd: string,
  from: string,
  to: string,
  machine?: Machine,
): Promise<Commit[]> {
  const out = await ok(cwd, ["log", "--format=%H%x1f%an%x1f%s%x1f%cI", `${from}..${to}`], machine);
  return out === ""
    ? []
    : out.split("\n").map((line) => {
        const [sha = "", author = "", subject = "", date = ""] = line.split("\x1f");
        return { sha, author, subject, date };
      });
}

/** The paths one commit changed (a merge lists none: the commits it brought in are listed on their own). */
export async function changedPaths(cwd: string, sha: string, machine?: Machine): Promise<string[]> {
  const out = await ok(cwd, ["diff-tree", "--no-commit-id", "--name-only", "-r", sha], machine);
  return out === "" ? [] : out.split("\n");
}

/**
 * The commits a session's own branch made, from its fork point (`forkPoint`)
 * to `head`: what `head` has that the fork point lacks, less every merge that
 * brought master into the branch and all that merge brought. Merges of other
 * branches (a writer's) stay, with what they brought. Run in the session's
 * checkout: the fork point comes from its reflog.
 */
export async function ownCommits(
  cwd: string,
  head: string,
  fork: string,
  machine?: Machine,
): Promise<string[]> {
  if (head === fork) return [];
  const merges = await ok(
    cwd,
    ["log", "--merges", "--format=%H%x1f%P%x1f%s", head, `^${fork}`],
    machine,
  );
  const ofMaster = (merges === "" ? [] : merges.split("\n"))
    .map((line) => line.split("\x1f"))
    .filter(([, , subject = ""]) => mergesMaster(subject));
  // Leaving out a merged-in side only removes commits, so one pass over the merges is enough.
  const sides = ofMaster.flatMap(([, parents = ""]) => parents.split(" ").slice(1));
  const skip = new Set(ofMaster.map(([sha = ""]) => sha));
  const out = await ok(
    cwd,
    ["rev-list", head, `^${fork}`, ...sides.map((sha) => `^${sha}`)],
    machine,
  );
  return out === "" ? [] : out.split("\n").filter((sha) => !skip.has(sha));
}
