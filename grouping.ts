/** Which ODI session's branch the undeployed commits came from. */

export type Commit = { sha: string; author: string; subject: string; date: string };

/** One first-parent step of master and every commit it brought in (a merge brings its branch). */
export type Introduced = { sha: string; commits: string[] };

export type SessionHead = { id: string; title: string; head: string };

export type Group = { session: { id: string; title: string } | null; commits: Commit[] };

/**
 * Did this step bring `head` in? A merge commit is not its own branch's tip: a
 * session that branched off a fresh merge has the merge as HEAD and made none of it.
 */
function brought(step: Introduced, head: string): boolean {
  return step.commits.includes(head) && !(head === step.sha && step.commits.length > 1);
}

/**
 * A session owns the commits of the step that brought its HEAD into master:
 * ODI merges with merge commits, so its tip is among what that merge brought.
 * Commits no session's tip is in go to the "no session" group, last.
 */
export function groupCommits(
  commits: Commit[],
  steps: Introduced[],
  sessions: SessionHead[],
): Group[] {
  const byId = new Map(commits.map((commit) => [commit.sha, commit]));
  const placed = new Set<string>();
  const groups: Group[] = [];
  for (const session of sessions) {
    const step = steps.find((entry) => brought(entry, session.head));
    if (step === undefined) continue;
    const own = step.commits.flatMap((sha) => byId.get(sha) ?? []);
    for (const commit of own) placed.add(commit.sha);
    if (own.length > 0)
      groups.push({ session: { id: session.id, title: session.title }, commits: own });
  }
  const rest = commits.filter((commit) => !placed.has(commit.sha));
  if (rest.length > 0) groups.push({ session: null, commits: rest });
  return groups;
}
