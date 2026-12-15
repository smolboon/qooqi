// FILE: perfWave8Web.test.ts
// Purpose: Deterministic, shuffled-safe equivalence tests and micro-benchmarks for Wave 8 pure web store/lib optimizations.
// Layer: Web store & lib algorithmic tests

import { performance } from "node:perf_hooks";

import {
  EventId,
  MessageId,
  ProjectId,
  ThreadId,
  TurnId,
  type OrchestrationReadModel,
  type OrchestrationShellSnapshot,
} from "@qooqi/contracts";
import { collectSubagentDescendants } from "@qooqi/shared/threadHierarchy";
import { afterEach, describe, expect, it, vi } from "vitest";

import { applyOrchestrationEventsHotPath } from "../storeEventReducer";
import { createThreadActivityAccumulator } from "../storeNormalization";
import { syncServerReadModel, syncServerShellSnapshot } from "../storeProjection";
import {
  collectSnoozedThreadIds,
  createAccountRateLimitThreadsSelector,
  createLastActivityTimestampSelector,
  createProjectLastActivityAtSelector,
  createSidechatSummariesForSourceSelector,
  createSidebarDisplayThreadsSelector,
  createThreadShellSettingsSelector,
} from "../storeSelectors";
import {
  makeActivity,
  makeDomainEvent,
  makeReadModelProject,
  makeReadModelThread,
  makeShellSnapshot,
  makeState,
  makeThread,
} from "../storeTestFixtures";
import type { AppState } from "../storeState";
import { getThreadFromState } from "../threadDerivation";
import type { ChatMessage, SidebarThreadSummary } from "../types";
import { deriveTimelineEntries, deriveWorkLogEntries } from "../workLog";
import { withNativeMenuIcons } from "./nativeMenuIcons";

const PROJECT_ID = ProjectId.makeUnsafe("project-1");

function makeBlankState(): AppState {
  const seed = makeState(makeThread({ id: ThreadId.makeUnsafe("seed") }));
  return {
    ...seed,
    threadIds: [],
    threadShellById: {},
    threadSessionById: {},
    threadTurnStateById: {},
    messageIdsByThreadId: {},
    messageByThreadId: {},
    activityIdsByThreadId: {},
    activityByThreadId: {},
    proposedPlanIdsByThreadId: {},
    proposedPlanByThreadId: {},
    turnDiffIdsByThreadId: {},
    turnDiffSummaryByThreadId: {},
    sidebarThreadSummaryById: {},
    threadsHydrated: false,
  };
}

function makeBulkReadModel(threadCount: number, snapshotSequence = 10): OrchestrationReadModel {
  const project = makeReadModelProject({ id: PROJECT_ID });
  const threads = Array.from({ length: threadCount }, (_, index) =>
    makeReadModelThread({
      id: ThreadId.makeUnsafe(`thread-${index}`),
      projectId: project.id,
      title: `Thread ${index}`,
      updatedAt: `2026-02-13T00:${String(Math.floor(index / 60) % 60).padStart(2, "0")}:${String(index % 60).padStart(2, "0")}.000Z`,
      messages: [
        {
          id: MessageId.makeUnsafe(`msg-${index}-0`),
          role: "user",
          text: `hello ${index}`,
          turnId: TurnId.makeUnsafe(`turn-${index}`),
          streaming: false,
          source: "native",
          createdAt: "2026-02-13T00:00:00.000Z",
          updatedAt: "2026-02-13T00:00:00.000Z",
        },
      ],
      activities: [
        makeActivity({
          id: `act-${index}-0`,
          kind: "tool.started",
          turnId: `turn-${index}`,
        }),
      ],
    }),
  );
  return {
    snapshotSequence,
    updatedAt: "2026-02-27T00:00:00.000Z",
    spaces: [],
    projects: [project],
    threads,
  };
}

describe("Wave 8 web store & lib optimizations", () => {
  afterEach(() => {
    vi.restoreAllMocks();
    vi.unstubAllGlobals();
  });

  it("syncServerReadModel batch-writes threads with exact parity and reference preservation", () => {
    const readModel = makeBulkReadModel(200, 10);
    const hydrated = syncServerReadModel(makeBlankState(), readModel);
    expect(hydrated.threadsHydrated).toBe(true);
    expect(hydrated.threadIds).toHaveLength(200);
    expect(hydrated.threadDetailSyncById?.[ThreadId.makeUnsafe("thread-0")]).toBe("synced");
    expect(hydrated.threadDetailSyncById?.[ThreadId.makeUnsafe("thread-199")]).toBe("synced");

    const sampleThread = getThreadFromState(hydrated, ThreadId.makeUnsafe("thread-42"));
    expect(sampleThread?.title).toBe("Thread 42");
    expect(sampleThread?.messages).toHaveLength(1);
    expect(sampleThread?.activities).toHaveLength(1);

    // Identical resync at the same sequence preserves exact AppState reference.
    const resyncedSameSeq = syncServerReadModel(hydrated, readModel);
    expect(resyncedSameSeq).toBe(hydrated);

    // Partial update to one thread preserves untouched thread slices by reference.
    const targetId = ThreadId.makeUnsafe("thread-7");
    const untouchedId = ThreadId.makeUnsafe("thread-8");
    const targetThread = readModel.threads[7]!;
    const modifiedReadModel: OrchestrationReadModel = {
      ...readModel,
      snapshotSequence: 11,
      threads: readModel.threads.with(7, { ...targetThread, title: "Updated Thread 7" }),
    };
    const updated = syncServerReadModel(hydrated, modifiedReadModel);
    expect(updated.threadShellById?.[targetId]?.title).toBe("Updated Thread 7");
    expect(updated.threadShellById?.[untouchedId]).toBe(hydrated.threadShellById?.[untouchedId]);
    expect(updated.messageIdsByThreadId).toBe(hydrated.messageIdsByThreadId);
    expect(updated.messageByThreadId).toBe(hydrated.messageByThreadId);
    expect(updated.activityIdsByThreadId).toBe(hydrated.activityIdsByThreadId);
    expect(updated.activityByThreadId).toBe(hydrated.activityByThreadId);
  });

  it("syncServerShellSnapshot preserves AppState identity on identical same-sequence replay", () => {
    const shellSnapshot: OrchestrationShellSnapshot = makeShellSnapshot({
      id: ThreadId.makeUnsafe("thread-1"),
      projectId: PROJECT_ID,
      title: "Shell Thread",
      modelSelection: { provider: "codex", model: "gpt-5-codex" },
      runtimeMode: "full-access",
      interactionMode: "default",
      branch: null,
      worktreePath: null,
      createdAt: "2026-02-27T00:00:00.000Z",
      updatedAt: "2026-02-27T00:01:00.000Z",
      archivedAt: null,
      latestTurn: null,
      session: null,
      latestUserMessageAt: null,
      hasPendingApprovals: false,
      hasPendingUserInput: false,
      hasActionableProposedPlan: false,
      handoff: null,
    });
    const first = syncServerShellSnapshot(makeBlankState(), shellSnapshot);
    const replaySameSeq = syncServerShellSnapshot(first, shellSnapshot);
    expect(replaySameSeq).toBe(first);

    const replayHigherSeq = syncServerShellSnapshot(first, {
      ...shellSnapshot,
      snapshotSequence: shellSnapshot.snapshotSequence + 1,
    });
    expect(replayHigherSeq.shellSnapshotSequence).toBe(shellSnapshot.snapshotSequence + 1);
    expect(replayHigherSeq.threadShellById).toBe(first.threadShellById);
    expect(replayHigherSeq.sidebarThreadSummaryById).toBe(first.sidebarThreadSummaryById);
  });

  it("primed slice collection and activity accumulator stay exact under streaming updates", () => {
    const threadId = ThreadId.makeUnsafe("thread-1");
    const messages: ChatMessage[] = Array.from({ length: 120 }, (_, index) => ({
      id: MessageId.makeUnsafe(`m-${index}`),
      role: index % 2 === 0 ? "user" : "assistant",
      text: `msg-${index}`,
      createdAt: "2026-02-13T00:00:00.000Z",
      updatedAt: "2026-02-13T00:00:00.000Z",
      streaming: false,
    }));
    let state = makeState(makeThread({ id: threadId, messages }));
    const liveMessageId = MessageId.makeUnsafe("m-live");
    for (let index = 0; index < 25; index += 1) {
      state = applyOrchestrationEventsHotPath(state, [
        makeDomainEvent(
          "thread.message-sent",
          {
            threadId,
            messageId: liveMessageId,
            role: "assistant",
            text: `chunk-${index}|`,
            turnId: TurnId.makeUnsafe("turn-live"),
            streaming: true,
            createdAt: "2026-02-13T00:01:00.000Z",
            updatedAt: "2026-02-13T00:01:01.000Z",
          } as never,
          { sequence: 100 + index },
        ),
      ]);
    }
    const derived = getThreadFromState(state, threadId);
    expect(derived?.messages).toHaveLength(121);
    expect(derived?.messages.at(-1)?.text).toContain("chunk-0|");
    expect(derived?.messages.at(-1)?.text).toContain("chunk-24|");

    // Activity accumulator with initial duplicate dedupes once and merges richer updates.
    const dupA = makeActivity({ id: "dup-1", kind: "tool.started", payload: {} });
    const dupB = makeActivity({
      id: "dup-1",
      kind: "tool.started",
      payload: { itemType: "command_execution", command: "ls" },
    });
    const acc = createThreadActivityAccumulator([dupA, dupB]);
    expect(acc.append(makeActivity({ id: "dup-1", kind: "tool.started", payload: {} }))).toBe(true);
    expect(acc.append(makeActivity({ id: "fresh-2", kind: "tool.completed" }))).toBe(true);
    expect(acc.result().map((entry) => entry.id)).toEqual(["dup-1", "fresh-2"]);
    expect((acc.result()[0]?.payload as { command?: string } | undefined)?.command).toBe("ls");
  });

  it("collectSnoozedThreadIds matches reference traversal including deep trees and cycles", () => {
    const threads: Pick<SidebarThreadSummary, "id" | "parentThreadId" | "snoozedUntil">[] = [
      {
        id: ThreadId.makeUnsafe("root-a"),
        parentThreadId: null,
        snoozedUntil: "2099-01-01T00:00:00.000Z",
      },
      {
        id: ThreadId.makeUnsafe("child-a1"),
        parentThreadId: ThreadId.makeUnsafe("root-a"),
        snoozedUntil: null,
      },
      {
        id: ThreadId.makeUnsafe("grandchild-a1"),
        parentThreadId: ThreadId.makeUnsafe("child-a1"),
        snoozedUntil: null,
      },
      { id: ThreadId.makeUnsafe("root-b"), parentThreadId: null, snoozedUntil: null },
      {
        id: ThreadId.makeUnsafe("child-b1"),
        parentThreadId: ThreadId.makeUnsafe("root-b"),
        snoozedUntil: null,
      },
      // Cycle between cyc-1 and cyc-2 with cyc-1 snoozed
      {
        id: ThreadId.makeUnsafe("cyc-1"),
        parentThreadId: ThreadId.makeUnsafe("cyc-2"),
        snoozedUntil: "2099-01-01T00:00:00.000Z",
      },
      {
        id: ThreadId.makeUnsafe("cyc-2"),
        parentThreadId: ThreadId.makeUnsafe("cyc-1"),
        snoozedUntil: null,
      },
      // Self-parented snoozed thread
      {
        id: ThreadId.makeUnsafe("self-1"),
        parentThreadId: ThreadId.makeUnsafe("self-1"),
        snoozedUntil: "2099-01-01T00:00:00.000Z",
      },
    ];

    const reference = new Set<ThreadId>();
    for (const thread of threads) {
      if (thread.snoozedUntil != null) {
        reference.add(thread.id);
        for (const desc of collectSubagentDescendants(threads, thread.id)) {
          reference.add(desc.id);
        }
      }
    }

    expect(collectSnoozedThreadIds(threads)).toEqual(reference);
    // Zero snoozed fast path
    expect(
      collectSnoozedThreadIds(
        threads.map((t) => ({
          id: t.id,
          parentThreadId: t.parentThreadId ?? null,
          snoozedUntil: null,
        })),
      ).size,
    ).toBe(0);
  });

  it("selectors preserve referential stability and exact values across hot-path updates", () => {
    const readModel = makeBulkReadModel(25, 1);
    let state = syncServerReadModel(makeBlankState(), readModel);

    // 1. Account rate-limit selector stays reference-stable on ordinary tool activities and updates on rate-limit activity.
    const selectRateLimitsA = createAccountRateLimitThreadsSelector();
    const selectRateLimitsB = createAccountRateLimitThreadsSelector();
    const initialRates = selectRateLimitsA(state);
    expect(initialRates).toEqual([]);
    expect(selectRateLimitsB(state)).toBe(initialRates);

    const targetId = ThreadId.makeUnsafe("thread-0");
    state = applyOrchestrationEventsHotPath(state, [
      makeDomainEvent(
        "thread.activity-appended",
        {
          threadId: targetId,
          activity: makeActivity({ id: "tool-live-1", kind: "tool.started" }),
        } as never,
        { sequence: 50 },
      ),
    ]);
    expect(selectRateLimitsA(state)).toBe(initialRates);

    state = applyOrchestrationEventsHotPath(state, [
      makeDomainEvent(
        "thread.activity-appended",
        {
          threadId: targetId,
          activity: makeActivity({ id: "rl-1", kind: "account.rate-limits.updated" }),
        } as never,
        { sequence: 51 },
      ),
    ]);
    const withRateLimit = selectRateLimitsA(state);
    expect(withRateLimit).toHaveLength(1);
    expect(withRateLimit[0]?.activities[0]?.id).toBe("rl-1");
    expect(selectRateLimitsB(state)).toEqual(withRateLimit);

    // 2. Thread shell settings selector ignores updatedAt and reacts to any other field (including one-sided optional keys).
    const selectShellSettings = createThreadShellSettingsSelector(targetId);
    const settingsBefore = selectShellSettings(state);
    const shell = state.threadShellById![targetId]!;
    const bumpedState: AppState = {
      ...state,
      threadShellById: {
        ...state.threadShellById,
        [targetId]: { ...shell, updatedAt: "2026-02-28T00:00:00.000Z" },
      },
    };
    expect(selectShellSettings(bumpedState)).toBe(settingsBefore);

    const titleChangedState: AppState = {
      ...bumpedState,
      threadShellById: {
        ...bumpedState.threadShellById,
        [targetId]: { ...bumpedState.threadShellById![targetId]!, title: "Renamed" },
      },
    };
    expect(selectShellSettings(titleChangedState)).not.toBe(settingsBefore);
    expect(selectShellSettings(titleChangedState)?.title).toBe("Renamed");

    // 3. Last-activity timestamp selector caches unchanged parsed timestamps and handles invalid stamps as null.
    const selectLastActivity = createLastActivityTimestampSelector();
    const tsBefore = selectLastActivity(state);
    expect(tsBefore[targetId]).toBe(Date.parse(state.threadShellById![targetId]!.updatedAt!));
    const tsBumped = selectLastActivity(bumpedState);
    expect(tsBumped[targetId]).toBe(Date.parse("2026-02-28T00:00:00.000Z"));
    expect(tsBumped[ThreadId.makeUnsafe("thread-1")]).toBe(
      tsBefore[ThreadId.makeUnsafe("thread-1")],
    );

    const invalidDateState: AppState = {
      ...bumpedState,
      threadShellById: {
        ...bumpedState.threadShellById,
        [targetId]: { ...bumpedState.threadShellById![targetId]!, updatedAt: "not-a-date" },
      },
    };
    expect(selectLastActivity(invalidDateState)[targetId]).toBeNull();

    // 4. Sidebar display threads selector keeps array identity when only an archived/hidden thread changes.
    const selectDisplay = createSidebarDisplayThreadsSelector();
    const archivedId = ThreadId.makeUnsafe("thread-24");
    const withArchived = {
      ...state,
      sidebarThreadSummaryById: {
        ...state.sidebarThreadSummaryById,
        [archivedId]: {
          ...state.sidebarThreadSummaryById[archivedId]!,
          archivedAt: "2026-02-20T00:00:00.000Z",
        },
      },
    };
    const displayBefore = selectDisplay(withArchived);
    const archivedTitleChanged = {
      ...withArchived,
      sidebarThreadSummaryById: {
        ...withArchived.sidebarThreadSummaryById,
        [archivedId]: {
          ...withArchived.sidebarThreadSummaryById[archivedId]!,
          title: "Archived Updated",
        },
      },
    };
    expect(selectDisplay(archivedTitleChanged)).toBe(displayBefore);

    // 5. Project last activity selector keeps Map identity when unrelated summary fields change.
    const selectProjectActivity = createProjectLastActivityAtSelector();
    const projActivityBefore = selectProjectActivity(withArchived);
    expect(selectProjectActivity(archivedTitleChanged)).toBe(projActivityBefore);

    // 6. Sidechat summaries selector sorts newest-first with precomputed timestamps.
    const hostId = ThreadId.makeUnsafe("thread-0");
    const sc1 = ThreadId.makeUnsafe("thread-1");
    const sc2 = ThreadId.makeUnsafe("thread-2");
    const withSidechats = {
      ...state,
      sidebarThreadSummaryById: {
        ...state.sidebarThreadSummaryById,
        [sc1]: {
          ...state.sidebarThreadSummaryById[sc1]!,
          sidechatSourceThreadId: hostId,
          sidechatLastActivityAt: "2026-02-20T01:00:00.000Z",
        },
        [sc2]: {
          ...state.sidebarThreadSummaryById[sc2]!,
          sidechatSourceThreadId: hostId,
          sidechatLastActivityAt: "2026-02-20T02:00:00.000Z",
        },
      },
    };
    const selectSidechats = createSidechatSummariesForSourceSelector(hostId);
    expect(selectSidechats(withSidechats).map((t) => t.id)).toEqual([sc2, sc1]);
  });

  it("deriveWorkLogEntries and deriveTimelineEntries preserve exact filtering and ordering", () => {
    const turnId = TurnId.makeUnsafe("turn-1");
    const activities = [
      makeActivity({
        id: "keep-cmd",
        kind: "tool.completed",
        turnId,
        sequence: 1,
        createdAt: "2026-02-13T00:00:01.000Z",
        payload: { itemType: "command_execution", command: "bun test" },
      }),
      makeActivity({
        id: "drop-rate-limit",
        kind: "account.rate-limits.updated",
        turnId,
        sequence: 2,
        createdAt: "2026-02-13T00:00:02.000Z",
      }),
      makeActivity({
        id: "drop-ctx",
        kind: "context-window.updated",
        turnId,
        sequence: 3,
        createdAt: "2026-02-13T00:00:03.000Z",
      }),
      makeActivity({
        id: "drop-checkpoint",
        kind: "checkpoint.captured",
        summary: "Checkpoint captured",
        turnId,
        sequence: 4,
        createdAt: "2026-02-13T00:00:04.000Z",
      }),
      makeActivity({
        id: "drop-task",
        kind: "task.started",
        turnId,
        sequence: 5,
        createdAt: "2026-02-13T00:00:05.000Z",
      }),
      makeActivity({
        id: "keep-unsequenced",
        kind: "tool.completed",
        turnId,
        createdAt: "2026-02-13T00:00:06.000Z",
        payload: { itemType: "command_execution", command: "echo hi" },
      }),
    ];
    const work = deriveWorkLogEntries(activities, turnId);
    // `orderedActivities` orders unsequenced activities before sequenced ones;
    // `deriveTimelineEntries` then partitions and merges them chronologically.
    expect(work.map((entry) => entry.id)).toEqual(["keep-unsequenced", "keep-cmd"]);

    const messages: ChatMessage[] = [
      {
        id: MessageId.makeUnsafe("u-1"),
        role: "user",
        text: "run tests",
        createdAt: "2026-02-13T00:00:00.000Z",
        updatedAt: "2026-02-13T00:00:00.000Z",
        streaming: false,
        turnId,
      },
      {
        id: MessageId.makeUnsafe("a-1"),
        role: "assistant",
        text: "done",
        createdAt: "2026-02-13T00:00:10.000Z",
        updatedAt: "2026-02-13T00:00:10.000Z",
        streaming: false,
        turnId,
      },
    ];
    const timeline = deriveTimelineEntries(messages, [], work);
    expect(timeline.map((entry) => entry.id)).toEqual([
      "u-1",
      "keep-cmd",
      "keep-unsequenced",
      "a-1",
    ]);
  });

  it("withNativeMenuIcons bounds its LRU raster cache at 256 entries", async () => {
    let decodeCount = 0;
    class FakeImage {
      src = "";
      decode(): Promise<void> {
        decodeCount += 1;
        return Promise.resolve();
      }
    }
    vi.stubGlobal("Image", FakeImage);
    vi.stubGlobal("document", {
      createElement: () => ({
        width: 0,
        height: 0,
        getContext: () => ({ drawImage: () => {} }),
        toDataURL: () => `data:image/png;base64,fake-${decodeCount}`,
      }),
    });

    // Populate 260 distinct inline SVGs (exceeding the 256-entry LRU cap).
    const firstSvg = `<svg data-id="0"></svg>`;
    await withNativeMenuIcons([{ id: "i0", label: "i0", icon: firstSvg }]);
    expect(decodeCount).toBe(1);
    // Cache hit does not re-decode.
    await withNativeMenuIcons([{ id: "i0", label: "i0", icon: firstSvg }]);
    expect(decodeCount).toBe(1);

    for (let index = 1; index <= 260; index += 1) {
      await withNativeMenuIcons([
        { id: `i${index}`, label: `i${index}`, icon: `<svg data-id="${index}"></svg>` },
      ]);
    }
    expect(decodeCount).toBe(261);

    // Entry 0 was evicted by the 256-entry cap, so requesting it again re-rasterizes.
    await withNativeMenuIcons([{ id: "i0", label: "i0", icon: firstSvg }]);
    expect(decodeCount).toBe(262);
    // Most recently inserted entry 260 is still cached.
    await withNativeMenuIcons([{ id: "i260", label: "i260", icon: `<svg data-id="260"></svg>` }]);
    expect(decodeCount).toBe(262);
  });

  it("micro-benchmarks stay within Wave 8 latency envelopes", () => {
    const readModel = makeBulkReadModel(1000, 10);
    const hydrateStart = performance.now();
    const hydrated = syncServerReadModel(makeBlankState(), readModel);
    const hydrateMs = performance.now() - hydrateStart;
    expect(hydrated.threadIds).toHaveLength(1000);

    const snoozeThreads: Pick<SidebarThreadSummary, "id" | "parentThreadId" | "snoozedUntil">[] =
      [];
    for (let i = 0; i < 500; i += 1) {
      snoozeThreads.push({
        id: ThreadId.makeUnsafe(`st-${i}`),
        parentThreadId: i >= 200 ? ThreadId.makeUnsafe(`st-${i % 200}`) : null,
        snoozedUntil: i < 150 ? "2099-01-01T00:00:00.000Z" : null,
      });
    }
    const snoozeStart = performance.now();
    for (let i = 0; i < 50; i += 1) {
      expect(collectSnoozedThreadIds(snoozeThreads).size).toBeGreaterThan(150);
    }
    const snoozeMs = performance.now() - snoozeStart;

    const rateThreads = Array.from({ length: 40 }, (_, t) =>
      makeReadModelThread({
        id: ThreadId.makeUnsafe(`rt-${t}`),
        projectId: PROJECT_ID,
        activities: Array.from({ length: 500 }, (_, a) =>
          makeActivity({ id: `ra-${t}-${a}`, kind: "tool.started" }),
        ),
      }),
    );
    let rateState = syncServerReadModel(makeBlankState(), {
      snapshotSequence: 1,
      updatedAt: "2026-02-27T00:00:00.000Z",
      spaces: [],
      projects: [makeReadModelProject({ id: PROJECT_ID })],
      threads: rateThreads,
    });
    const selectRate = createAccountRateLimitThreadsSelector();
    selectRate(rateState);
    const rateStates = [rateState];
    for (let i = 0; i < 200; i += 1) {
      rateState = applyOrchestrationEventsHotPath(rateState, [
        makeDomainEvent(
          "thread.activity-appended",
          {
            threadId: ThreadId.makeUnsafe("rt-0"),
            activity: makeActivity({
              id: EventId.makeUnsafe(`rlive-${i}`),
              kind: "tool.started",
            }),
          } as never,
          { sequence: 100 + i },
        ),
      ]);
      rateStates.push(rateState);
    }
    const rateStart = performance.now();
    for (const s of rateStates) {
      selectRate(s);
    }
    const rateMs = performance.now() - rateStart;

    console.log(
      `[WAVE8-WEB-BENCH] hydrate1000=${hydrateMs.toFixed(1)}ms snooze500x50=${snoozeMs.toFixed(1)}ms rateLimit40x500x200=${rateMs.toFixed(1)}ms`,
    );
    // Generous ceilings to avoid CI flakes while catching O(N^2) regressions.
    expect(hydrateMs).toBeLessThan(2000);
    expect(snoozeMs).toBeLessThan(500);
    expect(rateMs).toBeLessThan(500);
  });
});
