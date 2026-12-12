---
id: T-008
title: Clear unused oxlint directives on A1 paths
feature: infra
constituents: [S2.C1]
domain: 5 Code Quality & Anti-Slop
traces_to: [NFR-002]
lane: backend
approval: A1
approval_reason: auth
priority: P1
estimate: M
depends_on: []
contract_only: false
touch_set:
  - .github/scripts/ci-contracts.test.mjs
  - .github/scripts/verify-energy-cloud-probe.cjs
  - apps/desktop/src/electronUpdaterSecurity.test.ts
  - apps/server/src/auth
  - apps/server/src/persistence/MigrationBackup.test.ts
  - apps/server/src/persistence/MigrationBackup.ts
  - apps/server/src/persistence/MigrationSchemaTooNewRecovery.test.ts
  - apps/server/src/persistence/Migrations.test.ts
  - apps/server/src/persistence/Migrations
  - apps/server/src/remoteBillingPolicy.test.ts
  - packages/shared/src/migrationRecovery.test.ts
regenerate:
  - none
flag: none
status: ready
claim: none
pr: none
---

## Context

These are the unused-disable files whose paths match an A1 token (`.github`, `security`, `auth`, `migration`, or `billing`). Computer-backend filenames are not in this set. Pre-build only. Do not widen into a behavior change.

## Acceptance checks

| ID   | Criterion                                                                       | Check                   | Expected                  | Type |
| ---- | ------------------------------------------------------------------------------- | ----------------------- | ------------------------- | ---- |
| AC-1 | Given those files, when oxlint runs, then they report 0 unused-disable warnings | oxlint on the touch set | 0 warnings in those files | auto |

## Log

- 2026-12-12 14:40 split from the 903-warning baseline.
