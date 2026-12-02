/**
 * The extension's own secret settings (`rabbitUrl`), with a migration from
 * the vault entry that key used to live in.
 *
 * MIGRATION-ONLY: the old entry name stays in the manifest's `vault` list so a
 * key a reader already filed keeps working without retyping. Remove
 * `OLD_RABBIT_ENTRY` and this file's vault fallback in a later release.
 */

import type { ExtensionApi } from "./prifly-api";

/** The manifest's secret setting ids; the value is `api.secrets.get(<id>)`. */
export const RABBIT_FIELD = "rabbitUrl";

/** Migration-only: the vault entry this key lived in before it was a setting. */
export const OLD_RABBIT_ENTRY = "odi-prod-rabbitmq";

/** Where the reader adds the key; every message about a missing key says this. */
export const SETTINGS_PLACE = "Settings → Extensions → ODI deploys";

type OwnSecretApi = Pick<ExtensionApi, "features" | "secrets" | "vault" | "log">;

/**
 * The key now, or null: read at each call and never kept, so a replaced key
 * takes effect at once. The extension's own secret `field` wins; where it is
 * empty the old vault entry is read, copied into `field` once and used. On a
 * prifly without setting secrets the vault entry is used as it is.
 */
export async function ownSecret(
  api: OwnSecretApi,
  field: string,
  oldVaultEntry: string,
): Promise<string | null> {
  const features = api.features ?? [];
  const canStore =
    features.includes("secrets") &&
    features.includes("setting-secret") &&
    api.secrets !== undefined;
  if (canStore) {
    const own = (await api.secrets?.get(field))?.trim();
    if (own !== undefined && own !== "") return own;
  }
  const old = (await api.vault?.read(oldVaultEntry))?.trim();
  if (old === undefined || old === "") return null;
  if (canStore) {
    try {
      await api.secrets?.set(field, old);
      api.log("secret_migrated", {
        message: `copied ${oldVaultEntry} from the vault into this extension's secrets`,
        field,
      });
    } catch {
      // Not stored this time: the vault entry still works, and the next call tries again.
    }
  }
  return old;
}
