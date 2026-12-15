# Changelog Fragments (`changelog.d/`)

Qooqi collects release notes as one small Markdown file per pull request in `changelog.d/` instead of editing a single shared changelog file on every PR (which causes frequent merge conflicts).

## Fragment format

Create a lowercase Markdown file in `changelog.d/` named `<short-slug>.md` (for example, `preload-ipc-verifier.md` or `pr-1234-fix-reconnect.md`). Allowed characters are `a-z`, `0-9`, `.`, `_`, and `-`.

### Option 1: Single-category fragment (frontmatter)

```markdown
---
category: Fixed
pr: 1234
---

- Preserve encrypted desktop credentials when OS safeStorage is temporarily unavailable at boot.
```

Allowed `category` values (canonical release order):

- `Added`
- `Changed`
- `Fixed`
- `Security`
- `Removed`

Optional frontmatter keys:

- `pr`: positive integer PR number (automatically appended as `(#1234)` during assembly if not already present in the bullet)
- `area`: optional short component label (for human triage)

### Option 2: Multi-category fragment (headings)

```markdown
## Added

- Add `node:vm` verification for the built desktop preload IPC contract.

## Security

- Enforce a 3-day `minimumReleaseAge` cooldown in `bunfig.toml`.
```

Each entry must be a non-empty Markdown bullet (`- ...` or `* ...`). Multi-line continuations indented with two or more spaces are preserved as part of the bullet.

## Validation & release assembly

- Validate all fragments:
  ```bash
  bun run changelog:check
  ```
- Preview assembled release notes deterministically without mutating any files:
  ```bash
  node scripts/changelog-fragments.ts --assemble v2.2.0 --date 2026-12-15
  ```
- Write assembled notes to a file (and optionally remove consumed fragments with `--clean`):
  ```bash
  node scripts/changelog-fragments.ts --assemble v2.2.0 --write release-notes.md
  ```
