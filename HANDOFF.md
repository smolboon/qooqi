# HANDOFF.md: qooqi resume state

<!--
Map: PROJECT-MAP.md · Rules: AGENTS.md · Settings: PROGRAM.md · Ops: docs/OPERATIONS.md · Resume: scripts/verify/smort-resume
Hot-set budget: strictly <= 4096 UTF-8 bytes and <= 60 lines.
All times in Europe/Amsterdam. Template version: 2026-12-10.v25.
-->

Updated by: solo-integration · Updated: 2026-12-12 14:40 Europe/Amsterdam · Ended: finished
Branch: `smort/install` · Mode: install · Template version: `2026-12-10.v25`

## 1. Current goal

Path B install of smort v13 on the existing qooqi repo. Queue D-001. Do not merge.

## 2. Last completed step

- Extracted 38 files from template 2026-12-10.v25. Evidence: `verify/smort-manifest.json` edition v13. Verifier: pending.

## 3. In flight

| Item    | Branch          | Appr | State     | Claim            | Last SHA   | Note                     |
| ------- | --------------- | ---- | --------- | ---------------- | ---------- | ------------------------ |
| install | `smort/install` | A1   | in-review | solo-integration | branch tip | draft PR, main untouched |

## 4. Next 3 concrete steps

1. Owner answers D-001 at the next slot (`docs/decisions/D-001-install-settings.md`).
2. `scripts/verify/tasks-index --live --next --lane solo --compact` and claim that task on `smort/T-nnn` off `smort/dev`.
3. Do not promote `smort/dev` to `main` until the slot.

## 5. Blockers & pending owner slot items

| Item                                 | Type           | Queued for slot | Auto-default eligible? | Meanwhile                     |
| ------------------------------------ | -------------- | --------------- | ---------------------- | ----------------------------- |
| D-001 install settings and bundle id | owner-required | yes             | no                     | other ready tasks may proceed |

## 6. Hard-rules reminder & mismatches

- Re-read `AGENTS.md` after compaction. Qooqi rules above the smort section stay verbatim.
- Freeze: off · Lifecycle: active · Usage: 0% (cap `70%`) · `A0` flow: `stage-smort-dev`
- ASSUMPTIONS: owner smolboon; native-desktop profile; production maturity; slots and quiet hours. Unknowns: live Cloudflare account for the analytics D1 id; whether GitHub Actions will run on this branch. Mismatches vs. git: none.
