import { short, snoozeLabel } from "./deploy";
import type { AskSnoozeAnswer, ExtensionApi } from "./prifly-api";
import type { Snooze } from "./queue";
import { type State, writeState } from "./state";

type At = { api: ExtensionApi; state: State };

/**
 * Requests from `odi-snooze-until-deployed`, each handled apart: one that fails
 * is logged and never costs the others in the same drain. Resolves when every
 * card is answered, which the tick does not wait for.
 */
export function queueAll(at: At, requests: Snooze[]): Promise<unknown[]> {
  return Promise.all(
    requests.map(async (request) => {
      try {
        await queue(at, request);
      } catch (caught) {
        at.api.log("snooze_request_failed", {
          session: request.sessionId,
          message: String(caught),
        });
      }
    }),
  );
}

/**
 * A snooze a session asked for: the entry is kept at once, so the deploy wakes
 * it, and the reader is shown prifly's snooze card. Their no drops the entry
 * and tells the session. A prifly without the card still allows `snooze` here.
 */
async function queue(at: At, request: Snooze): Promise<void> {
  at.state.snoozes = [
    ...at.state.snoozes.filter((entry) => entry.sessionId !== request.sessionId),
    request,
  ];
  const label = snoozeLabel(request.sha, request.delayMs);
  const { api } = at;
  if (api.features?.includes("ask-snooze") !== true || typeof api.askSnooze !== "function") {
    try {
      api.snooze(request.sessionId, { until: null, label });
    } catch (caught) {
      api.log("snooze_failed", { session: request.sessionId, message: String(caught) });
    }
    return;
  }
  let answer: AskSnoozeAnswer;
  try {
    answer = await api.askSnooze(request.sessionId, { label });
  } catch (caught) {
    api.log("ask_snooze_failed", { session: request.sessionId, message: String(caught) });
    return;
  }
  const current = at.state.snoozes.includes(request);
  if (answer.ok) {
    // Woken or dropped while the card was up, with no entry left for the session: it must not
    // sleep on with nothing to wake it. A newer entry (the reader's chip) keeps its own snooze.
    if (!at.state.snoozes.some((entry) => entry.sessionId === request.sessionId)) {
      api.snooze(request.sessionId, null);
    }
    return;
  }
  // A later ask took the card's place, or the session is gone: nothing to say.
  if (answer.reason === "replaced" || answer.reason === "gone" || !current) return;
  at.state.snoozes = at.state.snoozes.filter((entry) => entry !== request);
  await writeState(api.folder, at.state);
  await api.prompt(request.sessionId, declinedText(request, answer.reason));
}

function declinedText(request: Snooze, reason: string): string {
  const what = `The reader declined to snooze this session until ${short(request.sha)} is live`;
  const after = "It will not be woken after the deploy.";
  if (reason === "cancelled") return `${what}. ${after}`;
  if (reason === "refused") return `${what}: prifly could not show the snooze card. ${after}`;
  return `${what}, and wrote: ${reason}\n${after}`;
}
