---
id: T-006
title: Clear unused oxlint directives outside A1 paths
feature: infra
constituents: [S2.C1]
domain: 5 Code Quality & Anti-Slop
traces_to: [NFR-002]
lane: backend
approval: A0
approval_reason: none
priority: P1
estimate: L
depends_on: []
contract_only: false
touch_set:
  - apps
  - packages
  - scripts
regenerate:
  - none
flag: none
status: ready
claim: none
pr: none
---

## Context

oxlint 1.55.0 reported 903 unused-disable warnings and 0 errors (exit 0, 5630 files). 13 of those files match A1 path tokens and belong to T-008. This task edits only the rest.

## Acceptance checks

| ID   | Criterion                                                                                              | Check                                       | Expected            | Type |
| ---- | ------------------------------------------------------------------------------------------------------ | ------------------------------------------- | ------------------- | ---- |
| AC-1 | Given the non-sensitive files, when oxlint runs, then those files contribute 0 unused-disable warnings | `oxlint --report-unused-disable-directives` | warning count drops | auto |
| AC-2 | Given the diff, when touch-set-check runs, then no A1 path is modified                                 | `scripts/verify/touch-set-check`            | no sensitive hit    | auto |

## Log

- 2026-12-12 14:40 baseline count 903.
