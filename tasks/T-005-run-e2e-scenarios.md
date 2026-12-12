---
id: T-005
title: Run the browser scenarios under e2e-scenarios
feature: F-001
constituents: [S2.C1]
domain: 1 Correctness & Soundness
traces_to: [FR-001]
lane: infra
approval: A0
approval_reason: none
priority: P2
estimate: L
depends_on: []
contract_only: false
touch_set:
  - e2e-scenarios
regenerate:
  - none
flag: none
status: ready
claim: none
pr: none
---

## Context

`e2e-scenarios/` has 49 tracked files. No file under `.github/workflows` references that directory. This task records a real run. Wiring CI is a later A1 change because `.github` is sensitive.

## Acceptance checks

| ID   | Criterion                                                                                            | Check                            | Expected           | Type |
| ---- | ---------------------------------------------------------------------------------------------------- | -------------------------------- | ------------------ | ---- |
| AC-1 | Given the scenario tree, when a documented command runs, then the log says pass or the exact failure | command recorded in the task log | exit code captured | auto |

## Log

- 2026-12-12 14:40 drafted. Not run.
