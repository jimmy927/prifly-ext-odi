import { describe, expect, test } from "bun:test";
import { mkdtemp, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { ExtensionApi, LaunchBoard } from "../prifly-api";
import { loadSupport, supportAction, supportChips, supportChoices, ticketLists } from "../support";
import type { SupportSummary } from "../support-api";
import { secretsApi } from "./signed-in";

const SESSIONS = [
  { id: "aaaa1111-session", title: "Server Dev", cwd: "/odi", state: "idle" },
  { id: "bbbb2222-session", title: "Character artists", cwd: "/odi", state: "idle" },
];

function row(id: number, status = "new"): SupportSummary {
  return {
    id,
    created: "2026-10-08T09:00:00Z",
    updated: "2026-10-08T09:00:00Z",
    title: `ticket ${id}`,
    label: `Ticket ${id}`,
    status,
    effective_status: status,
    reporter_name: "Reporter",
    reporter_group: "Artemis",
    trello_card_url: "",
    message_count: 1,
    picture_count: 0,
    has_analysis: false,
  };
}

/** A support world on a fresh folder, holding `saved` as its support.json, its queue `rows`. */
async function world(saved: unknown, rows: SupportSummary[]) {
  const folder = await mkdtemp(join(tmpdir(), "odi-links-"));
  if (saved !== undefined) await writeFile(join(folder, "support.json"), JSON.stringify(saved));
  const api = {
    folder,
    // Not signed in: a reload after a link leaves the queue as it is.
    sessions: () => SESSIONS,
    log: () => undefined,
  } as unknown as ExtensionApi;
  const at = await loadSupport(api, "https://odi.example", () => undefined);
  at.tickets = rows;
  return at;
}

describe("support.json links", () => {
  test("an old file's one ticket per session reads as a list of one", () => {
    expect(ticketLists({ a: "42", b: ["39", "56", "39"], c: "", d: 7 })).toEqual({
      a: ["42"],
      b: ["39", "56"],
    });
    expect(ticketLists(null)).toEqual({});
  });
});

describe("Link to session…", () => {
  test("a card's menu offers it, opening prifly's session picker", async () => {
    const at = await world(undefined, [row(56)]);
    Object.assign(at.api, secretsApi().api);
    const realFetch = globalThis.fetch;
    globalThis.fetch = (async () =>
      new Response(JSON.stringify([row(56)]))) as unknown as typeof fetch;
    try {
      const board = (await supportChoices(at, "")) as LaunchBoard;
      const link = board.items[0]?.actions?.find((action) => action.id === "link");
      expect(link).toEqual({ id: "link", label: "Link to session…", pick: "session" });
    } finally {
      globalThis.fetch = realFetch;
    }
  });

  test("linking a second ticket keeps the first: one chip each, saved", async () => {
    const at = await world({ links: { "aaaa1111-session": "42" } }, [row(42), row(56)]);
    const said = await supportAction(at, "56", "link", { sessionId: "aaaa1111-session" });
    expect(said).toBe("Linked #56 to “Server Dev”.");
    const chips = supportChips(at)["aaaa1111-session"] ?? [];
    expect(chips.map((chip) => chip.key)).toEqual(["support:42", "support:56"]);
    const file = await Bun.file(join(at.api.folder, "support.json")).json();
    expect(file).toEqual({ links: { "aaaa1111-session": ["42", "56"] } });
  });

  test("a prifly without the picker says to update it", async () => {
    const at = await world(undefined, [row(56)]);
    await expect(supportAction(at, "56", "link")).rejects.toThrow("update it");
  });

  test("a chip's Unlink takes only that ticket off that session", async () => {
    const at = await world(
      { links: { "aaaa1111-session": ["42", "56"], "bbbb2222-session": ["56"] } },
      [row(42), row(56)],
    );
    const unlink = supportChips(at)["aaaa1111-session"]?.[1]?.actions?.at(-1);
    expect(unlink).toEqual({ id: "unlink:aaaa1111-session", label: "Unlink from this session" });
    const said = await supportAction(at, "support:56", unlink?.id ?? "");
    expect(said).toBe("Unlinked #56 from “Server Dev”.");
    expect(at.saved.links).toEqual({ "aaaa1111-session": ["42"], "bbbb2222-session": ["56"] });
  });
});
