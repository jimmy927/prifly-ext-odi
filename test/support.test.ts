import { describe, expect, test } from "bun:test";
import { type SupportTicket, summary } from "../support-api";
import {
  handoffOf,
  launcherFlag,
  matches,
  ticketFace,
  ticketItem,
  ticketPrompt,
} from "../support-text";

const BASE = "https://odi.artemisrec.com";

function fixture(): SupportTicket {
  return {
    id: 54,
    created: "2026-10-05T14:39:00Z",
    updated: "2026-10-05T15:02:00Z",
    title: "banners need to wirk om mobile",
    label: "Banners need to work on mobile",
    status: "waiting_on_support",
    effective_status: "waiting_on_support",
    reporter_name: "Jimmy Engelbrecht",
    reporter_group: "Artemis",
    trello_card_url: "",
    messages: [
      {
        id: 1,
        created: "2026-10-05T14:39:00Z",
        author_name: "Jimmy Engelbrecht",
        is_from_reporter: true,
        body: "banners need to wirk om mobile",
        context: "iPhone Safari · 393×852 · /support/53",
        attachments: [
          {
            id: 7,
            created: "2026-10-05T14:39:00Z",
            message: 1,
            caption: "",
            name: "IMG_0412.jpeg",
            content_type: "image/jpeg",
          },
        ],
      },
    ],
    ai_suggestions: [
      {
        id: 2,
        created: "2026-10-05T14:40:00Z",
        model: "claude-opus-5-5",
        state: "done",
        analysis: "The snooze button cannot shrink.",
      },
      {
        id: 3,
        created: "2026-10-05T14:41:00Z",
        model: "claude-opus-5-5",
        state: "pending",
        analysis: "",
      },
    ],
    research_turns: [
      {
        id: 4,
        created: "2026-10-05T15:02:00Z",
        question: "Android too?",
        answer: "Yes.",
        state: "done",
        asked_by_name: "Jimmy Engelbrecht",
      },
    ],
  };
}

describe("an ODI without the compact queue", () => {
  test("the counts are taken from the whole ticket", () => {
    const row = summary(fixture());
    expect(row.message_count).toBe(1);
    expect(row.picture_count).toBe(1);
    expect(row.has_analysis).toBe(true);
    expect("messages" in row).toBe(false);
  });
});

describe("the board", () => {
  test("a card is the ticket's number and label, in its status's column, striped for an analysis", () => {
    const face = ticketFace(summary(fixture()));
    expect(face.key).toBe("support:54");
    expect(face.title).toBe("#54 Banners need to work on mobile");
    expect(face.group).toBe("waiting_on_support");
    expect(face.stripes).toEqual(["purple"]);
    expect(face.people).toEqual(["Jimmy Engelbrecht"]);
  });

  test("the filter finds a ticket by number, reporter or group", () => {
    const row = summary(fixture());
    expect(matches(row, "#54")).toBe(true);
    expect(matches(row, "artemis jimmy")).toBe(true);
    expect(matches(row, "talentium")).toBe(false);
  });
});

describe("a ticket opened", () => {
  test("the picture is drawn where it was attached, and the analysis and the follow-up are notes", () => {
    const item = ticketItem(BASE, fixture(), new Map([[7, "data:image/jpeg;base64,AAAA"]]));
    expect(item.url).toBe(`${BASE}/support/54`);
    expect(item.markdown).toContain("![IMG_0412.jpeg](data:image/jpeg;base64,AAAA)");
    expect(item.notes?.map((note) => note.by)).toEqual([
      "AI analysis · claude-opus-5-5",
      "Support asked · Jimmy Engelbrecht",
    ]);
  });
});

describe("the hand-off written here", () => {
  test("has ODI's sections, the finished analysis only, and no draft replies", () => {
    const text = handoffOf(fixture());
    expect(text.startsWith("# banners need to wirk om mobile")).toBe(true);
    expect(text).toContain("Attached picture: IMG_0412.jpeg");
    expect(text).toContain("## What the support investigation found");
    expect(text).toContain("The snooze button cannot shrink.");
    expect(text).toContain("**Android too?**\n\nYes.");
    expect(text.match(/### Analysis/g)?.length).toBe(1);
  });
});

describe("the first prompt", () => {
  test("links the ticket, carries the hand-off, says where the pictures are and to look at them", () => {
    const prompt = ticketPrompt({
      base: BASE,
      full: fixture(),
      handoff: "# served by ODI",
      folder: "/x/tickets/54",
      files: ["/x/tickets/54/1-IMG_0412.jpeg"],
      missing: [],
      carried: 1,
    });
    expect(prompt).toContain(
      `${BASE}/support/54 · Waiting for support · reported by Jimmy Engelbrecht · Artemis`,
    );
    expect(prompt).toContain("# served by ODI");
    expect(prompt).toContain("iPhone Safari · 393×852 · /support/53");
    expect(prompt).toContain("- /x/tickets/54/1-IMG_0412.jpeg (in this message)");
    expect(prompt).toContain("The picture is in this message");
    expect(prompt).toContain("Do not reply to the reporter");
  });
});

describe("launcherFlag", () => {
  function row(id: number, status: string) {
    return { ...summary(fixture()), id, effective_status: status };
  }

  test("red while an open ticket has no session", () => {
    const rows = [row(1, "new"), row(2, "waiting_on_support"), row(3, "resolved")];
    expect(launcherFlag(rows, new Set(["1"]))).toEqual({
      tone: "critical",
      hint: "1 open ticket without a session",
    });
    expect(launcherFlag(rows, new Set())).toEqual({
      tone: "critical",
      hint: "2 open tickets without a session",
    });
  });

  test("blue once every open ticket has a session", () => {
    const rows = [row(1, "new"), row(2, "waiting_on_support"), row(3, "stalled")];
    expect(launcherFlag(rows, new Set(["1", "2"]))).toEqual({
      tone: "info",
      hint: "2 open tickets, all with a session",
    });
  });

  test("out when nothing is open", () => {
    expect(launcherFlag([], new Set())).toBeNull();
    expect(launcherFlag([row(1, "resolved"), row(2, "ended_by_reporter")], new Set())).toBeNull();
  });

  test("a ticket waiting for the customer neither lights it nor needs a session", () => {
    expect(launcherFlag([row(1, "waiting_on_user")], new Set())).toBeNull();
    expect(launcherFlag([row(1, "waiting_on_user"), row(2, "new")], new Set(["2"]))).toEqual({
      tone: "info",
      hint: "1 open ticket, all with a session",
    });
  });
});
