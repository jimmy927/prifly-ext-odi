---
setup:
  - bun install --frozen-lockfile
---

A single bun package (`bun.lock`), with dev dependencies only: biome, TypeScript and
`@types/bun`. The extension's own code has no runtime dependencies, and `panel/` is plain
HTML, JS and CSS with no build step.

Tests: `bun test`. Checks: `bun run typecheck` (`tsc --noEmit`) and `bun run check` (biome).

What it relies on outside the worktree:
- `bun` on PATH.
- `git` on PATH: `test/` runs real git against throwaway repos in the system temp dir.
- `config.json`, `state.json` and `queue/` are gitignored and belong to the installed copy under
  `~/.local/share/prifly/extensions/prifly-ext-odi`, not to a worktree. Neither the tests nor the
  checks need them.
