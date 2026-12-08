import { afterEach, describe, expect, test } from "bun:test";
import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { assistantTools, type ConfirmCardApi } from "../assistant-correct";
import type { ConfirmSpec, ExtensionApi, ExtensionToolContext } from "../prifly-api";
import { checkNoHtml, HTML_REFUSAL, REPLY_FORMAT } from "../reply-format";
import { replyTools } from "../support-reply";

const realFetch = globalThis.fetch;
/** Every Authorization header any fake ODI call here saw. */
const auths: (string | null)[] = [];
afterEach(() => {
  globalThis.fetch = realFetch;
  // The sign-in's access token, never the static support key.
  for (const auth of auths) expect(auth).toBe("Bearer secret");
  expect(auths.some((auth) => auth?.startsWith("Token "))).toBe(false);
  auths.length = 0;
});

const creds = { base: "https://odi.example", token: "secret" };
const TABLE = "| a | b |\n|---|---|\n| 1 | 2 |";
const TABLE_HTML = "<table><tr><td>1</td><td>2</td></tr></table>";

type Call = { url: string; method: string | undefined; body: unknown };

/** ODI mocked: the ticket and chat on GET, `preview` on the preview routes. */
function odi(preview: () => Response): Call[] {
  const calls: Call[] = [];
  globalThis.fetch = (async (url: string | URL | Request, init?: RequestInit) => {
    auths.push(new Headers(init?.headers).get("Authorization"));
    calls.push({ url: String(url), method: init?.method, body: init?.body });
    if (String(url).includes("-preview/")) return preview();
    if (String(url).includes("assistant-conversations-staff"))
      return init?.method === "POST"
        ? Response.json({ author_first_name: "Me", created: "2026-11-13", ticket_id: 77 })
        : Response.json({
            id: 812,
            created: "2026-11-12T09:00:00Z",
            user_name: "Ada",
            user_group: "Acme",
            page: "/",
            outcome: "answered",
            ticket_id: null,
            messages: [
              { id: 1, role: "user", text: "Q?", created: "2026-11-12T09:00:00Z" },
              {
                id: 2,
                role: "assistant",
                text: "A.",
                created: "2026-11-12T09:00:05Z",
                correction: null,
              },
            ],
          });
    if (init?.method === undefined)
      return Response.json({ reporter_name: "Maryam", title: "Jobylon import" });
    return Response.json({ id: 77 }, { status: 201 });
  }) as typeof fetch;
  return calls;
}

const ok = (html: string) => () => Response.json({ subject: "Support #71: Jobylon", html });

function ctx(): ExtensionToolContext {
  return { session: "s", signal: new AbortController().signal, pick: async () => null };
}

function pngs(count: number): { path: string }[] {
  const dir = mkdtempSync(join(tmpdir(), "preview-"));
  return Array.from({ length: count }, (_, index) => {
    const path = join(dir, `p${index + 1}.png`);
    writeFileSync(path, new Uint8Array([137, 80, 78, 71]));
    return { path };
  });
}

type MailSpec = Parameters<NonNullable<ExtensionApi["chooseMailEdit"]>>[0];

function mailCard(): { api: ExtensionApi; specs: MailSpec[] } {
  const specs: MailSpec[] = [];
  const api = {
    features: ["choose-mail", "choose-mail-edit"],
    chooseMailEdit: async (spec: MailSpec) => {
      specs.push(spec);
      return null;
    },
  } as unknown as ExtensionApi;
  return { api, specs };
}

describe("the support card shows ODI's preview", () => {
  test("a pipe table's html reaches mail.html, and the route gets body and pictures", async () => {
    const calls = odi(ok(`<h1>Jobylon</h1>${TABLE_HTML}`));
    const { api, specs } = mailCard();
    const [suggestion] = replyTools(api, async () => creds);
    await suggestion?.call({ ticket: "71", text: TABLE, pictures: pngs(1) }, ctx());
    const mail = specs[0]?.mail;
    expect(mail?.html).toBe(`<h1>Jobylon</h1>${TABLE_HTML}`);
    expect(mail?.subject).toBe("Support #71: Jobylon");
    expect(mail?.text).toBe(TABLE);
    expect(specs[0]?.summary).not.toContain("Fallback");
    const preview = calls.find((call) => call.url.endsWith("/support-tickets/71/reply-preview/"));
    expect(preview?.method).toBe("POST");
    const form = preview?.body as FormData;
    expect(form.get("body")).toBe(TABLE);
    expect(form.getAll("file")).toHaveLength(1);
    expect(form.getAll("caption")).toEqual([""]);
  });

  test("ODI's cid references map to the card's picture ids", async () => {
    odi(
      ok(
        '<img src="cid:support-picture-1@odi"><img src="cid:support-picture-2@odi"><img src="cid:support-picture-9@odi">',
      ),
    );
    const { api, specs } = mailCard();
    const [suggestion] = replyTools(api, async () => creds);
    await suggestion?.call({ ticket: "71", text: "[picture 2]", pictures: pngs(2) }, ctx());
    const mail = specs[0]?.mail;
    expect(mail?.images?.map((image) => image.id)).toEqual(["picture-1", "picture-2"]);
    expect(mail?.html).toBe(
      '<img src="cid:picture-1"><img src="cid:picture-2"><img src="cid:support-picture-9@odi">',
    );
  });

  test("a failed preview falls back to the escaped drawing and says why on the card", async () => {
    odi(() => new Response("boom", { status: 502 }));
    const { api, specs } = mailCard();
    const [suggestion] = replyTools(api, async () => creds);
    await suggestion?.call({ ticket: "71", text: "Hej\n[picture 1]", pictures: pngs(1) }, ctx());
    const spec = specs[0];
    expect(spec?.mail.html).toContain("Hej");
    expect(spec?.mail.html).toContain("cid:picture-1");
    expect(spec?.mail.subject).toBe("Re: Jobylon import (#71)");
    for (const shown of [spec?.summary, spec?.details]) {
      expect(shown).toContain("Fallback drawing");
      expect(shown).toContain("ODI answered 502");
      expect(shown).toContain("boom");
    }
  });

  test("a preview that cannot be reached is a fallback too", async () => {
    globalThis.fetch = (async (url: string | URL | Request) => {
      if (String(url).includes("-preview/")) throw new Error("connection refused");
      return Response.json({ reporter_name: "Maryam", title: "Jobylon import" });
    }) as typeof fetch;
    const { api, specs } = mailCard();
    const [suggestion] = replyTools(api, async () => creds);
    await suggestion?.call({ ticket: "71", text: "hi" }, ctx());
    expect(specs[0]?.summary).toContain("connection refused");
  });
});

describe("raw HTML is refused before any card", () => {
  test("the tag check trips on tags, not on a < b or <3", () => {
    for (const text of [
      "<table>",
      "x\n<br>",
      "<div class='a'>",
      "<p>",
      "<b>x</b>",
      '<a href="x">',
    ]) {
      expect(checkNoHtml(text)).toBe(HTML_REFUSAL);
    }
    expect(checkNoHtml("<table\n")).toBe(HTML_REFUSAL);
    for (const text of ["a < b and c > d", "I <3 this", "x<5", TABLE, "**bold** `code`"]) {
      expect(checkNoHtml(text)).toBeNull();
    }
    expect(HTML_REFUSAL).toBe("Write Markdown: raw HTML is shown to the customer as typed.");
  });

  test("odi_support_suggest and odi_support_send refuse it with no call", async () => {
    const calls = odi(ok("x"));
    const { api, specs } = mailCard();
    const [suggestion, sending] = replyTools(api, async () => creds);
    await expect(suggestion?.call({ ticket: "71", text: "Hej <br> du" }, ctx())).rejects.toThrow(
      HTML_REFUSAL,
    );
    await expect(
      sending?.call({ ticket: "71", text: "<table><tr></tr></table>", confirm: true }, ctx()),
    ).rejects.toThrow(HTML_REFUSAL);
    expect(specs).toHaveLength(0);
    expect(calls).toHaveLength(0);
  });

  test("the reader's edited text is checked too, and nothing is posted", async () => {
    const calls = odi(ok("x"));
    const api = {
      features: ["choose-mail-edit"],
      chooseMailEdit: async () => ({ choice: "send", subject: "Re", text: "now <div>html</div>" }),
    } as unknown as ExtensionApi;
    const [, sending] = replyTools(api, async () => creds);
    await expect(
      sending?.call({ ticket: "71", text: "plain", confirm: true }, ctx()),
    ).rejects.toThrow(HTML_REFUSAL);
    expect(calls.some((call) => call.url.endsWith("/reply/"))).toBe(false);
  });
});

describe("the correction card uses correction-preview", () => {
  const args = { chat: "812", message: 2, reason: "wrong_facts", text: TABLE };

  function confirmCard(): { api: ConfirmCardApi; specs: ConfirmSpec[] } {
    const specs: ConfirmSpec[] = [];
    const api: ConfirmCardApi = {
      features: ["confirm", "confirm-edit"],
      confirmEdit: async (spec) => {
        specs.push(spec);
        return null;
      },
    };
    return { api, specs };
  }

  function tool(api: ConfirmCardApi) {
    const found = assistantTools(api, async () => creds).find(
      (t) => t.name === "odi_assistant_correct",
    );
    if (found === undefined) throw new Error("no tool");
    return found;
  }

  test("the card shows ODI's html with the pictures as data URIs", async () => {
    const calls = odi(ok(`${TABLE_HTML}<img src="cid:support-picture-1@odi">`));
    const { api, specs } = confirmCard();
    await tool(api).call({ ...args, pictures: pngs(1) }, ctx());
    const preview = calls.find((call) =>
      call.url.endsWith("/assistant-conversations-staff/812/correction-preview/"),
    );
    const form = preview?.body as FormData;
    expect(form.get("message")).toBe("2");
    expect(form.get("text")).toBe(TABLE);
    expect(form.getAll("file")).toHaveLength(1);
    const html = specs[0]?.previews?.[0]?.html ?? "";
    expect(html).toContain(TABLE_HTML);
    expect(html).toContain('src="data:image/png;base64,iVBORw=="');
    expect(specs[0]?.summary).not.toContain("Fallback");
  });

  test("the preview request carries the reason, update included", async () => {
    const calls = odi(ok(TABLE_HTML));
    const { api } = confirmCard();
    await tool(api).call({ ...args, reason: "update" }, ctx());
    const preview = calls.find((call) => call.url.endsWith("/correction-preview/"));
    expect((preview?.body as FormData | undefined)?.get("reason")).toBe("update");
  });

  test("a failed preview falls back, with the error on the card", async () => {
    odi(() => new Response("nope", { status: 400 }));
    const { api, specs } = confirmCard();
    await tool(api).call(args, ctx());
    expect(specs[0]?.previews?.[0]?.html).toContain("The customer gets this staff reply");
    expect(specs[0]?.summary).toContain("Fallback drawing");
    expect(specs[0]?.summary).toContain("ODI answered 400");
    expect(specs[0]?.details).toContain("nope");
  });

  test("raw HTML is refused before the card or any call", async () => {
    const calls = odi(ok("x"));
    const { api, specs } = confirmCard();
    await expect(
      tool(api).call({ ...args, text: "see <a href='x'>here</a>" }, ctx()),
    ).rejects.toThrow(HTML_REFUSAL);
    expect(specs).toHaveLength(0);
    expect(calls).toHaveLength(0);
  });
});

describe("the tool descriptions state the real format", () => {
  test("all three carry REPLY_FORMAT", () => {
    const texts = [
      ...replyTools({}, async () => creds).map((t) => JSON.stringify(t.inputSchema)),
      JSON.stringify(
        assistantTools({}, async () => creds).find((t) => t.name === "odi_assistant_correct")
          ?.inputSchema,
      ),
    ];
    for (const text of texts) {
      expect(text).toContain(JSON.stringify(REPLY_FORMAT).slice(1, -1));
      expect(text).not.toContain("plain text");
    }
  });
});
