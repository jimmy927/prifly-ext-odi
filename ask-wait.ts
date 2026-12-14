/** The dialog behind "Custom delay after deploy…". */

import { parseWait, WAIT_FIELDS, waitFromFields } from "./deploy";
import type { ExtensionApi } from "./prifly-api";

/**
 * "Custom delay after deploy…": how long after the deploy to wake, as days,
 * hours and minutes (`WAIT_FIELDS`); null when the reader cancelled. A prifly
 * without number fields answers with the text box's text instead, which is
 * then read, and asked again, as a typed wait.
 */
export async function askWait(
  at: { api: ExtensionApi },
  sessionId: string,
): Promise<number | null> {
  const answer = await at.api.dialog({
    sessionId,
    title: "Snooze until a while after deploy",
    description: "How long after prod's x-app-version contains this session's commit to wake it.",
    text: "2",
    rows: 1,
    hint: "Wakes that long after it is live.",
    confirm: "Next",
    numbers: WAIT_FIELDS,
  });
  if (answer === null) return null;
  if (typeof answer !== "string") return waitFromFields(answer.numbers);
  return askTypedWait(at, sessionId, answer);
}

/** The text box: a number of days, or with a unit (`parseWait`), asked until it reads as one. */
async function askTypedWait(
  at: { api: ExtensionApi },
  sessionId: string,
  typed: string,
): Promise<number | null> {
  let text = typed;
  let problem = "";
  for (;;) {
    const ms = parseWait(text);
    if (ms !== null) return ms;
    problem = `"${text.trim()}" is not a wait. `;
    const answer = await at.api.dialog({
      sessionId,
      title: "Snooze until a while after deploy",
      description: `${problem}How long after the deploy to wake this session: a number of days, or with a unit.`,
      text,
      rows: 1,
      hint: "2 = two days · 1.5 · 3d · 12h · 90m — at most 60 days.",
      confirm: "Next",
    });
    if (answer === null) return null;
    text = answer;
  }
}
