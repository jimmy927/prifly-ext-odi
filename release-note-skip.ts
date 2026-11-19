/**
 * Declining a release note: the MCP tool `odi_releasenote_skip` (a session
 * says no customer can see its landed commits; the reader confirms on a card)
 * and `recordSkip`, which the approval card's "No release note" button uses
 * too. Both run `manage.py skip_release_note` in the session's checkout
 * through release-note-post.ts, which keeps the token out of every argument.
 */

import * as git from "./git";
import type { ConfirmAlternative, ConfirmPicked, ExtensionTool } from "./prifly-api";
import type { NoteCardApi } from "./release-note-card";
import {
  checkCommit,
  NO_TOKEN,
  type PostSpawn,
  skipCommits,
  storedToken,
} from "./release-note-post";

/** The commits of `odi_releasenote_skip`: a non-empty list of shas, each as strict as `commit` elsewhere; duplicates are dropped. */
export function checkCommits(value: unknown): string[] {
  if (!Array.isArray(value) || value.length === 0)
    throw new Error(
      "commits must be a non-empty list of shas (7 to 40 hex digits each) of the landed commits that need no release note. Record nothing.",
    );
  const shas = value.map((one) => {
    if (typeof one !== "string" || one === "")
      throw new Error("Every commit must be a sha (7 to 40 hex digits). Record nothing.");
    return checkCommit(one) as string;
  });
  return [...new Set(shas)];
}

/** The reason: one non-empty line. */
function checkReason(value: unknown): string {
  const reason = typeof value === "string" ? value.trim() : "";
  if (reason === "" || /[\r\n]/.test(reason))
    throw new Error(
      "reason is one non-empty line saying why no customer can see the change. Record nothing.",
    );
  return reason;
}

/** The session's checkout and the machine it is on; the checkout is null when the session has none. */
export type Where = { checkout: string | null; machine: string | null };

export function checkoutOf(api: Pick<NoteCardApi, "sessions">, sessionId: string): Where {
  const session = api.sessions?.().find((one) => one.id === sessionId);
  return { checkout: session?.cwd ? session.cwd : null, machine: session?.machine ?? null };
}

/** Run skip_release_note in the session's checkout, decided by the checkout's git user (else "developer"). */
export async function recordSkip(
  spawn: PostSpawn,
  token: string,
  where: Where,
  shas: string[],
  reason: string,
  subject?: string,
): Promise<string> {
  if (where.checkout === null)
    return "Not recorded: this session's checkout is unknown, so skip_release_note could not be run. Nothing was recorded on prod.";
  let by: string | null = null;
  try {
    by = await git.userName(where.checkout, where.machine);
  } catch {
    // Falls back below.
  }
  return skipCommits(
    spawn,
    token,
    { cwd: where.checkout, machine: where.machine },
    shas,
    reason,
    by ?? "developer",
    subject,
  );
}

/** The tool; the reader confirms on a card, then this records the decision on prod. */
export function skipTool(api: NoteCardApi, spawn: PostSpawn): ExtensionTool {
  return {
    name: "odi_releasenote_skip",
    description:
      "Record on prod that landed ODI commits need NO release note, because no customer of Artemis can see the change. The reader confirms on a card (the commits and your reason); on Confirm this tool itself records it on prod with the release-notes token the reader keeps in this extension's settings, which you never see, and the answer says whether it was recorded. Do not run skip_release_note or use the vault. Commit nothing. If a customer can see the change, draft a note and use odi_releasenote_confirm instead.",
    inputSchema: {
      type: "object",
      properties: {
        commits: {
          type: "array",
          items: { type: "string" },
          description:
            "The shas (7 to 40 hex digits each) of the landed commits that need no release note.",
        },
        reason: {
          type: "string",
          description:
            "One line: why no customer can see the change (for example: backend refactor, no visible change).",
        },
      },
      required: ["commits", "reason"],
    },
    async call(args, ctx) {
      const shas = checkCommits(args["commits"]);
      const reason = checkReason(args["reason"]);
      const token = await storedToken(api);
      if (token === null) return NO_TOKEN;
      if (api.confirm === undefined || !(api.features ?? []).includes("confirm"))
        throw new Error(
          "Not done: this prifly window cannot show a confirm card, so the reader cannot confirm skipping the release note. Nothing was recorded.",
        );
      const where = checkoutOf(api, ctx.session);
      const subjects = await Promise.all(
        shas.map(async (sha) => {
          if (where.checkout === null) return null;
          try {
            return await git.subject(where.checkout, sha, where.machine);
          } catch {
            return null;
          }
        }),
      );
      const listed = shas.map((sha, i) => `${sha.slice(0, 7)} ${subjects[i] ?? ""}`.trimEnd());
      const answer = await api.confirm({
        title: "No release note",
        summary: `These commits get no release note, and this is recorded on prod: ${shas.length === 1 ? "the commit is" : "the commits are"} not asked about again.`,
        details: `${listed.join("\n")}\n\nReason: ${reason}`,
      });
      if (answer !== true)
        return "Not done: the reader did not confirm skipping the release note. Nothing was recorded.";
      return recordSkip(
        spawn,
        token,
        where,
        shas,
        reason,
        shas.length === 1 ? (subjects[0] ?? undefined) : undefined,
      );
    },
  };
}

/** The card's way to say the change needs no note; the host answers it with `{ alternative: "skip" }`. */
export const DECLINE: ConfirmAlternative = {
  id: "skip",
  label: "No release note",
  detail: "Record on prod that this change needs none; you are not asked again",
};

export const picked = (answer: unknown): answer is ConfirmPicked =>
  typeof answer === "object" &&
  answer !== null &&
  typeof (answer as Record<string, unknown>)["alternative"] === "string" &&
  Object.keys(answer).length === 1;

/** The reader clicked "No release note": nothing is posted; `decline` records it on prod where it can. */
export async function declined(
  answer: ConfirmPicked,
  decline: () => Promise<string>,
): Promise<string> {
  if (answer.alternative !== DECLINE.id)
    return `Not done: the card answered with an unknown choice "${answer.alternative}". Nothing was posted.`;
  return `The reader declined a release note for this change: no note is posted. ${await decline()}`;
}
