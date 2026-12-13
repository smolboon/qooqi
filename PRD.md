# PRD.md: qooqi product requirements

<!--
Owner: smolboon ONLY. This v1 is an install draft. Agents must not edit it after D-001 accepts it.
All dates are Europe/Amsterdam. Status: draft (pending D-001).
Linked docs: `PROJECT-MAP.md` · `ARCHITECTURE-TDD.md`
-->

## 1. Problem

A software engineer running several coding-agent providers needs one local place for the repository, the thread, and the provider session. Without that, session state, review, and desktop updates split across tools and are easy to lose on reconnect or cancel.

## 2. Personas

| ID  | Persona           | Context                                       | Top goals                                      | Top frustrations                                     | Share                |
| --- | ----------------- | --------------------------------------------- | ---------------------------------------------- | ---------------------------------------------------- | -------------------- |
| P1  | Software engineer | Local-first desktop, multiple agent providers | One workspace for project, thread, and session | Dropped streams, mixed flavor data, unclear identity | primary (ASSUMPTION) |

## 3. Jobs to be done

| ID  | Persona | When…                        | I want to…                          | So I can…                                | Frequency | Current workaround                       |
| --- | ------- | ---------------------------- | ----------------------------------- | ---------------------------------------- | --------- | ---------------------------------------- |
| J1  | P1      | I start work in a repository | Open a thread on a provider session | Keep files, history, and review together | daily     | Separate editor, terminal, and chat apps |

## 4. Success & guardrail metrics

| ID   | Metric                                       | Exact formula                                 | Baseline                    | Target                                           | Deadline   | Instrument                          |
| ---- | -------------------------------------------- | --------------------------------------------- | --------------------------- | ------------------------------------------------ | ---------- | ----------------------------------- |
| SM-1 | Session reconnect keeps the thread           | threads recovered / threads interrupted       | unknown (not measured here) | measured before the production target is claimed | open       | server session logs, no prompt text |
| SM-2 | Guardrail: diagnostics stay on the allowlist | fields outside the allowlist sent from Stable | Stable must send none       | 0                                                | continuous | diagnostics allowlist review        |

## 5. Requirements

### 5.1 Functional requirements

| ID     | Requirement                                                                   | Feature | Persona/Job | MoSCoW | Testable acceptance criteria                                                                              | Constituents | Status                                                             |
| ------ | ----------------------------------------------------------------------------- | ------- | ----------- | ------ | --------------------------------------------------------------------------------------------------------- | ------------ | ------------------------------------------------------------------ |
| FR-001 | A local workspace holds the project, thread, and provider session             | F-001   | P1 / J1     | Must   | Given a repository, when a thread starts, then the session stays attached to that thread across reconnect | S2.C1        | built, not verified in this install                                |
| FR-002 | Provider adapters do not assume one vendor's model, effort, or approval shape | F-002   | P1 / J1     | Must   | Given two providers, when a session starts, then the adapter uses that provider's contract                | S1.C1, S2.C1 | built, not verified in this install                                |
| FR-003 | Each desktop flavor has its own identity, data home, and update path          | F-003   | P1 / J1     | Must   | Given two flavors, when both are installed, then neither reads the other's data home                      | S1.C2, S2.C1 | built; production bundle id still the upstream reverse-DNS (D-001) |

### 5.2 Non-functional requirements

| ID      | Category   | Requirement                                                                | Measure                                    | Target                                   | Priority | Constituents |
| ------- | ---------- | -------------------------------------------------------------------------- | ------------------------------------------ | ---------------------------------------- | -------- | ------------ |
| NFR-001 | Security   | Secrets and chat content stay out of commits, logs, and Stable diagnostics | review of allowlist and git history        | 0 secret values committed                | Must     | S1.C2, S2.C1 |
| NFR-002 | Hygiene    | Unused lint-disable directives are removed                                 | oxlint unused-disable warning count        | 0                                        | Should   | S2.C1        |
| NFR-003 | Operations | Analytics storage is on an account the owner controls                      | `apps/analytics/wrangler.toml` database_id | owner-created id, no deploy in this loop | Should   | S2.C1        |

## 6. MoSCoW summary

| Must                            | Should                                               | Could                       | Won't (this version)                                                                          |
| ------------------------------- | ---------------------------------------------------- | --------------------------- | --------------------------------------------------------------------------------------------- |
| FR-001, FR-002, FR-003, NFR-001 | NFR-002, NFR-003, marketing site, diagnostics worker | browser scenario automation | Rewriting the stack, publishing packages, deploying workers, merging to `main` without a slot |

## 7. Non-goals

| Non-goal                           | Why not now                                                | Revisit when             |
| ---------------------------------- | ---------------------------------------------------------- | ------------------------ |
| Stack rewrite                      | The fork already builds as a TypeScript/Bun turbo monorepo | Owner ADR                |
| Deploy or package publish          | Owner hard rule for this loop                              | A separate owner request |
| Reading the retired Beta data home | Flavor isolation forbids it                                | Never                    |

## 8. Assumptions

| ID  | Assumption                                                     | Risk if wrong                                 | How we validate | Owner    |
| --- | -------------------------------------------------------------- | --------------------------------------------- | --------------- | -------- |
| A1  | Owner is smolboon and the slot clock is Europe/Amsterdam       | Wrong person merges or the slot window is off | D-001           | smolboon |
| A2  | Profile `native-desktop` and preset `existing` match this repo | Wrong QA bar (web vs desktop)                 | D-001           | smolboon |
| A3  | Maturity target `production`                                   | Audit bar is too high or too low              | D-001           | smolboon |

## 9. Privacy & compliance

| Topic                               | Applies? | Requirement                                                                                        | How we comply                                                      | Evidence                 | Owner sign-off |
| ----------------------------------- | -------- | -------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------ | ------------------------ | -------------- |
| Personal data inventory & retention | Y        | Diagnostics must not collect chat, prompts, file contents, project names, credentials, or identity | Stable does not send release diagnostics; Remote uses an allowlist | `AGENTS.md` flavor rules | pending        |
| Regional laws                       | unknown  | Not reviewed in this install                                                                       | Queue with D-001 if a launch needs it                              | none                     | pending        |

## 10. Open questions

| ID   | Question                                          | Raised by / date    | Affects | Options                                                    | Default                              | Status          |
| ---- | ------------------------------------------------- | ------------------- | ------- | ---------------------------------------------------------- | ------------------------------------ | --------------- |
| Q-01 | Production bundle id                              | install, 2026-12-12 | FR-003  | keep `com.emanueledipietro.qooqi` / move to `si.qooqi.app` | `si.qooqi.app` (suggestion only)     | queued D-001    |
| Q-02 | Analytics D1 id in `apps/analytics/wrangler.toml` | install, 2026-12-12 | NFR-003 | leave it / replace with an id from the owner's account     | leave it until the owner creates one | open, no deploy |

## 11. Approval and change log

| Version | Date       | Change                                                | Requirement IDs                | Decision ID | Approved by |
| ------- | ---------- | ----------------------------------------------------- | ------------------------------ | ----------- | ----------- |
| 0.1     | 2026-12-12 | Install draft from the tree and README. Not approved. | FR-001–FR-003, NFR-001–NFR-003 | D-001       | pending     |
