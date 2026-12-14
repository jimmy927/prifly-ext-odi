/**
 * The Staging chip's `gh` calls, run on the checkout's machine. Each is given
 * `--repo`, so any checkout folder of that machine will do to run it in.
 */

import * as git from "./git";
import { LABEL, type Pr, parsePrList } from "./staging";

const FIND_SCRIPT =
  'gh pr list --repo "$1" --head "$2" --state open --json number,url,headRefOid,isCrossRepository,labels --limit 30';
const EDIT_SCRIPT = 'gh pr edit "$1" --repo "$2" "$3" "$4"';

export type Ran = { code: number; out: string; err: string };

/** What a failed gh said, whole: it names the cause (not logged in, no permission). */
export function failure(ran: Ran): string {
  return ran.err.trim() || ran.out.trim() || `gh exited ${ran.code}`;
}

/** The open PR of a branch; null when there is none. Throws gh's first line. */
export async function findPr(
  repo: string,
  branch: string,
  cwd: string,
  machine: string | null,
): Promise<Pr | null> {
  const ran = await git.shell(cwd, FIND_SCRIPT, [repo, branch], machine);
  if (ran.code !== 0) throw new Error(failure(ran).split("\n")[0]);
  return parsePrList(ran.out);
}

/** Add or remove the `staging` label. Throws gh's whole message. */
export async function setLabel(
  repo: string,
  number: number,
  add: boolean,
  cwd: string,
  machine: string | null,
): Promise<void> {
  const flag = add ? "--add-label" : "--remove-label";
  const ran = await git.shell(cwd, EDIT_SCRIPT, [String(number), repo, flag, LABEL], machine);
  if (ran.code !== 0) throw new Error(failure(ran));
}
