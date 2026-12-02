/**
 * The reader's own sign-in to Artemis Web, in place of the static support API
 * key: the support board, ticket sessions, reply cards and Ask Artemis chats
 * all call ODI as the reader's staff account, signed in with password and an
 * authenticator code (`auth-card.ts` asks and exchanges them).
 *
 * The tokens ODI answers with live in `api.secrets` (sealed), under one key,
 * and in memory; never in a transcript, a log or a file. An access token lasts
 * a day and the refresh token 30 days, but the refresh ROTATES: each refresh
 * answers with a new one, which is stored at once, and refreshes are
 * serialised so two calls never spend the same refresh token. ODI refusing a
 * refresh (401) ends the sign-in here.
 */

import {
  askCredentials,
  DEFAULT_USERNAME,
  exchange,
  post,
  type Tokens,
  usernameOf,
} from "./auth-card";
import type { ExtensionApi, ExtensionTool } from "./prifly-api";
import type { Creds } from "./support-api";

export { DEFAULT_USERNAME, PASSWORD_ENTRY, USERNAME_SETTING } from "./auth-card";

export const SIGN_IN_TOOL = "odi_support_sign_in";

/** The one key in `api.secrets` that holds the sign-in. */
const STORE_KEY = "signIn";
/** An access token this close to its end is refreshed before the call, not after a 401. */
const EXPIRES_SOON_MS = 60_000;

/** There is no valid sign-in: the one line says why and what to do. */
export class SignInRequired extends Error {
  constructor(reason: string) {
    super(
      `${reason} Sign in with the ${SIGN_IN_TOOL} tool (ask any session to sign in to Artemis Web): the password and authenticator code go on a card, never to Claude.`,
    );
  }
}

type Stored = Tokens & { username: string };

type AuthApi = Pick<
  ExtensionApi,
  "features" | "secrets" | "vault" | "log" | "settings" | "confirmForm"
>;

export type Auth = {
  /** The credentials for one batch of support calls. With `prompt`, a missing sign-in starts the card. */
  creds(options?: { prompt?: boolean }): Promise<Creds>;
  /** Asks for the password and code on a card and signs in; the line to tell Claude. */
  signIn(): Promise<string>;
  /** Ends the sign-in at ODI and forgets the tokens; the line to tell Claude. */
  signOut(): Promise<string>;
  /** Who is signed in and until when, without asking ODI. */
  status(): Promise<string>;
};

/** The `exp` of a JWT in ms, or null when the token is not one. */
export function jwtExpiry(token: string): number | null {
  const payload = token.split(".")[1];
  if (payload === undefined) return null;
  try {
    const body = JSON.parse(Buffer.from(payload, "base64url").toString("utf8")) as {
      exp?: unknown;
    };
    return typeof body.exp === "number" ? body.exp * 1000 : null;
  } catch {
    return null;
  }
}

function parseStored(raw: string | null): Stored | null {
  if (raw === null) return null;
  try {
    const { username, access, refresh } = JSON.parse(raw) as Record<string, unknown>;
    if (typeof access !== "string" || typeof refresh !== "string" || access === "") return null;
    return {
      username: typeof username === "string" ? username : DEFAULT_USERNAME,
      access,
      refresh,
    };
  } catch {
    return null;
  }
}

function when(ms: number): string {
  return new Date(ms).toISOString().slice(0, 16).replace("T", " ");
}

const NOT_SIGNED_IN = "Not signed in to Artemis Web.";

class Session implements Auth {
  /** undefined: not read yet; null: signed out. */
  private memory: Stored | null | undefined;
  private refreshing: Promise<string> | null = null;
  private signing: Promise<string> | null = null;

  private readonly api: AuthApi;
  private readonly base: string;
  private readonly onChange: () => void;

  constructor(api: AuthApi, base: string, onChange: () => void) {
    this.api = api;
    this.base = base;
    this.onChange = onChange;
  }

  private canStore(): boolean {
    return (this.api.features ?? []).includes("secrets") && this.api.secrets !== undefined;
  }

  private async load(): Promise<Stored | null> {
    if (this.memory !== undefined) return this.memory;
    this.memory = this.canStore()
      ? parseStored((await this.api.secrets?.get(STORE_KEY)) ?? null)
      : null;
    return this.memory;
  }

  private async persist(next: Stored | null): Promise<void> {
    this.memory = next;
    if (!this.canStore()) return;
    try {
      await this.api.secrets?.set(STORE_KEY, next === null ? null : JSON.stringify(next));
    } catch {
      // Kept in memory this run; the next sign-in or refresh tries again.
      this.api.log("sign_in_store_failed", {
        message: "the sign-in could not be written to this extension's secrets",
      });
    }
  }

  private async doRefresh(now: Stored): Promise<string> {
    const response = await post(this.base, "/api/v1/auth/refresh/", { refresh: now.refresh });
    if (response.status === 401) {
      await this.persist(null);
      this.api.log("sign_in_ended", { message: "ODI refused the refresh token" });
      this.onChange();
      throw new SignInRequired("The Artemis Web sign-in has ended: ODI refused the refresh token.");
    }
    if (!response.ok) throw new Error(`ODI answered ${response.status} to the token refresh`);
    const body = (await response.json().catch(() => null)) as Partial<Tokens> | null;
    if (typeof body?.access !== "string" || body.access === "")
      throw new Error("ODI's token refresh answered without an access token");
    // The refresh token rotates: the one just spent is dead, the new one is kept before anything else.
    const rotated = typeof body.refresh === "string" && body.refresh !== "";
    const next = {
      ...now,
      access: body.access,
      refresh: rotated ? String(body.refresh) : now.refresh,
    };
    await this.persist(next);
    return next.access;
  }

  /**
   * A fresh access token for a call that was refused with `stale`. A refresh
   * already under way is joined; one that finished since is not repeated.
   */
  private renew = async (stale: string): Promise<string> => {
    const now = await this.load();
    if (now === null) throw new SignInRequired(NOT_SIGNED_IN);
    if (now.access !== stale) return now.access;
    this.refreshing ??= this.doRefresh(now).finally(() => {
      this.refreshing = null;
    });
    return await this.refreshing;
  };

  private async ready(): Promise<Creds> {
    const now = await this.load();
    if (now === null) throw new SignInRequired(NOT_SIGNED_IN);
    const end = jwtExpiry(now.access);
    const soon = end !== null && end - Date.now() < EXPIRES_SOON_MS;
    return {
      base: this.base,
      token: soon ? await this.renew(now.access) : now.access,
      renew: this.renew,
    };
  }

  /** One card at a time, however many calls found no sign-in. */
  private card(): Promise<string> {
    this.signing ??= this.signInWithCard().finally(() => {
      this.signing = null;
    });
    return this.signing;
  }

  private async signInWithCard(): Promise<string> {
    const user = usernameOf(this.api);
    const credentials = await askCredentials(this.api, this.base, user);
    const tokens = await exchange(this.base, user, credentials);
    await this.persist({ username: user, ...tokens });
    this.api.log("sign_in", { message: "signed in to Artemis Web" });
    this.onChange();
    return `Signed in to Artemis Web as ${user}. The sign-in is refreshed silently for up to 30 days.`;
  }

  private async endAtOdi(stored: Stored): Promise<string> {
    const send = (now: Stored) =>
      post(this.base, "/api/v2/auth/logout/", { refresh: now.refresh }, now.access);
    const ended = "ODI had already ended the sign-in.";
    let response = await send(stored);
    if (response.status === 401) {
      try {
        await this.renew(stored.access);
      } catch (caught) {
        if (caught instanceof SignInRequired) return ended;
        throw caught;
      }
      const fresh = await this.load();
      if (fresh === null) return ended;
      response = await send(fresh);
    }
    if (!response.ok) throw new Error(`ODI answered ${response.status} to the sign-out`);
    return "ODI ended the sign-in.";
  }

  async creds(options?: { prompt?: boolean }): Promise<Creds> {
    try {
      return await this.ready();
    } catch (caught) {
      if (!(caught instanceof SignInRequired) || options?.prompt !== true) throw caught;
    }
    await this.card();
    return await this.ready();
  }

  async signIn(): Promise<string> {
    if ((await this.load()) !== null)
      return `${await this.status()} Sign out first to sign in again.`;
    return await this.card();
  }

  async signOut(): Promise<string> {
    const stored = await this.load();
    if (stored === null) return "Not signed in to Artemis Web; nothing to sign out of.";
    let ended: string;
    try {
      ended = await this.endAtOdi(stored);
    } catch (caught) {
      const why = caught instanceof Error ? caught.message : "unknown error";
      ended = `ODI could not be asked to end it (${why}); it ends on its own.`;
    }
    await this.persist(null);
    this.api.log("sign_out", { message: "signed out of Artemis Web" });
    this.onChange();
    return `Signed out of Artemis Web: ${ended} The tokens here are forgotten.`;
  }

  async status(): Promise<string> {
    const now = await this.load();
    if (now === null) return NOT_SIGNED_IN;
    const access = jwtExpiry(now.access);
    const refresh = jwtExpiry(now.refresh);
    return [
      `Signed in to Artemis Web as ${now.username}.`,
      access === null
        ? ""
        : ` The access token runs to ${when(access)} UTC and is refreshed on use.`,
      refresh === null
        ? ""
        : ` The sign-in lasts until about ${when(refresh)} UTC unless used again.`,
    ].join("");
  }
}

export function createAuth(api: AuthApi, base: string, onChange: () => void = () => {}): Auth {
  return new Session(api, base, onChange);
}

/** `odi_support_sign_in`: the explicit way in, out and a look at where things stand. */
export function signInTool(auth: Auth): ExtensionTool {
  return {
    name: SIGN_IN_TOOL,
    description:
      "Sign in to Artemis Web as the reader's own staff account, which the support board, ticket sessions, odi_support_suggest/odi_support_send and the Ask Artemis tools need. action sign_in (the default) shows the reader a card for their password and authenticator code; you never see either. status says who is signed in and until when; sign_out ends the sign-in at ODI. The support tools start the card by themselves when there is no sign-in, so call this only when one of them asks you to.",
    inputSchema: {
      type: "object",
      properties: {
        action: {
          type: "string",
          enum: ["sign_in", "status", "sign_out"],
          description: "Default sign_in.",
        },
      },
    },
    async call(args) {
      const action = args["action"] ?? "sign_in";
      if (action === "status") return await auth.status();
      if (action === "sign_out") return await auth.signOut();
      if (action === "sign_in") return await auth.signIn();
      throw new Error("action is sign_in, status or sign_out.");
    },
  };
}
