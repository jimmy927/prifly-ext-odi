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
