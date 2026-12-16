/** Start staging before there is a pull request: the queue. */

import { afterEach, describe, expect, test } from "bun:test";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import * as git from "../git";
import type { Decoration } from "../prifly-api";
import { QUEUE_MAX_MS, type QueueState } from "../staging-queue";
import { parseState, readState, writeState } from "../state";
import { calls, fake, gate, rows, setup } from "./staging-fake";

const WAIT = { alternative: "wait" };
const PR = () => ({ labels: [] as string[], fork: false });
const LABELLED = ["edit 5 artemisrec/odi --add-label staging"];

const enabled = (chip: Decoration) =>
  (chip.actions ?? []).filter((one) => one.disabled !== true).map((one) => one.id);

const disposals: (() => void)[] = [];
afterEach(() => {
  for (const dispose of disposals.splice(0)) dispose();
  git.setRunner(null);
});

/** A reader with `feature` queued by a click. */
async function queued(of = fake()) {
  const made = setup(of, { answer: WAIT });
  await made.staging.refresh(rows);
  await made.staging.action("staging:s1", "staging-start");
  return made;
}

describe("the staging queue", () => {
  test("no PR: Start is enabled with no confirm text of its own, Open PR is there but disabled", async () => {
    const { staging } = setup(fake(), {});
    disposals.push(staging.dispose.bind(staging));
    await staging.refresh(rows);
    const chip = staging.chip("s1");
    expect(chip.details[0]).toBe("No pull request for branch feature yet");
    expect(chip.actions?.map((one) => one.id)).toEqual([
      "staging-start",
      "staging-snooze",
      "staging-stop",
      "staging-pr",
    ]);
    expect(enabled(chip)).toEqual(["staging-start"]);
    expect(chip.actions?.[0]?.confirm).toBe("");
  });

  test("queue, then the PR appears: exactly one label call, and the chip is starting", async () => {
    const of = fake();
    const { staging, clock, state, saved, logs } = await queued(of);
    disposals.push(staging.dispose.bind(staging));
    const chip = staging.chip("s1");
    expect(chip.label).toBe("Staging queued");
    expect(chip.details).toContain("Waits for a PR on branch feature");
    expect(enabled(chip)).toEqual(["staging-stop"]);
    expect(saved).toEqual(["feature"]);
    of.pr = PR();
    clock.t += 30_000;
    await Bun.sleep(70);
    clock.t += 30_000;
    await staging.refresh(rows);
    expect(calls(of, "edit")).toEqual(LABELLED);
    expect(staging.chip("s1").label).toBe("Staging starting…");
    expect(state.stagingQueue).toEqual([]);
    expect(saved.at(-1)).toBe("");
    expect(logs).toContain("staging_toggled");
    expect(calls(of, "create")).toEqual([]);
  });

  test("a branch without a PR that is not queued keeps the 5 minute TTL", async () => {
    const of = fake();
    const { staging, clock } = setup(of, {});
    disposals.push(staging.dispose.bind(staging));
    await staging.refresh(rows);
    clock.t += 4 * 60_000;
    await staging.refresh(rows);
    await Bun.sleep(60);
    expect(calls(of, "list").length).toBe(1);
  });

  test("Stop cancels the queue, saved at once; the PR that comes later is not labelled", async () => {
    const of = fake();
    const { staging, clock, state, saved } = await queued(of);
    disposals.push(staging.dispose.bind(staging));
    await staging.action("staging:s1", "staging-stop");
    expect(state.stagingQueue).toEqual([]);
    expect(saved.at(-1)).toBe("");
    of.pr = PR();
    clock.t += 6 * 60_000;
    await staging.refresh(rows);
    expect(calls(of, "edit")).toEqual([]);
    expect(staging.chip("s1").label).toBe("Staging off");
  });

  test("cancel while a look is in flight: nothing is labelled afterwards", async () => {
    const of = fake();
    const { staging, clock } = await queued(of);
    disposals.push(staging.dispose.bind(staging));
    of.pr = PR();
    const held = gate();
    of.listGate = held.promise;
    clock.t += 30_000;
    const look = staging.refresh(rows);
    await Bun.sleep(5);
    await staging.action("staging:s1", "staging-stop");
    held.open();
    await look;
    expect(calls(of, "edit")).toEqual([]);
  });
});

describe("a queue that is cancelled, fails or restarts", () => {
  test("cancel while the label is being added: it is taken off again", async () => {
    const of = fake();
    const { staging, clock, state } = await queued(of);
    disposals.push(staging.dispose.bind(staging));
    of.pr = PR();
    const held = gate();
    of.editGate = held.promise;
    clock.t += 30_000;
    const look = staging.refresh(rows);
    await Bun.sleep(10);
    const stop = staging.action("staging:s1", "staging-stop");
    held.open();
    await Promise.all([look, stop]);
    expect(calls(of, "edit")).toEqual([
      ...LABELLED,
      "edit 5 artemisrec/odi --remove-label staging",
    ]);
    expect(state.stagingQueue).toEqual([]);
  });

  test("gh failing keeps the queue with the error, retries at the failed TTL, then labels", async () => {
    const of = fake();
    const { staging, clock, state } = await queued(of);
    disposals.push(staging.dispose.bind(staging));
    of.listFails = "gh: not logged in";
    clock.t += 30_000;
    await staging.refresh(rows);
    const chip = staging.chip("s1");
    expect([chip.label, chip.details[0]]).toEqual(["Staging queued", "gh: not logged in"]);
    expect(enabled(chip)).toEqual(["staging-stop"]);
    const tries = calls(of, "list").length;
    clock.t += 30_000;
    await Bun.sleep(60);
    expect(calls(of, "list").length).toBe(tries);
    of.listFails = null;
    of.pr = PR();
    of.editFails = "HTTP 403";
    clock.t += 30_000;
    await staging.refresh(rows);
    expect(staging.chip("s1").details[0]).toBe("HTTP 403");
    expect(enabled(staging.chip("s1"))).toEqual(["staging-stop", "staging-pr"]);
    expect(state.stagingQueue.length).toBe(1);
    of.editFails = null;
    clock.t += 60_000;
    await staging.refresh(rows);
    expect(state.stagingQueue).toEqual([]);
    expect(staging.chip("s1").label).toBe("Staging starting…");
  });

  test("a restart: the saved queue is looked for by the timer, with no session loaded", async () => {
    const of = fake();
    const before = await queued(of);
    before.staging.dispose();
    const loaded = parseState(JSON.parse(JSON.stringify(before.state)));
    expect(loaded.stagingQueue).toEqual(before.state.stagingQueue);
    of.pr = PR();
    const after = setup(of, { state: loaded });
    disposals.push(after.staging.dispose.bind(after.staging));
    await after.staging.refresh([]);
    await Bun.sleep(70);
    expect(calls(of, "edit")).toEqual(LABELLED);
    expect(loaded.stagingQueue).toEqual([]);
  });

  test("a deleted worktree falls back to the remembered checkout", async () => {
    const of = fake();
    const { staging, clock } = await queued(of);
    disposals.push(staging.dispose.bind(staging));
    of.gone = ["/w"];
    of.pr = PR();
    clock.t += 30_000;
    await Bun.sleep(70);
    expect(of.calls.at(-1)).toEqual({ line: LABELLED[0] ?? "", cwd: "/odi" });
  });
});

describe("how a queue ends", () => {
  test("a PR already labelled just clears the queue", async () => {
    const of = fake();
    const { staging, clock, state } = await queued(of);
    disposals.push(staging.dispose.bind(staging));
    of.pr = { labels: ["staging"], fork: false };
    clock.t += 30_000;
    await staging.refresh(rows);
    expect(state.stagingQueue).toEqual([]);
    expect(calls(of, "edit")).toEqual([]);
    expect(staging.chip("s1").label).toBe("Staging starting…");
  });

  test("a fork's PR clears the queue and the chip says why it cannot", async () => {
    const of = fake();
    const { staging, clock, state } = await queued(of);
    disposals.push(staging.dispose.bind(staging));
    of.pr = { labels: [], fork: true };
    clock.t += 30_000;
    await staging.refresh(rows);
    expect(state.stagingQueue).toEqual([]);
    expect(staging.chip("s1").details).toContain("A PR from a fork cannot get staging");
    expect(calls(of, "edit")).toEqual([]);
  });

  for (const [branch, reason] of [
    ["master", "master has no pull request of its own"],
    ["main", "main has no pull request of its own"],
    [null, "detached HEAD"],
  ] as const) {
    test(`${branch ?? "a detached HEAD"} cannot queue`, async () => {
      const of = fake({ branch });
      const { staging, state, cards } = setup(of, { answer: WAIT });
      disposals.push(staging.dispose.bind(staging));
      await staging.refresh(rows);
      expect(staging.chip("s1").details[0]).toContain(reason);
      expect(enabled(staging.chip("s1"))).toEqual([]);
      await expect(staging.action("staging:s1", "staging-start")).rejects.toThrow(reason);
      expect([state.stagingQueue, cards, of.calls]).toEqual([[], [], []]);
    });
  }

  test("two sessions on one branch: one card, one queue entry, one label call", async () => {
    const of = fake();
    const two = [...rows, { id: "s2", cwd: "/w2", machine: null }];
    const { staging, clock, state, cards } = setup(of, { answer: WAIT });
    disposals.push(staging.dispose.bind(staging));
    await staging.refresh(two);
    await Promise.all([
      staging.action("staging:s1", "staging-start"),
      staging.action("staging:s2", "staging-start"),
    ]);
    expect([cards.length, state.stagingQueue.length]).toEqual([1, 1]);
    expect(staging.chip("s2").label).toBe("Staging queued");
    of.pr = PR();
    clock.t += 30_000;
    // The timer, both sessions' refresh and a click, together.
    await Promise.all([
      staging.refresh(two),
      staging.action("staging:s2", "staging-start"),
      Bun.sleep(60),
    ]);
    expect(calls(of, "edit")).toEqual(LABELLED);
  });

  test("a queue without a PR ends after 7 days", async () => {
    const of = fake();
    const { staging, clock, state, saved } = await queued(of);
    disposals.push(staging.dispose.bind(staging));
    clock.t += QUEUE_MAX_MS - 1;
    await staging.refresh(rows);
    expect(state.stagingQueue.length).toBe(1);
    clock.t += 30_000;
    await staging.refresh(rows);
    expect(state.stagingQueue).toEqual([]);
    expect(saved.at(-1)).toBe("");
  });

  test("writes asked for together do not collide, and the last state is on disk", async () => {
    const folder = await mkdtemp(join(tmpdir(), "odi-state-"));
    const state = parseState({});
    const writes: Promise<void>[] = [];
    for (let i = 0; i < 20; i++) {
      state.stagingQueue = [{ repo: "r", branch: `b${i}`, cwd: "/w", machine: null, queuedAt: i }];
      writes.push(writeState(folder, state));
    }
    await Promise.all(writes);
    const read: QueueState = await readState(folder);
    expect(read.stagingQueue[0]?.branch).toBe("b19");
    await rm(folder, { recursive: true, force: true });
  });
});
