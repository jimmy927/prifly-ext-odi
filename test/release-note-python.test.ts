import { afterEach, describe, expect, test } from "bun:test";
import { setRunner } from "../git";
import { postNote } from "../release-note-post";
import { fakeSpawn, TOKEN } from "./note-token";

afterEach(() => setRunner(null));

describe("which python runs it", () => {
  const WT = "/work/odi.worktrees/odi-9";
  const MAIN = "/work/odi";
  const target = (machine: string | null) => ({
    folder: "/n",
    cwd: WT,
    machine,
    commit: null,
  });
  const commonIs = (dir: string | null) =>
    setRunner(async (cwd, args) => {
      if (args.includes("--show-toplevel")) return { code: 0, out: cwd, err: "" };
      return dir === null ? { code: 128, out: "", err: "no" } : { code: 0, out: dir, err: "" };
    });

  test("the checkout's own venv wins", async () => {
    commonIs(`${MAIN}/.git`);
    const spawn = fakeSpawn(undefined, undefined, [`${MAIN}/.venv/bin/python`]);
    await postNote(spawn.spawn, TOKEN, target(null), "linux");
    expect(spawn.calls[0]?.cmd[0]).toBe(`${WT}/.venv/bin/python`);
  });

  test("without its own venv, the main checkout's is used", async () => {
    commonIs(`${MAIN}/.git`);
    const spawn = fakeSpawn(undefined, undefined, [`${WT}/.venv/bin/python`]);
    const text = await postNote(spawn.spawn, TOKEN, target(null), "linux");
    expect(spawn.calls[0]?.cmd[0]).toBe(`${MAIN}/.venv/bin/python`);
    expect(spawn.calls[0]?.cwd).toBe(WT);
    expect(text).toContain("Posted as a draft");
  });

  test("a WSL checkout falls back too, probing through wsl.exe", async () => {
    commonIs(`${MAIN}/.git`);
    const spawn = fakeSpawn(undefined, undefined, [`${WT}/.venv/bin/python`]);
    await postNote(spawn.spawn, TOKEN, target("wsl-Ubuntu"), "win32");
    expect(spawn.calls[0]?.cmd.slice(0, 7)).toEqual([
      "wsl.exe",
      "-d",
      "Ubuntu",
      "--cd",
      WT,
      "--exec",
      `${MAIN}/.venv/bin/python`,
    ]);
  });

  test("neither: refused with a plain message, nothing spawned, no bare python", async () => {
    commonIs(`${MAIN}/.git`);
    const spawn = fakeSpawn(undefined, undefined, [
      `${WT}/.venv/bin/python`,
      `${MAIN}/.venv/bin/python`,
    ]);
    const text = await postNote(spawn.spawn, TOKEN, target(null), "linux");
    expect(spawn.calls).toHaveLength(0);
    expect(text).toContain(`no Python environment in ${WT} or ${MAIN}`);
    expect(text).toContain("Not posted");
  });

  test("no git answer and no own venv is refused too", async () => {
    commonIs(null);
    const spawn = fakeSpawn(undefined, undefined, [`${WT}/.venv/bin/python`]);
    const text = await postNote(spawn.spawn, TOKEN, target(null), "linux");
    expect(spawn.calls).toHaveLength(0);
    expect(text).toContain(`no Python environment in ${WT}.`);
  });
});
