import fs from "node:fs/promises";
import * as os from "node:os";
import * as path from "node:path";
import { Effect } from "effect";
import { afterEach, describe, expect, it, vi } from "vitest";

import {
  QOOQI_DEVELOPMENT_BUNDLE_ID,
  QOOQI_PRODUCTION_BUNDLE_ID,
  QOOQI_REMOTE_BUNDLE_ID,
} from "@qooqi/shared/desktopIdentity";

import { supportsPosixPermissions } from "../privatePathPermissions.ts";
import { clearRegisteredSecrets, registerSecretValue } from "../secrets/runtimeSecretRedaction.ts";
import { makeSkillsInstallerServiceLayer } from "../skillsInstaller/Layers/SkillsInstallerService.ts";
import { SkillsInstallerService } from "../skillsInstaller/Services/SkillsInstallerService.ts";
import {
  validateSkillDirectory,
  validateSkillZipArchive,
} from "../skillsInstaller/skillArchiveValidator.ts";
import { resolveSkillsLockfilePath } from "../skillsInstaller/skillsLockfile.ts";
import {
  SKILL_PROPOSAL_BATCH_MAX,
  SKILL_PROPOSAL_EAGER_MESSAGES,
  SKILL_PROPOSAL_LOOKBACK_MS,
  SKILL_PROPOSAL_QUIET_MS,
  SkillProposalCaptureError,
  acceptSkillProposals,
  assertSkillProposalCaptureAllowed,
  buildSkillProposalZipArchive,
  discardStagedSkillProposal,
  draftSkillProposal,
  evaluateSkillProposalGate,
  isSkillProposalCaptureEnabled,
  listStagedSkillProposals,
  packageStagedSkillProposalForInstall,
  pendingSkillProposalMessages,
  planSkillProposalCapture,
  readStagedSkillProposal,
  resolveSkillProposalStagingDir,
  sanitizeAndRedactSkillText,
  stageSkillProposalDraft,
  validateSkillProposalMarkdown,
  validateSkillProposalName,
  type SkillProposalCandidate,
  type SkillProposalGateOptions,
  type SkillProposalMessage,
} from "./skillProposalCapture.ts";

const NOW = Date.parse("2026-12-14T20:00:00.000Z");
const at = (msAgo: number): string => new Date(NOW - msAgo).toISOString();

const msg = (
  id: string,
  text: string,
  msAgo = 60_000,
  role: "user" | "assistant" | "tool" = "user",
): SkillProposalMessage => ({
  id,
  role,
  text,
  createdAt: at(msAgo),
});

const DEV_OPT_IN_GATE: SkillProposalGateOptions = {
  optIn: true,
  flavor: "development",
};

const VALID_CANDIDATE: SkillProposalCandidate = {
  name: "release-preflight-check",
  description: "Run deterministic release preflight verification before tagging a Qooqi build.",
  whenToUse: [
    "Use before creating a Qooqi release tag or promoting a packaged candidate.",
    "Use when auditing updater and migration lineage invariants on a release branch.",
  ],
  workflowSteps: [
    "Run `bun run fmt:check`, `bun run lint`, and `bun run typecheck:tsc` from the workspace root.",
    "Verify migration lineage and Windows runtime boundaries via `bun run migrations:check` and `bun run windows-runtime:check`.",
    "Run the shuffled Vitest suite for every affected package before drafting the release notes.",
  ],
  verificationSteps: [
    "Confirm every check exits with status 0 and zero new lint warnings.",
    "Record exact command outputs, commit SHA, and platform details in the release report.",
  ],
  constraints: [
    "Never force-push or bypass frozen migration lineage hashes.",
    "Keep secrets and private environment tokens out of logs and release artifacts.",
  ],
};

// Assemble synthetic test credentials dynamically so no literal provider tokens appear in source.
function syntheticOpenAiKey(): string {
  return ["sk", "live", "abcdef0123456789ABCDEF"].join("-");
}
function syntheticGitHubToken(): string {
  return ["ghp", "1234567890abcdef1234567890abcdef1234"].join("_");
}
function syntheticSlackBotToken(): string {
  return ["xoxb", "111222333444", "555666777888", "aBcDeFgHiJkLmNoP"].join("-");
}
function syntheticSlackAppToken(): string {
  return ["xapp", "1", "A0123456789", "9876543210000", "abcdef0123456789abcdef"].join("-");
}
function syntheticPemKey(): string {
  return [
    "-----BEGIN RSA PRIVATE KEY-----",
    "MIIEowIBAAKCAQEAtestfixturelineone1234567890abcdef",
    "-----END RSA PRIVATE KEY-----",
  ].join("\n");
}

const tempDirs: string[] = [];

async function makeTempDir(prefix = "qooqi-skill-proposal-"): Promise<string> {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

async function expectProposalErrorCode(
  action: () => unknown | Promise<unknown>,
  expectedCode: string,
): Promise<SkillProposalCaptureError> {
  try {
    await action();
  } catch (error) {
    expect(error).toBeInstanceOf(SkillProposalCaptureError);
    const typed = error as SkillProposalCaptureError;
    expect(typed.code).toBe(expectedCode);
    return typed;
  }
  throw new Error(`Expected SkillProposalCaptureError(${expectedCode}), but action succeeded.`);
}

afterEach(async () => {
  vi.restoreAllMocks();
  vi.unstubAllEnvs();
  clearRegisteredSecrets();
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop();
    if (dir) {
      await fs.rm(dir, { recursive: true, force: true });
    }
  }
});

describe("skillProposalCapture feature gate (BETA_ONLY_FEATURES + strict opt-in)", () => {
  it("authoritatively refuses Stable (production) even when optIn: true and enabled: true", () => {
    expect(evaluateSkillProposalGate({ optIn: true, enabled: true, flavor: "production" })).toEqual(
      {
        allowed: false,
        reason: "stable_build",
        flavor: "production",
      },
    );
    expect(
      isSkillProposalCaptureEnabled({ optIn: true, enabled: true, flavor: "production" }),
    ).toBe(false);
    expect(
      isSkillProposalCaptureEnabled({
        optIn: true,
        enabled: true,
        bundleId: QOOQI_PRODUCTION_BUNDLE_ID,
      }),
    ).toBe(false);

    vi.stubEnv("QOOQI_DESKTOP_BUNDLE_ID", QOOQI_PRODUCTION_BUNDLE_ID);
    expect(isSkillProposalCaptureEnabled({ optIn: true, enabled: true })).toBe(false);
  });

  it("requires explicit optIn: true on non-Stable flavors and never lets enabled: true bypass opt-in", () => {
    expect(evaluateSkillProposalGate({ flavor: "development" })).toEqual({
      allowed: false,
      reason: "not_opted_in",
      flavor: "development",
    });
    expect(evaluateSkillProposalGate({ optIn: false, enabled: true, flavor: "remote" })).toEqual({
      allowed: false,
      reason: "not_opted_in",
      flavor: "remote",
    });
    expect(evaluateSkillProposalGate({ optIn: true, enabled: false, flavor: "canary" })).toEqual({
      allowed: false,
      reason: "disabled",
      flavor: "canary",
    });
    expect(evaluateSkillProposalGate({ optIn: true, bundleId: QOOQI_REMOTE_BUNDLE_ID })).toEqual({
      allowed: true,
      reason: null,
      flavor: "remote",
    });
    expect(
      evaluateSkillProposalGate({ optIn: true, bundleId: QOOQI_DEVELOPMENT_BUNDLE_ID }),
    ).toEqual({
      allowed: true,
      reason: null,
      flavor: "development",
    });
  });

  it("refuses when host isFeatureEnabled disables pre-release features", () => {
    expect(
      evaluateSkillProposalGate({
        optIn: true,
        flavor: "unknown",
        isFeatureEnabled: () => false,
      }),
    ).toEqual({
      allowed: false,
      reason: "beta_feature_disabled",
      flavor: "unknown",
    });
    expect(() =>
      assertSkillProposalCaptureAllowed({
        optIn: true,
        flavor: "unknown",
        isFeatureEnabled: (feature) => feature === "skillProposalCapture",
      }),
    ).toThrow(SkillProposalCaptureError);
  });

  it("performs ZERO filesystem I/O when refused on Stable (production)", async () => {
    const root = await makeTempDir();
    const qooqiHome = path.join(root, "qooqi-home");

    // First draft cleanly in dev mode so we have a valid DraftedSkillProposal object to attempt staging.
    const validDraft = draftSkillProposal({
      gate: DEV_OPT_IN_GATE,
      candidate: VALID_CANDIDATE,
      now: () => new Date(NOW),
    });

    const lstatSpy = vi.spyOn(fs, "lstat");
    const mkdirSpy = vi.spyOn(fs, "mkdir");
    const openSpy = vi.spyOn(fs, "open");
    const readdirSpy = vi.spyOn(fs, "readdir");
    const readFileSpy = vi.spyOn(fs, "readFile");
    const writeFileSpy = vi.spyOn(fs, "writeFile");
    const rmSpy = vi.spyOn(fs, "rm");

    const stableGate: SkillProposalGateOptions = {
      optIn: true,
      enabled: true,
      flavor: "production",
    };

    expect(
      planSkillProposalCapture({
        gate: stableGate,
        pending: [msg("m1", "Please save this workflow as a reusable skill")],
        lastActivityMs: NOW - SKILL_PROPOSAL_QUIET_MS,
        turnRunning: false,
        nowMs: NOW,
      }),
    ).toEqual({ kind: "refused", reason: "stable_build" });

    await expectProposalErrorCode(
      () => draftSkillProposal({ gate: stableGate, candidate: VALID_CANDIDATE }),
      "STABLE_REFUSED",
    );
    await expectProposalErrorCode(
      () => stageSkillProposalDraft({ gate: stableGate, qooqiHome, draft: validDraft }),
      "STABLE_REFUSED",
    );
    await expectProposalErrorCode(
      () => listStagedSkillProposals({ gate: stableGate, qooqiHome }),
      "STABLE_REFUSED",
    );
    await expectProposalErrorCode(
      () => readStagedSkillProposal({ gate: stableGate, qooqiHome, skillId: validDraft.skillId }),
      "STABLE_REFUSED",
    );
    await expectProposalErrorCode(
      () =>
        packageStagedSkillProposalForInstall({
          gate: stableGate,
          qooqiHome,
          skillId: validDraft.skillId,
          explicitApproval: true,
        }),
      "STABLE_REFUSED",
    );
    await expectProposalErrorCode(
      () =>
        discardStagedSkillProposal({
          gate: stableGate,
          qooqiHome,
          skillId: validDraft.skillId,
        }),
      "STABLE_REFUSED",
    );

    expect(lstatSpy).not.toHaveBeenCalled();
    expect(mkdirSpy).not.toHaveBeenCalled();
    expect(openSpy).not.toHaveBeenCalled();
    expect(readdirSpy).not.toHaveBeenCalled();
    expect(readFileSpy).not.toHaveBeenCalled();
    expect(writeFileSpy).not.toHaveBeenCalled();
    expect(rmSpy).not.toHaveBeenCalled();

    // Confirm qooqiHome was never created on disk.
    lstatSpy.mockRestore();
    await expect(fs.lstat(qooqiHome)).rejects.toMatchObject({ code: "ENOENT" });
  });
});

describe("pendingSkillProposalMessages & planSkillProposalCapture", () => {
  it("orders pending messages stably by (createdAt, id) and respects cursor and 24h lookback", () => {
    const messages = [
      msg("old", "ancient message", SKILL_PROPOSAL_LOOKBACK_MS + 10),
      msg("b", "second at same ms", 1_000),
      msg("a", "first at same ms", 1_000),
      msg("blank", "   \n\t ", 500),
    ];

    expect(
      pendingSkillProposalMessages({ messages, cursor: null, nowMs: NOW }).map((entry) => entry.id),
    ).toEqual(["a", "b"]);

    expect(
      pendingSkillProposalMessages({
        messages,
        cursor: { messageId: "a", createdAt: at(1_000) },
        nowMs: NOW,
      }).map((entry) => entry.id),
    ).toEqual(["b"]);
  });

  it("plans review after quiet on explicit skill cue, workflow signal, or eager batch while respecting opt-in", () => {
    expect(
      planSkillProposalCapture({
        gate: { optIn: false, flavor: "development" },
        pending: [msg("m1", "Save this workflow as a reusable skill")],
        lastActivityMs: NOW - SKILL_PROPOSAL_QUIET_MS,
        turnRunning: false,
        nowMs: NOW,
      }),
    ).toEqual({ kind: "refused", reason: "not_opted_in" });

    // Explicit cue triggers after quiet, never while turn is running or containing a secret.
    expect(
      planSkillProposalCapture({
        gate: DEV_OPT_IN_GATE,
        pending: [msg("m1", "Please turn this workflow into a reusable skill")],
        lastActivityMs: NOW - SKILL_PROPOSAL_QUIET_MS,
        turnRunning: false,
        nowMs: NOW,
      }),
    ).toMatchObject({ kind: "review", signal: "explicit_cue", cursor: { messageId: "m1" } });

    expect(
      planSkillProposalCapture({
        gate: DEV_OPT_IN_GATE,
        pending: [msg("m1", "Please turn this workflow into a reusable skill")],
        lastActivityMs: NOW - SKILL_PROPOSAL_QUIET_MS,
        turnRunning: true,
        nowMs: NOW,
      }),
    ).toEqual({ kind: "wait", reason: "turn_running" });

    expect(
      planSkillProposalCapture({
        gate: DEV_OPT_IN_GATE,
        pending: [msg("m1", `Turn this into a skill using ${syntheticOpenAiKey()}`)],
        lastActivityMs: NOW - SKILL_PROPOSAL_QUIET_MS,
        turnRunning: false,
        nowMs: NOW,
      }),
    ).toEqual({ kind: "wait", reason: "insufficient_signal" });

    // Repeated workflow after quiet
    const workflowMsgs = [
      msg("m1", "Let us set up the verification checklist before committing.", 30_000),
      msg("m2", "Step 1 run fmt:check and lint.", 20_000, "assistant"),
      msg("m3", "Always run migrations:check as well.", 10_000),
    ];
    expect(
      planSkillProposalCapture({
        gate: DEV_OPT_IN_GATE,
        pending: workflowMsgs,
        lastActivityMs: NOW - 30_000,
        turnRunning: false,
        nowMs: NOW,
      }),
    ).toEqual({ kind: "wait", reason: "not_quiet" });
    expect(
      planSkillProposalCapture({
        gate: DEV_OPT_IN_GATE,
        pending: workflowMsgs,
        lastActivityMs: NOW - SKILL_PROPOSAL_QUIET_MS,
        turnRunning: false,
        nowMs: NOW,
      }),
    ).toMatchObject({ kind: "review", signal: "repeated_workflow", cursor: { messageId: "m3" } });

    // Eager batch triggers even while turn is running and caps at SKILL_PROPOSAL_BATCH_MAX.
    const many = Array.from({ length: SKILL_PROPOSAL_BATCH_MAX + 4 }, (_, index) =>
      msg(`e${String(index).padStart(2, "0")}`, `Turn detail ${index}`, 60_000 - index),
    );
    const eager = planSkillProposalCapture({
      gate: DEV_OPT_IN_GATE,
      pending: many,
      lastActivityMs: NOW,
      turnRunning: true,
      nowMs: NOW,
    });
    expect(eager.kind).toBe("review");
    if (eager.kind !== "review") return;
    expect(eager.signal).toBe("eager_batch");
    expect(eager.batch).toHaveLength(SKILL_PROPOSAL_BATCH_MAX);
    expect(eager.batch.length).toBeGreaterThanOrEqual(SKILL_PROPOSAL_EAGER_MESSAGES);
    expect(eager.cursor.messageId).toBe(
      `e${String(SKILL_PROPOSAL_BATCH_MAX - 1).padStart(2, "0")}`,
    );
  });
});

describe("secret redaction, untrusted-data sanitization & path-traversal rejection", () => {
  it("redacts tokens, PEM keys, SSH keys, .env snippets, .npmrc/.netrc, HTTP auth, and runtime secrets", () => {
    const workspaceSecret = "super-secret-workspace-token-value-987654";
    const runtimeSecret = "runtime-registered-credential-1234567890";
    registerSecretValue(runtimeSecret);

    const raw = [
      `OpenAI: ${syntheticOpenAiKey()}`,
      `GitHub: ${syntheticGitHubToken()}`,
      `Slack bot: ${syntheticSlackBotToken()}`,
      `Slack app: ${syntheticSlackAppToken()}`,
      syntheticPemKey(),
      "ssh-ed25519 AAAAC3NzaC1lZDI1NTE5AAAAIMockKeyPayloadForUnitTestingOnly123456 user@host",
      "OPENAI_API_KEY=literal-env-secret-value-12345",
      "export DATABASE_URL=postgres://admin:topsecretpass@db.internal:5432/qooqi",
      "//registry.npmjs.org/:_authToken=npm_secret_token_value_123456789",
      "machine api.internal login bot password netrc-secret-pass",
      "Authorization: Bearer header-secret-token-abcdef123456",
      `Workspace leak: ${workspaceSecret}`,
      `Runtime leak: ${runtimeSecret}`,
      "Normal command: bun run fmt:check && bun run lint",
      "<script>alert(1)</script>Safe\u202Etext\u0000here",
    ].join("\n");

    const sanitized = sanitizeAndRedactSkillText(raw, [workspaceSecret]);
    expect(sanitized.redacted).toBe(true);
    expect(sanitized.strippedUnsafeChars).toBe(true);
    expect(sanitized.text).not.toContain(syntheticOpenAiKey());
    expect(sanitized.text).not.toContain(syntheticGitHubToken());
    expect(sanitized.text).not.toContain(syntheticSlackBotToken());
    expect(sanitized.text).not.toContain(syntheticSlackAppToken());
    expect(sanitized.text).not.toContain("PRIVATE KEY");
    expect(sanitized.text).not.toContain("AAAAC3NzaC1lZDI1NTE5");
    expect(sanitized.text).not.toContain("literal-env-secret-value-12345");
    expect(sanitized.text).not.toContain("topsecretpass");
    expect(sanitized.text).not.toContain("npm_secret_token_value_123456789");
    expect(sanitized.text).not.toContain("netrc-secret-pass");
    expect(sanitized.text).not.toContain("header-secret-token-abcdef123456");
    expect(sanitized.text).not.toContain(workspaceSecret);
    expect(sanitized.text).not.toContain(runtimeSecret);
    expect(sanitized.text).not.toContain("<script>");
    expect(sanitized.text).not.toContain("\u202E");
    expect(sanitized.text).not.toContain("\u0000");
    expect(sanitized.text).toContain("Normal command: bun run fmt:check && bun run lint");
    expect(sanitized.text).toContain("Safetexthere");

    // Idempotency: re-running redaction over already-redacted `.env` lines must never produce `[redacted]]`.
    const secondPass = sanitizeAndRedactSkillText(sanitized.text, [workspaceSecret]);
    expect(secondPass.text).not.toContain("[redacted]]");
    expect(secondPass.text).toBe(sanitized.text);
  });

  it("rejects path-traversal, Windows-reserved, secret-filename, uppercase, and malformed skill names", () => {
    const invalidNames = [
      "",
      "a",
      "../escape",
      "..\\escape",
      "foo/bar",
      "foo\\bar",
      "..",
      ".",
      ".env",
      ".hidden-skill",
      "-leading-dash",
      "trailing-dash-",
      "UpperCase-Skill",
      "has spaces",
      "C:drive-prefix",
      "~/home-escape",
      "con",
      "nul",
      "com1",
      "id_rsa",
      "a".repeat(65),
      "bad\u0000null",
      "bad\u202Ebidi",
    ];

    for (const badName of invalidNames) {
      expect(() => validateSkillProposalName(badName)).toThrow(SkillProposalCaptureError);
    }

    expect(validateSkillProposalName("release-preflight-check")).toBe("release-preflight-check");
    expect(validateSkillProposalName("ci-24-parity")).toBe("ci-24-parity");
  });

  it("redacts secrets in workflow steps and rejects candidates whose name/description/body are secrets", async () => {
    const draftWithRedactedExample = draftSkillProposal({
      gate: DEV_OPT_IN_GATE,
      candidate: {
        ...VALID_CANDIDATE,
        workflowSteps: [
          `Never paste tokens like ${syntheticGitHubToken()} or ${syntheticSlackBotToken()} into CI configs.`,
          "Verify `.env` files stay untracked and run `bun run fmt:check` before committing.",
        ],
      },
      now: () => new Date(NOW),
    });

    expect(draftWithRedactedExample.redacted).toBe(true);
    expect(draftWithRedactedExample.markdown).not.toContain(syntheticGitHubToken());
    expect(draftWithRedactedExample.markdown).not.toContain(syntheticSlackBotToken());
    expect(draftWithRedactedExample.markdown).toContain("[redacted]");

    // Secret in description must be rejected outright.
    await expectProposalErrorCode(
      () =>
        draftSkillProposal({
          gate: DEV_OPT_IN_GATE,
          candidate: {
            ...VALID_CANDIDATE,
            description: `Authenticate using ${syntheticOpenAiKey()} before running checks.`,
          },
        }),
      "SECRET_REJECTED",
    );

    // Candidate consisting primarily of raw secret material must be rejected.
    await expectProposalErrorCode(
      () =>
        draftSkillProposal({
          gate: DEV_OPT_IN_GATE,
          candidate: {
            name: "secret-dump-test",
            description: "Attempt to store raw credentials inside a drafted skill.",
            whenToUse: [syntheticOpenAiKey()],
            workflowSteps: [syntheticGitHubToken(), syntheticSlackBotToken()],
            verificationSteps: [syntheticSlackAppToken()],
          },
        }),
      "SECRET_REJECTED",
    );
  });
});

describe("anti-truncation & structural validation", () => {
  it("accepts a complete drafted SKILL.md and rejects truncated/malformed variants", () => {
    const valid = draftSkillProposal({
      gate: DEV_OPT_IN_GATE,
      candidate: VALID_CANDIDATE,
      now: () => new Date(NOW),
    });

    const ok = validateSkillProposalMarkdown(valid.markdown);
    expect(ok.valid).toBe(true);
    if (!ok.valid) return;
    expect(ok.skillId).toBe("release-preflight-check");
    expect(ok.sections).toEqual(["When to use", "Workflow", "Verification", "Constraints"]);

    // 1. Unclosed frontmatter
    const unclosedFm = validateSkillProposalMarkdown(
      "---\nname: test-skill\ndescription: A valid description for testing.\n## When to use\n- Use it.\n",
    );
    expect(unclosedFm.valid).toBe(false);

    // 2. Unclosed code fence (truncated mid-snippet)
    const unclosedFence = validateSkillProposalMarkdown(
      `${valid.markdown}\n\`\`\`bash\nbun run lint\n`,
    );
    expect(unclosedFence.valid).toBe(false);
    if (!unclosedFence.valid) {
      expect(unclosedFence.issues.some((issue) => issue.code === "UNCLOSED_CODE_FENCE")).toBe(true);
    }

    // 3. Trailing ellipsis truncation
    const trailingEllipsis = validateSkillProposalMarkdown(
      `${valid.markdown.trimEnd()} and verify the remaining...`,
    );
    expect(trailingEllipsis.valid).toBe(false);
    if (!trailingEllipsis.valid) {
      expect(trailingEllipsis.issues.some((issue) => issue.code === "TRUNCATED_CONTENT")).toBe(
        true,
      );
    }

    // 4. Truncation sentinel
    const sentinelDraft = validateSkillProposalMarkdown(
      `${valid.markdown.trimEnd()}\n- Check final output [truncated]\n`,
    );
    expect(sentinelDraft.valid).toBe(false);
    if (!sentinelDraft.valid) {
      expect(sentinelDraft.issues.some((issue) => issue.code === "TRUNCATED_CONTENT")).toBe(true);
    }

    // 5. Dangling heading / empty bullet at EOF
    const danglingBullet = validateSkillProposalMarkdown(`${valid.markdown}\n- \n`);
    expect(danglingBullet.valid).toBe(false);

    // 6. Dangling incomplete conjunction / unclosed backtick
    const danglingEnd = validateSkillProposalMarkdown(
      `${valid.markdown.trimEnd()}\n- Run the checks and\n`,
    );
    expect(danglingEnd.valid).toBe(false);

    const oddBacktick = validateSkillProposalMarkdown(
      `${valid.markdown.trimEnd()}\n- Run \`bun run test\n`,
    );
    expect(oddBacktick.valid).toBe(false);

    // 7. Missing required section
    const missingVerification = validateSkillProposalMarkdown(
      [
        "---",
        "name: missing-verify",
        "description: A workflow missing its verification section for testing.",
        "---",
        "",
        "# Missing Verify",
        "",
        "## When to use",
        "",
        "- Use whenever verifying that missing sections fail validation.",
        "",
        "## Workflow",
        "",
        "1. Execute step one cleanly without side effects.",
        "2. Execute step two cleanly without side effects.",
        "",
      ].join("\n"),
    );
    expect(missingVerification.valid).toBe(false);
    if (!missingVerification.valid) {
      expect(
        missingVerification.issues.some((issue) => issue.code === "MISSING_REQUIRED_SECTION"),
      ).toBe(true);
    }

    // 8. Oversized draft exceeding byte bound
    const oversized = validateSkillProposalMarkdown(
      `${valid.markdown}\n${"- Repeated padding line for byte limit verification.\n".repeat(600)}`,
    );
    expect(oversized.valid).toBe(false);
    if (!oversized.valid) {
      expect(oversized.issues.some((issue) => issue.code === "SIZE_OUT_OF_BOUNDS")).toBe(true);
    }

    // 9. Raw markdown with unredacted secret fails validation directly
    const withUnredactedSecret = validateSkillProposalMarkdown(
      `${valid.markdown.trimEnd()}\n- Leak ${syntheticGitHubToken()}.\n`,
    );
    expect(withUnredactedSecret.valid).toBe(false);
    if (!withUnredactedSecret.valid) {
      expect(withUnredactedSecret.issues.some((issue) => issue.code === "RESIDUAL_SECRET")).toBe(
        true,
      );
    }
  });

  it("acceptSkillProposals deduplicates, skips already-installed skills, drops bad candidates, and caps per review", () => {
    const accepted = acceptSkillProposals({
      gate: DEV_OPT_IN_GATE,
      existingSkillIds: new Set(["already-installed"]),
      candidates: [
        { ...VALID_CANDIDATE, name: "already-installed" },
        { ...VALID_CANDIDATE, name: "../traversal-bad" },
        { ...VALID_CANDIDATE, name: "skill-one" },
        { ...VALID_CANDIDATE, name: "skill-one" },
        { ...VALID_CANDIDATE, name: "skill-two" },
        { ...VALID_CANDIDATE, name: "skill-three" },
        { ...VALID_CANDIDATE, name: "skill-four" },
      ],
      now: () => new Date(NOW),
    });

    expect(accepted.map((item) => item.skillId)).toEqual(["skill-one", "skill-two", "skill-three"]);
  });
});

describe("isolated atomic 0600 staging & Wave 3 SkillsInstallerService compatibility", () => {
  it("stages atomically with 0600 permissions, never touches installed skills/lockfile, and integrates with Wave 3 SkillsInstallerService on explicit approval", async () => {
    const qooqiHome = await makeTempDir("qooqi-home-");
    const draft = draftSkillProposal({
      gate: DEV_OPT_IN_GATE,
      candidate: VALID_CANDIDATE,
      sourceThreadId: "thread-42",
      now: () => new Date(NOW),
    });

    const staged = await stageSkillProposalDraft({
      gate: DEV_OPT_IN_GATE,
      qooqiHome,
      draft,
    });

    expect(staged.stagingRoot).toBe(resolveSkillProposalStagingDir(qooqiHome));
    expect(staged.metadata.status).toBe("pending_approval");
    expect(staged.metadata.lockEntryPreview.enabled).toBe(false);
    expect(staged.metadata.sourceThreadId).toBe("thread-42");

    // Verify 0600 permissions on staged files (POSIX) and Wave 3 directory validation parity.
    if (supportsPosixPermissions()) {
      const skillStat = await fs.lstat(staged.skillFilePath);
      const metaStat = await fs.lstat(staged.metadataFilePath);
      expect(skillStat.mode & 0o777).toBe(0o600);
      expect(metaStat.mode & 0o777).toBe(0o600);
    }

    const dirTree = await validateSkillDirectory(staged.skillDir);
    expect(dirTree.sha256).toBe(draft.sha256);
    expect(dirTree.fileCount).toBe(1);

    // Crucial invariant: staging NEVER creates or modifies `<qooqiHome>/skills` or `skills-lock.json`.
    await expect(fs.lstat(path.join(qooqiHome, "skills"))).rejects.toMatchObject({
      code: "ENOENT",
    });
    await expect(fs.lstat(resolveSkillsLockfilePath(qooqiHome))).rejects.toMatchObject({
      code: "ENOENT",
    });

    // Duplicate staging without overwrite is refused.
    await expectProposalErrorCode(
      () => stageSkillProposalDraft({ gate: DEV_OPT_IN_GATE, qooqiHome, draft }),
      "ALREADY_STAGED",
    );

    // List & read work cleanly.
    const listed = await listStagedSkillProposals({ gate: DEV_OPT_IN_GATE, qooqiHome });
    expect(listed.map((entry) => entry.skillId)).toEqual([draft.skillId]);

    const readBack = await readStagedSkillProposal({
      gate: DEV_OPT_IN_GATE,
      qooqiHome,
      skillId: draft.skillId,
    });
    expect(readBack.markdown).toBe(draft.markdown);

    // Packaging for installation strictly requires explicitApproval: true.
    await expectProposalErrorCode(
      () =>
        packageStagedSkillProposalForInstall({
          gate: DEV_OPT_IN_GATE,
          qooqiHome,
          skillId: draft.skillId,
          explicitApproval: false,
        }),
      "APPROVAL_REQUIRED",
    );

    // Explicit approval produces a Wave 3 ZIP archive with identical deterministic tree SHA-256.
    const packaged = await packageStagedSkillProposalForInstall({
      gate: DEV_OPT_IN_GATE,
      qooqiHome,
      skillId: draft.skillId,
      explicitApproval: true,
    });
    const validatedZip = await validateSkillZipArchive(packaged.archiveBytes);
    expect(validatedZip.sha256).toBe(draft.sha256);
    expect(validatedZip.manifest.name).toBe(draft.skillId);
    expect(validatedZip.manifest.description).toBe(draft.description);

    // End-to-end install into Wave 3's SkillsInstallerService (kept disabled until explicitly enabled).
    const installerLayer = makeSkillsInstallerServiceLayer({
      qooqiHome,
      now: () => new Date(NOW),
    });
    const installOutcome = await Effect.runPromise(
      Effect.gen(function* () {
        const installer = yield* SkillsInstallerService;
        const installed = yield* installer.installSkillFromArchive({
          archiveBytes: packaged.archiveBytes,
          source: packaged.source,
          enabled: false,
        });
        const verified = yield* installer.verifyInstalledSkill(installed.entry.skillId);
        return { installed, verified };
      }).pipe(Effect.provide(installerLayer)),
    );

    expect(installOutcome.installed.entry.skillId).toBe(draft.skillId);
    expect(installOutcome.installed.entry.sha256).toBe(draft.sha256);
    expect(installOutcome.installed.entry.enabled).toBe(false);
    expect(installOutcome.verified.valid).toBe(true);

    // Discard removes only the staged draft and leaves the installed skill intact.
    const discarded = await discardStagedSkillProposal({
      gate: DEV_OPT_IN_GATE,
      qooqiHome,
      skillId: draft.skillId,
    });
    expect(discarded).toEqual({ skillId: draft.skillId, removed: true });
    expect(await listStagedSkillProposals({ gate: DEV_OPT_IN_GATE, qooqiHome })).toEqual([]);

    const verifyAfterDiscard = await Effect.runPromise(
      Effect.gen(function* () {
        const installer = yield* SkillsInstallerService;
        return yield* installer.verifyInstalledSkill(draft.skillId);
      }).pipe(Effect.provide(installerLayer)),
    );
    expect(verifyAfterDiscard.valid).toBe(true);
  });

  it("detects tampering on disk and rejects symlinked staging paths", async () => {
    const root = await makeTempDir("qooqi-tamper-");
    const qooqiHome = path.join(root, "home");
    const draft = draftSkillProposal({
      gate: DEV_OPT_IN_GATE,
      candidate: VALID_CANDIDATE,
      now: () => new Date(NOW),
    });

    const staged = await stageSkillProposalDraft({
      gate: DEV_OPT_IN_GATE,
      qooqiHome,
      draft,
    });

    // Tamper with staged SKILL.md directly on disk.
    await fs.writeFile(staged.skillFilePath, `${draft.markdown}\n- Tampered line.\n`, "utf8");
    await expectProposalErrorCode(
      () =>
        readStagedSkillProposal({
          gate: DEV_OPT_IN_GATE,
          qooqiHome,
          skillId: draft.skillId,
        }),
      "TAMPER_DETECTED",
    );

    // Reject symlinked staging root.
    if (supportsPosixPermissions()) {
      const realTarget = path.join(root, "real-target");
      const symlinkStaging = path.join(root, "symlink-staging");
      await fs.mkdir(realTarget, { mode: 0o700 });
      await fs.symlink(realTarget, symlinkStaging);

      await expectProposalErrorCode(
        () =>
          stageSkillProposalDraft({
            gate: DEV_OPT_IN_GATE,
            stagingRootDir: symlinkStaging,
            draft,
          }),
        "SYMLINK_REJECTED",
      );
    }

    // Standalone buildSkillProposalZipArchive produces a valid Wave 3 archive directly.
    const zipBytes = buildSkillProposalZipArchive({
      skillId: draft.skillId,
      markdown: draft.markdown,
    });
    const parsedZip = await validateSkillZipArchive(zipBytes);
    expect(parsedZip.sha256).toBe(draft.sha256);
  });
});
