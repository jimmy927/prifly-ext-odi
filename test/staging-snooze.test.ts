import { afterEach, describe, expect, test } from "bun:test";
import * as git from "../git";
import { type Pr, stagingKey } from "../staging";
import { failedJob, jobRuns, parseJobs } from "../staging-gh";
import {
  clearSnoozes,
  GIVE_UP_MS,
  parseStagingSnooze,
  type SnoozeHooks,
  type StagingSnooze,
  StagingSnoozes,
  wakeText,
} from "../staging-snooze";
import { calls, type Fake, fake, HEAD, rows, setup } from "./staging-fake";

const OLD = "b".repeat(40);
const KEY = stagingKey("s1");
const START = "2026-12-16T03:50:34Z";

const check = (conclusion: string, extra: Record<string, string> = {}): Record<string, string> => ({
  workflowName: "CI",
  name: "build / build",
  status: conclusion === "" ? "IN_PROGRESS" : "COMPLETED",
  conclusion,
  startedAt: START,
  detailsUrl: "https://github.com/job/1",
  ...extra,
});

const jobs = (...checks: Record<string, string>[]) =>
  parseJobs(JSON.stringify({ statusCheckRollup: checks }));

describe("staging's CI jobs", () => {
  test("a red test job, and the audit's own build, are not staging's", () => {
    expect(
      jobs(
        check("FAILURE", { name: "pytest" }),
        check("FAILURE", { workflowName: "Dependency audit" }),
      ),
    ).toEqual([]);
  });

  test("a failed image build is, and so is one cancelled", () => {
    expect(failedJob(jobs(check("FAILURE")))?.name).toBe("build / build");
    expect(failedJob(jobs(check("CANCELLED")))).not.toBeNull();
    expect(failedJob(jobs(check("SUCCESS")))).toBeNull();
  });

  test("the newest run of a job counts, in either order, and one under way is the newest", () => {
    const label = { workflowName: "Staging environment", name: "environment / update" };
    const first = check("FAILURE", label);
    const again = check("SUCCESS", { ...label, startedAt: "2026-12-16T04:10:00Z" });
    expect(failedJob(jobs(first, again))).toBeNull();
    expect(failedJob(jobs(again, first))).toBeNull();
    const queued = check("", { ...label, startedAt: "0001-01-01T00:00:00Z" });
    for (const list of [jobs(first, queued), jobs(queued, first)]) {
      expect(failedJob(list)).toBeNull();
      expect(jobRuns(list)).toBe(true);
    }
  });
});

/** The snoozes over a branch whose state the test sets, looked at by hand. */
function snoozes(of: Fake, pr: Pr | null = null) {
  const made = setup(of, {});
  const look: { pr: Pr | null; healthSha: string | null; error: string | undefined } = {
    pr: pr ?? { number: 5, url: "u5", headSha: HEAD, fork: false, labeled: true },
    healthSha: null,
    error: undefined,
  };
  const item: StagingSnooze = {
    sessionId: "s1",
    branch: "feature",
    cwd: "/w",
    machine: null,
    since: made.clock.t,
    waitedMs: 0,
  };
  made.state.stagingSnoozes = [item];
  const hooks: SnoozeHooks = {
    api: made.api,
    repo: "artemisrec/odi",
    state: made.state,
    save: async () => undefined,
    now: () => made.clock.t,
    waitMs: 30_000,
    stopped: () => false,
    look: async () => look,
  };
  const it = new StagingSnoozes(hooks);
  const step = async (ms = 30_000): Promise<string[]> => {
    made.clock.t += ms;
    await it.settle();
    return made.prompts.map((one) => one.text);
  };
  return { ...made, look, item, step };
}

afterEach(() => git.setRunner(null));

describe("what wakes a session snoozed until staging is up", () => {
  test("an older commit answering does not; the PR head does, once", async () => {
    const s = snoozes(fake({ checks: [check("SUCCESS")] }));
    s.look.healthSha = OLD;
    expect(await s.step()).toEqual([]);
    s.look.healthSha = HEAD;
    const [text] = await s.step();
    expect(text).toContain(
      "Staging for PR #5 is up: https://pr-5.staging.artemisrec.com runs aaaaaaaa",
    );
    expect(s.state.stagingSnoozes).toEqual([]);
    expect(await s.step()).toHaveLength(1);
  });

  test("a failed build, at the second look, with its link", async () => {
    const s = snoozes(fake({ checks: [check("FAILURE")] }));
    expect(await s.step()).toEqual([]);
    const [text] = await s.step();
    expect(text).toContain('the CI job "build / build" (CI) ended as failure for aaaaaaaa');
    expect(text).toContain("https://github.com/job/1");
  });

  test("a failure whose job has been started again does not", async () => {
    const of = fake({ checks: [check("FAILURE")] });
    const s = snoozes(of);
    await s.step();
    of.checks = [check("")];
    expect(await s.step()).toEqual([]);
    expect(await s.step()).toEqual([]);
  });

  test("the label taken off, and the PR closed", async () => {
    const off = snoozes(fake());
    if (off.look.pr !== null) off.look.pr.labeled = false;
    expect((await off.step())[0]).toContain("the staging label is off PR #5");
    const closed = snoozes(fake());
    closed.look.pr = null;
    expect((await closed.step())[0]).toContain("branch feature has no open PR any more");
  });

  test("20 min with CI done and nothing up, counted from when CI was done", async () => {
    const of = fake({ checks: [check("")] });
    const s = snoozes(of);
    for (let i = 0; i < 60; i++) expect(await s.step()).toEqual([]);
    of.checks = [check("SUCCESS")];
    for (let i = 1; i < GIVE_UP_MS / 30_000; i++) expect(await s.step()).toEqual([]);
    expect((await s.step())[0]).toContain("has not come up, 20 min after CI had nothing left");
  });

  test("a laptop that slept has not waited, and a push starts the wait over", async () => {
    const s = snoozes(fake({ checks: [check("SUCCESS")] }));
    await s.step();
    expect(await s.step(8 * 3600_000)).toEqual([]);
    expect(s.item.waitedMs).toBe(60_000);
    if (s.look.pr !== null) s.look.pr.headSha = OLD;
    await s.step();
    expect(s.item.waitedMs).toBe(0);
  });

  test("GitHub unreadable: it sleeps on, and says so after 20 min", async () => {
    const s = snoozes(fake());
    s.look.error = "not logged in";
    for (let i = 0; i < GIVE_UP_MS / 30_000; i++) expect(await s.step()).toEqual([]);
    expect((await s.step())[0]).toContain("could not be read for 20 min (not logged in)");
  });

  test("a wake that is not delivered is tried again, for a day", async () => {
    const s = snoozes(fake());
    s.look.healthSha = HEAD;
    s.reach.delivered = false;
    await s.step();
    expect(s.state.stagingSnoozes).toHaveLength(1);
    await s.step(24 * 3600_000);
    expect(s.state.stagingSnoozes).toEqual([]);
  });
});

describe("the chip's Snooze until staging is up", () => {
  const item = (made: ReturnType<typeof setup>) =>
    made.staging.chip("s1").actions?.find((one) => one.id === "staging-snooze");

  test("only while staging is starting; the timer wakes it when the head answers", async () => {
    const of = fake({ pr: { labels: ["staging"], fork: false }, checks: [check("SUCCESS")] });
    const made = setup(of, {});
    made.state.snoozes = [{ sessionId: "s1", sha: HEAD, message: "m", delayMs: 0 }];
    await made.staging.refresh(rows);
    expect(item(made)).toMatchObject({ label: "Snooze until staging is up", disabled: false });
    const said = await made.staging.action(KEY, "staging-snooze");
    expect(said).toBe("Snoozed until staging for PR #5 is up, or has failed.");
    expect(made.slept).toEqual([{ session: "s1", label: "Until staging for PR #5 is up" }]);
    // The snooze until a deploy is replaced, not kept beside it.
    expect(made.state.snoozes).toEqual([]);
    of.health = HEAD;
    made.clock.t += 1000;
    for (let i = 0; i < 100 && made.prompts.length === 0; i++) await Bun.sleep(10);
    expect(made.prompts[0]?.text).toContain("is up");
    expect(item(made)?.disabled).toBe(true);
    made.staging.dispose();
  });

  test("a chip that is behind: staging already up is said, and nothing sleeps", async () => {
    const of = fake({ pr: { labels: ["staging"], fork: false } });
    const made = setup(of, {});
    await made.staging.refresh(rows);
    of.health = HEAD;
    const said = await made.staging.action(KEY, "staging-snooze");
    expect(said).toBe("Staging is already up: https://pr-5.staging.artemisrec.com");
    expect(made.slept).toEqual([]);
    made.staging.dispose();
  });

  test("staging off cannot be snoozed on", async () => {
    const made = setup(fake({ pr: { labels: [], fork: false } }), {});
    await made.staging.refresh(rows);
    expect(item(made)?.disabled).toBe(true);
    expect(made.staging.action(KEY, "staging-snooze")).rejects.toThrow("is not starting");
    made.staging.dispose();
  });

  test("one saved before a restart wakes without a poll", async () => {
    const of = fake({ pr: { labels: ["staging"], fork: false }, health: HEAD });
    const saved = { sessionId: "s1", branch: "feature", cwd: "/w", machine: null };
    const made = setup(of, {
      state: {
        stagingQueue: [],
        repoDir: "/odi/.git",
        repoMachine: null,
        stagingSnoozes: [{ ...saved, since: 1, waitedMs: 0 }],
      },
    });
    for (let i = 0; i < 100 && made.prompts.length === 0; i++) await Bun.sleep(10);
    expect(made.prompts).toHaveLength(1);
    expect(calls(of, "checks")).toEqual([]);
    made.staging.dispose();
  });
});

test("a saved snooze is read back, and anything else dropped", () => {
  const saved = { sessionId: "s", branch: "b", cwd: "/w", machine: "wsl", since: 1, waitedMs: 2 };
  expect(parseStagingSnooze(saved)).toEqual(saved);
  expect(parseStagingSnooze({ ...saved, since: "x" })).toBeNull();
  expect(parseStagingSnooze(null)).toBeNull();
});

test("clearing a session's snoozes leaves the others'", () => {
  const staging = { branch: "b", cwd: "/w", machine: null, since: 1, waitedMs: 0 };
  const deploy = { sha: HEAD, message: "m", delayMs: 0 };
  const state = {
    snoozes: ["a", "b"].map((sessionId) => ({ sessionId, ...deploy })),
    stagingSnoozes: ["a", "b"].map((sessionId) => ({ sessionId, ...staging })),
  };
  clearSnoozes(state, "a");
  expect([...state.snoozes, ...state.stagingSnoozes].map((one) => one.sessionId)).toEqual([
    "b",
    "b",
  ]);
});

test("a wake with no PR names the branch", () => {
  expect(wakeText("feature", { kind: "late", pr: null, error: "x" })).toContain("branch feature");
});
