/**
 * One poll: prod's commit, git, and what that says about each ODI session.
 * Everything it learns is returned as a `Snapshot`; the state it keeps (when a
 * commit was first seen live) is changed in place for the caller to save.
 */

import { type DeployState, deployState, sawDeploy } from "./deploy";
import * as git from "./git";
import { type Commit, type Group, groupCommits, type SessionHead } from "./grouping";
import type { ExtensionSession } from "./prifly-api";
import { prodSha } from "./prod";
import type { Config, State } from "./state";

export type SessionDeploy = {
  id: string;
  title: string;
  cwd: string;
  sha: string;
  subject: string;
  state: DeployState;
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

export function isOdiRemote(url: string | null, repo: string): boolean {
  return url !== null && new RegExp(`[:/]${repo}(\\.git)?/?$`).test(url);
}

/** The sessions whose cwd is a checkout of the repo, with the checkout's HEAD. */
export async function odiSessions(
  sessions: ExtensionSession[],
  repo: string,
): Promise<{ session: ExtensionSession; head: string }[]> {
  const found = await Promise.all(
    sessions.map(async (session) => {
      if (session.cwd === "" || !isOdiRemote(await git.originUrl(session.cwd), repo)) return [];
      return [{ session, head: await git.head(session.cwd) }];
    }),
  );
  return found.flat();
}

export const compareUrl = (repo: string, prod: string): string =>
  `https://github.com/${repo}/compare/${prod}...master`;

export const commitUrl = (repo: string, sha: string): string =>
  `https://github.com/${repo}/commit/${sha}`;

async function fetchAll(dirs: string[]): Promise<void> {
  await Promise.all([...new Set(dirs)].map((dir) => git.fetchMaster(dir)));
}

export async function poll(
  config: Config,
  state: State,
  sessions: ExtensionSession[],
  now: number,
): Promise<{ snapshot: Snapshot; repoDir: string; prod: string }> {
  const odi = await odiSessions(sessions, config.repo);
  const dirs = (await Promise.all(odi.map(({ session }) => git.commonDir(session.cwd)))).flatMap(
    (dir) => dir ?? [],
  );
  const repoDir = dirs[0] ?? state.repoDir;
  if (repoDir === "") throw new Error("No ODI session is open and no ODI checkout is remembered.");
  const prod = await prodSha(config.healthcheckUrl);
  const previousProd = state.prod?.sha ?? null;
  if (state.prod?.sha !== prod) {
    state.prod = { sha: prod, since: state.prod === null ? null : now };
  }
  await fetchAll([...dirs, repoDir]);

  const rows: SessionDeploy[] = [];
  for (const { session, head } of odi) {
    const onMaster = await git.isAncestor(session.cwd, head, MASTER);
    const inProd = await git.isAncestor(session.cwd, head, prod);
    const ownCommits = head !== (await git.forkPoint(session.cwd, MASTER));
    const decided = deployState(onMaster, inProd, ownCommits);
    if (decided === "live" && state.liveSince[head] === undefined) {
      const inPreviousProd =
        previousProd !== null && (await git.isAncestor(session.cwd, head, previousProd));
      if (sawDeploy(previousProd, prod, inPreviousProd)) state.liveSince[head] = now;
    }
    rows.push({
      id: session.id,
      title: session.title,
      cwd: session.cwd,
      sha: head,
      subject: await git.subject(session.cwd, head),
      state: decided,
      uncommitted: await git.hasUncommitted(session.cwd),
    });
  }

  const commits: Commit[] = await git.commitsBetween(repoDir, prod, MASTER);
  const steps = await git.stepsBetween(repoDir, prod, MASTER);
  const heads: SessionHead[] = rows
    .filter((row) => row.state === "waiting")
    .map((row) => ({ id: row.id, title: row.title, head: row.sha }));
  return {
    repoDir,
    prod,
    snapshot: {
      at: now,
      prodSha: prod,
      prodSince: state.prod.since,
      count: commits.length,
      groups: groupCommits(commits, steps, heads),
      sessions: rows,
      compareUrl: compareUrl(config.repo, prod),
    },
  };
}
