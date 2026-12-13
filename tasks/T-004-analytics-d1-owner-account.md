---
id: T-004
title: Move analytics D1 onto the owner account
feature: F-005
constituents: [S2.C1]
domain: 3 Security & Safety
traces_to: [NFR-003, Q-02]
lane: infra
approval: A1
approval_reason: infra
priority: P1
estimate: M
depends_on: []
contract_only: false
touch_set:
  - apps/analytics/wrangler.toml
regenerate:
  - none
flag: none
status: needs-approval
claim: none
pr: none
---

## Context

`apps/analytics/wrangler.toml` still has a D1 `database_id`. `account_id` is already omitted, with a comment that the previous value was upstream hosting. One id was observed. It was not checked against a Cloudflare API. Do not deploy.

## Acceptance checks

| ID   | Criterion                                                                                                                 | Check                                  | Expected               | Type   |
| ---- | ------------------------------------------------------------------------------------------------------------------------- | -------------------------------------- | ---------------------- | ------ |
| AC-1 | Given an owner-created database, when wrangler.toml is updated, then the id matches that database and nothing is deployed | diff of `apps/analytics/wrangler.toml` | id replaced, no deploy | manual |

## Log

- 2026-12-12 14:40 drafted. No Cloudflare call was made.
