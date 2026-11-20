import type { NoteCardApi } from "../release-note-card";
import type { PostSpawn } from "../release-note-post";

export const TOKEN = "rn-secret-token-123";
export const CHECKOUT_DIR = "/work/odi";

export type SpawnCall = { cmd: string[]; cwd: string; env: Record<string, string | undefined> };

/** What `--check` answers unless a test says otherwise: the note is not on prod. */
export const NOT_THERE = { code: 0, output: "not replaceable x\n" };

/**
 * A spawn that answers `answer` to the post and `check` to `--check`; nothing
 * real runs. `calls` holds the posts only (create or `--replace`), `checks` the `--check` runs.
 */
export function fakeSpawn(
  answer: { code: number; output: string } = { code: 0, output: "Created draft 7\n" },
  check: { code: number; output: string } = NOT_THERE,
  /** Python paths that do not exist: the `test -x` probe for them fails. */
  missing: string[] = [],
): { spawn: PostSpawn; calls: SpawnCall[]; checks: SpawnCall[] } {
  const calls: SpawnCall[] = [];
  const checks: SpawnCall[] = [];
  return {
    calls,
    checks,
    spawn: async (cmd, { cwd, env }) => {
      const at = cmd.indexOf("test");
      if (at >= 0 && cmd[at + 1] === "-x")
        return { code: missing.includes(cmd[at + 2] ?? "") ? 1 : 0, output: "" };
      const checking = cmd.includes("--check");
      (checking ? checks : calls).push({ cmd, cwd, env });
      return checking ? check : answer;
    },
  };
}

/** The window as the settings leave it: the secrets feature, a stored token, and a session "s" at CHECKOUT_DIR unless the api has sessions. */
export function withToken(api: NoteCardApi, token: string | null = TOKEN): NoteCardApi {
  return {
    sessions: () => [{ id: "s", title: "", cwd: CHECKOUT_DIR, state: "" }],
    ...api,
    features: [...(api.features ?? []), "secrets", "setting-secret"],
    secrets: {
      get: async (key) => (key === "releaseNotesToken" ? token : null),
      set: async () => {},
      keys: async () => [],
    },
  };
}
