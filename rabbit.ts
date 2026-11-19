/**
 * The MCP tool `odi_prod_consumers`: who consumes prod's RabbitMQ queues, with
 * the consumers that connect from this laptop flagged. A local Celery worker in
 * prod mode takes tasks off prod's queues and loses them, so the question
 * "is anything of mine consuming?" needs a one-call answer. Read-only: it only
 * GETs the management API's /api/consumers.
 */

import { SETTINGS_PLACE } from "./own-secret";
import type { ExtensionTool } from "./prifly-api";

/** What the key is called in messages: the extension's `rabbitUrl` secret setting (own-secret.ts). */
export const RABBIT_KEY = "Prod RabbitMQ URL";
export const RABBIT_URL = "http://100.94.204.91:15672/api/consumers";
const TIMEOUT_MS = 10_000;

export type Consumer = {
  vhost: string;
  queue: string;
  tag: string;
  peerHost: string;
  peerPort: number | null;
};

/** This laptop's tailnet addresses: `missing` when there is no tailscale to ask. */
export type Tailnet = { addresses: string[]; missing: boolean };

export type RabbitDeps = {
  /** The key now, `user:password` or ODI's broker URL; null when none is set. */
  readKey: () => Promise<string | null>;
  fetch: typeof fetch;
  tailnet: () => Promise<Tailnet>;
};

export const MISSING_ENTRY = [
  `The ${RABBIT_KEY} key is missing, so prod's RabbitMQ cannot be asked.`,
  `The reader adds it in ${SETTINGS_PLACE} (${RABBIT_KEY}): user:password, or the broker URL from ODI's .env CELERY_BROKER_URL, of a RabbitMQ user with the management or monitoring tag on prod.`,
].join("\n");

/** Addresses from `tailscale ip` output: one per line, v4 and v6; anything else is dropped. */
export function parseTailscaleIps(output: string): string[] {
  return output
    .split("\n")
    .map((line) => line.trim().toLowerCase())
    .filter((line) => /^[0-9a-f:.]+$/.test(line) && (line.includes(".") || line.includes(":")));
}

/** `tailscale ip`, run here; no tailscale on the machine is `missing`. */
export async function tailscaleAddresses(): Promise<Tailnet> {
  try {
    const child = Bun.spawn(["tailscale", "ip"], { stdout: "pipe", stderr: "pipe" });
    const [out, code] = await Promise.all([new Response(child.stdout).text(), child.exited]);
    if (code !== 0) return { addresses: [], missing: true };
    return { addresses: parseTailscaleIps(out), missing: false };
  } catch {
    return { addresses: [], missing: true };
  }
}

/** The consumers in the management API's answer; entries that do not look like one are skipped. */
export function parseConsumers(body: unknown): Consumer[] {
  if (!Array.isArray(body)) throw new Error("RabbitMQ answered something other than a list.");
  const out: Consumer[] = [];
  for (const raw of body) {
    const entry = (raw ?? {}) as Record<string, unknown>;
    const queue = (entry["queue"] ?? {}) as Record<string, unknown>;
    const channel = (entry["channel_details"] ?? {}) as Record<string, unknown>;
    if (typeof queue["name"] !== "string") continue;
    out.push({
      vhost: typeof queue["vhost"] === "string" ? queue["vhost"] : "/",
      queue: queue["name"],
      tag: typeof entry["consumer_tag"] === "string" ? entry["consumer_tag"] : "",
      peerHost: typeof channel["peer_host"] === "string" ? channel["peer_host"] : "",
      peerPort: typeof channel["peer_port"] === "number" ? channel["peer_port"] : null,
    });
  }
  return out;
}

/** Whether `peer` is one of `addresses`; an IPv4-mapped IPv6 peer (::ffff:a.b.c.d) counts as its v4. */
export function isMine(peer: string, addresses: string[]): boolean {
  const normal = (value: string) => value.toLowerCase().replace(/^::ffff:/, "");
  const wanted = normal(peer);
  return wanted !== "" && addresses.some((address) => normal(address) === wanted);
}

/** The first line of the answer: how many consumers, and how many of them are this laptop's. */
function summary(consumers: Consumer[], tailnet: Tailnet): string {
  const total = consumers.length;
  if (total === 0) return "Prod's RabbitMQ has no consumers.";
  const count = `${total} consumer${total === 1 ? "" : "s"}`;
  if (tailnet.missing)
    return `${count} on prod's RabbitMQ. tailscale is not installed or not answering on this machine, so none could be checked against this laptop.`;
  const flagged = consumers.filter((one) => isMine(one.peerHost, tailnet.addresses)).length;
  if (flagged === 0)
    return `${count} on prod's RabbitMQ, none from this laptop (${tailnet.addresses.join(", ") || "no tailnet addresses"}).`;
  return `WARNING: ${flagged} of ${total} consumers on prod's RabbitMQ connect from this laptop. Stop them: a local worker in prod mode takes prod's tasks and loses them.`;
}

/** The answer text: consumers per queue, this laptop's marked, and a summary line first. */
export function formatConsumers(consumers: Consumer[], tailnet: Tailnet): string {
  const mine = (consumer: Consumer) => isMine(consumer.peerHost, tailnet.addresses);
  const lines: string[] = [summary(consumers, tailnet)];
  const queues = new Map<string, Consumer[]>();
  for (const consumer of consumers) {
    const key = `${consumer.vhost}/${consumer.queue}`;
    queues.set(key, [...(queues.get(key) ?? []), consumer]);
  }
  for (const [key, list] of [...queues].sort(([a], [b]) => a.localeCompare(b))) {
    lines.push("", key);
    for (const consumer of list) {
      const port = consumer.peerPort === null ? "" : `:${consumer.peerPort}`;
      const peer = `${consumer.peerHost || "unknown peer"}${port}`;
      lines.push(
        `  ${peer}  ${consumer.tag || "(no tag)"}${mine(consumer) ? "  <- THIS LAPTOP" : ""}`,
      );
    }
  }
  return lines.join("\n");
}

/** The user and password of an amqp(s):// broker URL, percent-decoded; null when either is missing or the URL is malformed. */
function brokerUrlCredentials(token: string): { user: string; password: string } | null {
  try {
    const url = new URL(token);
    const user = decodeURIComponent(url.username);
    const password = decodeURIComponent(url.password);
    return user === "" || password === "" ? null : { user, password };
  } catch {
    return null;
  }
}

/**
 * Basic auth for the token: an amqp:// or amqps:// broker URL (its user and
 * password, percent-decoded) or `user:password`. null when the token is
 * neither: a URL without both, or no colon.
 */
export function basicAuth(token: string): string | null {
  const trimmed = token.trim();
  if (/^amqps?:\/\//i.test(trimmed)) {
    const found = brokerUrlCredentials(trimmed);
    return found === null
      ? null
      : `Basic ${Buffer.from(`${found.user}:${found.password}`).toString("base64")}`;
  }
  if (!trimmed.includes(":")) return null;
  return `Basic ${Buffer.from(trimmed).toString("base64")}`;
}

/** What the tool answers; errors that the reader can act on are answers, not throws. */
export async function prodConsumers(deps: RabbitDeps, signal?: AbortSignal): Promise<string> {
  const token = await deps.readKey();
  if (token === null || token.trim() === "") return MISSING_ENTRY;
  const auth = basicAuth(token);
  if (auth === null)
    return `The ${RABBIT_KEY} key in ${SETTINGS_PLACE} is neither user:password (no colon in the token) nor an amqp:// or amqps:// broker URL with both a user and a password. Replace it with user:password, or the broker URL from ODI's .env CELERY_BROKER_URL.`;
  const timeout = AbortSignal.timeout(TIMEOUT_MS);
  let response: Response;
  try {
    response = await deps.fetch(RABBIT_URL, {
      headers: { Authorization: auth, Accept: "application/json" },
      signal: signal ? AbortSignal.any([signal, timeout]) : timeout,
    });
  } catch (caught) {
    if (timeout.aborted)
      return `Prod's RabbitMQ management API did not answer within ${TIMEOUT_MS / 1000} s (${RABBIT_URL}). Is the tailnet up?`;
    const message = caught instanceof Error ? caught.message : String(caught);
    return `Could not reach prod's RabbitMQ management API (${RABBIT_URL}): ${message}`;
  }
  if (response.status === 401 || response.status === 403)
    return `Prod's RabbitMQ refused the credentials (HTTP ${response.status}): the ${RABBIT_KEY} key in ${SETTINGS_PLACE} holds a wrong user:password, or a user without the management or monitoring tag.`;
  if (!response.ok) return `Prod's RabbitMQ management API answered HTTP ${response.status}.`;
  const consumers = parseConsumers(await response.json());
  return formatConsumers(consumers, await deps.tailnet());
}

/** The tool; the key is read at each call, so a newly added or replaced key works at once. */
export function rabbitTool(
  readKey: () => Promise<string | null>,
  deps: Partial<Pick<RabbitDeps, "fetch" | "tailnet">> = {},
): ExtensionTool {
  return {
    name: "odi_prod_consumers",
    description:
      "Read-only: list the consumers on prod's RabbitMQ per queue (peer host and port, consumer tag) and flag any that connect from this laptop's tailnet addresses. Check it after stopping the odi-prod app, or whenever unsure that no worker of this laptop consumes prod's queues.",
    inputSchema: { type: "object", properties: {} },
    call: (_args, ctx) =>
      prodConsumers(
        {
          readKey,
          fetch: deps.fetch ?? fetch,
          tailnet: deps.tailnet ?? tailscaleAddresses,
        },
        ctx.signal,
      ),
  };
}
