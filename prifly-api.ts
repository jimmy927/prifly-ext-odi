/**
 * A copy of prifly's extension contract (apps/desktop-host/src/extensions/api.ts
 * in jimmy927/prifly), kept here so this extension type-checks on its own.
 * `prompt`, `snooze` and `dialog` are the host methods this extension needs.
 */

import type {
  ConfirmAlternative,
  ConfirmFormField,
  ConfirmMail,
  ConfirmPicked,
} from "./prifly-confirm";
import type { ExtensionSecretsApi } from "./prifly-secrets";

export type { ConfirmAlternative, ConfirmFormField, ConfirmMail, ConfirmPicked };

export type DecorationTone = "good" | "warning" | "critical" | "info" | "muted";

/** A launcher button's glow: its colour, and a line for its hover ("3 open errors"). */
export type LauncherFlag = { tone: DecorationTone; hint?: string };

/** One of the icons the window has: see `DECORATION_ICONS` in `@prifly/wire`. */
export type DecorationIcon =
  | "server"
  | "cpu"
  | "gpu"
  | "hard-drive"
  | "cloud"
  | "box"
  | "zap"
  | "activity"
  | "dollar"
  | "clock"
  | "alert"
  | "check"
  | "link"
  | "chart"
  | "bug"
  | "bug-off"
  | "trello"
  | "life-buoy"
  | "artemis"
  | "dot";

/**
 * One item in a chip's or a machine card's menu: "Move to Doing" on a Trello
 * card, "Destroy box…" on a Vast.ai one.
 */
export type DecorationAction = {
  id: string;
  /** The menu's words: "Destroy box…". */
  label: string;
  /** Asked before it runs: what it will do and what is lost. */
  confirm?: string | undefined;
  /** Drawn in the danger colour. */
  destructive?: boolean | undefined;
  /**
   * Shown greyed out and not choosable: it does not apply now. Send it
   * disabled rather than leaving it out, so the menu's items keep their place.
   */
  disabled?: boolean | undefined;
  /**
   * What the reader picks before it runs. `"session"` opens prifly's session
   * picker — every session, ended and archived ones too, searchable — and the
   * action handler is called with the chosen one as its third argument.
   * Cancelling the picker calls nothing.
   */
  pick?: "session" | undefined;
  /**
   * The action is drawn once per period in the reader's Snooze times, this
   * its words with `{time}` in them ("Snooze until {time} after deploy"); the
   * action handler gets `<id>:<period>`, as in "after:5m". Only where
   * `api.features` includes "each-time": an older prifly refuses the item.
   */
  eachTime?: string | undefined;
};

/** What the reader picked for an action with `pick` set; see `DecorationAction.pick`. */
export type ActionPicked = { sessionId: string };

export type Decoration = {
  /** Stable within the extension, so the window keeps an item's place. */
  key: string;
  icon: DecorationIcon;
  /** A few words: "lc-box1 $0.42/h". */
  label: string;
  tone: DecorationTone;
  /** Shown on hover, one line each. */
  details: string[];
  /**
   * What a click on the item opens: a program in a terminal window of
   * prifly's own — `ssh` to a Vast.ai box. Run without a shell, as the reader.
   */
  terminal?: { title: string; command: string[] } | undefined;
  /** Where clicking the chip leads, in the reader's browser; left out, nowhere. */
  url?: string;
  /**
   * The item's menu, from its ▾ and from a right-click. Choosing one calls
   * the module's `action` export, or the handler given to `api.onAction`,
   * with the item's key and the action's id — after asking the reader
   * `confirm`, when it is not "".
   */
  actions?: DecorationAction[] | undefined;
  /**
   * Which of the extension's launchers can show this item whole by its `key`
   * (the module's `open`): a click on the chip then opens it inside prifly and
   * `url` moves to the chip's menu. Left out, the host picks the extension's
   * only launcher when it has one and `open` exists; name it only when there
   * are several.
   */
  launcher?: string | undefined;
  /**
   * The `id` of one of this extension's own panels (manifest `panels`) that
   * the item is the state of. Only for the `unclaimed` items of `show`: the
   * status bar then draws that panel's button instead of a chip.
   */
  panel?: string | undefined;
  /**
   * Also drawn, as a compact chip, in the session's git status row beside its
   * branch and commit. Where `api.features` includes "git-row-decorations";
   * an older prifly ignores it.
   */
  gitRow?: boolean | undefined;
};

/** What `api.askSnooze` asks: `until` left out, the card's default (3 days); the reader may change it. */
export type AskSnoozeSpec = { label: string; wake?: string; until?: number };

/**
 * The reader's answer. Not ok: `reason` is "cancelled" for a plain no, "gone"
 * when the session or extension went away, "replaced" when a later ask for the
 * same session took the card's place, "refused" for a spec that cannot be
 * asked, else the note the reader wrote on the card instead of a yes.
 */
export type AskSnoozeAnswer =
  | { ok: true; until: number; edited: boolean }
  | { ok: false; reason: string };

/**
 * What the extension says about one of its Snooze entries (manifest `snooze`)
 * on one session: `enabled` false greys it out; `detail` is the muted text on
 * its right — a short commit when choosable, the reason when not.
 */
export type SnoozeOption = { id: string; enabled: boolean; detail: string };

/** A column of a board, in the order the board has them. */
export type LaunchColumn = { id: string; name: string };

/** The colours a label may wear; see `LABEL_COLOURS` in `@prifly/wire`. */
export type LabelColour =
  | "red"
  | "orange"
  | "yellow"
  | "green"
  | "blue"
  | "purple"
  | "pink"
  | "grey";

/** What an item says about itself at a glance. */
export type LaunchBadges = {
  comments?: number;
  attachments?: number;
  checklistDone?: number;
  checklistTotal?: number;
  /** A date written as the extension would have it read — "24 Sep" — or "". */
  due?: string;
  dueDone?: boolean;
  dueLate?: boolean;
};

/** How often it happened over one period, as bars, oldest first. */
export type LaunchSpark = {
  /** Its name on the board's period switch: "1h", "24h", "7d". */
  period: string;
  counts: number[];
  /** Everything in the period, for the words beside the bars. */
  total?: number;
};

/** One thing a launcher can start a session from: a card, an issue, a ticket. */
export type LaunchChoice = {
  /** The extension's own name for it; handed back when the reader picks it. */
  key: string;
  title: string;
  /** What it is filed under, drawn as a column: a board's list. */
  group?: string;
  /** A line under the title: who is on it, when it is due. */
  detail?: string;
  /** Where it comes from, in code type, right under the title: a culprit. */
  sub?: string;
  /** How often it happened, one per period; the board switches between them. */
  sparks?: LaunchSpark[];
  tone?: DecorationTone;
  /** Picking it asks this first; what is typed reaches `launch` as `input`. */
  input?: { title: string; placeholder?: string };
  /** Where it lives, for the reader's own browser. */
  url?: string;
  /** Label colours, drawn as stripes across the top of the card. */
  stripes?: LabelColour[];
  /** What its right-click menu offers; answered by this module's `action`. */
  actions?: DecorationAction[];
  /** Who is on it; the window draws initials. */
  people?: string[];
  badges?: LaunchBadges;
  /** A session was already started from it; the board tints the card. */
  started?: boolean;
};

/**
 * What a launcher offers, as a board: the columns, and the items in them.
 * An extension that answers with a plain array has no columns, and the window
 * draws a list — which is what a launcher still being set up should give.
 * Only a board gets the filter field over it: a list of log-in steps has
 * nothing in it to search.
 */
export type LaunchBoard = {
  columns: LaunchColumn[];
  items: LaunchChoice[];
  /** Things to do to the launcher itself: "Switch board…", "Log out". */
  actions?: LaunchChoice[];
};

/** A file on an item: a picture to look at, or something to fetch elsewhere. */
export type LaunchItemFile = {
  /** This extension's own name for it, so two files called image.png are two. */
  id?: string;
  name: string;
  url?: string;
  /** The picture itself, as a `data:` URI, when it could be fetched. */
  data?: string;
  at?: string;
};

/** One thing somebody said on an item, oldest first. Markdown. */
export type LaunchItemNote = { by: string; at?: string; text: string };

/**
 * One item, read whole.
 *
 * The prose is Markdown; what is not prose — where it sits, who is on it,
 * what is attached, what has been said — is kept apart, so the window can lay
 * a ticket out as a ticket rather than as a page of text.
 */
export type LaunchItem = {
  title: string;
  url?: string;
  /** The column it sits in now, by id, and what that column is called. */
  column?: string;
  columnName?: string;
  labels?: { colour: LabelColour; name: string }[];
  people?: string[];
  due?: string;
  dueLate?: boolean;
  /** The description. */
  markdown: string;
  /** Checklists, as `- [x]` task lists under their own headings. */
  checklists?: string;
  files?: LaunchItemFile[];
  notes?: LaunchItemNote[];
};

/**
 * What a chosen thing becomes: the New session form, filled in — or, with an
 * empty prompt, nothing at all. An empty one leaves the chooser open, says
 * `message` and lists again, which is how a row can log the reader in or
 * choose which board to show instead of starting a session.
 */
export type Launch = {
  /** The session's first prompt — everything it needs to start. */
  prompt: string;
  /** Where to work; left out, the reader chooses as usual. */
  cwd?: string;
  /**
   * The machine `cwd` is on (a WSL distro, e.g. "wsl-ubuntu-20.04"); null or
   * left out for this host. A host without it looks for `cwd` here.
   */
  machine?: string | null;
  /** A suggested name for the session and its worktree. */
  name?: string;
  /** A line for the chooser, whether or not a session follows. */
  message?: string;
  /**
   * Pictures for the session's opening message — the screenshots on the card,
   * carried into the first turn rather than left as paths to open. png, jpeg,
   * gif or webp, base64, at most twenty.
   */
  images?: { mediaType: "image/png" | "image/jpeg" | "image/gif" | "image/webp"; data: string }[];
};

/**
 * A request from one of the extension's own windows (`panels` in the
 * manifest): the page fetched `api/<path>` beside itself. `query` is the
 * URL's query; `body` a POST's JSON, or null.
 */
export type PanelRequest = {
  path: string;
  query: Record<string, string>;
  body: unknown;
};

/** A cloud session of one of the Claude accounts connected to prifly. */
export type CloudSessionInfo = {
  id: string;
  /** The account that created it, and the only one that can read it back. */
  account: string;
  title: string;
  /** The repository its sandbox cloned, `https://github.com/o/r`, or "". */
  repo: string;
  model: string;
  /** Epoch ms. */
  createdAt: number;
  updatedAt: number;
};

/** The sessions on Anthropic's side, for an extension that reports on them. */
export type ExtensionCloud = {
  /** Every cloud session of every connected account; an account that cannot be read is left out. */
  sessions(): Promise<CloudSessionInfo[]>;
  /**
   * A cloud session's transcript: Claude Code's own stored lines, the same
   * shape as a local `~/.claude/projects` JSONL file's, oldest first.
   */
  transcript(account: string, sessionId: string): Promise<unknown[]>;
};

/** One plan limit of an account, as prifly's usage poller last read it. */
export type AccountLimitInfo = {
  /** The statusline's name: "5h" (5-hour session), "7d" (weekly, all models), "7F" … (weekly, one model). */
  label: string;
  /** "5-hour session", "Weekly, all models", "Weekly, Fable only". */
  title: string;
  /** Of the limit spent, 0–100 (can exceed 100). */
  usedPercent: number;
  /** When the window reopens, epoch ms; null when unknown. */
  resetsAt: number | null;
  /** The window's length in ms. */
  windowMs: number;
};

/**
 * The "Reset for free" offer (claude.ai Settings → Usage): free weekly-limit
 * resets on top of the plan. `left` sums every live grant's `resets_left`;
 * `usableNow`/`endsAt` are the soonest-expiring one's.
 */
export type AccountFreeReset = {
  left: number;
  usableNow: boolean;
  /** Epoch ms. */
  endsAt: number;
};

/** A Claude account prifly holds, with its limits. */
export type AccountInfo = {
  /** The login's email — stable across local and cloud, what readings are keyed by. */
  email: string;
  /** What the reader calls it; the email when they named it nothing. */
  label: string;
  /** New local sessions start on this account (the "new sessions" star in the accounts UI). */
  startsNewSessions: boolean;
  /** When its limits were last read successfully, epoch ms; null before the first good read. */
  readAt: number | null;
  /** Its limits as of `readAt`; [] before the first good read. */
  limits: AccountLimitInfo[];
  /** Its free resets as of `readAt`; null with none, or not read yet. */
  freeResets: AccountFreeReset | null;
};

/** A session the host knows, for an extension to match its things against. */
export type ExtensionSession = {
  id: string;
  title: string;
  cwd: string;
  state: string;
  /**
   * The machine the session's checkout is on (e.g. "wsl-ubuntu-20.04"); null or
   * absent for this host. Where `api.features` includes "git-there".
   */
  machine?: string | null;
  /**
   * The apps of the session's App tab and their state: `[]` with no runs,
   * absent for a history-only session. Where `api.features` includes
   * "session-apps".
   */
  apps?: { id: string; state: "starting" | "running" | "failed" | "stopped" }[];
};

/**
 * One machine an extension offers sessions to use — a rented Vast.ai box —
 * keyed within the extension the way a `Decoration` is. `os`/`arch`/`access`/
 * `notes`/`trust`/`capabilities`/`ownerSession` left out take `Machine`'s own
 * defaults (see `@prifly/wire`): `os` "other", `trust` "ask-first".
 */
export type ExtensionMachine = {
  key: string;
  kind?: "machine" | "provider" | "service";
  label: string;
  os?: string;
  arch?: string;
  /** The argv that runs a command there: `["ssh","root@1.2.3.4","-p","2222"]`. */
  exec?: string[];
  access?: string;
  trust?: "ask-first" | "use-freely";
  notes?: string;
  capabilities?: {
    name: string;
    state?: "present" | "absent" | "unknown";
    version?: string;
    detail?: string;
    probe?: string;
  }[];
  /** The session (or its first 8 characters) that rented or owns it, for whom it is use-freely. */
  ownerSession?: string;
  /** A line under the machine's name: "jimmy · leased until 14:30 · 1h 40m left". */
  status?: { text: string; tone?: DecorationTone };
  /**
   * The card's ▾ menu. Choosing one calls the extension's action handler
   * (`api.onAction` / the module's `action` export) with this machine's `key`
   * and the action's id, after asking `confirm` when it is not "".
   */
  actions?: DecorationAction[];
};

/** What `api.dialog` shows. */
export type DialogSpec = {
  sessionId?: string;
  title: string;
  description?: string;
  text: string;
  rows?: number;
  hint?: string;
  resetTo?: string;
  confirm: string;
  checkbox?: DialogCheckbox;
  /** Number fields in one row, in place of the text box. */
  numbers?: DialogNumber[];
};
export type DialogCheckbox = { label: string; checked?: boolean };
export type DialogNumber = {
  key: string;
  label: string;
  value: number;
  min?: number;
  max?: number;
};
/** A dialog with a checkbox, confirmed. */
export type DialogAnswer = { text: string; checked: boolean };
/** A dialog with number fields, confirmed: each field's value by its `key`, clamped to its range. */
export type DialogNumbersAnswer = DialogAnswer & { numbers: Record<string, number> };

/** A card asking the reader before a write; see `ExtensionApi.chooseMail`. */
export type ConfirmSpec = {
  /** What the write is, in a few words. */
  title: string;
  /** What will happen, in a line or two, shown large. */
  summary: string;
  /** The human part, shown by a prifly that cannot draw `mail`. */
  content?: string;
  /** The technical part, folded under "Details". */
  details: string;
  /**
   * Tabs of self-contained HTML drawn sandboxed beside the content, e.g. how
   * the thing will look to its readers. Where `api.features` includes
   * "confirm-previews"; an older prifly ignores them.
   */
  previews?: { label: string; html: string }[];
  /** The label of the content (edit) tab; "Text" when left out. Where "confirm-previews". */
  contentLabel?: string;
  /**
   * Labelled fields drawn in place of `content` (in its tab, with `previews`):
   * what `api.confirmForm` asks the reader to fill in. A prifly that predates
   * it shows `content` and `details` only, so keep them filled. Where
   * `api.features` includes "confirm-form".
   */
  form?: ConfirmFormField[];
  /**
   * Extra buttons beside Confirm and Cancel: a click resolves the call with
   * `{ alternative: id }` (`ConfirmPicked`) instead of its usual value. Where
   * `api.features` includes "confirm-alternatives"; an older prifly ignores
   * them and never answers with one.
   */
  alternatives?: ConfirmAlternative[];
  /** The session to ask over, as for `DialogSpec`; left out, the running tool call's. */
  sessionId?: string;
};

/** What an extension tool asks the reader: prifly's pick card. */
export type ExtensionPick = {
  title: string;
  columns: string[];
  rows: string[][];
  /** The button's word, default "Choose". */
  action?: string;
};

/** The reader's answer: the row they chose. Null: none of these. */
export type ExtensionPickAnswer = { row: number; amount: number | null } | null;

export type ExtensionToolContext = {
  /** The full id of the session that called the tool. */
  session: string;
  /** Show a pick card in that session and wait for the reader. */
  pick(request: ExtensionPick): Promise<ExtensionPickAnswer>;
  /** Aborted when the session or the call goes away. */
  signal: AbortSignal;
};

export type ExtensionTool = {
  /** `^[a-z][a-z0-9_]{0,47}$`; the session sees it as `mcp__prifly__<name>`. */
  name: string;
  description: string;
  /** A JSON Schema object for the arguments. */
  inputSchema: Record<string, unknown>;
  /** The text the tool returns. A throw is returned as an MCP tool error with its message. */
  call(args: Record<string, unknown>, ctx: ExtensionToolContext): Promise<string>;
};

/** Added to `ExtensionApi`. Absent on an older prifly: call it as `api.tools?.register(...)`. */
export type ExtensionToolsApi = {
  /** Replace every tool this extension serves, as `mcp__prifly__<name>`. */
  register(tools: ExtensionTool[]): void;
};

/** Added to `ExtensionApi`. Absent on an older prifly: call it as `api.vault?.read(...)`. */
export type ExtensionVaultApi = {
  /**
   * The token of the vault entry `name`, an `api-token` entry the reader keeps
   * in prifly's vault. Null when there is no such entry, it is another kind,
   * the manifest's `vault` list does not name it, or its level is not 1.
   */
  read(name: string): Promise<string | null>;
};

export type ExtensionApi = {
  /** What this prifly accepts beyond the first version, by name: "open-url" … Absent on an older one. */
  features?: readonly string[];
  /** This extension's own secrets ("secrets" in features), see prifly-secrets.ts. */
  secrets?: ExtensionSecretsApi;
  /**
   * Called whenever a session's app list or any app's state changes, with that
   * session; not at activation (read `sessions()` once at start). One handler
   * per extension. Where `api.features` includes "session-apps"; absent on an
   * older prifly.
   */
  onSessionApps?: (handler: (session: ExtensionSession) => void) => void;
  /**
   * Open `url` (http or https) in the reader's own browser; whether one opened.
   * Where `api.features` includes "open-url"; absent on an older prifly.
   */
  openUrl?: (url: string) => Promise<boolean>;
  /**
   * Run one git command in `cwd`, where the checkout is: `machine` null or
   * absent is this host, a machine id runs it there through its node agent.
   * Where `api.features` includes "git-there"; absent on an older prifly.
   */
  git?: (
    cwd: string,
    args: string[],
    machine?: string | null,
  ) => Promise<{ code: number; out: string; err: string }>;
  /**
   * The vault's API tokens this extension's manifest names under `vault`.
   * Absent on a prifly host older than "extension vault".
   */
  vault?: ExtensionVaultApi;
  /**
   * The values of the settings the manifest declares, current at each read.
   * Where `api.features` includes "settings"; absent on an older prifly.
   */
  settings?: Readonly<Record<string, boolean | number | string | string[]>>;
  /** MCP tools this extension serves to every session; see `ExtensionToolsApi`. */
  tools?: ExtensionToolsApi;
  /**
   * Replace everything this extension shows. `bySession` is keyed by a
   * session id or any unique start of one (a label has room for 8 characters);
   * items for an id no session has, and `unclaimed`, go to the status bar.
   */
  show(bySession: Record<string, Decoration[]>, unclaimed: Decoration[]): void;
  /**
   * Replace the extension's entries in each session's Snooze submenu, the
   * whole map each time. Keyed like `show`'s `bySession`; an entry the manifest
   * declares but a session's list leaves out is not offered on that session.
   */
  snoozeOptions(bySession: Record<string, SnoozeOption[]>): void;
  /**
   * Make the launcher `launchId`'s button glow in `tone`'s colour, `hint`
   * added to its hover — something waiting behind it, such as open errors.
   * Null puts it out.
   */
  flag(launchId: string, flag: LauncherFlag | null): void;
  /**
   * Tell the reader something that cannot wait for them to look at a chip:
   * "lc-box3 is destroyed in 15 min unless its lease is extended". Shown as a
   * notice in the window until dismissed — and by the OS, where the window
   * may raise its notifications and does not have the focus — under the
   * extension's name, in `tone`'s colour ("info" when left out). `session`, a
   * session id or any unique start of one, makes a click on it open that
   * session. Also a line in the host's log, under `ext.<id>.notify`.
   */
  notify(text: string, options?: { tone?: DecorationTone; session?: string }): void;
  /**
   * Replace every machine this extension offers sessions to use, the whole
   * list each time — its rented boxes, and a `provider`-kind machine for
   * itself when it can rent more. Ids are namespaced `ext:<extension id>:<key>`
   * before a session sees them, so an extension needs only its own `key` to
   * be unique.
   */
  machines: { report(items: ExtensionMachine[]): void };
  /**
   * Carry out an action the reader chose from an item's right-click menu, or
   * from the ▾ on one of this extension's machine cards (its machine `key`).
   * What it returns is shown to them ("Destroyed lc-box1"); what it throws is
   * shown as the failure. One handler per extension; a second call replaces it.
   */
  onAction(
    handler: (key: string, action: string, picked?: ActionPicked) => Promise<string> | string,
  ): void;
  /** The sessions on this machine the host knows now. */
  sessions(): ExtensionSession[];
  /**
   * Send a session a `<prifly-notice>` with `text`. An ended session is
   * resumed, and its snooze is cleared. `delivered` is false when it could
   * not be sent. `event` marks the notice as a structured event (`sha` is 7–40
   * hex characters); a host that predates it ignores the argument.
   */
  prompt(
    sessionId: string,
    text: string,
    event?: { kind: string; sha: string },
  ): Promise<{ delivered: boolean }>;
  /**
   * Snooze a session: `until` an epoch ms, or null until this extension wakes
   * it (with `prompt`). Null for the whole argument ends the snooze.
   */
  snooze(sessionId: string, snooze: { until: number | null; label?: string } | null): void;
  /**
   * Show the reader prifly's snooze card; resolves when they answer, maybe
   * hours on. Where `api.features` includes "ask-snooze"; absent on an older
   * prifly. With it, `snooze` is refused outside a handler for the reader's
   * clicks: a request from a session or a timer must come through here.
   */
  askSnooze?: (sessionId: string, spec: AskSnoozeSpec) => Promise<AskSnoozeAnswer>;
  /**
   * Ask the reader for a text in a dialog. Resolves with the text they
   * confirmed, or null when they cancelled. With `checkbox`, a labelled box
   * sits between the hint and the buttons and it resolves with
   * `{ text, checked }` instead. With `numbers`, labelled number inputs
   * replace the textarea and it resolves with `{ text, checked, numbers }`,
   * `numbers` keyed by each field's `key`.
   *
   * Here, unlike in prifly, the `numbers` form may also resolve with a
   * `string`: a prifly from before number fields ignores them, shows the text
   * box and answers with its text.
   */
  dialog(
    spec: DialogSpec & { numbers: DialogNumber[] },
  ): Promise<DialogNumbersAnswer | string | null>;
  dialog(spec: DialogSpec & { checkbox: DialogCheckbox }): Promise<DialogAnswer | null>;
  dialog(spec: DialogSpec): Promise<string | null>;
  /**
   * Ask the reader what to do with a mail: a card over the session whose tool
   * call is running, the mail drawn as it goes out, with "Save as draft" and
   * "Send now". "draft" or "send", null on Cancel or feedback (the host then
   * answers the call with the reader's note). Where `api.features` includes
   * "choose-mail"; absent on an older prifly.
   */
  chooseMail?: (spec: ConfirmSpec & { mail: ConfirmMail }) => Promise<"draft" | "send" | null>;
  /**
   * `chooseMail` with the mail's subject and plain-text body (`mail.text`)
   * editable on the card; `[picture N]` marker lines stay as text in the
   * field. Resolves with the choice and the subject and text as the reader
   * left them, null on Cancel or feedback. Where `api.features` includes
   * "choose-mail-edit"; absent on an older prifly.
   */
  chooseMailEdit?: (
    spec: ConfirmSpec & { mail: ConfirmMail },
  ) => Promise<{ choice: "draft" | "send"; subject: string; text: string } | null>;
  /**
   * Ask the reader before a write: a card over the session whose tool call is
   * running with Confirm and Cancel; true only on Confirm. Where
   * `api.features` includes "confirm"; absent on an older prifly.
   */
  confirm?: (spec: ConfirmSpec) => Promise<boolean | ConfirmPicked>;
  /**
   * `confirm` with the text the reader may change: `content` (required) is
   * drawn as an editable box. Resolves with the text as the reader left it on
   * Confirm, null on Cancel or feedback (the host then answers the call with
   * the reader's note). Where `api.features` includes "confirm-edit"; absent
   * on an older prifly.
   */
  confirmEdit?: (spec: ConfirmSpec & { content: string }) => Promise<string | null | ConfirmPicked>;
  /**
   * `confirm` with a form the reader fills in: the same card, `form`'s
   * fields drawn in place of `content` (in its tab, with `previews`).
   * Resolves with every field's value as the reader left it, by `key`, when
   * they Confirm; null on Cancel, on feedback and on every no `confirm`
   * answers false to. Confirm stays off while a `required` field is empty.
   * Where `api.features` includes "confirm-form".
   */
  confirmForm?: (
    spec: ConfirmSpec & { form: ConfirmFormField[] },
  ) => Promise<Record<string, string> | null | ConfirmPicked>;
  /** A line in the host's log, under `ext.<id>.<event>`. */
  log(event: string, fields?: Record<string, string | number | boolean | null>): void;
  /** The extension's own folder: where it keeps its config. */
  folder: string;
  /**
   * The folders its programs are in, first on the PATH of every session
   * prifly runs: its manifest's `bin`, and the `bin` of the `.venv` prifly
   * builds from its `pyproject.toml` and `uv.lock` (prifly brings uv and the
   * Python; the extension ships neither).
   */
  paths: readonly string[];
  /** The cloud sessions of the accounts connected to prifly, read with their own tokens. */
  cloud: ExtensionCloud;
  /**
   * Every Claude account prifly holds limits for — local logins and cloud-only
   * logins, one entry per email — as the host's pollers last read them. No
   * call leaves the machine: it answers from what the pollers already hold,
   * so asking often costs nothing and shows a new reading at most every poll.
   */
  accounts(): AccountInfo[];
};
