import { afterEach, describe, expect, test } from "bun:test";
import { ownSecret } from "../own-secret";
import type { ExtensionApi, LaunchBoard, LaunchChoice } from "../prifly-api";
import { MISSING_ENTRY } from "../rabbit";
import { loadSupport, supportChoices } from "../support";
import { odiTools } from "../tools";

const realFetch = globalThis.fetch;
afterEach(() => {
  globalThis.fetch = realFetch;
});

/** A fake api with secrets and a vault, remembering what was read, set and logged. */
function fake(options: { secret?: string; vault?: string; features?: string[] } = {}) {
  const store = new Map<string, string>();
  if (options.secret !== undefined) store.set("supportApiKey", options.secret);
  const seen = {
    vaultReads: [] as string[],
    sets: [] as [string, string | null][],
    logs: [] as string[],
  };
  const api = {
    folder: "/nonexistent",
    features: options.features ?? ["secrets", "setting-secret"],
    secrets: {
      get: async (key: string) => store.get(key) ?? null,
      set: async (key: string, value: string | null) => {
        seen.sets.push([key, value]);
        if (value === null) store.delete(key);
        else store.set(key, value);
      },
      keys: async () => [...store.keys()],
    },
    vault: {
      read: async (name: string) => {
        seen.vaultReads.push(name);
        return options.vault ?? null;
      },
    },
    sessions: () => [],
    log: (event: string, fields?: Record<string, unknown>) => {
      seen.logs.push(`${event} ${String(fields?.["message"] ?? "")}`);
    },
  } as unknown as ExtensionApi;
  return { api, seen, store };
}

describe("ownSecret", () => {
  test("empty secrets + vault entry: copied via set, logged, and used", async () => {
    const { api, seen } = fake({ vault: " old-key\n" });
    expect(await ownSecret(api, "rabbitUrl", "odi-prod-rabbitmq")).toBe("old-key");
    expect(seen.sets).toEqual([["rabbitUrl", "old-key"]]);
    expect(seen.logs).toEqual([
      "secret_migrated copied odi-prod-rabbitmq from the vault into this extension's secrets",
    ]);
    // The next call reads the stored copy, not the vault.
    seen.vaultReads.length = 0;
    expect(await ownSecret(api, "rabbitUrl", "odi-prod-rabbitmq")).toBe("old-key");
    expect(seen.vaultReads).toEqual([]);
  });

  test("secrets set: the vault is not read", async () => {
    const { api, seen } = fake({ vault: "old" });
    await api.secrets?.set("rabbitUrl", "new");
    seen.sets.length = 0;
    expect(await ownSecret(api, "rabbitUrl", "odi-prod-rabbitmq")).toBe("new");
    expect(seen.vaultReads).toEqual([]);
    expect(seen.sets).toEqual([]);
  });

  test("neither: null, nothing set", async () => {
    const { api, seen } = fake();
    expect(await ownSecret(api, "rabbitUrl", "odi-prod-rabbitmq")).toBeNull();
    expect(seen.sets).toEqual([]);
    expect(seen.logs).toEqual([]);
  });

  test("a prifly without setting secrets: the vault entry is used, nothing stored", async () => {
    const { api, seen } = fake({ vault: "old", features: [] });
    expect(await ownSecret(api, "rabbitUrl", "odi-prod-rabbitmq")).toBe("old");
    expect(seen.sets).toEqual([]);
  });

  test("a replaced key takes effect at once", async () => {
    const { api } = fake({ secret: "one" });
    expect(await ownSecret(api, "supportApiKey", "odi-support-api-key")).toBe("one");
    await api.secrets?.set("supportApiKey", "two");
    expect(await ownSecret(api, "supportApiKey", "odi-support-api-key")).toBe("two");
  });
});

describe("the support API key", () => {
  const BASE = "https://odi.example";
  const auths: (string | null)[] = [];
  function fakeFetch() {
    auths.length = 0;
    globalThis.fetch = (async (_url: string | URL | Request, init?: RequestInit) => {
      auths.push(new Headers(init?.headers).get("Authorization"));
      return new Response("[]", { status: 200 });
    }) as typeof fetch;
  }

  test("vault entry only: copied into supportApiKey, logged, and used", async () => {
    fakeFetch();
    const { api, seen, store } = fake({ vault: "vault-key" });
    const at = await loadSupport(api, BASE, () => undefined);
    expect(((await supportChoices(at, "")) as LaunchBoard).columns.length).toBeGreaterThan(0);
    expect(auths.at(-1)).toBe("Token vault-key");
    expect(store.get("supportApiKey")).toBe("vault-key");
    expect(seen.logs).toContain(
      "secret_migrated copied odi-support-api-key from the vault into this extension's secrets",
    );
  });

  test("secret set: the vault is not read", async () => {
    fakeFetch();
    const { api, seen } = fake({ secret: "own-key", vault: "vault-key" });
    const at = await loadSupport(api, BASE, () => undefined);
    await supportChoices(at, "");
    expect(auths.at(-1)).toBe("Token own-key");
    expect(seen.vaultReads).toEqual([]);
  });

  test("neither: the row says to add it in Settings → Extensions → ODI deploys", async () => {
    fakeFetch();
    const { api } = fake();
    const at = await loadSupport(api, BASE, () => undefined);
    const rows = (await supportChoices(at, "")) as LaunchChoice[];
    expect(rows).toHaveLength(1);
    expect(rows[0]?.detail).toContain("Settings → Extensions → ODI deploys");
    expect(rows[0]?.detail).not.toContain("Vault");
    expect(auths).toEqual([]);
  });
});

describe("the prod RabbitMQ URL", () => {
  const ctx = { signal: new AbortController().signal } as never;
  function fakeFetch() {
    const auths: (string | null)[] = [];
    const impl = (async (_url: string | URL | Request, init?: RequestInit) => {
      auths.push(new Headers(init?.headers).get("Authorization"));
      return new Response("[]", { status: 200 });
    }) as typeof fetch;
    return { auths, fetch: impl };
  }
  const tool = (api: ExtensionApi) => {
    const found = odiTools(api, async () => ({ base: "x", token: "t" })).find(
      (one) => one.name === "odi_prod_consumers",
    );
    expect(found).toBeDefined();
    return found;
  };

  test("vault entry only: copied into rabbitUrl, logged, and used", async () => {
    const { api, seen, store } = fake({ vault: "amqp://u:p@h:5672//" });
    const { auths, fetch } = fakeFetch();
    globalThis.fetch = fetch;
    await tool(api)?.call({}, ctx);
    expect(auths).toEqual([`Basic ${Buffer.from("u:p").toString("base64")}`]);
    expect(store.get("rabbitUrl")).toBe("amqp://u:p@h:5672//");
    expect(seen.logs).toContain(
      "secret_migrated copied odi-prod-rabbitmq from the vault into this extension's secrets",
    );
  });

  test("secret set: the vault is not read", async () => {
    const { api, seen, store } = fake({ vault: "ignored:me" });
    store.set("rabbitUrl", "own:pw");
    const { auths, fetch } = fakeFetch();
    globalThis.fetch = fetch;
    await tool(api)?.call({}, ctx);
    expect(auths).toEqual([`Basic ${Buffer.from("own:pw").toString("base64")}`]);
    expect(seen.vaultReads).toEqual([]);
  });

  test("neither: every answer says Settings → Extensions → ODI deploys", async () => {
    const { api } = fake();
    const { auths, fetch } = fakeFetch();
    globalThis.fetch = fetch;
    const text = await tool(api)?.call({}, ctx);
    expect(text).toBe(MISSING_ENTRY);
    expect(text).toContain("Settings → Extensions → ODI deploys");
    expect(text).not.toContain("Vault");
    expect(auths).toEqual([]);
  });
});
