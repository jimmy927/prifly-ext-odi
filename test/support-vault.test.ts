import { afterEach, describe, expect, test } from "bun:test";
import type { ExtensionApi, LaunchBoard, LaunchChoice } from "../prifly-api";
import { loadSupport, supportChoices, supportLaunch } from "../support";

const BASE = "https://odi.example";
const realFetch = globalThis.fetch;

afterEach(() => {
  globalThis.fetch = realFetch;
});

/** A fetch that answers every call with `status` and `body`, remembering the Authorization header. */
function fakeFetch(status: number, body: unknown = []): { auths: (string | null)[] } {
  const seen: { auths: (string | null)[] } = { auths: [] };
  globalThis.fetch = (async (_url: string | URL | Request, init?: RequestInit) => {
    seen.auths.push(new Headers(init?.headers).get("Authorization"));
    return new Response(JSON.stringify(body), { status });
  }) as typeof fetch;
  return seen;
}

async function support(vault?: { read(name: string): Promise<string | null> }) {
  const api = {
    folder: "/nonexistent",
    vault,
    sessions: () => [],
    log: () => undefined,
  } as unknown as ExtensionApi;
  return await loadSupport(api, BASE, () => undefined);
}

function onlyRow(answer: LaunchChoice[] | LaunchBoard): LaunchChoice {
  expect(Array.isArray(answer)).toBe(true);
  const rows = answer as LaunchChoice[];
  expect(rows).toHaveLength(1);
  return rows[0] as LaunchChoice;
}

describe("the support API key from the old Vault entry (migration)", () => {
  test("an entry present: the queue is fetched with Authorization: Token <key>", async () => {
    const seen = fakeFetch(200, []);
    const asked: string[] = [];
    const at = await support({
      read: async (name) => {
        asked.push(name);
        return " secret-key\n";
      },
    });
    const board = (await supportChoices(at, "")) as LaunchBoard;
    expect(board.columns.length).toBeGreaterThan(0);
    expect(asked).toEqual(["odi-support-api-key"]);
    expect(seen.auths).toEqual(["Token secret-key"]);
  });

  test("the vault returning null: the missing-entry row, and nothing is fetched", async () => {
    const seen = fakeFetch(200);
    const row = onlyRow(await supportChoices(await support({ read: async () => null }), ""));
    expect(row.title).toBe("Add the support API key in Settings");
    expect(row.detail).toContain("Settings → Extensions → ODI deploys");
    expect(row.detail).not.toContain("Vault");
    expect(row.detail).toContain("Artemis Web → Settings → API keys");
    expect(seen.auths).toEqual([]);
  });

  test("no api.vault (an older prifly): the same missing-entry row", async () => {
    const row = onlyRow(await supportChoices(await support(undefined), ""));
    expect(row.title).toBe("Add the support API key in Settings");
  });

  test("a blank entry counts as missing", async () => {
    const row = onlyRow(await supportChoices(await support({ read: async () => "  \n" }), ""));
    expect(row.title).toBe("Add the support API key in Settings");
  });

  test("401: the refused-key row says to replace it with a fresh one", async () => {
    fakeFetch(401);
    const row = onlyRow(await supportChoices(await support({ read: async () => "old" }), ""));
    expect(row.title).toBe("Artemis Web refused the support API key");
    expect(row.detail).toContain("revoked or wrong");
    expect(row.detail).toContain("Replace it in Settings → Extensions → ODI deploys");
    expect(row.detail).toContain("Artemis Web → Settings → API keys");
  });

  test("403: the not-staff-or-out-of-reach message", async () => {
    fakeFetch(403);
    const row = onlyRow(await supportChoices(await support({ read: async () => "k" }), ""));
    expect(row.title).toBe("Artemis Web refused this call");
    expect(row.detail).toBe(
      "Artemis Web refused this call: the key's account is not staff, or the key does not reach this part of Artemis Web. Issue a support API key from a staff account in Artemis Web → Settings → API keys.",
    );
  });

  test("the key is read fresh for every call", async () => {
    const seen = fakeFetch(200);
    let value: string | null = "first";
    const at = await support({ read: async () => value });
    await supportChoices(at, "");
    value = "second";
    await supportChoices(at, "");
    value = null;
    onlyRow(await supportChoices(at, ""));
    expect(seen.auths).toEqual(["Token first", "Token second"]);
  });

  test("picking the set-up row starts nothing and repeats what to do", async () => {
    const at = await support(undefined);
    const launch = await supportLaunch(at, "setup:odi-support-key", "", false, "/x");
    expect(launch.prompt).toBe("");
    expect(launch.message).toContain("Settings → Extensions → ODI deploys");
  });
});
