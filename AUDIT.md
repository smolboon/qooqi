# AUDIT.md: qooqi multi-dimensional grading (snapshot)

<!--
Map: PROJECT-MAP.md · Rules: AGENTS.md · Playbook: docs/PLAYBOOK.md · Loop: PROGRAM.md · Resume: scripts/verify/smort-resume
Owner: integration lane (rebuilt nightly on `smort/ops-audit`, ≤ 45 min).
History lives in `AUDIT-LOG.md`. Builders attach domain evidence in `changes/T-nnn.md`.
-->

Audit date: 2026-12-12 · Base SHA: a2c2f335c169bc46de97bb032a4d666d8f3e060b · Auditor: solo-integration · Verifier: not run
Profile: native-desktop · Maturity target: `production` (`mvp` / `production` / `hardened`)

## 0. Multi-dimensional grading rules (canonical)

1. **Two orthogonal axes:**
   - **Completion & Autonomy (§1):** Feature Completion (`Must` verified / total), Verification Confidence, and Counted Autonomy Health (`A0` shipped without interrupts, pre-slot catches, hot-set budget usage).
   - **8 Engineering Domains (§2 & §4):** Each graded by **Discrete Maturity Tier (`T0`–tier 3) + Exact Checklist Ratio (`k/n` criteria passing toward the next tier)**—eliminating both subjective 0.1-point LLM jitter and coarse flatline blindness!
2. **Tier definitions:**
   - **`T0` (Broken / Unverified)** — failing core checks, active P0/P1 flaw, or missing baseline proof.
   - **`T1` (Baseline / MVP)** — all T1 checklist items pass.
   - **`T2` (Production-Ready)** — all T1 + T2 checklist items pass.
   - **tier 3 (Hardened)** — all T1 + T2 + tier 3 checklist items pass.
   - **`unscored`** (no fresh evidence) · **`n/a (reason, D-nnn)`** (owner-approved).
3. **Target by Maturity:** `mvp` = `T1` all (`T2` on Domains 1 & 3); `production` = `T2` all; `hardened` = tier 3 all.
4. **Evidence & Verifier authority:** Every checked criterion cites tool output, gate log, `file:line`, `"Measured on:"`, or screenshot (never private local workstation paths). Unevidenced = unchecked / `unscored`. Verifier recomputes from linked evidence obeying anti-circularity (`docs/PLAYBOOK.md §3.5`).
5. **Objective merge blocks:** Tier regression, `k/n` checklist drop on a touched domain, ratchet/budget regression, perf regression > `5%` or broken sanity floor, failed gate/`claim-check`/`ci-guard`/QA item, or new P0/P1 finding.
6. **Rotation:** Nightly pass audits 2–3 rotating domains (oldest first) + every domain touched today, within `45` min; Sunday audits all 8.

## 1. Executive & completion dashboard

| Dimension                     | Metric                                                                                                                                     | Current                                                    | Target                                 |
| ----------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------ | ---------------------------------------------------------- | -------------------------------------- |
| **Feature completion**        | `Must` / `Should` features (`PROJECT-MAP §1.0`) verified                                                                                   | 0/3 Must (0%) · 0/2 Should                                 | 100% `Must`                            |
| **Engineering quality**       | Lowest domain tier · Domains at `production`                                                                                               | T0 · 0/8                                                   | 8/8 at target                          |
| **Verification confidence**   | Independently verified PRs w/ full read coverage + negative control (7d) · findings precision · coverage rate · Ratchets · Claim/Fake hits | 0% · unscored · unscored · not tested · not a product gate | 100% · n/a · n/a · held · 0            |
| **Autonomy health (counted)** | `A0` tasks shipped (0 interrupts) · Gate catches pre-slot · Hot set bytes · Reverts                                                        | 0 · 0 · see doctor · 0                                     | ≥ 70% `A0` · within budget · 0 reverts |

Active merge blocks: none on `main` from this install. `code-index --cycles` exits 1 on pre-existing `apps/web` cycles, so a fast gate is not green. Domains audited: all 8, baseline only.

## 2. 8-domain scorecard

| #   | Domain                      | Target | Verified tier | Next-tier checklist (`k/n`) | Missing criteria                                                 | Last audited | Task  |
| --- | --------------------------- | ------ | ------------- | --------------------------- | ---------------------------------------------------------------- | ------------ | ----- |
| 1   | Correctness & Soundness     | T2     | unscored      | 0/4                         | suite not executed; 1748 test files exist                        | 2026-12-12   | T-005 |
| 2   | Architecture & Dependencies | T2     | T0            | 0/4                         | `code-index --cycles` exit 1, 8 cycles in apps/web               | 2026-12-12   | T-009 |
| 3   | Security & Safety           | T2     | unscored      | 0/4                         | gitleaks not installed; D1 id not checked against an account API | 2026-12-12   | T-004 |
| 4   | Performance & Footprint     | T2     | unscored      | 0/4                         | no bundle, RSS, or Lighthouse run                                | 2026-12-12   | none  |
| 5   | Code Quality & Anti-Slop    | T2     | T0            | 0/4                         | oxlint 903 warnings, 0 errors, exit 0                            | 2026-12-12   | T-006 |
| 6   | Verifiability & Rigor       | T2     | unscored      | 0/4                         | no attested PR; self-tests are not a product proof               | 2026-12-12   | none  |
| 7   | Operational Readiness & UX  | T2     | unscored      | 0/4                         | app not booted; hero raster still shows the pre-rebrand name     | 2026-12-12   | T-003 |
| 8   | Delivery & Coordination     | T2     | unscored      | 0/4                         | fast gate not green; main untouched                              | 2026-12-12   | T-001 |

## 3. Findings

| ID  | Severity (P0–P3) | Domain | Finding                                                                          | Evidence (`file:line` / log)                            | Recommendation                                                           | Task         | Status       |
| --- | ---------------- | ------ | -------------------------------------------------------------------------------- | ------------------------------------------------------- | ------------------------------------------------------------------------ | ------------ | ------------ |
| F-1 | P2               | 2      | Eight runtime import cycles, all under apps/web                                  | `code-index build --no-rebuild --cycles` exit 1         | Break the cycles without a drive-by rewrite                              | T-009        | open         |
| F-2 | P2               | 5      | 903 unused-disable warnings, 0 errors                                            | oxlint 1.55.0, 5630 files, exit 0                       | Clear them; 13 A1-token paths are T-008                                  | T-006, T-008 | open         |
| F-3 | P2               | 7      | Hero raster still shows the pre-rebrand product name in the menu bar and sidebar | `assets/prod/qooqi-hero.jpeg` visual check 2026-12-12   | Replace pixels after owner authorization                                 | T-003        | open         |
| F-4 | P2               | 7      | Production bundle id is still `com.emanueledipietro.qooqi`                       | `packages/shared/src/desktopIdentity.ts`                | Owner picks; suggestion `si.qooqi.app`                                   | T-002        | queued D-001 |
| F-5 | P2               | 3      | Analytics D1 `database_id` is still set; `account_id` was already removed        | `apps/analytics/wrangler.toml`                          | Do not deploy; owner replaces the id                                     | T-004        | open         |
| F-6 | P2               | 1      | Browser scenarios are not referenced by any workflow                             | `e2e-scenarios/` 49 files; no `.github/workflows` match | Run or wire them                                                         | T-005        | open         |
| F-7 | P3               | 6      | Historical markdown fails the stock local-path claim rule                        | `claim-check` exit 1 before the rule was scoped         | Keep the rule on loop docs; do not rewrite the changelog in this install | T-010        | open         |

## 4. Domains (binary checklist criteria per tier)

A domain earns tier `Tx` when **100% of criteria up to `Tx` pass with linked evidence**; `k/n` reports progress on the next tier's checklist.

### 4.1 Correctness & Soundness

- **T1 (4 checks):** (1) Unit/integration suite passes; (2) every built `Must` requirement has happy + failure-case test; (3) zero false/unproved PR claims & `NEVER_MOCK` held on real data views; (4) bug fixes have red→green + negative-control regression tests.
- **T2 (4 checks):** (1) Critical user journeys pass E2E; (2) edge/invalid/boundary (`cap-1`/`cap`/`cap+1`) inputs, durable zero-work resumes (preserving sibling fields), and explicit equal-best tie-breaking tested; (3) zero skipped tests; (4) coverage ≥ `80%` per module & 100% on `packages/contracts/src, packages/shared/src, apps/server/src, apps/desktop/src, apps/web/src`.
- **T3 (3 checks):** (1) 0% E2E flake across 5 reruns (≤ 10 min); (2) property tests on input-heavy logic; (3) runtime invariant & legacy-schema upgrade tests clean.

### 4.2 Architecture & Dependencies

- **T1 (4 checks):** (1) `scripts/verify/project-map --check` & `code-index --check-map --cycles` clean (TOC, leaf ownership, status monotonicity, acyclic); (2) zero upward layer edges without `D-nnn`; (3) all direct external deps listed & license-allowed (Reference-Coding License Wall obeyed); (4) cross-boundary contracts in `ARCHITECTURE-TDD §6`.
- **T2 (4 checks):** (1) Zero `AMBIGUOUS` edges on `Must` features & ecosystem extractors (`PROJECT-MAP §2.3`) show zero undeclared imports; (2) `scripts/verify/code-index verify-docs` clean (documented symbols/types exist in live code); (3) zero unused deps; (4) Wiring Q&A table covers core flows with proving tests.
- **T3 (2 checks):** (1) Measured component scaling limits & god-node coupling (`code-index hubs`) reviewed; (2) Wiring Q&A covers 100% of §6 contracts.

_Wiring Q&A trace sample:_
| Q# | Contract / flow question | Answer | Code path (`file:line`) | Proving test |
|---|---|---|---|---|

### 4.3 Security & Safety

- **T1 (4 checks):** (1) `fake-work-scan` (`--staged` + gate) & `gitleaks` clean (zero secrets/`.env`, `scripts/verify/*` immutable, persisted outputs redacted); (2) every protected entry point authz-tested allow + deny with authz-before-existence (no enumeration oracle); (3) inputs validated, webhook signatures verified first, and unimplemented surfaces fail closed (zero silent `200`/`201` stubs); (4) `A0→A1` sensitive-path guard + `smolboon` `<untrusted_source>` trust boundary enforced.
- **T2 (5 checks):** (1) Zero high/critical CVEs; (2) all STRIDE threats mitigated with tests & credential-origin separation enforced; (3) Wiring-over-allow grant table exact (zero unused/ungranted permissions); (4) `scripts/verify/code-index bypass` Hub Bypass Check clean + async/thread spawn guard-propagation audit clean; (5) strict security headers/CSP (web) or loopback-default bind (services).
- **T3 (3 checks):** (1) Zero safety/owner-boundary incidents for 30 days; (2) adversarial/red-team review clean; (3) automated grant-divergence gate active.

_Wiring-over-allow grant inventory:_
| Grant (scope / env / flag / CORS / public table) | Declared in | Used at (`file:line`) | Verdict (`match`/`unused`/`ungranted`) |
|---|---|---|---|

### 4.4 Performance & Footprint

- **T1 (2 checks):** (1) Core paths benchmarked on `release` with `"Measured on:"` + paired correctness sanity floor; (2) zero obvious O(n²) / > `5%` regressions.
- **T2 (3 checks):** (1) `verify/budgets.json` (incl. hot-set context-tax budget via `ratchet-check --check-hot-set`) & `AGENTS.md §2.2` budgets held; (2) cold start & steady RSS/bundle size measured & logged; (3) web Lighthouse perf ≥ `90` & LCP ≤ 2.5 s (web profile).
- **T3 (3 checks):** (1) ≥ 10% headroom on RAM/size budgets; (2) flat 30-min memory leak soak test; (3) flat/falling size trend over 14 days.

### 4.5 Code Quality & Anti-Slop

- **T1 (4 checks):** (1) Zero lint/format/strict-type warnings; (2) `fake-work-scan` clean (zero debug prints, `: any`, empty `catch`/`except: pass`, slop copy, untracked TODOs); (3) conventional commits; (4) docs updated alongside code & human briefs/PRs written in plain prose (`docs/PLAYBOOK.md §4.7`).
- **T2 (4 checks):** (1) Zero unused exports/deps (`knip`/`cargo machete`); (2) zero clones ≥ `30` tokens; (3) spell check & banned-name scan clean; (4) public interfaces documented.
- **T3 (2 checks):** (1) Zero waivers & zero slop hits for 30 days; (2) clean owner spot check.

### 4.6 Verifiability & Rigor

- **T1 (4 checks):** (1) 100% of merged/staged PRs verified from clean checkouts with full read-coverage logged (`docs/PLAYBOOK.md §3.4`); (2) strict `BASE..HEAD` red→green + negative-control/mutation PoW blocks with 3-part Provenance Split & zero machine-local evidence paths; (3) zero fake-work/`claim-check`/`ci-guard` hits & anti-circularity obeyed (`docs/PLAYBOOK.md §3.5`); (4) `verify/ratchet.json` held.
- **T2 (4 checks):** (1) Evidence table (`claim → diff → negative control`) verified on all PRs & telemetry increments tested; (2) Review Rigor 4 tables completed with tested risk checks; (3) bi-temporal `verify/LESSONS.md` synthesized cleanly (auto-compacted ≤ 8 KB) & recurring mistakes promoted to `AGENTS.md §6`; (4) `AUDIT.md` §1 reports findings precision (confirmed/(confirmed+dismissed)) and the review coverage rate.
- **T3 (3 checks):** (1) Mutation score ≥ `80%` on `packages/contracts, packages/shared, apps/server, apps/desktop, apps/web`; (2) cross-model verifier confirmed; (3) owner spot check matched this week.

_Review Rigor tables (completed during nightly audit):_
| Claim / decision reviewed | Kept / changed | Reason & evidence | Promoted to `AGENTS.md §6`? |
|---|---|---|---|

| Proposed change | Strongest steelman for current design | Evidence | Verdict (`proceed`/`modify`/`drop`) |
| --------------- | ------------------------------------- | -------- | ----------------------------------- |

| Rank | Top weak point / risky assumption | Likelihood × Impact | Concrete check / task |
| ---- | --------------------------------- | ------------------- | --------------------- |

| Rank | Improvement idea | Target domain / metric | Impact / Effort (1–5) | Next step |
| ---- | ---------------- | ---------------------- | --------------------- | --------- |

### 4.7 Operational Readiness & UX

- **T1 (4 checks):** (1) Reproducible local setup with verified expected outputs; (2) actionable fail-closed error handling (names cause, state change, tested recovery; exit `4` non-TTY confirmation on destructive ops); (3) loading, empty, and error states (`NEVER_MOCK`) on all data views; (4) before/after screenshots on UI PRs.
- **T2 (4 checks):** (1) Clean-clone `scripts/smoke.sh` passes with zero warnings (≤ 5 min) & zero-trust release check verifies declared matrix + exits non-zero on uncheckable skip; (2) observability instruments all `PRD §4` metrics without PII; (3) external calls have tested timeouts/retries & operational recipes pass negative-control compositions (`AGENTS.md §4`); (4) web WCAG 2.2 AA 0 axe errors + keyboard-complete + responsive snapshots.
- **T3 (3 checks):** (1) Nightly ≥ `10` min fuzzing on parsers/reducers with zero crashes; (2) fault-injection tests pass; (3) multi-platform / real-user ergonomics check passed.

### 4.8 Delivery & Coordination

- **T1 (4 checks):** (1) Zero stacked feature PRs; (2) `touch-set-check`, `tasks-index --live`, `ci-guard`, and `gate` clean; (3) bounded sharded `handoffs/` (≤ 4 KB) & `verify/lessons/` current; (4) PRs are cohesive single-scope inside minimal `touch_set` & within `5`.
- **T2 (4 checks):** (1) `conflict-matrix` (textual + constituent/hub semantic overlap) current & combined-branch semantic check green; (2) zero dropped behaviors on rebase & multi-worktree safety (`--worktree`, `SMORT_ALLOWED_IDENT`) clean; (3) zero `AGENTS.md §6` Known Mistake repeats in 14 days & 3-Outcome Triage obeyed; (4) ≤ 1 slot deferral/week & `A0` flow unblocked.
- **T3 (3 checks):** (1) Zero textual conflicts for 7 days; (2) reconciliation consistently ≤ 15 min; (3) automated enforcement across all lanes & A/B experiments tracked where traffic permits.

## 5. Migration map from v3 (25 domains → 8 domains)

- **1 Correctness & Soundness** ← v3 #4 Soundness, #11 Capabilities, #12 Features, #13 Functionality, #16 E2E
- **2 Architecture & Dependencies** ← v3 #1 Architecture, #15 Wiring Q&A, #21 Holistic
- **3 Security & Safety** ← v3 #5 Security, #6 Safety, #14 Wiring over allow
- **4 Performance & Footprint** ← v3 #9 RAM usage, #10 Lightweightedness
- **5 Code Quality & Anti-Slop** ← v3 #19 Hygiene, #24 QA / output quality
- **6 Verifiability & Rigor** ← v3 #17 Review rigor, #23 Verifiability
- **7 Operational Readiness & UX** ← v3 #7 Skills/tools, #8 Ergonomics, #18 Sanity, #20 Hardness
- **8 Delivery & Coordination** ← v3 #2 Memory, #3 Swarm, #22 A/B testing, #25 Merge readiness
