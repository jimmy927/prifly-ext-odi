/**
 * `odi-snooze-until-deployed` runs in a session, the extension in the prifly
 * host: they meet in `queue/` in the extension's folder. Each request is a
 * file of its own, written whole and renamed into place, so neither needs a
 * lock; the extension reads and deletes them.
 */

import { mkdir, readdir, rename, rm } from "node:fs/promises";
import { join } from "node:path";

/**
 * A session asleep until `sha` is live, and `delayMs` longer: right after a
 * deploy there is usually nothing to see yet. `wakeAt` (epoch ms) is set by the
 * poll that sees the commit live, when a delay keeps it asleep a while more.
 */
export type Snooze = {
  sessionId: string;
  sha: string;
  message: string;
  delayMs: number;
  wakeAt?: number;
};

export const queueDir = (folder: string): string => join(folder, "queue");

/** A request or a saved snooze; one written before delays existed wakes at the deploy. */
export function parseSnooze(raw: unknown): Snooze | null {
  if (typeof raw !== "object" || raw === null) return null;
  const { sessionId, sha, message, delayMs, wakeAt } = raw as Record<string, unknown>;
  if (typeof sessionId !== "string" || typeof sha !== "string" || typeof message !== "string") {
    return null;
  }
  if (sessionId === "" || sha === "") return null;
  const delay = typeof delayMs === "number" && delayMs > 0 ? delayMs : 0;
  const parsed: Snooze = { sessionId, sha, message, delayMs: delay };
  if (typeof wakeAt === "number") parsed.wakeAt = wakeAt;
  return parsed;
}

export async function enqueue(folder: string, request: Snooze): Promise<void> {
  const dir = queueDir(folder);
  await mkdir(dir, { recursive: true });
  const name = `${Date.now()}-${crypto.randomUUID()}`;
  await Bun.write(join(dir, `${name}.tmp`), `${JSON.stringify(request, null, 2)}\n`);
  await rename(join(dir, `${name}.tmp`), join(dir, `${name}.json`));
}

/** Every queued request, oldest first, removed from the queue. A file that is not one is dropped. */
export async function drain(folder: string): Promise<Snooze[]> {
  const dir = queueDir(folder);
  let names: string[];
  try {
    names = (await readdir(dir)).filter((name) => name.endsWith(".json")).sort();
  } catch (caught) {
    if ((caught as NodeJS.ErrnoException).code === "ENOENT") return [];
    throw caught;
  }
  const out: Snooze[] = [];
  for (const name of names) {
    const path = join(dir, name);
    const parsed = parseSnooze(
      await Bun.file(path)
        .json()
        .catch(() => null),
    );
    if (parsed !== null) out.push(parsed);
    await rm(path);
  }
  return out;
}
