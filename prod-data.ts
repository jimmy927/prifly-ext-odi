/**
 * The "Prod data" chip: a session whose App-tab app `odi-prod` is starting or
 * running has a dev stack pointed at prod's database, Elasticsearch, RabbitMQ
 * and Loki. Any session with such an app gets it: the app id is ODI-specific.
 */
import type { Decoration, ExtensionApi, ExtensionSession } from "./prifly-api";

export const PROD_APP = "odi-prod";
export const PROD_DATA_KEY = "prod-data";

/** The ids of the sessions whose `odi-prod` app is starting or running. */
export function prodDataSessions(
  sessions: readonly ExtensionSession[],
  features: readonly string[] | undefined,
): string[] {
  if (!features?.includes("session-apps")) return [];
  return sessions
    .filter((session) =>
      session.apps?.some(
        (app) => app.id === PROD_APP && (app.state === "starting" || app.state === "running"),
      ),
    )
    .map((session) => session.id);
}

export function prodDataChip(): Decoration {
  return {
    key: PROD_DATA_KEY,
    icon: "alert",
    label: "Prod data",
    tone: "warning",
    details: [
      "This session's odi-prod app runs against prod's database, Elasticsearch, RabbitMQ and Loki: every click writes to prod.",
    ],
  };
}

/** The chip on each session `prodDataSessions` names, to merge into the banner decorations. */
export function addProdDataChips(
  bySession: Record<string, Decoration[]>,
  api: Pick<ExtensionApi, "features" | "sessions">,
): void {
  for (const id of prodDataSessions(api.sessions(), api.features)) {
    bySession[id] = [...(bySession[id] ?? []), prodDataChip()];
  }
}
