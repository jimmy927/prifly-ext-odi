/** Start staging before there is a pull request: offering to create it. */

import { afterEach, describe, expect, test } from "bun:test";
import * as git from "../git";
import { type Answer, calls, type Fake, fake, gate, rows, setup } from "./staging-fake";

const LABELLED = ["edit 5 artemisrec/odi --add-label staging"];
const PUSHED = ["push -u origin HEAD:refs/heads/feature"];

const disposals: (() => void)[] = [];
afterEach(() => {
  for (const dispose of disposals.splice(0)) dispose();
  git.setRunner(null);
});

/** A reader that has read `feature`, and the click on Start. */
async function ready(of: Fake, options: Parameters<typeof setup>[1] = { answer: true }) {
  const made = setup(of, options);
  disposals.push(made.staging.dispose.bind(made.staging));
  await made.staging.refresh(rows);
  const start = () => made.staging.action("staging:s1", "staging-start");
  return { ...made, start };
}

const nothingMade = (of: Fake) =>
  expect([calls(of, "push"), calls(of, "create")]).toEqual([[], []]);

describe("Start with no PR: the card", () => {
  test("Create: the card shows what goes out, then push, create and one label", async () => {
    const of = fake({ dirty: true });
    const { start, cards, state, staging } = await ready(of);
    const said = await start();
    expect(said).toBe('Created the PR for feature and added the label "staging".');
    expect(cards.length).toBe(1);
    expect(cards[0]?.sessionId).toBe("s1");
    expect(cards[0]?.summary).toBe("There is no PR for feature. Create one and start staging?");
    for (const part of [
      "Branch: feature",
      "Base: master",
      "Title: Add the thing",
      "Commits: 1 beyond master",
      "CI starts",
      "Uncommitted changes in this checkout will not be in the PR.",
    ]) {
      expect(cards[0]?.content).toContain(part);
    }
    expect(cards[0]?.alternatives?.map((one) => one.label)).toEqual(["Wait for a PR"]);
    expect(calls(of, "push")).toEqual(PUSHED);
    expect(calls(of, "create")).toEqual(["create artemisrec/odi feature master Add the thing "]);
    expect(calls(of, "edit")).toEqual(LABELLED);
    expect(state.stagingQueue).toEqual([]);
    expect(staging.chip("s1").label).toBe("Staging starting…");
  });

  test("Wait: only queued", async () => {
    const of = fake();
    const { start, state } = await ready(of, { answer: { alternative: "wait" } });
    expect(await start()).toContain("Staging queued");
    expect(state.stagingQueue.map((one) => one.branch)).toEqual(["feature"]);
    nothingMade(of);
  });

  test("Cancel: nothing created, nothing queued", async () => {
    const of = fake();
    const { start, state, cards } = await ready(of, { answer: false });
    expect(await start()).toBe("Nothing was created or queued.");
    expect([cards.length, state.stagingQueue]).toEqual([1, []]);
    nothingMade(of);
  });

  test("a PR opened while the card was up is labelled, not created", async () => {
    const of = fake();
    const { start } = await ready(of, {
      answer: async () => {
        of.pr = { labels: [], fork: false };
        return true;
      },
    });
    await start();
    nothingMade(of);
    expect(calls(of, "edit")).toEqual(LABELLED);
  });

  test("a PR being created: a second click queues without asking, one card, one label", async () => {
    const of = fake();
    const held = gate();
    of.pushGate = held.promise;
    const { start, cards, staging } = await ready(of);
    const first = start();
    await Bun.sleep(10);
    expect(staging.chip("s1").label).toBe("Staging creating PR…");
    expect(await start()).toBe("A PR for feature is being created: staging is queued.");
    expect(staging.chip("s1").label).toBe("Staging queued");
    held.open();
    await first;
    expect([cards.length, calls(of, "create").length]).toEqual([1, 1]);
    expect(calls(of, "edit")).toEqual(LABELLED);
  });

  test("Stop while the PR is being created: the PR is made, nothing is queued or labelled", async () => {
    const of = fake();
    const held = gate();
    of.pushGate = held.promise;
    const { start, state, staging } = await ready(of);
    const first = start();
    await Bun.sleep(10);
    await start();
    await staging.action("staging:s1", "staging-stop");
    held.open();
    expect(await first).toContain("Staging was cancelled");
    expect([state.stagingQueue, calls(of, "edit")]).toEqual([[], []]);
  });
});

describe("Start with no PR: what cannot be created", () => {
  test("no commits beyond master: said, no card, not queued", async () => {
    const of = fake({ commits: [] });
    const { start, cards, state } = await ready(of);
    expect(await start()).toContain("no commits beyond master");
    expect([cards, state.stagingQueue]).toEqual([[], []]);
    nothingMade(of);
  });

  test("push failing: git's message, no create, nothing queued", async () => {
    const of = fake({ pushFails: "! [rejected] non-fast-forward" });
    const { start, state } = await ready(of);
    await expect(start()).rejects.toThrow("non-fast-forward");
    expect([calls(of, "create"), state.stagingQueue]).toEqual([[], []]);
  });

  test("create failing: gh's message, nothing queued", async () => {
    const of = fake({ createFails: { code: 1, out: "", err: "HTTP 422: validation failed" } });
    const { start, state } = await ready(of);
    await expect(start()).rejects.toThrow("HTTP 422");
    expect(state.stagingQueue).toEqual([]);
  });

  test("create failing but the PR is there: labelled", async () => {
    const of = fake({
      createFails: { code: 1, out: "", err: "connection reset" },
      createMakesPr: true,
    });
    const { start } = await ready(of);
    await start();
    expect(calls(of, "edit")).toEqual(LABELLED);
  });

  test("create timing out: the PR may exist, so it stays queued and says so", async () => {
    const of = fake({ createFails: { code: 124, out: "", err: "timed out after 60 s" } });
    const { start, state } = await ready(of);
    await expect(start()).rejects.toThrow("may exist");
    expect(state.stagingQueue.length).toBe(1);
  });

  test("a prifly without alternatives: a dialog, and only a ticked box creates", async () => {
    for (const [answer, creates, queues] of [
      [null, 0, 0],
      [{ text: "", checked: false }, 0, 1],
      ["the text", 0, 1],
      [{ text: "", checked: true }, 1, 0],
    ] as const) {
      const of = fake();
      const made = setup(of, { features: ["confirm"] });
      disposals.push(made.staging.dispose.bind(made.staging));
      Object.assign(made.api, { dialog: async () => answer });
      await made.staging.refresh(rows);
      await made.staging.action("staging:s1", "staging-start");
      expect([made.cards.length, calls(of, "create").length]).toEqual([0, creates]);
      expect(made.state.stagingQueue.length).toBe(queues);
    }
  });

  test("the card answering anything else creates nothing", async () => {
    const answers: Answer[] = [false, { alternative: "something" }];
    for (const answer of answers) {
      const of = fake();
      const { start } = await ready(of, { answer });
      await start();
      nothingMade(of);
    }
  });
});
