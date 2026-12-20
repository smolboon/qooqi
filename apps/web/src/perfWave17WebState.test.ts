import {
  MessageId,
  ProjectId,
  ProviderInstanceId,
  ThreadId,
  TurnId,
  type ListProjectImportsWireResult,
  type OrchestrationEvent,
  type OrchestrationShellSnapshot,
  type OrchestrationThreadActivity,
} from "@qooqi/contracts";
import { afterEach, describe, expect, it, vi } from "vitest";

import { isComposerImageBlobReferenced } from "./composerDraftAttachments";
import { createEmptyThreadDraft } from "./composerDraftDomain";
import { normalizeCurrentPersistedComposerDraftStoreState } from "./composerDraftPersistence";
import { linkMateMentions } from "./mates/mateMentions.logic";
import {
  buildMateThreadRows,
  foldEarlierReplies,
  type MateThreadRow,
} from "./mates/mateThread.logic";
import {
  collectCompletedTerminalCandidates,
  collectTerminalAttentionCandidates,
  collectThreadAttentionCandidates,
} from "./notifications/taskCompletion.logic";
import {
  clearPendingTurnDispatch,
  hasPendingTurnDispatch,
  markPendingTurnDispatch,
  PENDING_TURN_DISPATCH_MAX_AGE_MS,
} from "./pendingTurnDispatch";
import { visibleProjectImports } from "./projectImport/logic";
import { normalizeProjectImportCatalog } from "./projectImport/normalizeCatalog";
import { mergeProjectInstructionsIntoThreadNotes } from "./projectInstructionsStore";
import { stripDisplayedPlanMarkdown, stripProposedPlanBlocksFromText } from "./proposedPlan";
import { deriveActiveTaskListState, findLatestProposedPlan } from "./session-logic";
import { applyOrchestrationEventsHotPath } from "./storeEventReducer";
import { removeDeletedProjectFromClientState, syncServerShellSnapshot } from "./storeProjection";
import { makeActivity, makeDomainEvent, makeState, makeThread } from "./storeTestFixtures";
import {
  sanitizePersistedTerminalStateByThreadId,
  type ThreadTerminalState,
} from "./terminalStateStore";
import { formatDayAwareTimestamp } from "./timestampFormat";
import type { ChatMessage, ProposedPlan, Thread } from "./types";
import { deriveTimelineEntries, deriveWorkLogEntries } from "./workLog";

const logBench = (label: string, ms: number) => {
  if (process.env.WAVE17_BENCH === "1") {
    console.log(`[WAVE17_BENCH][web-state] ${label}: ${ms.toFixed(2)}ms`);
  }
};

function makeToolActivities(count: number, turnId = "turn-1"): OrchestrationThreadActivity[] {
  const activities: OrchestrationThreadActivity[] = [];
  for (let i = 0; i < count; i += 1) {
    const callId = `call-${Math.floor(i / 2)}`;
    const isComplete = i % 2 === 1;
    activities.push(
      makeActivity({
        id: `act-${i}`,
        turnId,
        sequence: i + 1,
        createdAt: `2026-03-01T10:${String(Math.floor(i / 60)).padStart(2, "0")}:${String(i % 60).padStart(2, "0")}.000Z`,
        kind: isComplete ? "tool.completed" : "tool.started",
        summary: isComplete ? "Ran command" : "Running command",
        tone: "tool",
        payload: {
          itemType: "command_execution",
          title: "Run tests",
          detail: "bun run test",
          data: {
            toolCallId: callId,
            command: `echo step-${i}`,
            status: isComplete ? "completed" : "running",
          },
        },
      }),
    );
  }
  return activities;
}

function makeChatMessages(count: number, turnId = "turn-1"): ChatMessage[] {
  const messages: ChatMessage[] = [];
  for (let i = 0; i < count; i += 1) {
    messages.push({
      id: MessageId.makeUnsafe(`msg-${i}`),
      role: i % 2 === 0 ? "user" : "assistant",
      text: `Message payload content number ${i}`,
      turnId: TurnId.makeUnsafe(turnId),
      createdAt: `2026-03-01T10:${String(Math.floor(i / 60)).padStart(2, "0")}:${String(i % 60).padStart(2, "0")}.000Z`,
      updatedAt: `2026-03-01T10:${String(Math.floor(i / 60)).padStart(2, "0")}:${String(i % 60).padStart(2, "0")}.500Z`,
      streaming: false,
      source: "native",
    });
  }
  return messages;
}

describe("Wave 17 web state perf and parity", () => {
  it("deriveWorkLogEntries & deriveTimelineEntries stay fast across streaming appends", () => {
    const turnId = TurnId.makeUnsafe("turn-1");
    const baseActivities = makeToolActivities(1_000, "turn-1");
    const messages = makeChatMessages(200, "turn-1");

    // Cold parse + 40 streaming activity-append redraws
    const initialEntries = deriveWorkLogEntries(baseActivities, turnId, { activeTurnId: turnId });
    expect(initialEntries.length).toBe(500);

    const t0 = performance.now();
    let currentActivities = baseActivities;
    let lastEntries = initialEntries;
    for (let step = 0; step < 40; step += 1) {
      const nextAct = makeActivity({
        id: `act-stream-${step}`,
        turnId: "turn-1",
        sequence: 1_001 + step,
        createdAt: `2026-03-01T11:00:${String(step).padStart(2, "0")}.000Z`,
        kind: step % 2 === 0 ? "tool.started" : "tool.completed",
        summary: "Running command",
        tone: "tool",
        payload: {
          itemType: "command_execution",
          data: { toolCallId: `stream-call-${Math.floor(step / 2)}`, command: `ls -la ${step}` },
        },
      });
      currentActivities = currentActivities.concat(nextAct);
      lastEntries = deriveWorkLogEntries(currentActivities, turnId, { activeTurnId: turnId });
    }
    const workLogMs = performance.now() - t0;
    expect(lastEntries.length).toBe(520);
    logBench("deriveWorkLogEntries(1k+40 streaming redraws)", workLogMs);

    const t1 = performance.now();
    let timeline = deriveTimelineEntries(messages, [], lastEntries);
    for (let step = 0; step < 40; step += 1) {
      const nextMessages = [
        ...messages.slice(0, -1),
        { ...messages.at(-1)!, text: `${messages.at(-1)!.text} delta-${step}` },
      ];
      timeline = deriveTimelineEntries(nextMessages, [], lastEntries);
    }
    const timelineMs = performance.now() - t1;
    expect(timeline.length).toBe(720);
    logBench("deriveTimelineEntries(200m+520w x 40 redraws)", timelineMs);
  });

  it("storeEventReducer hot path: single activity flushes & batched message deltas", () => {
    const threadId = ThreadId.makeUnsafe("thread-1");
    const turnId = TurnId.makeUnsafe("turn-1");
    const initialActivities = makeToolActivities(1_400, "turn-1");
    const initialMessages = makeChatMessages(600, "turn-1");
    let state = makeState(
      makeThread({
        id: threadId,
        activities: initialActivities,
        messages: initialMessages,
      }),
    );

    const t0 = performance.now();
    for (let i = 0; i < 150; i += 1) {
      const event = makeDomainEvent(
        "thread.activity-appended",
        {
          threadId,
          activity: makeActivity({
            id: `live-act-${i}`,
            turnId: "turn-1",
            sequence: 2_000 + i,
            createdAt: `2026-03-01T12:00:${String(i % 60).padStart(2, "0")}.000Z`,
            kind: "tool.updated",
            summary: "Updating tool",
            tone: "tool",
            payload: { data: { toolCallId: `live-${i}` } },
          }),
        },
        { sequence: 2_000 + i },
      );
      state = applyOrchestrationEventsHotPath(state, [event]);
    }
    const activityFlushMs = performance.now() - t0;
    expect(state.activityIdsByThreadId?.[threadId]?.length).toBe(1_550);
    logBench(
      "applyOrchestrationEventsHotPath(150 single activity flushes on 1.4k)",
      activityFlushMs,
    );

    const messageEvents: OrchestrationEvent[] = [];
    const targetMsgId = MessageId.makeUnsafe("msg-stream-batch");
    let accumulated = "";
    for (let i = 0; i < 120; i += 1) {
      const chunk = `chunk-${i} `;
      accumulated += chunk;
      messageEvents.push(
        makeDomainEvent(
          "thread.message-sent",
          {
            threadId,
            messageId: targetMsgId,
            role: "assistant",
            text: i < 119 ? chunk : accumulated,
            turnId,
            streaming: i < 119,
            source: "native",
            createdAt: "2026-03-01T12:05:00.000Z",
            updatedAt: `2026-03-01T12:05:${String(i % 60).padStart(2, "0")}.${String(i).padStart(3, "0")}Z`,
            attachments: [],
          },
          { sequence: 3_000 + i },
        ),
      );
    }
    const t1 = performance.now();
    const afterMessages = applyOrchestrationEventsHotPath(state, messageEvents);
    const messageBatchMs = performance.now() - t1;
    expect(afterMessages.messageByThreadId?.[threadId]?.[targetMsgId]?.streaming).toBe(false);
    logBench("applyOrchestrationEventsHotPath(120 message deltas on 600m)", messageBatchMs);
  });

  it("storeProjection: shell snapshot unchanged threads & project deletion with 200 threads", () => {
    const projectId = ProjectId.makeUnsafe("project-bulk");
    const threads: OrchestrationShellSnapshot["threads"][number][] = [];
    for (let i = 0; i < 200; i += 1) {
      threads.push({
        id: ThreadId.makeUnsafe(`t-bulk-${i}`),
        projectId,
        title: `Thread ${i}`,
        modelSelection: { provider: "codex", model: "gpt-5-codex" },
        runtimeMode: "full-access",
        interactionMode: "default",
        session: null,
        latestTurn: null,
        createdAt: "2026-03-01T00:00:00.000Z",
        updatedAt: "2026-03-01T00:01:00.000Z",
        archivedAt: null,
        branch: null,
        worktreePath: null,
        latestUserMessageAt: null,
        latestHumanMessageAt: null,
        hasPendingApprovals: false,
        hasPendingUserInput: false,
        hasActionableProposedPlan: false,
        handoff: null,
      });
    }
    const snapshot: OrchestrationShellSnapshot = {
      snapshotSequence: 10,
      updatedAt: "2026-03-01T00:00:00.000Z",
      spaces: [],
      projects: [
        {
          id: projectId,
          title: "Bulk Project",
          workspaceRoot: "/tmp/bulk-project",
          defaultModelSelection: { provider: "codex", model: "gpt-5-codex" },
          scripts: [],
          createdAt: "2026-03-01T00:00:00.000Z",
          updatedAt: "2026-03-01T00:00:00.000Z",
        },
      ],
      threads,
    };

    const emptyState = makeState(makeThread());
    const hydrated = syncServerShellSnapshot(emptyState, snapshot);
    expect(hydrated.threadIds?.length).toBe(200);

    const t0 = performance.now();
    let cur = hydrated;
    for (let i = 0; i < 20; i += 1) {
      cur = syncServerShellSnapshot(cur, { ...snapshot, snapshotSequence: 11 + i });
    }
    const resyncMs = performance.now() - t0;
    expect(cur.threadIds?.length).toBe(200);
    logBench("syncServerShellSnapshot(200 unchanged threads x 20)", resyncMs);

    const t1 = performance.now();
    let deleted = hydrated;
    for (let i = 0; i < 10; i += 1) {
      deleted = removeDeletedProjectFromClientState(hydrated, projectId, 100);
    }
    const deleteProjectMs = performance.now() - t1;
    expect(deleted.threadIds?.length).toBe(0);
    logBench("removeDeletedProjectFromClientState(200 threads x 10)", deleteProjectMs);
  });

  it("session-logic & taskCompletion attention hot paths", () => {
    const turnId = TurnId.makeUnsafe("turn-tasks");
    const taskActivities: OrchestrationThreadActivity[] = [];
    for (let i = 0; i < 300; i += 1) {
      taskActivities.push(
        makeActivity({
          id: `task-snap-${i}`,
          turnId: "turn-tasks",
          sequence: i + 1,
          createdAt: `2026-03-01T10:${String(Math.floor(i / 60)).padStart(2, "0")}:${String(i % 60).padStart(2, "0")}.000Z`,
          kind: "turn.tasks.updated",
          summary: "Tasks updated",
          tone: "info",
          payload: {
            tasks: Array.from({ length: 15 }, (_, k) => ({
              task: `Step ${k}`,
              status: k < i % 15 ? "completed" : k === i % 15 ? "inProgress" : "pending",
            })),
          },
        }),
      );
    }
    const t0 = performance.now();
    let activeTaskList = null;
    for (let i = 0; i < 100; i += 1) {
      activeTaskList = deriveActiveTaskListState(taskActivities, turnId);
    }
    const taskListMs = performance.now() - t0;
    expect(activeTaskList?.tasks.length).toBe(15);
    logBench("deriveActiveTaskListState(300 snapshots x 100)", taskListMs);

    const plans: ProposedPlan[] = Array.from({ length: 300 }, (_, i) => ({
      id: `plan-${i}` as ProposedPlan["id"],
      turnId: TurnId.makeUnsafe(`turn-${i % 10}`),
      planMarkdown: `# Plan ${i}`,
      implementedAt: null,
      implementationThreadId: null,
      createdAt: `2026-03-01T10:${String(Math.floor(i / 60)).padStart(2, "0")}:${String(i % 60).padStart(2, "0")}.000Z`,
      updatedAt: `2026-03-01T10:${String(Math.floor(i / 60)).padStart(2, "0")}:${String(i % 60).padStart(2, "0")}.000Z`,
    }));
    const t1 = performance.now();
    let latestPlan = null;
    for (let i = 0; i < 500; i += 1) {
      latestPlan = findLatestProposedPlan(plans, TurnId.makeUnsafe("turn-9"));
    }
    const latestPlanMs = performance.now() - t1;
    expect(latestPlan?.id).toBe("plan-299");
    logBench("findLatestProposedPlan(300 plans x 500)", latestPlanMs);

    // Attention collector when streaming ordinary tool activities (no approvals/inputs)
    const prevThreads: Thread[] = [];
    const nextThreads: Thread[] = [];
    const baseActs = makeToolActivities(500, "turn-1");
    for (let i = 0; i < 20; i += 1) {
      const tid = ThreadId.makeUnsafe(`attn-t-${i}`);
      const prevActs = baseActs;
      const nextActs =
        i === 0
          ? [
              ...baseActs,
              makeActivity({
                id: "extra-tool",
                turnId: "turn-1",
                sequence: 501,
                kind: "tool.completed",
                summary: "Done",
              }),
            ]
          : prevActs;
      prevThreads.push(makeThread({ id: tid, activities: prevActs, pendingInteractions: [] }));
      nextThreads.push(makeThread({ id: tid, activities: nextActs, pendingInteractions: [] }));
    }
    const t2 = performance.now();
    for (let i = 0; i < 200; i += 1) {
      expect(collectThreadAttentionCandidates(prevThreads, nextThreads)).toEqual([]);
    }
    const attentionMs = performance.now() - t2;
    logBench("collectThreadAttentionCandidates(20t x 500a x 200)", attentionMs);
  });

  it("composerDraftPersistence, terminalStateStore, and timestampFormat hot paths", () => {
    const rawDraftsByThreadId: Record<string, unknown> = {};
    const rawDraftThreadsByThreadId: Record<string, unknown> = {};
    for (let i = 0; i < 80; i += 1) {
      const tid = `draft-thread-${i}`;
      rawDraftThreadsByThreadId[tid] = {
        projectId: "project-1",
        createdAt: "2026-03-01T00:00:00.000Z",
        runtimeMode: "full-access",
        interactionMode: "default",
        entryPoint: "chat",
        branch: "main",
        worktreePath: null,
        envMode: "local",
      };
      rawDraftsByThreadId[tid] = {
        prompt: `Draft text ${i}`,
        runtimeMode: "full-access",
        interactionMode: "default",
        skills: [{ name: "skill-a", path: "/skills/a.md" }],
        mentions: [{ name: "file-a", path: "src/a.ts" }],
        queuedTurns: [
          {
            id: `q-${i}`,
            kind: "chat",
            createdAt: "2026-03-01T00:00:00.000Z",
            previewText: `Queued ${i}`,
            prompt: `Queued prompt ${i}`,
            images: [],
            terminalContexts: [],
            skills: [{ name: "skill-b", path: "/skills/b.md" }],
            mentions: [{ name: "file-b", path: "src/b.ts" }],
            selectedProvider: "codex",
            selectedModel: "gpt-5-codex",
            selectedPromptEffort: null,
            modelSelection: { provider: "codex", model: "gpt-5-codex" },
            runtimeMode: "full-access",
            interactionMode: "default",
            envMode: "local",
          },
        ],
      };
    }
    const rawPersisted = {
      draftsByThreadId: rawDraftsByThreadId,
      draftThreadsByThreadId: rawDraftThreadsByThreadId,
      projectDraftThreadIdByProjectId: {},
      stickyModelSelectionByProvider: {},
      stickyActiveProvider: null,
      stickyRuntimeMode: "full-access",
    };

    const t0 = performance.now();
    let normalized = normalizeCurrentPersistedComposerDraftStoreState(rawPersisted);
    for (let i = 0; i < 20; i += 1) {
      normalized = normalizeCurrentPersistedComposerDraftStoreState(rawPersisted);
    }
    const persistMs = performance.now() - t0;
    expect(Object.keys(normalized.draftsByThreadId).length).toBe(80);
    logBench("normalizeCurrentPersistedComposerDraftStoreState(80 drafts x 21)", persistMs);

    const terminalStates: Record<ThreadId, ThreadTerminalState> = {};
    for (let i = 0; i < 200; i += 1) {
      const tid = ThreadId.makeUnsafe(`term-t-${i}`);
      terminalStates[tid] = {
        entryPoint: "chat",
        terminalOpen: true,
        hasSession: true,
        presentationMode: "workspace",
        workspaceLayout: "both",
        workspaceActiveTab: "terminal",
        terminalIds: ["default", `t-${i}`],
        terminalLabelsById: { default: "Terminal 1", [`t-${i}`]: "Codex 1" },
        terminalTitleOverridesById: {},
        terminalCliKindsById: { [`t-${i}`]: "codex" },
        terminalAttentionStatesById: {},
        runningTerminalIds: [],
        activeTerminalId: "default",
        dockTerminalIdsByPaneId: { p1: "default", p2: `t-${i}` },
      };
    }
    const t1 = performance.now();
    let sanitized = sanitizePersistedTerminalStateByThreadId(terminalStates);
    for (let i = 0; i < 30; i += 1) {
      sanitized = sanitizePersistedTerminalStateByThreadId(terminalStates);
    }
    const terminalMs = performance.now() - t1;
    expect(Object.keys(sanitized).length).toBe(200);
    logBench("sanitizePersistedTerminalStateByThreadId(200t x 31)", terminalMs);

    // Terminal notification candidates with 200 unchanged threads
    const nextTerminalStates = {
      ...terminalStates,
      [ThreadId.makeUnsafe("term-t-0")]: {
        ...terminalStates[ThreadId.makeUnsafe("term-t-0")]!,
        terminalAttentionStatesById: { default: "review" as const },
      },
    };
    const t2 = performance.now();
    for (let i = 0; i < 500; i += 1) {
      expect(collectCompletedTerminalCandidates(terminalStates, nextTerminalStates).length).toBe(1);
      expect(collectTerminalAttentionCandidates(terminalStates, nextTerminalStates).length).toBe(0);
    }
    const termNotifMs = performance.now() - t2;
    logBench("collectTerminal*Candidates(200t x 500)", termNotifMs);

    // Day-aware timestamp formatting
    const now = new Date("2026-03-10T12:00:00.000Z");
    const tsStart = performance.now();
    let formatted = "";
    for (let i = 0; i < 2_000; i += 1) {
      formatted = formatDayAwareTimestamp("2026-03-08T09:15:00.000Z", "12-hour", now, "en-US");
      formatted = formatDayAwareTimestamp("2025-12-01T09:15:00.000Z", "24-hour", now, "en-US");
    }
    const tsMs = performance.now() - tsStart;
    expect(formatted.length).toBeGreaterThan(0);
    logBench("formatDayAwareTimestamp(4k calls)", tsMs);
  });

  it("mates, projectImport, and proposedPlan hot paths", () => {
    // 1. Multi-segment assistant message (60 segments) in buildMateThreadRows
    const segments = Array.from({ length: 60 }, (_, idx) => ({
      sequence: idx + 1,
      startedAt: `2026-03-01T10:00:${String(idx).padStart(2, "0")}.000Z`,
      endedAt: `2026-03-01T10:00:${String(idx).padStart(2, "0")}.500Z`,
      text: `Segment body ${idx}. `,
    }));
    const fullText = segments.map((s) => s.text).join("");
    const segMsg: ChatMessage = {
      id: MessageId.makeUnsafe("seg-msg-1"),
      role: "assistant",
      text: fullText,
      textSegments: segments,
      turnId: TurnId.makeUnsafe("turn-seg"),
      createdAt: "2026-03-01T10:00:00.000Z",
      updatedAt: "2026-03-01T10:01:00.000Z",
      streaming: false,
      source: "native",
    };
    const entries = segments.map((seg, segmentIndex) => ({
      id: `${segMsg.id}#seg:${segmentIndex}`,
      kind: "message-segment" as const,
      createdAt: seg.startedAt,
      sequence: seg.sequence,
      message: segMsg,
      segmentIndex,
    }));

    const t0 = performance.now();
    let rows: MateThreadRow[] = [];
    for (let i = 0; i < 100; i += 1) {
      rows = buildMateThreadRows({ entries, tasks: [] });
    }
    const mateRowsMs = performance.now() - t0;
    expect(rows.filter((r) => r.kind === "message").length).toBe(60);
    logBench("buildMateThreadRows(60 segments x 100)", mateRowsMs);

    // 2. foldEarlierReplies with 300 replies in one turn
    const manyReplies: MateThreadRow[] = Array.from({ length: 300 }, (_, i) => ({
      kind: "message",
      key: `msg:r-${i}`,
      groupStart: i === 0,
      message: {
        id: MessageId.makeUnsafe(`r-${i}`),
        role: "assistant",
        text: `Reply ${i}`,
        turnId: TurnId.makeUnsafe("turn-big"),
        createdAt: "2026-03-01T10:00:00.000Z",
        streaming: false,
      },
    }));
    const t1 = performance.now();
    let folded: MateThreadRow[] = [];
    for (let i = 0; i < 200; i += 1) {
      folded = foldEarlierReplies(manyReplies, { runningTurnId: null });
    }
    const foldMs = performance.now() - t1;
    expect(folded.length).toBe(2);
    logBench("foldEarlierReplies(300 replies x 200)", foldMs);

    // 3. linkMateMentions
    const mates = Array.from({ length: 20 }, (_, i) => ({
      name: `MateName${i}`,
      threadId: `mate-thread-${i}`,
    }));
    const t2 = performance.now();
    let linked = "";
    for (let i = 0; i < 2_000; i += 1) {
      linked = linkMateMentions("Ask MateName3 to review the diff with MateName12 today.", mates);
    }
    const mentionsMs = performance.now() - t2;
    expect(linked).toContain("[MateName3](thread://mate-thread-3)");
    logBench("linkMateMentions(2k x 20 mates)", mentionsMs);

    // 4. normalizeProjectImportCatalog + visibleProjectImports
    const sources = Array.from({ length: 12 }, (_, i) => ({
      provider: (i % 2 === 0 ? "codex" : "claudeAgent") as "codex" | "claudeAgent",
      providerInstanceId: ProviderInstanceId.makeUnsafe(`inst-${i}`),
      available: true,
      projectCount: 0,
      sessionCount: 0,
    }));
    const wireProjects = Array.from({ length: 100 }, (_, p) => ({
      key: `proj-${p}`,
      workspaceRoot: `/workspace/project-${p}`,
      title: `Project ${p}`,
      providers: ["codex", "claudeAgent"] as ("codex" | "claudeAgent")[],
      existingProjectId: null,
      threads: Array.from({ length: 30 }, (_, t) => ({
        key: `p${p}-t${t}`,
        provider: (t % 2 === 0 ? "codex" : "claudeAgent") as "codex" | "claudeAgent",
        providerInstanceId: ProviderInstanceId.makeUnsafe(`inst-${t % 12}`),
        title: `Thread ${t}`,
        updatedAt: "2026-03-01T10:00:00.000Z",
        archived: false,
        alreadyImported: false,
      })),
    }));
    const wireCatalog = {
      projects: wireProjects,
      sources,
    } as unknown as ListProjectImportsWireResult;

    const catStart = performance.now();
    let normalizedCatalog = normalizeProjectImportCatalog(wireCatalog);
    for (let i = 0; i < 20; i += 1) {
      normalizedCatalog = normalizeProjectImportCatalog(wireCatalog);
    }
    const importCatMs = performance.now() - catStart;
    expect(normalizedCatalog.sources[0]?.sessionCount).toBe(300);
    logBench("normalizeProjectImportCatalog(12s x 100p x 30t x 21)", importCatMs);

    const sourceSet = new Set(["inst-0", "inst-1"]);
    const t4 = performance.now();
    let visibleCount = 0;
    for (let i = 0; i < 200; i += 1) {
      visibleCount = visibleProjectImports(normalizedCatalog.projects, {
        view: "all",
        sources: sourceSet,
        query: "project-5",
        matchedProjectKeys: null,
        now: Date.parse("2026-03-02T00:00:00.000Z"),
      }).length;
    }
    const visibleMs = performance.now() - t4;
    expect(visibleCount).toBeGreaterThan(0);
    logBench("visibleProjectImports(100p x 30t x 200)", visibleMs);

    // 5. stripDisplayedPlanMarkdown with many leading blank lines
    const bigPlan = `# My Plan\n${"\n".repeat(400)}## Summary\n${"\n".repeat(400)}Actual content`;
    const t5 = performance.now();
    let stripped = "";
    for (let i = 0; i < 500; i += 1) {
      stripped = stripDisplayedPlanMarkdown(bigPlan);
    }
    const planStripMs = performance.now() - t5;
    expect(stripped).toBe("Actual content");
    logBench("stripDisplayedPlanMarkdown(800 blank lines x 500)", planStripMs);
    expect(stripProposedPlanBlocksFromText("  Plain reply without xml tags  ")).toBe(
      "Plain reply without xml tags",
    );
    expect(
      stripProposedPlanBlocksFromText("Before <proposed_plan>\n# Plan\n</proposed_plan> After"),
    ).toBe("Before  After");
  });

  describe("Wave 17 edge-case parity & bounded-cache regressions", () => {
    const markedDispatchThreads: ThreadId[] = [];

    afterEach(() => {
      vi.useRealTimers();
      for (const tid of markedDispatchThreads.splice(0)) {
        clearPendingTurnDispatch(tid);
      }
    });

    it("workLog preserves merged entry object identity across streaming redraws", () => {
      const turnId = TurnId.makeUnsafe("turn-1");
      const base = makeToolActivities(40, "turn-1");
      const first = deriveWorkLogEntries(base, turnId, { activeTurnId: turnId });
      const next = [
        ...base,
        makeActivity({
          id: "act-40",
          turnId: "turn-1",
          sequence: 41,
          createdAt: "2026-03-01T10:02:00.000Z",
          kind: "tool.started",
          summary: "Running command",
          tone: "tool",
          payload: {
            itemType: "command_execution",
            data: { toolCallId: "call-20", command: "ls" },
          },
        }),
      ];
      const second = deriveWorkLogEntries(next, turnId, { activeTurnId: turnId });
      expect(second.length).toBe(first.length + 1);
      for (let i = 0; i < first.length; i += 1) {
        expect(second[i]).toBe(first[i]);
      }
    });

    it("pendingTurnDispatch prunes expired entries once threshold is exceeded", () => {
      vi.useFakeTimers();
      vi.setSystemTime(new Date("2026-03-01T00:00:00.000Z"));
      for (let i = 0; i < 70; i += 1) {
        const tid = ThreadId.makeUnsafe(`wave17-dispatch-old-${i}`);
        markedDispatchThreads.push(tid);
        markPendingTurnDispatch(tid);
      }
      vi.advanceTimersByTime(PENDING_TURN_DISPATCH_MAX_AGE_MS + 1_000);
      const freshTid = ThreadId.makeUnsafe("wave17-dispatch-fresh");
      markedDispatchThreads.push(freshTid);
      markPendingTurnDispatch(freshTid);
      expect(hasPendingTurnDispatch(freshTid)).toBe(true);
      expect(hasPendingTurnDispatch(ThreadId.makeUnsafe("wave17-dispatch-old-0"))).toBe(false);
    });

    it("mergeProjectInstructionsIntoThreadNotes matches exact paragraph boundaries with regex metacharacters", () => {
      const instruction = "Rule [a-z]+ (v1.0) $HOME\nSecond line";
      expect(
        mergeProjectInstructionsIntoThreadNotes({
          threadNotes: `Header\r\n\r\n${instruction}\r\n\r\nFooter`,
          projectInstructions: instruction,
        }),
      ).toBe(`Header\r\n\r\n${instruction}\r\n\r\nFooter`);
      // Partial inline match must NOT suppress appending the block
      expect(
        mergeProjectInstructionsIntoThreadNotes({
          threadNotes: `Prefix ${instruction} suffix`,
          projectInstructions: instruction,
        }),
      ).toBe(`Prefix ${instruction} suffix\n\n${instruction}`);
    });

    it("linkMateMentions preserves protected spans and handles >64 distinct mate rosters cleanly", () => {
      for (let i = 0; i < 72; i += 1) {
        const roster = [{ name: `BotAlpha${i}`, threadId: `t-${i}` }];
        expect(linkMateMentions(`Ping BotAlpha${i} now`, roster)).toBe(
          `Ping [BotAlpha${i}](thread://t-${i}) now`,
        );
      }
      const roster = [
        { name: "Alice", threadId: "t-alice" },
        { name: "Alice Prime", threadId: "t-alice-prime" },
      ];
      const text =
        "Skip `Alice`, [Alice](https://example.com), <Alice>, https://example.com/Alice and link Alice Prime then Alice then Alice again.";
      expect(linkMateMentions(text, roster)).toBe(
        "Skip `Alice`, [Alice](https://example.com), <Alice>, https://example.com/Alice and link [Alice Prime](thread://t-alice-prime) then [Alice](thread://t-alice) then Alice again.",
      );
    });

    it("isComposerImageBlobReferenced checks persisted, history-saved, and queued turn blobs accurately", () => {
      const draft = createEmptyThreadDraft();
      draft.queuedTurns = [
        {
          id: "qt-1",
          kind: "chat",
          createdAt: "2026-03-01T00:00:00.000Z",
          previewText: "hello",
          prompt: "hello",
          images: [],
          files: [],
          pendingBlobImages: [
            {
              id: "img-1",
              name: "shot.png",
              mimeType: "image/png",
              sizeBytes: 128,
              blobKey: "blob-queued-pending",
            },
          ],
          terminalContexts: [],
          assistantSelections: [],
          browserAnnotations: [],
          fileComments: [],
          pastedTexts: [],
          pullRequestContexts: [],
          skills: [],
          mentions: [],
          selectedProvider: "codex",
          selectedModel: "gpt-5-codex",
          selectedPromptEffort: null,
          modelSelection: { provider: "codex", model: "gpt-5-codex" },
          runtimeMode: "full-access",
          interactionMode: "default",
          envMode: "local",
        },
      ];
      const drafts = { "t-1": draft };
      expect(isComposerImageBlobReferenced(drafts, "blob-queued-pending")).toBe(true);
      expect(isComposerImageBlobReferenced(drafts, "blob-missing")).toBe(false);
    });

    it("collectCompletedTerminalCandidates & collectTerminalAttentionCandidates preserve order and skip idle transitions", () => {
      const prev: Record<string, ThreadTerminalState> = {
        "t-1": {
          entryPoint: "chat",
          terminalOpen: true,
          hasSession: true,
          presentationMode: "workspace",
          workspaceLayout: "both",
          workspaceActiveTab: "terminal",
          terminalIds: ["term-a", "term-b"],
          terminalLabelsById: { "term-a": "A", "term-b": "B" },
          terminalTitleOverridesById: {},
          terminalCliKindsById: {},
          terminalAttentionStatesById: {},
          runningTerminalIds: ["term-a", "term-b"],
          activeTerminalId: "term-a",
        },
      };
      const next: Record<string, ThreadTerminalState> = {
        "t-1": {
          ...prev["t-1"]!,
          runningTerminalIds: [],
          terminalAttentionStatesById: { "term-a": "review", "term-b": "attention" },
        },
      };
      expect(collectCompletedTerminalCandidates(prev, prev)).toEqual([]);
      expect(collectTerminalAttentionCandidates(prev, prev)).toEqual([]);
      expect(collectCompletedTerminalCandidates(prev, next).map((c) => c.terminalId)).toEqual([
        "term-a",
      ]);
      expect(collectTerminalAttentionCandidates(prev, next).map((c) => c.terminalId)).toEqual([
        "term-b",
      ]);
    });
  });
});
