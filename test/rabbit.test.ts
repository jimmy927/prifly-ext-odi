import { describe, expect, test } from "bun:test";
import type { ExtensionToolContext } from "../prifly-api";
import {
  MISSING_ENTRY,
  parseTailscaleIps,
  prodConsumers,
  RABBIT_ENTRY,
  RABBIT_URL,
  rabbitTool,
} from "../rabbit";

const ctx = { signal: new AbortController().signal } as unknown as ExtensionToolContext;

const body = [
  {
    queue: { name: "celery", vhost: "/" },
    consumer_tag: "prod-worker",
    channel_details: { peer_host: "172.18.0.9", peer_port: 41000 },
  },
  {
    queue: { name: "celery", vhost: "/" },
    consumer_tag: "laptop-worker",
    channel_details: { peer_host: "100.64.1.2", peer_port: 52000 },
  },
];

type Seen = { url: string; auth: string | null };

function fakeFetch(status: number, answer: unknown = body): { seen: Seen[]; fetch: typeof fetch } {
  const seen: Seen[] = [];
  const impl = (async (url: string | URL | Request, init?: RequestInit) => {
    seen.push({ url: String(url), auth: new Headers(init?.headers).get("Authorization") });
    return new Response(JSON.stringify(answer), { status });
  }) as typeof fetch;
  return { seen, fetch: impl };
}

const tailnet = async () => ({ addresses: ["100.64.1.2", "fd7a::1"], missing: false });

describe("odi_prod_consumers", () => {
  test("a missing vault entry says how the reader files it, and nothing is fetched", async () => {
    const { seen, fetch } = fakeFetch(200);
    const text = await rabbitTool(async () => null, { fetch, tailnet }).call({}, ctx);
    expect(text).toBe(MISSING_ENTRY);
    expect(text).toContain(RABBIT_ENTRY);
    expect(text).toContain("api-token");
    expect(text).toContain("level 1");
    expect(text).toContain("user:password");
    expect(seen).toEqual([]);
  });

  test("401 says the credentials are wrong", async () => {
    const { fetch } = fakeFetch(401, {});
    const text = await rabbitTool(async () => "u:p", { fetch, tailnet }).call({}, ctx);
    expect(text).toContain("refused the credentials");
    expect(text).toContain("401");
  });

  test("another HTTP status is reported plainly", async () => {
    const { fetch } = fakeFetch(502, {});
    const text = await rabbitTool(async () => "u:p", { fetch, tailnet }).call({}, ctx);
    expect(text).toContain("HTTP 502");
  });

  test("an unreachable host is reported with the reason", async () => {
    const fetch = (async () => {
      throw new Error("connect ECONNREFUSED");
    }) as unknown as typeof globalThis.fetch;
    const text = await rabbitTool(async () => "u:p", { fetch, tailnet }).call({}, ctx);
    expect(text).toContain("Could not reach");
    expect(text).toContain("ECONNREFUSED");
  });

  test("success: Basic auth of user:password, the laptop's consumer flagged", async () => {
    const { seen, fetch } = fakeFetch(200);
    const text = await rabbitTool(async () => " rabbit:s3cret\n", { fetch, tailnet }).call({}, ctx);
    expect(seen).toEqual([
      { url: RABBIT_URL, auth: `Basic ${Buffer.from("rabbit:s3cret").toString("base64")}` },
    ]);
    expect(text).toContain("WARNING: 1 of 2");
    expect(text).toContain("//celery");
    expect(text).toContain("100.64.1.2:52000  laptop-worker  <- THIS LAPTOP");
    expect(text).toContain("172.18.0.9:41000  prod-worker");
    expect(text).not.toContain("prod-worker  <-");
    expect(text).not.toContain("s3cret");
  });

  test("no consumer from this laptop says so", async () => {
    const { fetch } = fakeFetch(200);
    const text = await prodConsumers({
      readVault: async () => "u:p",
      fetch,
      tailnet: async () => ({ addresses: ["100.64.9.9"], missing: false }),
    });
    expect(text).toContain("none from this laptop");
    expect(text).not.toContain("THIS LAPTOP");
  });

  test("tailscale missing: said in the answer, nothing flagged", async () => {
    const { fetch } = fakeFetch(200);
    const text = await prodConsumers({
      readVault: async () => "u:p",
      fetch,
      tailnet: async () => ({ addresses: [], missing: true }),
    });
    expect(text).toContain("tailscale is not installed");
    expect(text).not.toContain("THIS LAPTOP");
  });

  test("a token without a colon is refused before any fetch", async () => {
    const { seen, fetch } = fakeFetch(200);
    const text = await prodConsumers({ readVault: async () => "nocolon", fetch, tailnet });
    expect(text).toContain("not user:password");
    expect(seen).toEqual([]);
  });

  test("tailscale ip output is read line by line, v4 and v6", () => {
    expect(parseTailscaleIps("100.64.1.2\nfd7a:115c::1\n\n")).toEqual([
      "100.64.1.2",
      "fd7a:115c::1",
    ]);
  });
});
