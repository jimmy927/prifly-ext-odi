/**
 * A drafted release note drawn as customers will see it: the ODI checkout that
 * holds the note folder renders it with `bin/release-note-preview`, and the six
 * self-contained pages come back as preview tabs for the confirm card.
 */

import * as git from "./git";

export type Preview = { label: string; html: string };
export type Rendered = { previews: Preview[] } | { unavailable: string };

const MARK = "@@@odi-preview@@@";
const PAGES: [file: string, label: string][] = [
  ["email", "News email"],
  ["todo", "To Do"],
  ["web", "Release notes page"],
];
const FILES = [
  ...PAGES.map(([file, label]) => ({ name: `${file}.html`, label })),
  ...PAGES.map(([file, label]) => ({ name: `${file}.sv.html`, label: `${label} (sv)` })),
];

/** Render in a throwaway folder on the checkout's machine and print each page under a marker line. */
const SCRIPT = [
  "out=$(mktemp -d) || exit 1",
  'bin/release-note-preview "$1" "$out" >/dev/null || { code=$?; rm -rf "$out"; exit $code; }',
  `for f in ${FILES.map((file) => file.name).join(" ")}; do printf '\\n${MARK} %s\\n' "$f"; cat "$out/$f"; done`,
  'rm -rf "$out"',
].join("\n");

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

function why(code: number, err: string): string {
  if (code === 127 || /bin\/release-note-preview: (no such file|not found)/i.test(err))
    return "bin/release-note-preview is not in that ODI checkout (odi-189 is not on its branch yet)";
  return (
    err
      .split("\n")
      .find((line) => line.trim() !== "")
      ?.trim() ?? `exited with code ${code}`
  );
}

/** Render the note folder; never throws: a failure comes back as the reason. */
export async function renderPreviews(folder: string, machine: string | null): Promise<Rendered> {
  const at = locate(folder, machine);
  try {
    const { code, out, err } = await git.shell(at.dir, SCRIPT, [at.dir], at.machine);
    if (code !== 0) return { unavailable: why(code, err) };
    const previews = parsePages(`\n${out}`);
    return previews === null
      ? { unavailable: "bin/release-note-preview did not write all six pages" }
      : { previews };
  } catch (caught) {
    return { unavailable: String(caught) };
  }
}
