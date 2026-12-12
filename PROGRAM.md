# PROGRAM.md: hot loop settings for qooqi

<!--
Hot Settings Sheet (<= 5 KB). Procedures: docs/OPERATIONS.md.
Owner: smolboon. All times are Europe/Amsterdam.
-->

## 0. Loop settings & availability slots

### 0.1 Core settings

| Field                             | Value                                                                                             |
| --------------------------------- | ------------------------------------------------------------------------------------------------- |
| Owner, time zone                  | smolboon, Europe/Amsterdam                                                                        |
| Availability slots                | Morning 08:30-08:45, Evening 18:30-18:45; weekends async-only (ASSUMPTION)                        |
| `A0` continuous flow              | `stage-smort-dev`                                                                                 |
| `A1` Merger (`main`)              | owner                                                                                             |
| Trusted authors                   | smolboon (ASSUMPTION: repo owner)                                                                 |
| Maturity target                   | production (ASSUMPTION)                                                                           |
| Lifecycle mode                    | `active`                                                                                          |
| Max concurrent `A1`/in-flight PRs | `5`                                                                                               |
| Slot `A1` batch cap               | `5`                                                                                               |
| Nightly audit budget              | `45` min                                                                                          |
| Channels                          | Briefs: PR / gate-brief. Escalations: PR/issue [ESCALATION]. Quiet hours 22:00-08:00 (ASSUMPTION) |
| Usage cap / Weekly spend cap      | 70% / $0                                                                                          |
| Release freeze                    | off                                                                                               |
| Scheduled jobs                    | manual                                                                                            |

### 0.2 Agent roster

Roster mode: `solo`. One agent runs builder then integration. Verification is a fresh session (`smort.md` §5.1).

| Agent full ID            | Role        | Lanes owned             | Verifies        |
| ------------------------ | ----------- | ----------------------- | --------------- |
| `solo-integration`       | Integration | integration, infra, ops | Never own tasks |
| `solo-builder`           | Builder     | backend, frontend       | Never own tasks |
| `fresh-session-verifier` | Verifier    | read-only               | Every A0/A1 PR  |
| `smolboon`               | Owner       | slot decisions          | Spot checks     |

## 1. Approval quick map

| Class | Action                                           | Manual                  |
| ----- | ------------------------------------------------ | ----------------------- |
| A0    | Build, verify, integrate to `smort/dev`          | docs/OPERATIONS.md §4.3 |
| A1    | Build and queue `awaiting-slot`                  | docs/OPERATIONS.md §3   |
| A2    | Stop for outage, security, spend, or prod deploy | docs/OPERATIONS.md §6.3 |
