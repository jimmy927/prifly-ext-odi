import { afterEach, describe, expect, test } from "bun:test";
import * as git from "../git";
import type { ExtensionApi } from "../prifly-api";
import {
  isStagingKey,
  type Pr,
  parsePrList,
  type StagingState,
  sameSha,
  stagingChip,
  stagingKey,
  stagingState,
} from "../staging";
import { createStaging, readHealth } from "../staging-io";

const HEAD = "a".repeat(40);
const OLD = "b".repeat(40);
const pr = (extra: Partial<Pr> = {}): Pr => ({
  number: 2042,
  url: "https://github.com/artemisrec/odi/pull/2042",
  headSha: HEAD,
  fork: false,
  labeled: false,
  ...extra,
});

describe("stagingState", () => {
  const table: [string, Pr | null, string | null, StagingState][] = [
    ["no PR", null, null, "no-pr"],
    ["no PR, an environment answers", null, HEAD, "no-pr"],
    ["fork", pr({ fork: true, labeled: true }), HEAD, "fork"],
    ["no label, nothing answers", pr(), null, "off"],
    ["label, nothing answers", pr({ labeled: true }), null, "starting"],
    ["label, an older sha", pr({ labeled: true }), OLD, "starting"],
    ["label, the head", pr({ labeled: true }), HEAD, "live"],
    ["label, the head as 8 characters", pr({ labeled: true }), HEAD.slice(0, 8), "live"],
    ["label, a short PR head", pr({ labeled: true, headSha: HEAD.slice(0, 7) }), HEAD, "live"],
    ["no label, still answers", pr(), HEAD, "removing"],
  ];
  for (const [name, one, health, expected] of table) {
    test(name, () => expect(stagingState({ pr: one, healthSha: health })).toBe(expected));
  }

  test("a just-clicked Stop shows removing before the environment answers", () => {
    expect(stagingState({ pr: pr(), healthSha: null, removing: true })).toBe("removing");
  });

  test("sameSha is a prefix either way, never empty", () => {
    expect(sameSha("abc", "abcdef")).toBe(true);
    expect(sameSha("abcdef", "abc")).toBe(true);
    expect(sameSha("abd", "abcdef")).toBe(false);
    expect(sameSha("", "abc")).toBe(false);
  });
});

describe("stagingChip", () => {
  const chip = (state: StagingState, one: Pr | null, health: string | null = null) =>
    stagingChip({
      sessionId: "s1",
      branch: "feature",
      state,
      pr: one,
      healthSha: health,
      checkedAt: Date.UTC(2026, 11, 8, 12, 5),
    });
  const disabled = (c: ReturnType<typeof chip>) =>
    Object.fromEntries((c.actions ?? []).map((a) => [a.id, a.disabled === true]));

  test("shape: key, icon, git row", () => {
    const c = chip("off", pr());
    expect(c.key).toBe("staging:s1");
    expect(c.icon).toBe("server");
    expect(c.gitRow).toBe(true);
    expect(isStagingKey(c.key)).toBe(true);
    expect(stagingKey("s1")).toBe(c.key);
  });

  test("no PR", () => {
    const c = chip("no-pr", null);
    expect([c.label, c.tone, c.url]).toEqual(["Staging", "muted", undefined]);
    expect(c.details).toEqual([
      "No pull request for branch feature yet",
      "Start staging asks whether to create one, or to wait for one",
    ]);
    expect(disabled(c)).toEqual({
      "staging-start": false,
      "staging-snooze": true,
      "staging-stop": true,
      "staging-pr": true,
    });
  });

  test("fork", () => {
    const c = chip("fork", pr({ fork: true }));
    expect([c.label, c.tone, c.url]).toEqual(["Staging", "muted", undefined]);
    expect(c.details.join(" ")).toContain("fork cannot get staging");
    expect(disabled(c)).toEqual({
      "staging-start": true,
      "staging-snooze": true,
      "staging-stop": true,
      "staging-pr": false,
    });
  });

  test("off", () => {
    const c = chip("off", pr());
    expect([c.label, c.tone, c.url]).toEqual(["Staging off", "muted", pr().url]);
    expect(c.details).toEqual([
      "PR #2042 has no staging environment",
      "Start it from this chip's menu",
    ]);
    expect(disabled(c)).toEqual({
      "staging-start": false,
      "staging-snooze": true,
      "staging-stop": true,
      "staging-pr": false,
    });
    const start = c.actions?.find((a) => a.id === "staging-start");
    expect(start?.label).toBe("Start staging for PR #2042…");
    expect(start?.confirm).toBe(
      'Adds the label "staging" to PR #2042 on artemisrec/odi. CI then deploys the branch to https://pr-2042.staging.artemisrec.com (about 4 min after the image is built); every push rolls out.',
    );
  });

  test("starting, nothing answers yet", () => {
    const c = chip("starting", pr({ labeled: true }));
    expect([c.label, c.tone, c.url]).toEqual(["Staging starting…", "info", pr().url]);
    expect(c.details).toEqual([
      'Label "staging" on PR #2042',
      "https://pr-2042.staging.artemisrec.com does not answer yet",
      "Waiting for aaaaaaaa (PR head) · checked 13:05 CET",
    ]);
    expect(disabled(c)).toEqual({
      "staging-start": true,
      "staging-snooze": false,
      "staging-stop": false,
      "staging-pr": false,
    });
  });

  test("starting, an older sha", () => {
    const c = chip("starting", pr({ labeled: true }), OLD);
    expect(c.details[1]).toBe("https://pr-2042.staging.artemisrec.com runs bbbbbbbb");
  });

  test("live", () => {
    const c = chip("live", pr({ labeled: true }), HEAD);
    expect([c.label, c.tone, c.url]).toEqual([
      "Staging aaaaaaaa",
      "good",
      "https://pr-2042.staging.artemisrec.com",
    ]);
    expect(c.details.slice(0, 2)).toEqual([
      "https://pr-2042.staging.artemisrec.com",
      "Runs aaaaaaaa, the PR head",
    ]);
    expect(disabled(c)).toEqual({
      "staging-start": true,
      "staging-snooze": true,
      "staging-stop": false,
      "staging-pr": false,
    });
    const stop = c.actions?.find((a) => a.id === "staging-stop");
    expect(stop?.destructive).toBe(true);
    expect(stop?.confirm).toBe(
      'Removes the label "staging" from PR #2042. The environment pr-2042 and its data are deleted.',
    );
    expect(c.actions?.find((a) => a.id === "staging-pr")?.label).toBe("Open PR #2042");
  });

  test("removing", () => {
    const c = chip("removing", pr(), HEAD);
    expect([c.label, c.tone, c.url]).toEqual(["Staging removing…", "muted", pr().url]);
    expect(c.details).toEqual([
      'Label "staging" taken off PR #2042',
      "https://pr-2042.staging.artemisrec.com is being deleted",
    ]);
    expect(disabled(c)).toEqual({
      "staging-start": true,
      "staging-snooze": true,
      "staging-stop": true,
      "staging-pr": false,
    });
  });

  test("a note (gh failed) is a muted chip with every action disabled", () => {
    const c = stagingChip({
      sessionId: "s1",
      state: "no-pr",
      pr: null,
      healthSha: null,
      checkedAt: 0,
      note: "gh: command not found",
    });
    expect([c.label, c.tone, c.details]).toEqual(["Staging", "muted", ["gh: command not found"]]);
    expect(Object.values(disabled(c)).every(Boolean)).toBe(true);
  });
});

describe("parsePrList", () => {
  const one = (extra: object) =>
    JSON.stringify([
      { number: 7, url: "u", headRefOid: HEAD, isCrossRepository: false, labels: [], ...extra },
    ]);
  test("an empty list is no PR", () => expect(parsePrList("[]")).toBeNull());
  test("a PR with the label", () => {
    const out = one({ labels: [{ name: "bug" }, { name: "staging" }] });
    expect(parsePrList(out)).toEqual({
      number: 7,
      url: "u",
      headSha: HEAD,
      fork: false,
      labeled: true,
    });
  });
  test("a fork PR without labels", () => {
    expect(parsePrList(one({ isCrossRepository: true }))).toMatchObject({
      fork: true,
      labeled: false,
    });
  });
  test("other labels do not count", () => {
    expect(parsePrList(one({ labels: [{ name: "staging-old" }] }))?.labeled).toBe(false);
  });
  test("a fork's PR of the same branch name does not hide the repo's own", () => {
    const out = JSON.stringify([
      { number: 1, url: "f", headRefOid: OLD, isCrossRepository: true, labels: [] },
      { number: 2, url: "o", headRefOid: HEAD, isCrossRepository: false, labels: [] },
    ]);
    expect(parsePrList(out)?.number).toBe(2);
  });
  test("not JSON throws", () =>
    expect(() => parsePrList("gh: oops")).toThrow("did not answer JSON"));
  test("not a list throws", () => expect(() => parsePrList("{}")).toThrow("not answer a list"));
});

describe("readHealth", () => {
  const answer = (status: number, sha?: string): typeof fetch =>
    (async () =>
      new Response("", {
        status,
        headers: sha === undefined ? {} : { "x-app-version": sha },
      })) as unknown as typeof fetch;
  test("200 with the header is the sha", async () =>
    expect(await readHealth("u", answer(200, HEAD))).toBe(HEAD));
  test("Traefik's 404 is not answering", async () =>
    expect(await readHealth("u", answer(404))).toBeNull());
  test("200 without the header is not answering", async () =>
    expect(await readHealth("u", answer(200))).toBeNull());
  test("a failure is not answering", async () => {
    const boom = (async () => {
      throw new Error("down");
    }) as unknown as typeof fetch;
    expect(await readHealth("u", boom)).toBeNull();
  });
});

type Fake = {
  calls: string[];
  labeled: boolean;
  ghFails: string | null;
  editFails: string | null;
  /** The next list answers (with what it saw at once) only when this resolves. */
  gate?: Promise<void> | undefined;
  /** git cannot name the branch. */
  branchFails?: string;
};

type Ran = { code: number; out: string; err: string };

function ghEdit(fake: Fake, rest: string[]): Ran {
  if (fake.editFails !== null) return { code: 1, out: "", err: fake.editFails };
  fake.labeled = rest[2] === "--add-label";
  return { code: 0, out: "", err: "" };
}

function ghList(fake: Fake): Ran {
  if (fake.ghFails !== null) return { code: 127, out: "", err: fake.ghFails };
  const labels = fake.labeled ? [{ name: "staging" }] : [];
  const body = [{ number: 5, url: "u5", headRefOid: HEAD, isCrossRepository: false, labels }];
  return { code: 0, out: JSON.stringify(body), err: "" };
}

/** git.shell runs `git -c <alias> odi-shell <args>`: the script is in the alias, its args follow. */
async function fakeGit(fake: Fake, args: string[]): Promise<Ran> {
  if (args[0] === "symbolic-ref") {
    if (fake.branchFails !== undefined) throw new Error(fake.branchFails);
    return { code: 0, out: "feature", err: "" };
  }
  const rest = args.slice(3);
  const editing = (args[1] ?? "").includes("gh pr edit");
  fake.calls.push(`${editing ? "edit" : "list"} ${rest.join(" ")}`);
  if (editing) return ghEdit(fake, rest);
  const answer = ghList(fake);
  const gate = fake.gate;
  fake.gate = undefined;
  if (gate !== undefined) await gate;
  return answer;
}

describe("the reader (fake gh through git.setRunner)", () => {
  afterEach(() => git.setRunner(null));

  function setup(fake: Fake, health: () => string | null) {
    git.setRunner((_cwd, args) => fakeGit(fake, args));
    const logs: string[] = [];
    const clock = { t: 1_000_000 };
    const fetcher = (async () => {
      const sha = health();
      return new Response("", {
        status: sha === null ? 404 : 200,
        headers: sha === null ? {} : { "x-app-version": sha },
      });
    }) as unknown as typeof fetch;
    const staging = createStaging({
      api: { log: (m: string) => logs.push(m), features: [] } as unknown as ExtensionApi,
      repo: "artemisrec/odi",
      state: { stagingQueue: [], stagingSnoozes: [], snoozes: [], repoDir: "", repoMachine: null },
      save: async () => undefined,
      onChange: () => undefined,
      fetcher,
      now: () => clock.t,
      transientMs: 20,
    });
    return { staging, logs, clock };
  }

  const rows = [{ id: "s1", cwd: "/w", machine: null }];

  test("a read gives the chip, gh is asked for the repo and branch, and a fresh read is cached", async () => {
    const fake: Fake = { calls: [], labeled: true, ghFails: null, editFails: null };
    const { staging, clock } = setup(fake, () => HEAD);
    expect(staging.chip("s1").label).toBe("Staging");
    await staging.refresh(rows);
    expect(staging.chip("s1").label).toBe("Staging aaaaaaaa");
    expect(fake.calls[0]).toBe("list artemisrec/odi feature");
    await staging.refresh(rows);
    expect(fake.calls.length).toBe(1);
    clock.t += 5 * 60_000;
    await staging.refresh(rows);
    expect(fake.calls.length).toBe(2);
    staging.dispose();
  });

  test("a gh failure is a muted chip with its first line", async () => {
    const fake: Fake = {
      calls: [],
      labeled: false,
      ghFails: "gh: command not found\nmore",
      editFails: null,
    };
    const { staging, logs } = setup(fake, () => null);
    await staging.refresh(rows);
    const c = staging.chip("s1");
    expect([c.label, c.tone, c.details]).toEqual(["Staging", "muted", ["gh: command not found"]]);
    expect(logs).toContain("staging_read_failed");
    staging.dispose();
  });

  test("start labels the PR and shows starting at once; an action failure throws gh's message", async () => {
    const fake: Fake = {
      calls: [],
      labeled: false,
      ghFails: null,
      editFails: "HTTP 403: forbidden",
    };
    const { staging } = setup(fake, () => null);
    await staging.refresh(rows);
    expect(staging.chip("s1").label).toBe("Staging off");
    await expect(staging.action("staging:s1", "staging-start")).rejects.toThrow(
      "HTTP 403: forbidden",
    );
    fake.editFails = null;
    await staging.action("staging:s1", "staging-start");
    expect(fake.calls.at(-1)).toBe("edit 5 artemisrec/odi --add-label staging");
    expect(staging.chip("s1").label).toBe("Staging starting…");
    staging.dispose();
  });

  test("stop shows removing at once; the timer re-reads, ends at off, and stops", async () => {
    const fake: Fake = { calls: [], labeled: true, ghFails: null, editFails: null };
    const { staging, clock } = setup(fake, () => null);
    await staging.refresh(rows);
    expect(staging.chip("s1").label).toBe("Staging starting…");
    await staging.action("staging:s1", "staging-stop");
    expect(fake.calls.at(-1)).toBe("edit 5 artemisrec/odi --remove-label staging");
    expect(staging.chip("s1").label).toBe("Staging removing…");
    clock.t += 30_000;
    await Bun.sleep(80);
    expect(staging.chip("s1").label).toBe("Staging off");
    const reads = fake.calls.length;
    clock.t += 30_000;
    await Bun.sleep(80);
    expect(fake.calls.length).toBe(reads);
    staging.dispose();
  });

  test("a read begun before a start does not overwrite the starting chip", async () => {
    const fake: Fake = { calls: [], labeled: false, ghFails: null, editFails: null };
    const { staging, clock } = setup(fake, () => null);
    await staging.refresh(rows);
    expect(staging.chip("s1").label).toBe("Staging off");
    clock.t += 6 * 60_000;
    let release: () => void = () => undefined;
    fake.gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    const slow = staging.refresh(rows);
    await Bun.sleep(10);
    await staging.action("staging:s1", "staging-start");
    release();
    await slow;
    expect(staging.chip("s1").label).toBe("Staging starting…");
    staging.dispose();
  });

  test("a branch git cannot name shows the error, not 'Open a PR first'", async () => {
    const fake: Fake = {
      calls: [],
      labeled: false,
      ghFails: null,
      editFails: null,
      branchFails: "boom",
    };
    const { staging } = setup(fake, () => null);
    await staging.refresh(rows);
    expect(staging.chip("s1").details).toEqual(["boom"]);
    expect(fake.calls).toEqual([]);
    staging.dispose();
  });

  test("the open-chip title is the label, not 'Staging · Staging off'", async () => {
    const fake: Fake = { calls: [], labeled: false, ghFails: null, editFails: null };
    const { staging } = setup(fake, () => null);
    await staging.refresh(rows);
    expect(staging.item("staging:s1").title).toBe("Staging off");
    staging.dispose();
  });
});
