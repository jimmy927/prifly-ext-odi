import { afterEach, describe, expect, test } from "bun:test";
import * as git from "../git";
import type { Commit, Group } from "../grouping";
import type { ExtensionApi } from "../prifly-api";
import { nudgeReleaseNotes } from "../release-note";
import { customerVisible, needsReleaseNote } from "../release-note-rules";
import { parseState, type State } from "../state";

afterEach(() => git.setRunner(null));

describe("needsReleaseNote", () => {
  test("a customer-visible component without a note needs one", () =>
    expect(needsReleaseNote(["frontend/components/x.tsx"])).toBe(true));
  test("a releasenotes path in the change no longer excuses it: notes live on prod", () =>
    expect(needsReleaseNote(["frontend/components/x.tsx", "releasenotes/2026-11-08-x/en.md"])).toBe(
      true,
    ));
  test("tests and the mockup are not customer-visible", () => {
    expect(needsReleaseNote(["frontend/components/x.test.tsx"])).toBe(false);
    expect(needsReleaseNote(["frontend/components/x.test.ts"])).toBe(false);
    expect(needsReleaseNote(["frontend/mockup/components/x.tsx"])).toBe(false);
  });
  test("email logic, the Chrome extension and the Windows app are customer-visible", () => {
    expect(customerVisible("core/logic/email_layout.py")).toBe(true);
    expect(customerVisible("core/logic/mail/email_render.py")).toBe(true);
    expect(customerVisible("chrome_plugin/src/content.ts")).toBe(true);
    expect(customerVisible("webview2/App/Main.cs")).toBe(true);
    expect(customerVisible("webview2/tests/Main.cs")).toBe(false);
  });
  test("Artemis Desktop for macOS source and assets are customer-visible, not tests or build files", () => {
    expect(customerVisible("desktop_mac/src/login_item.ts")).toBe(true);
    expect(customerVisible("desktop_mac/assets/about.html")).toBe(true);
    expect(customerVisible("desktop_mac/src/cookie_domain_filter.test.ts")).toBe(false);
    expect(customerVisible("desktop_mac/package.json")).toBe(false);
  });
  test("a Mac-only change (e27cfdcb0) needs a note", () =>
    expect(
      needsReleaseNote([
        "desktop_mac/src/login_item.ts",
        "desktop_mac/src/main.ts",
        "desktop_mac/src/menu_bar.ts",
      ]),
    ).toBe(true));
  test("backend, docs and an empty change are not", () => {
    expect(needsReleaseNote(["core/logic/pricing.py", "README.md"])).toBe(false);
    expect(needsReleaseNote([])).toBe(false);
  });
  test("one visible file among others is enough", () =>
    expect(needsReleaseNote(["core/a.py", "chrome_plugin/src/a.ts"])).toBe(true));
});

const BASE = "b".repeat(40);
const OLD = "0".repeat(40);
const commit = (sha: string): Commit => ({
  sha,
  author: "a",
  subject: `subject ${sha[0]}`,
  date: "",
});
const A = "a".repeat(40);
const C = "c".repeat(40);

/** A fake git: `changes` per sha, and `old` shas are ancestors of the baseline. */
function fakeGit(changes: Record<string, string[]>, old: string[] = [OLD]): void {
  git.setRunner(async (_cwd, args) => {
    if (args[0] === "merge-base")
      return { code: old.includes(args[2] ?? "") ? 0 : 1, out: "", err: "" };
    if (args[0] === "diff-tree")
      return { code: 0, out: (changes[args[4] ?? ""] ?? []).join("\n"), err: "" };
    if (args[0] === "rev-parse") return { code: 0, out: BASE, err: "" };
    return { code: 1, out: "", err: "unexpected" };
  });
}

function world(baseline: string | null = BASE, asked: string[] = []) {
  const prompts: { to: string; text: string; event: unknown }[] = [];
  const logs: string[] = [];
  const api = {
    prompt: async (to: string, text: string, event?: unknown) => {
      prompts.push({ to, text, event });
      return { delivered: true };
    },
    log: (event: string) => void logs.push(event),
  } as unknown as ExtensionApi;
  const state: State = parseState({ releaseNotes: { baseline, asked } });
  return { at: { api, state }, prompts, logs };
}

const group = (sha: string, session: Group["session"] = { id: "s1", title: "t" }): Group => ({
  session,
  commits: [commit(sha)],
});
const run = (w: ReturnType<typeof world>, groups: Group[]) =>
  nudgeReleaseNotes(w.at, groups, "/odi/.git", null);

describe("nudgeReleaseNotes", () => {
  test("a landed group touching a component without a note gets exactly one notice", async () => {
    fakeGit({ [A]: ["frontend/components/x.tsx"] });
    const w = world();
    await run(w, [group(A)]);
    expect(w.prompts).toHaveLength(1);
    expect(w.prompts[0]?.to).toBe("s1");
    expect(w.prompts[0]?.text).toContain("aaaaaaa subject a");
    expect(w.prompts[0]?.text).toContain(".claude/skills/releasenotes/SKILL.md");
    expect(w.prompts[0]?.text).toContain("odi_releasenote_confirm");
    expect(w.prompts[0]?.text).toContain("Pass `commit`");
    expect(w.prompts[0]?.text).toContain("The developer approves the note on the card");
    expect(w.prompts[0]?.text).toContain(
      "product management or sales edit and approve it in the release notes staff review in Artemis",
    );
    expect(w.prompts[0]?.text).toContain("call odi_releasenote_skip with commits [aaaaaaa]");
    expect(w.prompts[0]?.text).not.toContain("no release note needed");
    expect(w.at.state.releaseNotes.asked).toEqual([A]);
  });
  test("several commits of one group make one notice", async () => {
    fakeGit({ [A]: ["frontend/components/x.tsx"], [C]: ["frontend/components/y.tsx"] });
    const w = world();
    await run(w, [{ session: { id: "s1", title: "t" }, commits: [commit(A), commit(C)] }]);
    expect(w.prompts).toHaveLength(1);
    expect(w.prompts[0]?.text).toContain("aaaaaaa");
    expect(w.prompts[0]?.text).toContain("ccccccc");
  });
  test("the notice says to post from the scratchpad and commit nothing", async () => {
    fakeGit({ [A]: ["frontend/components/x.tsx"] });
    const w = world();
    await run(w, [group(A)]);
    expect(w.prompts[0]?.text).toContain("Pass `commit`");
    expect(w.prompts[0]?.text).toContain("commit nothing");
    expect(w.prompts[0]?.text).not.toContain("post_release_note");
    expect(w.prompts[0]?.text).not.toContain("vault");
    expect(w.prompts[0]?.text).not.toContain("no release note came with it");
  });
  test("a tests-only group gets none", async () => {
    fakeGit({ [A]: ["frontend/components/x.test.tsx"] });
    const w = world();
    await run(w, [group(A)]);
    expect(w.prompts).toHaveLength(0);
  });
  test("a sha already asked about is not asked again, in this run or after a restart", async () => {
    fakeGit({ [A]: ["frontend/components/x.tsx"] });
    const w = world();
    await run(w, [group(A)]);
    await run(w, [group(A)]);
    expect(w.prompts).toHaveLength(1);
    const restarted = world(BASE, JSON.parse(JSON.stringify(w.at.state.releaseNotes.asked)));
    await run(restarted, [group(A)]);
    expect(restarted.prompts).toHaveLength(0);
  });
  test("commits at or before the baseline are never asked about", async () => {
    fakeGit({ [OLD]: ["frontend/components/x.tsx"] });
    const w = world();
    await run(w, [group(OLD)]);
    expect(w.prompts).toHaveLength(0);
  });
  test("the first run records the baseline and asks about nothing", async () => {
    fakeGit({ [A]: ["frontend/components/x.tsx"] });
    const w = world(null);
    await run(w, [group(A)]);
    expect(w.prompts).toHaveLength(0);
    expect(w.at.state.releaseNotes.baseline).toBe(BASE);
  });
  test("commits with no session are logged, not prompted", async () => {
    fakeGit({ [A]: ["frontend/components/x.tsx"] });
    const w = world();
    await run(w, [group(A, null)]);
    expect(w.prompts).toHaveLength(0);
    expect(w.logs).toContain("release_note_no_session");
  });
  test("a notice that was not delivered is tried again", async () => {
    fakeGit({ [A]: ["frontend/components/x.tsx"] });
    const w = world();
    const api = {
      ...w.at.api,
      prompt: async () => ({ delivered: false }),
    } as unknown as ExtensionApi;
    await nudgeReleaseNotes({ api, state: w.at.state }, [group(A)], "/odi/.git", null);
    expect(w.at.state.releaseNotes.asked).toEqual([]);
    await run(w, [group(A)]);
    expect(w.prompts).toHaveLength(1);
  });
});
