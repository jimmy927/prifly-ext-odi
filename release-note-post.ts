/**
 * Posting an approved release note: when the reader confirms on the card, this
 * extension itself runs `python manage.py post_release_note <folder> [--commit
 * <sha>]` in the session's ODI checkout. The release-notes token is this
 * extension's own secret (setting `releaseNotesToken`), handed to the child
 * only through its environment and scrubbed from whatever it printed. A
 * session never sees it and never runs the command.
 */

import { existsSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import { commonDir, topLevel } from "./git";
import type { ExtensionApi } from "./prifly-api";
import { configuredWslMachine } from "./release-note-preview";

export const TOKEN_SETTING = "releaseNotesToken";
export const TOKEN_ENV = "ODI_RELEASE_NOTES_TOKEN";

/** Placeholders so ODI's settings import in a checkout without secrets; the command never uses them. */
const SETTINGS_DEFAULTS: Record<string, string> = {
  DJANGO_SECRET_KEY: "unused-by-post_release_note",
  DJANGO_SALT_KEY: "unused-by-post_release_note",
  DATABASES_DEFAULT_PASSWORD: "unused-by-post_release_note",
  DATABASES_DEFAULT_HOST: "127.0.0.1",
};

/** The answer, exactly, when no token is stored: one line, and no card is shown. */
export const NO_TOKEN =
  "No release-notes token: add it in Settings → Extensions → ODI deploys → Release-notes token.";

export type Spawned = { code: number; output: string };
/** Run `cmd` in `cwd` with exactly `env`; awaited, never a synchronous spawn. Tests pass a fake. */
export type PostSpawn = (
  cmd: string[],
  options: { cwd: string; env: Record<string, string | undefined> },
) => Promise<Spawned>;

/** A manage.py that outlasts this is killed and reported as not posted. */
const TIMEOUT_MS = 120_000;

export const bunSpawn: PostSpawn = async (cmd, { cwd, env }) => {
  const child = Bun.spawn(cmd, {
    cwd,
    env,
    stdin: "ignore",
    stdout: "pipe",
    stderr: "pipe",
    // The host runs detached with no console: without this every child opens a window.
    windowsHide: true,
    timeout: TIMEOUT_MS,
  });
  const [out, err, code] = await Promise.all([
    new Response(child.stdout).text(),
    new Response(child.stderr).text(),
    child.exited,
  ]);
  const killed =
    child.signalCode === null
      ? ""
      : `\n[killed by ${child.signalCode}: no exit within ${TIMEOUT_MS / 1000} s]`;
  return { code, output: out + err + killed };
};

/** A landed commit's sha as typed by a session: 7 to 40 hex digits, so it cannot carry an argument. */
export function checkCommit(value: unknown): string | null {
  if (value === undefined || value === null || value === "") return null;
  if (typeof value !== "string" || !/^[0-9a-f]{7,40}$/i.test(value))
    throw new Error(
      "commit must be the sha (7 to 40 hex digits) of the landed master commit the note describes. Post nothing.",
    );
  return value;
}

/** The token this extension keeps, or null: none stored, or a prifly without `api.secrets`. */
export async function storedToken(
  api: Pick<ExtensionApi, "features" | "secrets">,
): Promise<string | null> {
  const features = api.features ?? [];
  if (!features.includes("secrets") || !features.includes("setting-secret")) return null;
  const token = (await api.secrets?.get(TOKEN_SETTING)) ?? null;
  return token === null || token.trim() === "" ? null : token.trim();
}

/** Every occurrence of `token` in `text` replaced. */
export const scrub = (text: string, token: string): string => text.replaceAll(token, "[redacted]");

/** `wsl-ubuntu-20.04` is the distro `ubuntu-20.04` (wsl.exe takes its name in any case). */
const distroOf = (machine: string): string | null => /^wsl-(.+)$/.exec(machine)?.[1] ?? null;

export type Target = {
  /** The folder as the machine holding it sees it. */
  folder: string;
  /** The session's checkout, on that same machine. */
  cwd: string;
  machine: string | null;
  commit: string | null;
};

/** The folder's own name: the last path segment, whichever separator the machine uses. */
export const folderName = (folder: string): string =>
  folder
    .replace(/[\\/]+$/, "")
    .split(/[\\/]/)
    .pop() ?? folder;

/**
 * A WSL session's checkout is a posix path, and the host may report no machine for it. On a Windows
 * host that checkout is in the configured WSL distro, not on this host. Anything else is as given.
 */
export function resolveMachine(
  at: { cwd: string; machine: string | null },
  platform: string,
): string | null {
  if (at.machine === null && platform === "win32" && at.cwd.startsWith("/"))
    return configuredWslMachine();
  return at.machine;
}

export type Ran =
  | { started: true; shown: string; code: number; output: string }
  /** `why` finishes "Not ...: " sentences, already scrubbed. */
  | { started: false; why: string };

const pythonIn = (folder: string, posix: boolean): string =>
  posix
    ? `${folder.replace(/\/+$/, "")}/.venv/bin/python`
    : join(folder, ".venv", "Scripts", "python.exe");

/** The repository's main checkout when `cwd` is a linked worktree: the git common dir's parent. */
async function mainCheckout(cwd: string, machine: string | null): Promise<string | null> {
  const common = await commonDir(cwd, machine).catch(() => null);
  const match = common === null ? null : /^(.+?)[\\/]+\.git[\\/]*$/.exec(common);
  return match?.[1] ?? null;
}

/** Whether `python` runs on the machine holding it: a probe through `spawn` for posix paths. */
async function hasPython(
  spawn: PostSpawn,
  python: string,
  at: { machine: string | null },
  platform: string,
): Promise<boolean> {
  if (at.machine === null && platform === "win32") return existsSync(python);
  let cmd = ["test", "-x", python];
  if (at.machine !== null) {
    const distro = distroOf(at.machine);
    if (distro === null || platform !== "win32") return true; // runManage refuses this machine itself
    cmd = ["wsl.exe", "-d", distro, "--exec", ...cmd];
  }
  try {
    return (await spawn(cmd, { cwd: at.machine === null ? "." : homedir(), env: {} })).code === 0;
  } catch {
    return true; // the probe could not run: let the real command report why
  }
}

/**
 * The checkout's own venv python, else the main checkout's (a worktree often
 * has none), else a refusal. Never a bare `python`: that is the system one without Django.
 */
async function findPython(
  spawn: PostSpawn,
  at: { cwd: string; machine: string | null },
  platform: string,
): Promise<string | { why: string }> {
  const posix = at.machine !== null || platform !== "win32";
  const own = pythonIn(at.cwd, posix);
  if (await hasPython(spawn, own, at, platform)) return own;
  const main = await mainCheckout(at.cwd, at.machine);
  if (main !== null && main !== at.cwd.replace(/[\\/]+$/, "")) {
    const other = pythonIn(main, posix);
    if (await hasPython(spawn, other, at, platform)) return other;
  }
  return {
    why: `no Python environment in ${at.cwd}${main === null ? "" : ` or ${main}`}.`,
  };
}

/**
 * Run `manage.py <args>` in the checkout and return what it printed. The
 * token is in the child's environment only (for a WSL checkout, passed
 * through WSLENV, never as an argument), and every occurrence of it in the
 * output is replaced. A failed start or a machine this host cannot reach is
 * `started: false`.
 */
export async function runManage(
  spawn: PostSpawn,
  token: string,
  at: { cwd: string; machine: string | null },
  args: string[],
  platform: string,
): Promise<Ran> {
  at = { cwd: at.cwd, machine: resolveMachine(at, platform) };
  // The session may sit in a subfolder (frontend/, core/logic/): manage.py and the venv are at the checkout's top.
  const root = (await topLevel(at.cwd, at.machine).catch(() => null)) ?? at.cwd;
  at = { cwd: root, machine: at.machine };
  const found = await findPython(spawn, at, platform);
  if (typeof found !== "string") return { started: false, why: found.why };
  const python = found;
  const shown = `${python} ${args.join(" ")}`;
  const env: Record<string, string | undefined> = { ...process.env, [TOKEN_ENV]: token };
  // The commands only POST to prod over HTTP, but Django settings refuse to import without
  // these secrets (a worktree has no local_passwords.py or .env) and default the DB host to prod.
  // Fill only what is unset or empty, never overwrite, and pin the DB host to localhost.
  const added = [TOKEN_ENV];
  for (const [name, value] of Object.entries(SETTINGS_DEFAULTS)) {
    if (env[name]) continue;
    env[name] = value;
    added.push(name);
  }
  let cmd = [python, ...args];
  let cwd = at.cwd;
  if (at.machine !== null) {
    const distro = distroOf(at.machine);
    if (distro === null || platform !== "win32")
      return {
        started: false,
        why: `the checkout is on ${at.machine}, which this host cannot run a command on.`,
      };
    // wsl.exe carries the named variables into the distro without putting the token in an argument.
    env["WSLENV"] = [env["WSLENV"], ...added].filter(Boolean).join(":");
    // --exec runs the program without the distro's shell: free text in an argument (a reason, a subject) is never expanded.
    cmd = ["wsl.exe", "-d", distro, "--cd", at.cwd, "--exec", ...cmd];
    // --cd moves into the distro; the host-side child needs a folder that exists on this host.
    cwd = homedir();
  }
  try {
    const ran = await spawn(cmd, { cwd, env });
    return { started: true, shown, code: ran.code, output: scrub(ran.output, token).trim() };
  } catch (caught) {
    return { started: false, why: `${shown} could not run (${scrub(String(caught), token)}).` };
  }
}

/** The last `ODI-RESULT {json}` line post_release_note printed, or null: lines around it (Django's settings warnings, log lines) are ignored. */
export function parseResult(output: string): Record<string, unknown> | null {
  const line = output
    .split("\n")
    .map((one) => one.trim())
    .findLast((one) => one.startsWith(RESULT_MARK));
  if (line === undefined) return null;
  try {
    const parsed: unknown = JSON.parse(line.slice(RESULT_MARK.length));
    return typeof parsed === "object" && parsed !== null && !Array.isArray(parsed)
      ? (parsed as Record<string, unknown>)
      : null;
  } catch {
    return null;
  }
}

export const RESULT_MARK = "ODI-RESULT ";

export const orNone = (output: string): string => (output === "" ? "(no output)" : output);

/** Said when a note with this folder is on prod already: an edit is a tool of its own. */
export const exists = (name: string): string =>
  `Not posted: a note ${name} is already on prod. Nothing was changed. To change it, call odi_releasenote_edit with this folder; for a new note use a new folder name.`;

/**
 * Create the note as a draft on prod and say what happened, as text for the
 * session. A non-zero exit, a failed start or a machine this host cannot reach
 * says "Not posted"; a folder already on prod points at odi_releasenote_edit.
 */
export async function postNote(
  spawn: PostSpawn,
  token: string,
  target: Target,
  platform: string = process.platform,
): Promise<string> {
  const args = ["manage.py", "post_release_note", target.folder];
  if (target.commit !== null) args.push("--commit", target.commit);
  const ran = await runManage(spawn, token, target, args, platform);
  if (!ran.started)
    return `Not posted: ${ran.why} The reader approved the note, but it is not on prod.`;
  const name = folderName(target.folder);
  const result = parseResult(ran.output);
  if (result?.["status"] === "exists" || (ran.code !== 0 && ran.output.includes("already exists")))
    return exists(name);
  if (ran.code !== 0)
    return `Not posted: ${ran.shown} exited with code ${ran.code}; the reader approved the note, but it is not on prod. Output:\n${orNone(ran.output)}`;
  return `Posted as a draft on prod: ${ran.shown} (exit code 0). Output:\n${orNone(ran.output)}\nCommit nothing; the note lives on prod, not in git.`;
}

/**
 * Record on prod that these landed commits need no release note
 * (`manage.py skip_release_note`; it prints `skipped <sha>` or `already
 * skipped <sha>` per sha), and say what happened, as text for the session. A
 * non-zero exit, a failed start or a machine this host cannot reach says
 * "Not recorded". `subject` goes along only when given (one commit).
 */
export async function skipCommits(
  spawn: PostSpawn,
  token: string,
  at: { cwd: string; machine: string | null },
  shas: string[],
  reason: string,
  decidedBy: string,
  subject?: string,
  platform: string = process.platform,
): Promise<string> {
  const args = [
    "manage.py",
    "skip_release_note",
    ...shas,
    // The equals form keeps a value that starts with "-" from being read as an option.
    `--reason=${reason}`,
    `--decided-by=${decidedBy}`,
  ];
  if (subject !== undefined && subject !== "") args.push(`--subject=${subject}`);
  const ran = await runManage(spawn, token, at, args, platform);
  if (!ran.started) return `Not recorded: ${ran.why} Nothing was recorded on prod.`;
  if (ran.code !== 0) {
    if (ran.output.includes("Unknown command"))
      return "Not recorded: the session's ODI checkout predates `skip_release_note` (Django: Unknown command). Merge origin/master into it and try again. Nothing was recorded on prod.";
    return `Not recorded: ${ran.shown} exited with code ${ran.code}. Output:\n${orNone(ran.output)}`;
  }
  const lines = ran.output.split("\n").map((line) => line.trim());
  const found = shas.map((sha) => {
    const seen = (prefix: string) =>
      lines.some((line) => {
        if (!line.startsWith(prefix)) return false;
        const printed = line.slice(prefix.length).trim().toLowerCase();
        return (
          printed.length >= 7 &&
          (printed.startsWith(sha.toLowerCase()) || sha.toLowerCase().startsWith(printed))
        );
      });
    const short = sha.slice(0, 7);
    if (seen("already skipped ")) return `${short}: already skipped on prod`;
    if (seen("skipped ")) return `${short}: skipped on prod`;
    return `${short}: not confirmed (no "skipped" line for it in the output)`;
  });
  const head = found.some((line) => line.includes("not confirmed"))
    ? "Not all recorded:"
    : "Recorded on prod:";
  return `${head}\n${found.join("\n")}\nCommit nothing; the decision lives on prod, not in git.`;
}
