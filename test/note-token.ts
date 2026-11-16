import type { NoteCardApi } from "../release-note-card";
import type { PostSpawn } from "../release-note-post";

export const TOKEN = "rn-secret-token-123";
export const CHECKOUT_DIR = "/work/odi";

export type SpawnCall = { cmd: string[]; cwd: string; env: Record<string, string | undefined> };

/** A spawn that records its calls and answers `answer`; nothing real runs. */
export function fakeSpawn(
  answer: { code: number; output: string } = { code: 0, output: "Created draft 7\n" },
): { spawn: PostSpawn; calls: SpawnCall[] } {
  const calls: SpawnCall[] = [];
  return {
    calls,
    spawn: async (cmd, { cwd, env }) => {
      calls.push({ cmd, cwd, env });
      return answer;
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
