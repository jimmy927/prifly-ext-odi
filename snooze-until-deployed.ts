/**
 * `odi-snooze-until-deployed [sha] [--after <wait>]`: snooze this session
 * until `sha` (default: the newest commit the branch made itself, else HEAD)
 * is live on prod, and `--after` longer (default 0):
 * days (`2`, `1.5`) or a wait with a unit (`3d`, `12h`, `5m`; see `parseWait`).
 * The request is queued in `queue/` (see `queue.ts`); the extension snoozes
 * the session, and wakes it with the default message.
 */

import { dirname } from "node:path";
import { DEFAULT_MESSAGE, parseWait, snoozeLabel } from "./deploy";
import * as git from "./git";
import { landedVerdict } from "./landed";
import { enqueue } from "./queue";
import { readState } from "./state";

const sessionId = process.env["CLAUDE_CODE_SESSION_ID"];
if (sessionId === undefined || sessionId === "") {
  console.error("No CLAUDE_CODE_SESSION_ID: run this inside a prifly session.");
  process.exit(1);
}

const args = process.argv.slice(2);
const flag = args.indexOf("--after");
const delayMs = flag === -1 ? 0 : parseWait(args[flag + 1] ?? "");
if (delayMs === null) {
  console.error(
    "--after takes days (2, 1.5) or a wait with a unit (3d, 12h, 90m), at most 60 days",
  );
  process.exit(1);
}
if (flag !== -1) args.splice(flag, 2);
const explicit = args[0] !== undefined;
const ref = args[0] ?? "HEAD";

const cwd = process.cwd();
let sha: string;
try {
  sha = await git.revParse(cwd, `${ref}^{commit}`);
} catch (error) {
  console.error(`Not a commit here: ${ref}\n${error instanceof Error ? error.message : error}`);
  process.exit(1);
}

// Only work on origin's default branch can be deployed; a wait on the reader is no snooze.
const branch = await git.defaultBranch(cwd);
let fetchError: string | null = null;
let isAncestor = false;
if (branch !== null) {
  try {
    await git.fetchBranch(cwd, branch);
    if (!explicit) {
      // The branch's own commit, as the chip has it: HEAD may be a merge of master on top.
      const master = `origin/${branch}`;
      sha = (await git.ownWork(cwd, sha, master, master)).sha ?? sha;
    }
    isAncestor = await git.isAncestor(cwd, sha, `origin/${branch}`);
  } catch (error) {
    fetchError = error instanceof Error ? error.message : String(error);
  }
}
const verdict = landedVerdict({
  sha,
  branch,
  fetchError,
  isAncestor,
  dirty: explicit ? [] : await git.trackedChanges(cwd),
  explicit,
});
if (!verdict.ok) {
  console.error(verdict.text);
  process.exit(1);
}

// The reader's standing wake message, when they saved one; else the default.
const folder = dirname(import.meta.path);
const message = (await readState(folder)).wakeMessage ?? DEFAULT_MESSAGE;
await enqueue(folder, { sessionId, sha, message, delayMs });
const until = snoozeLabel(sha, delayMs).replace("Until", "until");
console.log(
  `Queued: this session is snoozed ${until} on prod (the deploy is seen within about a minute), and is woken with the check-prod message.`,
);
