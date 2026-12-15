# Mates scenarios

End-to-end tests for Mates (Beta) against a real, isolated Qooqi: real server, real WebSocket and
gateway, real web UI in a browser. The only fake is the model. A scripted ACP agent
(`fake-agent/`) poses as the Grok CLI, so every mate runs for free and the same way on every run.

```sh
npm install                  # once, inside this folder (not part of the Bun workspace)
npx e2e run                  # all scenarios, about 10 minutes
npx e2e run scenarios/delegation-direct.e2e.ts --headed
npx e2e run --config e2e.stable.config.ts   # the Stable gate, separate (about 1 minute)
npx e2e run --config e2e.cli.config.ts --output .e2e/cli   # a server with no desktop flavor (about 10 s)
npx e2e run --config e2e.stable-alto.config.ts --output .e2e/stable-alto   # about 1 minute
npx e2e run --config e2e.canary.config.ts --output .e2e/canary
npx e2e run --config e2e.old-host.config.ts --output .e2e/old-host
bash run-hermetic.sh             # every config, the command CI runs
```

Another run of this suite on the same machine shares the default scenario folder and wipes it:
give every concurrent run its own `MATES_SCENARIO_DIR`.

## CI

`.github/workflows/e2e-scenarios.yml` runs `run-hermetic.sh` on `pull_request`.
The script runs every config, in order: CLI, Stable, Canary, old-host, Stable Pro,
then the default `scenarios/` suite. None are skipped. Each one is hermetic: Grok is
`fake-agent/`, Stable and CLI billing is `fake-account.ts` on loopback, `gh` is
`fake-gh/`, and `merge-proof` sends `github.com` fetches to `127.0.0.1:9`.
`QOOQI_ENABLE_HOSTED_SERVICES` stays unset. Stable and Stable Pro share one state
directory, so the script keeps them sequential. The desktop shell (notifications,
Dock badge, menu) is outside this suite; see Limits.

## How it works

- `start-app.ts` starts the server and the Vite web app in a scratch folder
  (`$TMPDIR/mates-scenarios`, or `MATES_SCENARIO_DIR`). That folder holds the HOME, QOOQI_HOME
  and a disposable git repo. Every provider except Grok is disabled, and Grok's `binaryPath`
  points at `fake-agent/bin/grok`.
- Each scenario writes a script with `mates.script({ rules })`. For every prompt, the fake agent
  runs the first rule whose regex matches. A rule's steps are `say`, `think`, `tool` (a real
  `qooqi_*` gateway call, such as `qooqi_mate_delegate`; `force: true` calls it even when the
  gateway does not offer it), `sleepMs` and `error`.
- `mates.log()` returns what the fake agent saw: prompts, tool calls, results, cancels and
  process signals.
- Prompts include each mate's own context. Match mates with `You are <name>, a mate`. Match
  hand-offs with `Mates delegation`, and reports with `Mates report for work you delegated`.

## Stable gate

`e2e.stable.config.ts` runs `stable-gate/` against the Stable flavor
(`QOOQI_DESKTOP_BUNDLE_ID=si.qooqi.app`) in its own folder
(`<scenario folder>-stable`), with `QOOQI_ACCOUNT_URL` pointing at `fake-account.ts`, a local stand-in
for the Account API. The scenario switches billing between Free, Qooqi Pro and an outage through
`POST /__scenario/billing`, and counts the billing reads that reach it (`GET /__scenario/state`).
The server's Qooqi Pro decision for Mates and Inbox chat recaps is the shared Qooqi Pro monitor's: a
gate check never reads billing, and a billing read the page makes (`account.billingStatus`, as
Settings does) reaches the next request. The first test checks that every Mates and `inbox.recaps.*`
call is refused signed out, on Free, after a lapse and during an outage that follows a Free answer.
A second test checks that chats that are not mates (and their recaps) and an idle server cost no
billing read, that Stop all still works after Qooqi Pro lapses, that mate tools say
`SUBSCRIPTION_REQUIRED`, and that an open `mates.subscribe` stream ends on sign-out.

The default run names the Dev desktop flavor, where Mates are free. `e2e.cli.config.ts` runs
`cli-gate/` against a server with no desktop flavor (as `npx qooqi` runs) in
`<scenario folder>-cli`: it requires Qooqi Pro like Stable.

## More flavors

Each runs its own isolated app in its own folder next to the default run's; keep them out of the
default run.

| Config                      | Starts                            | Scenarios      | Covers                                                                                                                                                                                                             |
| --------------------------- | --------------------------------- | -------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| `e2e.stable-alto.config.ts` | `start-app.ts --stable --alto-ui` | `stable-alto/` | Sign-in when signed out, paywall on Free, automatic recovery after a billing outage, View Qooqi Pro plans, checkout and Refresh unlocking Mates, cancellation, sign-out, a confirmed plan staying unlocked offline |
| `e2e.canary.config.ts`      | `start-app.ts --canary`           | `canary/`      | Canary out of the box: no account, no billing                                                                                                                                                                      |
| `e2e.old-host.config.ts`    | `start-app.ts --old-host`         | `old-host/`    | A host built before Mates (cross-version remote host)                                                                                                                                                              |

- `--alto-ui` turns on the sandbox billing UI and puts `fake-account-switch.ts` in front of the fake
  Account API: it adds checkout links (a fixed Polar sandbox URL the page never loads; `window.open`
  is stubbed) and a network switch, `POST /__scenario/network {"up": false}`. A confirmed revocation locks
  on the next billing read; with the network down a confirmed Qooqi Pro plan stays unlocked (until its
  paid period ends plus 72 h) and sign-out still locks.
- `--old-host` puts `old-host-proxy.ts` (run with Bun) between the web app and the server. It
  renames every `mates.*` request to a method the server does not know, so the real server answers
  the way a host without those methods does. `POST /__scenario/mode {"renameMates": false}` makes it
  a plain pass-through (the control scenario).
- Every flavor's server finds `fake-gh/bin/gh` first on its PATH (`QOOQI_PATH_HYDRATED=1` keeps
  the login shell's PATH, and the real `gh`, behind it). Without `<state>/gh.json` it acts signed
  out; `scenarios/merge-proof.e2e.ts` scripts pull requests, checks and patches through it, and
  its `proof-app` project has a GitHub remote whose fetches go to a dead local port.

## Limits

- Desktop shell behaviour is not covered: notifications, Dock badge and menu.
- Timing is not realistic, because the fake agent answers instantly.
- A delegation that starts tasks reports once its mate's Hub wake (roll-up) turn has ended. That
  wake is dispatched on the automation scheduler's next tick, up to 60 s after the task ends, and
  the scenarios wait that long.
