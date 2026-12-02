import { afterEach, describe, expect, test } from "bun:test";
import type { ExtensionApi, LaunchBoard } from "../prifly-api";
import { loadSupport, supportAction, supportChips, supportChoices, supportMove } from "../support";
import { SETTABLE, STATUSES, type SupportSummary, statusName } from "../support-api";
import {
  launcherFlag,
  snoozeActions,
  statusLabel,
  ticketFace,
  toneOf,
  wakeLabel,
  wakeText,
  wakeTime,
} from "../support-text";
import { secretsApi } from "./signed-in";

const realFetch = globalThis.fetch;
afterEach(() => {
  globalThis.fetch = realFetch;
});

function row(id: number, status: string, until?: string | null): SupportSummary {
  return {
    id,
    created: "2026-10-08T09:00:00Z",
    updated: "2026-10-08T09:00:00Z",
    title: `ticket ${id}`,
    label: `Ticket ${id}`,
    status: status === "snoozed" ? "waiting_on_user" : status,
    effective_status: status,
    reporter_name: "Reporter",
    reporter_group: "Artemis",
    trello_card_url: "",
    message_count: 1,
    picture_count: 0,
    has_analysis: false,
    ...(until === undefined ? {} : { snoozed_until: until }),
  };
}

const iso = (date: Date) => date.toISOString();

describe("status naming and tone", () => {
  test("snoozed is a named status after stalled, muted, and not settable by hand", () => {
    const ids = STATUSES.map((status) => status.id);
    expect(ids.indexOf("snoozed")).toBe(ids.indexOf("stalled") + 1);
    expect(statusName("snoozed")).toBe("Snoozed");
    expect(toneOf("snoozed")).toBe("muted");
    expect((SETTABLE as readonly string[]).includes("snoozed")).toBe(false);
  });

  test("the launcher does not glow for a snoozed ticket", () => {
    expect(launcherFlag([row(1, "snoozed", "2099-01-01T07:00:00Z")], new Set())).toBeNull();
    expect(
      launcherFlag([row(1, "snoozed", "2099-01-01T07:00:00Z"), row(2, "new")], new Set(["2"])),
    ).toEqual({ tone: "info", hint: "1 open ticket, all with a session" });
  });

  test("a drag into the Snoozed column is refused", async () => {
    const api = { folder: "/nonexistent", sessions: () => [], log: () => undefined };
    const at = await loadSupport(api as unknown as ExtensionApi, "https://odi.example", () => {});
    await expect(supportMove(at, "support:1", "snoozed")).rejects.toThrow(
      "worked out by Artemis Web",
    );
  });
});

describe("wake time, Europe/Stockholm 08:00", () => {
  test("winter: tomorrow and Monday", () => {
    const now = new Date("2026-01-06T10:00:00Z"); // Tuesday
    expect(iso(wakeTime("tomorrow", now))).toBe("2026-01-07T07:00:00.000Z");
    expect(iso(wakeTime("monday", now))).toBe("2026-01-12T07:00:00.000Z");
  });

  test("before 08:00 on a weekday, tomorrow is still the next calendar day", () => {
    const now = new Date("2026-01-06T05:00:00Z"); // Tuesday 06:00 in Stockholm
    expect(iso(wakeTime("tomorrow", now))).toBe("2026-01-07T07:00:00.000Z");
  });

  test("on a Monday, Monday means the next one", () => {
    expect(iso(wakeTime("monday", new Date("2026-01-05T07:00:00Z")))).toBe(
      "2026-01-12T07:00:00.000Z",
    );
  });

  test("the day is Stockholm's, not UTC's", () => {
    // 00:30 on Wed 3 Jun in Stockholm, still Tue 2 Jun in UTC.
    const now = new Date("2026-06-02T22:30:00Z");
    expect(iso(wakeTime("tomorrow", now))).toBe("2026-06-04T06:00:00.000Z");
  });

  test("across the March change to summer time (29 Mar 2026)", () => {
    const friday = new Date("2026-03-27T12:00:00Z");
    expect(iso(wakeTime("tomorrow", friday))).toBe("2026-03-28T07:00:00.000Z"); // CET
    expect(iso(wakeTime("monday", friday))).toBe("2026-03-30T06:00:00.000Z"); // CEST
    const saturday = new Date("2026-03-28T12:00:00Z");
    expect(iso(wakeTime("tomorrow", saturday))).toBe("2026-03-29T06:00:00.000Z"); // the Sunday itself
  });

  test("across the October change back to winter time (25 Oct 2026)", () => {
    const friday = new Date("2026-10-23T12:00:00Z");
    expect(iso(wakeTime("tomorrow", friday))).toBe("2026-10-24T06:00:00.000Z"); // CEST
    expect(iso(wakeTime("monday", friday))).toBe("2026-10-26T07:00:00.000Z"); // CET
    const saturday = new Date("2026-10-24T12:00:00Z");
    expect(iso(wakeTime("tomorrow", saturday))).toBe("2026-10-25T07:00:00.000Z");
  });

  test("the label is the Stockholm clock, always CET, never UTC", () => {
    expect(wakeLabel(new Date("2026-01-08T07:00:00Z"))).toBe("Thu 08:00 CET");
    expect(wakeLabel(new Date("2026-06-01T06:00:00Z"))).toBe("Mon 08:00 CET"); // summer, still "CET"
  });
});

describe("a snoozed ticket's face", () => {
  const future = "2099-01-08T07:00:00Z"; // a Thursday
  test("card detail and chip label show the wake time", () => {
    const snoozed = row(42, "snoozed", future);
    expect(ticketFace(snoozed).detail).toBe("Snoozed until Thu 08:00 CET · Artemis · 08 Oct");
    expect(ticketFace(snoozed).group).toBe("snoozed");
    expect(ticketFace(snoozed).tone).toBe("muted");
    expect(statusLabel(snoozed)).toBe("Snoozed until Thu 08:00 CET");
  });

  test("snoozed_until absent, null or past: it still renders, without a wake time", () => {
    for (const until of [undefined, null, "2020-01-01T07:00:00Z", "nonsense"]) {
      const snoozed = row(42, "snoozed", until);
      expect(wakeText(snoozed)).toBeNull();
      expect(statusLabel(snoozed)).toBe("Snoozed");
      expect(ticketFace(snoozed).detail).toBe("Artemis · 08 Oct");
    }
  });

  test("an awake ticket with a leftover snoozed_until shows no wake time", () => {
    expect(wakeText(row(1, "new", future))).toBeNull();
    expect(statusLabel(row(1, "new", future))).toBe("New");
  });
});

describe("the ticket menu", () => {
  const ids = (status: string) => snoozeActions(status).map((action) => action.id);

  test("an open ticket can be snoozed until tomorrow or Monday", () => {
    for (const status of ["new", "waiting_on_support", "waiting_on_user", "stalled"]) {
      expect(ids(status)).toEqual(["snooze:tomorrow", "snooze:monday"]);
    }
    expect(snoozeActions("new").map((action) => action.label)).toEqual([
      "Snooze → Tomorrow 08:00",
      "Snooze → Monday 08:00",
    ]);
  });

  test("a snoozed ticket can be unsnoozed", () => {
    expect(snoozeActions("snoozed")).toEqual([{ id: "unsnooze", label: "Unsnooze" }]);
  });

  test("a closed or ended ticket has no snooze rows", () => {
    expect(ids("resolved")).toEqual([]);
    expect(ids("ended_by_reporter")).toEqual([]);
  });

  test("chip and card both carry them", async () => {
    const api = {
      folder: "/nonexistent",
      ...secretsApi().api,
      sessions: () => [{ id: "s1", title: "S", cwd: "/", state: "idle" }],
      log: () => undefined,
    } as unknown as ExtensionApi;
    const at = await loadSupport(api, "https://odi.example", () => {});
    at.saved.links = { s1: ["1", "2"] };
    at.tickets = [row(1, "new"), row(2, "snoozed", "2099-01-08T07:00:00Z")];
    const chips = supportChips(at)["s1"] ?? [];
    expect(chips[0]?.actions?.map((a) => a.id)).toContain("snooze:monday");
    expect(chips[1]?.actions?.map((a) => a.id)).toContain("unsnooze");
    expect(chips[1]?.label).toStartWith("Snoozed until Thu 08:00 CET: #2");

    globalThis.fetch = (async () =>
      new Response(JSON.stringify(at.tickets))) as unknown as typeof fetch;
    const board = (await supportChoices(at, "")) as LaunchBoard;
    expect(board.columns.some((column) => column.id === "snoozed")).toBe(true);
    expect(board.items[0]?.actions?.map((a) => a.id)).toContain("snooze:tomorrow");
    expect(board.items[1]?.actions?.map((a) => a.id)).toContain("unsnooze");
  });
});

describe("snoozing through the menu", () => {
  type Call = { method: string; url: string; body: string | null };

  async function world(answer: (call: Call) => Response) {
    const calls: Call[] = [];
    const logged: string[] = [];
    let redraws = 0;
    globalThis.fetch = (async (url: string | URL | Request, init?: RequestInit) => {
      const call = {
        method: init?.method ?? "GET",
        url: String(url),
        body: typeof init?.body === "string" ? init.body : null,
      };
      calls.push(call);
      return answer(call);
    }) as typeof fetch;
    const api = {
      folder: "/nonexistent",
      ...secretsApi().api,
      sessions: () => [],
      log: (event: string) => logged.push(event),
    } as unknown as ExtensionApi;
    const at = await loadSupport(api, "https://odi.example", () => {
      redraws += 1;
    });
    return { at, calls, logged, redraws: () => redraws };
  }

  const ok = (call: Call) =>
    new Response(JSON.stringify(call.method === "GET" ? [] : { id: 42 }), { status: 200 });

  test("snooze:monday posts a future 08:00 Stockholm time, logs, reloads and redraws", async () => {
    const w = await world(ok);
    const said = await supportAction(w.at, "support:42", "snooze:monday");
    const post = w.calls.find((call) => call.method === "POST");
    expect(post?.url).toBe("https://odi.example/api/v2/support-tickets/42/snooze/");
    const until = new Date((JSON.parse(post?.body ?? "{}") as { until: string }).until);
    expect(until.getTime()).toBeGreaterThan(Date.now());
    expect(wakeLabel(until)).toBe("Mon 08:00 CET");
    expect(said).toBe("#42 snoozed until Mon 08:00 CET.");
    expect(w.logged).toEqual(["support_snooze"]);
    expect(w.calls.some((call) => call.method === "GET")).toBe(true);
    expect(w.redraws()).toBe(1);
  });

  test("snooze:tomorrow says which day it wakes", async () => {
    const w = await world(ok);
    const said = await supportAction(w.at, "42", "snooze:tomorrow");
    expect(said).toMatch(/^#42 snoozed until [A-Z][a-z]{2} 08:00 CET\.$/);
  });

  test("unsnooze sends DELETE and says the ticket is awake", async () => {
    const w = await world(ok);
    const said = await supportAction(w.at, "support:42", "unsnooze");
    const del = w.calls.find((call) => call.method === "DELETE");
    expect(del?.url).toBe("https://odi.example/api/v2/support-tickets/42/snooze/");
    expect(said).toBe("#42 is awake again.");
    expect(w.logged).toEqual(["support_unsnooze"]);
    expect(w.redraws()).toBe(1);
  });

  test("404 and 405 from an older Artemis Web give the clear message, and change nothing", async () => {
    for (const status of [404, 405]) {
      for (const action of ["snooze:tomorrow", "unsnooze"]) {
        const w = await world(() => new Response("", { status }));
        await expect(supportAction(w.at, "42", action)).rejects.toThrow(
          "This Artemis Web version has no snooze yet.",
        );
        expect(w.logged).toEqual([]);
        expect(w.redraws()).toBe(0);
      }
    }
  });

  test("400 (a time in the past) surfaces ODI's words", async () => {
    const w = await world(
      () => new Response('{"until":["Must be in the future."]}', { status: 400 }),
    );
    await expect(supportAction(w.at, "42", "snooze:tomorrow")).rejects.toThrow(
      "Artemis Web refused the snooze: " + '{"until":["Must be in the future."]}',
    );
    expect(w.logged).toEqual([]);
  });

  test("another failure names the status", async () => {
    const w = await world(() => new Response("", { status: 500 }));
    await expect(supportAction(w.at, "42", "unsnooze")).rejects.toThrow("500");
  });
});
