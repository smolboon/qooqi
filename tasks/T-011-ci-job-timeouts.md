---
id: T-011
title: Pin numeric timeouts on label and release jobs
feature: infra
constituents: [S2.C1]
domain: 6 Verifiability & Rigor
traces_to: [NFR-001]
lane: infra
approval: A1
approval_reason: infra
priority: P2
estimate: S
depends_on: []
contract_only: false
touch_set:
  - .github/workflows/issue-labels.yml
  - .github/workflows/pr-labels.yml
  - .github/workflows/pr-size.yml
  - .github/workflows/pr-vouch.yml
  - .github/workflows/release-platform.yml
  - .github/workflows/release.yml
regenerate:
  - none
flag: none
status: ready
claim: none
pr: none
---

## Context

`scripts/verify/ci-guard` exited 1 on the current workflows. Label jobs omit job-level `timeout-minutes`. Two release-platform jobs use 75 and 100. `release.yml` `prepare_cua` uses an expression. These files were not edited in the install. `.github` is an A1 path.

## Acceptance checks

| ID   | Criterion                                                                              | Check                     | Expected | Type |
| ---- | -------------------------------------------------------------------------------------- | ------------------------- | -------- | ---- |
| AC-1 | Given the workflows, when ci-guard runs, then every job has a numeric timeout in range | `scripts/verify/ci-guard` | exit 0   | auto |

## Log

- 2026-12-12 14:40 baseline exit 1. Not changed in the install PR.
