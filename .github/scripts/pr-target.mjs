// Resolve the pull request a default-branch labeling workflow may touch.
// The workflow_run listener checks out github.sha (the default branch for that
// event) and never reads pull request head code. An uploaded PR number is data:
// it is kept only when the pull request head SHA matches the workflow run.

import { appendFileSync, readFileSync } from "node:fs";
import { randomUUID } from "node:crypto";
import { pathToFileURL } from "node:url";

const SHA = /^[0-9a-f]{40}$/;
const LOGIN = /^[A-Za-z0-9](?:[A-Za-z0-9-]{0,37}[A-Za-z0-9])?(?:\[bot\])?$/;
const PR_NUMBER = /^[1-9][0-9]*$/;

export function assertDefaultBranchStatus(status, sha) {
  if (status !== "identical" && status !== "behind") {
    throw new Error(`Refusing to run from ${sha}: compare status is ${status ?? "missing"}`);
  }
}

export async function resolveWorkflowRunTargets(input) {
  const run = input.run ?? {};
  if (run.event !== "pull_request") {
    return { targets: [], reason: "signal was not a pull request" };
  }
  const headSha = String(run.headSha ?? "").toLowerCase();
  if (!SHA.test(headSha)) {
    return { targets: [], reason: "workflow run head is not a commit SHA" };
  }

  const payloadNumbers = [];
  for (const pull of run.pullRequests ?? []) {
    if (Number.isInteger(pull?.number) && pull.number > 0) payloadNumbers.push(pull.number);
  }

  let candidates = [];
  if (payloadNumbers.length > 0) {
    candidates = payloadNumbers;
  } else {
    const associated = await input.pullsForCommit(headSha);
    candidates = (associated ?? [])
      .filter((pull) => pull.headSha === headSha)
      .map((pull) => pull.number);
    if (candidates.length === 0) {
      const raw = String(input.readSignal() ?? "").trim();
      if (raw.length > 0 && !PR_NUMBER.test(raw)) {
        return { targets: [], reason: "signal artifact is not a pull request number" };
      }
      if (PR_NUMBER.test(raw)) candidates = [Number(raw)];
    }
  }

  if (candidates.length === 0) {
    return { targets: [], reason: "no pull request is associated with this run" };
  }

  const targets = [];
  const seen = new Set();
  for (const number of candidates) {
    if (seen.has(number)) continue;
    seen.add(number);
    const pull = await input.getPull(number);
    if (!pull || pull.headSha !== headSha) {
      input.warn?.(`PR #${number} does not match head ${headSha}`);
      continue;
    }
    if (!LOGIN.test(pull.user ?? "")) {
      input.warn?.(`PR #${number} user is not a GitHub login`);
      continue;
    }
    targets.push({ number: pull.number, user: pull.user });
  }
  return {
    targets,
    reason: targets.length === 0 ? "no pull request matched the workflow head" : null,
  };
}

async function githubGet(path, token) {
  const response = await fetch(`https://api.github.com${path}`, {
    headers: {
      accept: "application/vnd.github+json",
      authorization: `Bearer ${token}`,
      "user-agent": "qooqi-pr-target",
      "x-github-api-version": "2022-11-28",
    },
  });
  if (response.status === 404 || response.status === 422) return null;
  if (!response.ok) throw new Error(`GET ${path}: HTTP ${response.status}`);
  return response.json();
}

function readSignal() {
  const file = process.env.PR_SIGNAL_FILE;
  if (!file) return null;
  try {
    return readFileSync(file, "utf8");
  } catch (error) {
    if (error?.code === "ENOENT") return null;
    throw error;
  }
}

function writeOutput(file, name, value) {
  const delimiter = `EOF_${name}_${randomUUID()}`;
  if (value.includes(delimiter)) throw new Error("output delimiter collision");
  appendFileSync(file, `${name}<<${delimiter}\n${value}\n${delimiter}\n`);
}

async function main() {
  const repo = process.env.GITHUB_REPOSITORY ?? "";
  const token = process.env.GITHUB_TOKEN ?? "";
  const sha = (process.env.GITHUB_SHA ?? "").toLowerCase();
  const output = process.env.GITHUB_OUTPUT ?? "";
  if (!repo || !token || !output) {
    throw new Error("GITHUB_REPOSITORY, GITHUB_TOKEN, and GITHUB_OUTPUT are required");
  }
  if (!SHA.test(sha)) throw new Error("Refusing to run: GITHUB_SHA is not a commit SHA");
  const repository = await githubGet(`/repos/${repo}`, token);
  const branch = repository?.default_branch;
  if (!branch) throw new Error("Refusing to run: default branch is unknown");
  const comparison = await githubGet(
    `/repos/${repo}/compare/${encodeURIComponent(branch)}...${sha}`,
    token,
  );
  assertDefaultBranchStatus(comparison?.status, sha);

  const parsed = JSON.parse(process.env.WORKFLOW_PULLS || "[]");
  const result = await resolveWorkflowRunTargets({
    run: {
      event: process.env.WORKFLOW_RUN_EVENT,
      headSha: process.env.WORKFLOW_HEAD_SHA,
      pullRequests: Array.isArray(parsed) ? parsed : [],
    },
    pullsForCommit: async (commit) => {
      const data = await githubGet(`/repos/${repo}/commits/${commit}/pulls`, token);
      if (!Array.isArray(data)) return null;
      return data.map((pull) => ({ number: pull.number, headSha: pull.head?.sha ?? "" }));
    },
    getPull: async (number) => {
      const data = await githubGet(`/repos/${repo}/pulls/${number}`, token);
      if (!data) return null;
      return {
        number: data.number,
        headSha: data.head?.sha ?? "",
        user: data.user?.login ?? "",
      };
    },
    readSignal,
    warn: (message) => console.warn(message),
  });
  if (result.reason) console.log(`::notice::${result.reason}`);
  writeOutput(output, "numbers", result.targets.map((target) => String(target.number)).join("\n"));
  writeOutput(output, "targets", JSON.stringify(result.targets));
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  main().catch((error) => {
    console.error(error instanceof Error ? error.message : "pr-target failed");
    process.exitCode = 1;
  });
}
