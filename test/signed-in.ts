import type { ExtensionApi } from "../prifly-api";

/** What `api.secrets` holds for a reader who is signed in (access and refresh are opaque strings). */
export const SIGNED_IN = JSON.stringify({
  username: "jimmy",
  access: "access-1",
  refresh: "refresh-1",
});

/** The api pieces a sign-in needs: sealed secrets (a Map the test can read) and the features that enable them. */
export function secretsApi(initial: Record<string, string> = { signIn: SIGNED_IN }) {
  const store = new Map(Object.entries(initial));
  const sets: [string, string | null][] = [];
  const api = {
    features: ["secrets", "setting-secret", "settings", "confirm-form"],
    secrets: {
      get: async (key: string) => store.get(key) ?? null,
      set: async (key: string, value: string | null) => {
        sets.push([key, value]);
        if (value === null) store.delete(key);
        else store.set(key, value);
      },
      keys: async () => [...store.keys()],
    },
  } as unknown as Pick<ExtensionApi, "features" | "secrets">;
  return { api, store, sets };
}
