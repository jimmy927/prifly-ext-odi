/**
 * Posting an approved release note: when the reader confirms on the card, this
 * extension itself runs `python manage.py post_release_note <folder> [--commit
 * <sha>]` in the session's ODI checkout. The release-notes token is this
 * extension's own secret (setting `releaseNotesToken`), handed to the child
 * only through its environment and scrubbed from whatever it printed. A
 * session never sees it and never runs the command.
 */

import { homedir } from "node:os";
import { join } from "node:path";
import type { ExtensionApi } from "./prifly-api";

export const TOKEN_SETTING = "releaseNotesToken";
export const TOKEN_ENV = "ODI_RELEASE_NOTES_TOKEN";

/** The answer, exactly, when no token is stored: one line, and no card is shown. */
/** Placeholders so ODI's settings import in a checkout without secrets; the command never uses them. */
const SETTINGS_DEFAULTS: Record<string, string> = {
  DJANGO_SECRET_KEY: "unused-by-post_release_note",
  DJANGO_SALT_KEY: "unused-by-post_release_note",
  DATABASES_DEFAULT_PASSWORD: "unused-by-post_release_note",
  DATABASES_DEFAULT_HOST: "127.0.0.1",
};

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

/**
 * Run post_release_note and say what happened, as text for the session. The
 * token is in the child's environment only (for a WSL checkout, passed
 * through WSLENV, never as an argument), and every occurrence of it in the
 * output is replaced. A non-zero exit, a failed start or a machine this host
 * cannot reach says "Not posted".
 */
export async function postNote(
  spawn: PostSpawn,
  token: string,
  target: Target,
  platform: string = process.platform,
): Promise<string> {
  const args = ["manage.py", "post_release_note", target.folder];
  if (target.commit !== null) args.push("--commit", target.commit);
  // Each ODI checkout has its own venv; a bare `python` is the system one without Django.
  const python =
    target.machine !== null || platform !== "win32"
      ? `${target.cwd.replace(/\/+$/, "")}/.venv/bin/python`
      : join(target.cwd, ".venv", "Scripts", "python.exe");
  const shown = `${python} ${args.join(" ")}`;
  const env: Record<string, string | undefined> = { ...process.env, [TOKEN_ENV]: token };
  // post_release_note only POSTs to prod over HTTP, but Django settings refuse to import without
  // these secrets (a worktree has no local_passwords.py or .env) and default the DB host to prod.
  // Fill only what is unset or empty, never overwrite, and pin the DB host to localhost.
  const added = [TOKEN_ENV];
  for (const [name, value] of Object.entries(SETTINGS_DEFAULTS)) {
    if (env[name]) continue;
    env[name] = value;
    added.push(name);
  }
  let cmd = [python, ...args];
  let cwd = target.cwd;
  if (target.machine !== null) {
    const distro = distroOf(target.machine);
    if (distro === null || platform !== "win32")
      return `Not posted: the checkout is on ${target.machine}, which this host cannot run a command on. The reader approved the note, but it is not on prod.`;
    // wsl.exe carries the named variables into the distro without putting the token in an argument.
    env["WSLENV"] = [env["WSLENV"], ...added].filter(Boolean).join(":");
    cmd = ["wsl.exe", "-d", distro, "--cd", target.cwd, "--", ...cmd];
    // --cd moves into the distro; the host-side child needs a folder that exists on this host.
    cwd = homedir();
  }
  let ran: Spawned;
  try {
    ran = await spawn(cmd, { cwd, env });
  } catch (caught) {
    return `Not posted: ${shown} could not run (${scrub(String(caught), token)}). The reader approved the note, but it is not on prod.`;
  }
  const output = scrub(ran.output, token).trim();
  const shownOutput = output === "" ? "(no output)" : output;
  if (ran.code !== 0)
    return `Not posted: ${shown} exited with code ${ran.code}; the reader approved the note, but it is not on prod. Output:\n${shownOutput}`;
  return `Posted as a draft on prod: ${shown} (exit code 0). Output:\n${shownOutput}\nCommit nothing; the note lives on prod, not in git.`;
}
