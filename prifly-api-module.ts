/** What the extension's module exports; split from `prifly-api.ts`, which is at its line limit. */
import type {
  ActionPicked,
  ExtensionApi,
  Launch,
  LaunchBoard,
  LaunchChoice,
  LaunchItem,
  PanelRequest,
} from "./prifly-api";

export type ExtensionModule = {
  activate: (api: ExtensionApi) => (() => void) | undefined | Promise<(() => void) | undefined>;
  /**
   * What the launcher `launchId` offers now, narrowed by what the reader has
   * typed. Called on every keystroke's worth of typing, so answer from what is
   * already in hand rather than asking the network each time.
   */
  choices?: (
    launchId: string,
    query: string,
  ) => LaunchChoice[] | LaunchBoard | Promise<LaunchChoice[] | LaunchBoard>;
  /** One item, written out: its text, its conversation, its pictures. */
  open?: (launchId: string, key: string) => LaunchItem | Promise<LaunchItem>;
  /** An item dragged into another column, by that column's `id`. */
  move?: (launchId: string, key: string, column: string) => void | Promise<void>;
  /**
   * The chosen one, as a session would start from it, with what was typed into
   * its row. `again` is true when the reader asked for it from a session that
   * was already started from this item — another one, on purpose.
   */
  launch?: (
    launchId: string,
    key: string,
    input: string,
    how: { again: boolean },
  ) => Launch | Promise<Launch>;
  /**
   * The session that launch became, once it is running — where a card learns
   * which session is its. Only for a launch the reader went through with.
   */
  launched?: (launchId: string, key: string, sessionId: string) => void | Promise<void>;
  /** The reader chose the Snooze entry `entryId` on that session; only called while its option is enabled. */
  snooze?: (entryId: string, sessionId: string) => void | Promise<void>;
  /**
   * An item from a chip's or a board card's menu, by its `key`; what it
   * returns is said to the reader. `picked` is the session the reader chose,
   * for an action with `pick: "session"`.
   */
  action?: (
    key: string,
    actionId: string,
    picked?: ActionPicked,
  ) => string | undefined | Promise<string | undefined>;
  /**
   * What one of its windows asks for: `panelId` names the manifest's panel.
   * Answered as JSON; a throw becomes a 500 whose body is `{ error }`.
   */
  panel?: (panelId: string, request: PanelRequest) => unknown;
};
