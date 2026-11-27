/**
 * When a session's commits land on origin/master touching what a customer can
 * see, that session is told once to write a release note for it.
 */

import * as git from "./git";
import type { Commit, Group } from "./grouping";
import { MASTER } from "./poll";
import type { ExtensionApi } from "./prifly-api";
import { needsReleaseNote } from "./release-note-rules";
import type { State } from "./state";

/** How many asked shas are kept. */
const KEEP = 500;

type Ask = { api: Pick<ExtensionApi, "prompt" | "log">; state: State };
type Where = { dir: string; machine: string | null };

export function releaseNoteNotice(commits: Commit[]): string {
  const lines = commits.map((commit) => `- ${commit.sha.slice(0, 7)} ${commit.subject}`).join("\n");
  return [
    "Your work landed on origin/master of the ODI repo:",
    lines,
    "It touches code a customer of Artemis may see.",
    "If a customer of Artemis can see the change, draft its release note folder (a <YYYY-MM-DD>-<slug> folder with en.md and release.json) in your scratchpad, not in the repository, following .claude/skills/releasenotes/SKILL.md, then call odi_releasenote_confirm with that folder.",
    "The developer approves the note on the card, shown as customers will see it, and confirms it as is or edited (one Confirm approves it as they left it), or writes feedback: on feedback revise the note and call odi_releasenote_confirm again. Pass `commit` (the sha of your landed commit on master that the note describes; leave it out only when the change is already live) to odi_releasenote_confirm: when the reader confirms, it posts the draft itself and the answer says whether it was posted. Run nothing else to post it and commit nothing: the note lives on prod, not in git. To change a note already on prod (until staff approve it), call odi_releasenote_edit with its folder: the reader sees prod's version beside yours before anything changes.",
    "Once the commit is deployed the note is published as a draft, and product management or sales edit and approve it in the release notes staff review in Artemis before customers see it; you need to do nothing for that step.",
    `If no customer can see it, call odi_releasenote_skip with commits [${commits.map((commit) => commit.sha.slice(0, 7)).join(", ")}] and a one-line reason: the reader confirms on a card and it is recorded on prod. Do nothing else.`,
  ].join("\n");
}

/** The group's commits not asked about and not at or before the baseline. */
async function freshCommits(
  at: Ask,
  group: Group,
  baseline: string,
  in_: Where,
): Promise<Commit[]> {
  const fresh: Commit[] = [];
  for (const commit of group.commits) {
    if (at.state.releaseNotes.asked.includes(commit.sha)) continue;
    try {
      if (await git.isAncestor(in_.dir, commit.sha, baseline, in_.machine)) continue;
    } catch (caught) {
      at.api.log("release_note_check_failed", { sha: commit.sha, message: String(caught) });
      continue;
    }
    fresh.push(commit);
  }
  return fresh;
}

/** Whether the group is settled (asked, no note needed, or no session); false: try again next poll. */
async function askGroup(at: Ask, group: Group, fresh: Commit[], in_: Where): Promise<boolean> {
  if (group.session === null) {
    at.api.log("release_note_no_session", {
      commits: fresh.map((commit) => commit.sha.slice(0, 7)).join(","),
    });
    return true;
  }
  const changed = await Promise.all(
    fresh.map((commit) => git.changedPaths(in_.dir, commit.sha, in_.machine)),
  );
  if (!needsReleaseNote(changed.flat())) return true;
  const { delivered } = await at.api.prompt(group.session.id, releaseNoteNotice(fresh));
  if (delivered) {
    at.api.log("release_note_asked", { session: group.session.id, commits: fresh.length });
  }
  return delivered;
}

/**
 * Ask each landed session group once. The first run only records origin/master
 * as the baseline; commits at or before it are never asked about. A failure is
 * logged and tried again on the next poll, never stopping it.
 */
export async function nudgeReleaseNotes(
  at: Ask,
  groups: Group[],
  dir: string,
  machine: string | null,
): Promise<void> {
  const notes = at.state.releaseNotes;
  const in_ = { dir, machine };
  try {
    if (notes.baseline === null) {
      notes.baseline = await git.revParse(dir, MASTER, machine);
      return;
    }
    for (const group of groups) {
      const fresh = await freshCommits(at, group, notes.baseline, in_);
      if (fresh.length === 0 || !(await askGroup(at, group, fresh, in_))) continue;
      notes.asked = [...notes.asked, ...fresh.map((commit) => commit.sha)].slice(-KEEP);
    }
  } catch (caught) {
    at.api.log("release_note_check_failed", { message: String(caught) });
  }
}
