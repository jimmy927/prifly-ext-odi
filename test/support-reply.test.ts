import { afterEach, describe, expect, test } from "bun:test";
import { mkdtemp, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { ExtensionToolContext } from "../prifly-api";
import { checkPictureLines, replyTools } from "../support-reply";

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

const tools = replyTools(async () => creds);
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
    expect(JSON.parse(String(calls[0]?.body))).toEqual({ body: "hi" });
    const first = calls[1]?.body as FormData;
    expect(first.get("message")).toBe("77");
    expect(first.get("caption")).toBe("cap 1");
    expect((calls[2]?.body as FormData | undefined)?.get("caption")).toBe("cap 2");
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
