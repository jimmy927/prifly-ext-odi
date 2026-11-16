/**
 * What a customer of Artemis can see, by file path. Edit the rules here to
 * change when a landed session is asked for a release note.
 */

const TEST = /\.test\.tsx?$/;
const EMAIL_LOGIC = /^core\/logic\/(?:.*\/)?[^/]*email[^/]*$/;
const TEST_DIR = /(^|\/)tests?\//i;

/** Whether one changed path (repo-relative, forward slashes) is customer-visible code. */
export function customerVisible(path: string): boolean {
  if (path.startsWith("frontend/mockup/")) return false;
  if (path.startsWith("frontend/components/")) return !TEST.test(path);
  if (EMAIL_LOGIC.test(path)) return true;
  if (path.startsWith("chrome_plugin/src/")) return !TEST.test(path);
  if (path.startsWith("webview2/")) return !TEST.test(path) && !TEST_DIR.test(path);
  if (path.startsWith("desktop_mac/src/") || path.startsWith("desktop_mac/assets/"))
    return !TEST.test(path);
  return false;
}

/**
 * A group of commits needs a note when it changes customer-visible code. A note
 * is no longer in git (it is posted to prod), so nothing in the change shows
 * whether one was written.
 */
export function needsReleaseNote(paths: string[]): boolean {
  return paths.some(customerVisible);
}
