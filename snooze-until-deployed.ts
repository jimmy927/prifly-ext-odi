/**
 * `odi-snooze-until-deployed [sha]`: snooze this session until `sha` (default
 * HEAD) is live on prod. The request is queued in `queue/` (see `queue.ts`);
 * the extension snoozes the session, and wakes it with the default message.
 */

import { dirname } from "node:path";
import { DEFAULT_MESSAGE, short } from "./deploy";
import { enqueue } from "./queue";

const sessionId = process.env["CLAUDE_CODE_SESSION_ID"];
if (sessionId === undefined || sessionId === "") {
  console.error("No CLAUDE_CODE_SESSION_ID: run this inside a prifly session.");
  process.exit(1);
}

const resolved = Bun.spawnSync([
  "git",
  "rev-parse",
  "--verify",
  `${process.argv[2] ?? "HEAD"}^{commit}`,
]);
if (resolved.exitCode !== 0) {
  console.error(
    `Not a commit here: ${process.argv[2] ?? "HEAD"}\n${resolved.stderr.toString().trim()}`,
  );
  process.exit(1);
}
const sha = resolved.stdout.toString().trim();

await enqueue(dirname(import.meta.path), { sessionId, sha, message: DEFAULT_MESSAGE });
console.log(
  `Queued: this session is snoozed until ${short(sha)} is live on prod (within about a minute), and is woken with the check-prod message.`,
);
