import { afterEach, describe, expect, test } from "bun:test";
import { mkdtemp, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { ExtensionApi, ExtensionToolContext } from "../prifly-api";
import { checkPictureLines, replyTools } from "../support-reply";
import { replyHtml } from "../support-reply-card";

const realFetch = globalThis.fetch;
afterEach(() => {
  globalThis.fetch = realFetch;
});

type Call = { url: string; method: string | undefined; body: unknown };

function fakeFetch(answer: (call: Call) => Response): Call[] {
  const calls: Call[] = [];
  globalThis.fetch = (async (url: string | URL | Request, init?: RequestInit) => {
    const call = { url: String(url), method: init?.method, body: init?.body };
    calls.push(call);
    return answer(call);
  }) as typeof fetch;
  return calls;
}

const creds = { base: "https://odi.example", token: "secret" };

async function pictures(count: number): Promise<{ path: string; caption: string }[]> {
  const dir = await mkdtemp(join(tmpdir(), "reply-"));
  const out: { path: string; caption: string }[] = [];
  for (let n = 1; n <= count; n++) {
    const path = join(dir, `p${n}.png`);
    await writeFile(path, `png${n}`);
    out.push({ path, caption: `cap ${n}` });
  }
  return out;
}

describe("picture lines", () => {
  test("a line beyond the picture count is an error", () => {
    expect(checkPictureLines("a\n[picture 2]\nb", 1)).toContain("Line 2");
    expect(checkPictureLines("a\n[picture 1]\nb", 1)).toBeNull();
    expect(checkPictureLines("see [picture 5] inline", 0)).toBeNull();
  });
});

const tools = replyTools({}, async () => creds);
const suggestTool = tools[0];
const sendTool = tools[1];

function ctx(answer: { row: number; amount: number | null } | null): ExtensionToolContext & {
  asked: number;
} {
  const made = {
    asked: 0,
    session: "s",
    signal: new AbortController().signal,
    pick: async () => {
      made.asked += 1;
      return answer;
    },
  };
  return made;
}

describe("odi_support_suggest", () => {
  test("posts one multipart form with matching picture and caption fields", async () => {
    const calls = fakeFetch(() => new Response("{}", { status: 201 }));
    const result = await suggestTool?.call(
      { ticket: "12", text: "hello\n[picture 1]", analysis: "notes", pictures: await pictures(2) },
      ctx(null),
    );
    expect(result).toBe("Draft posted for staff to review: https://odi.example/support/12");
    expect(calls).toHaveLength(1);
    expect(calls[0]?.url).toBe("https://odi.example/api/v2/support-tickets/12/suggestion/");
    const form = calls[0]?.body as FormData;
    expect(form.get("text")).toBe("hello\n[picture 1]");
    expect(form.get("analysis")).toBe("notes");
    expect(form.getAll("picture")).toHaveLength(2);
    expect(form.getAll("caption")).toEqual(["cap 1", "cap 2"]);
  });

  test("a picture line beyond the count, or a missing file, is an error before any call", async () => {
    const calls = fakeFetch(() => new Response("{}", { status: 201 }));
    await expect(
      suggestTool?.call({ ticket: "12", text: "[picture 1]" }, ctx(null)),
    ).rejects.toThrow("Line 1");
    await expect(
      suggestTool?.call({ ticket: "12", text: "x", pictures: [{ path: "/nope.png" }] }, ctx(null)),
    ).rejects.toThrow("No such picture");
    expect(calls).toHaveLength(0);
  });

  test("a 404 on the draft route is an error", async () => {
    fakeFetch(() => new Response("", { status: 404 }));
    await expect(suggestTool?.call({ ticket: "12", text: "x" }, ctx(null))).rejects.toThrow(
      "ODI answered 404 to /api/v2/support-tickets/12/suggestion/",
    );
  });
});

describe("odi_support_send", () => {
  test("without confirm: true nothing is asked and nothing is sent", async () => {
    const calls = fakeFetch(() => new Response("{}", { status: 201 }));
    const context = ctx({ row: 0, amount: null });
    await expect(sendTool?.call({ ticket: "12", text: "hi" }, context)).rejects.toThrow("confirm");
    expect(context.asked).toBe(0);
    expect(calls).toHaveLength(0);
  });

  test("a declined card sends nothing", async () => {
    const calls = fakeFetch(() => new Response("{}", { status: 201 }));
    const result = await sendTool?.call({ ticket: "12", text: "hi", confirm: true }, ctx(null));
    expect(result).toContain("nothing was sent");
    expect(calls).toHaveLength(0);
  });

  test("a confirmed card replies once, then uploads the pictures in order", async () => {
    const calls = fakeFetch((call) =>
      call.url.endsWith("/reply/")
        ? new Response('{"id": 77}', { status: 201 })
        : new Response("{}", { status: 201 }),
    );
    const result = await sendTool?.call(
      { ticket: "12", text: "hi", confirm: true, pictures: await pictures(2) },
      ctx({ row: 0, amount: null }),
    );
    expect(result).toContain("message 77, 2 pictures");
    expect(calls.map((call) => call.url)).toEqual([
      "https://odi.example/api/v2/support-tickets/12/reply/",
      "https://odi.example/api/v2/support-ticket-attachment/",
      "https://odi.example/api/v2/support-ticket-attachment/",
    ]);
    // `pictures` tells ODI to hold its email until the uploads have arrived.
    expect(JSON.parse(String(calls[0]?.body))).toEqual({ body: "hi", pictures: 2 });
    const first = calls[1]?.body as FormData;
    expect(first.get("message")).toBe("77");
    expect(first.get("caption")).toBe("cap 1");
    expect((calls[2]?.body as FormData | undefined)?.get("caption")).toBe("cap 2");
  });

  test("every upload carries message, name, caption and file, as ODI's web client sends them", async () => {
    const calls = fakeFetch((call) =>
      call.url.endsWith("/reply/")
        ? new Response('{"id": 77}', { status: 201 })
        : new Response("{}", { status: 201 }),
    );
    await sendTool?.call(
      { ticket: "12", text: "hi", confirm: true, pictures: await pictures(3) },
      ctx({ row: 0, amount: null }),
    );
    expect(JSON.parse(String(calls[0]?.body)).pictures).toBe(3);
    const uploads = calls.slice(1).map((call) => call.body as FormData);
    expect(uploads).toHaveLength(3);
    uploads.forEach((form, index) => {
      expect(Array.from(form.keys()).sort()).toEqual(["caption", "file", "message", "name"]);
      expect(form.get("message")).toBe("77");
      expect(form.get("name")).toBe(`p${index + 1}.png`);
      expect(form.get("caption")).toBe(`cap ${index + 1}`);
      expect((form.get("file") as File).name).toBe(`p${index + 1}.png`);
    });
  });

  test("a reply without pictures says pictures: 0", async () => {
    const calls = fakeFetch(() => new Response('{"id": 77}', { status: 201 }));
    await sendTool?.call(
      { ticket: "12", text: "hi", confirm: true },
      ctx({ row: 0, amount: null }),
    );
    expect(JSON.parse(String(calls[0]?.body))).toEqual({ body: "hi", pictures: 0 });
  });

  test("a refused picture reports that the reply itself went", async () => {
    fakeFetch((call) =>
      call.url.endsWith("/reply/")
        ? new Response('{"id": 77}', { status: 201 })
        : new Response("no", { status: 400 }),
    );
    await expect(
      sendTool?.call(
        { ticket: "12", text: "hi", confirm: true, pictures: await pictures(1) },
        ctx({ row: 0, amount: null }),
      ),
    ).rejects.toThrow("reply (message 77) was sent");
  });
});

describe("the mail card", () => {
  type Spec = Parameters<NonNullable<ExtensionApi["chooseMail"]>>[0];

  function card(answer: "draft" | "send" | null): { api: ExtensionApi; specs: Spec[] } {
    const specs: Spec[] = [];
    const api = {
      features: ["choose-mail"],
      chooseMail: async (spec: Spec) => {
        specs.push(spec);
        return answer;
      },
    } as unknown as ExtensionApi;
    return { api, specs };
  }

  const ticketJson = JSON.stringify({ reporter_name: "Maryam", title: "Jobylon import" });

  function odi(): Call[] {
    return fakeFetch((call) => {
      if (call.method === undefined) return new Response(ticketJson);
      if (call.url.endsWith("/reply/")) return new Response('{"id": 77}', { status: 201 });
      return new Response("{}", { status: 201 });
    });
  }

  test("shows the reply as the reporter gets it, pictures by cid", async () => {
    const { api, specs } = card(null);
    odi();
    const [suggestion] = replyTools(api, async () => creds);
    await suggestion?.call(
      { ticket: "71", text: "Hej <b>\n[picture 2]", pictures: await pictures(2) },
      ctx(null),
    );
    const mail = specs[0]?.mail;
    expect(mail?.to).toBe("Maryam");
    expect(mail?.subject).toBe("Re: Jobylon import (#71)");
    expect(mail?.images?.map((image) => image.id)).toEqual(["picture-1", "picture-2"]);
    expect(mail?.images?.[0]?.mimeType).toBe("image/png");
    expect(mail?.html).toContain("Hej &lt;b&gt;");
  });

  test("Save as draft posts the suggestion and nothing reaches the reporter", async () => {
    const calls = odi();
    const [, sending] = replyTools(card("draft").api, async () => creds);
    const result = await sending?.call(
      { ticket: "71", text: "hi", confirm: true },
      ctx({ row: 0, amount: null }),
    );
    expect(result).toContain("saved it as a draft");
    expect(calls.map((call) => call.url)).toEqual([
      "https://odi.example/api/v2/support-tickets/71/",
      "https://odi.example/api/v2/support-tickets/71/suggestion/",
    ]);
  });

  test("Send now replies to the reporter, and says the staff notes stayed behind", async () => {
    const calls = odi();
    const [suggestion] = replyTools(card("send").api, async () => creds);
    const result = await suggestion?.call(
      { ticket: "71", text: "hi", analysis: "notes" },
      ctx(null),
    );
    expect(result).toContain("sent it to the reporter (message 77, 0 pictures)");
    expect(result).toContain("staff notes were not posted");
    expect(calls.at(-1)?.url).toBe("https://odi.example/api/v2/support-tickets/71/reply/");
  });

  test("a cancelled card posts and sends nothing, and the pick card is never shown", async () => {
    const calls = odi();
    const context = ctx({ row: 0, amount: null });
    const [, sending] = replyTools(card(null).api, async () => creds);
    const result = await sending?.call({ ticket: "71", text: "hi", confirm: true }, context);
    expect(result).toStartWith("Not done: you cancelled");
    expect(context.asked).toBe(0);
    expect(calls).toHaveLength(1);
  });
});

describe("the editable mail card", () => {
  type EditSpec = Parameters<NonNullable<ExtensionApi["chooseMailEdit"]>>[0];
  type Edited = { choice: "draft" | "send"; subject: string; text: string } | null;

  function editCard(answer: Edited): { api: ExtensionApi; specs: EditSpec[]; plain: number } {
    const made = { specs: [] as EditSpec[], plain: 0, api: {} as ExtensionApi };
    made.api = {
      features: ["choose-mail", "choose-mail-edit"],
      chooseMail: async () => {
        made.plain += 1;
        return "send";
      },
      chooseMailEdit: async (spec: EditSpec) => {
        made.specs.push(spec);
        return answer;
      },
    } as unknown as ExtensionApi;
    return made;
  }

  const ticketJson = JSON.stringify({ reporter_name: "Maryam", title: "Jobylon import" });

  function odi(): Call[] {
    return fakeFetch((call) => {
      if (call.method === undefined) return new Response(ticketJson);
      if (call.url.endsWith("/reply/")) return new Response('{"id": 77}', { status: 201 });
      return new Response("{}", { status: 201 });
    });
  }

  test("the edited text is posted as the draft, and the answer gives it", async () => {
    const calls = odi();
    const card = editCard({ choice: "draft", subject: "Other", text: "better\n[picture 1]" });
    const [suggestion] = replyTools(card.api, async () => creds);
    const result = await suggestion?.call(
      { ticket: "71", text: "hi\n[picture 1]", pictures: await pictures(1) },
      ctx(null),
    );
    expect(card.plain).toBe(0);
    expect(card.specs[0]?.mail.text).toBe("hi\n[picture 1]");
    expect(result).toContain("saved it as a draft");
    expect(result).toContain("edited the text");
    expect(result).toEndWith("better\n[picture 1]");
    expect(calls.at(-1)?.url).toBe("https://odi.example/api/v2/support-tickets/71/suggestion/");
    expect((calls.at(-1)?.body as FormData | undefined)?.get("text")).toBe("better\n[picture 1]");
  });

  test("the edited text is sent, and an unchanged one is not called edited", async () => {
    const calls = odi();
    const [, sending] = replyTools(
      editCard({ choice: "send", subject: "Re", text: "better" }).api,
      async () => creds,
    );
    const result = await sending?.call({ ticket: "71", text: "hi", confirm: true }, ctx(null));
    expect(result).toContain("sent it to the reporter");
    expect(result).toEndWith("final text was:\nbetter");
    expect(JSON.parse(String(calls.at(-1)?.body))).toEqual({ body: "better", pictures: 0 });

    const [suggestion] = replyTools(
      editCard({ choice: "draft", subject: "Re", text: "hi" }).api,
      async () => creds,
    );
    const same = await suggestion?.call({ ticket: "71", text: "hi" }, ctx(null));
    expect(same).not.toContain("edited");
  });

  test("a bad edited [picture N] line is an error and nothing is posted or sent", async () => {
    const calls = odi();
    const edit = { choice: "send" as const, subject: "Re", text: "hi\n[picture 2]" };
    const [suggestion, sending] = replyTools(editCard(edit).api, async () => creds);
    await expect(
      sending?.call(
        { ticket: "71", text: "hi", confirm: true, pictures: await pictures(1) },
        ctx(null),
      ),
    ).rejects.toThrow("Line 2");
    await expect(
      suggestion?.call({ ticket: "71", text: "hi", pictures: await pictures(1) }, ctx(null)),
    ).rejects.toThrow("Nothing was posted or sent");
    expect(calls.every((call) => call.method === undefined)).toBe(true);
  });

  test("a cancelled edit card does nothing", async () => {
    const calls = odi();
    const context = ctx({ row: 0, amount: null });
    const [, sending] = replyTools(editCard(null).api, async () => creds);
    const result = await sending?.call({ ticket: "71", text: "hi", confirm: true }, context);
    expect(result).toStartWith("Not done: you cancelled");
    expect(context.asked).toBe(0);
    expect(calls).toHaveLength(1);
  });

  test("an older prifly without choose-mail-edit falls back to chooseMail", async () => {
    const calls = odi();
    const card = editCard({ choice: "draft", subject: "Re", text: "ignored" });
    const older = { ...card.api, features: ["choose-mail"] } as ExtensionApi;
    const [, sending] = replyTools(older, async () => creds);
    const result = await sending?.call({ ticket: "71", text: "hi", confirm: true }, ctx(null));
    expect(card.plain).toBe(1);
    expect(card.specs).toHaveLength(0);
    expect(result).toContain("sent it to the reporter");
    expect(result).not.toContain("edited");
    expect(JSON.parse(String(calls.at(-1)?.body))).toEqual({ body: "hi", pictures: 0 });
  });
});

describe("replyHtml", () => {
  const picture = (n: number) => ({
    name: `p${n}.png`,
    caption: `cap ${n}`,
    bytes: new Uint8Array(),
  });

  test("places named pictures on their line and the rest after the text", () => {
    const html = replyHtml("a\n[picture 2]\nb", [picture(1), picture(2)]);
    expect(html.indexOf("cid:picture-2")).toBeLessThan(html.indexOf("b"));
    expect(html.indexOf("cid:picture-1")).toBeGreaterThan(html.indexOf("b"));
    expect(html).toContain("<figcaption>cap 2</figcaption>");
  });
});
