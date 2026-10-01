import { describe, expect, test } from "bun:test";
import {
  cetDateTime,
  cetTime,
  DEFAULT_MESSAGE,
  deployChip,
  deployState,
  fillMessage,
} from "../deploy";
import { groupCommits } from "../grouping";
import { isOdiRemote } from "../poll";
import { parseSnooze } from "../queue";

describe("deployState", () => {
  test("not on master is not merged", () => expect(deployState(false, false)).toBe("unmerged"));
  test("on master but not in prod waits", () => expect(deployState(true, false)).toBe("waiting"));
  test("in prod is live", () => expect(deployState(true, true)).toBe("live"));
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
    undeployed: 9,
    liveSince: undefined,
    compareUrl: "u",
  } as const;
  test("waiting is a warning with the undeployed count", () => {
    const chip = deployChip({ ...base, state: "waiting" });
    expect(chip.tone).toBe("warning");
    expect(chip.label).toBe("On master · waiting for deploy");
    expect(chip.details).toContain("9 undeployed commits on master");
  });
  test("live names the CET time and disables the snooze", () => {
    const chip = deployChip({ ...base, state: "live", liveSince: Date.UTC(2026, 0, 15, 13, 5) });
    expect(chip.label).toBe("Live since 14:05 CET");
    expect(chip.actions?.find((a) => a.id === "snooze")?.disabled).toBe(true);
  });
  test("unmerged is neutral", () => {
    expect(deployChip({ ...base, state: "unmerged" }).label).toBe("Not merged");
  });
});

describe("groupCommits", () => {
  const c = (sha: string) => ({ sha, author: "a", subject: sha, date: "" });
  test("a session gets the commits of the merge that brought its tip", () => {
    const groups = groupCommits(
      [c("m2"), c("t2"), c("m1"), c("t1"), c("x")],
      [
        { sha: "m2", commits: ["m2", "t2"] },
        { sha: "m1", commits: ["m1", "t1"] },
        { sha: "x", commits: ["x"] },
      ],
      [
        { id: "s2", title: "two", head: "t2" },
        { id: "fresh", title: "fresh", head: "m1" },
      ],
    );
    expect(groups.map((g) => [g.session?.id ?? null, g.commits.map((k) => k.sha)])).toEqual([
      ["s2", ["m2", "t2"]],
      [null, ["m1", "t1", "x"]],
    ]);
  });
});

describe("isOdiRemote", () => {
  test("ssh and https forms", () => {
    expect(isOdiRemote("git@github.com:artemisrec/odi.git", "artemisrec/odi")).toBe(true);
    expect(isOdiRemote("https://github.com/artemisrec/odi", "artemisrec/odi")).toBe(true);
    expect(isOdiRemote("https://github.com/artemisrec/odi-other", "artemisrec/odi")).toBe(false);
    expect(isOdiRemote(null, "artemisrec/odi")).toBe(false);
  });
});

test("parseSnooze rejects what is not a request", () => {
  expect(parseSnooze({ sessionId: "s", sha: "a", message: "m" })).toEqual({
    sessionId: "s",
    sha: "a",
    message: "m",
  });
  expect(parseSnooze({ sessionId: "", sha: "a", message: "m" })).toBeNull();
  expect(parseSnooze(null)).toBeNull();
});
