import { afterEach, describe, expect, test } from "bun:test";
import { Glob } from "bun";
import type { ExtensionApi, LaunchBoard, LaunchChoice } from "../prifly-api";
import { loadSupport, refreshTickets, supportChoices, supportLaunch } from "../support";
import { secretsApi } from "./signed-in";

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

async function support(signedIn: boolean) {
  const api = {
    folder: "/nonexistent",
    ...(signedIn ? secretsApi().api : secretsApi({}).api),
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

describe("the support board on the reader's sign-in", () => {
  test("signed in: the queue is fetched with Authorization: Bearer <access token>", async () => {
    const seen = fakeFetch(200, []);
    const board = (await supportChoices(await support(true), "")) as LaunchBoard;
    expect(board.columns.length).toBeGreaterThan(0);
    expect(seen.auths).toEqual(["Bearer access-1"]);
  });

  test("not signed in: one row says how to sign in, and nothing is fetched", async () => {
    const seen = fakeFetch(200);
    const row = onlyRow(await supportChoices(await support(false), ""));
    expect(row.title).toBe("Sign in to Artemis Web");
    expect(row.detail).toContain("odi_support_sign_in");
    expect(row.detail).not.toContain("API key");
    expect(seen.auths).toEqual([]);
  });

  test("picking the sign-in row repeats what to do", async () => {
    const at = await support(false);
    const row = onlyRow(await supportChoices(at, ""));
    const launch = await supportLaunch(at, row.key, "", false, "/x");
    expect(launch.prompt).toBe("");
    expect(launch.message).toBe(row.detail);
  });

  test("a 403 is the not-staff row", async () => {
    fakeFetch(403);
    const row = onlyRow(await supportChoices(await support(true), ""));
    expect(row.title).toBe("Artemis Web refused this call");
    expect(row.detail).toContain("not a staff account");
  });

  test("a 401 that renewing does not cure is the refused row", async () => {
    globalThis.fetch = (async (url: string | URL | Request) =>
      String(url).includes("/auth/refresh/")
        ? Response.json({ access: "access-2", refresh: "refresh-2" })
        : new Response("{}", { status: 401 })) as typeof fetch;
    const row = onlyRow(await supportChoices(await support(true), ""));
    expect(row.title).toBe("Artemis Web refused the sign-in");
  });

  test("the poll without a sign-in shows no tickets and asks ODI nothing", async () => {
    const seen = fakeFetch(200);
    const at = await support(false);
    at.tickets = [{ id: 1 } as never];
    await refreshTickets(at);
    expect(at.tickets).toEqual([]);
    expect(seen.auths).toEqual([]);
  });

  test("a sign-in ended by ODI: the poll goes quiet, the next board says to sign in again", async () => {
    globalThis.fetch = (async (url: string | URL | Request) =>
      String(url).includes("/auth/refresh/")
        ? Response.json({}, { status: 401 })
        : new Response("{}", { status: 401 })) as typeof fetch;
    const at = await support(true);
    await refreshTickets(at);
    expect(at.tickets).toEqual([]);
    const row = onlyRow(await supportChoices(at, ""));
    expect(row.title).toBe("Sign in to Artemis Web");
  });
});

describe("no static key anywhere", () => {
  test("no source file builds a Token header or names the old key or its vault entry", async () => {
    const root = `${import.meta.dir}/..`;
    const offenders: string[] = [];
    for await (const file of new Glob("*.{ts,json,md}").scan({ cwd: root })) {
      const text = await Bun.file(`${root}/${file}`).text();
      for (const old of [/Token \$\{/, /supportApiKey/, /odi-support-api-key/, /support API key/i])
        if (old.test(text)) offenders.push(`${file}: ${old}`);
    }
    expect(offenders).toEqual([]);
  });
});
