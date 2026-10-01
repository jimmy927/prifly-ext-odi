/**
 * `odi-snooze-until-deployed [sha]`: snooze this session until `sha` (default
 * HEAD) is live on prod. The request is queued in `queue/` (see `queue.ts`);
 * the extension snoozes the session, and wakes it with the default message.
 */

import { dirname } from "node:path";
import { DEFAULT_MESSAGE, short } from "./deploy";
import { enqueue } from "./queue";
import { readState } from "./state";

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

// The reader's standing wake message, when they saved one; else the default.
const folder = dirname(import.meta.path);
const message = (await readState(folder)).wakeMessage ?? DEFAULT_MESSAGE;
await enqueue(folder, { sessionId, sha, message });
console.log(
  `Queued: this session is snoozed until ${short(sha)} is live on prod (within about a minute), and is woken with the check-prod message.`,
);
