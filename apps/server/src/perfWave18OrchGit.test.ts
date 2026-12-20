import * as fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import zlib from "node:zlib";

import * as NodeServices from "@effect/platform-node/NodeServices";
import {
  CommandId,
  DEFAULT_PROVIDER_INTERACTION_MODE,
  DEFAULT_SERVER_SETTINGS,
  EventId,
  MessageId,
  ProjectId,
  RuntimeItemId,
  ThreadId,
  TurnId,
  type OrchestrationMessage,
  type OrchestrationThread,
  type ProjectImportProvider,
  type ProviderInstanceId,
  type ProviderRuntimeEvent,
} from "@qooqi/contracts";
import { Effect, FileSystem, Layer, Option, Path, PubSub, Stream } from "effect";
import * as SqlClient from "effect/unstable/sql/SqlClient";
import { afterEach, describe, expect, it, vi } from "vitest";

import { CheckpointStoreLive } from "./checkpointing/Layers/CheckpointStore.ts";
import { checkpointRefForThreadTurn } from "./checkpointing/Utils.ts";
import { ServerConfig } from "./config.ts";
import { GitCoreLive } from "./git/Layers/GitCore.ts";
import { makeGitManager } from "./git/Layers/GitManager.ts";
import { GitCore, type GitCoreShape } from "./git/Services/GitCore.ts";
import { GitHubCli, type GitHubCliShape } from "./git/Services/GitHubCli.ts";
import { TextGeneration, type TextGenerationShape } from "./git/Services/TextGeneration.ts";
import {
  captureRemoteHandoffGit,
  cleanupRemoteHandoffGit,
  describeRemoteHandoffGitDestination,
  readRemoteHandoffGitOwnership,
  restoreRemoteHandoffGit,
} from "./git/remoteHandoffGit.ts";
import { CheckpointReactorLive } from "./orchestration/Layers/CheckpointReactor.ts";
import { OrchestrationEngineLive } from "./orchestration/Layers/OrchestrationEngine.ts";
import { OrchestrationProjectionPipelineLive } from "./orchestration/Layers/ProjectionPipeline.ts";
import { OrchestrationProjectionSnapshotQueryLive } from "./orchestration/Layers/ProjectionSnapshotQuery.ts";
import { RuntimeReceiptBusLive } from "./orchestration/Layers/RuntimeReceiptBus.ts";
import { TurnCheckpointCoordinatorLive } from "./orchestration/Layers/TurnCheckpointCoordinator.ts";
import { CheckpointReactor } from "./orchestration/Services/CheckpointReactor.ts";
import { OrchestrationEngineService } from "./orchestration/Services/OrchestrationEngine.ts";
import type { ProjectionSnapshotQueryShape } from "./orchestration/Services/ProjectionSnapshotQuery.ts";
import { threadArchiveChunks } from "./orchestration/exportThreadArchive.ts";
import { makeImportThreadHandler } from "./orchestration/importThreadRoute.ts";
import {
  buildProjectImportCatalog,
  compareImportThreads,
} from "./orchestration/projectImportCatalog.ts";
import { pageProjectImportThreads } from "./orchestration/projectImportLookup.ts";
import { findImportGitWorkspace } from "./orchestration/projectImportPaths.ts";
import {
  MAX_CACHED_IMPORT_PROJECTS,
  makeProjectImportHandlers,
} from "./orchestration/projectImportRoute.ts";
import { detectCreatedPullRequestUrls } from "./orchestration/pullRequestCommandDetection.ts";
import { readQuitResumeRecord } from "./orchestration/quitResume.ts";
import { OrchestrationCommandReceiptRepositoryLive } from "./persistence/Layers/OrchestrationCommandReceipts.ts";
import { OrchestrationEventStoreLive } from "./persistence/Layers/OrchestrationEventStore.ts";
import { ProviderRuntimeEventRepositoryLive } from "./persistence/Layers/ProviderRuntimeEvents.ts";
import { SqlitePersistenceMemory } from "./persistence/Layers/Sqlite.ts";
import { ProviderRuntimeEventRepository } from "./persistence/Services/ProviderRuntimeEvents.ts";
import type { ProjectImportRepository } from "./persistence/projectImportRepository.ts";
import type { ProviderAdapterRegistryShape } from "./provider/Services/ProviderAdapterRegistry.ts";
import { ProviderService, type ProviderServiceShape } from "./provider/Services/ProviderService.ts";
import type { NativeProjectImportCatalog } from "./provider/projectImportTypes.ts";
import { ServerSettingsService, type ServerSettingsShape } from "./serverSettings.ts";

afterEach(() => {
  vi.restoreAllMocks();
});

describe("Wave 18 orchestration, import, git & handoff hardening", () => {
  it("eliminates superseded json_extract SQL on Codex/Claude file_change bursts and N+1 peer scans on revert", async () => {
    const tmpRepo = await fs.mkdtemp(path.join(os.tmpdir(), "qooqi-w18-cp-"));
    try {
      const sqlLog: string[] = [];
      const trackedSqlite = Layer.effect(
        SqlClient.SqlClient,
        Effect.gen(function* () {
          const inner = yield* SqlClient.SqlClient;
          return new Proxy(inner, {
            apply(target, thisArg, argArray) {
              const raw = argArray[0];
              if (Array.isArray(raw)) sqlLog.push(raw.join("?"));
              return Reflect.apply(
                target as unknown as (...args: unknown[]) => unknown,
                thisArg,
                argArray,
              );
            },
            get(target, prop, receiver) {
              if (prop === "unsafe") {
                return (query: string, params?: ReadonlyArray<unknown>) => {
                  sqlLog.push(query);
                  return target.unsafe(query, params as never);
                };
              }
              return Reflect.get(target, prop, receiver);
            },
          }) as SqlClient.SqlClient;
        }),
      ).pipe(Layer.provide(SqlitePersistenceMemory));

      const runtimeEvents = Effect.runSync(PubSub.unbounded<ProviderRuntimeEvent>());
      const providerService = {
        startSession: () => Effect.die("unused"),
        sendTurn: () => Effect.die("unused"),
        interruptTurn: () => Effect.die("unused"),
        steerSubagent: () => Effect.die("unused"),
        respondToRequest: () => Effect.die("unused"),
        respondToUserInput: () => Effect.die("unused"),
        stopSession: () => Effect.die("unused"),
        listSessions: () => Effect.succeed([]),
        getPersistedSessionProfile: () => Effect.succeed(undefined),
        getCapabilities: (provider: string) =>
          Effect.succeed({
            sessionModelSwitch: "in-session" as const,
            ...(provider === "codex" ? { supportsLiveTurnDiffPatch: true } : {}),
          }),
        rollbackConversation: () => Effect.void,
        compactThread: () => Effect.die("unused"),
        closeRuntimeEvents: Effect.void,
        streamEvents: Stream.fromPubSub(runtimeEvents),
      } as unknown as ProviderServiceShape;
      const serverConfigLayer = ServerConfig.layerTest(process.cwd(), { prefix: "w18-cp-" });
      const orchLayer = OrchestrationEngineLive.pipe(
        Layer.provide(OrchestrationProjectionPipelineLive),
        Layer.provide(OrchestrationEventStoreLive),
        Layer.provide(OrchestrationCommandReceiptRepositoryLive),
      );
      const appLayer = CheckpointReactorLive.pipe(
        Layer.provideMerge(orchLayer),
        Layer.provideMerge(OrchestrationProjectionSnapshotQueryLive),
        Layer.provideMerge(RuntimeReceiptBusLive),
        Layer.provideMerge(TurnCheckpointCoordinatorLive),
        Layer.provideMerge(ProviderRuntimeEventRepositoryLive),
        Layer.provideMerge(Layer.succeed(ProviderService, providerService)),
        Layer.provideMerge(CheckpointStoreLive),
        Layer.provideMerge(GitCoreLive),
        Layer.provideMerge(serverConfigLayer),
        Layer.provideMerge(ServerSettingsService.layerTest()),
        Layer.provideMerge(trackedSqlite),
        Layer.provideMerge(NodeServices.layer),
      );

      await Effect.runPromise(
        Effect.scoped(
          Effect.gen(function* () {
            const git = yield* GitCore;
            const engine = yield* OrchestrationEngineService;
            const reactor = yield* CheckpointReactor;
            const runtimeRepo = yield* ProviderRuntimeEventRepository;

            yield* git.execute({
              cwd: tmpRepo,
              args: ["init", "--initial-branch=main"],
              operation: "init",
            });
            yield* git.execute({
              cwd: tmpRepo,
              args: ["config", "user.name", "Test"],
              operation: "cfg",
            });
            yield* git.execute({
              cwd: tmpRepo,
              args: ["config", "user.email", "test@example.com"],
              operation: "cfg",
            });
            yield* git.execute({
              cwd: tmpRepo,
              args: ["config", "commit.gpgsign", "false"],
              operation: "cfg",
            });
            yield* Effect.promise(() => fs.writeFile(path.join(tmpRepo, "a.txt"), "v1\n"));
            yield* git.execute({ cwd: tmpRepo, args: ["add", "."], operation: "add" });
            yield* git.execute({ cwd: tmpRepo, args: ["commit", "-m", "init"], operation: "ci" });

            const createdAt = new Date().toISOString();
            const projectId = ProjectId.makeUnsafe("proj-cp");
            const mainThreadId = ThreadId.makeUnsafe("thread-cp-main");
            const claudeThreadId = ThreadId.makeUnsafe("thread-cp-claude");
            yield* engine.dispatch({
              type: "project.create",
              commandId: CommandId.makeUnsafe("cmd-p"),
              projectId,
              title: "CP",
              workspaceRoot: tmpRepo,
              defaultModelSelection: { provider: "codex", model: "gpt-5" },
              createdAt,
            });
            yield* engine.dispatch({
              type: "thread.create",
              commandId: CommandId.makeUnsafe("cmd-main"),
              threadId: mainThreadId,
              projectId,
              title: "Main",
              modelSelection: { provider: "codex", model: "gpt-5" },
              interactionMode: DEFAULT_PROVIDER_INTERACTION_MODE,
              runtimeMode: "full-access",
              branch: null,
              worktreePath: tmpRepo,
              createdAt,
            });
            yield* engine.dispatch({
              type: "thread.create",
              commandId: CommandId.makeUnsafe("cmd-claude"),
              threadId: claudeThreadId,
              projectId,
              title: "Claude",
              modelSelection: { provider: "claudeAgent", model: "claude-sonnet-4-5" },
              interactionMode: DEFAULT_PROVIDER_INTERACTION_MODE,
              runtimeMode: "full-access",
              branch: null,
              worktreePath: tmpRepo,
              createdAt,
            });
            for (let idx = 0; idx < 200; idx += 1) {
              yield* engine.dispatch({
                type: "thread.create",
                commandId: CommandId.makeUnsafe(`cmd-peer-${idx}`),
                threadId: ThreadId.makeUnsafe(`thread-peer-${idx}`),
                projectId,
                title: `Peer ${idx}`,
                modelSelection: { provider: "codex", model: "gpt-5" },
                interactionMode: DEFAULT_PROVIDER_INTERACTION_MODE,
                runtimeMode: "full-access",
                branch: null,
                worktreePath: tmpRepo,
                createdAt,
              });
            }

            yield* reactor.start;
            yield* reactor.drain;

            // Codex file_change burst: 0 superseded SQL queries
            sqlLog.length = 0;
            for (let idx = 0; idx < 40; idx += 1) {
              yield* runtimeRepo.append({
                type: "item.completed",
                eventId: EventId.makeUnsafe(`codex-fc-${idx}`),
                provider: "codex",
                threadId: mainThreadId,
                turnId: TurnId.makeUnsafe("turn-codex-fc"),
                itemId: RuntimeItemId.makeUnsafe(`item-codex-${idx}`),
                createdAt,
                payload: { itemType: "file_change", status: "completed" },
              });
            }
            yield* reactor.drain;
            expect(sqlLog.filter((q) => q.includes("provider_runtime_events AS later"))).toEqual(
              [],
            );

            // Claude file_change burst inside a single 32-row page: 0 superseded SQL queries
            sqlLog.length = 0;
            for (let idx = 0; idx < 12; idx += 1) {
              yield* runtimeRepo.append({
                type: "item.completed",
                eventId: EventId.makeUnsafe(`claude-fc-${idx}`),
                provider: "claudeAgent",
                threadId: claudeThreadId,
                turnId: TurnId.makeUnsafe("turn-claude-fc"),
                itemId: RuntimeItemId.makeUnsafe(`item-claude-${idx}`),
                createdAt,
                payload: { itemType: "file_change", status: "completed" },
              });
            }
            yield* reactor.drain;
            expect(sqlLog.filter((q) => q.includes("provider_runtime_events AS later"))).toEqual(
              [],
            );

            // Revert with 200 idle peers: O(1) batched pending-turn query instead of 200+ N+1 queries
            yield* engine.dispatch({
              type: "thread.turn.diff.complete",
              commandId: CommandId.makeUnsafe("cmd-diff-1"),
              threadId: mainThreadId,
              turnId: TurnId.makeUnsafe("turn-1"),
              completedAt: createdAt,
              checkpointRef: checkpointRefForThreadTurn(mainThreadId, 1),
              status: "ready",
              files: [{ path: "a.txt", kind: "modified", additions: 1, deletions: 0 }],
              checkpointTurnCount: 1,
              createdAt,
            });
            yield* reactor.drain;
            sqlLog.length = 0;
            yield* engine.dispatch({
              type: "thread.checkpoint.revert",
              commandId: CommandId.makeUnsafe("cmd-rev-idle"),
              threadId: mainThreadId,
              turnCount: 0,
              createdAt,
            });
            yield* reactor.drain;
            const projectionTurnQueries = sqlLog.filter((q) =>
              q.includes("FROM projection_turns"),
            ).length;
            expect(projectionTurnQueries).toBeLessThan(15);

            // Revert still blocks when a peer in the same workspace has a pending turn start
            const busyPeerId = ThreadId.makeUnsafe("thread-peer-42");
            yield* engine.dispatch({
              type: "thread.turn.start",
              commandId: CommandId.makeUnsafe("cmd-peer-start"),
              threadId: busyPeerId,
              message: {
                messageId: MessageId.makeUnsafe("msg-peer-busy"),
                role: "user",
                text: "working",
                attachments: [],
              },
              interactionMode: DEFAULT_PROVIDER_INTERACTION_MODE,
              runtimeMode: "full-access",
              createdAt,
            });
            yield* engine.dispatch({
              type: "thread.checkpoint.revert",
              commandId: CommandId.makeUnsafe("cmd-rev-blocked"),
              threadId: mainThreadId,
              turnCount: 0,
              createdAt,
            });
            yield* reactor.drain;
            const readModel = yield* engine.getReadModel();
            const mainThread = readModel.threads.find((entry) => entry.id === mainThreadId);
            expect(
              mainThread?.activities.some(
                (activity) =>
                  activity.kind === "checkpoint.revert.failed" &&
                  typeof activity.payload === "object" &&
                  activity.payload !== null &&
                  "detail" in activity.payload &&
                  String(activity.payload.detail).includes("Another thread is working"),
              ),
            ).toBe(true);
          }),
        ).pipe(Effect.provide(appLayer)),
      );
    } finally {
      await fs.rm(tmpRepo, { recursive: true, force: true });
    }
  }, 30_000);

  it("avoids duplicate git config/status spawns and cleans up 0600 PR body temp files in GitManager", async () => {
    let readConfigCalls = 0;
    let statusDetailsCalls = 0;
    let writtenBodyMode: number | undefined;
    let writtenBodyPath: string | undefined;

    const gitCoreMock = {
      readConfigValue: (_cwd: string, key: string) => {
        readConfigCalls += 1;
        if (key === "branch.feat.remote") return Effect.succeed("origin");
        if (key === "remote.origin.url") return Effect.succeed("https://github.com/acme/repo.git");
        return Effect.succeed(null);
      },
      statusDetails: () => {
        statusDetailsCalls += 1;
        return Effect.succeed({
          branch: "feat",
          hasWorkingTreeChanges: false,
          workingTree: { files: [], insertions: 0, deletions: 0 },
          hasUpstream: true,
          upstreamRef: "origin/feat",
          upstreamBranch: "feat",
          configuredPrBaseBranch: null,
          aheadCount: 1,
          behindCount: 0,
        });
      },
      readActionStatus: () =>
        Effect.succeed({
          branch: "feat",
          hasWorkingTreeChanges: false,
          hasUpstream: true,
          upstreamRef: "origin/feat",
          aheadCount: 0,
          behindCount: 0,
        }),
      execute: () => Effect.succeed({ code: 0, stdout: "deadbeef\n", stderr: "" }),
      withMutation: (_cwd: string, effect: Effect.Effect<unknown, unknown, unknown>) => effect,
    } as unknown as GitCoreShape;

    const ghMock = {
      listPullRequests: () =>
        Effect.succeed([
          {
            number: 10,
            title: "Closed newer",
            url: "https://github.com/acme/repo/pull/10",
            baseRefName: "main",
            headRefName: "feat",
            state: "closed" as const,
            updatedAt: "2026-06-05T00:00:00.000Z",
          },
          {
            number: 11,
            title: "Open first tie",
            url: "https://github.com/acme/repo/pull/11",
            baseRefName: "main",
            headRefName: "feat",
            state: "open" as const,
            updatedAt: "2026-06-04T00:00:00.000Z",
          },
          {
            number: 12,
            title: "Open second tie",
            url: "https://github.com/acme/repo/pull/12",
            baseRefName: "main",
            headRefName: "feat",
            state: "open" as const,
            updatedAt: "2026-06-04T00:00:00.000Z",
          },
        ]),
      listOpenPullRequests: () => Effect.succeed([]),
      getDefaultBranch: () => Effect.succeed("main"),
      createPullRequest: (input: { bodyFile: string }) =>
        Effect.gen(function* () {
          writtenBodyPath = input.bodyFile;
          const info = yield* Effect.promise(() => fs.stat(input.bodyFile));
          writtenBodyMode = info.mode & 0o777;
          return yield* Effect.fail(new Error("simulated gh create failure"));
        }),
    } as unknown as GitHubCliShape;

    const manager = await Effect.runPromise(
      makeGitManager.pipe(
        Effect.provide(
          Layer.mergeAll(
            Layer.succeed(GitCore, gitCoreMock),
            Layer.succeed(GitHubCli, ghMock),
            Layer.succeed(TextGeneration, {} as TextGenerationShape),
            Layer.succeed(ServerSettingsService, {
              getSettings: Effect.succeed(DEFAULT_SERVER_SETTINGS),
            } as unknown as ServerSettingsShape),
            ServerConfig.layerTest(process.cwd(), { prefix: "w18-gm-" }).pipe(
              Layer.provideMerge(NodeServices.layer),
            ),
          ),
        ),
      ),
    );

    // 1. Origin branch: 2 config reads (not 3), open PR wins over newer closed PR, tie preserves first
    readConfigCalls = 0;
    const pr = await Effect.runPromise(
      manager.pullRequestForBranch({
        cwd: "/tmp/repo",
        branch: "feat",
        upstreamRef: "origin/feat",
      }),
    );
    expect(readConfigCalls).toBe(2);
    expect(pr?.number).toBe(11);

    // 2. Local-only branch: 1 config read (skips remote.origin.url)
    readConfigCalls = 0;
    await Effect.runPromise(
      manager.pullRequestForBranch({
        cwd: "/tmp/repo",
        branch: "local-only",
        upstreamRef: null,
      }),
    );
    expect(readConfigCalls).toBe(1);

    // 3. create_pr writes bodyFile with 0o600 permissions and deletes it on error
    const createExit = await Effect.runPromise(
      Effect.exit(
        manager.runStackedAction(
          {
            cwd: "/tmp/repo",
            actionId: "w18-pr-test",
            action: "create_pr",
            prTitle: "Test PR",
            prBody: "Private PR body",
          },
          undefined,
        ),
      ),
    );
    expect(createExit._tag).toBe("Failure");
    expect(writtenBodyPath).toBeDefined();
    if (process.platform !== "win32") {
      expect(writtenBodyMode).toBe(0o600);
    }
    await expect(fs.lstat(writtenBodyPath!)).rejects.toThrow();

    // 4. handoffThread to local reuses currentLocalStatus instead of repeating statusDetails(input.cwd)
    statusDetailsCalls = 0;
    const handoffFail = await Effect.runPromise(
      Effect.exit(
        manager.handoffThread({
          cwd: "/tmp/repo",
          targetMode: "local",
          worktreePath: "/tmp/wt",
          currentBranch: "feat",
          associatedWorktreePath: null,
          associatedWorktreeBranch: null,
          associatedWorktreeRef: null,
          preferredLocalBranch: null,
          preferredWorktreeBaseBranch: null,
          preferredNewWorktreeName: null,
        }),
      ),
    );
    expect(handoffFail._tag).toBe("Failure");
    // 1 for input.cwd + 1 for input.worktreePath (not 2 for input.cwd + 1 for worktree)
    expect(statusDetailsCalls).toBe(2);
  });

  it("hardens remoteHandoffGit against symlinked artifacts/markers and reduces git subprocesses", async () => {
    const runtime = GitCoreLive.pipe(
      Layer.provide(ServerConfig.layerTest(process.cwd(), { prefix: "w18-rhg-" })),
      Layer.provideMerge(NodeServices.layer),
    );
    await Effect.runPromise(
      Effect.scoped(
        Effect.gen(function* () {
          const core = yield* GitCore;
          let gitSpawns = 0;
          const countingCore: GitCoreShape = {
            ...core,
            execute: (cmd) => {
              gitSpawns += 1;
              return core.execute(cmd);
            },
          };
          const root = yield* Effect.promise(() =>
            fs.mkdtemp(path.join(os.tmpdir(), "qooqi-w18-rhg-")),
          );
          try {
            const source = path.join(root, "source");
            const dest = path.join(root, "dest");
            const worktreePath = path.join(root, "installed");
            const artifactPath = path.join(root, "handoff.pack");
            const runGit = (cwd: string, ...args: string[]) =>
              core.execute({ cwd, args, operation: "test.git", timeoutMs: 10_000 });
            yield* Effect.promise(() => fs.mkdir(source, { recursive: true }));
            yield* runGit(source, "init", "--initial-branch=main");
            yield* runGit(source, "config", "user.name", "Test");
            yield* runGit(source, "config", "user.email", "test@example.com");
            yield* runGit(source, "config", "commit.gpgsign", "false");
            yield* Effect.promise(async () => {
              await fs.mkdir(path.join(source, "src", "sub"), { recursive: true });
              await fs.writeFile(path.join(source, "src", "sub", "a.ts"), "export const a = 1;\n");
              await fs.writeFile(path.join(source, "src", "sub", "b.ts"), "export const b = 2;\n");
            });
            yield* runGit(source, "add", ".");
            yield* runGit(source, "commit", "-m", "base");
            yield* runGit(root, "clone", "--no-local", "--", source, dest);
            yield* Effect.promise(() =>
              fs.writeFile(path.join(source, "src", "sub", "dirty.ts"), "export const d = 3;\n"),
            );

            gitSpawns = 0;
            const base = yield* describeRemoteHandoffGitDestination({ cwd: dest }).pipe(
              Effect.provideService(GitCore, countingCore),
            );
            const artifact = yield* captureRemoteHandoffGit({
              cwd: source,
              ...base,
              artifactPath,
            }).pipe(Effect.provideService(GitCore, countingCore));

            // Symlinked artifactPath must be rejected via O_NOFOLLOW (POSIX)
            if (process.platform !== "win32") {
              const symlinkPack = path.join(root, "symlink.pack");
              yield* Effect.promise(() => fs.symlink(artifactPath, symlinkPack));
              const symlinkErr = yield* restoreRemoteHandoffGit({
                cwd: dest,
                artifactPath: symlinkPack,
                artifact,
                worktreePath,
                expectedDestinationHead: base.baseCommit,
              }).pipe(Effect.flip);
              expect(symlinkErr.detail).toMatch(/bounded Git pack/);
            }

            const restored = yield* restoreRemoteHandoffGit({
              cwd: dest,
              artifactPath,
              artifact,
              worktreePath,
              expectedDestinationHead: base.baseCommit,
            }).pipe(Effect.provideService(GitCore, countingCore));
            const ownership = yield* readRemoteHandoffGitOwnership({
              cwd: dest,
              worktreePath,
              artifact,
              artifactPath,
            }).pipe(Effect.provideService(GitCore, countingCore));
            expect(ownership).toBe(restored.ownership);

            // Symlinked ownership marker inside gitDir must be refused
            if (process.platform !== "win32") {
              const gitDir = (yield* runGit(
                worktreePath,
                "rev-parse",
                "--absolute-git-dir",
              )).stdout.trim();
              const markerPath = path.join(gitDir, "qooqi-remote-handoff.json");
              const realMarkerCopy = path.join(root, "marker-copy.json");
              yield* Effect.promise(async () => {
                await fs.copyFile(markerPath, realMarkerCopy);
                await fs.unlink(markerPath);
                await fs.symlink(realMarkerCopy, markerPath);
              });
              expect(
                yield* readRemoteHandoffGitOwnership({
                  cwd: dest,
                  worktreePath,
                  artifact,
                  artifactPath,
                }),
              ).toBeNull();
              // Restore real regular marker so cleanup can proceed
              yield* Effect.promise(async () => {
                await fs.unlink(markerPath);
                await fs.copyFile(realMarkerCopy, markerPath);
              });
            }

            yield* cleanupRemoteHandoffGit({
              cwd: dest,
              worktreePath,
              ownership: restored.ownership,
              artifactPath,
            }).pipe(Effect.provideService(GitCore, countingCore));

            // Down from 77 git spawns before Wave 18 to <= 60 spawns
            expect(gitSpawns).toBeLessThanOrEqual(60);
          } finally {
            yield* Effect.promise(() => fs.rm(root, { recursive: true, force: true }));
          }
        }),
      ).pipe(Effect.provide(runtime)),
    );
  }, 30_000);

  it("bounds projectImport caches, keeps K-way search and binary-search paging exact, and hardens .git reads", async () => {
    // 1. Binary search paging exactness over 1,000 threads (including timestamp ties)
    const sortedThreads = Array.from({ length: 1_000 }, (_, idx) => ({
      updatedAt: new Date(Date.UTC(2026, 0, 1) - Math.floor(idx / 3) * 60_000).toISOString(),
      key: `k${String(idx).padStart(6, "0")}`,
    })).toSorted(compareImportThreads);

    const collected: string[] = [];
    let cursor: string | undefined;
    while (true) {
      const page = pageProjectImportThreads(sortedThreads, { cursor, limit: 73 });
      expect(page).not.toBeNull();
      for (const item of page!.items) collected.push(item.key);
      if (page!.nextCursor === null) break;
      cursor = page!.nextCursor;
    }
    expect(collected).toEqual(sortedThreads.map((entry) => entry.key));
    expect(pageProjectImportThreads(sortedThreads, { cursor: "malformed", limit: 10 })).toBeNull();

    // 2. K-way merge parity + bounded cache eviction + .git symlink/size hardening
    const tmpRoot = await fs.mkdtemp(path.join(os.tmpdir(), "qooqi-w18-imp-"));
    try {
      const projectsCount = 30;
      const sessionsPerProject = 12;
      const allSessions = Array.from({ length: projectsCount * sessionsPerProject }, (_, idx) => {
        const projIdx = idx % projectsCount;
        return {
          id: `s-${idx}`,
          title: idx % 7 === 0 ? `Alpha needle ${idx}` : `Other thread ${idx}`,
          cwd: path.join(tmpRoot, `proj-${projIdx}`),
          createdAt: new Date(Date.UTC(2026, 0, 1) - idx * 30_000).toISOString(),
          updatedAt: new Date(Date.UTC(2026, 0, 1) - idx * 30_000).toISOString(),
          archived: idx % 4 === 0,
          projectId: `p-${projIdx}`,
        };
      });
      const catalog: NativeProjectImportCatalog = {
        sourceHome: tmpRoot,
        projects: Array.from({ length: projectsCount }, (_, idx) => ({
          id: `p-${idx}`,
          title: `Project ${idx}`,
          roots: [path.join(tmpRoot, `proj-${idx}`)],
        })),
        sessions: allSessions,
        truncated: false,
      };
      const repository = {
        list: () => Effect.succeed([]),
        listCopies: () => Effect.succeed([]),
        listNativeBindings: () => Effect.succeed([]),
        find: () => Effect.succeed(undefined),
        reserve: () => Effect.succeed(true),
        complete: () => Effect.void,
        isCompleted: () => Effect.succeed(false),
        getHistory: () => Effect.succeed(undefined),
        saveHistory: () => Effect.void,
        getLegacyMessages: () => Effect.succeed([]),
        findNativeBinding: () => Effect.succeed(undefined),
      } as unknown as ProjectImportRepository;

      let discoverRound = 0;
      const handlers = makeProjectImportHandlers({
        repository,
        orchestrationEngine: {
          getReadModel: () => Effect.succeed({ projects: [], threads: [] }),
        } as never,
        providerService: {} as ProviderServiceShape,
        providerAdapterRegistry: {} as ProviderAdapterRegistryShape,
        serverSettings: {
          getSettings: Effect.succeed(DEFAULT_SERVER_SETTINGS),
        } as unknown as ServerSettingsShape,
        discover: async (provider: ProjectImportProvider) => {
          if (provider !== "codex") {
            return { sourceHome: tmpRoot, projects: [], sessions: [], truncated: false };
          }
          discoverRound += 1;
          return catalog;
        },
        homeDir: tmpRoot,
        stateDir: tmpRoot,
      });

      const recent = await Effect.runPromise(
        handlers.findProjectImportSessions({ query: "", limit: 15 }),
      );
      const built = await buildProjectImportCatalog(
        [{ provider: "codex", providerInstanceId: "codex" as ProviderInstanceId, catalog }],
        [],
      );
      const expectedRecentKeys = built
        .flatMap((project) => project.threads)
        .toSorted(compareImportThreads)
        .slice(0, 15)
        .map((session) => session.key);
      expect(recent.hits.map((hit) => hit.thread.key)).toEqual(expectedRecentKeys);

      const titleHits = await Effect.runPromise(
        handlers.findProjectImportSessions({ query: "alpha needle", limit: 15 }),
      );
      const expectedTitleKeys = built
        .flatMap((project) => project.threads)
        .filter((session) => session.title.toLocaleLowerCase().includes("alpha needle"))
        .toSorted(compareImportThreads)
        .slice(0, 15)
        .map((session) => session.key);
      expect(titleHits.hits.map((hit) => hit.thread.key)).toEqual(expectedTitleKeys);
      expect(discoverRound).toBe(1);

      // Verify project cache eviction bound triggers clean rescan when evicted beyond MAX_CACHED_IMPORT_PROJECTS
      let batchNumber = 0;
      const boundedHandlers = makeProjectImportHandlers({
        repository,
        orchestrationEngine: {
          getReadModel: () => Effect.succeed({ projects: [], threads: [] }),
        } as never,
        providerService: {} as ProviderServiceShape,
        providerAdapterRegistry: {} as ProviderAdapterRegistryShape,
        serverSettings: {
          getSettings: Effect.succeed(DEFAULT_SERVER_SETTINGS),
        } as unknown as ServerSettingsShape,
        discover: async (provider: ProjectImportProvider) => {
          if (provider !== "codex") {
            return { sourceHome: tmpRoot, projects: [], sessions: [], truncated: false };
          }
          batchNumber += 1;
          const offset = (batchNumber - 1) * (MAX_CACHED_IMPORT_PROJECTS + 5);
          return {
            sourceHome: tmpRoot,
            projects: Array.from({ length: MAX_CACHED_IMPORT_PROJECTS + 5 }, (_, idx) => ({
              id: `b-${offset + idx}`,
              title: `BatchProj ${offset + idx}`,
              roots: [path.join(tmpRoot, `batch-${offset + idx}`)],
            })),
            sessions: [],
            truncated: false,
          };
        },
        homeDir: tmpRoot,
        stateDir: tmpRoot,
      });
      const firstBatch = await Effect.runPromise(
        boundedHandlers.listProjectImports({ providers: ["codex"] }),
      );
      expect(firstBatch.projects.length).toBe(MAX_CACHED_IMPORT_PROJECTS + 5);
      // Oldest key from batch 1 was evicted by LRU bound, so requesting it triggers a fresh scan (batchNumber -> 2)
      const evictedKey = firstBatch.projects[0]!.key;
      await Effect.runPromise(
        Effect.exit(boundedHandlers.listProjectImportThreads({ projectKey: evictedKey })),
      );
      expect(batchNumber).toBe(2);

      // Symlinked `.git` pointer file must NOT be read by findImportGitWorkspace
      if (process.platform !== "win32") {
        const fakeWorktree = path.join(tmpRoot, "symlink-git-dir");
        const externalTarget = path.join(tmpRoot, "external-secret-gitdir.txt");
        await fs.mkdir(fakeWorktree, { recursive: true });
        await fs.writeFile(
          externalTarget,
          `gitdir: ${path.join(tmpRoot, "main-repo", ".git", "worktrees", "wt")}\n`,
        );
        await fs.symlink(externalTarget, path.join(fakeWorktree, ".git"));
        const workspace = await findImportGitWorkspace(fakeWorktree);
        expect(workspace).toBeNull();
      }

      // Oversized `.git` pointer file (> 8KB) must NOT be read into memory by importThreadRoute
      const hugeGitDir = path.join(tmpRoot, "huge-git-file");
      await fs.mkdir(hugeGitDir, { recursive: true });
      const hugeGitPath = path.join(hugeGitDir, ".git");
      await fs.writeFile(hugeGitPath, "x".repeat(16_384));
      await Effect.runPromise(
        Effect.gen(function* () {
          const baseFs = yield* FileSystem.FileSystem;
          const nodePath = yield* Path.Path;
          const readSpy = vi.fn((filePath: string) => baseFs.readFileString(filePath));
          const wrappedFs = {
            ...baseFs,
            readFileString: readSpy,
          } as unknown as FileSystem.FileSystem;
          const threadId = ThreadId.makeUnsafe("thread-huge-git");
          const projectId = ProjectId.makeUnsafe("proj-huge-git");
          const handler = makeImportThreadHandler({
            fileSystem: wrappedFs,
            path: nodePath,
            platform: process.platform,
            orchestrationEngine: { dispatch: () => Effect.void } as never,
            projectionSnapshotQuery: {
              getThreadDetailById: () =>
                Effect.succeed(
                  Option.some({
                    id: threadId,
                    projectId,
                    modelSelection: { provider: "opencode", model: "openai/gpt-5" },
                    runtimeMode: "full-access",
                    envMode: "local",
                    worktreePath: null,
                    session: null,
                  }),
                ),
              getProjectShellById: () =>
                Effect.succeed(
                  Option.some({
                    id: projectId,
                    kind: "project",
                    workspaceRoot: path.join(tmpRoot, "other-root"),
                  }),
                ),
            } as unknown as ProjectionSnapshotQueryShape,
            providerAdapterRegistry: {
              getByProvider: () =>
                Effect.succeed({
                  readExternalThread: () => Effect.succeed({ cwd: hugeGitDir, turns: [] }),
                  readThread: () => Effect.succeed({ turns: [] }),
                }),
            } as unknown as ProviderAdapterRegistryShape,
            providerService: {
              startSession: () =>
                Effect.succeed({
                  threadId,
                  provider: "opencode",
                  status: "ready",
                  updatedAt: "2026-01-01T00:00:00.000Z",
                }),
              stopSession: () => Effect.void,
            } as unknown as ProviderServiceShape,
            serverSettings: {
              getSettings: Effect.succeed(DEFAULT_SERVER_SETTINGS),
            } as unknown as ServerSettingsShape,
          });
          yield* handler({ threadId, externalId: "ext-huge-git" });
          expect(readSpy).not.toHaveBeenCalledWith(hugeGitPath);
        }).pipe(Effect.provide(NodeServices.layer)),
      );
    } finally {
      await fs.rm(tmpRoot, { recursive: true, force: true });
    }
  }, 30_000);

  it("preserves PR command detection, ZIP export parity, and quit-resume file size cap", async () => {
    // 1. PR command detection fast-path + accuracy
    expect(
      detectCreatedPullRequestUrls({
        itemType: "command_execution",
        status: "completed",
        data: {
          command: `python3 -c "${'a = \\"b\\"; '.repeat(300)}"`,
          stdout: "https://github.com/acme/repo/pull/99\n",
        },
      }),
    ).toEqual([]);
    expect(
      detectCreatedPullRequestUrls({
        itemType: "command_execution",
        status: "completed",
        data: {
          command: `bash -lc 'GH_HOST=github.com gh pr create --title "Test"'`,
          stdout: "https://github.com/acme/repo/pull/42\n",
        },
      }),
    ).toEqual(["https://github.com/acme/repo/pull/42"]);

    // 2. ZIP archive export exact thread.json formatting parity
    const messages: OrchestrationMessage[] = [
      {
        id: MessageId.makeUnsafe("m-1"),
        role: "user",
        text: "Hello\nworld",
        turnId: null,
        streaming: false,
        source: "native",
        createdAt: "2026-01-01T00:00:00.000Z",
        updatedAt: "2026-01-01T00:00:00.000Z",
      },
      {
        id: MessageId.makeUnsafe("m-2"),
        role: "assistant",
        text: "Hi there!",
        turnId: null,
        streaming: false,
        source: "native",
        createdAt: "2026-01-01T00:00:01.000Z",
        updatedAt: "2026-01-01T00:00:01.000Z",
      },
    ];
    const thread = {
      id: ThreadId.makeUnsafe("thread-zip"),
      title: "Zip Parity",
      modelSelection: { provider: "codex", model: "gpt-5" },
      runtimeMode: "full-access",
      createdAt: "2026-01-01T00:00:00.000Z",
      updatedAt: "2026-01-01T00:00:01.000Z",
      messages,
    } as unknown as OrchestrationThread;
    const chunks: Buffer[] = [];
    for await (const chunk of threadArchiveChunks(thread)) chunks.push(chunk);
    const zip = Buffer.concat(chunks);
    // Extract first local file entry (thread.json) and verify exact parsed JSON & indentation
    const compressedSize = zip.readUInt32LE(18);
    const nameLen = zip.readUInt16LE(26);
    const extraLen = zip.readUInt16LE(28);
    const name = zip.subarray(30, 30 + nameLen).toString("utf8");
    expect(name).toBe("thread.json");
    const jsonText = zlib
      .inflateRawSync(
        zip.subarray(30 + nameLen + extraLen, 30 + nameLen + extraLen + compressedSize),
      )
      .toString("utf8");
    expect(JSON.parse(jsonText)).toEqual({
      threadId: "thread-zip",
      title: "Zip Parity",
      modelSelection: { provider: "codex", model: "gpt-5" },
      runtimeMode: "full-access",
      createdAt: "2026-01-01T00:00:00.000Z",
      updatedAt: "2026-01-01T00:00:01.000Z",
      messages: [
        {
          id: "m-1",
          role: "user",
          text: "Hello\nworld",
          source: "native",
          createdAt: "2026-01-01T00:00:00.000Z",
          updatedAt: "2026-01-01T00:00:00.000Z",
        },
        {
          id: "m-2",
          role: "assistant",
          text: "Hi there!",
          source: "native",
          createdAt: "2026-01-01T00:00:01.000Z",
          updatedAt: "2026-01-01T00:00:01.000Z",
        },
      ],
    });
    expect(jsonText).toContain('    {\n      "id": "m-1",');

    // 3. Oversized quit-resume file rejected without reading full contents into memory
    const tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), "qooqi-w18-qr-"));
    try {
      const hugeFile = path.join(tmpDir, "quit-resume.json");
      await fs.writeFile(hugeFile, " ".repeat(300 * 1024));
      const readSpy = vi.fn();
      const result = await Effect.runPromise(
        Effect.gen(function* () {
          const baseFs = yield* FileSystem.FileSystem;
          return yield* readQuitResumeRecord(hugeFile).pipe(
            Effect.provideService(FileSystem.FileSystem, {
              ...baseFs,
              readFileString: (filePath: string) => {
                readSpy(filePath);
                return baseFs.readFileString(filePath);
              },
            } as unknown as FileSystem.FileSystem),
          );
        }).pipe(Effect.provide(NodeServices.layer)),
      );
      expect(result).toEqual({ kind: "invalid" });
      expect(readSpy).not.toHaveBeenCalled();
    } finally {
      await fs.rm(tmpDir, { recursive: true, force: true });
    }
  });
});
