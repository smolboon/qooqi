# D-001: Confirm smort install settings

- Date: 2026-12-12 14:40 · Slot: pending · Status: proposed
- Needs owner: yes
- Context: Path B bootstrap of smort edition v13, template 2026-12-10.v25, on https://github.com/smolboon/qooqi. `main` is untouched.
- Options: A accept the detected settings / B amend any row in `PROGRAM.md` §0
- Decision: pending
- Consequences: `A0` stays on `smort/dev` until this record is accepted. Bundle id is a separate product choice inside this same slot item.
- Evidence: `AGENTS.md` smort section, `PROGRAM.md` §0, `packages/shared/src/desktopIdentity.ts`

D1. [qooqi] Confirm the install settings, and choose the desktop bundle id.
   Type: pick-one (A: accept settings as written and keep `com.emanueledipietro.qooqi` / B: accept settings and move the production bundle id to `si.qooqi.app` / C: amend settings in the reply)
   Category: owner-required
   Recommended default: B for the bundle id, because the repo is the qooqi.si fork and the current id is the upstream maintainer's reverse-DNS. Settings rows are already the §3 defaults plus Europe/Amsterdam and scheduler `manual`.
   Auto-default: no (owner-required)
   Evidence: `packages/shared/src/desktopIdentity.ts` exports `QOOQI_PRODUCTION_BUNDLE_ID = "com.emanueledipietro.qooqi"`. Flavor ids are that value plus `.source`, `.canary`, `.cua`, `.remote`.
   If unanswered: agents keep shipping ready tasks onto `smort/dev` and do not change the bundle id, do not deploy, and do not merge to `main`.
