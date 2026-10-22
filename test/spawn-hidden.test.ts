import { afterEach, expect, test } from "bun:test";
import { head, setRunner } from "../git";
import { openBrowser } from "../open-browser";

// The host runs detached with no console on Windows, so a child started
// without windowsHide opens a visible terminal window.

const realSpawn = Bun.spawn;

afterEach(() => {
  Bun.spawn = realSpawn;
  setRunner(null);
});

/** Replaces Bun.spawn with one that records its options and exits 0 with no output. */
function recordSpawn(): { options: Record<string, unknown>[] } {
  const seen: { options: Record<string, unknown>[] } = { options: [] };
  Bun.spawn = ((_cmd: unknown, options: Record<string, unknown>) => {
    seen.options.push(options);
    return {
      stdout: new Response("").body,
      stderr: new Response("").body,
      exited: Promise.resolve(0),
    };
  }) as unknown as typeof Bun.spawn;
  return seen;
}

test("git is spawned with windowsHide", async () => {
  setRunner(null);
  const seen = recordSpawn();
  await head(".");
  expect(seen.options).toHaveLength(1);
  expect(seen.options[0]?.["windowsHide"]).toBe(true);
});

test("the browser opener is spawned with windowsHide", async () => {
  const seen = recordSpawn();
  await openBrowser("https://example.com/?a=1&b=2");
  expect(seen.options.length).toBeGreaterThan(0);
  for (const options of seen.options) expect(options["windowsHide"]).toBe(true);
});
