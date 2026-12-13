---
id: T-003
title: Replace the hero raster that shows the old name
feature: F-003
constituents: [S2.C1]
domain: 7 Operational Readiness & UX
traces_to: [FR-003]
lane: frontend
approval: A1
approval_reason: UX
priority: P1
estimate: M
depends_on: []
contract_only: false
touch_set:
  - assets/prod/qooqi-hero.jpeg
regenerate:
  - none
flag: none
status: done
claim: none
pr: none
---

## Context

Visual check of `assets/prod/qooqi-hero.jpeg` on 2026-12-12 shows the pre-rebrand product name in the menu bar and the sidebar. Other rasters in `assets/prod/` were not inspected. UI replacement needs owner authorization before pixels change. This task is ready to pre-build once that authorization is the task itself; do not edit pixels inside the install PR.

## Acceptance checks

| ID   | Criterion                                                                    | Check                                         | Expected      | Type   |
| ---- | ---------------------------------------------------------------------------- | --------------------------------------------- | ------------- | ------ |
| AC-1 | Given the hero image, when it is opened, then the pre-rebrand name is absent | visual check of `assets/prod/qooqi-hero.jpeg` | old name gone | manual |

## Log

- 2026-12-12 14:40 drafted from a visual check.
- 2026-12-13 19:05 recaptured `assets/prod/qooqi-hero.jpeg` (1920x1080) along with the README, marketing showcase, and OG visual assets from an isolated Qooqi 2.1.0 instance after owner authorization; visual QA confirmed zero pre-rebrand strings remain in pixels.
