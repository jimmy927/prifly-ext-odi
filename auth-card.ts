/**
 * The sign-in's two steps (`auth.ts` keeps what comes of it): the card that
 * asks the reader for the password and the authenticator code, and ODI's
 * `login` then `totp_verify`. What the reader types goes from the card's
 * answer to ODI and nowhere else: it is in no message, log line or file.
 */

import type { ExtensionApi } from "./prifly-api";
import type { ConfirmFormField } from "./prifly-confirm";

/** The manifest's plain setting naming the staff account; its default is the reader's own. */
export const USERNAME_SETTING = "odiUsername";
export const DEFAULT_USERNAME = "jimmy";
/**
 * An optional vault entry (an api-token the reader files, level 1) holding the
 * password, so the card asks for the code only.
 */
export const PASSWORD_ENTRY = "odi-staff-password";

export type CardApi = Pick<ExtensionApi, "features" | "vault" | "settings" | "confirmForm">;

export type Tokens = { access: string; refresh: string };

export function usernameOf(api: Pick<ExtensionApi, "settings">): string {
  const set = api.settings?.[USERNAME_SETTING];
  return typeof set === "string" && set.trim() !== "" ? set.trim() : DEFAULT_USERNAME;
}

export function post(
  base: string,
  path: string,
  body: unknown,
  bearer?: string,
): Promise<Response> {
  return fetch(`${base}${path}`, {
    method: "POST",
    headers: {
      "Content-Type": "application/json",
      Accept: "application/json",
      ...(bearer === undefined ? {} : { Authorization: `Bearer ${bearer}` }),
    },
    body: JSON.stringify(body),
  });
}

/** What ODI said in its `error` (or `detail`), one short line; "" when it said none. */
async function errorText(response: Response): Promise<string> {
  const body = (await response.json().catch(() => null)) as Record<string, unknown> | null;
  const said = body?.["error"] ?? body?.["detail"];
  return typeof said === "string" ? said.trim().slice(0, 300) : "";
}

async function refused(step: string, response: Response): Promise<Error> {
  const said = await errorText(response);
  return new Error(
    `Not signed in: Artemis Web refused the ${step} (${response.status})${said === "" ? "." : `: ${said}`}`,
  );
}

function fields(savedPassword: boolean): ConfirmFormField[] {
  const code: ConfirmFormField = {
    key: "code",
    label: "Authenticator code",
    value: "",
    required: true,
    hint: "The 6 digits from your authenticator app (a recovery code also works).",
  };
  if (savedPassword) return [code];
  // The card has no masked field kind: the password is drawn as plain text while it is typed.
  return [
    {
      key: "password",
      label: "Password",
      value: "",
      required: true,
      hint: "This field is not masked: the password shows as you type. It goes only to Artemis Web, never to Claude. File it in the Vault as the api-token entry odi-staff-password (level 1) and this card asks for the code only.",
    },
    code,
  ];
}

/** The password and the code, from the card (and the vault for the password when it is filed). */
export async function askCredentials(
  api: CardApi,
  base: string,
  user: string,
): Promise<{ password: string; code: string }> {
  if (!(api.features ?? []).includes("confirm-form") || api.confirmForm === undefined)
    throw new Error(
      "Signing in needs a prifly that can show the sign-in card (feature confirm-form); update prifly.",
    );
  const saved = ((await api.vault?.read(PASSWORD_ENTRY)) ?? "").trim();
  const answer = await api.confirmForm({
    title: "Sign in to Artemis Web",
    summary: `Sign in as ${user} with ${saved === "" ? "your password and " : "the password from the vault and "}the code from your authenticator app. What you type goes only to Artemis Web.`,
    details: `POST ${base}/api/v2/auth/login/, then /api/v2/auth/totp_verify/. The tokens are kept sealed in this extension's secrets for up to 30 days.`,
    form: fields(saved !== ""),
  });
  if (answer === null || "alternative" in answer)
    throw new Error("Not signed in: the sign-in card was cancelled.");
  const password = saved === "" ? (answer["password"] ?? "") : saved;
  const code = (answer["code"] ?? "").replace(/\s+/g, "");
  if (password === "" || code === "")
    throw new Error("Not signed in: the password or the code was empty.");
  return { password, code };
}

/** The tokens of a sign-in with password and code; an Error naming ODI's refusal otherwise. */
export async function exchange(
  base: string,
  user: string,
  credentials: { password: string; code: string },
): Promise<Tokens> {
  const first = await post(base, "/api/v2/auth/login/", {
    username: user,
    password: credentials.password,
  });
  if (!first.ok) throw await refused("password", first);
  const step = (await first.json().catch(() => null)) as {
    second_factor_required?: unknown;
    first_factor_token?: unknown;
  } | null;
  if (step?.second_factor_required !== true || typeof step.first_factor_token !== "string")
    throw new Error(
      `Not signed in: Artemis Web did not ask ${user} for an authenticator code, so this account is not a staff account with a second factor.`,
    );
  const second = await post(base, "/api/v2/auth/totp_verify/", {
    first_factor_token: step.first_factor_token,
    code: credentials.code,
  });
  if (!second.ok) throw await refused("code", second);
  const tokens = (await second.json().catch(() => null)) as Partial<Tokens> | null;
  if (typeof tokens?.access !== "string" || typeof tokens.refresh !== "string")
    throw new Error("Not signed in: Artemis Web's answer carried no tokens.");
  return { access: tokens.access, refresh: tokens.refresh };
}
