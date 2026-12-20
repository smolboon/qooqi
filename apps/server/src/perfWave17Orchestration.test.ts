// FILE: perfWave17Orchestration.test.ts
// Purpose: Regression and perf-guard coverage for Wave 17 orchestration & checkpointing hardening.
// Layer: Server orchestration & checkpointing tests.

import fs from "node:fs";

import * as NodeServices from "@effect/platform-node/NodeServices";
import {
  CheckpointRef,
  DEFAULT_SERVER_SETTINGS,
  EventId,
  MessageId,
  ProjectId,
  ThreadId,
  TurnId,
  type OrchestrationCommand,
  type OrchestrationEvent,
  type OrchestrationReadModel,
  type OrchestrationThread,
  type ProviderRuntimeEvent,
} from "@qooqi/contracts";
import {
  Effect,
  Exit,
  FileSystem,
  Layer,
  ManagedRuntime,
  Option,
  PubSub,
  Schema,
  Scope,
  Stream,
} from "effect";
import { afterEach, describe, expect, it, vi } from "vitest";

import { CheckpointDiffQueryLive } from "./checkpointing/Layers/CheckpointDiffQuery.ts";
import { CheckpointStoreLive } from "./checkpointing/Layers/CheckpointStore.ts";
import { CheckpointDiffQuery } from "./checkpointing/Services/CheckpointDiffQuery.ts";
import { CheckpointStore } from "./checkpointing/Services/CheckpointStore.ts";
import {
  checkpointRefForThreadTurn,
  checkpointRefForThreadTurnInManagedFamily,
} from "./checkpointing/Utils.ts";
import { ServerConfig } from "./config.ts";
import { GitCore, type GitCoreShape } from "./git/Services/GitCore.ts";
import { GitManager, type GitManagerShape } from "./git/Services/GitManager.ts";
import { threadHasCheckpointRevertInProgress } from "./orchestration/commandInvariants.ts";
import { OrchestrationProjectionPipelineLive } from "./orchestration/Layers/ProjectionPipeline.ts";
import {
  decodeOptionRowWithSchemaFallback,
  decodeRowsWithSchemaFallback,
  FAST_DECODE_FALLBACK,
} from "./orchestration/Layers/projectionRowDecoders.ts";
import { OrchestrationProjectionSnapshotQueryLive } from "./orchestration/Layers/ProjectionSnapshotQuery.ts";
import { SidechatExpiryReactorLive } from "./orchestration/Layers/SidechatExpiryReactor.ts";
import { ThreadGitMetadataReactorLive } from "./orchestration/Layers/ThreadGitMetadataReactor.ts";
import { createEmptyReadModel, projectEvent } from "./orchestration/projector.ts";
import { projectProviderRuntimeActivities } from "./orchestration/providerRuntimeActivityProjection.ts";
import {
  isProviderRuntimeCommandProgressEvent,
  isProviderRuntimeProgressEvent,
  providerRuntimeCommandProgressKey,
  providerRuntimeProgressKey,
} from "./orchestration/providerRuntimeProgressCoalescing.ts";
import {
  OrchestrationEngineService,
  type OrchestrationEngineShape,
} from "./orchestration/Services/OrchestrationEngine.ts";
import { OrchestrationProjectionPipeline } from "./orchestration/Services/ProjectionPipeline.ts";
import {
  ProjectionSnapshotQuery,
  type ProjectionSnapshotQueryShape,
} from "./orchestration/Services/ProjectionSnapshotQuery.ts";
import { SidechatExpiryReactor } from "./orchestration/Services/SidechatExpiryReactor.ts";
import { ThreadGitMetadataReactor } from "./orchestration/Services/ThreadGitMetadataReactor.ts";
import { ManagedAttachmentRepositoryLive } from "./persistence/Layers/ManagedAttachments.ts";
import { OrchestrationEventStoreLive } from "./persistence/Layers/OrchestrationEventStore.ts";
import { ProviderRuntimeEventRepository } from "./persistence/Services/ProviderRuntimeEvents.ts";
import { SqlitePersistenceMemory } from "./persistence/Layers/Sqlite.ts";
import { ProviderService, type ProviderServiceShape } from "./provider/Services/ProviderService.ts";
import { ServerSettingsService, type ServerSettingsShape } from "./serverSettings.ts";

const NOW = "2026-04-01T12:00:00.000Z";

function makeBaseProjectAndThreadEvents(input: {
  readonly projectId: ProjectId;
  readonly threadId: ThreadId;
}): readonly [OrchestrationEvent, OrchestrationEvent] {
  const projectCreated: OrchestrationEvent = {
    sequence: 1,
    eventId: EventId.makeUnsafe("evt-project-created"),
    aggregateKind: "project",
    aggregateId: input.projectId,
    type: "project.created",
    occurredAt: NOW,
    commandId: null,
    causationEventId: null,
    correlationId: null,
    metadata: {},
    payload: {
      projectId: input.projectId,
      title: "Wave 17 Project",
      workspaceRoot: "/tmp/wave17-project",
      defaultModelSelection: { provider: "codex", model: "gpt-5.4" },
      scripts: [],
      createdAt: NOW,
      updatedAt: NOW,
    },
  };
  const threadCreated: OrchestrationEvent = {
    sequence: 2,
    eventId: EventId.makeUnsafe("evt-thread-created"),
    aggregateKind: "thread",
    aggregateId: input.threadId,
    type: "thread.created",
    occurredAt: NOW,
    commandId: null,
    causationEventId: null,
    correlationId: null,
    metadata: {},
    payload: {
      threadId: input.threadId,
      projectId: input.projectId,
      title: "Wave 17 Thread",
      modelSelection: { provider: "codex", model: "gpt-5.4" },
      runtimeMode: "full-access",
      interactionMode: "default",
      envMode: "local",
      branch: null,
      worktreePath: null,
      forkSourceThreadId: null,
      sidechatSourceThreadId: null,
      sidechatContext: null,
      sidechatLastActivityAt: null,
      sidechatExpiredAt: null,
      handoff: null,
      createdAt: NOW,
      updatedAt: NOW,
    },
  };
  return [projectCreated, threadCreated];
}

describe("Wave 17 orchestration & checkpointing hardening", () => {
  afterEach(() => {
    vi.restoreAllMocks();
  });

  it("skips attachments readdir completely on hot events without attachment side effects", async () => {
    const projectId = ProjectId.makeUnsafe("proj-hot-no-readdir");
    const threadId = ThreadId.makeUnsafe("thread-hot-no-readdir");
    const turnId = TurnId.makeUnsafe("turn-hot-no-readdir");
    const [projectCreated, threadCreated] = makeBaseProjectAndThreadEvents({
      projectId,
      threadId,
    });

    const readdirSpy = vi.spyOn(fs, "readdir");
    const readdirPromisesSpy = vi.spyOn(fs.promises, "readdir");

    const configLayer = ServerConfig.layerTest("/tmp/qooqi-w17-cwd", "/tmp/qooqi-w17-base").pipe(
      Layer.provide(NodeServices.layer),
    );
    const pipelineLayer = OrchestrationProjectionPipelineLive.pipe(
      Layer.provideMerge(OrchestrationEventStoreLive),
      Layer.provideMerge(ManagedAttachmentRepositoryLive),
      Layer.provideMerge(Layer.mergeAll(SqlitePersistenceMemory, configLayer, NodeServices.layer)),
    );

    const runtime = ManagedRuntime.make(pipelineLayer);
    try {
      await runtime.runPromise(
        Effect.gen(function* () {
          const pipeline = yield* OrchestrationProjectionPipeline;
          yield* pipeline.bootstrap;
          yield* pipeline.projectEvent(projectCreated);
          yield* pipeline.projectEvent(threadCreated);

          readdirSpy.mockClear();
          readdirPromisesSpy.mockClear();

          for (let index = 0; index < 50; index += 1) {
            yield* pipeline.projectHotEventInCurrentTransaction({
              sequence: 3 + index,
              eventId: EventId.makeUnsafe(`evt-delta-${index}`),
              aggregateKind: "thread",
              aggregateId: threadId,
              type: "thread.message-sent",
              occurredAt: NOW,
              commandId: null,
              causationEventId: null,
              correlationId: null,
              metadata: {},
              payload: {
                threadId,
                messageId: MessageId.makeUnsafe("msg-assistant-1"),
                role: "assistant",
                source: "native",
                text: `chunk-${index} `,
                turnId,
                streaming: true,
                createdAt: NOW,
                updatedAt: NOW,
              },
            });
          }

          yield* pipeline.projectHotEventInCurrentTransaction({
            sequence: 60,
            eventId: EventId.makeUnsafe("evt-meta-update"),
            aggregateKind: "thread",
            aggregateId: threadId,
            type: "thread.meta-updated",
            occurredAt: NOW,
            commandId: null,
            causationEventId: null,
            correlationId: null,
            metadata: {},
            payload: {
              threadId,
              title: "Updated Title",
              updatedAt: NOW,
            },
          });
        }),
      );

      expect(readdirSpy).not.toHaveBeenCalled();
      expect(readdirPromisesSpy).not.toHaveBeenCalled();
    } finally {
      await runtime.dispose();
    }
  });

  it("reads ServerSettings once per snapshot query and shares ModelSelection decoding", async () => {
    const projectId = ProjectId.makeUnsafe("proj-snap-settings");
    const threadId = ThreadId.makeUnsafe("thread-snap-settings");
    const [projectCreated, threadCreated] = makeBaseProjectAndThreadEvents({
      projectId,
      threadId,
    });

    let getSettingsCount = 0;
    const settingsLayer = Layer.succeed(ServerSettingsService, {
      start: Effect.void,
      ready: Effect.void,
      getSettings: Effect.sync(() => {
        getSettingsCount += 1;
        return DEFAULT_SERVER_SETTINGS;
      }),
      getSnapshot: Effect.succeed({ settings: DEFAULT_SERVER_SETTINGS, revision: 1 }),
      updateSettings: () => Effect.succeed(DEFAULT_SERVER_SETTINGS),
      streamChanges: Stream.empty,
      subscribeChanges: Effect.succeed(Stream.empty),
    } as unknown as ServerSettingsShape);

    const configLayer = ServerConfig.layerTest(
      "/tmp/qooqi-w17-snap-cwd",
      "/tmp/qooqi-w17-snap-base",
    ).pipe(Layer.provide(NodeServices.layer));
    const sharedPersistence = Layer.mergeAll(
      SqlitePersistenceMemory,
      configLayer,
      NodeServices.layer,
      settingsLayer,
    );
    const appLayer = Layer.mergeAll(
      OrchestrationProjectionPipelineLive.pipe(
        Layer.provideMerge(OrchestrationEventStoreLive),
        Layer.provideMerge(ManagedAttachmentRepositoryLive),
      ),
      OrchestrationProjectionSnapshotQueryLive,
    ).pipe(Layer.provideMerge(sharedPersistence));

    const runtime = ManagedRuntime.make(appLayer);
    try {
      await runtime.runPromise(
        Effect.gen(function* () {
          const pipeline = yield* OrchestrationProjectionPipeline;
          const query = yield* ProjectionSnapshotQuery;
          yield* pipeline.bootstrap;
          yield* pipeline.projectEvent(projectCreated);
          yield* pipeline.projectEvent(threadCreated);

          getSettingsCount = 0;
          const snapshot = yield* query.getSnapshot();
          expect(snapshot.projects).toHaveLength(1);
          expect(snapshot.threads).toHaveLength(1);
          expect(getSettingsCount).toBe(1);

          getSettingsCount = 0;
          const readModel = yield* query.getCommandReadModel();
          expect(readModel.threads).toHaveLength(1);
          expect(getSettingsCount).toBe(1);

          getSettingsCount = 0;
          const shell = yield* query.getShellSnapshot();
          expect(shell.threads).toHaveLength(1);
          expect(getSettingsCount).toBe(1);
        }),
      );
    } finally {
      await runtime.dispose();
    }
  });

  it("avoids JSON.stringify on small plain tool activity data while preserving boundary and non-plain semantics", () => {
    const threadId = ThreadId.makeUnsafe("thread-act-bounds");
    const turnId = TurnId.makeUnsafe("turn-act-bounds");

    // 1. content.delta fast-exits immediately.
    const deltaActivities = projectProviderRuntimeActivities(
      {
        type: "content.delta",
        eventId: EventId.makeUnsafe("evt-delta"),
        provider: "codex",
        createdAt: NOW,
        threadId,
        turnId,
        itemId: "item-delta",
        payload: { streamKind: "assistant_text", delta: "hello" },
      } as ProviderRuntimeEvent,
      1,
    );
    expect(deltaActivities).toEqual([]);

    // 2. Small plain JSON payload bypasses JSON.stringify completely.
    const plainData = {
      command: 'echo "hello\\world"\nline2',
      exitCode: 0,
      ok: true,
      nested: [1, 2.5, null, false, { tags: ["a", "b"] }],
    };
    const stringifySpy = vi.spyOn(JSON, "stringify");
    const plainActivities = projectProviderRuntimeActivities(
      {
        type: "item.completed",
        eventId: EventId.makeUnsafe("evt-plain"),
        provider: "claudeAgent",
        createdAt: NOW,
        threadId,
        turnId,
        itemId: "item-plain",
        payload: {
          itemType: "command_execution",
          status: "completed",
          title: "Run echo",
          data: plainData,
        },
      } as ProviderRuntimeEvent,
      2,
    );
    expect(stringifySpy).not.toHaveBeenCalled();
    expect((plainActivities[0]?.payload as { data?: unknown } | undefined)?.data).toBe(plainData);
    stringifySpy.mockRestore();

    // 3. Large payload exceeding 16,000 JSON chars triggers exact truncation metadata.
    const oversizedData = { stdout: "x".repeat(17_000) };
    const oversizedActivities = projectProviderRuntimeActivities(
      {
        type: "item.completed",
        eventId: EventId.makeUnsafe("evt-oversized"),
        provider: "claudeAgent",
        createdAt: NOW,
        threadId,
        turnId,
        itemId: "item-oversized",
        payload: {
          itemType: "command_execution",
          status: "completed",
          title: "Large output",
          data: oversizedData,
        },
      } as ProviderRuntimeEvent,
      3,
    );
    const boundedOversized = (
      oversizedActivities[0]?.payload as { data?: Record<string, unknown> } | undefined
    )?.data;
    expect(boundedOversized?.__qooqiTruncated).toBe(true);
    expect(boundedOversized?.originalJsonChars).toBe(JSON.stringify(oversizedData).length);

    // 4. Non-plain values (cycle, bigint, custom toJSON) fall back safely.
    const cyclic: Record<string, unknown> = { count: 42n };
    cyclic.self = cyclic;
    const cyclicActivities = projectProviderRuntimeActivities(
      {
        type: "item.completed",
        eventId: EventId.makeUnsafe("evt-cyclic"),
        provider: "codex",
        createdAt: NOW,
        threadId,
        turnId,
        itemId: "item-cyclic",
        payload: {
          itemType: "command_execution",
          status: "completed",
          title: "Cyclic",
          data: cyclic,
        },
      } as ProviderRuntimeEvent,
      4,
    );
    expect((cyclicActivities[0]?.payload as { data?: unknown } | undefined)?.data).toEqual({
      count: "42",
      self: "[Circular]",
    });

    const withHugeToJson = {
      toJSON: () => "z".repeat(17_000),
    };
    const toJsonActivities = projectProviderRuntimeActivities(
      {
        type: "item.completed",
        eventId: EventId.makeUnsafe("evt-tojson"),
        provider: "codex",
        createdAt: NOW,
        threadId,
        turnId,
        itemId: "item-tojson",
        payload: {
          itemType: "command_execution",
          status: "completed",
          title: "Custom toJSON",
          data: withHugeToJson,
        },
      } as ProviderRuntimeEvent,
      5,
    );
    const boundedToJson = (
      toJsonActivities[0]?.payload as { data?: Record<string, unknown> } | undefined
    )?.data;
    expect(boundedToJson?.__qooqiTruncated).toBe(true);
  });

  it("keeps boolean progress predicates in exact parity with serialized progress keys", () => {
    const threadId = ThreadId.makeUnsafe("thread-pred");
    const turnId = TurnId.makeUnsafe("turn-pred");
    const samples: ReadonlyArray<ProviderRuntimeEvent> = [
      {
        type: "content.delta",
        eventId: EventId.makeUnsafe("e-1"),
        provider: "codex",
        createdAt: NOW,
        threadId,
        turnId,
        payload: { streamKind: "assistant_text", delta: "hi" },
      } as ProviderRuntimeEvent,
      {
        type: "turn.diff.updated",
        eventId: EventId.makeUnsafe("e-2"),
        provider: "codex",
        createdAt: NOW,
        threadId,
        turnId,
        payload: { unifiedDiff: "" },
      } as ProviderRuntimeEvent,
      {
        type: "turn.diff.updated",
        eventId: EventId.makeUnsafe("e-3"),
        provider: "codex",
        createdAt: NOW,
        threadId,
        payload: { unifiedDiff: "" },
      } as ProviderRuntimeEvent,
      {
        type: "item.updated",
        eventId: EventId.makeUnsafe("e-4"),
        provider: "codex",
        createdAt: NOW,
        threadId,
        turnId,
        itemId: "cmd-1",
        payload: { itemType: "command_execution", status: "inProgress" },
      } as ProviderRuntimeEvent,
      {
        type: "item.updated",
        eventId: EventId.makeUnsafe("e-5"),
        provider: "codex",
        createdAt: NOW,
        threadId,
        itemId: "cmd-2",
        payload: { itemType: "command_execution", status: "inProgress" },
      } as ProviderRuntimeEvent,
      {
        type: "item.updated",
        eventId: EventId.makeUnsafe("e-6"),
        provider: "codex",
        createdAt: NOW,
        threadId,
        turnId,
        itemId: "collab-1",
        payload: { itemType: "collab_agent_tool_call", status: "inProgress" },
      } as ProviderRuntimeEvent,
      {
        type: "item.updated",
        eventId: EventId.makeUnsafe("e-7"),
        provider: "codex",
        createdAt: NOW,
        threadId,
        turnId,
        itemId: "cmd-done",
        payload: { itemType: "command_execution", status: "completed" },
      } as ProviderRuntimeEvent,
      {
        type: "tool.progress",
        eventId: EventId.makeUnsafe("e-8"),
        provider: "claudeAgent",
        createdAt: NOW,
        threadId,
        turnId,
        payload: { toolUseId: "tu-1", toolName: "Bash" },
      } as ProviderRuntimeEvent,
      {
        type: "tool.progress",
        eventId: EventId.makeUnsafe("e-9"),
        provider: "claudeAgent",
        createdAt: NOW,
        threadId,
        turnId,
        payload: { toolUseId: "tu-2", toolName: "Read" },
      } as ProviderRuntimeEvent,
    ];

    for (const sample of samples) {
      expect(isProviderRuntimeProgressEvent(sample)).toBe(
        providerRuntimeProgressKey(sample) !== undefined,
      );
      expect(isProviderRuntimeCommandProgressEvent(sample)).toBe(
        providerRuntimeCommandProgressKey(sample) !== undefined,
      );
    }
  });

  it("preserves exact tie-breaking in linear threadHasCheckpointRevertInProgress scan", () => {
    expect(
      threadHasCheckpointRevertInProgress({
        activities: [
          {
            id: EventId.makeUnsafe("a-1"),
            kind: "checkpoint.revert.started",
            createdAt: "2026-01-01T00:00:01.000Z",
            sequence: 5,
          },
          {
            id: EventId.makeUnsafe("a-2"),
            kind: "checkpoint.revert.succeeded",
            createdAt: "2026-01-01T00:00:01.000Z",
            sequence: 5,
          },
        ],
      }),
    ).toBe(false);

    expect(
      threadHasCheckpointRevertInProgress({
        activities: [
          {
            id: EventId.makeUnsafe("b-1"),
            kind: "checkpoint.revert.succeeded",
            createdAt: "2026-01-01T00:00:01.000Z",
            sequence: 5,
          },
          {
            id: EventId.makeUnsafe("b-2"),
            kind: "checkpoint.revert.started",
            createdAt: "2026-01-01T00:00:02.000Z",
            sequence: 5,
          },
        ],
      }),
    ).toBe(true);

    expect(
      threadHasCheckpointRevertInProgress({
        activities: [
          {
            id: EventId.makeUnsafe("c-1"),
            kind: "checkpoint.revert.failed",
            createdAt: "2026-01-01T00:00:09.000Z",
          },
          {
            id: EventId.makeUnsafe("c-2"),
            kind: "checkpoint.revert.started",
            createdAt: "2026-01-01T00:00:01.000Z",
            sequence: 0,
          },
        ],
      }),
    ).toBe(true);
  });

  it("caches sync Exit decoders in projectionRowDecoders fallback paths", () => {
    const RowSchema = Schema.Struct({ id: Schema.String, count: Schema.Number });
    const tryFast = (raw: unknown) => {
      const record = raw as { id?: unknown; count?: unknown; fast?: unknown };
      if (
        record.fast === true &&
        typeof record.id === "string" &&
        typeof record.count === "number"
      ) {
        return { id: record.id, count: record.count };
      }
      return FAST_DECODE_FALLBACK;
    };

    const decoded = Effect.runSync(
      decodeRowsWithSchemaFallback(
        [
          { id: "r1", count: 1, fast: true },
          { id: "r2", count: 2 },
          { id: "r3", count: 3, fast: true },
        ],
        tryFast,
        RowSchema,
      ),
    );
    expect(decoded).toEqual([
      { id: "r1", count: 1 },
      { id: "r2", count: 2 },
      { id: "r3", count: 3 },
    ]);

    const failed = Effect.runSyncExit(
      decodeRowsWithSchemaFallback([{ id: "bad", count: "not-a-number" }], tryFast, RowSchema),
    );
    expect(Exit.isFailure(failed)).toBe(true);

    const optSome = Effect.runSync(
      decodeOptionRowWithSchemaFallback([{ id: "opt", count: 7 }], tryFast, RowSchema),
    );
    expect(Option.getOrUndefined(optSome)).toEqual({ id: "opt", count: 7 });
    const optNone = Effect.runSync(decodeOptionRowWithSchemaFallback([], tryFast, RowSchema));
    expect(Option.isNone(optNone)).toBe(true);
  });

  it("upserts sorted/unsorted checkpoints and retains reverted messages accurately in projector", () => {
    const projectId = ProjectId.makeUnsafe("proj-proj");
    const threadId = ThreadId.makeUnsafe("thread-proj");
    const [projectCreated, threadCreated] = makeBaseProjectAndThreadEvents({
      projectId,
      threadId,
    });

    let model = createEmptyReadModel(NOW);
    model = Effect.runSync(projectEvent(model, projectCreated));
    model = Effect.runSync(projectEvent(model, threadCreated));

    // Insert out-of-order turn counts 3, 1, 2 and verify sorted order.
    for (const [seq, turnNum] of [
      [3, 3],
      [4, 1],
      [5, 2],
    ] as const) {
      model = Effect.runSync(
        projectEvent(model, {
          sequence: seq,
          eventId: EventId.makeUnsafe(`evt-cp-${seq}`),
          aggregateKind: "thread",
          aggregateId: threadId,
          type: "thread.turn-diff-completed",
          occurredAt: NOW,
          commandId: null,
          causationEventId: null,
          correlationId: null,
          metadata: {},
          payload: {
            threadId,
            turnId: TurnId.makeUnsafe(`turn-${turnNum}`),
            checkpointTurnCount: turnNum,
            checkpointRef: checkpointRefForThreadTurn(threadId, turnNum),
            status: "ready",
            files: [],
            assistantMessageId: null,
            completedAt: NOW,
          },
        }),
      );
    }

    const threadAfterOrder = model.threads[0]!;
    expect(threadAfterOrder.checkpoints.map((cp) => cp.checkpointTurnCount)).toEqual([1, 2, 3]);

    // A later placeholder ("missing") must not overwrite an existing "ready" checkpoint.
    model = Effect.runSync(
      projectEvent(model, {
        sequence: 6,
        eventId: EventId.makeUnsafe("evt-cp-placeholder"),
        aggregateKind: "thread",
        aggregateId: threadId,
        type: "thread.turn-diff-completed",
        occurredAt: NOW,
        commandId: null,
        causationEventId: null,
        correlationId: null,
        metadata: {},
        payload: {
          threadId,
          turnId: TurnId.makeUnsafe("turn-2"),
          checkpointTurnCount: 2,
          checkpointRef: checkpointRefForThreadTurn(threadId, 2),
          status: "missing",
          files: [],
          assistantMessageId: null,
          completedAt: NOW,
        },
      }),
    );
    expect(model.threads[0]!.checkpoints.find((cp) => cp.turnId === "turn-2")?.status).toBe(
      "ready",
    );

    // Verify hand-crafted unsorted checkpoints still sort identically.
    const unsortedModel: OrchestrationReadModel = {
      ...model,
      threads: [
        {
          ...model.threads[0]!,
          checkpoints: [model.threads[0]!.checkpoints[2]!, model.threads[0]!.checkpoints[0]!],
        },
      ],
    };
    const resorted = Effect.runSync(
      projectEvent(unsortedModel, {
        sequence: 7,
        eventId: EventId.makeUnsafe("evt-cp-unsorted"),
        aggregateKind: "thread",
        aggregateId: threadId,
        type: "thread.turn-diff-completed",
        occurredAt: NOW,
        commandId: null,
        causationEventId: null,
        correlationId: null,
        metadata: {},
        payload: {
          threadId,
          turnId: TurnId.makeUnsafe("turn-2"),
          checkpointTurnCount: 2,
          checkpointRef: checkpointRefForThreadTurn(threadId, 2),
          status: "ready",
          files: [],
          assistantMessageId: null,
          completedAt: NOW,
        },
      }),
    );
    expect(resorted.threads[0]!.checkpoints.map((cp) => cp.checkpointTurnCount)).toEqual([1, 2, 3]);
  });

  it("chunks large Windows-unsafe path lists in CheckpointStore and ignores temp-dir removal failures", async () => {
    const resetChunks: Array<ReadonlyArray<string>> = [];
    const manyPaths = Array.from(
      { length: 450 },
      (_, index) => `packages/feature-${index}/src/deeply/nested/component-${index}.ts`,
    );
    const syntheticDiff = manyPaths
      .map(
        (filePath) =>
          `diff --git a/${filePath} b/${filePath}\n--- a/${filePath}\n+++ b/${filePath}\n@@ -1 +1 @@\n-old\n+new\n`,
      )
      .join("");

    const execute = vi.fn<GitCoreShape["execute"]>((input) => {
      const cmd = input.args[0];
      if (cmd === "rev-parse" && input.args[1] === "--verify") {
        return Effect.succeed({ code: 0, stdout: "commit-oid-123\n", stderr: "" });
      }
      if (cmd === "cat-file") {
        return Effect.succeed({ code: 1, stdout: "", stderr: "" });
      }
      if (cmd === "diff") {
        if (input.args.includes("--name-only")) {
          return Effect.succeed({ code: 0, stdout: `${manyPaths.join("\0")}\0`, stderr: "" });
        }
        return Effect.succeed({ code: 0, stdout: syntheticDiff, stderr: "" });
      }
      if (cmd === "apply") {
        return Effect.succeed({ code: 0, stdout: "", stderr: "" });
      }
      if (cmd === "reset") {
        const dashIndex = input.args.indexOf("--");
        resetChunks.push(input.args.slice(dashIndex + 1));
        return Effect.succeed({ code: 0, stdout: "", stderr: "" });
      }
      return Effect.succeed({ code: 0, stdout: "", stderr: "" });
    });

    let removeAttempts = 0;
    const failingRemoveFs = Layer.effect(
      FileSystem.FileSystem,
      Effect.gen(function* () {
        const base = yield* FileSystem.FileSystem;
        return {
          ...base,
          makeTempDirectory: () => Effect.succeed("/tmp/qooqi-w17-virtual-temp"),
          writeFileString: () => Effect.void,
          remove: () => {
            removeAttempts += 1;
            return Effect.fail({
              _tag: "PlatformError",
              reason: { _tag: "PermissionDenied", message: "EBUSY simulated Windows lock" },
            } as unknown as Parameters<typeof Effect.fail>[0] extends never
              ? never
              : FileSystem.FileSystem["remove"] extends (
                    ...args: never[]
                  ) => Effect.Effect<void, infer E>
                ? E
                : never);
          },
        };
      }),
    ).pipe(Layer.provide(NodeServices.layer));

    const storeLayer = CheckpointStoreLive.pipe(
      Layer.provideMerge(
        Layer.succeed(GitCore, {
          execute,
        } as unknown as GitCoreShape),
      ),
      Layer.provideMerge(failingRemoveFs),
      Layer.provideMerge(NodeServices.layer),
    );

    const runtime = ManagedRuntime.make(storeLayer);
    try {
      const reversed = await runtime.runPromise(
        Effect.gen(function* () {
          const store = yield* CheckpointStore;
          return yield* store.reverseCheckpointDiff({
            cwd: "/repo",
            fromCheckpointRef: CheckpointRef.makeUnsafe("refs/qooqi/checkpoints/t/turn/0"),
            toCheckpointRef: CheckpointRef.makeUnsafe("refs/qooqi/checkpoints/t/turn/1"),
          });
        }),
      );

      expect(reversed).toBe(true);
      expect(removeAttempts).toBe(1);
      // 450 long paths (~27KB) must be chunked into multiple `git reset` calls.
      expect(resetChunks.length).toBeGreaterThan(1);
      expect(resetChunks.flat()).toEqual(manyPaths);
      for (const chunk of resetChunks) {
        const approxCmdChars = chunk.reduce((sum, entry) => sum + entry.length + 3, 0);
        expect(approxCmdChars).toBeLessThanOrEqual(8_500);
      }
    } finally {
      await runtime.dispose();
    }
  });

  it("selects the earliest managed baseline ref lazily in CheckpointDiffQuery", async () => {
    const threadId = ThreadId.makeUnsafe("thread-diff-lazy");
    const projectId = ProjectId.makeUnsafe("proj-diff-lazy");
    let diffCalls: Array<{ from: string; to: string }> = [];

    const managedRef2 = checkpointRefForThreadTurnInManagedFamily(
      CheckpointRef.makeUnsafe("refs/qooqi/checkpoints/managed/turn/2"),
      threadId,
      2,
    );
    const ref2 = CheckpointRef.makeUnsafe("refs/qooqi/checkpoints/managed/turn/2");
    const ref1 = CheckpointRef.makeUnsafe("refs/qooqi/checkpoints/managed/turn/1");

    const queryLayer = CheckpointDiffQueryLive.pipe(
      Layer.provideMerge(
        Layer.succeed(ProjectionSnapshotQuery, {
          getThreadCheckpointContext: () =>
            Effect.succeed(
              Option.some({
                threadId,
                projectId,
                worktreePath: "/repo",
                workingDirectory: null,
                projectWorkspaceRoot: "/repo",
                checkpoints: [
                  {
                    turnId: TurnId.makeUnsafe("turn-2"),
                    checkpointTurnCount: 2,
                    checkpointRef: managedRef2 ?? ref2,
                    status: "ready",
                    files: [],
                    assistantMessageId: null,
                    completedAt: NOW,
                  },
                  {
                    turnId: TurnId.makeUnsafe("turn-1"),
                    checkpointTurnCount: 1,
                    checkpointRef: ref1,
                    status: "ready",
                    files: [],
                    assistantMessageId: null,
                    completedAt: NOW,
                  },
                ],
              }),
            ),
        } as unknown as ProjectionSnapshotQueryShape),
      ),
      Layer.provideMerge(
        Layer.succeed(CheckpointStore, {
          hasCheckpointRef: () => Effect.succeed(false),
          diffCheckpoints: (input: { fromCheckpointRef: string; toCheckpointRef: string }) => {
            diffCalls.push({ from: input.fromCheckpointRef, to: input.toCheckpointRef });
            return Effect.succeed("diff --git a/a.ts b/a.ts\n");
          },
        } as unknown as typeof CheckpointStore.Service),
      ),
      Layer.provideMerge(
        Layer.succeed(ProviderRuntimeEventRepository, {
          findLatestTurnDiffPatch: () => Effect.succeed(Option.none()),
        } as unknown as typeof ProviderRuntimeEventRepository.Service),
      ),
    );

    const runtime = ManagedRuntime.make(queryLayer);
    try {
      await runtime.runPromise(
        Effect.gen(function* () {
          const diffQuery = yield* CheckpointDiffQuery;
          const res = yield* diffQuery.getTurnDiff({
            threadId,
            fromTurnCount: 0,
            toTurnCount: 1,
          });
          expect(res.diff).toContain("diff --git");
        }),
      );
      expect(diffCalls).toHaveLength(1);
      expect(diffCalls[0]?.to).toBe(ref1);
    } finally {
      await runtime.dispose();
    }
  });

  it("unrefs live SidechatExpiryReactor timers so shutdown is never blocked", async () => {
    const threadId = ThreadId.makeUnsafe("thread-sidechat-unref");
    const projectId = ProjectId.makeUnsafe("proj-sidechat-unref");
    const sidechatThread: OrchestrationThread = {
      id: threadId,
      projectId,
      title: "Sidechat",
      modelSelection: { provider: "codex", model: "gpt-5.4" },
      runtimeMode: "full-access",
      interactionMode: "default",
      envMode: "local",
      branch: null,
      worktreePath: null,
      workingDirectory: null,
      associatedWorktreePath: null,
      associatedWorktreeBranch: null,
      associatedWorktreeRef: null,
      createBranchFlowCompleted: false,
      isPinned: false,
      parentThreadId: null,
      creationSource: null,
      sourceThreadId: null,
      sourceTurnId: null,
      gatewayOperationId: null,
      gatewayOperationIndex: null,
      subagentAgentId: null,
      subagentNickname: null,
      subagentRole: null,
      forkSourceThreadId: null,
      sidechatSourceThreadId: ThreadId.makeUnsafe("parent-thread"),
      sidechatContext: null,
      sidechatLastActivityAt: new Date().toISOString(),
      sidechatExpiredAt: null,
      lastKnownPr: null,
      pullRequests: [],
      latestTurn: null,
      createdAt: NOW,
      updatedAt: NOW,
      archivedAt: null,
      settledAt: null,
      usageLimitRecoverySource: null,
      usageLimitRecovery: null,
      usageLimitRecoveryCancelledAt: null,
      usageLimitRecoveryCancelledTurnId: null,
      usageLimitRecoveryLastResetAt: null,
      snoozedUntil: null,
      snoozeReminderAt: null,
      deletedAt: null,
      handoff: null,
      latestUserMessageAt: null,
      latestHumanMessageAt: null,
      hasPendingApprovals: false,
      hasPendingUserInput: false,
      hasActionableProposedPlan: false,
      messages: [],
      proposedPlans: [],
      activities: [],
      pendingInteractions: [],
      checkpoints: [],
      session: null,
    };

    let unrefCalls = 0;
    const origSetTimeout = globalThis.setTimeout;
    vi.spyOn(globalThis, "setTimeout").mockImplementation(((
      callback: (...args: unknown[]) => void,
      ms?: number,
      ...args: unknown[]
    ) => {
      const handle = origSetTimeout(callback, ms, ...args);
      const origUnref = handle.unref?.bind(handle);
      handle.unref = () => {
        unrefCalls += 1;
        return origUnref ? origUnref() : handle;
      };
      return handle;
    }) as typeof setTimeout);

    const reactorLayer = SidechatExpiryReactorLive.pipe(
      Layer.provideMerge(
        Layer.succeed(OrchestrationEngineService, {
          getReadModel: () =>
            Effect.succeed({
              snapshotSequence: 1,
              spaces: [],
              projects: [],
              threads: [sidechatThread],
              updatedAt: NOW,
            }),
          subscribeDomainEvents: Effect.succeed(Stream.empty),
          dispatch: () => Effect.succeed({ sequence: 1 }),
        } as unknown as OrchestrationEngineShape),
      ),
      Layer.provideMerge(
        Layer.succeed(ProviderService, {
          stopSession: () => Effect.void,
        } as unknown as ProviderServiceShape),
      ),
      Layer.provideMerge(
        Layer.succeed(ServerSettingsService, {
          start: Effect.void,
          ready: Effect.void,
          getSettings: Effect.succeed({
            ...DEFAULT_SERVER_SETTINGS,
            sidechatExpiry: "1h" as const,
          }),
          updateSettings: () => Effect.succeed(DEFAULT_SERVER_SETTINGS),
          streamChanges: Stream.empty,
          subscribeChanges: Effect.succeed(Stream.empty),
        } as unknown as ServerSettingsShape),
      ),
    );

    const runtime = ManagedRuntime.make(reactorLayer);
    const scope = await runtime.runPromise(Scope.make());
    try {
      await runtime.runPromise(
        Effect.gen(function* () {
          const reactor = yield* SidechatExpiryReactor;
          yield* reactor.start;
        }).pipe(Scope.provide(scope)),
      );
      expect(unrefCalls).toBeGreaterThanOrEqual(1);
    } finally {
      await runtime.runPromise(Scope.close(scope, Exit.void));
      await runtime.dispose();
    }
  });

  it("bounds orphaned turn starts in ThreadGitMetadataReactor so shared workspaces recover", async () => {
    const sharedProjectId = ProjectId.makeUnsafe("proj-git-shared");
    const targetThreadId = ThreadId.makeUnsafe("thread-git-fresh");
    const leakedThreadId = ThreadId.makeUnsafe("thread-git-leaked");
    const dispatched: OrchestrationCommand[] = [];
    const pubsub = await Effect.runPromise(PubSub.unbounded<ProviderRuntimeEvent>());

    const reactorLayer = ThreadGitMetadataReactorLive.pipe(
      Layer.provideMerge(
        Layer.succeed(OrchestrationEngineService, {
          dispatch: (cmd: OrchestrationCommand) =>
            Effect.sync(() => {
              dispatched.push(cmd);
              return { sequence: dispatched.length };
            }),
        } as unknown as OrchestrationEngineShape),
      ),
      Layer.provideMerge(
        Layer.succeed(ProjectionSnapshotQuery, {
          getThreadShellById: (threadId: ThreadId) =>
            Effect.succeed(
              Option.some({
                id: threadId,
                projectId:
                  threadId === targetThreadId || threadId === leakedThreadId
                    ? sharedProjectId
                    : ProjectId.makeUnsafe(`proj-${threadId}`),
                envMode: "local",
                worktreePath: null,
                workingDirectory: null,
                branch: "main",
                lastKnownPr: null,
                pullRequests: [],
              }),
            ),
          getProjectShellById: (projectId: ProjectId) =>
            Effect.succeed(
              Option.some({
                id: projectId,
                workspaceRoot:
                  projectId === sharedProjectId ? "/shared/repo-a" : `/other/${projectId}`,
                kind: "project",
              }),
            ),
        } as unknown as ProjectionSnapshotQueryShape),
      ),
      Layer.provideMerge(
        Layer.succeed(ProviderService, {
          streamEvents: Stream.fromPubSub(pubsub),
        } as unknown as ProviderServiceShape),
      ),
      Layer.provideMerge(
        Layer.succeed(GitCore, {
          readBranchContext: () =>
            Effect.succeed({
              isRepo: true,
              branch: "feat/recovered",
              upstreamRef: null,
            }),
        } as unknown as GitCoreShape),
      ),
      Layer.provideMerge(
        Layer.succeed(GitManager, {
          pullRequestForBranch: () => Effect.succeed(null),
        } as unknown as GitManagerShape),
      ),
    );

    const runtime = ManagedRuntime.make(reactorLayer);
    const scope = await runtime.runPromise(Scope.make());
    try {
      const reactor = await runtime.runPromise(Effect.service(ThreadGitMetadataReactor));
      await runtime.runPromise(reactor.start.pipe(Scope.provide(scope)));
      // Allow the forked PubSub subscription fiber to attach before publishing.
      await new Promise((resolve) => setTimeout(resolve, 10));

      // Leak one turn.started in `/shared/repo-a`, then push >256 turns in other repos
      // so bounded LRU eviction reaps the leaked slot and `/shared/repo-a` recovers.
      await runtime.runPromise(
        Effect.gen(function* () {
          yield* PubSub.publish(pubsub, {
            type: "turn.started",
            eventId: EventId.makeUnsafe("evt-leaked-start"),
            provider: "codex",
            createdAt: NOW,
            threadId: leakedThreadId,
            turnId: TurnId.makeUnsafe("turn-leaked"),
            payload: {},
          } as ProviderRuntimeEvent);

          for (let index = 0; index < 260; index += 1) {
            yield* PubSub.publish(pubsub, {
              type: "turn.started",
              eventId: EventId.makeUnsafe(`evt-orphan-${index}`),
              provider: "codex",
              createdAt: NOW,
              threadId: ThreadId.makeUnsafe(`thread-orphan-${index}`),
              turnId: TurnId.makeUnsafe(`turn-orphan-${index}`),
              payload: {},
            } as ProviderRuntimeEvent);
          }

          yield* PubSub.publish(pubsub, {
            type: "turn.started",
            eventId: EventId.makeUnsafe("evt-target-start"),
            provider: "codex",
            createdAt: NOW,
            threadId: targetThreadId,
            turnId: TurnId.makeUnsafe("turn-target"),
            payload: {},
          } as ProviderRuntimeEvent);
          yield* PubSub.publish(pubsub, {
            type: "turn.completed",
            eventId: EventId.makeUnsafe("evt-target-done"),
            provider: "codex",
            createdAt: NOW,
            threadId: targetThreadId,
            turnId: TurnId.makeUnsafe("turn-target"),
            payload: { state: "completed" },
          } as ProviderRuntimeEvent);
        }),
      );

      const deadline = Date.now() + 2_000;
      while (dispatched.length === 0 && Date.now() < deadline) {
        await new Promise((resolve) => setTimeout(resolve, 10));
      }
      await runtime.runPromise(reactor.drain);
      expect(dispatched.some((cmd) => cmd.type === "thread.meta.update")).toBe(true);
    } finally {
      await runtime.runPromise(Scope.close(scope, Exit.void));
      await runtime.dispose();
    }
  });
});
