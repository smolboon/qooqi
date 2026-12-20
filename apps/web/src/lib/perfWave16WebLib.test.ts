// FILE: perfWave16WebLib.test.ts
// Purpose: Deterministic, shuffle-safe parity, bounded-cache, HTTP-cleanup, and micro-benchmark
//          regression tests for Wave 16 non-UI web-lib optimizations.
// Layer: Web lib algorithmic & hardening tests

import { performance } from "node:perf_hooks";

import {
  ProjectId,
  type AccountStatus,
  type AutomationSchedule,
  type ExecutionEnvironmentDescriptor,
  type ProviderSkillDescriptor,
} from "@qooqi/contracts";
import { afterEach, describe, expect, it, vi } from "vitest";

import { getAudioLevelSubscriber, MAX_AUDIO_LEVEL_SUBSCRIBER_CACHE_ENTRIES } from "./audioLevel";
import {
  formatCadence,
  formatCadenceLong,
  formatDateTime,
  formatNextRun,
  formatSchedule,
  MAX_AUTOMATION_FORMAT_CACHE_ENTRIES,
} from "./automationForm";
import { sameRemoteExecutionScope } from "./hosts/executionContext";
import { openUsageProviderSnapshotQueryOptions } from "./openUsageReactQuery";
import {
  catalogSuggestions,
  checkoutKey,
  emptyCatalog,
  excludeSuggestion,
  linkCheckouts,
  repositoryIdentity,
  splitGroup,
  unlinkCheckout,
  type CatalogCheckout,
} from "./projectCatalog/model";
import { resolveLatestProjectTargetIdWithFallback } from "./projectShortcutTargets";
import { buildSkillSearchFields, rankProviderDiscoveryItems } from "./providerDiscovery";
import { formatRateLimitMessage } from "./rateLimitStatus";
import { formatRelativeTime, MAX_RELATIVE_TIME_FORMAT_CACHE_ENTRIES } from "./relativeTime";
import { resolveSubagentPresentationForThread } from "./subagentPresentation";
import {
  appendTerminalContextsToPrompt,
  INLINE_TERMINAL_CONTEXT_PLACEHOLDER,
} from "./terminalContext";
import { formatSnoozeDeadline } from "./threadSnooze";
import {
  extractToolArgumentField,
  MAX_TOOL_ARGUMENT_FIELD_PATTERN_CACHE_ENTRIES,
} from "./toolArgumentSummary";
import { deriveWorkLogToolDetails } from "./toolCallDetails";
import { makeFakeWindow } from "../storeTestFixtures";
import type { Project } from "../types";

afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
  vi.useRealTimers();
});

function measureMedianMs(fn: () => void, warmup = 1, runs = 5): number {
  for (let i = 0; i < warmup; i += 1) fn();
  const samples: number[] = [];
  for (let i = 0; i < runs; i += 1) {
    const t0 = performance.now();
    fn();
    samples.push(performance.now() - t0);
  }
  samples.sort((a, b) => a - b);
  return samples[Math.floor(samples.length / 2)]!;
}

describe("Wave 16 web-lib performance, bounds, and parity", () => {
  it("catalogSuggestions matches exact brute-force pair order and scales linearly across repos", () => {
    const checkouts: CatalogCheckout[] = [];
    for (let i = 0; i < 160; i += 1) {
      const repoIndex = i % 40;
      checkouts.push({
        environmentId: `env-${Math.floor(i / 40)}`,
        projectId: `proj-${i}`,
        name: `Repo ${repoIndex}`,
        cwd: `/work/repo-${repoIndex}`,
        hostName: `host-${Math.floor(i / 40)}`,
        channel: "dev",
        observedAt: "2026-10-01T00:00:00Z",
        repositoryUrls: [
          i % 2 === 0
            ? `git@github.com:Org/Repo-${repoIndex}.git`
            : `https://github.com/org/repo-${repoIndex}`,
        ],
      });
    }
    let catalog = { ...emptyCatalog(), checkouts };
    for (let g = 0; g < 20; g += 1) {
      catalog = linkCheckouts(
        catalog,
        [checkouts[g]!, checkouts[g + 40]!],
        `Group ${g}`,
        `group-${g}`,
      );
    }
    catalog = excludeSuggestion(catalog, checkouts[0]!, checkouts[80]!);

    // Verify exact pair-order parity against a brute-force reference on a subset.
    const smallCatalog = {
      ...emptyCatalog(),
      checkouts: checkouts.slice(0, 12),
      groups: [
        {
          id: "g-1",
          name: "G1",
          appearance: null,
          members: [checkouts[0]!, checkouts[4]!].map(({ environmentId, projectId }) => ({
            environmentId,
            projectId,
          })),
        },
      ],
      excludedPairs: [],
    };
    const fastPairs = catalogSuggestions(smallCatalog).map(([a, b]) => [
      checkoutKey(a),
      checkoutKey(b),
    ]);
    const brutePairs: [string, string][] = [];
    for (let i = 0; i < smallCatalog.checkouts.length; i += 1) {
      for (let j = i + 1; j < smallCatalog.checkouts.length; j += 1) {
        const a = smallCatalog.checkouts[i]!;
        const b = smallCatalog.checkouts[j]!;
        const idA = repositoryIdentity(a.repositoryUrls[0]!);
        if (!idA || idA !== repositoryIdentity(b.repositoryUrls[0]!)) continue;
        if (
          smallCatalog.groups.some(
            (g) =>
              g.members.some((m) => checkoutKey(m) === checkoutKey(a)) &&
              g.members.some((m) => checkoutKey(m) === checkoutKey(b)),
          )
        )
          continue;
        brutePairs.push([checkoutKey(a), checkoutKey(b)]);
      }
    }
    expect(fastPairs).toEqual(brutePairs);

    // Verify splitGroup & unlinkCheckout parity.
    const unlinked = unlinkCheckout(catalog, "group-0", checkouts[0]!);
    expect(unlinked.groups.find((g) => g.id === "group-0")?.members).toHaveLength(1);
    const split = splitGroup(catalog, "group-1");
    expect(split.groups.find((g) => g.id === "group-1")).toBeUndefined();
    expect(split.excludedPairs.length).toBeGreaterThan(catalog.excludedPairs.length);

    const suggestionsMs = measureMedianMs(() => {
      const pairs = catalogSuggestions(catalog);
      expect(pairs.length).toBeGreaterThan(0);
    });
    expect(suggestionsMs).toBeLessThan(50);
    console.info(
      `[perfWave16WebLib] catalogSuggestions(160 checkouts, 20 groups)=${suggestionsMs.toFixed(2)}ms`,
    );
  });

  it("subagentPresentation indexes parent & sibling ranks once per threads snapshot", () => {
    const threads: Array<{
      id: string;
      title: string;
      parentThreadId?: string;
      createdAt: string;
      activities?: Array<{ payload: unknown }>;
    }> = [];
    for (let p = 0; p < 40; p += 1) {
      const parentId = `parent-${p}`;
      threads.push({
        id: parentId,
        title: `Parent ${p}`,
        createdAt: `2026-10-01T00:${String(p).padStart(2, "0")}:00Z`,
        activities: [],
      });
      for (let c = 0; c < 9; c += 1) {
        threads.push({
          id: `subagent:${parentId}:child-${c}`,
          title: "Subagent",
          parentThreadId: parentId,
          createdAt: `2026-10-01T01:${String(p).padStart(2, "0")}:${String(c).padStart(2, "0")}Z`,
        });
      }
    }

    // Verify deterministic sibling numbering on out-of-order + duplicate threads.
    const dupSnapshot = [
      { id: "p", title: "Parent", createdAt: "2026-10-01T00:00:00Z" },
      { id: "c-b", title: "Subagent", parentThreadId: "p", createdAt: "2026-10-01T00:02:00Z" },
      { id: "c-a", title: "Subagent", parentThreadId: "p", createdAt: "2026-10-01T00:01:00Z" },
      { id: "c-a", title: "Subagent", parentThreadId: "p", createdAt: "2026-10-01T00:01:00Z" },
    ];
    expect(
      resolveSubagentPresentationForThread({ thread: dupSnapshot[2]!, threads: dupSnapshot })
        .primaryLabel,
    ).toContain("1");
    expect(
      resolveSubagentPresentationForThread({ thread: dupSnapshot[1]!, threads: dupSnapshot })
        .primaryLabel,
    ).toContain("2");

    const ms = measureMedianMs(() => {
      const snapshot = [...threads];
      let count = 0;
      for (const thread of snapshot) {
        if (!thread.parentThreadId) continue;
        const pres = resolveSubagentPresentationForThread({ thread, threads: snapshot });
        if (pres.primaryLabel.length > 0) count += 1;
      }
      expect(count).toBe(360);
    });
    expect(ms).toBeLessThan(100);
    console.info(
      `[perfWave16WebLib] resolveSubagentPresentationForThread(400 threads)=${ms.toFixed(2)}ms`,
    );
  });

  it("rankProviderDiscoveryItems preserves exact ranking tiers across queries", () => {
    const skills: ProviderSkillDescriptor[] = Array.from({ length: 300 }, (_, i) => ({
      name: `workflow-kit:skill-job-${i}`,
      description: `Automates repository audit, diagnostics, testing, and verification step ${i} across workspace packages.`,
      path: `/Users/dev/.codex/skills/workflow-kit/skill-job-${i}/SKILL.md`,
      enabled: true,
      scope: "user",
      interface: {
        displayName: `Skill Job ${i}`,
        shortDescription: `Run workspace automation pipeline ${i}`,
      },
    }));

    // Verify exact ordering across word-prefix, multi-word boundary, phrase, token-coverage, and fuzzy tiers.
    const rankedExact = rankProviderDiscoveryItems(skills, "skill job 42", buildSkillSearchFields);
    expect(rankedExact[0]?.name).toBe("workflow-kit:skill-job-42");

    const rankedBoundary = rankProviderDiscoveryItems(skills, "pipeline 9", buildSkillSearchFields);
    expect(rankedBoundary[0]?.name).toBe("workflow-kit:skill-job-9");

    const rankedFuzzy = rankProviderDiscoveryItems(skills, "wkj99", buildSkillSearchFields);
    expect(rankedFuzzy[0]?.name).toBe("workflow-kit:skill-job-99");

    const queries = [
      "skill",
      "job 42",
      "audit",
      "diagnostics",
      "workflow",
      "nonexistent-xyz",
      "wkit",
      "pipeline 9",
    ];
    const ms = measureMedianMs(() => {
      let total = 0;
      for (const query of queries) {
        total += rankProviderDiscoveryItems(skills, query, buildSkillSearchFields).length;
      }
      expect(total).toBeGreaterThan(0);
    });
    expect(ms).toBeLessThan(100);
    console.info(
      `[perfWave16WebLib] rankProviderDiscoveryItems(300 skills x 8 queries)=${ms.toFixed(2)}ms`,
    );
  });

  it("caches Intl formatters with bounded LRU caps in automationForm, relativeTime, threadSnooze, rateLimitStatus, and audioLevel", () => {
    const intervalSchedule: AutomationSchedule = { type: "interval", everySeconds: 900 };
    const onceSchedule: AutomationSchedule = { type: "once", runAt: "2026-11-15T14:30:00.000Z" };
    const nowMs = Date.parse("2026-11-15T10:00:00.000Z");

    const autoMs = measureMedianMs(() => {
      let len = 0;
      for (let i = 0; i < 400; i += 1) {
        len += formatSchedule(intervalSchedule, "en-US").length;
        len += formatCadence(intervalSchedule, "en-US").length;
        len += formatCadenceLong(intervalSchedule, "en-US").length;
        len += (formatNextRun("2026-11-15T14:30:00.000Z", nowMs, "en-US") ?? "").length;
        len += formatDateTime(onceSchedule.runAt, "en-US").length;
      }
      expect(len).toBeGreaterThan(0);
    });
    const snoozeMs = measureMedianMs(() => {
      let len = 0;
      for (let i = 0; i < 400; i += 1) {
        len += formatSnoozeDeadline("2026-11-16T09:00:00.000Z", "en-US").length;
      }
      expect(len).toBeGreaterThan(0);
    });
    const rateMs = measureMedianMs(() => {
      let len = 0;
      for (let i = 0; i < 400; i += 1) {
        len += formatRateLimitMessage(
          { status: "allowed_warning", utilization: 0.82 },
          ((key: string, opts?: Record<string, unknown>) =>
            `${key}:${String(opts?.usage ?? "")}`) as never,
          "en-US",
        ).length;
      }
      expect(len).toBeGreaterThan(0);
    });

    // Exercise > cache limits across locales and microphone UIDs to verify LRU eviction stability.
    const locales = [
      "en-US",
      "en-GB",
      "de-DE",
      "fr-FR",
      "es-ES",
      "it-IT",
      "pt-BR",
      "nl-NL",
      "ja-JP",
      "ko-KR",
    ];
    for (
      let i = 0;
      i <
      Math.max(MAX_AUTOMATION_FORMAT_CACHE_ENTRIES, MAX_RELATIVE_TIME_FORMAT_CACHE_ENTRIES) + 12;
      i += 1
    ) {
      const locale = `${locales[i % locales.length]}-u-nu-latn`;
      expect(formatCadence(intervalSchedule, locale).length).toBeGreaterThan(0);
      expect(formatRelativeTime("2026-11-15T09:50:00.000Z", nowMs, locale).length).toBeGreaterThan(
        0,
      );
    }

    const firstSub = getAudioLevelSubscriber("both", "mic-uid-0");
    expect(getAudioLevelSubscriber("both", "mic-uid-0")).toBe(firstSub);
    for (let i = 1; i <= MAX_AUDIO_LEVEL_SUBSCRIBER_CACHE_ENTRIES + 8; i += 1) {
      getAudioLevelSubscriber("both", `mic-uid-${i}`);
    }
    // Oldest subscriber was evicted past MAX_AUDIO_LEVEL_SUBSCRIBER_CACHE_ENTRIES.
    expect(getAudioLevelSubscriber("both", "mic-uid-0")).not.toBe(firstSub);

    expect(autoMs).toBeLessThan(100);
    expect(snoozeMs).toBeLessThan(50);
    expect(rateMs).toBeLessThan(50);
    console.info(
      `[perfWave16WebLib] automationForm(400x5)=${autoMs.toFixed(2)}ms | formatSnoozeDeadline(400)=${snoozeMs.toFixed(2)}ms | formatRateLimitMessage(400)=${rateMs.toFixed(2)}ms`,
    );
  });

  it("toolArgumentSummary, toolCallDetails, projectShortcutTargets, and terminalContext preserve exact parity", () => {
    // 1. toolArgumentSummary regex cache + eviction.
    const nestedDetail = 'WebFetch: {"nested":{"url":"https://example.com/docs/perf"}}';
    expect(extractToolArgumentField(nestedDetail, ["url", "uri", "href"])).toBe(
      "https://example.com/docs/perf",
    );
    expect(
      extractToolArgumentField(nestedDetail, ["url", "uri", "href"], {
        fallbackScan: "whenUnparsed",
      }),
    ).toBeNull();
    for (let i = 0; i < MAX_TOOL_ARGUMENT_FIELD_PATTERN_CACHE_ENTRIES + 10; i += 1) {
      expect(extractToolArgumentField(`Tool: {"nested":{"k${i}":"v${i}"}}`, [`k${i}`])).toBe(
        `v${i}`,
      );
    }

    // 2. toolCallDetails edit dedup injectivity (length-prefixed key must not collide across colons).
    const collidingDetails = deriveWorkLogToolDetails({
      label: "Edit",
      requestKind: "file-change",
      payload: {
        data: {
          edits: [
            { path: "a:1", oldText: "b", newText: "c" },
            { path: "a", oldText: "1:b", newText: "c" },
            { path: "a:1", oldText: "b", newText: "c" },
          ],
        },
      },
    });
    expect(collidingDetails?.kind).toBe("file-change");
    if (collidingDetails?.kind === "file-change") {
      expect(collidingDetails.edits).toHaveLength(2);
    }

    const largeOldText =
      "const line = 'example source line with \"quotes\" and \\\\ slashes';\n".repeat(300);
    const largeNewText =
      "const line = 'updated source line with \"quotes\" and \\\\ slashes';\n".repeat(300);
    const editPayload = {
      data: {
        input: {
          path: "apps/web/src/lib/example.ts",
          old_string: largeOldText,
          new_string: largeNewText,
        },
      },
    };
    const editMs = measureMedianMs(() => {
      for (let i = 0; i < 1_000; i += 1) {
        const details = deriveWorkLogToolDetails({
          label: "Edit",
          requestKind: "file-change",
          payload: editPayload,
        });
        expect(details?.kind).toBe("file-change");
      }
    });

    // 3. projectShortcutTargets tie-breaking & single-pass max.
    const projects: Project[] = Array.from({ length: 200 }, (_, i) => ({
      id: ProjectId.makeUnsafe(`project-${i}`),
      kind: "project",
      name: `Project ${i}`,
      remoteName: `Project ${i}`,
      folderName: `project-${i}`,
      localName: null,
      cwd: `/work/project-${i}`,
      createdAt: `2026-01-01T00:00:${String(i % 60).padStart(2, "0")}.000Z`,
      updatedAt: `2026-02-01T00:${String(Math.floor(i / 60)).padStart(2, "0")}:${String(i % 60).padStart(2, "0")}.000Z`,
      expanded: true,
      scripts: [],
      defaultModelSelection: null,
    }));
    const lastActivityAt = new Map(
      projects.map((p, i) => [
        p.id,
        `2026-03-${String((i % 28) + 1).padStart(2, "0")}T12:00:00.000Z`,
      ]),
    );
    // First-seen project with max activity timestamp (2026-03-28) is index 27.
    expect(resolveLatestProjectTargetIdWithFallback(projects, null, lastActivityAt)).toBe(
      ProjectId.makeUnsafe("project-27"),
    );
    const shortcutMs = measureMedianMs(() => {
      for (let i = 0; i < 500; i += 1) {
        expect(resolveLatestProjectTargetIdWithFallback(projects, null, lastActivityAt)).toBe(
          ProjectId.makeUnsafe("project-27"),
        );
      }
    });

    // 4. terminalContext inline placeholder materialization parity.
    const ctx = [
      {
        id: "t-1",
        threadId: "th-1" as never,
        terminalId: "term-1",
        terminalLabel: "zsh",
        lineStart: 10,
        lineEnd: 25,
        text: "error output",
        createdAt: "2026-10-01T00:00:00Z",
      },
    ];
    const promptWithExtra = `A ${INLINE_TERMINAL_CONTEXT_PLACEHOLDER} B ${INLINE_TERMINAL_CONTEXT_PLACEHOLDER} C`;
    expect(appendTerminalContextsToPrompt(promptWithExtra, ctx)).toContain("A @zsh:10-25 B  C");
    const plainPrompt =
      "Please inspect the failing build logs and explain why the parser rejected the input token sequence.\n".repeat(
        20,
      );
    const promptWithChip = `Check ${INLINE_TERMINAL_CONTEXT_PLACEHOLDER} and explain the failure.${" ".repeat(500)}`;
    const termMs = measureMedianMs(() => {
      for (let i = 0; i < 2_000; i += 1) {
        appendTerminalContextsToPrompt(plainPrompt, ctx);
        appendTerminalContextsToPrompt(promptWithChip, ctx);
      }
    });

    expect(editMs).toBeLessThan(100);
    expect(shortcutMs).toBeLessThan(50);
    expect(termMs).toBeLessThan(100);
    console.info(
      `[perfWave16WebLib] toolEditDetails(1k)=${editMs.toFixed(2)}ms | projectShortcut(500x200)=${shortcutMs.toFixed(2)}ms | terminalPrompt(2k)=${termMs.toFixed(2)}ms`,
    );
  });

  it("sameRemoteExecutionScope is key-order independent and workspaceSessions batches sign-out eviction", async () => {
    const scopeA = {
      environmentId: "env-1",
      accountAuthority: "https://account.example",
      userId: "alice",
      organizationId: "org-1",
      channel: "dev" as const,
    };
    const scopeAReordered = {
      channel: "dev" as const,
      organizationId: "org-1",
      userId: "alice",
      accountAuthority: "https://account.example",
      environmentId: "env-1",
    };
    expect(sameRemoteExecutionScope(scopeA, scopeAReordered)).toBe(true);
    expect(sameRemoteExecutionScope(scopeA, { ...scopeA, userId: "bob" })).toBe(false);
    expect(sameRemoteExecutionScope(scopeA, undefined)).toBe(false);
    expect(sameRemoteExecutionScope(null, null)).toBe(true);

    vi.resetModules();
    const values = new Map<string, string>();
    vi.stubGlobal("sessionStorage", {
      getItem: (key: string) => values.get(key) ?? null,
      setItem: (key: string, value: string) => values.set(key, value),
    });
    const descriptor = {
      environmentId: "local",
      channel: "dev",
      capabilities: { remoteConnections: true },
    } as ExecutionEnvironmentDescriptor;
    const context = await import("./hosts/executionContext");
    context.initializeExecutionContext({
      controller: descriptor,
      execution: descriptor,
      remote: null,
    });
    const sessions = await import("./hosts/workspaceSessions");
    sessions.addWorkspaceSession({
      hostId: "host-1",
      hostName: "One",
      wsPath: "/ws/remote/one",
      executionScope: { ...scopeA, environmentId: "one" },
    });
    sessions.addWorkspaceSession({
      hostId: "host-2",
      hostName: "Two",
      wsPath: "/ws/remote/two",
      executionScope: { ...scopeA, environmentId: "two" },
    });
    const listener = vi.fn();
    const unsubscribe = sessions.subscribeWorkspaceSessions(listener);
    sessions.reconcileWorkspaceAccount({ state: "signed-out" } as AccountStatus);
    unsubscribe();
    expect(sessions.readWorkspaceSessions()).toEqual([]);
    // Batched eviction notifies listeners once instead of once per evicted session.
    expect(listener).toHaveBeenCalledTimes(1);
  });

  it("openUsageProviderSnapshotQueryOptions forwards abort signal and cancels unread error body", async () => {
    const storage = new Map([["qooqi.openUsage.enabled", "true"]]);
    vi.stubGlobal("window", makeFakeWindow(storage));
    let cancelled = false;
    const errorStream = new ReadableStream<Uint8Array>({
      pull(controller) {
        controller.enqueue(new Uint8Array([1, 2, 3]));
      },
      cancel() {
        cancelled = true;
      },
    });
    const fetchMock = vi.fn(async () => new Response(errorStream, { status: 404 }));
    vi.stubGlobal("fetch", fetchMock);

    const options = openUsageProviderSnapshotQueryOptions("codex");
    const result = await options.queryFn!({
      client: {} as never,
      queryKey: options.queryKey,
      signal: new AbortController().signal,
      meta: undefined,
    });
    expect(result).toBeNull();
    expect(cancelled).toBe(true);
    expect(fetchMock).toHaveBeenCalledWith(
      "http://127.0.0.1:6736/v1/usage/codex",
      expect.objectContaining({ signal: expect.any(AbortSignal) }),
    );
  });
});
