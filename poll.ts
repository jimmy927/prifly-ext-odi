/**
 * One poll: prod's commit, git, and what that says about each ODI session.
 * Everything it learns is returned as a `Snapshot`; the state it keeps (when a
 * commit was first seen live) is changed in place for the caller to save.
 */

import { existsSync } from "node:fs";

import { type DeployState, deployState, sawDeploy } from "./deploy";
import * as git from "./git";
import { type Commit, type Group, groupCommits, type SessionOwn } from "./grouping";
import type { ExtensionSession } from "./prifly-api";
import { prodSha } from "./prod";
import type { Config, State } from "./state";

export type SessionDeploy = {
  id: string;
  title: string;
  cwd: string;
  /** The branch's own commit the chip and a snooze are about (`git.ownWork`); HEAD when it has none. */
  sha: string;
  subject: string;
  state: DeployState;
  /** The branch's own commits that prod lacks, newest first. */
  pending: git.OwnCommit[];
  uncommitted: boolean;
};

export type Snapshot = {
  at: number;
  prodSha: string;
  /** When the poll saw prod change to this commit; null if it only ever saw it. */
  prodSince: number | null;
  count: number;
  groups: Group[];
  sessions: SessionDeploy[];
  compareUrl: string;
};

export const MASTER = "origin/master";

/** Names a repo had before a rename; GitHub still redirects them, so older checkouts keep them as origin. */
const FORMER_NAMES: Record<string, string[]> = { "artemisrec/odi": ["Morpheus-Tribe/odi"] };

export function isOdiRemote(url: string | null, repo: string): boolean {
  if (url === null) return false;
  return [repo, ...(FORMER_NAMES[repo] ?? [])].some((name) => {
    const escaped = name.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
    // GitHub names are case-insensitive.
    return new RegExp(`[:/]${escaped}(\\.git)?/?$`, "i").test(url);
  });
}

/** How long a folder's origin URL is trusted before it is asked again. */
const FOLDER_TTL = 60 * 60_000;

type Folder = { url: string | null; common: string | null; at: number };
/** A folder's deploy state, the commit it is about and its own commits still to be deployed. */
type Decision = Pick<SessionDeploy, "sha" | "subject" | "state" | "pending">;
type Decided = Decision & { key: string };

/**
 * What a poll remembers so the next one only does what changed: each folder's
 * origin URL and git dir, and each folder's deploy decision under the commits
 * it was made from.
 */
export type PollCache = { folders: Map<string, Folder>; decided: Map<string, Decided> };

export const newPollCache = (): PollCache => ({ folders: new Map(), decided: new Map() });

const shared = newPollCache();

/** A folder's origin and git dir, from the cache while fresh; null (and forgotten) when it is gone. */
async function folderOf(
  cache: PollCache,
  cwd: string,
  machine: string | null,
  repo: string,
  now: number,
): Promise<Folder | null> {
  // A folder on another machine cannot be seen from here: git there says whether it is gone.
  if (machine === null && !existsSync(cwd)) {
    cache.folders.delete(cwd);
    cache.decided.delete(cwd);
    return null;
  }
  const known = cache.folders.get(cwd);
  if (known !== undefined && now - known.at < FOLDER_TTL) return known;
  const url = await git.originUrl(cwd, machine);
  const folder = {
    url,
    common: isOdiRemote(url, repo) ? await git.commonDir(cwd, machine) : null,
    at: now,
  };
  cache.folders.set(cwd, folder);
  return folder;
}

/** A git dir and the machine it is on (null: this host). */
export type Repo = { dir: string; machine: string | null };

type OdiSession = { session: ExtensionSession; head: string; common: string | null };

/**
 * The sessions whose cwd is a checkout of the repo, with the checkout's HEAD
 * and the git dir shared by its worktrees. Git is asked once per distinct
 * folder, never per session, and not at all for a folder that is gone.
 */
export async function odiSessions(
  sessions: ExtensionSession[],
  repo: string,
  cache: PollCache,
  now: number,
): Promise<OdiSession[]> {
  const machines = new Map(sessions.map(({ cwd, machine }) => [cwd, machine ?? null]));
  const cwds = [...new Set(sessions.map(({ cwd }) => cwd))].filter((cwd) => cwd !== "");
  const found = new Map<string, { head: string; common: string | null }>();
  await Promise.all(
    cwds.map(async (cwd) => {
      const machine = machines.get(cwd) ?? null;
      const folder = await folderOf(cache, cwd, machine, repo, now);
      if (folder === null || !isOdiRemote(folder.url, repo)) return;
      try {
        found.set(cwd, { head: await git.head(cwd, machine), common: folder.common });
      } catch (caught) {
        // No longer a checkout: asked again next time, not trusted for an hour.
        cache.folders.delete(cwd);
        throw caught;
      }
    }),
  );
  const open = new Set(cwds);
  for (const cwd of [...cache.folders.keys()]) if (!open.has(cwd)) cache.folders.delete(cwd);
  for (const cwd of [...cache.decided.keys()]) if (!found.has(cwd)) cache.decided.delete(cwd);
  return sessions.flatMap((session) => {
    const checkout = found.get(session.cwd);
    return checkout === undefined ? [] : [{ session, ...checkout }];
  });
}

export const compareUrl = (repo: string, prod: string): string =>
  `https://github.com/${repo}/compare/${prod}...master`;

export const commitUrl = (repo: string, sha: string): string =>
  `https://github.com/${repo}/commit/${sha}`;

async function fetchAll(repos: Repo[]): Promise<void> {
  const once = new Map(repos.map((one) => [`${one.machine ?? ""}\0${one.dir}`, one]));
  await Promise.all([...once.values()].map(({ dir, machine }) => git.fetchMaster(dir, machine)));
}

/** One folder's deploy state, and the first-seen-live time it may add to `state`. */
async function decide(
  cwd: string,
  machine: string | null,
  head: string,
  prod: string,
  previousProd: string | null,
  state: State,
  now: number,
): Promise<Decision> {
  const own = await git.ownWork(cwd, head, prod, MASTER, machine);
  const sha = own.sha ?? head;
  const decided = deployState(own.sha !== null, !own.unmerged, own.pending.length === 0);
  if (decided === "live" && state.liveSince[sha] === undefined) {
    const inPreviousProd =
      previousProd !== null && (await git.isAncestor(cwd, sha, previousProd, machine));
    if (sawDeploy(previousProd, prod, inPreviousProd)) state.liveSince[sha] = now;
  }
  return {
    sha,
    subject: await git.subject(cwd, sha, machine),
    state: decided,
    pending: own.pending,
  };
}

export async function poll(
  config: Config,
  state: State,
  sessions: ExtensionSession[],
  now: number,
  cache: PollCache = shared,
): Promise<{ snapshot: Snapshot; repoDir: string; repoMachine: string | null; prod: string }> {
  const odi = await odiSessions(sessions, config.repo, cache, now);
  const repos: Repo[] = odi.flatMap(({ session, common }) =>
    common === null ? [] : [{ dir: common, machine: session.machine ?? null }],
  );
  // A remembered checkout on this host may be gone (a Linux path in a state file copied to Windows);
  // one on a machine cannot be looked at from here, and git there says if it is gone.
  const remembered: Repo | null =
    state.repoDir !== "" && (state.repoMachine !== null || existsSync(state.repoDir))
      ? { dir: state.repoDir, machine: state.repoMachine }
      : null;
  const repo = repos[0] ?? remembered;
  if (repo === null) throw new Error("No ODI session is open and no ODI checkout is remembered.");
  const repoDir = repo.dir;
  const prod = await prodSha(config.healthcheckUrl);
  const previousProd = state.prod?.sha ?? null;
  if (state.prod?.sha !== prod) {
    state.prod = { sha: prod, since: state.prod === null ? null : now };
  }
  await fetchAll([...repos, repo]);

  // Master once per repo; with HEAD and prod it says whether a folder's decision still holds.
  const masters = new Map<string, string>();
  const masterDirs = new Map(
    odi.map(({ session, common }) => [common ?? session.cwd, session.machine ?? null]),
  );
  await Promise.all(
    [...masterDirs].map(async ([dir, machine]) => {
      masters.set(dir, await git.revParse(dir, MASTER, machine));
    }),
  );

  // Per distinct folder, not per session: several sessions in one folder share the answer.
  const folders = new Map(odi.map((one) => [one.session.cwd, one]));
  const decided = new Map<string, Decided>();
  const uncommitted = new Map<string, boolean>();
  await Promise.all(
    [...folders].map(async ([cwd, { session, head, common }]) => {
      const machine = session.machine ?? null;
      uncommitted.set(cwd, await git.hasUncommitted(cwd, machine));
      const key = `${head} ${prod} ${masters.get(common ?? cwd)}`;
      let known = cache.decided.get(cwd);
      if (known?.key !== key) {
        known = { key, ...(await decide(cwd, machine, head, prod, previousProd, state, now)) };
        cache.decided.set(cwd, known);
      }
      decided.set(cwd, known);
    }),
  );

  const rows: SessionDeploy[] = odi.map(({ session }) => {
    const known = decided.get(session.cwd);
    if (known === undefined) throw new Error(`No decision for ${session.cwd}`);
    return {
      id: session.id,
      title: session.title,
      cwd: session.cwd,
      sha: known.sha,
      subject: known.subject,
      state: known.state,
      pending: known.pending,
      uncommitted: uncommitted.get(session.cwd) ?? false,
    };
  });

  const commits: Commit[] = await git.commitsBetween(repoDir, prod, MASTER, repo.machine);
  // Only a session waiting for the deploy heads a group of undeployed commits.
  const owners: SessionOwn[] = rows
    .filter((row) => row.state === "waiting")
    .map((row) => ({ id: row.id, title: row.title, owned: row.pending.map(({ sha }) => sha) }));
  return {
    repoDir,
    repoMachine: repo.machine,
    prod,
    snapshot: {
      at: now,
      prodSha: prod,
      prodSince: state.prod.since,
      count: commits.length,
      groups: groupCommits(commits, owners),
      sessions: rows,
      compareUrl: compareUrl(config.repo, prod),
    },
  };
}
