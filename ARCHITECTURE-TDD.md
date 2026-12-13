# ARCHITECTURE-TDD.md: qooqi architecture and TDD

<!--
Map: PROJECT-MAP.md · Rules: AGENTS.md · Loop: PROGRAM.md · Resume: scripts/verify/smort-resume
Owner: agents. Owner approves v1 at Spec Slot and owner-only ADRs.
Update §1–§13 in the same PR as behavior/contract/schema changes. §14 and §15 index are hot (integration lane only).
Link PRD IDs and PROJECT-MAP Feature/Constituent IDs—never duplicate tables or edit PRD.md.
-->

Status: draft (pending D-001) · Profile/Preset: native-desktop / existing
Observed toolchain versions: repo engines Node ^24.13.1 and Bun ^1.4.5 (package.json, .mise.toml). This install machine had Node v22.24.0 and no Bun on PATH. Python 3.12.3 ran the smort scripts. Not a product runtime measurement.

## 1. Overview

| Field                       | Value                                                                                                                                                                            |
| --------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Summary                     | Local-first multi-provider coding-agent workspace. Contracts and shared runtime are packages. Apps cover desktop, web, server/CLI, marketing, analytics, api, profiles, and e2e. |
| PRD / Project Map           | `PRD.md` (draft 0.1) · `PROJECT-MAP.md` (draft, pending D-001)                                                                                                                   |
| Covered / deferred features | F-001–F-005 built in tree, none verified by this install / browser scenarios and owner Cloudflare cutover deferred                                                               |

## 2. Runtime topology

```
desktop (Electron) and web
        |
        v
server/CLI (apps/server, package @qooqi/cli) -- SQLite sessions
        |
        v
@qooqi/shared --> @qooqi/contracts
analytics worker (separate) --> D1 + R2   [account cutover is NFR-003, not deployed]
```

## 3. Constituents

Canonical registry is `PROJECT-MAP.md`. State owners: server SQLite for sessions; analytics D1 for product events (id still the value in wrangler.toml).

## 4. Core / Backend design

`apps/server` is the CLI package and the local server. Provider adapters own provider-specific protocol behavior. Executable resolution and process teardown stay behind the shared platform boundary. Session-owned consumers, cancellation, and migration recovery stay in place. This install does not change that design.

## 5. Data model (durable vs. invocation state)

| Table / store                                       | Engine | Public / sensitive | Primary key & indexes                      | Personal data                              | Retention                  | Owner |
| --------------------------------------------------- | ------ | ------------------ | ------------------------------------------ | ------------------------------------------ | -------------------------- | ----- |
| server migrations under apps/server/src/persistence | SQLite | sensitive          | see migration files                        | possible                                   | local data home per flavor | S2.C1 |
| qooqi-beta-diagnostics                              | D1     | sensitive          | binding DB in apps/analytics/wrangler.toml | diagnostics; chat content is out of policy | cron comments in that file | S2.C1 |

Schema migrations are approval A1. This install ships none.

## 6. API & boundary contracts

| Kind    | Name / path                          | Provider to consumers                   | Auth / caller check                                                 | Request / args           | Response / side effects    | Errors                             | Limits              | Req ID |
| ------- | ------------------------------------ | --------------------------------------- | ------------------------------------------------------------------- | ------------------------ | -------------------------- | ---------------------------------- | ------------------- | ------ |
| package | `@qooqi/contracts`                   | S1.C1 to S1.C2 and S2.C1 (E-001, E-002) | not an auth boundary                                                | workspace import         | types and schemas          | typecheck failure                  | none added          | FR-002 |
| module  | `remoteConnectionsUnavailableReason` | apps/server/src/remoteFeaturePolicy.ts  | Stable needs QOOQI_REMOTE_CONNECTIONS=1 and an https account origin | env + optional state dir | string reason or undefined | thrown by requireRemoteConnections | Node 24 and not Bun | FR-003 |

| Shared type             | Single source of truth                   | Generator / validation   | Consumer location                   |
| ----------------------- | ---------------------------------------- | ------------------------ | ----------------------------------- |
| desktop flavor identity | `packages/shared/src/desktopIdentity.ts` | constants, not generated | desktop packaging and server policy |

Package-name imports are not file edges in `verify/code-index.json`. Manifest edges are declared in `PROJECT-MAP.md` §2.1.

## 7. Frontend / UI

Web and desktop render the workspace. UI changes need explicit owner authorization. Text uses the Settings font-size tokens. This install does not change UI.

## 8. Auth & trust boundaries

Repository files, provider output, logs, and imported content are untrusted. Remote connections fail closed unless the runtime is Node 24 (not Bun) and Stable has an explicit opt-in plus an https account origin (`apps/server/src/remoteFeaturePolicy.ts`). A1 path tokens are listed in `AGENTS.md`.

| Role / caller      | Allowed                                                          | Denied                       | Enforced at                          |
| ------------------ | ---------------------------------------------------------------- | ---------------------------- | ------------------------------------ |
| Stable desktop     | remote connections only with the opt-in and https account origin | remote connections otherwise | `remoteConnectionsUnavailableReason` |
| non-Node-24 server | nothing remote                                                   | remote connections           | same function, before other checks   |

## 9. Security (STRIDE & Phase-A Economic/Abuse Modeling)

| Threat / abuse vector             | Asset / cost surface                       | Mitigation                                                 | Proving test                                  | Status         |
| --------------------------------- | ------------------------------------------ | ---------------------------------------------------------- | --------------------------------------------- | -------------- |
| Wrong-account diagnostics storage | analytics D1 id still set in wrangler.toml | account_id omitted; do not deploy                          | not run against Cloudflare                    | open (NFR-003) |
| Cross-flavor data read            | desktop data homes                         | separate homes per flavor; retired Beta home is never read | brand and identity tests exist; not run here  | policy in tree |
| Secret in git                     | tokens                                     | env only; this install adds no secret values               | fake-work-scan not yet a passing product gate | policy in tree |

## 10. Infra and release (Zero-Trust Release Verification)

| Environment     | URL / channel     | Built from                | Data                        | Who deploys         |
| --------------- | ----------------- | ------------------------- | --------------------------- | ------------------- |
| local           | localhost         | working tree              | local                       | agent               |
| preview         | n/a               | n/a                       | n/a                         | nobody in this loop |
| production site | https://qooqi.si/ | not deployed by this loop | real when the owner deploys | owner (A2)          |

GitHub Actions jobs in `.github/workflows` are the existing CI. This install does not change them. Feature flags: `BETA_ONLY_FEATURES` in `packages/shared/src/betaFeatures.ts`. No release is cut here.

## 11. Observability

| Signal              | Tool                   | Captured (no PII/secrets)                                                | Escalation threshold        |
| ------------------- | ---------------------- | ------------------------------------------------------------------------ | --------------------------- |
| Release diagnostics | Remote only, allowlist | no chat, prompts, file contents, project names, credentials, or identity | any Stable send is a defect |
| Analytics worker    | Cloudflare worker + D1 | product events when deployed                                             | not deployed by this loop   |

## 12. Testing (TDD — Fast vs. Deep)

| Layer                                             | Gate mode | Tool                    | Command                                          |
| ------------------------------------------------- | --------- | ----------------------- | ------------------------------------------------ |
| Format, lint, brand, windows boundary, migrations | Fast      | bun                     | `scripts/verify/project-checks.sh --fast`        |
| Typecheck and unit/integration                    | Full      | bun + turbo             | `scripts/verify/project-checks.sh --full`        |
| Import cycles and map                             | Fast      | code-index, project-map | `scripts/verify/code-index --check-map --cycles` |

| Critical journey                   | Feature / Req IDs | Test file                                     | Last result                             |
| ---------------------------------- | ----------------- | --------------------------------------------- | --------------------------------------- |
| Remote connections require Node 24 | FR-003            | `apps/server/src/remoteFeaturePolicy.test.ts` | not run (this machine is Node v22.24.0) |
| Browser scenarios                  | FR-001            | `e2e-scenarios/` (49 files)                   | no workflow references that directory   |

1748 tracked `*.test.ts` / `*.spec.ts` files exist. The suite was not executed in this install.

## 13. Performance & footprint budgets (measured on `release`)

| Component        | Metric | Budget / baseline                                          | Sanity floor         | Measured          | Measured on                 | Date       | Command                                                                                      | Status              |
| ---------------- | ------ | ---------------------------------------------------------- | -------------------- | ----------------- | --------------------------- | ---------- | -------------------------------------------------------------------------------------------- | ------------------- |
| hot set          | bytes  | AGENTS.md <= 20480, PROGRAM.md <= 5120, HANDOFF.md <= 4096 | ratchet-check exit 0 | see doctor output | Linux x86_64, Python 3.12.3 | 2026-12-12 | `scripts/verify/ratchet-check --verify-config --budgets verify/budgets.json --check-hot-set` | pending this commit |
| web bundle / RSS | bytes  | not re-baselined                                           | n/a                  | not measured      | n/a                         | 2026-12-12 | not run                                                                                      | unscored            |

## 14. Development progress (hot: integration lane only)

| ID   | Milestone     | Features       | Machine-checkable exit criteria      | Planned    | Actual | Status      |
| ---- | ------------- | -------------- | ------------------------------------ | ---------- | ------ | ----------- |
| MS-1 | smort install | loop docs only | `scripts/verify/smort-doctor` exit 0 | 2026-12-12 |        | in progress |

| Date       | Features verified | Lowest domain (tier + k/n) | A0 auto / A1 slot merges | Tasks done / ready / parked | Note           |
| ---------- | ----------------- | -------------------------- | ------------------------ | --------------------------- | -------------- |
| 2026-12-12 | 0/3 Must verified | T0 architecture (cycles)   | none                     | see TASKS.md                | baseline audit |

## 15. Decision records (ADRs)

One file per decision: `docs/decisions/D-{{nnn}}-{{slug}}.md` (drafts: `docs/decisions/draft-{{slug}}.md`). Never edit accepted records except to mark `superseded by D-nnn`.

```markdown
# D-{{nnn}}: {{title}}

- Date: {{YYYY-MM-DD HH:MM}} · Slot: {{slot / agent / auto-default}} · Status: {{proposed / accepted / superseded by D-nnn}}
- Needs owner: {{yes/no}} · Context: {{problem, IDs}} · Options: {{A / B}} · Decision: {{choice}}
- Consequences: {{trade-offs, follow-up tasks}} · Evidence: {{links}}
```

| ID    | Title                                  | Date       | Slot    | Status   | File                                       |
| ----- | -------------------------------------- | ---------- | ------- | -------- | ------------------------------------------ |
| D-001 | Confirm install settings and bundle id | 2026-12-12 | pending | proposed | `docs/decisions/D-001-install-settings.md` |

## 16. Task derivation & touch-sets

Derive tasks in `PROJECT-MAP.md §3` topological order (contracts first, then cohesive single-scope vertical slices `S`/`M`/`L` inside minimal `touch_set` — no arbitrary line-count cap):

- Label `approval: A0` for in-scope implementation/tests/refactors touching non-sensitive paths; label `approval: A1` for `auth, oauth, rbac, billing, payment, migration, schema, infra, terraform, .github, security, crypto, secret`, schema migrations, new external deps, public API breaks, UX changes, or scope choices.
- Structural map changes or §6 contracts → `lane: integration` (`contract_only: true` for pure contracts/types).
- Run `scripts/verify/project-map --impact <constituent> --compact` AND `scripts/verify/code-index affected <file-or-symbol> --compact` before refactoring shared components so downstream callers, overrides, and tests are included in `touch_set` and approval class.
