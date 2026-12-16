/**
 * A fake ODI checkout and GitHub for the Staging chip's tests: git and gh
 * through `git.setRunner`, the card through a fake `api.confirm`. Nothing is
 * pushed and no pull request is created.
 */

import * as git from "../git";
import type { ConfirmSpec, ExtensionApi } from "../prifly-api";
import { createStaging } from "../staging-io";
import type { QueueState } from "../staging-queue";
import type { SnoozeState } from "../staging-snooze";

export const HEAD = "a".repeat(40);

type Ran = { code: number; out: string; err: string };
const done = (out = ""): Ran => ({ code: 0, out, err: "" });
const failed = (err: string, code = 1): Ran => ({ code, out: "", err });

export type Fake = {
  /** The checked-out branch; null for a detached HEAD. */
  branch: string | null;
  /** The open PR of the branch, if any. */
  pr: { labels: string[]; fork: boolean } | null;
  commits: string[];
  dirty: boolean;
  /** Folders that are no checkout any more. */
  gone: string[];
  listFails: string | null;
  /** The commit the environment runs; null while it does not answer. */
  health: string | null;
  /** The PR head's checks, as `gh pr view --json statusCheckRollup` lists them. */
  checks: Record<string, string>[];
  editFails: string | null;
  pushFails: string | null;
  createFails: Ran | null;
  /** A failed create that made the PR anyway. */
  createMakesPr: boolean;
  /** The next list, or the push, answers only when this resolves. */
  listGate?: Promise<void> | undefined;
  pushGate?: Promise<void> | undefined;
  /** The next add or remove of the label finishes only when this resolves. */
  editGate?: Promise<void> | undefined;
  /** gh and push calls, in order: "list …", "edit …", "push …", "create …". */
  calls: { line: string; cwd: string }[];
};

export const fake = (extra: Partial<Fake> = {}): Fake => ({
  branch: "feature",
  pr: null,
  commits: ["Add the thing"],
  dirty: false,
  gone: [],
  listFails: null,
  health: null,
  checks: [],
  editFails: null,
  pushFails: null,
  createFails: null,
  createMakesPr: false,
  calls: [],
  ...extra,
});

/** The calls of one kind: "edit", "create", "push", "list". */
export const calls = (of: Fake, kind: string): string[] =>
  of.calls.map((one) => one.line).filter((line) => line.startsWith(`${kind} `));

/** A promise and the function that resolves it. */
export function gate(): { promise: Promise<void>; open: () => void } {
  let open: () => void = () => undefined;
  const promise = new Promise<void>((resolve) => {
    open = resolve;
  });
  return { promise, open };
}

function list(of: Fake): Ran {
  if (of.listFails !== null) return failed(of.listFails);
  if (of.pr === null) return done("[]");
  const labels = of.pr.labels.map((name) => ({ name }));
  const one = { number: 5, url: "u5", headRefOid: HEAD, isCrossRepository: of.pr.fork, labels };
  return done(JSON.stringify([one]));
}

function edit(of: Fake, args: string[]): Ran {
  if (of.editFails !== null) return failed(of.editFails);
  if (of.pr !== null) of.pr.labels = args[2] === "--add-label" ? ["staging"] : [];
  return done();
}

function create(of: Fake): Ran {
  if (of.createFails === null || of.createMakesPr) of.pr = { labels: [], fork: false };
  return of.createFails ?? done("https://github.com/artemisrec/odi/pull/5");
}

async function shell(of: Fake, cwd: string, script: string, args: string[]): Promise<Ran> {
  let kind = "list";
  if (script.includes("gh pr edit")) kind = "edit";
  if (script.includes("gh pr create")) kind = "create";
  if (script.includes("git push")) kind = "push";
  if (script.includes("statusCheckRollup")) kind = "checks";
  of.calls.push({ line: `${kind} ${args.join(" ")}`, cwd });
  if (kind === "edit") {
    const held = of.editGate;
    of.editGate = undefined;
    await held;
    return edit(of, args);
  }
  if (kind === "create") return create(of);
  if (kind === "checks") return done(JSON.stringify({ statusCheckRollup: of.checks }));
  if (kind === "push") {
    await of.pushGate;
    return of.pushFails === null ? done() : failed(of.pushFails);
  }
  const answer = list(of);
  const wait = of.listGate;
  of.listGate = undefined;
  await wait;
  return answer;
}

function plain(of: Fake, cwd: string, args: string[]): Ran {
  const line = args.join(" ");
  if (line === "symbolic-ref --short -q HEAD") {
    return of.branch === null ? failed("", 1) : done(of.branch);
  }
  if (line.includes("refs/remotes/origin/HEAD")) return done("origin/master");
  if (line === "rev-parse --show-toplevel") {
    return of.gone.includes(cwd) ? failed("cannot change to", 128) : done(cwd);
  }
  if (line.includes("@{u}")) return failed("no upstream", 128);
  if (line === "rev-parse HEAD") return done(HEAD);
  if (args[0] === "status") return done(of.dirty ? " M x" : "");
  if (args[0] === "log") return done(of.commits.map((s) => `${s}\x1f\x1e`).join("\n"));
  return done();
}

export type Answer = boolean | { alternative: string };

export function setup(
  of: Fake,
  options: {
    features?: string[];
    answer?: Answer | (() => Promise<Answer>);
    state?: QueueState & Partial<SnoozeState>;
  },
) {
  git.setRunner(async (cwd, args) =>
    args[0] === "-c" ? shell(of, cwd, args[1] ?? "", args.slice(3)) : plain(of, cwd, args),
  );
  const cards: ConfirmSpec[] = [];
  const logs: string[] = [];
  const saved: string[] = [];
  const clock = { t: 1_000_000 };
  const given = options.state ?? { stagingQueue: [], repoDir: "/odi/.git", repoMachine: null };
  const state = Object.assign(given, {
    stagingSnoozes: given.stagingSnoozes ?? [],
    snoozes: given.snoozes ?? [],
  });
  const slept: { session: string; label: string | undefined }[] = [];
  const prompts: { session: string; text: string }[] = [];
  const reach = { delivered: true };
  const api = {
    features: options.features ?? ["confirm", "confirm-alternatives"],
    log: (event: string) => logs.push(event),
    snooze: (session: string, spec: { label?: string } | null) =>
      slept.push({ session, label: spec?.label }),
    prompt: async (session: string, text: string) => {
      prompts.push({ session, text });
      return { ...reach };
    },
    confirm: async (spec: ConfirmSpec) => {
      cards.push(spec);
      const answer = options.answer ?? false;
      return typeof answer === "function" ? answer() : answer;
    },
  } as unknown as ExtensionApi;
  const staging = createStaging({
    api,
    repo: "artemisrec/odi",
    state,
    save: async () => void saved.push(state.stagingQueue.map((one) => one.branch).join()),
    onChange: () => undefined,
    fetcher: (async () =>
      of.health === null
        ? new Response("", { status: 404 })
        : new Response("", { headers: { "x-app-version": of.health } })) as unknown as typeof fetch,
    now: () => clock.t,
    transientMs: 20,
  });
  return { staging, api, state, saved, cards, logs, clock, slept, prompts, reach };
}

export const rows = [{ id: "s1", cwd: "/w", machine: null }];
