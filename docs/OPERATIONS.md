# docs/OPERATIONS.md: qooqi operations manual (on-demand)

<!--
Cold Operations Manual — read targeted sections via `scripts/verify/project-map --section "<heading>" --file docs/OPERATIONS.md`.
Hot Settings Sheet (<= 5 KB): PROGRAM.md §0–§1 · Hot Ruleset: AGENTS.md · Playbook: docs/PLAYBOOK.md · Resume: scripts/verify/smort-resume
Owner: smolboon. Agents follow it; changes require owner approval. All times are local Europe/Amsterdam time.
-->

## 1. The loop

```mermaid
flowchart TD
  A[Idea / Repo] -->|uncertain?| SP[Optional Spike branch - non-mergeable]
  SP --> B[Zero-Question Install: PRD + PROJECT-MAP + ARCHITECTURE-TDD]
  A -->|clear| B
  B --> G0[Async Spec Slot: ratify D-001 & ASSUMPTIONS at next slot]
  B --> D[Zero-Wait Execution on smort/dev: derive & delegate A0 / A1 tasks]
  D -->  N[smort-resume + smort-claim smort/T-nnn]
  N --> E[Orient code-index -> Build Red -> Green + gate --fast --emit-pow + smort-handoff]
  E -->|fail| E
  E --> V[Independent Clean-Checkout Verifier + Read Coverage + Neg Control]
  V -->|failed / unverifiable| E
  V -->|verified A0| A0M[smort-integrate: Continuous A0 Promotion to smort/dev Day 0 or main per D-001]
  A0M --> D
  V -->|verified A1| R[Reconcile T-45..T-15 -> Freeze T-15 -> gate-brief T-10]
  G0 --> R
  R --> G{Owner Availability Slot T-0: 1-line batch reply}
  G -->|slot-apply approve M0 M1.. / D1..| L[Ordered Merge to main + ADRs + Receipt]
  L --> CHK{All Must Features & Target Tiers Done?}
  CHK -->|no| D
  CHK -->|yes| DONE[Release Candidate Brief -> Quiet Maintenance Mode]
  G -->|evening slot| J[Nightly Deep Gate + lessons-reflect + 8-Domain Audit -> smort/ops-audit]
  J -->|below-target findings -> auto-draft tasks| D
```

- MUST: `A0` tasks never wait idle for an availability slot once verified; `A1` PRs are pre-built & verified without asking in chat and never merge to `main` without slot approval.
- MUST: every failure returning to build reopens or creates a task; never fix "off task".

## 2. Daily rhythm and bounded nightly pass

Every enabled availability slot has the same lead-in: **T-45→T-15 reconciliation** (fast gate only, §4.2), **T-15 freeze**, **T-10 brief via `scripts/verify/gate-brief --json-out verify/logs/slot-manifest.json`**, **T-0 owner availability slot** executed deterministically via **`scripts/verify/slot-apply`**. Between slots, agents continuously claim, build, verify, and promote `A0` work—zero interruptions to the owner.

| Block (`Europe/Amsterdam`)         | Who                               | Work                                                                                                                                                                               |
| ---------------------------------- | --------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Continuous sprints (between slots) | Builders + Verifier + Integration | Drain `A0` continuously via `smort-integrate` (`stage-smort-dev`); pre-build & verify `A1` PRs so they arrive decision-ready at the next slot                                      |
| `T-45 → T-15` before each slot     | Integration + Verifier            | Rebase `A1` (and `smort/dev` if used), run fast gate + parallel disjoint-filtered `conflict-matrix` + combined-branch check + `smort-handoff --rollup`; freeze at `T-15`           |
| `T-10` before each slot            | Integration                       | Run `scripts/verify/gate-brief --json-out verify/logs/slot-manifest.json` and deliver 1-screen human-prose brief with Risk-Sliced `A1` Review Maps (skip if no-op!)                |
| **`T-0` Availability Slot**        | Owner (~5–15 min) + Integration   | Owner sends **one batch reply** (§7.1); Integration runs `scripts/verify/slot-apply --dry-run` then `--execute` covering `M0` (`smort/dev → main`), `M1..` merges, and `D1..` ADRs |
| Nightly (`22:00`, `≤ 45` min)      | Audit + Verifier + Integration    | Bounded deep gate + `lessons-reflect` + `code-index` + `claim-check` + `ci-guard` + rotating 8-domain audit → `smort/ops-audit` PR (§2.1)                                          |

### 2.1 Bounded nightly audit pass (stage-driven, ≤ `45` min)

Runs on `main` (or `smort/dev` when staged) across 2–3 rotating domains (oldest first) + every domain touched today (all 8 on Sunday):

1. **Measure (`scripts/verify/gate --full --lane integration`):** Deep checks for `production` (mandatory external secret scanner `gitleaks`, E2E, `verify/budgets.json`, CVEs, licenses, `claim-check`, `ci-guard`, `code-index hubs --cycles --check-map`, `code-index verify-docs`, `code-index bypass` on security hubs; plus 5× flake, mutation, fuzzing, leak soak at `hardened`).
2. **Reflect & Grade:** Run `scripts/verify/lessons-reflect build` (zero-LLM bi-temporal synthesis of `verify/LESSONS.md`, retiring SHA256-stale notes and compacting to ≤ 8 KB); recompute deterministic `T0–T3` tier + `k/n` checklist pass ratios (`AUDIT.md §4`), completion metrics, and Review Rigor 4 tables.
3. **Verify:** Verifier confirms evidence, read coverage, and grades from clean logs.
4. **Update `smort/ops-audit` PR (integration lane):** Update `AUDIT.md`, append `AUDIT-LOG.md`, update `ARCHITECTURE-TDD.md §14`, commit refreshed `verify/LESSONS.md`, archive merged tasks into `tasks/archive/`, run `scripts/verify/project-map` & `scripts/verify/tasks-index`, auto-draft tasks strictly for evidenced below-target items (`TASKS.md §8`), and roll up root `HANDOFF.md` via `scripts/verify/smort-handoff --rollup --prune-hours 24` (≤ 4 KB).

## 3. Availability slots & anti-rubber-stamp guard

- **No-op silence:** If zero `A1` PRs, zero decisions, zero `smort/dev` promotions, and zero failures exist at `T-10`, send **nothing**—give the developer back the whole slot.
- **PR batch cap + Risk-Sliced Review Maps (no large-PR starvation):** Keep `A1` PRs bundled per slot ≤ `5` (default `5`), always admitting at least 1 `A1` PR regardless of diff size so cohesive large features never starve; overflow defers cleanly to the next slot (reported in `not_shown`). Large cohesive `A1` PRs (≥ 300 code lines by default, configurable via `--slice-lines`) automatically receive a **Risk-Sliced Review Map** breaking changes into `sensitive`, `contracts/api`, `core`, `tests/docs`, and top 3 hotspot files so a 15-minute slot stays effortless. Full Spec Gates (`PRD`+`PROJECT-MAP`+`ARCHITECTURE-TDD`) are flagged for a dedicated review block rather than crammed into 10 minutes.
- **Risk-first presentation:** Every `A1` item explicitly highlights _why_ it needs human eyes (auth, schema, UX screenshot, cost, trade-off, semantic constituent overlap) in plain human prose instead of burying risk under green checkmarks or cryptic machine shorthand.

## 4. Merge windows, continuous `A0` promotion, rollback, and hotfixes

### 4.1 Predictive conflict analysis (textual + semantic)

At claim time: `scripts/verify/tasks-index --live --claim-check T-nnn`. Whenever ≥ 2 feature PRs are open and before every slot: `scripts/verify/conflict-matrix` runs parallel disjoint-filtered `git merge-tree --write-tree` (textual merge conflicts) **and** constituent / dependency-edge / code-hub overlap analysis (semantic conflicts across different files in the same architectural cluster), writing `verify/conflicts/`.

### 4.2 Reconciliation window (`T-45` to `T-15`)

For each candidate PR in merge order (§4.3):

1. Rebase onto target base (`origin/smort/dev` or `origin/main`).
2. Resolve textual conflicts without dropping behavior in a dedicated `merge: reconcile T-aaa with T-bbb` commit; ambiguous behavior stops and creates a `D#` decision item.
3. Regenerate generated files (lockfiles, bindings, `TASKS.md §9`, `PROJECT-MAP.md` TOC/order, `verify/LESSONS.md`)—never hand-merge.
4. Run `scripts/verify/smort-verify T-nnn --verifier <id> --execute --push` if the rebased head moved so `refs/notes/smort-verify` pins the exact final SHA.
5. Run `scripts/verify/conflict-matrix` + combined-branch semantic check (§4.4). Freeze at `T-15`.

### 4.3 Continuous `A0` promotion & slot merge order

- **Continuous `A0` flow (between slots, 1-command `smort-integrate`):** Once an `A0` PR passes fast gate (`touch-set-check` confirms zero `auth, oauth, rbac, billing, payment, migration, schema, infra, terraform, .github, security, crypto, secret`) + clean-checkout `smort-verify` `verified` attestation + combined-base semantic check:
  - If `A0_FLOW = auto-merge-main` (approved in `D-001`): integration lane runs `scripts/verify/smort-integrate T-nnn --execute --allow-main --push` to merge it directly to `main` and logs it in the next slot's 1-line `A0` digest.
  - If `A0_FLOW = stage-smort-dev`: integration lane runs `scripts/verify/smort-integrate T-nnn --execute --push` to merge it onto green-only **`smort/dev`** immediately (atomically setting `status: staged` and refreshing `TASKS.md §9` so downstream tasks unblock immediately without waiting 14 hours!), and presents the single batched **`M0` (`smort/dev → main`)** promotion at the owner's next availability slot.
- **Slot merge order:** (1) `smort/ops-audit` & `contract_only` PRs → (2) `M0` (`smort/dev → main`, if staged) → (3) `A1` PRs (`M1..`) in `PROJECT-MAP.md §3` topological order (smallest blast radius first) → (4) deferred/conflicted PRs last (not merged).

### 4.4 Semantic conflict detection

Before promoting or listing PR B after PR A—especially any pair flagged `SEMANTIC-RISK` by `scripts/verify/conflict-matrix` (same constituent, adjacent dependency edge, or shared hub)—test `base + A + B` on a throwaway combined branch (or merge queue) with `scripts/verify/gate --fast`.

### 4.5 Objective merge blocks & narrowly scoped 24h auto-defaults

- Any **domain tier drop**, **checklist pass-count regression**, **ratchet or budget regression**, **perf regression > `5%` or broken sanity floor**, **failed `claim-check`/`ci-guard`**, or **new P0/P1 finding** blocks integration/merge.
- **24h auto-defaults apply ONLY to pre-enumerated low-risk operational items:** patch dep bumps, lint/format tweaks, internal task ordering, test-fixture refactors, non-user-facing docs cleanup.
- **NEVER auto-default:** merges, releases/flags, spend/billing, secrets/keys, auth/security, license exceptions, schema/API/architecture changes, UX/copy, scope/`PRD.md`, public actions, destructive actions.

### 4.6 Rollback

If a merged `A0` or `A1` PR breaks `main` (or `smort/dev`), integration lane immediately opens a pre-approved `revert: <PR>` PR via `git revert`, passes fast gate, merges immediately (if authorized or on `smort/dev`) or escalates, and reopens the task. Never rewrite `main` history.

### 4.7 Emergency hotfix path (`A2` incidents only)

Branch `smort/hotfix-<slug>` off `origin/main` → minimal fix + failing repro check where feasible → `scripts/verify/smort-verify <T-nnn> --verifier <id> --execute --push` (or `gate --fast --emit-pow` + clean-checkout verifier) → `[ESCALATION]` for immediate owner merge/deploy → Known Mistake (`AGENTS.md §6`) within 24 h.

## 5. Weekly cadence & Project Completion protocol

| When                   | Milestone       | Owner decides                                                                                    |
| ---------------------- | --------------- | ------------------------------------------------------------------------------------------------ |
| Monday morning slot    | Week plan       | Goals, spend cap, maturity target, `A0_FLOW`, availability slots                                 |
| Wednesday morning slot | Scope check     | Cut/add features; pause/unpause projects                                                         |
| Friday evening slot    | Release + retro | Flag ramps; review `verify/LESSONS.md` promotions → `AGENTS.md §6` (or log `--human` overrides)  |
| Sunday nightly         | Deep pass       | Full 8-domain audit + `code-index hubs` coupling review + optional `docs/COMPETITORS.md` refresh |

### 5.1 Project Completion & Maintenance Mode (Stop-When-Done)

The project reaches **Release Candidate Complete** when: (a) 100% of `PRD.md` `Must` features (`F-nnn` in `PROJECT-MAP.md §1.0`) are `verified`, (b) all 8 `AUDIT.md` domains meet `production`, and (c) zero open P0/P1 findings remain. At the next availability slot, the integration lane emits a **`[MILESTONE COMPLETE]` Release Candidate Brief** and switches `Lifecycle mode` in `PROGRAM.md §0` to **`maintenance`** (weekly CVE/dependency/smoke check only, zero idle feature loops or token burn) until the owner approves a new version/milestone in `PRD.md`.

## 6. Who decides, escalation, freeze, and limits

### 6.1 Pre-approved (agents act immediately — NEVER ask in chat)

- Zero-question install (`smort.md §3–§4`) with auto-detected `ASSUMPTION:` defaults, opening `smort/install`, and immediately branching green-only `smort/dev` (keeping `main` 100% untouched).
- All `A0` tasks inside spec/constituents, including continuous staging onto `smort/dev` from Day 0 (and auto-merge to `main` once `D-001` enables `auto-merge-main`).
- Building, testing, previewing, independently verifying, and opening `A1` PRs into `awaiting-slot` **ahead of the owner's slot** so they arrive decision-ready (never ask in chat before coding an `A1` task!).
- Fixing gates, rebasing, regenerating indexes/TOCs/bindings/`verify/LESSONS.md`, opening `revert:` PRs, patch dep updates passing license & gate checks, auto-drafting evidenced tasks (`TASKS.md §8`), dry-runs, `docs/COMPETITORS.md`, non-mergeable `spike/<slug>` branches.

### 6.2 Owner only (gates merging to `main` & irreversible actions — queued asynchronously for slots, never blocks `smort/dev` pre-building)

- Ratifying `PRD.md`, `PROJECT-MAP.md` v1/new subsystems, `ARCHITECTURE-TDD.md` v1, `ASSUMPTION:` defaults, and `D-001` (`A0_FLOW`) at the availability slot.
- Merging `A1` PRs and `smort/dev → main` into `main`; production deploys, releases, user flag ramps, emergency hotfix merges.
- Changing `stage-smort-dev`, `auth, oauth, rbac, billing, payment, migration, schema, infra, terraform, .github, security, crypto, secret`, `production`, `Morning 08:30-08:45, Evening 18:30-18:45; weekends async-only (ASSUMPTION)`, budget/ratchet floors, or release freeze.
- Spend/billing, paid APIs, real-money calls, secrets/keys, license exceptions, legal/compliance sign-off, post-draft `PRD.md` edits, stack migrations, public posts/emails/releases, destructive actions, `none`.

### 6.3 Escalation (`A2`) & 3-Outcome Attention-Protection Triage

**`A2` Escalations (the ONLY messages between availability slots):**

1. Production outage (>5 min failing error rate/uptime).
2. Data or security incident (leaked secret, data loss, auth bypass, confirmed prompt-injection attempt).
3. Spend-cap breach or projected breach within 24 h.

Format: `[ESCALATION] {{project}}: {{what}} since {{HH:MM}}. Impact: {{who/what}}. Done so far: {{actions}}. Need: {{one decision}}.`

**3-Outcome Attention-Protection Triage (applies to every agent sweep, audit, and auto-draft):**

1. **Reproducible, unfixed defect** (observed failing command/reproducer) → draft **one** deduplicated task (`TASKS.md §8`).
2. **Patched & watched fail→pass** (with negative-control proof) → open/update **one** PR.
3. **Unrun suspicion, speculative warning, or style-only bulk churn** → **create nothing, open nothing, and never disturb the owner.**

### 6.4 Pause rule · 6.5 Verification · 6.6 Release freeze · 6.7 Usage cap

- **6.4 Pause rule:** If no domain checklist ratio advances and lowest tier stays flat for 2 consecutive days due to an external blocker, pause agent runs until cleared.
- **6.5 Verification:** Fast gate on every push/reconciliation; deep gate nightly (`§2.1`). Only `smort-verify`-attested `verified` PRs promote or enter briefs.
- **6.6 Release freeze:** Owner-only toggle (`PROGRAM.md §0`). Only integration lane pushes release fixes; all other lanes park.
- **6.7 Usage cap & no-op silence:** Above `70%` plan usage → run morning slot only, pause nightly audits, report once, restore below cap. No-op slots send nothing.

## 7. Availability slot brief & deterministic `slot-apply`

Generated at `T-10` by `scripts/verify/gate-brief --json-out verify/logs/slot-manifest.json` (plain human prose, secret-redacted, with Risk-Sliced Review Maps for cohesive large PRs):

```markdown
# Slot brief ({{Slot name}}): {{YYYY-MM-DD}} {{HH:MM}} Europe/Amsterdam

## 0. Progress to completion & counted ROI (Target: production)

- **Features (`Must`):** {{x}}/{{y}} verified ({{%}}) · **Domains at target:** {{k}}/8 (lowest: {{T1 7/9 Domain}})
- **Counted autonomous ROI:** {{a0_n}} `A0` commits/tasks shipped (0 interrupts) · {{caught_n}} gate failures caught pre-slot · Hot set: {{bytes}} B (~{{tokens}} tok / budget) · Usage: {{u}}% (cap `70%`)
- **Signals:** Semantic overlap alerts: {{n or 0}} · Active dead-ends/contested lessons: {{n or 0}}
- **One-line reply template:** `approve M0 M1 M2; hold M3 (reason); D1 A; D2 yes`

## 1. Merges awaiting your slot (batched `M0` + `A1` PRs: {{shown}} / 5 max)

| Code | PR / Branch        | Tasks / Features                     | Code lines | Verifier | Why owner eyeball focus                     |
| ---- | ------------------ | ------------------------------------ | ---------- | -------- | ------------------------------------------- |
| `M0` | `smort/dev → main` | {{staged_count}} verified `A0` tasks | {{lines}}  | verified | {{batched autonomous A0 staging promotion}} |
| `M1` | {{#n}}             | {{T-nnn / F-nnn}}                    | {{lines}}  | verified | {{e.g. auth middleware + preview link}}     |

### Risk-Sliced Review Maps (cohesive PRs >= 300 code lines)

- **`M1` ({{lines}} lines):** sensitive={{s}}, contracts/api={{c}}, core={{r}}, tests/docs={{t}} · Top hotspots: `path1 (+a/-d)`, `path2 (+a/-d)`, `path3 (+a/-d)`

## 2. Decisions awaiting your slot (answer with one word/letter)

- **`D1`** [{{owner-required}}] {{One-sentence question}} · Options: `A` {{opt}} / `B` {{opt}} · Rec: `A` ({{reason}}) · Evidence: {{link}}

## 3. Shipped autonomously since last slot (A0 digest — 1-click revert available)

- `{{sha}}` {{T-nnn}}: {{1-line summary}} (verified, {{domain}} {{before→after}})

## 4. Not ready / deferred & production health

- Deferred: {{list or "none"}} · Production: {{uptime / error rate / p95, or "n/a"}}

## 5. Next autonomous queue (runs continuously until next slot)

- `A0` ready: {{T-nnn…}} · `A1` pre-build: {{T-mmm…}}

_not_shown: a1_overflow_deferred={{n}}, commits_clipped={{n}}, non_ready_tasks={{n}}_
```

### 7.1 One-line batch reply syntax & deterministic execution (`slot-apply`)

The owner answers an entire slot in one terse message, executed deterministically via `scripts/verify/slot-apply --manifest verify/logs/slot-manifest.json --reply "<reply>" --dry-run` followed by `--execute [--push] [--allow-immutable] [--compact]`:

- `approve M0 M1 M2` / `approve all` — verifies SHA-pinned `head_sha`, fail-closed `refs/notes/smort-verify` attestation (for `A1`), and immutable/`.env`/`DO_NOT_TOUCH`/symlink/gitlink/history-secret checks (for both `M0` and `A1`), merges in topological order, updates `status: merged` & `TASKS.md`, and writes an auditable receipt under `verify/logs/slot-receipt-*.md`. Pass `--allow-immutable` only when intentionally promoting owner-reviewed control-plane updates.
- `hold M3 (<note>)` / `reject M3 (<note>)` — records hold/rejection reason in the slot receipt and queues revision feedback without merging.
- `D1 A; D2 defer` — allocates the next sequential accepted ADR (`docs/decisions/D-nnn-*.md`) or records deferral cleanly.
- `pause` / `resume` / `freeze` / `unfreeze` / `ship release` — toggles lifecycle or release freeze in `PROGRAM.md §0` and commits on the target branch before `--push`.

## 8. Decision-queue item format

```markdown
D{{n}}. [{{project}}] {{one-sentence question}}
Type: yes/no | pick-one (A: {{…}} / B: {{…}})
Category: {{operational-auto-default | owner-required (§4.5)}}
Recommended default: {{option}} because {{one-line reason}}
Auto-default: {{no (owner-required) | yes at YYYY-MM-DD HH:MM (+24h)}}
Evidence: {{link}}
If unanswered: {{what agents keep working on meanwhile}}
```
