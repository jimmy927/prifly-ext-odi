import { describe, expect, test } from "bun:test";
import { type Pr, parsePrList, stagingChip, stagingState } from "../staging";

const HEAD = "a".repeat(40);

/** One PR of the repo itself with the `staging` label, as `gh pr list --json` gives it. */
const listed = (extra: object): string =>
  JSON.stringify([
    {
      number: 2061,
      url: "https://github.com/artemisrec/odi/pull/2061",
      headRefOid: HEAD,
      isCrossRepository: false,
      labels: [{ name: "staging" }],
      baseRefName: "master",
      ...extra,
    },
  ]);

/** The chip a read of that list and the healthcheck gives. */
const chipOf = (pr: Pr | null, healthSha: string | null = null) =>
  stagingChip({
    sessionId: "s1",
    branch: "feature",
    state: stagingState({ pr, healthSha }),
    pr,
    healthSha,
    checkedAt: Date.UTC(2026, 11, 17, 9, 0),
  });

const disabled = (c: ReturnType<typeof chipOf>) =>
  Object.fromEntries((c.actions ?? []).map((a) => [a.id, a.disabled === true]));

describe("a PR that conflicts with its base", () => {
  test("CONFLICTING with no runs on its head: staging cannot start, and the chip says how to fix it", () => {
    const pr = parsePrList(
      listed({ mergeable: "CONFLICTING", mergeStateStatus: "DIRTY", statusCheckRollup: [] }),
    );
    expect(pr?.conflictBase).toBe("master");
    const c = chipOf(pr);
    expect([c.label, c.tone, c.url]).toEqual([
      "Staging cannot start: merge conflict with master",
      "warning",
      "https://github.com/artemisrec/odi/pull/2061",
    ]);
    expect(c.details).toEqual([
      "PR #2061 conflicts with master, and aaaaaaaa (PR head) has no workflow runs",
      "GitHub runs no workflows on a conflicting PR, so no image is built and staging never starts",
      "Fix: merge master into the branch, resolve the conflict and push · checked 10:00 CET",
    ]);
    // Snoozing until it is up would never wake; Stop and Open PR stay.
    expect(disabled(c)).toEqual({
      "staging-start": true,
      "staging-snooze": true,
      "staging-stop": false,
      "staging-pr": false,
    });
  });

  test("the PR's own base branch is named", () => {
    const pr = parsePrList(listed({ baseRefName: "release-12", mergeable: "CONFLICTING" }));
    expect(chipOf(pr).label).toBe("Staging cannot start: merge conflict with release-12");
  });

  test("mergeStateStatus DIRTY alone counts as a conflict", () => {
    const pr = parsePrList(listed({ mergeable: "UNKNOWN", mergeStateStatus: "DIRTY" }));
    expect(pr?.conflictBase).toBe("master");
  });

  test("a conflicting PR whose head already has runs is not called blocked", () => {
    const pr = parsePrList(
      listed({
        mergeable: "CONFLICTING",
        statusCheckRollup: [{ name: "build", status: "COMPLETED" }],
      }),
    );
    expect(pr?.conflictBase).toBeUndefined();
    expect(chipOf(pr).label).toBe("Staging starting…");
  });

  test("a PR without the label still reads Staging off", () => {
    const pr = parsePrList(listed({ labels: [], mergeable: "CONFLICTING" }));
    expect(chipOf(pr).label).toBe("Staging off");
  });
});

describe("a mergeable PR with runs keeps the usual states", () => {
  const pr = parsePrList(
    listed({
      mergeable: "MERGEABLE",
      mergeStateStatus: "CLEAN",
      statusCheckRollup: [{ name: "build", status: "IN_PROGRESS" }],
    }),
  );

  test("no conflict is read", () => expect(pr?.conflictBase).toBeUndefined());

  test("nothing answers yet: starting", () => {
    const c = chipOf(pr);
    expect([c.label, c.tone]).toEqual(["Staging starting…", "info"]);
    expect(c.details[2]).toBe("Waiting for aaaaaaaa (PR head) · checked 10:00 CET");
  });

  test("the head answers: live", () => expect(chipOf(pr, HEAD).label).toBe("Staging aaaaaaaa"));

  test("a resolved conflict (merge pushed, MERGEABLE, no runs yet) is starting again", () => {
    const resolved = parsePrList(listed({ mergeable: "MERGEABLE", statusCheckRollup: [] }));
    expect(chipOf(resolved).label).toBe("Staging starting…");
  });
});
