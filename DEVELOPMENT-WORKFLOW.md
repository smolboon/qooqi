# DEVELOPMENT-WORKFLOW.md: the loop on one page

<!--
Map: PROJECT-MAP.md · Rules: AGENTS.md · Playbook: docs/PLAYBOOK.md · Operations: docs/OPERATIONS.md · Settings: PROGRAM.md · Resume: scripts/verify/smort-resume
Owner: smolboon. Map only—canonical rules live in linked files; if this disagrees, the linked file wins.
-->

## 1. Where everything lives

| Topic                                                                                                                                                                                                                                        | Canonical home                                            |
| -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | --------------------------------------------------------- |
| Hot Ruleset (≤ 20 KB): hard rules `1.0–1.14`, stale-prior table, `A0`/`A1`/`A2`, budgets, commands, security, permanent known mistakes                                                                                                       | `AGENTS.md §0–§6`                                         |
| Hot Settings Sheet (≤ 5 KB): availability slots, `A0` flow, roster/solo fast-path, freeze, usage cap, trusted authors                                                                                                                        | `PROGRAM.md §0–§1`                                        |
| Cold Playbook (on-demand): stack presets, working method (hybrid human, Reference-Coding + License Wall), Provenance Split PoW, verifier + read coverage, anti-circularity, QA bar, slop list, DoD, PR checklist                             | `docs/PLAYBOOK.md §1–§6`                                  |
| Cold Operations Manual (on-demand): loop diagram, daily rhythm, nightly audit, reconciliation, `A0` promotion, rollback, `A2` hotfix, completion mode, 3-Outcome Triage, slot brief & `slot-apply` batch reply syntax, decision-queue format | `docs/OPERATIONS.md §1–§8`                                |
| Bi-temporal self-healing experiential memory (≤ 8 KB auto-compacted)                                                                                                                                                                         | `verify/LESSONS.md` & `verify/lessons/`                   |
| Product requirements & compliance (100% owner-owned)                                                                                                                                                                                         | `PRD.md` (competitors: `docs/COMPETITORS.md`)             |
| Unified Index: Features, Constituents, auto-TOC, Epistemic Dependencies, Build Order + fast incremental `code-index`                                                                                                                         | `PROJECT-MAP.md` & `scripts/verify/code-index`            |
| Topology, durable/data model, contracts (`verify-docs`), zero-trust release gate, testing, budgets, ADRs, task derivation                                                                                                                    | `ARCHITECTURE-TDD.md`                                     |
| Tasks, 3-outcome auto-creation triggers, atomic claims (`smort-claim`), `A0` promotion (`smort-integrate`), delegation queue, 23 zero-dep Day-1 scripts/lib + 3 configs                                                                      | `TASKS.md`                                                |
| Multi-dimensional grading (8 domains × tier/checklist + 3 completion metrics)                                                                                                                                                                | `AUDIT.md` & `AUDIT-LOG.md`                               |
| Sharded bounded resume state (≤ 4 KB / ≤ 60 lines; 1-call `smort-resume` & `smort-handoff`)                                                                                                                                                  | `handoffs/<agent-slug>.md` & `HANDOFF.md` (`smort.md §1`) |

## 2. Flow from idea to project completion

1. **Mode router first** (`smort.md` top): matching stamp resumes; any older stamp upgrades in place (§4.2); a newer stamp stops (never downgrade). **Zero-Question Install** only with zero markers (`smort.md §3–§4`, `smort-doctor`, optional `spike/<slug>` & `install-hooks`) → auto-detect defaults (`ASSUMPTION:`), draft `PRD.md` + `PROJECT-MAP.md` + `ARCHITECTURE-TDD.md`, open `smort/install`, queue async **Spec Slot (`D-001`)**, and **immediately branch `smort/dev`** (`main` stays 100% untouched — zero chat confirmation!).
2. **1-Call Resume & Atomic Claim** → `scripts/verify/smort-resume --lane <lane> --compact` → `scripts/verify/smort-claim --lane <lane> --agent <slug> --compact` (`smort/T-nnn`).
3. **Orient & Build Red → Green (+ Negative Control)** → `code-index affected --compact`/`query --compact` + `project-map --section` + Reference-Coding (`docs/PLAYBOOK.md §2.9`) → cohesive single-scope build (no arbitrary line cap) → `scripts/verify/gate --fast --red-sha <sha> [--verify-red-cmd "<cmd>"] --emit-pow` + `changes/T-nnn.md` + `lessons-reflect log` + `smort-handoff --agent <slug>`.
4. **Independent Verify** → run `scripts/verify/smort-verify T-nnn --verifier <id> --execute --push` from clean detached checkout (records `refs/notes/smort-verify` + optional SSH signature) with full read-coverage logged, negative-control proof checked, & anti-circularity obeyed.
5. **Continuous `A0` / Pre-Built `A1`**:
   - **`A0`** integrates continuously in 1 command via `scripts/verify/smort-integrate T-nnn --execute --push` onto `smort/dev` Day 0 (or `main --allow-main` once `D-001` authorizes `auto-merge-main`)—zero interruptions, zero waiting!
   - **`A1`** is pre-built, verified, and queued in `awaiting-slot` (never asking in chat!) so it arrives decision-ready alongside `M0` (`smort/dev → main`) at your **Availability Slot** (`scripts/verify/gate-brief --json-out ...`, plain human prose + Risk-Sliced Review Maps + counted ROI) for a 1-line batch reply (`approve M0 M1 M2; D1 A`) executed deterministically via `scripts/verify/slot-apply --execute [--push]`.
6. **Nightly Bounded Audit** (`≤ 45` min) → `lessons-reflect build` + `code-index verify-docs`/`bypass` + `claim-check` + `ci-guard` + 8-domain audit → `smort/ops-audit` PR → `smort-handoff --rollup` → auto-drafts evidenced tasks for gaps.
7. **Project Complete** → 100% `Must` features verified + 8/8 domains at target → Release Candidate Brief → quiet `maintenance` mode.
