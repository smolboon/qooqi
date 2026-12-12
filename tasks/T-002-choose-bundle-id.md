---
id: T-002
title: Choose the desktop bundle id
feature: F-003
constituents: [S1.C2]
domain: 7 Operational Readiness & UX
traces_to: [FR-003, Q-01]
lane: infra
approval: A1
approval_reason: scope
priority: P0
estimate: M
depends_on: []
contract_only: false
touch_set:
  - packages/shared/src/desktopIdentity.ts
regenerate:
  - none
flag: none
status: needs-approval
claim: none
pr: none
---

## Context

`QOOQI_PRODUCTION_BUNDLE_ID` is `com.emanueledipietro.qooqi`. Flavor ids append `.source`, `.canary`, `.cua`, and `.remote`. Suggestion, not a decision: `si.qooqi.app`. Wait for D-001.

## Acceptance checks

| ID   | Criterion                                                                      | Check                                    | Expected                | Type |
| ---- | ------------------------------------------------------------------------------ | ---------------------------------------- | ----------------------- | ---- |
| AC-1 | Given an accepted bundle id, when identity tests run, then they expect that id | `packages/shared/src/desktopIdentity.ts` | id matches the decision | auto |

## Log

- 2026-12-12 14:40 drafted. Owner decision pending.
