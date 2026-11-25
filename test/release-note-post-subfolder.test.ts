import { afterEach, describe, expect, test } from "bun:test";
import { mkdtemp, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { setRunner } from "../git";
import type { ConfirmSpec, ExtensionToolContext } from "../prifly-api";
import { type NoteCardApi, releaseNoteTools } from "../release-note-card";
import { CHECKOUT_DIR, fakeSpawn, withToken } from "./note-token";

afterEach(() => setRunner(null));

const SHA = "0123abc";
const PAGES = ["email", "todo", "web"]
  .map((name) => `\n@@@odi-preview@@@ ${name}.html\n<p>${name}</p>`)
  .join("");

async function draft(): Promise<string> {
  const folder = await mkdtemp(join(tmpdir(), "2026-11-16-sub-"));
  await writeFile(join(folder, "en.md"), "# A\n\nText.\n");
  await writeFile(
    join(folder, "release.json"),
    `${JSON.stringify({ audience: "all", level: "small", summary_en: "A" }, null, 2)}\n`,
  );
  return folder;
}

describe("a session working in a subfolder of the checkout", () => {
  test("manage.py runs at the checkout top, with the venv found there", async () => {
    const folder = await draft();
    setRunner(async (cwd, args) => {
      if (args[0] !== "rev-parse") return { code: 0, out: PAGES, err: "" };
      return { code: 0, out: cwd.startsWith(CHECKOUT_DIR) ? CHECKOUT_DIR : tmpdir(), err: "" };
    });
    const spawn = fakeSpawn({ code: 0, output: "Created draft 7\n" });
    const specs: ConfirmSpec[] = [];
    const api = withToken({
      features: ["confirm", "confirm-edit", "confirm-previews"],
      confirmEdit: async (spec) => {
        specs.push(spec);
        return spec.content;
      },
    });
    const withSub: NoteCardApi = {
      ...api,
      sessions: () => [{ id: "s", title: "", cwd: `${CHECKOUT_DIR}/frontend`, state: "" }],
    };
    const [tool] = releaseNoteTools(withSub, spawn.spawn);
    const answer =
      (await tool?.call({ folder, commit: SHA }, { session: "s" } as ExtensionToolContext)) ?? "";
    expect(spawn.calls[0]?.cwd).toBe(CHECKOUT_DIR);
    expect(spawn.calls[0]?.cmd[0]).toBe(`${CHECKOUT_DIR}/.venv/bin/python`);
    expect(answer).toContain("Posted as a draft on prod");
  });
});
