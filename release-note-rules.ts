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
  return false;
}

/** A release note is a folder under `releasenotes/`: any path there means the session wrote one. */
export const hasReleaseNote = (path: string): boolean => path.startsWith("releasenotes/");

/** A group of commits needs a note when it changes customer-visible code and carries none. */
export function needsReleaseNote(paths: string[]): boolean {
  return paths.some(customerVisible) && !paths.some(hasReleaseNote);
}
