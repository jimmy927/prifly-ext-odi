import { afterEach, describe, expect, test } from "bun:test";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { queueAll } from "../ask-snooze";
import type { AskSnoozeAnswer, AskSnoozeSpec, ExtensionApi } from "../prifly-api";
import { parseState, type State } from "../state";

const SHA = "d".repeat(40);
const folders: string[] = [];

afterEach(async () => {
  for (const folder of folders.splice(0)) await rm(folder, { recursive: true, force: true });
});

const request = (sessionId: string) => ({
  sessionId,
  sha: SHA,
  message: "check {sha}",
  delayMs: 0,
});

async function world(
  askSnooze: ((sessionId: string, spec: AskSnoozeSpec) => Promise<AskSnoozeAnswer>) | undefined,
  features: string[] = ["ask-snooze"],
) {
  const folder = await mkdtemp(join(tmpdir(), "odi-ask-snooze-"));
  folders.push(folder);
  const snoozed: unknown[][] = [];
  const prompted: unknown[][] = [];
  const logged: string[] = [];
  const api = {
    folder,
    features,
    askSnooze,
    sessions: () => [],
    log: (event: string) => void logged.push(event),
    snooze: (...args: unknown[]) => void snoozed.push(args),
    prompt: async (...args: unknown[]) => {
      prompted.push(args);
      return { delivered: true };
    },
  } as unknown as ExtensionApi;
  const state: State = parseState({});
  return { at: { api, state }, snoozed, prompted, logged };
}

describe("a queued snooze request", () => {
  test("asks the reader instead of snoozing, and keeps the entry while the card is up", async () => {
    const asked: unknown[][] = [];
    const never = new Promise<AskSnoozeAnswer>(() => {});
    const { at, snoozed } = await world((...args) => {
      asked.push(args);
      return never;
    });
    void queueAll(at, [request("s1")]);
    await Promise.resolve();
    expect(snoozed).toHaveLength(0);
    expect(asked).toHaveLength(1);
    expect(asked[0]?.[0]).toBe("s1");
    expect(asked[0]?.[1]).toEqual({ label: "Until dddddddd is live" });
    expect(at.state.snoozes.map((entry) => entry.sessionId)).toEqual(["s1"]);
  });

  test("a yes keeps the entry and says nothing to the session", async () => {
    const { at, prompted, snoozed } = await world(async () => ({
      ok: true,
      until: Date.now() + 1000,
      edited: false,
    }));
    await queueAll(at, [request("s1")]);
    expect(at.state.snoozes).toHaveLength(1);
    expect(prompted).toHaveLength(0);
    expect(snoozed).toHaveLength(0);
  });

  test("a no drops the entry and tells the session it will not be woken", async () => {
    const { at, prompted } = await world(async () => ({ ok: false, reason: "cancelled" }));
    await queueAll(at, [request("s1")]);
    expect(at.state.snoozes).toHaveLength(0);
    expect(prompted).toHaveLength(1);
    expect(prompted[0]?.[0]).toBe("s1");
    expect(String(prompted[0]?.[1])).toContain("declined");
    expect(String(prompted[0]?.[1])).toContain("not be woken");
  });

  test("the reader's note reaches the session", async () => {
    const { at, prompted } = await world(async () => ({ ok: false, reason: "not now" }));
    await queueAll(at, [request("s1")]);
    expect(String(prompted[0]?.[1])).toContain("not now");
  });

  test("replaced or gone drops nothing and says nothing", async () => {
    for (const reason of ["replaced", "gone"]) {
      const { at, prompted } = await world(async () => ({ ok: false, reason }));
      await queueAll(at, [request("s1")]);
      expect(at.state.snoozes).toHaveLength(1);
      expect(prompted).toHaveLength(0);
    }
  });

  test("a no on a card a newer request replaced leaves the newer entry and says nothing", async () => {
    let first: (answer: AskSnoozeAnswer) => void = () => {};
    let calls = 0;
    const { at, prompted } = await world(() => {
      calls += 1;
      if (calls === 1) return new Promise<AskSnoozeAnswer>((resolve) => (first = resolve));
      return new Promise<AskSnoozeAnswer>(() => {});
    });
    const firstDone = queueAll(at, [request("s1")]);
    void queueAll(at, [{ ...request("s1"), message: "second" }]);
    first({ ok: false, reason: "cancelled" });
    await firstDone;
    expect(at.state.snoozes.map((entry) => entry.message)).toEqual(["second"]);
    expect(prompted).toHaveLength(0);
  });

  test("a late yes does not clear the snooze a newer entry set", async () => {
    let first: (answer: AskSnoozeAnswer) => void = () => {};
    const { at, snoozed } = await world(
      () => new Promise<AskSnoozeAnswer>((resolve) => (first = resolve)),
    );
    const done = queueAll(at, [request("s1")]);
    at.state.snoozes = [{ ...request("s1"), message: "from the chip" }];
    first({ ok: true, until: Date.now() + 1000, edited: false });
    await done;
    expect(snoozed).toHaveLength(0);
    expect(at.state.snoozes).toHaveLength(1);
  });

  test("a late yes clears the snooze when no entry is left for the session", async () => {
    let first: (answer: AskSnoozeAnswer) => void = () => {};
    const { at, snoozed } = await world(
      () => new Promise<AskSnoozeAnswer>((resolve) => (first = resolve)),
    );
    const done = queueAll(at, [request("s1")]);
    at.state.snoozes = [];
    first({ ok: true, until: Date.now() + 1000, edited: false });
    await done;
    expect(snoozed).toEqual([["s1", null]]);
  });

  test("a request whose ask throws does not lose the others", async () => {
    const asked: string[] = [];
    const { at, logged } = await world(async (sessionId) => {
      asked.push(sessionId);
      if (sessionId === "s1") throw new Error("boom");
      return { ok: true, until: Date.now() + 1000, edited: false };
    });
    await queueAll(at, [request("s1"), request("s2")]);
    expect(asked).toEqual(["s1", "s2"]);
    expect(logged).toContain("ask_snooze_failed");
    expect(at.state.snoozes.map((entry) => entry.sessionId).sort()).toEqual(["s1", "s2"]);
  });

  test("a prifly without ask-snooze still snoozes, and a throw there breaks nothing", async () => {
    const { at, snoozed } = await world(undefined, []);
    await queueAll(at, [request("s1")]);
    expect(snoozed).toEqual([["s1", { until: null, label: "Until dddddddd is live" }]]);

    const folder = await mkdtemp(join(tmpdir(), "odi-ask-snooze-"));
    folders.push(folder);
    const logged: string[] = [];
    const api = {
      folder,
      sessions: () => [],
      log: (event: string) => void logged.push(event),
      snooze: () => {
        throw new Error("refused");
      },
    } as unknown as ExtensionApi;
    const state = parseState({});
    await queueAll({ api, state }, [request("s1"), request("s2")]);
    expect(state.snoozes).toHaveLength(2);
    expect(logged).toEqual(["snooze_failed", "snooze_failed"]);
  });
});
