// FILE: webLibPerf.benchmark.test.ts
// Purpose: Parity regression guards and opt-in microbenchmarks for pure non-UI web data helpers.
// Layer: Web lib algorithmic tests & benchmarks

import { performance } from "node:perf_hooks";

import type { ProviderMentionReference, ProviderSkillReference } from "@qooqi/contracts";
import { describe, expect, it } from "vitest";

import {
  parseChatAutomationIntent,
  parseChatAutomationInvocation,
  parsePlainChatAutomationInvocation,
} from "./automationIntent";
import {
  filterPromptProviderMentionReferences,
  filterPromptSkillReferences,
  promptIncludesSkillMention,
  providerMentionMatchesToken,
} from "./composerMentions";
import { fileDiffStatsByPath, resolveDiffEntryByPath, type FileDiffStat } from "./diffTheme";
import { repairMarkdownTableDelimiters } from "./markdownTableRepair";

function measureSync(label: string, iterations: number, fn: () => void): number {
  const warmup = Math.min(200, Math.max(10, Math.floor(iterations / 10)));
  for (let i = 0; i < warmup; i += 1) {
    fn();
  }
  const start = performance.now();
  for (let i = 0; i < iterations; i += 1) {
    fn();
  }
  const elapsedMs = performance.now() - start;
  const usPerOp = (elapsedMs / iterations) * 1000;
  const opsPerSec = Math.round((iterations / elapsedMs) * 1000);
  console.log(
    `[WEB-BENCH] ${label.padEnd(46)} ${elapsedMs.toFixed(2).padStart(8)} ms  (${usPerOp.toFixed(2).padStart(8)} us/op, ${opsPerSec.toLocaleString().padStart(10)} ops/s)`,
  );
  return elapsedMs;
}

function buildLargeSkillsList(count: number): ProviderSkillReference[] {
  return Array.from({ length: count }, (_, index) => ({
    name: `workspace-skill-${index}`,
    path: `/skills/workspace-skill-${index}/SKILL.md`,
  }));
}

function buildLargeMentionsList(count: number): ProviderMentionReference[] {
  return Array.from({ length: count }, (_, index) => ({
    name: index % 3 === 0 ? `Plugin ${index}` : `service-${index}.ts`,
    path:
      index % 3 === 0
        ? `plugin://plugin-${index}@qooqi-curated`
        : index % 3 === 1
          ? `connector://connector_${index}`
          : `apps/web/src/services/service-${index}.ts`,
  }));
}

function buildLargeMarkdownDocument(tableRows: number): string {
  const lines: string[] = [
    "# Performance Report",
    "",
    "Here is prose with a bitwise `a | b` expression and a normal dash - no table here.",
    "",
    "```ts",
    "| fake | header | inside | fence |",
    "|---|",
    "const mask = FLAG_A | FLAG_B;",
    "```",
    "",
    "| Metric | Baseline | Optimized | Speedup | Notes |",
    "|---|---:|--:|",
  ];
  for (let i = 0; i < tableRows; i += 1) {
    lines.push(
      `| Operation \\| #${i} | ${(12.5 + i * 0.1).toFixed(1)} ms | ${(1.8 + i * 0.02).toFixed(1)} ms | 6.9x | Row ${i} detail with pipe \\| escaped |`,
    );
  }
  lines.push(
    "",
    "## Secondary Summary",
    "",
    "| Stage | Status |",
    "| --- | --- |",
    "| lint | pass |",
    "| typecheck | pass |",
  );
  return lines.join("\n");
}

function buildLargeUnifiedPatch(fileCount: number, linesPerFile: number): string {
  const chunks: string[] = [];
  for (let fileIndex = 0; fileIndex < fileCount; fileIndex += 1) {
    const filePath = `apps/web/src/features/module-${fileIndex}/handler-${fileIndex}.ts`;
    const body: string[] = [
      `diff --git a/${filePath} b/${filePath}`,
      `index 1111111..2222222 100644`,
      `--- a/${filePath}`,
      `+++ b/${filePath}`,
      `@@ -1,${linesPerFile} +1,${linesPerFile + 2} @@`,
    ];
    for (let lineIndex = 0; lineIndex < linesPerFile; lineIndex += 1) {
      if (lineIndex % 5 === 0) {
        body.push(`-const oldValue_${lineIndex} = compute(${lineIndex});`);
        body.push(`+const newValue_${lineIndex} = computeFast(${lineIndex});`);
      } else {
        body.push(` const contextLine_${lineIndex} = keep(${lineIndex});`);
      }
    }
    body.push("+const extraAddedLineA = true;");
    body.push("+const extraAddedLineB = false;");
    chunks.push(body.join("\n"));
  }
  return `${chunks.join("\n")}\n`;
}

describe("web lib pure algorithmic parity", () => {
  it("preserves exact skill & mention reference matching edge cases", () => {
    const skills: ProviderSkillReference[] = [
      { name: "c++", path: "/skills/cpp/SKILL.md" },
      { name: "foo.bar", path: "/skills/foobar/SKILL.md" },
      { name: "foo", path: "/skills/foo/SKILL.md" },
      { name: "my skill", path: "/skills/my-skill/SKILL.md" },
      { name: "café", path: "/skills/cafe/SKILL.md" },
      { name: "check-code", path: "/skills/check-code/SKILL.md" },
    ];

    expect(
      filterPromptSkillReferences(
        "Run /C++ and $FOO.BAR and $my skill and /CAFÉ please, not /foobar or x$foo",
        skills,
        "codex",
      ),
    ).toEqual([skills[0], skills[1], skills[3], skills[4]]);

    expect(promptIncludesSkillMention("Use /foo", "foo", "codex")).toBe(true);
    expect(promptIncludesSkillMention("Use /foobar", "foo", "codex")).toBe(false);
    expect(promptIncludesSkillMention("Use x/foo", "foo", "codex")).toBe(false);
    expect(promptIncludesSkillMention("Use /skill:FOO", "foo", "pi")).toBe(true);
    expect(promptIncludesSkillMention("Use /foo", "foo", "pi")).toBe(false);
    expect(promptIncludesSkillMention("Use $foo", "foo", "pi")).toBe(false);
    expect(promptIncludesSkillMention("Tab\t$CHECK-CODE\nnext", "check-code", "claude")).toBe(true);

    const mentions: ProviderMentionReference[] = [
      { name: "Linear Plugin", path: "plugin://linear@openai-curated" },
      { name: "Linear Duplicate", path: "plugin://linear@openai-curated" },
      { name: "Google Drive", path: "plugin://google-drive@openai-curated" },
      { name: "notes.md", path: "docs/notes.md" },
    ];
    expect(
      filterPromptProviderMentionReferences(
        'Check @LINEAR and @"Google Drive" and @docs/notes.md',
        mentions,
      ),
    ).toEqual([mentions[0], mentions[2], mentions[3]]);
    expect(providerMentionMatchesToken(mentions[0]!, "linear@openai-curated")).toBe(true);
    expect(providerMentionMatchesToken(mentions[0]!, "linear")).toBe(true);
    expect(providerMentionMatchesToken(mentions[0]!, "  ")).toBe(false);
  });

  it("preserves exact automation intent parsing across schedule and language variants", () => {
    const nowIso = "2026-10-01T12:00:00.000Z";
    const interval = parseChatAutomationIntent(
      "/automation check CI status every 15 minutes for 4 runs until green in a new worktree",
      { nowIso },
    );
    expect(interval).toMatchObject({
      schedule: { type: "interval", everySeconds: 900 },
      maxIterations: 4,
      executionScope: "worktree",
      completionPolicy: { type: "ai-evaluated", stopWhen: "green" },
    });

    const once = parseChatAutomationInvocation("in 10 minutes remind me to review PR", { nowIso });
    expect(once?.schedule).toEqual({ type: "once", runAt: "2026-10-01T12:10:00.000Z" });

    const weekly = parseChatAutomationInvocation("ogni lunedi alle 9:30 controlla i log", {
      nowIso,
    });
    expect(weekly?.schedule).toEqual({ type: "weekly", dayOfWeek: 1, timeOfDay: "09:30" });

    const weekdays = parseChatAutomationInvocation("weekdays at 8am check builds", { nowIso });
    expect(weekdays?.schedule).toEqual({ type: "weekdays", timeOfDay: "08:00" });

    const daily = parseChatAutomationInvocation("daily at 7:45pm summarize PRs", { nowIso });
    expect(daily?.schedule).toEqual({ type: "daily", timeOfDay: "19:45" });

    const cron = parseChatAutomationInvocation("cron */15 * * * * check deployments", { nowIso });
    expect(cron?.schedule.type).toBe("cron");
    if (cron?.schedule.type === "cron") {
      expect(cron.schedule.expression).toBe("*/15 * * * *");
    }

    expect(parsePlainChatAutomationInvocation("what runs every 5 minutes?", { nowIso })).toBeNull();
    expect(
      parsePlainChatAutomationInvocation("every hour check deployment health", { nowIso })
        ?.schedule,
    ).toEqual({ type: "interval", everySeconds: 3600 });
  });

  it("preserves exact markdown table delimiter repair edge cases", () => {
    const crlfSource = "| a | b | c |\r\n|---|\r\n| 1 | 2 | 3 |";
    expect(repairMarkdownTableDelimiters(crlfSource)).toBe(
      "| a | b | c |\r\n| --- | --- | --- |\n| 1 | 2 | 3 |",
    );

    const noLeadingPipes = "a | b | c\n:--|--:\n1 | 2 | 3";
    expect(repairMarkdownTableDelimiters(noLeadingPipes)).toBe(
      "a | b | c\n| :-- | --: | --- |\n1 | 2 | 3",
    );

    const tildeFence = "~~~\n| a | b |\n|---|\n~~~\n\n| x | y |\n|---|";
    expect(repairMarkdownTableDelimiters(tildeFence)).toBe(
      "~~~\n| a | b |\n|---|\n~~~\n\n| x | y |\n| --- | --- |",
    );

    const unchanged = buildLargeMarkdownDocument(5).replace(
      "|---|---:|--:|",
      "|---|---|---|---|---|",
    );
    expect(repairMarkdownTableDelimiters(unchanged)).toBe(unchanged);
  });

  it("preserves exact unified diff stats and path resolution edge cases", () => {
    const crlfPatch = [
      "diff --git a/src/a.ts b/src/a.ts",
      "--- a/src/a.ts",
      "+++ b/src/a.ts",
      "@@ -1,3 +1,4 @@",
      " keep",
      "-old",
      "+new1",
      "+new2",
      "",
      "diff --git a/README.md b/README.md",
      "--- a/README.md",
      "+++ b/README.md",
      "@@ -1,2 +1,2 @@",
      "--- looks like header",
      "+diff --git a/x b/x",
      " done",
    ].join("\r\n");

    const stats = fileDiffStatsByPath(crlfPatch);
    expect(stats.get("src/a.ts")).toEqual({ additions: 2, deletions: 1 });
    expect(stats.get("README.md")).toEqual({ additions: 1, deletions: 1 });

    const map = new Map<string, FileDiffStat>([
      ["apps/web/src/lib/diffTheme.ts", { additions: 5, deletions: 2 }],
      ["apps/server/src/index.ts", { additions: 1, deletions: 0 }],
      ["apps/web/src/index.ts", { additions: 3, deletions: 1 }],
    ]);
    expect(resolveDiffEntryByPath(map, "C:\\repo\\apps\\web\\src\\lib\\diffTheme.ts")).toEqual({
      additions: 5,
      deletions: 2,
    });
    expect(resolveDiffEntryByPath(map, "./apps/web/src//lib/diffTheme.ts")).toEqual({
      additions: 5,
      deletions: 2,
    });
    // Ambiguous basename across two files returns undefined.
    expect(resolveDiffEntryByPath(map, "index.ts")).toBeUndefined();
  });

  it.skipIf(!process.env.QOOQI_WEB_LIB_BENCHMARK)(
    "benchmarks hot pure non-UI web lib helpers",
    () => {
      const skills = buildLargeSkillsList(120);
      const skillPrompt =
        "Please apply /workspace-skill-12 and $workspace-skill-87 across the repository, then verify /workspace-skill-119 after refactoring all modules.";
      let sink = 0;
      const skillMs = measureSync("composerMentions.filterPromptSkillReferences", 2_000, () => {
        sink += filterPromptSkillReferences(skillPrompt, skills, "codex").length;
      });

      const mentions = buildLargeMentionsList(80);
      const mentionPrompt =
        'Inspect @plugin-9, @"Plugin 42", @apps/web/src/services/service-71.ts and @connector://connector_31 before patching.';
      const mentionMs = measureSync("composerMentions.filterPromptProviderMentions", 5_000, () => {
        sink += filterPromptProviderMentionReferences(mentionPrompt, mentions).length;
      });

      const intentPrompts = [
        "/automation check CI every 15 minutes for 4 runs until green in a new worktree",
        "check deployment status every monday at 9:30am",
        "remind me daily at 08:00 to review open PRs",
        "ogni giorno lavorativo alle 9 controlla lo stato del cluster",
        "what does every 10 minutes mean in cron syntax?",
        "refactor the websocket reconnect loop to use exponential backoff",
      ];
      const nowIso = "2026-10-01T12:00:00.000Z";
      const intentMs = measureSync("automationIntent.parseInvocations (6 prompts)", 2_000, () => {
        for (const prompt of intentPrompts) {
          const parsed =
            parseChatAutomationIntent(prompt, { nowIso }) ??
            parsePlainChatAutomationInvocation(prompt, { nowIso });
          if (parsed) sink += 1;
        }
      });

      const markdownDoc = buildLargeMarkdownDocument(300);
      const markdownMs = measureSync("markdownTableRepair (300-row table)", 1_000, () => {
        sink += repairMarkdownTableDelimiters(markdownDoc).length;
      });

      const largePatch = buildLargeUnifiedPatch(50, 200);
      const diffStatsMs = measureSync("diffTheme.fileDiffStatsByPath (10k lines)", 500, () => {
        sink += fileDiffStatsByPath(largePatch).size;
      });

      const diffEntries = new Map<string, FileDiffStat>();
      for (let i = 0; i < 200; i += 1) {
        diffEntries.set(`apps/web/src/features/mod-${i}/file-${i}.ts`, {
          additions: i,
          deletions: i % 7,
        });
      }
      const lookupPaths = [
        "/Users/dev/qooqi/apps/web/src/features/mod-175/file-175.ts",
        "C:\\dev\\qooqi\\apps\\web\\src\\features\\mod-42\\file-42.ts",
        "/Users/dev/qooqi/apps/web/src/features/missing/nope.ts",
      ];
      const diffLookupMs = measureSync("diffTheme.resolveDiffEntryByPath (200 map)", 3_000, () => {
        for (const target of lookupPaths) {
          if (resolveDiffEntryByPath(diffEntries, target)) sink += 1;
        }
      });

      expect(sink).toBeGreaterThan(0);
      expect(
        skillMs + mentionMs + intentMs + markdownMs + diffStatsMs + diffLookupMs,
      ).toBeGreaterThan(0);
    },
  );
});
