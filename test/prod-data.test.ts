import { afterEach, describe, expect, test } from "bun:test";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import * as git from "../git";
import { activate } from "../index";
import type { Decoration, ExtensionApi, ExtensionSession } from "../prifly-api";
import { prodDataSessions } from "../prod-data";

type State = "starting" | "running" | "failed" | "stopped";
const session = (id: string, apps?: { id: string; state: State }[]): ExtensionSession => ({
  id,
  title: id,
  cwd: `/x/${id}`,
  state: "idle",
  ...(apps ? { apps } : {}),
});
const prod = (state: State) => [{ id: "odi-prod", state }];
const FEATURES = ["session-apps"];

describe("prodDataSessions", () => {
  test("running and starting get the chip", () => {
    const sessions = [session("a", prod("running")), session("b", prod("starting"))];
    expect(prodDataSessions(sessions, FEATURES)).toEqual(["a", "b"]);
  });

  test("stopped, failed, other apps, none and history-only do not", () => {
    const sessions = [
      session("a", prod("stopped")),
      session("b", prod("failed")),
      session("c", [{ id: "odi-dev", state: "running" }]),
      session("d", []),
      session("e"),
    ];
    expect(prodDataSessions(sessions, FEATURES)).toEqual([]);
  });

  test("nothing without the session-apps feature", () => {
    const sessions = [session("a", prod("running"))];
    expect(prodDataSessions(sessions, [])).toEqual([]);
    expect(prodDataSessions(sessions, undefined)).toEqual([]);
  });
});

describe("activate with session-apps", () => {
  const folders: string[] = [];
  afterEach(async () => {
    git.setRunner(null);
    for (const folder of folders.splice(0)) await rm(folder, { recursive: true, force: true });
  });

  test("onSessionApps re-shows with the chip on the session, and removes it", async () => {
    git.setRunner(async () => ({ code: 128, out: "", err: "fatal" }));
    const folder = await mkdtemp(join(tmpdir(), "odi-prod-data-"));
    folders.push(folder);
    let sessions = [session("s1", prod("running"))];
    let handler: ((s: ExtensionSession) => void) | undefined;
    const shown: Record<string, Decoration[]>[] = [];
    const api = {
      folder,
      features: FEATURES,
      sessions: () => sessions,
      log: () => undefined,
      flag: () => undefined,
      show: (by: Record<string, Decoration[]>) => void shown.push(by),
      onSessionApps: (fn: (s: ExtensionSession) => void) => {
        handler = fn;
      },
    } as unknown as ExtensionApi;
    const stop = await activate(api);
    expect(handler).toBeDefined();
    shown.length = 0;
    handler?.(sessions[0] as ExtensionSession);
    const chip = shown.at(-1)?.["s1"]?.find((d) => d.label === "Prod data");
    expect(chip?.tone).toBe("warning");
    sessions = [session("s1", prod("stopped"))];
    handler?.(sessions[0] as ExtensionSession);
    expect(shown.at(-1)?.["s1"] ?? []).toEqual([]);
    stop();
  });
});
