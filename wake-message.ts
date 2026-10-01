/**
 * Which message a "Snooze until deployed" wakes the session with: the
 * reader's standing one when they saved it ("Always this one"), else what
 * they type into the dialog. Shared by the chip, the Snooze submenu and
 * `odi-snooze-until-deployed`, so all three agree.
 */

import { DEFAULT_MESSAGE } from "./deploy";
import type { DialogAnswer, DialogSpec } from "./prifly-api";

export const ALWAYS_THIS_ONE = "Always this one";

type Ask = (
  spec: DialogSpec & { checkbox: { label: string; checked?: boolean } },
) => Promise<DialogAnswer | null>;

/**
 * The text to snooze with, or null when the reader cancelled. With a standing
 * message and no `change`, no dialog opens. Otherwise the dialog opens (on the
 * standing message when there is one, its box checked) and the box decides:
 * checked saves the text as the standing message, unchecked clears it.
 */
export async function wakeMessage(
  standing: { wakeMessage: string | null },
  ask: Ask,
  dialog: Omit<DialogSpec, "text" | "checkbox" | "resetTo">,
  change = false,
): Promise<string | null> {
  if (standing.wakeMessage !== null && !change) return standing.wakeMessage;
  const answer = await ask({
    ...dialog,
    text: standing.wakeMessage ?? DEFAULT_MESSAGE,
    resetTo: DEFAULT_MESSAGE,
    checkbox: { label: ALWAYS_THIS_ONE, checked: standing.wakeMessage !== null },
  });
  if (answer === null) return null;
  standing.wakeMessage = answer.checked ? answer.text : null;
  return answer.text;
}
