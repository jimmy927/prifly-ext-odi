/**
 * A drafted release note drawn as customers will see it: the ODI checkout that
 * holds the note folder renders it with `bin/release-note-preview`, and the three
 * self-contained pages come back as preview tabs for the confirm card. Only the
 * three English pages are read; any other file the renderer writes (older
 * renderers also wrote `.sv.html` twins) is ignored.
 */

import * as git from "./git";

export type Preview = { label: string; html: string };
/** Why a render failed: a one-line reason, the render's whole stderr, and its exit code (null where nothing ran). */
export type Failure = { reason: string; stderr: string; code: number | null };
export type Rendered = { previews: Preview[] } | { failed: Failure };

const MARK = "@@@odi-preview@@@";
const PAGES: [file: string, label: string][] = [
  ["email", "News email"],
  ["todo", "To Do"],
  ["web", "Release notes page"],
];
const FILES = PAGES.map(([file, label]) => ({ name: `${file}.html`, label }));

/** Print each page under a marker line, then remove the throwaway folder `$out`. */
const PRINT = [
  `for f in ${FILES.map((file) => file.name).join(" ")}; do printf '\\n${MARK} %s\\n' "$f"; cat "$out/$f"; done`,
  'rm -rf "$out"',
];

/** Render in a throwaway folder on the checkout's machine and print each page under a marker line. */
const SCRIPT = [
  '[ -f bin/release-note-preview ] || { echo "bin/release-note-preview: not found" >&2; exit 20; }',
  "out=$(mktemp -d) || exit 1",
  'bin/release-note-preview "$1" "$out" >/dev/null || { code=$?; rm -rf "$out"; exit $code; }',
  ...PRINT,
].join("\n");

/** ODI's CI image, and the docker config its stack uses for the registry (see ODI's scripts/stack_docker.py). */
const IMAGE = "ghcr.io/artemisrec/odi";

/**
 * Render a Windows checkout in ODI's CI image, from the WSL distro where ODI's
 * stack runs. $1 the checkout as that distro sees it (/mnt/c/...), $2 the note
 * folder relative to it, $3 the branch's image tag ("" for a detached HEAD),
 * $4 the note folder as that distro sees it when it is outside the checkout
 * ("" when inside; it is mounted read-only at /note).
 * Every refusal is one stderr line saying why, and the renderer's own stderr
 * passes through whole; registry calls use the stack's own config (the Windows one names a credential helper that fails here).
 */
const DOCKER_SCRIPT = [
  `root=$1; note=$2; tag=$3; ext=$4; img=${IMAGE}; cfg="$HOME/.local/share/odi/docker"`,
  'hint="docker --config $cfg login ghcr.io -u <user> --password-stdin (run scripts/ghcr_login.py through prifly\'s vault entry ghcr-read)"',
  '[ -f "$root/bin/release-note-preview" ] || { echo "bin/release-note-preview: not found" >&2; exit 20; }',
  'command -v docker >/dev/null 2>&1 || { echo "Docker Desktop is not running (its WSL integration provides docker); start it" >&2; exit 21; }',
  // Docker writes config.json indented with tabs, and "auth" need not be the entry's first key.
  `tr -d ' \\t\\r\\n' < "$cfg/config.json" 2>/dev/null | grep -q '"ghcr.io":{[^}]*"auth":"[^"]' || { echo "The stack's ghcr.io login is missing ($cfg/config.json). Create it with: $hint" >&2; exit 22; }`,
  'if [ -n "$tag" ]; then',
  '  m=$(docker --config "$cfg" manifest inspect "$img:$tag" 2>&1 >/dev/null) && rc=0 || rc=$?',
  "  if [ $rc -ne 0 ]; then",
  '    if printf %s "$m" | grep -qiE "manifest unknown|no such manifest"; then tag=master',
  '    else echo "docker manifest inspect $img:$tag failed: $(printf %s "$m" | grep -v \'^[[:space:]]*$\' | tail -n 1)" >&2; exit 23; fi',
  "  fi",
  "else tag=master; fi",
  'p=$(docker --config "$cfg" pull "$img:$tag" 2>&1) || { echo "Could not pull $img:$tag: $(printf %s "$p" | grep -v \'^[[:space:]]*$\' | tail -n 1). Pulls use the stack\'s own login: $hint" >&2; exit 24; }',
  // The renderer shells out to bun, which the CI image lacks: mount this distro's own (Linux) bun.
  // git's agent may not have ~/.bun/bin on PATH.
  'bun=$(command -v bun || echo "$HOME/.bun/bin/bun"); [ -x "$bun" ] || { echo "bun is not installed in this WSL distro (the CI image has none; install it with curl -fsSL https://bun.sh/install | bash)" >&2; exit 26; }',
  // The mounted checkout hides the image's /code/node_modules, and a Windows checkout has none: a named
  // volume keyed by the image id is filled from the image the first time (minutes), instant after.
  `id=$(docker image inspect -f '{{.Id}}' "$img:$tag" | cut -c8-19)`,
  '[ -n "$id" ] || { echo "docker image inspect $img:$tag gave no image id" >&2; exit 27; }',
  // Docker fills a new volume only from the image's content at the volume's destination, and the image's
  // modules are at /code/node_modules: fill it there once, with no checkout mounted (it copies when the volume
  // is empty and does nothing once it has content).
  'f=$(docker run --rm --network none --mount type=volume,src=odi-preview-modules-$id,dst=/code/node_modules --entrypoint true "$img:$tag" 2>&1) || { echo "Could not fill the node_modules volume: $(printf %s "$f" | grep -v \'^[[:space:]]*$\' | grep -v -e "^Run \'docker" -e "^Usage:" | tail -n 1)" >&2; exit 28; }',
  // The checkout is mounted read-only, so Docker cannot create a /code/node_modules mountpoint in one that
  // has none ("mkdirat ... read-only file system"). Node and bun resolution walk up to /node_modules at the
  // filesystem root, so the volume goes there instead when the checkout has no node_modules folder. A checkout
  // that has its own (a Linux one, since Windows ones are the wrong platform) is covered by the image's modules
  // at /code/node_modules: the image's CI-matched set wins, as in the live-verified run.
  'mods=/node_modules; [ -d "$root/node_modules" ] && mods=/code/node_modules',
  "out=$(mktemp -d) || exit 1",
  'arg="/code/$note"; [ -n "$ext" ] && arg=/note',
  'e=$(docker run --rm --network none -e PYTHONDONTWRITEBYTECODE=1 -v "$root:/code:ro" ${ext:+-v "$ext:/note:ro"} -v "$bun:/usr/local/bin/bun:ro" --mount type=volume,src=odi-preview-modules-$id,dst=$mods -v "$out:/out" -w /code --entrypoint python "$img:$tag" bin/release-note-preview "$arg" /out 2>&1 >/dev/null) || { code=$?; rm -rf "$out"; [ $code -eq 127 ] && code=25; printf %s "$e" | grep -v \'^[[:space:]]*$\' | grep -v \'^Bun v\' | grep -v -e "^Run \'docker" -e "^Usage:" >&2; exit $code; }',
  // Old images' volumes are big; keep only this image's.
  `docker volume ls -q --filter name=odi-preview-modules- | grep -v "$id" | xargs -r docker volume rm >/dev/null 2>&1 || true`,
  ...PRINT,
].join("\n");

/** A pull can be slow, and the first render of an image fills its node_modules volume (about 2.5 minutes). */
const DOCKER_TIMEOUT_MS = 600_000;

const DEFAULT_PREVIEW_MACHINE = "wsl-ubuntu-20.04";
let previewMachine = DEFAULT_PREVIEW_MACHINE;

/** The machine (a WSL distro) whose docker renders a Windows checkout's previews; config `previewMachine`. */
export function usePreviewMachine(machine: string | undefined): void {
  previewMachine = machine ?? DEFAULT_PREVIEW_MACHINE;
}

/** The configured WSL machine: also where a posix checkout the host left without a machine lives. */
export const configuredWslMachine = (): string => previewMachine;

/** A Windows drive path as the WSL distro sees it: C:\x\y becomes /mnt/c/x/y. */
export function wslPath(path: string): string {
  return path
    .replace(/^([A-Za-z]):/, (_, drive: string) => `/mnt/${drive.toLowerCase()}`)
    .replaceAll("\\", "/");
}

/** The tag CI publishes a branch under (ODI's branch_image_tag): anything outside [A-Za-z0-9_.-] becomes "-", cut to 128. */
export function branchImageTag(branch: string): string {
  return branch.replace(/[^A-Za-z0-9_.-]/g, "-").slice(0, 128);
}

/** Where a note folder is, as the machine holding it sees it: a WSL share path on this host becomes that distro's own path. */
export function locate(
  folder: string,
  machine: string | null,
): { dir: string; machine: string | null } {
  const share = /^[\\/]{2}wsl(?:\.localhost|\$)[\\/]([^\\/]+)(.*)$/i.exec(folder);
  if (share === null) return { dir: folder, machine };
  const distro = share[1] ?? "";
  return {
    dir: (share[2] ?? "").replaceAll("\\", "/") || "/",
    machine: `wsl-${distro.toLowerCase()}`,
  };
}

/** The pages out of the script's output; null when one is missing. */
export function parsePages(out: string): Preview[] | null {
  const pages = new Map<string, string>();
  for (const part of out.split(`\n${MARK} `).slice(1)) {
    const end = part.indexOf("\n");
    pages.set(part.slice(0, end), part.slice(end + 1));
  }
  const previews: Preview[] = [];
  for (const { name, label } of FILES) {
    const html = pages.get(name);
    if (html === undefined || html === "") return null;
    previews.push({ label, html });
  }
  return previews;
}

/** The one-line reason for a failed run: the last non-empty stderr line, the error itself (warnings come first). */
export function why(code: number, err: string, checkout: string | null = null): string {
  if (/bin\/release-note-preview: (no such file|not found)/i.test(err))
    return `bin/release-note-preview is not in the ODI checkout ${checkout ?? "that renders it"} (odi-189 is not on its branch yet)`;
  return (
    err
      .split("\n")
      .findLast((line) => line.trim() !== "")
      ?.trim() ?? `exited with code ${code}`
  );
}

const failed = (reason: string, stderr: string, code: number | null): Rendered => ({
  failed: { reason, stderr, code },
});

const slashes = (path: string): string => path.replaceAll("\\", "/");

/** The note folder relative to its checkout's top (both as git on Windows writes them); null when it is outside. */
function relativeTo(top: string, folder: string): string | null {
  const base = `${slashes(top).replace(/\/+$/, "")}/`;
  const path = slashes(folder);
  return path.toLowerCase().startsWith(base.toLowerCase()) ? path.slice(base.length) : null;
}

/**
 * The checkout to render in and the note's place in it: the folder's own
 * checkout, else (a scratchpad draft) the session's Windows `checkout` with the
 * folder as `ext`, to mount beside it as the distro sees it.
 */
async function dockerTarget(
  folder: string,
  checkout: string | null,
): Promise<{ top: string; note: string; ext: string } | Rendered> {
  const own = await git.topLevel(folder, null);
  const note = own === null ? null : relativeTo(own, folder);
  if (own !== null && note !== null) return { top: own, note, ext: "" };
  const session = checkout !== null && /^[A-Za-z]:[\\/]/.test(checkout) ? checkout : null;
  const top = session === null ? null : await git.topLevel(session, null);
  if (top === null)
    return failed(
      `${folder} is not in a git checkout${session === null ? "" : `, and the session's ODI checkout ${session} is not one either`}`,
      "",
      null,
    );
  return { top, note: "", ext: wslPath(folder) };
}

/**
 * Render a note in a Windows checkout in ODI's CI image on the WSL distro. A
 * folder outside any checkout (a scratchpad draft) renders with the session's
 * `checkout`, the folder mounted read-only beside it.
 */
async function renderInDocker(folder: string, checkout: string | null): Promise<Rendered> {
  const target = await dockerTarget(folder, checkout);
  if (!("top" in target)) return target;
  const { top, note, ext } = target;
  const branch = await git.branchName(top, null);
  const tag = branch === null ? "" : branchImageTag(branch);
  const root = wslPath(top);
  const ran = await git
    // Run from /tmp, not the checkout: a Windows worktree's .git file names a C:/ path that WSL's git cannot open.
    // The script uses only its arguments, so where it starts does not matter.
    .shell("/tmp", DOCKER_SCRIPT, [root, note, tag, ext], previewMachine, DOCKER_TIMEOUT_MS)
    .catch((caught: unknown) => ({ code: -1, out: "", err: String(caught) }));
  if (ran.code === 0) return finish(ran.out, ran.err);
  if (ran.code === -1)
    return failed(
      `the WSL distro ${previewMachine} could not be reached: ${ran.err}`,
      ran.err,
      null,
    );
  if (ran.code === 128)
    return failed(
      `git could not run the script on ${previewMachine}: ${why(ran.code, ran.err, top)}`,
      ran.err,
      ran.code,
    );
  return failed(why(ran.code, ran.err, top), ran.err, ran.code);
}

function finish(out: string, err: string): Rendered {
  const previews = parsePages(`\n${out}`);
  return previews === null
    ? failed("bin/release-note-preview did not write all three pages", err, 0)
    : { previews };
}

/**
 * Render the note folder; never throws: a failure comes back with its reason,
 * whole stderr and exit code.
 * A Windows checkout on this host renders in ODI's CI image through WSL's
 * docker (its Python has no Django); a WSL share path or a checkout on
 * another machine runs its own bin/release-note-preview. A folder outside any
 * checkout (drafted in a session's scratchpad) renders with `checkout`, the
 * calling session's own ODI checkout.
 */
export async function renderPreviews(
  folder: string,
  machine: string | null,
  checkout: string | null = null,
): Promise<Rendered> {
  const at = locate(folder, machine);
  try {
    if (at.machine === null && /^[A-Za-z]:[\\/]/.test(at.dir))
      return await renderInDocker(at.dir, checkout);
    let top = await git.topLevel(at.dir, at.machine);
    let cwd = at.dir;
    if (top === null) {
      if (checkout === null)
        return failed(
          `${folder} is not in a git checkout and the calling session has no ODI checkout to render it with`,
          "",
          null,
        );
      const home = locate(checkout, machine);
      if (home.machine !== at.machine)
        return failed(
          `${folder} is on ${at.machine ?? "this host"} but the session's ODI checkout ${checkout} is on ${home.machine ?? "this host"}`,
          "",
          null,
        );
      cwd = top = home.dir;
    }
    const { code, out, err } = await git.shell(cwd, SCRIPT, [at.dir], at.machine);
    if (code !== 0) return failed(why(code, err, top), err, code);
    return finish(out, err);
  } catch (caught) {
    return failed(String(caught), String(caught), null);
  }
}
