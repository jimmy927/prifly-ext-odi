import { afterEach, describe, expect, test } from "bun:test";
import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { type AssistantChat, REASONS, replyBody } from "../assistant-api";
import { assistantTools, type ConfirmCardApi } from "../assistant-correct";
import type { ConfirmSpec, ExtensionToolContext } from "../prifly-api";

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

type Call = {
  url: string;
  method: string | undefined;
  body: unknown;
  auth: string | null;
  contentType: string | null;
};

const creds = { base: "https://odi.example", token: "secret" };

function sampleChat(): AssistantChat {
  return {
    id: 812,
    created: "2026-11-12T09:00:00Z",
    user_name: "Ada Lind",
    user_group: "Acme",
    page: "/campaigns/4",
    outcome: "answered",
    ticket_id: null,
    messages: [
      { id: 1, role: "user", text: "Hur exporterar jag?", created: "2026-11-12T09:00:00Z" },
      {
        id: 2,
        role: "assistant",
        text: "Klicka på Spara.",
        created: "2026-11-12T09:00:05Z",
        correction: null,
      },
      { id: 3, role: "user", text: "Och sedan?", created: "2026-11-12T09:01:00Z" },
      {
        id: 4,
        role: "assistant",
        text: "Gammalt svar.",
        created: "2026-11-12T09:01:05Z",
        correction: {
          author_first_name: "Bo Staff",
          created: "2026-11-12T10:00:00Z",
          ticket_id: 55,
        },
      },
    ],
  };
}

/** ODI mocked: the chat on GET, the stored correction on POST. */
function fakeOdi(correctStatus = 201): Call[] {
  const calls: Call[] = [];
  globalThis.fetch = (async (url: string | URL | Request, init?: RequestInit) => {
    const headers = new Headers(init?.headers);
    auths.push(headers.get("Authorization"));
    // ODI's preview is down here, so the card draws its fallback; reply-preview.test.ts covers the preview.
    if (String(url).includes("-preview/")) return new Response("down", { status: 503 });
    calls.push({
      url: String(url),
      method: init?.method,
      body: init?.body,
      auth: headers.get("Authorization"),
      contentType: headers.get("Content-Type"),
    });
    if (init?.method === "POST") {
      return correctStatus === 201
        ? Response.json(
            { author_first_name: "Me", created: "2026-11-13T08:00:00Z", ticket_id: 77 },
            { status: 201 },
          )
        : new Response('{"message":["already corrected"]}', { status: correctStatus });
    }
    return Response.json(sampleChat());
  }) as typeof fetch;
  return calls;
}

function ctx(answer: { row: number; amount: number | null } | null): ExtensionToolContext {
  return { session: "s", signal: new AbortController().signal, pick: async () => answer };
}

function cardApi(edit: (content: string) => string | null): {
  api: ConfirmCardApi;
  specs: ConfirmSpec[];
} {
  const specs: ConfirmSpec[] = [];
  return {
    specs,
    api: {
      features: ["confirm", "confirm-edit"],
      confirmEdit: async (spec) => {
        specs.push(spec);
        return edit(spec.content);
      },
    },
  };
}

function tool(api: ConfirmCardApi, name: string) {
  const found = assistantTools(api, async () => creds).find((t) => t.name === name);
  if (found === undefined) throw new Error(`no ${name}`);
  return found;
}

const args = { chat: "812", message: 2, reason: "wrong_facts", text: "Välj Exportera i menyn." };

describe("odi_assistant_chat", () => {
  test("reads the chat with the key and gives questions, answer ids and corrections", async () => {
    const calls = fakeOdi();
    const text = await tool({}, "odi_assistant_chat").call({ chat: "812" }, ctx(null));
    expect(calls[0]?.url).toBe("https://odi.example/api/v2/assistant-conversations-staff/812/");
    expect(calls[0]?.auth).toBe("Bearer secret");
    expect(text).toContain("Customer: Ada Lind (Acme)");
    expect(text).toContain("> Hur exporterar jag?");
    expect(text).toContain("## Answer, message 2");
    expect(text).toContain("Not corrected.");
    expect(text).toContain("Corrected by Bo Staff at 2026-11-12T10:00:00Z, sent on ticket #55.");
  });

  test("a chat id that is not a number is refused before any call", async () => {
    const calls = fakeOdi();
    await expect(tool({}, "odi_assistant_chat").call({ chat: "x" }, ctx(null))).rejects.toThrow(
      "chat is",
    );
    expect(calls).toHaveLength(0);
  });
});

describe("odi_assistant_correct", () => {
  test("the card shows question, original and reason; Confirm posts the correction with the key", async () => {
    const calls = fakeOdi();
    const { api, specs } = cardApi((content) => content);
    const result = await tool(api, "odi_assistant_correct").call(args, ctx(null));
    expect(specs[0]?.content).toBe("Välj Exportera i menyn.");
    expect(specs[0]?.details).toContain("Hur exporterar jag?");
    expect(specs[0]?.details).toContain("Klicka på Spara.");
    expect(specs[0]?.details).toContain("Wrong facts");
    expect(specs[0]?.details).toContain("A new support ticket is opened");
    expect(specs[0]?.previews?.[0]?.html).toContain(
      "We reviewed an answer Ask Artemis gave you on 12 Nov 2026 and it was not right. Here is the corrected answer:\n\nVälj Exportera i menyn.",
    );
    const post = calls.find((call) => call.method === "POST");
    expect(post?.url).toBe("https://odi.example/api/v2/assistant-conversations-staff/812/correct/");
    expect(post?.auth).toBe("Bearer secret");
    expect(JSON.parse(String(post?.body))).toEqual({
      message: 2,
      reason: "wrong_facts",
      text: "Välj Exportera i menyn.",
    });
    expect(result).toContain("support ticket #77 (https://odi.example/support/77)");
    expect(result).toContain("emailed");
  });

  test("the reader's edit is what is posted, and the answer says so", async () => {
    const calls = fakeOdi();
    const { api } = cardApi(() => "Edited.");
    const result = await tool(api, "odi_assistant_correct").call(args, ctx(null));
    const post = calls.find((call) => call.method === "POST");
    expect(JSON.parse(String(post?.body)).text).toBe("Edited.");
    expect(result).toContain("The reader edited the text first; the final text was:\nEdited.");
  });

  test("cancel (or a feedback note) sends nothing", async () => {
    const calls = fakeOdi();
    const { api } = cardApi(() => null);
    const result = await tool(api, "odi_assistant_correct").call(args, ctx(null));
    expect(result).toBe("Not done: you cancelled. Nothing was sent.");
    expect(calls.some((call) => call.method === "POST")).toBe(false);
  });

  test("an answer already corrected, or a question, is refused before the card", async () => {
    const calls = fakeOdi();
    const { api, specs } = cardApi((content) => content);
    const correctTool = tool(api, "odi_assistant_correct");
    await expect(correctTool.call({ ...args, message: 4 }, ctx(null))).rejects.toThrow(
      "already corrected by Bo Staff",
    );
    await expect(correctTool.call({ ...args, message: 1 }, ctx(null))).rejects.toThrow(
      "not an answer",
    );
    expect(specs).toHaveLength(0);
    expect(calls.some((call) => call.method === "POST")).toBe(false);
  });

  test("a bad reason or empty text is refused before any call", async () => {
    const calls = fakeOdi();
    const correctTool = tool(cardApi((c) => c).api, "odi_assistant_correct");
    await expect(correctTool.call({ ...args, reason: "rude" }, ctx(null))).rejects.toThrow(
      "reason is one of",
    );
    await expect(correctTool.call({ ...args, text: " " }, ctx(null))).rejects.toThrow("text is");
    expect(calls).toHaveLength(0);
  });

  test("ODI's 400 comes back as the error", async () => {
    fakeOdi(400);
    const { api } = cardApi((content) => content);
    await expect(tool(api, "odi_assistant_correct").call(args, ctx(null))).rejects.toThrow(
      "Artemis Web refused the correction",
    );
  });
});

describe("odi_assistant_correct with pictures", () => {
  test("without pictures the body stays JSON", async () => {
    const calls = fakeOdi();
    const { api } = cardApi((content) => content);
    await tool(api, "odi_assistant_correct").call({ ...args, pictures: [] }, ctx(null));
    const post = calls.find((call) => call.method === "POST");
    expect(typeof post?.body).toBe("string");
    expect(post?.contentType).toBe("application/json");
  });

  test("with pictures: the card shows them in place, Confirm sends them as multipart", async () => {
    const dir = mkdtempSync(join(tmpdir(), "correct-pictures-"));
    const first = join(dir, "export-menu.png");
    const second = join(dir, "export-dialog.jpg");
    writeFileSync(first, new Uint8Array([137, 80, 78, 71]));
    writeFileSync(second, new Uint8Array([255, 216, 255]));
    const calls = fakeOdi();
    const { api, specs } = cardApi((content) => content);
    const text = "Välj Exportera i menyn:\n[picture 1]\nSedan Spara.";
    const result = await tool(api, "odi_assistant_correct").call(
      {
        ...args,
        text,
        pictures: [{ path: first, caption: "Menyn" }, { path: second }],
      },
      ctx(null),
    );
    const html = specs[0]?.previews?.[0]?.html ?? "";
    const menu = html.indexOf('src="data:image/png;base64,iVBORw=="');
    expect(menu).toBeGreaterThan(html.indexOf("Välj Exportera i menyn:"));
    expect(menu).toBeLessThan(html.indexOf("Sedan Spara."));
    expect(html).toContain("<figcaption>Menyn</figcaption>");
    expect(html.indexOf('src="data:image/jpeg;base64,/9j/"')).toBeGreaterThan(
      html.indexOf("Sedan Spara."),
    );
    expect(specs[0]?.details).toContain("Pictures: export-menu.png (Menyn), export-dialog.jpg ()");

    const post = calls.find((call) => call.method === "POST");
    expect(post?.url).toBe("https://odi.example/api/v2/assistant-conversations-staff/812/correct/");
    expect(post?.contentType).toBeNull();
    const form = post?.body as FormData;
    expect([...form.keys()]).toEqual([
      "message",
      "reason",
      "text",
      "file",
      "caption",
      "name",
      "file",
      "caption",
      "name",
    ]);
    expect(form.get("message")).toBe("2");
    expect(form.get("reason")).toBe("wrong_facts");
    expect(form.get("text")).toBe(text);
    expect(form.getAll("caption")).toEqual(["Menyn", ""]);
    expect(form.getAll("name")).toEqual(["export-menu.png", "export-dialog.jpg"]);
    const files = form.getAll("file") as File[];
    expect(files.map((file) => [file.name, file.type])).toEqual([
      ["export-menu.png", "image/png"],
      ["export-dialog.jpg", "image/jpeg"],
    ]);
    expect([...new Uint8Array(await (files[1] as File).arrayBuffer())]).toEqual([255, 216, 255]);
    expect(result).toContain("support ticket #77");
  });

  test("a [picture N] beyond the pictures passed is refused before the card", async () => {
    const dir = mkdtempSync(join(tmpdir(), "correct-pictures-"));
    const only = join(dir, "one.png");
    writeFileSync(only, new Uint8Array([1]));
    const calls = fakeOdi();
    const { api, specs } = cardApi((content) => content);
    await expect(
      tool(api, "odi_assistant_correct").call(
        { ...args, text: "Se här:\n[picture 2]", pictures: [{ path: only }] },
        ctx(null),
      ),
    ).rejects.toThrow('Line 2 is "[picture 2]" but 1 picture was passed (1-based).');
    expect(specs).toHaveLength(0);
    expect(calls).toHaveLength(0);
  });

  test("an edit that names a picture not passed sends nothing", async () => {
    const calls = fakeOdi();
    const { api } = cardApi(() => "Se här:\n[picture 1]");
    await expect(tool(api, "odi_assistant_correct").call(args, ctx(null))).rejects.toThrow(
      "the reader's edited text is not usable",
    );
    expect(calls.some((call) => call.method === "POST")).toBe(false);
  });
});

describe("odi_assistant_correct on an older prifly", () => {
  test("a prifly without the confirm card asks on the pick card", async () => {
    const calls = fakeOdi();
    const declined = await tool({}, "odi_assistant_correct").call(args, ctx(null));
    expect(declined).toContain("Not done: you cancelled");
    const sent = await tool({}, "odi_assistant_correct").call(args, ctx({ row: 0, amount: null }));
    expect(sent).toContain("support ticket #77");
    expect(calls.filter((call) => call.method === "POST")).toHaveLength(1);
  });
});

describe("reason update", () => {
  const update = { ...args, reason: "update", text: "Du kan nu exportera till Excel." };

  test("the schema offers it", () => {
    const schema = tool(cardApi((c) => c).api, "odi_assistant_correct").inputSchema as {
      properties: { reason: { enum: string[] } };
    };
    expect(schema.properties.reason.enum).toContain("update");
    expect(REASONS).toContain("update");
  });

  test("replyBody leads in with the update line, the old line otherwise", () => {
    const answer = sampleChat().messages[1];
    if (answer === undefined) throw new Error("no answer");
    const news = replyBody(answer, "update", "Nytt.");
    expect(news).toBe(
      "Ask Artemis answered a question of yours on 12 Nov 2026. Artemis has changed since, so here is an update to that answer:\n\nNytt.",
    );
    expect(news).not.toContain("not right");
    expect(replyBody(answer, "wrong_facts", "Rätt.")).toBe(
      "We reviewed an answer Ask Artemis gave you on 12 Nov 2026 and it was not right. Here is the corrected answer:\n\nRätt.",
    );
  });

  test("the card says update, and Confirm posts reason=update as JSON", async () => {
    const calls = fakeOdi();
    const { api, specs } = cardApi((content) => content);
    const result = await tool(api, "odi_assistant_correct").call(update, ctx(null));
    expect(specs[0]?.contentLabel).toBe("Update to the answer");
    expect(specs[0]?.summary).not.toContain("corrected");
    expect(specs[0]?.previews?.[0]?.html).toContain("here is an update to that answer:");
    expect(specs[0]?.previews?.[0]?.html).not.toContain("not right");
    const post = calls.find((call) => call.method === "POST");
    expect(JSON.parse(String(post?.body))).toMatchObject({ reason: "update" });
    expect(result).toContain("the update was sent");
  });

  test("with pictures the multipart body carries reason=update", async () => {
    const dir = mkdtempSync(join(tmpdir(), "update-pictures-"));
    const picture = join(dir, "new.png");
    writeFileSync(picture, new Uint8Array([137, 80, 78, 71]));
    const calls = fakeOdi();
    const { api } = cardApi((content) => content);
    await tool(api, "odi_assistant_correct").call(
      { ...update, pictures: [{ path: picture }] },
      ctx(null),
    );
    const post = calls.find((call) => call.method === "POST");
    expect((post?.body as FormData | undefined)?.get("reason")).toBe("update");
  });
});
