# One-Way Upstream Parity Sync

Qooqi maintains **strictly one-way parity** from upstream (`https://github.com/Emanuele-web04/synara`, branch `main`) into `smolboon/qooqi`.

> **Policy:** Never push, open PRs, or contribute back to `Emanuele-web04/synara`. Never configure an upstream push URL. Sync tooling fetches read-only via HTTPS into `refs/remotes/upstream/main` using `.upstream-sync.json`.

## Architecture

- **`.upstream-sync.json`**: Pins `upstreamRepo`, `upstreamBranch`, `direction: "one-way-pull-only"`, `lastSyncedSha`, `codemodVersion`, `excludePaths`, and `lastSyncedAt`.
- **`scripts/lib/rebrandRules.ts`**: Deterministic, idempotent ordered rules (`rebrandContent`, `rebrandPath`, `REBRAND_CODEMOD_VERSION`) translating upstream slugs, domains (`qooqi.si`), bundle/signing IDs (`si.qooqi.app*`, `si.qooqi.ios`), `.dev`-avoidance rules, case-preserving brand tokens, `QooMate`/`QooBot` (while preserving frozen migrations 148–150 and wire capability `mates.synmate`), targeted user-facing `Qooqi Pro` phrases, paths, and scrubbing upstream Cloudflare account/D1 IDs and zone routes from `wrangler*.{jsonc,toml}` and `.github/workflows/*.{yml,yaml}`.
- **`scripts/sync-upstream.ts`**: Stateless 3-way synthetic merge engine. For each sync from `lastSyncedSha` to `targetSha`, it constructs ephemeral rebranded git trees `BASE` and `TARGET` for touched non-excluded paths and runs `git merge-tree --write-tree --merge-base=<BASE> HEAD <TARGET>`. Mechanical rebrand differences cancel out automatically while Qooqi-specific changes survive cleanly.

## Operator Commands

### 1. Check upstream drift (read-only)

```bash
bun run upstream:check
# Machine-readable JSON output:
node scripts/sync-upstream.ts --check --json
# Offline check against already-fetched refs/remotes/upstream/main:
node scripts/sync-upstream.ts --check --no-fetch
```

The drift report lists:

- Commits ahead and changed/excluded file counts
- New SQLite migrations (`apps/server/src/persistence/Migrations/`) and Drizzle migrations (`apps/api/drizzle/`)
- `package.json` dependency/manifest changes
- New external domains in added lines
- Upstream Wrangler `account_id` entries (scrubbed automatically during sync)
- Files overlapping genuine local Qooqi divergence
- UI-touching paths requiring explicit authorization under `AGENTS.md`

### 2. Sync upstream commits into a working branch

Always start from a clean working tree on a dedicated sync branch (never `main`).

```bash
# Preview merge and detect conflicts without modifying files:
node scripts/sync-upstream.ts --sync --dry-run

# Sync to latest upstream/main (or pin a specific commit):
bun run upstream:sync
node scripts/sync-upstream.ts --sync --target <upstream-sha>
```

### 3. Conflict resolution

If `upstream:sync` reports conflicts:

1. Conflicted files are written with standard `<<<<<<< HEAD` markers and restored as native unmerged index entries (`UU` / `UD` / `AA`). `.upstream-sync.json` is **not** advanced until conflicts are resolved.
2. Resolve each conflict carefully, preserving Qooqi-specific guards (`hostedServices.ts` offline gate, `web:import-cycles` leaf modules, Node 24 remote-policy tests, numeric CI timeouts, non-`pull_request_target` labelers, and scrubbed Wrangler configs).
3. Stage resolved files (`git add ...`) and update `.upstream-sync.json` (`lastSyncedSha`, `lastSyncedAt`, `codemodVersion`).

### 4. Post-sync gates

After syncing:

1. If any `package.json` changed, regenerate the lockfile and install workspace dependencies:
   ```bash
   bun install --lockfile-only
   bun install
   ```
2. Format **only sync-touched files** (`bunx oxfmt <files...>`).
3. Run verification gates before opening a **Draft PR** (never merge or push directly to `main`):
   ```bash
   bun run brand:check
   bun run migrations:check
   bun run windows-runtime:check
   bun run fmt:check
   bun run lint
   bun run typecheck
   bun run test:remote-policy
   bun run test
   ```

## Scheduled Drift Workflow

`.github/workflows/upstream-sync-check.yml` runs weekly (`0 8 * * 1`) with `contents: read` to report drift in the job summary. Manual `workflow_dispatch` with `open_draft_pr=true` optionally updates `sync/upstream-rolling` on `smolboon/qooqi` (without force-pushing) and opens/updates a **Draft PR** for operator review.
