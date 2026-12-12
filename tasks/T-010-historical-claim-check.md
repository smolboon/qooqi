---
id: T-010
title: Triage historical claim-check findings
feature: infra
constituents: [S2.C1]
domain: 6 Verifiability & Rigor
traces_to: [NFR-001]
lane: integration
approval: A1
approval_reason: scope
priority: P3
estimate: L
depends_on: []
contract_only: false
touch_set:
  - CHANGELOG.md
regenerate:
  - none
flag: none
status: parked (pre-existing historical markdown)
claim: none
pr: none
---

## Context

Stock `claim-check` exited 1 on historical product markdown, mostly `CHANGELOG.md` and computer-use notes, before install scoped the two rules to loop docs. Rewriting that history is not part of install.

## Acceptance checks

| ID   | Criterion                                                               | Check                        | Expected | Type |
| ---- | ----------------------------------------------------------------------- | ---------------------------- | -------- | ---- |
| AC-1 | Given a scoped or cleaned corpus, when claim-check runs, then exit is 0 | `scripts/verify/claim-check` | exit 0   | auto |

## Log

- 2026-12-12 14:40 parked. Install scoped the rules instead of editing the changelog.
