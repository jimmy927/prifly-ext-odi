import { type FSWatcher, watch } from "node:fs";
import { join } from "node:path";

/**
 * Calls `changed` once a burst of local branch moves in the git dir `repoDir`
 * has settled: a commit writes its branch's reflog, and a land writes several
 * (the merge down, then local master). The poll's own fetch only moves
 * `refs/remotes`, so it never sets this off. Without a `logs/refs/heads`
 * (a checkout that has never committed) there is nothing to watch, and the
 * timer alone polls.
 */
export function watchBranches(repoDir: string, changed: () => void, settleMs = 2000): () => void {
  let timer: ReturnType<typeof setTimeout> | undefined;
  let watcher: FSWatcher;
  try {
    watcher = watch(join(repoDir, "logs", "refs", "heads"), { recursive: true }, () => {
      clearTimeout(timer);
      timer = setTimeout(changed, settleMs);
    });
  } catch (caught) {
    if ((caught as NodeJS.ErrnoException).code === "ENOENT") return () => undefined;
    throw caught;
  }
  return () => {
    clearTimeout(timer);
    watcher.close();
  };
}

/**
 * `watchBranches` for the poll's checkout: nothing for none (`""`) or one on
 * another machine, which this host's file watcher cannot see; the timer poll
 * covers it.
 */
export function watchCheckout(
  repoDir: string,
  machine: string | null,
  changed: () => void,
  settleMs?: number,
): () => void {
  if (repoDir === "" || machine !== null) return () => undefined;
  return watchBranches(repoDir, changed, settleMs);
}
