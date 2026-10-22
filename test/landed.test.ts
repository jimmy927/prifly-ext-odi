import { describe, expect, test } from "bun:test";
import { type LandedFacts, landedVerdict } from "../landed";

const SHA = "0123456789abcdef0123456789abcdef01234567";
const landed: LandedFacts = {
  sha: SHA,
  branch: "master",
  fetchError: null,
  isAncestor: true,
  dirty: [],
  explicit: false,
};
const refusal = (facts: LandedFacts): string => {
  const verdict = landedVerdict(facts);
  if (verdict.ok) throw new Error("expected a refusal");
  return verdict.text;
};

describe("landedVerdict", () => {
  test("a sha on origin's default branch with a clean tree is ok", () =>
    expect(landedVerdict(landed)).toEqual({ ok: true }));
  test("a sha not on the default branch is refused with the short sha and blockedOnYou", () => {
    const text = refusal({ ...landed, isAncestor: false });
    expect(text).toContain("0123456 is not on origin/master");
    expect(text).toContain('"Commit and land 0123456" in blockedOnYou');
    expect(text).not.toContain(SHA);
  });
  test("names whichever default branch was found", () =>
    expect(refusal({ ...landed, branch: "main", isAncestor: false })).toContain("origin/main"));
  test("uncommitted files on a HEAD default are refused by name, even when HEAD is on origin", () => {
    const text = refusal({ ...landed, dirty: ["a.ts", "b/c.ts"] });
    expect(text).toContain("a.ts, b/c.ts");
    expect(text).toContain('"Commit and land them" in blockedOnYou');
  });
  test("an explicit sha ignores uncommitted files", () =>
    expect(landedVerdict({ ...landed, explicit: true, dirty: ["a.ts"] })).toEqual({ ok: true }));
  test("a failed fetch refuses and shows the error", () => {
    const text = refusal({ ...landed, fetchError: "Could not resolve host" });
    expect(text).toContain("Could not resolve host");
    expect(text).toContain("Not snoozing");
  });
  test("a failed fetch refuses even when the stale ref says ancestor", () =>
    expect(landedVerdict({ ...landed, fetchError: "offline", isAncestor: true }).ok).toBe(false));
  test("no default branch found refuses", () =>
    expect(landedVerdict({ ...landed, branch: null }).ok).toBe(false));
});
