---
id: T-009
title: Break the apps/web runtime import cycles
feature: F-001
constituents: [S2.C1]
domain: 2 Architecture & Dependencies
traces_to: [FR-001]
lane: frontend
approval: A0
approval_reason: none
priority: P2
estimate: L
depends_on: []
contract_only: false
touch_set:
  - apps/web/src
regenerate:
  - none
flag: none
status: ready
claim: none
pr: none
---

## Context

`scripts/verify/code-index build --no-rebuild --cycles` exited 1 and printed 8 runtime cycles, all under `apps/web/src` (clipboard/toast, store/sidebar, and the code editor models). The fast gate runs this check. Do not edit A1 paths inside the diff.

## Acceptance checks

| ID   | Criterion                                                         | Check                                                   | Expected | Type |
| ---- | ----------------------------------------------------------------- | ------------------------------------------------------- | -------- | ---- |
| AC-1 | Given the web sources, when cycle detection runs, then it exits 0 | `scripts/verify/code-index build --no-rebuild --cycles` | exit 0   | auto |

## Log

- 2026-12-12 14:40 baseline exit 1, 8 cycles.
