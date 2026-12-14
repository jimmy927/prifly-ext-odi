import { afterEach, describe, expect, test } from "bun:test";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { AFTER_DEPLOY, CUSTOM, delayByAction, delayByEntry, ENTRY_IDS } from "../deploy";
import * as git from "../git";
import { action, activate, snooze } from "../index";
import type { Decoration, ExtensionApi, SnoozeOption } from "../prifly-api";

/** The session's HEAD, on master, and the commit prod still runs. */
const HEAD = "c".repeat(40);
const PROD = "b".repeat(40);
const realFetch = globalThis.fetch;
const cleanups: (() => unknown)[] = [];

afterEach(async () => {
  for (const cleanup of cleanups.splice(0).reverse()) await cleanup();
  globalThis.fetch = realFetch;
  git.setRunner(null);
});

/**
 * What the fake git says, by how the command starts; anything else gets HEAD.
 * The branch committed HEAD itself, which is on master and not in prod.
 */
const ANSWERS: [string, string][] = [
  ["remote get-url", "git@github.com:artemisrec/odi.git"],
  ["symbolic-ref", "feature"],
  ["reflog", `${HEAD}\x1fcommit: mine`],
  ["log --topo-order", `${HEAD}\x1f${PROD}\x1fmine`],
  ["log --merges", ""],
  ["rev-list", ""],
];

/** The extension, activated on one session whose commit waits for a deploy. */
async function waiting(features: string[]) {
  globalThis.fetch = (async () =>
    new Response("", { headers: { "x-app-version": PROD } })) as unknown as typeof fetch;
  git.setRunner(async (_cwd, args) => {
    const line = args.join(" ");
    if (line.startsWith("merge-base --is-ancestor")) {
      return { code: args.at(-1) === PROD ? 1 : 0, out: "", err: "" };
    }
    if ((args[1] ?? "").includes("gh pr list")) return { code: 0, out: "[]", err: "" };
    const out = ANSWERS.find(([start]) => line.startsWith(start))?.[1] ?? HEAD;
    return { code: 0, out, err: "" };
  });

  const folder = await mkdtemp(join(tmpdir(), "odi-delay-"));
  cleanups.push(() => rm(folder, { recursive: true, force: true }));
  // A standing wake message, so no dialog is asked.
  await Bun.write(join(folder, "state.json"), JSON.stringify({ wakeMessage: "m" }));

  const snoozed: unknown[][] = [];
  const chips: Decoration[] = [];
  const options: SnoozeOption[][] = [];
  const ready = Promise.withResolvers<void>();
  const api = {
    folder,
    features,
    sessions: () => [{ id: "s1", title: "s1", cwd: folder, state: "idle" }],
    log: () => undefined,
    show: (bySession: Record<string, Decoration[]>) => {
      const chip = bySession["s1"]?.find((one) => one.key === "deploy:s1");
      if (chip !== undefined) chips.push(chip);
    },
    flag: () => undefined,
    snooze: (...args: unknown[]) => void snoozed.push(args),
    snoozeOptions: (bySession: Record<string, SnoozeOption[]>) => {
      options.push(bySession["s1"] ?? []);
      ready.resolve();
    },
  } as unknown as ExtensionApi;
  cleanups.push(await activate(api));
  await ready.promise;

  const saved = async () => (await Bun.file(join(folder, "state.json")).json()).snoozes;
  return { snoozed, saved, chip: () => chips.at(-1), options: () => options.at(-1) };
}

const THREE_HOURS = 3 * 3_600_000;
const request = (delayMs: number) => ({ sessionId: "s1", sha: HEAD, message: "m", delayMs });
const label = (wait: string) => ({ until: null, label: `Until ${wait} after cccccccc is live` });

describe("a Snooze times period after the deploy", () => {
  test("the manifest's Snooze entries are the ids, the middle one the template", async () => {
    const manifest = await Bun.file(join(import.meta.dir, "..", "prifly-extension.json")).json();
    const entries: { id: string; label: string; eachTime?: string }[] = manifest.snooze;
    expect(entries.map((entry) => entry.id)).toEqual([...ENTRY_IDS]);
    expect(entries.filter((entry) => entry.eachTime !== undefined)).toMatchObject([
      { id: AFTER_DEPLOY.entry, label: "5 min after deploy", eachTime: "{time} after deploy" },
    ]);
  });

  test("an entry or chip action id says its delay; anything else says none", () => {
    expect(delayByEntry("deployed")).toBe(0);
    expect(delayByAction("snooze")).toBe(0);
    expect(delayByEntry("deployed-after:5m")).toBe(300_000);
    expect(delayByEntry("deployed-after:3d")).toBe(3 * 86_400_000);
    expect(delayByAction("snooze-after:1h")).toBe(3_600_000);
    expect(delayByEntry("deployed-after")).toBe(300_000);
    expect(delayByAction("snooze-after")).toBe(300_000);
    for (const id of [
      CUSTOM.entry,
      "deployed-1h",
      "deployed:5m",
      "deployed-after:",
      "deployed-after:3",
      "deployed-after:morning",
      "deployed-after:61d",
      "snooze-after:5m",
    ])
      expect(delayByEntry(id)).toBeUndefined();
  });

  test("the Snooze submenu's entries are offered by their plain ids", async () => {
    const at = await waiting(["each-time"]);
    expect(at.options()?.map((one) => [one.id, one.enabled])).toEqual([
      ["deployed", true],
      ["deployed-after", true],
      ["deployed-custom", true],
    ]);
  });

  test("the submenu's period snoozes with that delay", async () => {
    const at = await waiting(["each-time"]);
    await snooze("deployed-after:3h", "s1");
    expect(at.snoozed).toEqual([["s1", label("3 h")]]);
    expect(await at.saved()).toEqual([request(THREE_HOURS)]);
  });

  test("the chip action's period does the same", async () => {
    const at = await waiting(["each-time"]);
    expect(at.chip()?.actions?.filter((one) => one.eachTime !== undefined)).toEqual([
      {
        id: "snooze-after",
        label: "Snooze until 5 min after deploy",
        eachTime: "Snooze until {time} after deploy",
        disabled: false,
      },
    ]);
    await action("deploy:s1", "snooze-after:3h");
    expect(at.snoozed).toEqual([["s1", label("3 h")]]);
    expect(await at.saved()).toEqual([request(THREE_HOURS)]);
  });

  test("without each-time the chip has no template and the bare ids mean 5 minutes", async () => {
    const at = await waiting([]);
    const actions = at.chip()?.actions ?? [];
    expect(actions.map((one) => one.id)).toContain("snooze-after");
    expect(actions.some((one) => "eachTime" in one)).toBe(false);
    await action("deploy:s1", "snooze-after");
    await snooze("deployed-after", "s1");
    expect(at.snoozed).toEqual([
      ["s1", label("5 min")],
      ["s1", label("5 min")],
    ]);
    expect(await at.saved()).toEqual([request(300_000)]);
  });
});
