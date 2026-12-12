# AUDIT-LOG.md: qooqi audit history (append-only)

<!--
Map: PROJECT-MAP.md · Rules: AGENTS.md · Loop: PROGRAM.md · Resume: scripts/verify/smort-resume
Owner: integration lane only (committed on `smort/ops-audit`). Append-only; newest entry at bottom.
Corrections append a new line: `Correction to YYYY-MM-DD: <what> (<evidence>)`. All times in Europe/Amsterdam.
-->

## Entry template

```markdown
## {{YYYY-MM-DD}}

Audit: {{HH:MM–HH:MM}} · Base SHA: {{sha}} · Auditor: {{full ID}} · Verifier: {{full ID}}
Features: {{x/y Must}} · Lowest domain: {{T1 3/4 Domain}} · At target: {{n/8}} · Autonomy: {{a0_n}} `A0` / {{a1_n}} `A1` · Pre-slot catches: {{n}}

### Domain changes (changed only)

| #   | Domain | Before | After (verified) | Cause (PR / task) | Evidence |
| --- | ------ | ------ | ---------------- | ----------------- | -------- |

### Availability slots & continuous A0 promotions

- Continuous `A0` promoted (`stage-smort-dev`): {{T-nnn (#n), ... or "none"}}
- Slot `{{Name HH:MM}}`: Merged `{{M0, M1 (#n)}}` · Decisions `{{D-nnn}}` · Conflicts `{{x/y}}` · Reconcile `{{n}}` min · Usage `{{u}}%`

### Verifier outcomes & ratchets

- Verifier: {{n}} verified / {{n}} failed / {{n}} unverifiable · Ratchets & budgets held: {{yes/no}} (tests {{before→after}}, cov {{before→after}}, hot-set {{bytes}} B)
- Tasks auto-created / archived / parked: {{summary}} · Lessons reflected: {{active/retired_stale/human_overrides}} · Known mistakes promoted: {{M-n or none}}
```

## Log

<!-- Append entries below this line. -->

## 2026-12-12

Audit: 13:10–14:40 UTC (Europe/Amsterdam slot clock) · Base SHA: a2c2f335c169bc46de97bb032a4d666d8f3e060b · Auditor: solo-integration · Verifier: not run
Features: 0/3 Must verified · Lowest 8-domain tier: T0 Architecture · At target: 0/8 · Autonomy: 0 A0 / 0 A1 · Pre-slot catches: 0

This is the install baseline. Before is `main` at the base SHA. After is this install. Scores are 0–5 (0 absent, 1 thin, 2 partial, 3 adequate, 4 strong, 5 hardened). Unscored means not measured. 4 of 25 are unscored. Sorted by the before score, then by domain number.

| #   | v3 domain           | Before   | After    | Note                                                                                                                                       |
| --- | ------------------- | -------- | -------- | ------------------------------------------------------------------------------------------------------------------------------------------ |
| 2   | Memory              | 1        | 2        | No handoff or lessons on main. The mechanism exists after install and is still empty of history.                                           |
| 3   | Swarm               | 1        | 2        | No lanes on main. Solo roster after. Not a fleet.                                                                                          |
| 15  | Wiring Q&A          | 1        | 2        | No proving table on main. A few observed flows are in `ARCHITECTURE-TDD.md` §8.                                                            |
| 16  | E2E                 | 1        | 1        | 49 files under `e2e-scenarios/`. No workflow runs them.                                                                                    |
| 19  | Hygiene             | 1        | 1        | oxlint 1.55.0: 903 warnings, 0 errors, exit 0, 5630 files. Same tree either side.                                                          |
| 22  | A/B testing         | 1        | 1        | Beta feature flags exist. No experiment ledger.                                                                                            |
| 1   | Architecture        | 2        | 2        | Contracts, shared, and apps are real. Eight runtime cycles in `apps/web`.                                                                  |
| 4   | Soundness           | 2        | 2        | 1748 test files. Suite not executed here.                                                                                                  |
| 5   | Security            | 2        | 2        | Written boundaries. gitleaks absent. Analytics D1 id still set.                                                                            |
| 8   | Ergonomics          | 2        | 2        | Docs exist. This machine has Node v22.24.0 and no Bun. Engines ask for Node ^24.13.1 and Bun ^1.4.5.                                       |
| 12  | Features            | 2        | 2        | Workspace code is present. Bundle id and hero pixels are still pre-rebrand.                                                                |
| 17  | Review rigor        | 2        | 2        | CI workflows exist. The new fast gate is not green because of the cycles.                                                                  |
| 20  | Hardness            | 2        | 2        | Remote connections fail closed off Node 24. No fuzz run.                                                                                   |
| 21  | Holistic            | 2        | 3        | `PROJECT-MAP.md` now owns `apps`, `packages`, and `scripts`.                                                                               |
| 23  | Verifiability       | 2        | 3        | `ci-guard --self-test` and `claim-check --self-test` exit 0. Full historical `claim-check` was exit 1, so the rule is scoped to loop docs. |
| 24  | QA / output quality | 2        | 2        | Reporting rules exist. Product QA was not measured.                                                                                        |
| 25  | Merge readiness     | 2        | 2        | `main` untouched. Identity leftovers remain. This change is a draft.                                                                       |
| 7   | Skills/tools        | 2        | 3        | Repo scripts existed. 23 verify scripts are extracted. Product checks exit 2 until Bun is installed.                                       |
| 6   | Safety              | 3        | 3        | `remoteFeaturePolicy.ts` denies remote connections off Node 24 and, on Stable, without opt-in.                                             |
| 11  | Capabilities        | 3        | 3        | Multi-surface code is present and was not exercised.                                                                                       |
| 14  | Wiring over allow   | 3        | 3        | Remote policy is default-deny. A full grant table was not built.                                                                           |
| 9   | RAM usage           | unscored | unscored | Not measured.                                                                                                                              |
| 10  | Lightweightedness   | unscored | unscored | Bundle check not run.                                                                                                                      |
| 13  | Functionality       | unscored | unscored | App not booted.                                                                                                                            |
| 18  | Sanity              | unscored | unscored | Negative controls not run.                                                                                                                 |

### Domain changes (8-domain scorecard)

| #   | Domain       | Before       | After   | Cause         | Note          |
| --- | ------------ | ------------ | ------- | ------------- | ------------- |
| 2   | Architecture | no scorecard | T0, 0/4 | install audit | cycles exit 1 |
| 5   | Code quality | no scorecard | T0, 0/4 | install audit | 903 warnings  |

### Availability slots & continuous A0 promotions

- Continuous A0 promoted (`stage-smort-dev`): none
- Slot: none yet. D-001 is queued.

### Verifier outcomes & ratchets

- Verifier: 0 verified / 0 failed / 1 install unverified by a fresh session · Ratchets held: not tested against a product run (test_count floor stays 0)
- Tasks drafted, not archived. Lessons: none yet.

Measured on: Linux x86_64, kernel 6.12.115+, Node v22.24.0, Bun not installed, Python 3.12.3, 2026-12-12.
