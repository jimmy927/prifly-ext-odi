import type { ExtensionApi } from "./prifly-api";

/**
 * Open `url` in the reader's browser through the host (`api.openUrl`), which
 * knows how to do it on each platform. An older prifly lacks it: that is a page
 * that did not open, the same as a browser that failed to start. Never throws.
 */
export async function openUrl(api: ExtensionApi, url: string): Promise<boolean> {
  if (api.features?.includes("open-url") !== true || typeof api.openUrl !== "function") {
    return false;
  }
  try {
    return await api.openUrl(url);
  } catch {
    return false;
  }
}
