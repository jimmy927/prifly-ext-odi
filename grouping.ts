/** Which ODI session's branch the undeployed commits came from. */

export type Commit = { sha: string; author: string; subject: string; date: string };

/** A session and the commits its own branch made (see `git.ownCommits`). */
export type SessionOwn = { id: string; title: string; owned: string[] };

export type Group = { session: { id: string; title: string } | null; commits: Commit[] };

/**
 * Whether a merge commit's subject says it merged master (or main) into a
 * branch: git's `--no-edit` defaults for `git merge origin/master`, `git merge
 * master` and `git pull`, and prifly's own "Merge origin/master into …". A
 * merge of anything else (a writer's branch) is the session's own work.
 */
export function mergesMaster(subject: string): boolean {
  return (
    /^Merge remote-tracking branch '(origin\/)?(master|main)'/.test(subject) ||
    /^Merge branch '(master|main)'/.test(subject) ||
    /^Merge (origin\/)?(master|main) into /.test(subject)
  );
}

/**
 * A session gets the commits between prod and master that its own branch made.
 * A commit two sessions claim (one branched off the other's unlanded work) goes
 * to the first of them, in `sessions` order. Commits no session claims (master's
 * own, and the merges that brought master into a branch) go to the "no
 * session" group, last.
 */
export function groupCommits(commits: Commit[], sessions: SessionOwn[]): Group[] {
  const placed = new Set<string>();
  const groups: Group[] = [];
  for (const session of sessions) {
    const owned = new Set(session.owned);
    const own = commits.filter((commit) => owned.has(commit.sha) && !placed.has(commit.sha));
    for (const commit of own) placed.add(commit.sha);
    if (own.length > 0)
      groups.push({ session: { id: session.id, title: session.title }, commits: own });
  }
  const rest = commits.filter((commit) => !placed.has(commit.sha));
  if (rest.length > 0) groups.push({ session: null, commits: rest });
  return groups;
}
