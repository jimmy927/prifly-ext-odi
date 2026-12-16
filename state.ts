/**
 * What this extension keeps between runs, in two files beside it, neither in
 * git: `config.json` (all optional, see `config.example.json`) and
 * `state.json` (when prod first contained each commit, the snoozes waiting for
 * a deploy, and the prod commit last seen).
 */

import { rename } from "node:fs/promises";
import { join } from "node:path";
import type { Snooze } from "./queue";
import { parseSnooze } from "./queue";
import { parseQueued, type QueuedStaging } from "./staging-queue";
import { parseStagingSnooze, type StagingSnooze } from "./staging-snooze";

export type Config = {
  healthcheckUrl: string;
  repo: string;
  refreshSeconds: number;
  /** The WSL distro (machine id) whose docker draws release-note previews of a Windows checkout; default wsl-ubuntu-20.04. */
  previewMachine?: string;
};

export type State = {
  /** Commit → epoch ms of the poll that saw prod move to contain it; absent for a commit already live at first sight. */
  liveSince: Record<string, number>;
  snoozes: Snooze[];
  /** The prod commit last seen, and when the poll saw it change; `since` null if it only ever saw it. */
  prod: { sha: string; since: number | null } | null;
  /** An ODI checkout's git dir, remembered for when no ODI session is open. */
  repoDir: string;
  /** The machine `repoDir` is on (a WSL distro); null for this host. */
  repoMachine: string | null;
  /** The reader's standing wake message ("Always this one"), applied to every ODI session; null asks each time. */
  wakeMessage: string | null;
  /** Release-note nudges: the origin/master sha first seen (commits at or before it are never asked about) and the shas already decided. */
  releaseNotes: { baseline: string | null; asked: string[] };
  /** Branches waiting for a pull request to label `staging` (`staging-queue.ts`). */
  stagingQueue: QueuedStaging[];
  /** Sessions asleep until their PR's staging is up (`staging-snooze.ts`). */
  stagingSnoozes: StagingSnooze[];
};

export const DEFAULTS: Config = {
  healthcheckUrl: "https://odi.artemisrec.com/api/v2/healthcheck/",
  repo: "artemisrec/odi",
  refreshSeconds: 60,
};

export function parseConfig(raw: unknown): Config {
  const given = typeof raw === "object" && raw !== null ? (raw as Record<string, unknown>) : {};
  const text = (key: keyof Config, fallback: string): string => {
    const value = given[key];
    return typeof value === "string" && value !== "" ? value : fallback;
  };
  const seconds = given["refreshSeconds"];
  const machine = given["previewMachine"];
  return {
    healthcheckUrl: text("healthcheckUrl", DEFAULTS.healthcheckUrl),
    repo: text("repo", DEFAULTS.repo),
    refreshSeconds: typeof seconds === "number" && seconds >= 5 ? seconds : DEFAULTS.refreshSeconds,
    ...(typeof machine === "string" && machine !== "" ? { previewMachine: machine } : {}),
  };
}

/** ODI's own address, from where its healthcheck is: "https://odi.artemisrec.com". */
export function odiBase(config: Config): string {
  return new URL(config.healthcheckUrl).origin;
}

/** A saved non-empty string, or null. */
function savedText(value: unknown): string | null {
  return typeof value === "string" && value !== "" ? value : null;
}

export function parseState(raw: unknown): State {
  const given = typeof raw === "object" && raw !== null ? (raw as Record<string, unknown>) : {};
  const liveSince: Record<string, number> = {};
  const live = given["liveSince"];
  if (typeof live === "object" && live !== null) {
    for (const [sha, at] of Object.entries(live)) if (typeof at === "number") liveSince[sha] = at;
  }
  const snoozes = parseList(given["snoozes"], parseSnooze);
  const prod = given["prod"] as Record<string, unknown> | null | undefined;
  return {
    liveSince,
    snoozes,
    prod:
      prod !== null && prod !== undefined && typeof prod["sha"] === "string"
        ? { sha: prod["sha"], since: typeof prod["since"] === "number" ? prod["since"] : null }
        : null,
    repoDir: savedText(given["repoDir"]) ?? "",
    repoMachine: savedText(given["repoMachine"]),
    wakeMessage: savedText(given["wakeMessage"]),
    releaseNotes: parseReleaseNotes(given["releaseNotes"]),
    stagingQueue: parseList(given["stagingQueue"], parseQueued),
    stagingSnoozes: parseList(given["stagingSnoozes"], parseStagingSnooze),
  };
}

/** Each entry of a saved list that still reads as one. */
function parseList<T>(raw: unknown, parse: (entry: unknown) => T | null): T[] {
  return Array.isArray(raw) ? raw.flatMap((entry) => parse(entry) ?? []) : [];
}

function parseReleaseNotes(raw: unknown): State["releaseNotes"] {
  const given = typeof raw === "object" && raw !== null ? (raw as Record<string, unknown>) : {};
  const asked = Array.isArray(given["asked"]) ? given["asked"] : [];
  return {
    baseline: savedText(given["baseline"]),
    asked: asked.filter((sha): sha is string => typeof sha === "string"),
  };
}

/**
 * A missing, empty or garbled file reads as `{}`: a write cut short (prifly
 * closing mid-save) left `state.json` empty once, and the extension would not
 * start again until it was deleted by hand.
 */
async function readJson(path: string): Promise<unknown> {
  return await Bun.file(path)
    .json()
    .catch(() => ({}));
}

export async function readConfig(folder: string): Promise<Config> {
  return parseConfig(await readJson(join(folder, "config.json")));
}

export async function readState(folder: string): Promise<State> {
  return parseState(await readJson(join(folder, "state.json")));
}

/** By state file, the last write asked for: the next one waits for it. */
const writing = new Map<string, Promise<void>>();

/**
 * Written beside it and renamed over it, so a cut-short write never leaves a
 * half file. One at a time: the poll and a click both write, through the same
 * temporary name.
 */
export function writeState(folder: string, state: State): Promise<void> {
  const path = join(folder, "state.json");
  const temp = `${path}.${process.pid}.tmp`;
  const job = (writing.get(path) ?? Promise.resolve())
    .catch(() => undefined)
    .then(async () => {
      await Bun.write(temp, `${JSON.stringify(state, null, 2)}\n`);
      await rename(temp, path);
    });
  writing.set(path, job);
  return job;
}
