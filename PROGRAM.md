# PROGRAM.md: hot loop settings for qooqi

<!--
Hot Settings Sheet (<= 5 KB). Full operational procedures, daily rhythm, slot brief & reply syntax: docs/OPERATIONS.md.
Map: PROJECT-MAP.md · Rules: AGENTS.md · Playbook: docs/PLAYBOOK.md · Workflow: DEVELOPMENT-WORKFLOW.md · Resume: scripts/verify/smort-resume
Owner: smolboon. Agents follow it; settings change only with owner approval.
All times are local Europe/Amsterdam time.
-->

## 0. Loop settings & availability slots

### 0.1 Core settings
| Field | Value |
|---|---|
| Owner, time zone | smolboon, Europe/Amsterdam |
| Availability slots | Morning 08:30-08:45, Evening 18:30-18:45; weekends async-only (ASSUMPTION) (e.g., `Morning 08:30–08:45`, `Evening 18:30–18:45`; weekends `async-only`) |
| `A0` continuous flow | `stage-smort-dev` (`stage-smort-dev` = verified `A0` merges to `smort/dev`, promoted to `main` at slots; OR `auto-merge-main` = verified `A0` auto-merges to `main` under ADR `D-001`) |
| `A1` Merger (`main`) | owner (`owner` default; or `integration agent` under ADR `D-nnn`) |
| Trusted authors | smolboon (owner + configured agent handles) |
| Maturity target | production (`mvp` / `production` / `hardened`) |
| Lifecycle mode | `active` (`docs/OPERATIONS.md §5.1`) |
| Max concurrent `A1`/in-flight PRs | `5` (default `5`, excluding `smort/ops-audit` and merged/staged `A0`) |
| Slot `A1` batch cap | `5` `A1` PRs per slot (default `5`; always admits ≥ 1; per-ticket line size unbounded; large PRs risk-sliced) |
| Nightly audit budget | `45` min (default `45`) |
| Channels | Briefs: PR / gate-brief · `A2` Escalations: PR/issue [ESCALATION] (quiet hours 22:00-08:00 (ASSUMPTION)) |
| Usage cap / Weekly spend cap | 70% (default 70%; `docs/OPERATIONS.md §6.7`) / $0 (\$0 until Monday plan) |
| Release freeze | off (`docs/OPERATIONS.md §6.6`) |
| Scheduled jobs | manual (`manual` or cron/CI job names; `smort.md §5.4`) |

### 0.2 Agent roster & delegation matrix
Roster mode: `solo`. Route tasks by `lane`, `approval`, and capabilities (`scripts/verify/tasks-index --live --next --lane <lane> --compact`). In `solo` mode, the lone agent runs Builder and Integration steps sequentially and uses a fresh clean-context session for verification (`smort.md §5.1`).

| Agent full ID | Role | Lanes owned | Capabilities | Verifies |
|---|---|---|---|---|
| `solo-integration` | Integration | `integration`, `infra`, `ops` | git, CI, `A0` promotion, `lessons-reflect`, `gate-brief`, `slot-apply`, human-PR bookkeeping | Never verifies own tasks |
| `solo-builder` | Builder | `backend`, `data`, `auth` | Language toolchain, DB/contract tests | Never verifies own tasks |
| `solo-builder` | Builder | `frontend`, `ux` | Browser/Playwright screenshots, a11y | Never verifies own tasks |
| `fresh-session-verifier` | Verifier | All (read-only clean checkout) | Different model preferred (or fresh clean-context session) | Every `A0`/`A1` PR |
| `smolboon` | Owner / Human | `A1` approvals, `A2` escalations, optional human PRs (`docs/PLAYBOOK.md §2.8`) | Product & risk decisions at availability slots | Spot checks |

## 1. Approval & operations quick map

| Class / Event | Agent Action | Cold Manual Reference (`project-map --section`) |
|---|---|---|
| **`A0` (Autonomous)** | Build red→green (no line cap), verify, integrate continuously onto `smort/dev` Day 0 (or `main` per `D-001`) | `docs/OPERATIONS.md §1, §4.3` |
| **`A1` (Slot Merge)** | Always build, test, verify, & open PR into `awaiting-slot` (never ask in chat); merge to `main` at slot via `slot-apply` | `docs/OPERATIONS.md §3, §4.2, §7` |
| **`A2` (Emergency)** | Interrupt immediately ONLY for outages, security incidents, spend breaches, or prod deploys | `docs/OPERATIONS.md §4.7, §6.2–§6.3` |
| **3-Outcome Triage** | Reproducible defect → 1 task; fixed fail→pass → 1 PR; unrun suspicion/style churn → create nothing | `docs/OPERATIONS.md §6.3` |
| **Slot / Nightly / Complete** | `T-45` reconcile + `conflict-matrix` · `T-15` freeze · `T-10` `gate-brief` · `T-0` `slot-apply` · `22:00` audit · `maintenance` when done | `docs/OPERATIONS.md §2, §4–§8` |
