# D-001: Confirm smort install settings

- Date: 2026-12-12 14:40 · Updated: 2026-12-13 · Slot: resolved (bundle id) · Status: partially-accepted
- Needs owner: install settings confirmation (T-001); bundle id resolved (`si.qooqi.app`, T-002)
- Context: Path B bootstrap of smort edition v13, template 2026-12-10.v25, on https://github.com/smolboon/qooqi. `main` is untouched.
- Options: A accept the detected settings / B amend any row in `PROGRAM.md` §0
- Decision: Owner chose `si.qooqi.app` for `QOOQI_PRODUCTION_BUNDLE_ID` (option B for the desktop bundle id); smort install settings remain tracked by T-001.
- Consequences: Production desktop bundle id moved to `si.qooqi.app` (with `.source`, `.canary`, `.cua`, `.remote` flavor suffixes) and Cua driver signing moved to `si.qooqi.app.cua.driver`. `A0` stays on `smort/dev` until install settings are accepted.
- Evidence: `AGENTS.md` smort section, `PROGRAM.md` §0, `packages/shared/src/desktopIdentity.ts`

D1. [qooqi] Confirm the install settings, and choose the desktop bundle id.
Type: pick-one (A: accept settings as written and keep the legacy upstream bundle id / B: accept settings and move the production bundle id to `si.qooqi.app` / C: amend settings in the reply)
Category: owner-required
Recommended default: B for the bundle id, because the repo is the qooqi.si fork and the previous id was the upstream maintainer's reverse-DNS. Settings rows are already the §3 defaults plus Europe/Amsterdam and scheduler `manual`.
Auto-default: no (owner-required)
Owner choice (2026-12-13): `si.qooqi.app` authorized and applied.
Evidence: `packages/shared/src/desktopIdentity.ts` exports `QOOQI_PRODUCTION_BUNDLE_ID = "si.qooqi.app"`. Flavor ids are that value plus `.source`, `.canary`, `.cua`, `.remote`.
If unanswered (install settings): agents keep shipping ready tasks onto `smort/dev`, do not deploy, and do not merge to `main`.
