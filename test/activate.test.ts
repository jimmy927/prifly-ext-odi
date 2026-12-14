import { afterEach, describe, expect, test } from "bun:test";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import * as git from "../git";
import { activate } from "../index";
import type { ExtensionApi } from "../prifly-api";

const SHA = "c".repeat(40);
const folders: string[] = [];

afterEach(async () => {
  git.setRunner(null);
  for (const folder of folders.splice(0)) await rm(folder, { recursive: true, force: true });
});

async function fakeApi(logged: [string, unknown][]): Promise<ExtensionApi> {
  const folder = await mkdtemp(join(tmpdir(), "odi-activate-"));
  folders.push(folder);
  return {
    folder,
    sessions: () => [],
    log: (event: string, data?: unknown) => void logged.push([event, data]),
  } as unknown as ExtensionApi;
}

describe("activate", () => {
  test("logs the commit of its own source and whether it is dirty", async () => {
    const cwds: string[] = [];
    git.setRunner(async (cwd, args) => {
      cwds.push(cwd);
      return { code: 0, out: args[0] === "rev-parse" ? SHA : " M index.ts", err: "" };
    });
    const logged: [string, unknown][] = [];
    const stop = await activate(await fakeApi(logged));
    stop();
    expect(logged.find(([event]) => event === "activated")?.[1]).toEqual({
      sha: SHA,
      dirty: true,
    });
    expect(cwds[0]).toBe(join(import.meta.dir, ".."));
  });

  test("the Staging chip is read even when the deploy step after the poll throws", async () => {
    const realFetch = globalThis.fetch;
    globalThis.fetch = (async () =>
      new Response("", { headers: { "x-app-version": SHA } })) as unknown as typeof fetch;
    git.setRunner(async (_cwd, args) => {
      const line = args.join(" ");
      if (line.startsWith("remote get-url")) {
        return { code: 0, out: "git@github.com:artemisrec/odi.git", err: "" };
      }
      if (line.startsWith("symbolic-ref")) return { code: 0, out: "feature", err: "" };
      if ((args[1] ?? "").includes("gh pr list")) return { code: 0, out: "[]", err: "" };
      return { code: 0, out: SHA, err: "" };
    });
    const logged: [string, unknown][] = [];
    const api = await fakeApi(logged);
    // A snooze whose commit is live and whose wake message cannot be delivered: wake() throws.
    const snooze = { sessionId: "s1", sha: SHA, message: "m", delayMs: 0 };
    await Bun.write(join(api.folder, "state.json"), JSON.stringify({ snoozes: [snooze] }));
    const shown: Record<string, { label: string; details: string[] }[]>[] = [];
    Object.assign(api, {
      sessions: () => [{ id: "s1", title: "s1", cwd: api.folder, state: "idle" }],
      prompt: async () => {
        throw new Error("no prompt");
      },
      show: (bySession: Record<string, { label: string; details: string[] }[]>) =>
        void shown.push(bySession),
      flag: () => undefined,
      snooze: () => undefined,
      snoozeOptions: () => undefined,
    });
    const stop = await activate(api);
    await Bun.sleep(100);
    stop();
    globalThis.fetch = realFetch;
    expect(logged.some(([event]) => event === "poll_failed")).toBe(true);
    const staging = shown.flatMap((one) =>
      (one["s1"] ?? []).filter((chip) => chip.label === "Staging"),
    );
    // A finished read (gh answered no PR), not the "Reading the pull request…" placeholder.
    expect(
      staging.some((chip) => chip.details[0] === "No pull request for branch feature yet"),
    ).toBe(true);
  });

  test("still activates when git fails", async () => {
    git.setRunner(async () => ({ code: 128, out: "", err: "fatal: not a git repository" }));
    const logged: [string, unknown][] = [];
    const stop = await activate(await fakeApi(logged));
    stop();
    expect(logged.find(([event]) => event === "activated")?.[1]).toEqual({
      sha: null,
      dirty: false,
    });
  });
});
