/** Whether a commit can be snoozed on: only work that is on origin's default branch can be deployed. */

export type LandedFacts = {
  sha: string;
  /** Origin's default branch, or null when it could not be found. */
  branch: string | null;
  /** The fetch error text, or null when the fetch worked. */
  fetchError: string | null;
  isAncestor: boolean;
  /** Tracked files with uncommitted changes. */
  dirty: string[];
  /** Whether the caller named the sha; only HEAD is judged by the working tree. */
  explicit: boolean;
};

export type Landed = { ok: true } | { ok: false; text: string };

const SHORT = 7;

/** The text a refusal prints, ending in what the session does instead of snoozing. */
export function landedVerdict(facts: LandedFacts): Landed {
  const short = facts.sha.slice(0, SHORT);
  if (facts.branch === null) {
    return {
      ok: false,
      text: `Cannot tell whether ${short} is on origin's default branch: neither origin/HEAD, origin/master nor origin/main exists here. Not snoozing on an unverified commit.`,
    };
  }
  if (facts.fetchError !== null) {
    return {
      ok: false,
      text: `Could not fetch origin/${facts.branch} to check ${short}: ${facts.fetchError}\nNot snoozing on an unverified commit.`,
    };
  }
  if (!facts.isAncestor) {
    return {
      ok: false,
      text: `${short} is not on origin/${facts.branch}, so no deploy can carry it until the reader commits and lands it. Not snoozing: end the turn with "Commit and land ${short}" in blockedOnYou, and run odi-snooze-until-deployed again once it has landed.`,
    };
  }
  if (!facts.explicit && facts.dirty.length > 0) {
    return {
      ok: false,
      text: `Uncommitted changes are on no commit, so no deploy can carry them: ${facts.dirty.join(", ")}. Not snoozing: end the turn with "Commit and land them" in blockedOnYou, and run odi-snooze-until-deployed again once they have landed.`,
    };
  }
  return { ok: true };
}
