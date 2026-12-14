import { describe, expect, test } from "bun:test";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  cetDateTime,
  cetTime,
  DEFAULT_MESSAGE,
  deployChip,
  deployState,
  fillMessage,
  parseWait,
  sawDeploy,
  snoozeLabel,
  snoozeOption,
  WAIT_FIELDS,
  waitFromFields,
  waitText,
  wakingLabel,
} from "../deploy";
import * as git from "../git";
import { isOdiRemote } from "../poll";
import type { DialogAnswer } from "../prifly-api";
import { parseSnooze } from "../queue";
import { parseState } from "../state";
import { wakeMessage } from "../wake-message";

describe("deployState", () => {
  test("not on master is not merged", () =>
    expect(deployState(true, false, false)).toBe("unmerged"));
  test("on master but not in prod waits", () =>
    expect(deployState(true, true, false)).toBe("waiting"));
  test("in prod is live", () => expect(deployState(true, true, true)).toBe("live"));
  test("no commits of its own is never live or on master", () => {
    expect(deployState(false, true, true)).toBe("no-commits");
    expect(deployState(false, true, false)).toBe("no-commits");
  });
});

describe("CET", () => {
  test("winter and summer both read as Stockholm wall clock", () => {
    expect(cetTime(Date.UTC(2026, 0, 15, 13, 5))).toBe("14:05");
    expect(cetTime(Date.UTC(2026, 6, 15, 13, 5))).toBe("15:05");
  });
  test("midnight is 00, not 24", () => {
    expect(cetDateTime(Date.UTC(2026, 9, 1, 22, 30))).toBe("2026-10-02 00:30");
  });
});

describe("fillMessage", () => {
  test("fills every placeholder", () => {
    const text = fillMessage(DEFAULT_MESSAGE, "abc123", Date.UTC(2026, 9, 1, 12, 5));
    expect(text).not.toContain("{");
    expect(text.startsWith("abc123 is live on prod since 2026-10-01 14:05 CET.")).toBe(true);
    expect(text.match(/2026-10-01 14:05/g)?.length).toBe(3);
  });
});

describe("deployChip", () => {
  const base = {
    sessionId: "s1",
    sha: "a".repeat(40),
    subject: "fix x",
    prodSha: "b".repeat(40),
    pending: [{ sha: "a".repeat(40), subject: "fix x", merge: false }],
    liveSince: undefined,
    compareUrl: "u",
    uncommitted: false,
  } as const;
  const own = (n: number, merge = false) => ({
    sha: String(n).repeat(40),
    subject: `commit ${n}`,
    merge,
  });
  test("waiting is a warning that names the branch's waiting commits, merges left out", () => {
    const chip = deployChip({ ...base, state: "waiting", pending: [own(1, true), own(2), own(3)] });
    expect(chip.tone).toBe("warning");
    expect(chip.label).toBe("On master · waiting for deploy");
    expect(chip.details).toEqual([
      "2 of this branch's commits wait for a deploy",
      "22222222 commit 2",
      "33333333 commit 3",
      "Prod runs bbbbbbbb",
    ]);
    expect(chip.actions?.find((a) => a.id === "snooze")?.disabled).toBe(false);
  });
  test("one commit waits; a merge is named when there is nothing else", () => {
    expect(deployChip({ ...base, state: "waiting", pending: [own(1, true)] }).details).toEqual([
      "1 of this branch's commits waits for a deploy",
      "11111111 commit 1",
      "Prod runs bbbbbbbb",
    ]);
  });
  test("a long list is capped", () => {
    const pending = [1, 2, 3, 4, 5, 6, 7].map((n) => own(n));
    const details = deployChip({ ...base, state: "waiting", pending }).details;
    expect(details?.[0]).toBe("7 of this branch's commits wait for a deploy");
    expect(details?.slice(-3)).toEqual(["55555555 commit 5", "and 2 more", "Prod runs bbbbbbbb"]);
  });
  test("live names the CET time and disables the snooze", () => {
    const chip = deployChip({ ...base, state: "live", liveSince: Date.UTC(2026, 0, 15, 13, 5) });
    expect(chip.label).toBe("Live since 14:05 CET");
    expect(chip.actions?.find((a) => a.id === "snooze")?.disabled).toBe(true);
  });
  test("unmerged is neutral", () => {
    expect(deployChip({ ...base, state: "unmerged" }).label).toBe("Not merged");
  });
  test("uncommitted changes on a live commit say so, with the commit's status in the details", () => {
    const chip = deployChip({
      ...base,
      state: "live",
      liveSince: Date.UTC(2026, 0, 15, 13, 5),
      uncommitted: true,
    });
    expect(chip.label).toBe("Uncommitted changes");
    expect(chip.tone).toBe("muted");
    expect(chip.details?.[0]).toBe("Last commit aaaaaaaa: Live since 14:05 CET");
  });
  test("uncommitted changes on a waiting commit keep the waiting commits", () => {
    const chip = deployChip({ ...base, state: "waiting", uncommitted: true });
    expect(chip.label).toBe("Uncommitted changes");
    expect(chip.details?.[0]).toBe("Last commit aaaaaaaa: On master · waiting for deploy");
    expect(chip.details).toContain("1 of this branch's commits waits for a deploy");
  });
});

describe("no commits yet", () => {
  const input = {
    sessionId: "s1",
    sha: "a".repeat(40),
    subject: "another session's",
    prodSha: "b".repeat(40),
    pending: [],
    liveSince: undefined,
    compareUrl: "u",
    state: "no-commits",
  } as const;
  test("a muted chip with the snooze disabled", () => {
    const chip = deployChip({ ...input, uncommitted: false });
    expect(chip.label).toBe("No commits yet");
    expect(chip.tone).toBe("muted");
    expect(chip.details).toEqual(["The branch has no commits of its own"]);
    expect(chip.actions?.find((a) => a.id === "snooze")?.disabled).toBe(true);
  });
  test("uncommitted changes show in the hover lines", () => {
    expect(deployChip({ ...input, uncommitted: true }).details).toContain("uncommitted changes");
  });
});

describe("a session's chip across polls", () => {
  const sha = "a".repeat(40);
  const oldProd = "b".repeat(40);
  const newProd = "c".repeat(40);
  const chipFor = (state: ReturnType<typeof deployState>, liveSince: number | undefined): string =>
    deployChip({
      sessionId: "s1",
      state,
      sha,
      subject: "x",
      prodSha: newProd,
      pending: [],
      liveSince,
      compareUrl: "u",
      uncommitted: false,
    }).label;
  test("a branch with no commits of its own, whatever prod lacks", () => {
    expect(chipFor(deployState(false, true, false), undefined)).toBe("No commits yet");
  });
  test("one commit merged to master but not in prod waits", () => {
    expect(chipFor(deployState(true, true, false), undefined)).toBe(
      "On master · waiting for deploy",
    );
  });
  test("a commit already in prod at the first poll is plain Live", () => {
    expect(sawDeploy(null, newProd, true)).toBe(false);
    expect(chipFor(deployState(true, true, true), undefined)).toBe("Live");
  });
  test("prod moving to include the commit between two polls names that poll's time", () => {
    expect(sawDeploy(oldProd, newProd, false)).toBe(true);
    expect(chipFor(deployState(true, true, true), Date.UTC(2026, 0, 15, 13, 5))).toBe(
      "Live since 14:05 CET",
    );
  });
  test("prod moving without containing the commit, or not moving, is not a deploy", () => {
    expect(sawDeploy(oldProd, newProd, true)).toBe(false);
    expect(sawDeploy(newProd, newProd, false)).toBe(false);
  });
});

test("uncommitted changes are seen", async () => {
  const dir = mkdtempSync(join(tmpdir(), "dirty-"));
  Bun.spawnSync(["git", "-C", dir, "init", "-q"]);
  expect(await git.hasUncommitted(dir)).toBe(false);
  await Bun.write(join(dir, "f"), "x");
  expect(await git.hasUncommitted(dir)).toBe(true);
});

describe("isOdiRemote", () => {
  test("ssh and https forms", () => {
    expect(isOdiRemote("git@github.com:artemisrec/odi.git", "artemisrec/odi")).toBe(true);
    expect(isOdiRemote("https://github.com/artemisrec/odi", "artemisrec/odi")).toBe(true);
    expect(isOdiRemote("https://github.com/artemisrec/odi-other", "artemisrec/odi")).toBe(false);
    expect(isOdiRemote(null, "artemisrec/odi")).toBe(false);
  });

  test("the repo's former name, which GitHub still redirects", () => {
    expect(isOdiRemote("ssh://git@github.com/Morpheus-Tribe/odi", "artemisrec/odi")).toBe(true);
    expect(isOdiRemote("https://github.com/morpheus-tribe/odi.git", "artemisrec/odi")).toBe(true);
    expect(isOdiRemote("https://github.com/Morpheus-Tribe/odi-data", "artemisrec/odi")).toBe(false);
  });
});

test("parseSnooze rejects what is not a request", () => {
  expect(parseSnooze({ sessionId: "s", sha: "a", message: "m" })).toEqual({
    sessionId: "s",
    sha: "a",
    message: "m",
    delayMs: 0,
  });
  expect(parseSnooze({ sessionId: "", sha: "a", message: "m" })).toBeNull();
  expect(parseSnooze(null)).toBeNull();
});

test("parseSnooze keeps the delay and when it wakes", () =>
  expect(
    parseSnooze({ sessionId: "s", sha: "a", message: "m", delayMs: 300_000, wakeAt: 42 }),
  ).toEqual({ sessionId: "s", sha: "a", message: "m", delayMs: 300_000, wakeAt: 42 }));

describe("delays after the deploy", () => {
  const sha = "83b9e407aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa";
  test("a typed wait: bare days, or with a unit", () => {
    expect(parseWait("3")).toBe(3 * 86_400_000);
    expect(parseWait(" 1.5 ")).toBe(36 * 3_600_000);
    expect(parseWait("3d")).toBe(3 * 86_400_000);
    expect(parseWait("2 days")).toBe(2 * 86_400_000);
    expect(parseWait("12h")).toBe(12 * 3_600_000);
    expect(parseWait("90m")).toBe(90 * 60_000);
    expect(parseWait("0")).toBe(0);
  });
  test("the custom delay's days, hours and minutes, each clamped to its field", () => {
    expect(waitFromFields({ days: 2, hours: 3, minutes: 15 })).toBe(
      2 * 86_400_000 + 3 * 3_600_000 + 15 * 60_000,
    );
    expect(waitFromFields({ days: 0, hours: 0, minutes: 0 })).toBe(0);
    expect(waitFromFields({ hours: 99, minutes: -5 })).toBe(23 * 3_600_000);
    expect(waitFromFields({ days: 60, hours: 23, minutes: 59 })).toBe(60 * 86_400_000);
    expect(waitFromFields({ days: Number.NaN, minutes: 2.7 })).toBe(2 * 60_000);
    expect(WAIT_FIELDS.map((field) => field.key)).toEqual(["days", "hours", "minutes"]);
  });
  test("anything else, or more than 60 days, is not a wait", () => {
    for (const text of ["", "x", "-1", "2w", "3 d h", "61"]) expect(parseWait(text)).toBeNull();
    expect(parseWait("60")).toBe(60 * 86_400_000);
  });
  test("the snooze label says the wait", () => {
    expect(snoozeLabel(sha, 0)).toBe("Until 83b9e407 is live");
    expect(snoozeLabel(sha, 3_600_000)).toBe("Until 1 h after 83b9e407 is live");
    expect(snoozeLabel(sha, 3 * 86_400_000)).toBe("Until 3 days after 83b9e407 is live");
    expect(waitText(36 * 3_600_000)).toBe("1 day 12 h");
    expect(waitText(90 * 60_000)).toBe("1 h 30 min");
  });
  test("once live, the label says when it wakes, with the date when that is another day", () => {
    const since = Date.UTC(2026, 0, 15, 13, 5);
    expect(wakingLabel(sha, since, since + 3_600_000)).toBe(
      "Wakes 15:05 CET · 83b9e407 live since 14:05",
    );
    expect(wakingLabel(sha, since, since + 86_400_000)).toBe(
      "Wakes 2026-01-16 14:05 CET · 83b9e407 live since 14:05",
    );
  });
  test("the chip offers every delay, all greyed once live", () => {
    const chip = deployChip({
      sessionId: "s1",
      state: "live",
      sha,
      subject: "",
      prodSha: sha,
      pending: [],
      liveSince: undefined,
      compareUrl: "u",
      uncommitted: false,
    });
    const snoozes = chip.actions?.filter((a) => a.id.startsWith("snooze")) ?? [];
    expect(snoozes.map((a) => a.label)).toEqual([
      "Snooze until deployed",
      "Snooze until 5 min after deploy",
      "Snooze until a custom delay after deploy…",
    ]);
    expect(snoozes.every((a) => a.disabled)).toBe(true);
    expect(chip.actions?.some((a) => "eachTime" in a)).toBe(false);
  });
});

describe("snoozeOption", () => {
  const sha = "83b9e407aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa";
  test("waiting for a deploy is choosable and shows the short commit", () =>
    expect(snoozeOption("waiting", false, sha)).toEqual({
      id: "deployed",
      enabled: true,
      detail: "83b9e407",
    }));
  test("every other state is greyed with its reason", () => {
    expect(snoozeOption("unmerged", false, sha)).toEqual({
      id: "deployed",
      enabled: false,
      detail: "not merged",
    });
    expect(snoozeOption("no-commits", false, sha).detail).toBe("no commits yet");
    expect(snoozeOption("live", false, sha)).toMatchObject({ enabled: false, detail: "live" });
  });
  test("already snoozed until deployed is greyed as snoozed", () =>
    expect(snoozeOption("waiting", true, sha)).toEqual({
      id: "deployed",
      enabled: false,
      detail: "snoozed",
    }));
});

describe("wakeMessage", () => {
  const spec = { title: "t", confirm: "Snooze" };
  const answers = (...given: (DialogAnswer | null)[]) => {
    const asked: string[] = [];
    const ask = async (shown: { text: string; checkbox: { checked?: boolean } }) => {
      asked.push(`${shown.text}|${shown.checkbox.checked}`);
      return given.shift() ?? null;
    };
    return { asked, ask };
  };

  test("no standing message: the dialog opens with the default, unchecked", async () => {
    const state = { wakeMessage: null };
    const { asked, ask } = answers({ text: "once", checked: false });
    expect(await wakeMessage(state, ask, spec)).toBe("once");
    expect(asked).toEqual([`${DEFAULT_MESSAGE}|false`]);
    expect(state.wakeMessage).toBeNull();
  });
  test("checked saves it, and the next snooze skips the dialog", async () => {
    const state = { wakeMessage: null as string | null };
    const { asked, ask } = answers({ text: "always", checked: true });
    expect(await wakeMessage(state, ask, spec)).toBe("always");
    expect(state.wakeMessage).toBe("always");
    expect(await wakeMessage(state, ask, spec)).toBe("always");
    expect(asked).toHaveLength(1);
  });
  test("changing opens it on the saved text, checked; unchecking clears and brings the dialog back", async () => {
    const state = { wakeMessage: "always" as string | null };
    const { asked, ask } = answers(
      { text: "always", checked: false },
      { text: "x", checked: false },
    );
    expect(await wakeMessage(state, ask, spec, true)).toBe("always");
    expect(asked).toEqual(["always|true"]);
    expect(state.wakeMessage).toBeNull();
    await wakeMessage(state, ask, spec);
    expect(asked).toHaveLength(2);
  });
  test("cancelling changes nothing", async () => {
    const state = { wakeMessage: "always" as string | null };
    const { ask } = answers(null);
    expect(await wakeMessage(state, ask, spec, true)).toBeNull();
    expect(state.wakeMessage).toBe("always");
  });
});

test("the chip offers Change wake message only while a standing message is saved", () => {
  const ids = (standingMessage: boolean) =>
    deployChip({
      sessionId: "s1",
      state: "waiting",
      sha: "a".repeat(40),
      subject: "fix x",
      prodSha: "b".repeat(40),
      pending: [],
      liveSince: undefined,
      compareUrl: "u",
      uncommitted: false,
      standingMessage,
    }).actions?.map((a) => a.id);
  const snoozes = ["snooze", "snooze-after", "snooze-custom"];
  expect(ids(false)).toEqual([...snoozes, "log"]);
  expect(ids(true)).toEqual([...snoozes, "wake-message", "log"]);
});

test("the standing wake message survives state.json, and an empty one reads as none", () => {
  const saved = parseState(JSON.parse(JSON.stringify({ wakeMessage: "always\n{sha}" })));
  expect(saved.wakeMessage).toBe("always\n{sha}");
  expect(parseState({ wakeMessage: "" }).wakeMessage).toBeNull();
  expect(parseState({}).wakeMessage).toBeNull();
});
