import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { test } from "node:test";

import { assertDefaultBranchStatus, resolveWorkflowRunTargets } from "./pr-target.mjs";

const read = (path) => readFileSync(new URL(path, import.meta.url), "utf8");
const HEAD = "a".repeat(40);
const OTHER = "b".repeat(40);

const pull = (number, headSha = HEAD, user = "octocat") => ({ number, headSha, user });

function resolver(overrides = {}) {
  const calls = { commit: 0, signal: 0, gets: [] };
  const input = {
    run: { event: "pull_request", headSha: HEAD, pullRequests: [{ number: 7 }] },
    pullsForCommit: async () => {
      calls.commit += 1;
      return [pull(7)];
    },
    getPull: async (number) => {
      calls.gets.push(number);
      return pull(number);
    },
    readSignal: () => {
      calls.signal += 1;
      return "9\n";
    },
    warn() {},
    ...overrides,
  };
  return { calls, input };
}

test("default-branch compare allows the tip and its ancestors only", () => {
  assertDefaultBranchStatus("identical", HEAD);
  assertDefaultBranchStatus("behind", HEAD);
  for (const status of ["ahead", "diverged", undefined]) {
    assert.throws(() => assertDefaultBranchStatus(status, HEAD), /Refusing to run/);
  }
});

test("payload pull requests win and must match the workflow head", async () => {
  const { calls, input } = resolver();
  const result = await resolveWorkflowRunTargets(input);
  assert.deepEqual(result.targets, [{ number: 7, user: "octocat" }]);
  assert.equal(result.reason, null);
  assert.equal(calls.commit, 0);
  assert.equal(calls.signal, 0);

  const stale = resolver({
    getPull: async (number) => pull(number, OTHER),
  });
  const missed = await resolveWorkflowRunTargets(stale.input);
  assert.deepEqual(missed.targets, []);
  assert.equal(missed.reason, "no pull request matched the workflow head");
  assert.equal(stale.calls.signal, 0);
});

test("fork commits fall through the commit API to a verified signal artifact", async () => {
  const { input } = resolver({
    run: { event: "pull_request", headSha: HEAD, pullRequests: [] },
    pullsForCommit: async () => null,
    readSignal: () => "15\n",
    getPull: async (number) => pull(number, HEAD, "dependabot[bot]"),
  });
  const result = await resolveWorkflowRunTargets(input);
  assert.deepEqual(result.targets, [{ number: 15, user: "dependabot[bot]" }]);
});

test("a signal artifact cannot select a different pull request", async () => {
  const warnings = [];
  const { input } = resolver({
    run: { event: "pull_request", headSha: HEAD, pullRequests: [] },
    pullsForCommit: async () => [],
    readSignal: () => "15",
    getPull: async (number) => pull(number, OTHER, "attacker"),
    warn: (message) => warnings.push(message),
  });
  const result = await resolveWorkflowRunTargets(input);
  assert.deepEqual(result.targets, []);
  assert.equal(warnings.length, 1);
});

test("rejects non-numeric signals, unsafe logins, and non-pull-request runs", async () => {
  const badSignal = resolver({
    run: { event: "pull_request", headSha: HEAD, pullRequests: [] },
    pullsForCommit: async () => null,
    readSignal: () => "15;touch /tmp/x",
  });
  assert.equal(
    (await resolveWorkflowRunTargets(badSignal.input)).reason,
    "signal artifact is not a pull request number",
  );

  const badLogin = resolver({
    getPull: async (number) => pull(number, HEAD, 'octocat"; curl'),
  });
  assert.deepEqual((await resolveWorkflowRunTargets(badLogin.input)).targets, []);

  const push = resolver({
    run: { event: "push", headSha: HEAD, pullRequests: [{ number: 1 }] },
  });
  assert.equal(
    (await resolveWorkflowRunTargets(push.input)).reason,
    "signal was not a pull request",
  );
});

const CHECKOUT = `
        uses: actions/checkout@v6
        with:
          ref: \${{ github.sha }}
          persist-credentials: false
          fetch-depth: 1`;

test("privileged workflows checkout github.sha only and do not use pull_request_target", () => {
  for (const file of ["pr-labels.yml", "pr-size.yml", "pr-vouch.yml"]) {
    const workflow = read(`../workflows/${file}`);
    assert.equal(/(^|\n) {0,4}pull_request_target:/.test(workflow), false, file);
    assert.match(workflow, /workflow_run:/, file);
    assert.match(workflow, /workflows: \["PR signal"\]/, file);
    assert.ok(workflow.includes(CHECKOUT), file);
    assert.equal(workflow.includes("github.event.pull_request.head"), false, file);
    assert.equal(workflow.includes("ref: ${{ github.event.workflow_run.head_sha }}"), false, file);
    assert.match(workflow, /node \.github\/scripts\/pr-target\.mjs/, file);
    assert.match(workflow, /timeout-minutes: /, file);
  }
  const signal = read("../workflows/pr-signal.yml");
  assert.match(signal, /^on:\n {2}pull_request:/m);
  assert.equal(/(^|\n)\s*pull_request_target:/.test(signal), false);
  assert.equal(signal.includes("actions/checkout"), false);
  assert.equal(signal.includes(".head"), false);
  assert.match(signal, /actions: write/);
  assert.equal(signal.includes("pull-requests:"), false);
});
