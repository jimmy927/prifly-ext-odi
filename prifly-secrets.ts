/**
 * Added to `ExtensionApi`. Where `api.features` includes "secrets"; absent on an
 * older prifly: call it as `api.secrets?.get(...)`. Kept per extension and sealed
 * with the vault's device key; a "secret" setting's key is `get(<setting id>)`.
 */
export type ExtensionSecretsApi = {
  /** The value under `key`, or null when there is none. */
  get(key: string): Promise<string | null>;
  /** Stores `value` under `key`; null deletes the key. */
  set(key: string, value: string | null): Promise<void>;
  /** Every key, or only those starting with `prefix`, sorted. */
  keys(prefix?: string): Promise<string[]>;
};
