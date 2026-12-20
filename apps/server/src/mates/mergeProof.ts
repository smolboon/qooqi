// FILE: mergeProof.ts
// Purpose: The QooMate merge proof (HoloBot's rule): Merge is enabled only when the PR's checks
//          are green on its current head and the PR is up to date with its base; red flags from
//          the diff are always shown, never trusted away. An agent's own claims are never read.
// Layer: Pure domain logic (no I/O)
// Exports: evaluateMergeProof, findMergeRedFlags, summarizeChecks

import type {
  MateMergeProof,
  MateMergeRedFlag,
  PullRequestDetail,
  ThreadId,
} from "@qooqi/contracts";
import { filesOutsideMateScope } from "@qooqi/shared/mates";

const MAX_RED_FLAGS = 24;

const TEST_FILE =
  /(^|\/)(__tests__|tests?|spec)\/|\.(test|spec)\.[cm]?[jt]sx?$|_test\.(go|py|rs)$|Tests?\.swift$|(^|\/)test_[^/]+\.py$/i;
const WORKFLOW_FILE = /^\.github\/workflows\/[^/]+\.ya?ml$/i;
const SKIP_MARKER =
  /\b(?:it|test|describe)\.(?:skip|todo)\s*\(|\bx(?:it|describe|test)\s*\(|@(?:Disabled|Ignore)\b|#\[ignore\]|pytest\.mark\.skip|\bt\.Skip\(|\bXCTSkip\b|\.skip\(\s*["'`]/;
const ASSERTION = /\b(?:expect|assert(?:[A-Z][A-Za-z]*)?|XCTAssert[A-Za-z]*|should)\s*[.(]/;
const FAILURE_IGNORED = /\|\|\s*true\b|continue-on-error:\s*true/;
const TEST_STEP =
  /^\s*(?:-\s*)?run:\s*.*\b(test|vitest|jest|pytest|cargo test|go test|xcodebuild test|swift test|bun run test)\b/i;

const DIFF_GIT_HEADER = /^diff --git a\/(.+?) b\/(.+)$/;

const clip = (text: string) => {
  const trimmed = text.trim();
  return trimmed.length > 160 ? `${trimmed.slice(0, 159)}…` : trimmed;
};

/**
 * Diff-based red flags: shown on the card, never used to hide anything. Signs that tests were
 * weakened come first; files outside the mate's scope only fill what room is left, so a wide
 * change cannot crowd them out.
 */
export function findMergeRedFlags(
  patch: string,
  scopePaths?: readonly string[],
): MateMergeRedFlag[] {
  const flags: MateMergeRedFlag[] = [];
  const push = (flag: MateMergeRedFlag) => {
    if (flags.length < MAX_RED_FLAGS) flags.push(flag);
  };
  const collectScopePaths = scopePaths !== undefined && scopePaths.length > 0;
  const filePaths: string[] = [];

  let hasFile = false;
  let currentPath = "";
  let currentIsTest = false;
  let currentIsWorkflow = false;
  let skipCurrentFile = false;
  let removedAssertions = 0;
  let addedAssertions = 0;
  let removedSteps = 0;
  let addedSteps = 0;
  let firstRemovedStep: string | null = null;

  const flushFile = () => {
    if (!hasFile || skipCurrentFile) return;
    if (currentIsTest && removedAssertions > addedAssertions) {
      const diff = removedAssertions - addedAssertions;
      push({
        kind: "assertion-removed",
        file: currentPath,
        detail: `${diff} fewer assertion${diff === 1 ? "" : "s"}`,
      });
    }
    if (currentIsWorkflow && removedSteps > addedSteps && firstRemovedStep !== null) {
      push({ kind: "ci-step-removed", file: currentPath, detail: clip(firstRemovedStep) });
    }
  };

  // Stream lines without splitting the entire diff or slicing irrelevant context/header lines.
  const len = patch.length;
  let lineStart = 0;
  while (lineStart <= len) {
    const nl = patch.indexOf("\n", lineStart);
    const lineEnd = nl === -1 ? len : nl;
    const start = lineStart;
    lineStart = nl === -1 ? len + 1 : nl + 1;
    if (start >= lineEnd) continue;

    const firstChar = patch.charCodeAt(start);
    if (firstChar === 100 /* 'd' */) {
      if (patch.startsWith("diff --git ", start)) {
        flushFile();
        const line = patch.slice(start, lineEnd);
        const match = DIFF_GIT_HEADER.exec(line);
        currentPath = match?.[2] ?? match?.[1] ?? "";
        hasFile = true;
        currentIsTest = TEST_FILE.test(currentPath);
        currentIsWorkflow = WORKFLOW_FILE.test(currentPath);
        skipCurrentFile = false;
        removedAssertions = 0;
        addedAssertions = 0;
        removedSteps = 0;
        addedSteps = 0;
        firstRemovedStep = null;
        if (collectScopePaths && currentPath.length > 0) {
          filePaths.push(currentPath);
        }
        continue;
      }
      if (!hasFile || skipCurrentFile) continue;
      if (patch.startsWith("deleted file mode", start)) {
        if (currentIsTest) {
          push({ kind: "test-removed", file: currentPath, detail: "Test file deleted" });
          skipCurrentFile = true;
        }
      }
      continue;
    }

    if (!hasFile || skipCurrentFile || flags.length >= MAX_RED_FLAGS) continue;

    if (firstChar === 43 /* '+' */) {
      if (patch.startsWith("+++ ", start)) continue;
      const body = patch.slice(start + 1, lineEnd);
      if (SKIP_MARKER.test(body)) {
        push({ kind: "test-skipped", file: currentPath, detail: clip(body) });
      }
      if (body.includes("true") && FAILURE_IGNORED.test(body)) {
        push({ kind: "failure-ignored", file: currentPath, detail: clip(body) });
      }
      if (currentIsTest && ASSERTION.test(body)) {
        addedAssertions += 1;
      }
      if (currentIsWorkflow && TEST_STEP.test(body)) {
        addedSteps += 1;
      }
    } else if (firstChar === 45 /* '-' */) {
      if (!currentIsTest && !currentIsWorkflow) continue;
      if (patch.startsWith("--- ", start)) continue;
      const body = patch.slice(start + 1, lineEnd);
      if (currentIsTest && ASSERTION.test(body)) {
        removedAssertions += 1;
      }
      if (currentIsWorkflow && TEST_STEP.test(body)) {
        removedSteps += 1;
        if (firstRemovedStep === null) firstRemovedStep = body;
      }
    }
  }
  flushFile();

  if (collectScopePaths && flags.length < MAX_RED_FLAGS) {
    const outside = filesOutsideMateScope(filePaths, scopePaths);
    // The scope can list many paths; the contract caps a flag's detail.
    const detail = clip(`Outside ${scopePaths.join(", ")}`);
    for (const file of outside) push({ kind: "outside-scope", file, detail });
  }
  return flags;
}

const FAILING_CHECK_STATES = new Set(["failure", "cancelled"]);

/** A PR's checks in one word, with the names of the failing ones. */
export function summarizeChecks(checks: PullRequestDetail["checks"]): {
  readonly state: MateMergeProof["checks"];
  readonly failing: string[];
} {
  if (checks.length === 0) return { state: "none", failing: [] };
  const failing: string[] = [];
  let hasPending = false;
  for (let i = 0; i < checks.length; i += 1) {
    const check = checks[i]!;
    if (FAILING_CHECK_STATES.has(check.status)) {
      failing.push(check.name);
    } else if (check.status === "pending") {
      hasPending = true;
    }
  }
  const state: MateMergeProof["checks"] =
    failing.length > 0 ? "failing" : hasPending ? "pending" : "passing";
  return { state, failing };
}

/**
 * Builds the proof from a fresh PR detail and its patch. `ready` requires: open and not a draft,
 * at least one check, every check settled with none failing (GitHub's UNSTABLE — non-required
 * checks failing — still blocks: the rule is green on the current head), not behind its base,
 * no conflicts, a known head commit (Merge pins the head the user saw), and the whole patch
 * read (red flags cannot be ruled out in a patch that failed to load or was cut short).
 */
export function evaluateMergeProof(input: {
  readonly threadId: ThreadId;
  readonly detail: PullRequestDetail;
  readonly patch: string;
  /** False when the patch could not be read or was truncated. */
  readonly patchComplete: boolean;
  /** Optional mate scope path globs; files outside them surface as a non-blocking warning. */
  readonly scopePaths?: readonly string[];
  readonly checkedAt: string;
}): MateMergeProof {
  const { detail } = input;
  const { state: checks, failing: failingChecks } = summarizeChecks(detail.checks);
  const mergeState = (detail.mergeStateStatus ?? "").toUpperCase();
  const behind = mergeState === "BEHIND";
  const conflicts = mergeState === "DIRTY" || detail.mergeability === "conflicting";
  const state: MateMergeProof["state"] =
    detail.state === "merged" ? "merged" : detail.state === "closed" ? "closed" : "open";
  const headSha = detail.commits.at(-1)?.oid;
  const ready =
    headSha !== undefined &&
    input.patchComplete &&
    state === "open" &&
    !detail.isDraft &&
    checks === "passing" &&
    !behind &&
    !conflicts &&
    mergeState !== "BLOCKED" &&
    mergeState !== "DRAFT";
  return {
    threadId: input.threadId,
    prNumber: detail.number,
    prUrl: detail.url,
    headSha: headSha ?? "unknown",
    baseBranch: detail.baseBranch,
    state,
    checks,
    failingChecks,
    behind,
    conflicts,
    redFlags: findMergeRedFlags(input.patch, input.scopePaths),
    additions: detail.additions,
    deletions: detail.deletions,
    changedFiles: detail.changedFiles,
    ready,
    checkedAt: input.checkedAt,
  };
}
