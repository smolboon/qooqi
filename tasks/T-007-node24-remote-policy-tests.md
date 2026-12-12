---
id: T-007
title: Run remote-connection policy tests on Node 24
feature: F-002
constituents: [S2.C1]
domain: 6 Safety
traces_to: [FR-003]
lane: backend
approval: A0
approval_reason: none
priority: P3
estimate: S
depends_on: []
contract_only: false
touch_set:
  - apps/server/src/remoteFeaturePolicy.test.ts
regenerate:
  - none
flag: none
status: ready
claim: none
pr: none
---

## Context

`remoteConnectionsUnavailableReason` returns a Node 24 requirement when `process.versions.bun` is set or the Node major is not 24. The policy test branches on that. This install machine is Node v22.24.0, so the success branch was not observed.

## Acceptance checks

| ID   | Criterion                                                                                        | Check                                         | Expected | Type |
| ---- | ------------------------------------------------------------------------------------------------ | --------------------------------------------- | -------- | ---- |
| AC-1 | Given Node 24 and not Bun, when the policy test file runs, then the supported-runtime cases pass | `apps/server/src/remoteFeaturePolicy.test.ts` | exit 0   | auto |

## Log

- 2026-12-12 14:40 not run on this machine.
