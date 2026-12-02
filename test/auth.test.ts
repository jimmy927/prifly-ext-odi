import { afterEach, describe, expect, test } from "bun:test";
import { createAuth, jwtExpiry, SignInRequired, signInTool } from "../auth";
import type { ConfirmSpec, ExtensionApi } from "../prifly-api";
import { call } from "../support-api";
import { secretsApi } from "./signed-in";

const BASE = "https://odi.example";
const PASSWORD = "correct horse battery staple";
const CODE = "123456";
const realFetch = globalThis.fetch;
afterEach(() => {
  globalThis.fetch = realFetch;
});

/** A JWT-shaped token that ends `seconds` from now (negative: it already has). */
function jwt(seconds: number, tag: string): string {
  const payload = Buffer.from(
    JSON.stringify({ exp: Math.floor(Date.now() / 1000) + seconds }),
  ).toString("base64url");
  return `h.${payload}.${tag}`;
}

type Seen = { path: string; method: string; auth: string | null; body: Record<string, unknown> };

/** ODI mocked: `answer` gets every request; `seen` holds them in order. */
function odi(answer: (request: Seen) => Response | Promise<Response>): Seen[] {
  const seen: Seen[] = [];
  globalThis.fetch = (async (url: string | URL | Request, init?: RequestInit) => {
    const request = {
      path: String(url).replace(BASE, ""),
      method: init?.method ?? "GET",
      auth: new Headers(init?.headers).get("Authorization"),
      body:
        typeof init?.body === "string" ? (JSON.parse(init.body) as Record<string, unknown>) : {},
    };
    seen.push(request);
    return await answer(request);
  }) as typeof fetch;
  return seen;
}

/** ODI as it answers a staff sign-in with the right password and code. */
function staffOdi(extra?: (request: Seen) => Response | undefined): Seen[] {
  return odi((request) => {
    const special = extra?.(request);
    if (special !== undefined) return special;
    if (request.path === "/api/v2/auth/login/")
      return request.body["password"] === PASSWORD
        ? Response.json({ second_factor_required: true, first_factor_token: "first-token" })
        : Response.json({ error: "Invalid credentials" }, { status: 401 });
    if (request.path === "/api/v2/auth/totp_verify/")
      return request.body["code"] === CODE
        ? Response.json({
            access: "access-new",
            refresh: "refresh-new",
            user: { id: 1, username: "jimmy", email: "j@example.com" },
          })
        : Response.json(
            {
              error: "That code is not valid. Enter the current code from your authenticator app.",
            },
            { status: 401 },
          );
    return Response.json({}, { status: 404 });
  });
}

type Fake = ReturnType<typeof fakeApi>;

/** An api whose card answers with `answers` in turn (null: the reader cancels). */
function fakeApi(
  answers: (Record<string, string> | null)[],
  options: { initial?: Record<string, string>; vault?: string; username?: string } = {},
) {
  const { api: base, store, sets } = secretsApi(options.initial ?? {});
  const cards: ConfirmSpec[] = [];
  const logs: string[] = [];
  let changes = 0;
  const api = {
    ...base,
    settings: options.username === undefined ? {} : { odiUsername: options.username },
    vault: { read: async () => options.vault ?? null },
    confirmForm: async (spec: ConfirmSpec) => {
      cards.push(spec);
      return answers.shift() ?? null;
    },
    log: (event: string, fields?: Record<string, unknown>) => {
      logs.push(`${event} ${JSON.stringify(fields ?? {})}`);
    },
  } as unknown as ExtensionApi;
  const auth = createAuth(api, BASE, () => {
    changes += 1;
  });
  return { api, auth, store, sets, cards, logs, changes: () => changes };
}

const stored = (fake: Fake) => JSON.parse(fake.store.get("signIn") ?? "null");

/** Nothing the reader typed or ODI issued may be in what Claude or the logs get. */
function expectNothingSecret(fake: Fake, text: string): void {
  for (const secret of [PASSWORD, CODE, "access-new", "refresh-new", "first-token"]) {
    expect(text).not.toContain(secret);
    expect(fake.logs.join("\n")).not.toContain(secret);
  }
}

describe("sign-in", () => {
  test("success: password then code, access and refresh stored sealed, nothing leaks", async () => {
    const seen = staffOdi();
    const fake = fakeApi([{ password: PASSWORD, code: ` ${CODE.slice(0, 3)} ${CODE.slice(3)} ` }]);
    const said = await fake.auth.signIn();
    expect(said).toContain("Signed in to Artemis Web as jimmy");
    expectNothingSecret(fake, said);
    expect(seen.map((request) => request.path)).toEqual([
      "/api/v2/auth/login/",
      "/api/v2/auth/totp_verify/",
    ]);
    expect(seen[0]?.body).toEqual({ username: "jimmy", password: PASSWORD });
    expect(seen[1]?.body).toEqual({ first_factor_token: "first-token", code: CODE });
    expect(stored(fake)).toEqual({
      username: "jimmy",
      access: "access-new",
      refresh: "refresh-new",
    });
    expect(fake.changes()).toBe(1);
    // The card asks for the password and the code, empty, and says it is not masked-free of consequence.
    expect(fake.cards[0]?.form?.map((field) => [field.key, field.value])).toEqual([
      ["password", ""],
      ["code", ""],
    ]);
    expect(JSON.stringify(fake.cards)).not.toContain(PASSWORD);
  });

  test("the username comes from the setting", async () => {
    const seen = staffOdi();
    const fake = fakeApi([{ password: PASSWORD, code: CODE }], { username: "maria" });
    expect(await fake.auth.signIn()).toContain("as maria");
    expect(seen[0]?.body["username"]).toBe("maria");
  });

  test("a password in the vault is used and the card asks for the code only", async () => {
    const seen = staffOdi();
    const fake = fakeApi([{ code: CODE }], { vault: `${PASSWORD}\n` });
    await fake.auth.signIn();
    expect(fake.cards[0]?.form?.map((field) => field.key)).toEqual(["code"]);
    expect(seen[0]?.body["password"]).toBe(PASSWORD);
    expect(JSON.stringify(fake.cards)).not.toContain(PASSWORD);
  });

  test("wrong password (401): refused with ODI's words, nothing stored, nothing leaked", async () => {
    staffOdi();
    const fake = fakeApi([{ password: "wrong-pw", code: CODE }]);
    const error = await fake.auth.signIn().catch((caught: Error) => caught);
    expect((error as Error).message).toBe(
      "Not signed in: Artemis Web refused the password (401): Invalid credentials",
    );
    expect((error as Error).message).not.toContain("wrong-pw");
    expect(fake.store.size).toBe(0);
    expect(fake.logs.join("\n")).not.toContain("wrong-pw");
  });

  test("no authenticator on the account (403): ODI's detail is the answer", async () => {
    odi(() =>
      Response.json({ error: "Staff accounts need an authenticator app." }, { status: 403 }),
    );
    const fake = fakeApi([{ password: PASSWORD, code: CODE }]);
    await expect(fake.auth.signIn()).rejects.toThrow(
      "Artemis Web refused the password (403): Staff accounts need an authenticator app.",
    );
    expect(fake.store.size).toBe(0);
  });

  test("wrong code (401): refused, nothing stored", async () => {
    staffOdi();
    const fake = fakeApi([{ password: PASSWORD, code: "000000" }]);
    await expect(fake.auth.signIn()).rejects.toThrow(
      "Artemis Web refused the code (401): That code is not valid.",
    );
    expect(fake.store.size).toBe(0);
  });

  test("an account that is signed in without a code is refused and nothing is kept", async () => {
    odi(() => Response.json({ access: "a", refresh: "r" }));
    const fake = fakeApi([{ password: PASSWORD, code: CODE }]);
    await expect(fake.auth.signIn()).rejects.toThrow("did not ask jimmy for an authenticator code");
    expect(fake.store.size).toBe(0);
  });

  test("cancelling the card signs nothing in and asks ODI nothing", async () => {
    const seen = staffOdi();
    const fake = fakeApi([null]);
    await expect(fake.auth.signIn()).rejects.toThrow("cancelled");
    expect(seen).toEqual([]);
  });

  test("without the card feature it says to update prifly", async () => {
    const fake = fakeApi([]);
    (fake.api as unknown as { features: string[] }).features = ["secrets"];
    await expect(fake.auth.signIn()).rejects.toThrow("confirm-form");
  });

  test("already signed in: says so and asks for nothing", async () => {
    const fake = fakeApi([], {
      initial: { signIn: JSON.stringify({ username: "jimmy", access: "a", refresh: "r" }) },
    });
    expect(await fake.auth.signIn()).toContain("Sign out first");
    expect(fake.cards).toEqual([]);
  });
});

describe("the tool", () => {
  test("status, sign_in and sign_out by action; an unknown action is refused", async () => {
    staffOdi();
    const fake = fakeApi([{ password: PASSWORD, code: CODE }]);
    const tool = signInTool(fake.auth);
    const ctx = {} as never;
    expect(await tool.call({ action: "status" }, ctx)).toBe("Not signed in to Artemis Web.");
    expect(await tool.call({}, ctx)).toContain("Signed in to Artemis Web as jimmy");
    expect(await tool.call({ action: "status" }, ctx)).toStartWith(
      "Signed in to Artemis Web as jimmy.",
    );
    expect(await tool.call({ action: "sign_out" }, ctx)).toContain("Signed out");
    await expect(tool.call({ action: "dance" }, ctx)).rejects.toThrow(
      "sign_in, status or sign_out",
    );
  });

  test("status gives times, never a token", async () => {
    const access = jwt(3600, "A-SECRET");
    const refresh = jwt(86400 * 30, "R-SECRET");
    const fake = fakeApi([], {
      initial: { signIn: JSON.stringify({ username: "jimmy", access, refresh }) },
    });
    const said = await fake.auth.status();
    expect(said).toContain("access token runs to");
    expect(said).not.toContain("SECRET");
    expect(jwtExpiry(access)).toBeGreaterThan(Date.now());
    expect(jwtExpiry("opaque")).toBeNull();
  });
});

describe("tokens in use", () => {
  const signedIn = (access: string, refresh = "refresh-1") => ({
    initial: { signIn: JSON.stringify({ username: "jimmy", access, refresh }) },
  });

  test("not signed in: creds throws the one line; with prompt it starts the card", async () => {
    staffOdi();
    const fake = fakeApi([{ password: PASSWORD, code: CODE }]);
    const error = await fake.auth.creds().catch((caught: Error) => caught);
    expect(error).toBeInstanceOf(SignInRequired);
    expect((error as Error).message).toContain("odi_support_sign_in");
    expect((error as Error).message).not.toContain("\n");
    expect(fake.cards).toEqual([]);
    const creds = await fake.auth.creds({ prompt: true });
    expect(creds.token).toBe("access-new");
    expect(fake.cards).toHaveLength(1);
  });

  test("two calls that find no sign-in share one card", async () => {
    staffOdi();
    const fake = fakeApi([{ password: PASSWORD, code: CODE }]);
    const [one, two] = await Promise.all([
      fake.auth.creds({ prompt: true }),
      fake.auth.creds({ prompt: true }),
    ]);
    expect([one.token, two.token]).toEqual(["access-new", "access-new"]);
    expect(fake.cards).toHaveLength(1);
  });

  test("an access token about to end is refreshed first, and the refresh rotates", async () => {
    const seen = odi((request) =>
      request.path === "/api/v1/auth/refresh/"
        ? Response.json({
            access: jwt(86400, "n1"),
            refresh: `rotated-from-${request.body["refresh"]}`,
          })
        : Response.json({}, { status: 404 }),
    );
    const fake = fakeApi([], signedIn(jwt(-10, "old")));
    const creds = await fake.auth.creds();
    expect(creds.token).toEndWith("n1");
    expect(seen).toHaveLength(1);
    expect(seen[0]?.body).toEqual({ refresh: "refresh-1" });
    expect(stored(fake).refresh).toBe("rotated-from-refresh-1");
    expect(stored(fake).access).toBe(creds.token);
  });

  test("a 401 on a support call renews once and repeats the call with the new token", async () => {
    const seen = odi((request) => {
      if (request.path === "/api/v1/auth/refresh/")
        return Response.json({ access: "access-2", refresh: "refresh-2" });
      return request.auth === "Bearer access-2"
        ? Response.json({ ok: true })
        : Response.json({}, { status: 401 });
    });
    const fake = fakeApi([], signedIn("access-1"));
    const creds = await fake.auth.creds();
    const response = await call(creds, "/api/v2/support-tickets/");
    expect(response.status).toBe(200);
    expect(seen.map((request) => [request.path, request.auth])).toEqual([
      ["/api/v2/support-tickets/", "Bearer access-1"],
      ["/api/v1/auth/refresh/", null],
      ["/api/v2/support-tickets/", "Bearer access-2"],
    ]);
    expect(stored(fake)).toMatchObject({ access: "access-2", refresh: "refresh-2" });
    // The next call on the same credentials already carries the new token.
    await call(creds, "/api/v2/support-tickets/");
    expect(seen.at(-1)?.auth).toBe("Bearer access-2");
  });

  test("concurrent calls refused with the same token share one refresh", async () => {
    let refreshes = 0;
    const seen = odi(async (request) => {
      if (request.path === "/api/v1/auth/refresh/") {
        refreshes += 1;
        await Bun.sleep(20);
        return Response.json({ access: "access-2", refresh: "refresh-2" });
      }
      return request.auth === "Bearer access-2"
        ? Response.json({ ok: true })
        : Response.json({}, { status: 401 });
    });
    const fake = fakeApi([], signedIn("access-1"));
    const [a, b, c] = await Promise.all([fake.auth.creds(), fake.auth.creds(), fake.auth.creds()]);
    const answers = await Promise.all([call(a, "/x"), call(b, "/y"), call(c, "/z")]);
    expect(answers.map((response) => response.status)).toEqual([200, 200, 200]);
    expect(refreshes).toBe(1);
    // The one refresh spent refresh-1 and nobody tried it twice.
    expect(
      seen.filter((request) => request.path.includes("refresh")).map((r) => r.body["refresh"]),
    ).toEqual(["refresh-1"]);
  });

  test("a refused refresh clears the tokens and the next call asks for a sign-in", async () => {
    odi((request) =>
      request.path === "/api/v1/auth/refresh/"
        ? Response.json({ detail: "Token is invalid" }, { status: 401 })
        : Response.json({}, { status: 401 }),
    );
    const fake = fakeApi([], signedIn("access-1"));
    const creds = await fake.auth.creds();
    const error = await call(creds, "/x").catch((caught: Error) => caught);
    expect(error).toBeInstanceOf(SignInRequired);
    expect((error as Error).message).toContain("ODI refused the refresh token");
    expect(fake.store.has("signIn")).toBe(false);
    expect(fake.changes()).toBe(1);
    const next = await fake.auth.creds().catch((caught: Error) => caught);
    expect(next).toBeInstanceOf(SignInRequired);
    expect((next as Error).message).toStartWith("Not signed in to Artemis Web.");
  });

  test("a refresh that fails otherwise keeps the tokens", async () => {
    odi((request) =>
      request.path === "/api/v1/auth/refresh/"
        ? new Response("bad gateway", { status: 502 })
        : Response.json({}, { status: 401 }),
    );
    const fake = fakeApi([], signedIn("access-1"));
    const creds = await fake.auth.creds();
    await expect(call(creds, "/x")).rejects.toThrow("ODI answered 502 to the token refresh");
    expect(stored(fake).refresh).toBe("refresh-1");
  });

  test("a 401 that survives the renewal is reported as refused, not retried again", async () => {
    const seen = odi((request) =>
      request.path === "/api/v1/auth/refresh/"
        ? Response.json({ access: "access-2", refresh: "refresh-2" })
        : Response.json({}, { status: 401 }),
    );
    const fake = fakeApi([], signedIn("access-1"));
    await expect(call(await fake.auth.creds(), "/x")).rejects.toThrow("refused the sign-in");
    expect(seen.filter((request) => request.path === "/x")).toHaveLength(2);
  });

  test("an expired refresh token with prompt starts the card again", async () => {
    odi((request) => {
      if (request.path === "/api/v1/auth/refresh/") return Response.json({}, { status: 401 });
      if (request.path === "/api/v2/auth/login/")
        return Response.json({ second_factor_required: true, first_factor_token: "first-token" });
      return Response.json({ access: "access-new", refresh: "refresh-new" });
    });
    const fake = fakeApi([{ password: PASSWORD, code: CODE }], signedIn(jwt(-5, "old")));
    const creds = await fake.auth.creds({ prompt: true });
    expect(creds.token).toBe("access-new");
  });
});

describe("sign-out", () => {
  test("calls ODI's logout with the access token and the refresh token, then forgets both", async () => {
    const seen = odi(() => Response.json({ detail: "Signed out." }));
    const fake = fakeApi([], {
      initial: {
        signIn: JSON.stringify({ username: "jimmy", access: "access-1", refresh: "refresh-1" }),
      },
    });
    const said = await fake.auth.signOut();
    expect(seen).toEqual([
      {
        path: "/api/v2/auth/logout/",
        method: "POST",
        auth: "Bearer access-1",
        body: { refresh: "refresh-1" },
      },
    ]);
    expect(said).toContain("ODI ended the sign-in");
    expect(fake.store.has("signIn")).toBe(false);
    expect(fake.changes()).toBe(1);
    expect(await fake.auth.status()).toBe("Not signed in to Artemis Web.");
  });

  test("an expired access token is renewed before the logout is repeated", async () => {
    const seen = odi((request) => {
      if (request.path === "/api/v1/auth/refresh/")
        return Response.json({ access: "access-2", refresh: "refresh-2" });
      return request.auth === "Bearer access-2"
        ? Response.json({ detail: "Signed out." })
        : Response.json({}, { status: 401 });
    });
    const fake = fakeApi([], {
      initial: {
        signIn: JSON.stringify({ username: "jimmy", access: "access-1", refresh: "refresh-1" }),
      },
    });
    await fake.auth.signOut();
    const last = seen.at(-1);
    expect(last?.path).toBe("/api/v2/auth/logout/");
    expect(last?.body).toEqual({ refresh: "refresh-2" });
    expect(fake.store.has("signIn")).toBe(false);
  });

  test("ODI unreachable: the tokens are forgotten here anyway, and it says so", async () => {
    globalThis.fetch = (async () => {
      throw new Error("network down");
    }) as unknown as typeof fetch;
    const fake = fakeApi([], {
      initial: {
        signIn: JSON.stringify({ username: "jimmy", access: "access-1", refresh: "refresh-1" }),
      },
    });
    const said = await fake.auth.signOut();
    expect(said).toContain("network down");
    expect(fake.store.has("signIn")).toBe(false);
  });

  test("not signed in: nothing to do, ODI is not asked", async () => {
    const seen = odi(() => Response.json({}));
    const fake = fakeApi([]);
    expect(await fake.auth.signOut()).toContain("nothing to sign out");
    expect(seen).toEqual([]);
  });
});
