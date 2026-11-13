import { afterEach, describe, expect, test } from "bun:test";
import { chmod, mkdir, mkdtemp, readFile, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { delimiter, join } from "node:path";
import { setRunner } from "../git";
import type { ConfirmSpec, ExtensionToolContext } from "../prifly-api";
import { type NoteCardApi, releaseNoteTools } from "../release-note-card";
import {
  branchImageTag,
  locate,
  renderPreviews,
  usePreviewMachine,
  why,
  wslPath,
} from "../release-note-preview";
import { answerNoteScript } from "./note-machine";

const JSON_TEXT = `${JSON.stringify(
  { audience: "all", level: "minor", summary_en: "Votes" },
  null,
  2,
)}\n`;
const EN = "# Votes on the role card\n\nThe role card now shows its vote count.\n";

async function draft(): Promise<string> {
  const folder = await mkdtemp(join(tmpdir(), "2026-11-08-vote-count-"));
  await writeFile(join(folder, "en.md"), EN);
  await writeFile(join(folder, "release.json"), JSON_TEXT);
  return folder;
}

const read = (folder: string, name: string) => readFile(join(folder, name), "utf8");

type Ran = { code: number; out: string; err: string };
const NAMES = ["email", "todo", "web"];
/** What an older ODI renderer also wrote: the Swedish twins, which are ignored. */
const SV_NAMES = ["email.sv", "todo.sv", "web.sv"];
const pages = (tag: string, names: string[] = NAMES): Ran => ({
  code: 0,
  out: names.map((name) => `\n@@@odi-preview@@@ ${name}.html\n<p>${tag} ${name}</p>`).join(""),
  err: "",
});

let calls: string[][] = [];
/** The fake git runner: every call is recorded and answered by `answer(call number)`. */
function fakeGit(answer: (n: number) => Ran = () => pages("v1")): void {
  calls = [];
  setRunner(async (_cwd, args) => {
    // The note folder is in a checkout; only the render itself is recorded.
    if (args[0] === "rev-parse") return { code: 0, out: "/odi", err: "" };
    // The note files are read and written through the machine's shell too: this "machine" is the temp folder.
    const note = await answerNoteScript(args);
    if (note !== null) return note;
    calls.push(args);
    return answer(calls.length);
  });
}

/** A window with confirm-edit (and confirm-previews unless `previews` is false); `edit` answers each showing. */
function windowWith(edit: (box: string, shown: number) => string | null, previews = true) {
  const specs: ConfirmSpec[] = [];
  const api: NoteCardApi = {
    // The drafts sit in a temp folder: say they are on a WSL machine, where the folder is run in as given.
    sessions: () => [{ id: "s", title: "", cwd: "", state: "", machine: "wsl-ubuntu-20.04" }],
    features: previews
      ? ["confirm", "confirm-edit", "confirm-previews"]
      : ["confirm", "confirm-edit"],
    confirmEdit: async (spec) => {
      specs.push(spec);
      return edit(spec.content, specs.length);
    },
  };
  return { api, specs };
}

async function run(api: NoteCardApi, folder: string): Promise<string> {
  const [tool] = releaseNoteTools(api);
  return (await tool?.call({ folder }, { session: "s" } as ExtensionToolContext)) ?? "";
}

afterEach(() => setRunner(null));

describe("odi_releasenote_confirm previews", () => {
  test("output with only the three English pages (no .sv.html) gives three tabs", async () => {
    fakeGit(() => pages("v1", NAMES));
    const win = windowWith((box) => box);
    await run(win.api, await draft());
    expect(win.specs[0]?.previews?.map((tab) => tab.html)).toEqual([
      "<p>v1 email</p>",
      "<p>v1 todo</p>",
      "<p>v1 web</p>",
    ]);
  });

  test("three tabs with English labels and the edit tab label; the Swedish twins an older renderer prints are ignored", async () => {
    fakeGit(() => pages("v1", [...NAMES, ...SV_NAMES]));
    const win = windowWith((box) => box);
    const answer = await run(win.api, await draft());
    const spec = win.specs[0];
    expect(spec?.previews?.map((tab) => tab.label)).toEqual([
      "News email",
      "To Do",
      "Release notes page",
    ]);
    expect(spec?.previews?.[0]?.html).toBe("<p>v1 email</p>");
    expect(spec?.contentLabel).toBe("Edit text");
    expect(calls).toHaveLength(1);
    const [flag, alias, name, dir] = calls[0] ?? [];
    expect(flag).toBe("-c");
    expect(alias).toStartWith("alias.odi-shell=!f() {");
    expect(alias).toContain('bin/release-note-preview "$1" "$out"');
    expect(name).toBe("odi-shell");
    expect(dir).toContain("2026-11-08-vote-count-");
    expect(answer).toContain("The reader approved the release note");
  });

  test("an edit is written, re-rendered, and the card shown again until confirmed", async () => {
    fakeGit((n) => pages(`v${n}`));
    const win = windowWith((box, shown) =>
      shown === 1 ? box.replace("now shows its vote count", "now shows how many voted") : box,
    );
    const folder = await draft();
    const answer = await run(win.api, folder);
    expect(win.specs).toHaveLength(2);
    expect(calls).toHaveLength(2);
    expect(win.specs[0]?.summary).toContain("Approve this release note");
    expect(win.specs[1]?.summary).toContain("You edited the note — check how it looks now");
    expect(win.specs[1]?.content).toContain("how many voted");
    expect(win.specs[1]?.previews?.[0]?.html).toBe("<p>v2 email</p>");
    expect(await read(folder, "en.md")).toContain("how many voted");
    expect(answer).toContain("The reader edited it first (en.md)");
  });

  test("feedback on the second showing is not approval, and the edit stays in the folder", async () => {
    fakeGit();
    const win = windowWith((box, shown) =>
      shown === 1 ? box.replace("vote count", "tally") : null,
    );
    const folder = await draft();
    const answer = await run(win.api, folder);
    expect(answer).toContain("did not approve");
    expect(answer).toContain("the edit was written to the folder (en.md)");
    expect(await read(folder, "en.md")).toContain("tally");
  });

  test("a failing render is an error with the whole stderr and the exit code, and no card", async () => {
    const stderr = "Unable to find local_settings.py\nTypeError: Bun cannot load the template";
    fakeGit(() => ({ code: 1, out: "", err: stderr }));
    const win = windowWith((box) => box);
    const failure = await run(win.api, await draft()).catch((caught: unknown) => String(caught));
    expect(win.specs).toHaveLength(0);
    expect(failure).toContain("Not done");
    expect(failure).toContain("Exit code: 1");
    expect(failure).toContain(stderr);
    // The one-line reason is the last stderr line, not the harmless warning printed first.
    expect(failure).toContain("(TypeError: Bun cannot load the template)");
    expect(failure).toContain("call odi_releasenote_confirm again");
    expect(failure).toContain("Post nothing");
    expect(failure).not.toContain("The reader approved");
  });

  test("a failed re-render after an edit ends the loop with the error", async () => {
    fakeGit((n) => (n === 1 ? pages("v1") : { code: 3, out: "", err: "warning\nboom" }));
    const win = windowWith((box, shown) => (shown === 1 ? box.replace("vote", "ballot") : box));
    const failure = await run(win.api, await draft()).catch((caught: unknown) => String(caught));
    // Only the first showing happened; the failed re-render shows no text-only card.
    expect(win.specs).toHaveLength(1);
    expect(failure).toContain("Exit code: 3");
    expect(failure).toContain("stderr:\nwarning\nboom");
    expect(failure).toContain("Post nothing");
  });

  test("a WSL share path runs on that distro's machine with its own path", () => {
    expect(locate("\\\\wsl.localhost\\Ubuntu-20.04\\home\\j\\odi\\releasenotes\\x", null)).toEqual({
      dir: "/home/j/odi/releasenotes/x",
      machine: "wsl-ubuntu-20.04",
    });
    expect(locate("\\\\wsl.localhost\\Ubuntu-20.04\\home\\j\\x", "wsl-ubuntu-20.04")).toEqual({
      dir: "/home/j/x",
      machine: "wsl-ubuntu-20.04",
    });
    expect(locate("/home/j/odi", "wsl-u")).toEqual({ dir: "/home/j/odi", machine: "wsl-u" });
  });
});

const FOLDER = "C:\\Users\\jimmy\\src\\odi.worktrees\\odi-42\\releasenotes\\2026-11-09-foo";
const TOP = "C:/Users/jimmy/src/odi.worktrees/odi-42";
type Call = { cwd: string; args: string[]; machine: string | null | undefined };

/** Answers the two Windows-side git reads; the shell script call gets `script`. */
function windowsGit(script: Ran, branch: string | null = "feature/odi-42 x") {
  const seen: Call[] = [];
  setRunner(async (cwd, args, machine) => {
    seen.push({ cwd, args, machine });
    if (args[0] === "rev-parse") return { code: 0, out: TOP, err: "" };
    if (args[0] === "symbolic-ref")
      return branch === null ? { code: 1, out: "", err: "" } : { code: 0, out: branch, err: "" };
    return script;
  });
  return seen;
}
const shellCall = (seen: Call[]) => seen.find((call) => call.args[0] === "-c");

describe("renderPreviews for a Windows checkout", () => {
  test("runs the docker script on the WSL machine with the translated mount, relative note and branch tag", async () => {
    const seen = windowsGit(pages("d"));
    const timers: unknown[] = [];
    const realSetTimeout = globalThis.setTimeout;
    globalThis.setTimeout = ((fn: () => void, ms?: number) => {
      timers.push(ms);
      return realSetTimeout(fn, ms);
    }) as typeof setTimeout;
    let rendered: Awaited<ReturnType<typeof renderPreviews>>;
    try {
      rendered = await renderPreviews(FOLDER, null);
    } finally {
      globalThis.setTimeout = realSetTimeout;
    }
    expect("previews" in rendered && rendered.previews).toHaveLength(3);
    const call = shellCall(seen);
    expect(call?.machine).toBe("wsl-ubuntu-20.04");
    expect(call?.cwd).toBe("/tmp");
    expect(call?.args.slice(2)).toEqual([
      "odi-shell",
      "/mnt/c/Users/jimmy/src/odi.worktrees/odi-42",
      "releasenotes/2026-11-09-foo",
      "feature-odi-42-x",
      "",
    ]);
    const script = call?.args[1] ?? "";
    expect(script).toContain("docker --config");
    expect(script).toContain("manifest inspect");
    expect(script).toContain("manifest unknown|no such manifest");
    expect(script).toContain("tag=master");
    expect(script).toContain("--network none");
    expect(script).toContain('-v "$root:/code:ro"');
    expect(script).toContain("@@@odi-preview@@@");
    expect(script).not.toContain("compose");
    // bun from this distro, node_modules from a volume keyed by the image id, old volumes removed.
    expect(script).toContain('-v "$bun:/usr/local/bin/bun:ro"');
    expect(script).toContain("command -v bun");
    expect(script).toContain("bun is not installed in");
    expect(script).toContain("docker image inspect -f '{{.Id}}'");
    expect(script).toContain("--entrypoint true");
    expect(script).toContain("--mount type=volume,src=odi-preview-modules-$id,dst=$mods");
    expect(script).toContain(
      'mods=/node_modules; [ -d "$root/node_modules" ] && mods=/code/node_modules',
    );
    expect(script).toContain("docker volume ls -q --filter name=odi-preview-modules-");
    expect(script).toContain("grep -v '^Bun v'");
    expect(timers).toContain(600_000);
    // The Windows-side reads ran on this host.
    expect(seen.filter((one) => one.args[0] !== "-c").every((one) => one.machine === null)).toBe(
      true,
    );
  });

  test("a detached HEAD sends an empty tag (the script uses master)", async () => {
    const seen = windowsGit(pages("d"), null);
    await renderPreviews(FOLDER, null);
    expect(shellCall(seen)?.args.at(-2)).toBe("");
  });

  test("a configured preview machine is used", async () => {
    const seen = windowsGit(pages("d"));
    usePreviewMachine("wsl-debian");
    try {
      await renderPreviews(FOLDER, null);
    } finally {
      usePreviewMachine(undefined);
    }
    expect(shellCall(seen)?.machine).toBe("wsl-debian");
  });
});

describe("renderPreviews failures and routing", () => {
  const failure = async (script: Ran) => {
    windowsGit(script);
    return renderPreviews(FOLDER, null);
  };

  test("each failure comes back as its reason, whole stderr and exit code", async () => {
    const docker = "Docker Desktop is not running (x); start it";
    expect(await failure({ code: 21, out: "", err: docker })).toEqual({
      failed: { reason: docker, stderr: docker, code: 21 },
    });
    const login = "The stack's ghcr.io login is missing (c). Create it with: h";
    expect(await failure({ code: 22, out: "", err: login })).toEqual({
      failed: { reason: login, stderr: login, code: 22 },
    });
    const pull = "Could not pull i:t: denied. Pulls use the stack's own login: h";
    expect(await failure({ code: 24, out: "", err: pull })).toEqual({
      failed: { reason: pull, stderr: pull, code: 24 },
    });
    const missing = "bin/release-note-preview: not found";
    expect(await failure({ code: 20, out: "", err: missing })).toEqual({
      failed: {
        reason: `bin/release-note-preview is not in the ODI checkout ${TOP} (odi-189 is not on its branch yet)`,
        stderr: missing,
        code: 20,
      },
    });
    const module = "Unable to find local_settings.py\nModuleNotFoundError: x";
    expect(await failure({ code: 1, out: "", err: module })).toEqual({
      failed: { reason: "ModuleNotFoundError: x", stderr: module, code: 1 },
    });
    expect(await failure({ code: 124, out: "", err: "timed out after 600 s" })).toEqual({
      failed: { reason: "timed out after 600 s", stderr: "timed out after 600 s", code: 124 },
    });
    expect(await failure({ code: 0, out: "nothing", err: "" })).toEqual({
      failed: {
        reason: "bin/release-note-preview did not write all three pages",
        stderr: "",
        code: 0,
      },
    });
  });

  test("the one-line reason is the last non-empty stderr line", () => {
    expect(why(1, "first\nsecond\n\nlast\n\n")).toBe("last");
    expect(why(1, "  \n")).toBe("exited with code 1");
  });
});

describe("the docker script under sh", () => {
  /** The script's lines up to and including the one containing `last` (all of them for null), run by sh with `home` as HOME (skipped without sh). */
  async function runScriptThrough(
    last: string | null,
    home: string,
    stubbed: { docker?: string; nodeModules?: boolean } = {},
  ): Promise<{ code: number; err: string; dockerCalls: string }> {
    const seen = windowsGit(pages("d"));
    await renderPreviews(FOLDER, null);
    const lines = (shellCall(seen)?.args[1] ?? "")
      .replace(/^alias\.odi-shell=!f\(\) \{ /, "")
      .replace(/\n\}; f$/, "")
      .split("\n");
    const upto = (
      last === null ? lines : lines.slice(0, lines.findIndex((line) => line.includes(last)) + 1)
    ).join("\n");
    const root = await mkdtemp(join(tmpdir(), "odi-root-"));
    await mkdir(join(root, "bin"));
    await writeFile(join(root, "bin", "release-note-preview"), "");
    if (stubbed.nodeModules === true) await mkdir(join(root, "node_modules"));
    const stub = await mkdtemp(join(tmpdir(), "odi-stub-"));
    const log = join(stub, "calls").replaceAll("\\", "/");
    await writeFile(
      join(stub, "docker"),
      `#!/bin/sh\necho "$*" >> ${log}\n${stubbed.docker ?? ""}`,
    );
    await writeFile(join(stub, "bun"), "#!/bin/sh\n");
    await chmod(join(stub, "docker"), 0o755);
    await chmod(join(stub, "bun"), 0o755);
    const child = Bun.spawn(
      ["sh", "-c", `f() { ${upto}\n}; f "$1" n t`, "sh", root.replaceAll("\\", "/")],
      {
        env: {
          ...process.env,
          HOME: home.replaceAll("\\", "/"),
          PATH: `${stub}${delimiter}${process.env["PATH"]}`,
        },
        stdout: "pipe",
        stderr: "pipe",
      },
    );
    const [err, code] = await Promise.all([new Response(child.stderr).text(), child.exited]);
    const dockerCalls = await readFile(join(stub, "calls"), "utf8").catch(() => "");
    return { code, err, dockerCalls };
  }

  /** A docker that accepts everything except `run`, which fails with `stderr` and exit 125. */
  const dockerFailingRun = (stderr: string) =>
    [
      'case "$*" in',
      '  *"image inspect"*) echo sha256:0123456789abcdef; exit 0;;',
      `  *"--entrypoint python "*) printf '%b\\n' ${JSON.stringify(stderr)} >&2; exit 125;;`,
      "esac",
      "",
    ].join("\n");
  const LOGIN =
    '{\n\t"auths": {\n\t\t"ghcr.io": {\n\t\t\t"auth": "dXNlcjp0b2tlbg=="\n\t\t}\n\t}\n}\n';

  test.skipIf(Bun.which("sh") === null)(
    "the modules volume goes to /node_modules unless the checkout has a node_modules folder",
    async () => {
      const without = await runScriptThrough(null, await homeWith(LOGIN), {
        docker: dockerFailingRun("x"),
      });
      const render = (calls: string) =>
        calls.split("\n").find((line) => line.includes("--entrypoint python")) ?? "";
      expect(render(without.dockerCalls)).toContain("dst=/node_modules ");
      const withModules = await runScriptThrough(null, await homeWith(LOGIN), {
        docker: dockerFailingRun("x"),
        nodeModules: true,
      });
      expect(render(withModules.dockerCalls)).toContain("dst=/code/node_modules ");
    },
    30_000,
  );

  test.skipIf(Bun.which("sh") === null)(
    "the volume is filled from the image at /code/node_modules, with no checkout mounted, before the render",
    async () => {
      const ran = await runScriptThrough(null, await homeWith(LOGIN), {
        docker: dockerFailingRun("x"),
      });
      const runs = ran.dockerCalls.split("\n").filter((line) => line.startsWith("run "));
      expect(runs).toHaveLength(2);
      const [fill, render] = runs;
      expect(fill).toContain("src=odi-preview-modules-0123456789ab,dst=/code/node_modules");
      expect(fill).toContain("--entrypoint true");
      expect(fill).not.toContain(":/code:ro");
      expect(render).toContain("--entrypoint python");
      expect(render).toContain(":/code:ro");
      expect(render).toContain("src=odi-preview-modules-0123456789ab,dst=/node_modules");
    },
    30_000,
  );

  test.skipIf(Bun.which("sh") === null)(
    "a docker error gives its own line as the reason, not its usage hint or Bun's footer",
    async () => {
      const stderr =
        "docker: Error response from daemon: make mountpoint \"/code/node_modules\": mkdirat: read-only file system.\nRun 'docker run --help' for more information\nUsage:  docker run [OPTIONS] IMAGE\nBun v1.4.2 (Linux x64)";
      const ran = await runScriptThrough(null, await homeWith(LOGIN), {
        docker: dockerFailingRun(stderr),
      });
      expect(ran.code).toBe(125);
      expect(ran.err.trim()).toStartWith("docker: Error response from daemon: make mountpoint");
      expect(ran.err.trim().split("\n")).toHaveLength(1);
    },
    30_000,
  );

  async function homeWith(config: string): Promise<string> {
    const home = await mkdtemp(join(tmpdir(), "odi-home-"));
    const dir = join(home, ".local", "share", "odi", "docker");
    await mkdir(dir, { recursive: true });
    await writeFile(join(dir, "config.json"), config);
    return home;
  }

  test.skipIf(Bun.which("sh") === null)(
    "the ghcr login check accepts the tab-indented config Docker writes, and refuses none",
    async () => {
      const tabs =
        '{\n\t"auths": {\n\t\t"ghcr.io": {\n\t\t\t"auth": "dXNlcjp0b2tlbg=="\n\t\t}\n\t}\n}\n';
      const ok = await runScriptThrough("ghcr.io login is missing", await homeWith(tabs));
      expect(ok.err).not.toContain("login is missing");
      const empty = '{\n\t"auths": {\n\t\t"ghcr.io": {}\n\t}\n}\n';
      const missing = await runScriptThrough("ghcr.io login is missing", await homeWith(empty));
      expect(missing.code).toBe(22);
      expect(missing.err).toContain("ghcr.io login is missing");
    },
    30_000,
  );
});

describe("renderPreviews edge cases", () => {
  test("an unreachable distro names it", async () => {
    setRunner(async (_cwd, args) => {
      if (args[0] === "-c") throw new Error("wsl.exe: connection attempt failed");
      return args[0] === "rev-parse"
        ? { code: 0, out: TOP, err: "" }
        : { code: 0, out: "master", err: "" };
    });
    const rendered = await renderPreviews(FOLDER, null);
    expect("failed" in rendered && rendered.failed.reason).toContain(
      "the WSL distro wsl-ubuntu-20.04 could not be reached",
    );
    expect("failed" in rendered && rendered.failed.code).toBeNull();
  });

  test("a folder outside any checkout is a reason, not a throw", async () => {
    setRunner(async () => ({ code: 128, out: "", err: "fatal: not a git repository" }));
    expect(await renderPreviews(FOLDER, null)).toEqual({
      failed: { reason: `${FOLDER} is not in a git checkout`, stderr: "", code: null },
    });
  });

  test("a WSL share path and a checkout on a WSL machine keep the old script", async () => {
    const seen: Call[] = [];
    setRunner(async (cwd, args, machine) => {
      if (args[0] === "rev-parse") return { code: 0, out: "/home/j/odi", err: "" };
      seen.push({ cwd, args, machine });
      return pages("w");
    });
    await renderPreviews("\\\\wsl.localhost\\Ubuntu-20.04\\home\\j\\odi\\releasenotes\\x", null);
    await renderPreviews("/home/j/odi/releasenotes/x", "wsl-ubuntu-20.04");
    expect(seen).toHaveLength(2);
    for (const call of seen) {
      expect(call.machine).toBe("wsl-ubuntu-20.04");
      expect(call.args[1]).toContain('bin/release-note-preview "$1" "$out"');
      expect(call.args[1]).not.toContain("docker");
    }
    expect(seen[0]?.cwd).toBe("/home/j/odi/releasenotes/x");
  });

  test("wslPath and branchImageTag follow ODI", () => {
    expect(wslPath("C:/Users/j/odi")).toBe("/mnt/c/Users/j/odi");
    expect(wslPath("D:\\x\\y")).toBe("/mnt/d/x/y");
    expect(branchImageTag("feature/odi-42+x")).toBe("feature-odi-42-x");
    expect(branchImageTag("a".repeat(200))).toHaveLength(128);
  });
});
