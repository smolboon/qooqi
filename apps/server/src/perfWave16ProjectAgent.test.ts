import * as fs from "node:fs/promises";
import * as path from "node:path";

import * as NodeServices from "@effect/platform-node/NodeServices";
import { it } from "@effect/vitest";
import {
  AutomationId,
  CommandId,
  DEFAULT_SERVER_SETTINGS,
  MessageId,
  ProjectId,
  ThreadId,
  TurnId,
  type HubWorkRecord,
  type ProviderKind,
  type ServerProviderStatus,
} from "@qooqi/contracts";
import { MEMORY_AUTO_DOCUMENT_PATH } from "@qooqi/shared/projectAgent";
import { Effect, Exit, FileSystem, Layer, Option, Stream } from "effect";
import { afterEach, describe, expect, vi } from "vitest";

import { AutomationService } from "./automation/Services/AutomationService.ts";
import { ServerConfig } from "./config.ts";
import { GitCore } from "./git/Services/GitCore.ts";
import { TextGeneration } from "./git/Services/TextGeneration.ts";
import { OrchestrationEngineService } from "./orchestration/Services/OrchestrationEngine.ts";
import { ProjectionSnapshotQuery } from "./orchestration/Services/ProjectionSnapshotQuery.ts";
import { HubWorkRepositoryLive } from "./persistence/Layers/HubWorkRepository.ts";
import { MateRepositoryLive } from "./persistence/Layers/MateRepository.ts";
import { OrchestrationEventStoreLive } from "./persistence/Layers/OrchestrationEventStore.ts";
import { ProjectAgentRepositoryLive } from "./persistence/Layers/ProjectAgentRepository.ts";
import { ProjectionThreadMessageRepositoryLive } from "./persistence/Layers/ProjectionThreadMessages.ts";
import { ProjectionTurnRepositoryLive } from "./persistence/Layers/ProjectionTurns.ts";
import { ProviderRuntimeEventRepositoryLive } from "./persistence/Layers/ProviderRuntimeEvents.ts";
import { SqlitePersistenceMemory } from "./persistence/Layers/Sqlite.ts";
import { HubWorkRepository } from "./persistence/Services/HubWorkRepository.ts";
import { ProjectAgentRepository } from "./persistence/Services/ProjectAgentRepository.ts";
import { ProjectionThreadRepository } from "./persistence/Services/ProjectionThreads.ts";
import { ProjectionThreadSessionRepository } from "./persistence/Services/ProjectionThreadSessions.ts";
import {
  ProjectFaviconResolverLive,
  extractIconHref,
} from "./project/Layers/ProjectFaviconResolver.ts";
import { ProjectFaviconResolver } from "./project/Services/ProjectFaviconResolver.ts";
import { LibraryError, ProjectAgentServiceError } from "./projectAgent/Errors.ts";
import {
  ProjectAgentServiceLive,
  copyLibrarySourceTree,
} from "./projectAgent/Layers/ProjectAgentService.ts";
import { ProjectAgentService } from "./projectAgent/Services/ProjectAgentService.ts";
import { readLibraryPushStatus } from "./projectAgent/libraryGit.ts";
import {
  assertLibraryRootLocation,
  listLibraryEntries,
  moveLibraryRoot,
  searchLibraryEntries,
} from "./projectAgent/libraryStore.ts";
import {
  MAX_PROJECT_DOCUMENT_MIRROR_BYTES,
  projectContextRoot,
  readProjectDocumentMirror,
  removeProjectDocumentMirror,
  writeProjectDocumentMirror,
} from "./projectAgent/materializer.ts";
import { ProviderHealth } from "./provider/Services/ProviderHealth.ts";
import { ProviderService } from "./provider/Services/ProviderService.ts";
import { ServerSettingsService } from "./serverSettings.ts";

afterEach(() => {
  vi.restoreAllMocks();
});

const FaviconTestLayer = Layer.empty.pipe(
  Layer.provideMerge(ProjectFaviconResolverLive),
  Layer.provideMerge(NodeServices.layer),
);

const NOW = "2026-10-20T00:00:00.000Z";
const GROUP_A = ProjectId.makeUnsafe("wave16-group-a");
const GROUP_B = ProjectId.makeUnsafe("wave16-group-b");
const MODEL_SELECTION = {
  provider: "codex" as const,
  instanceId: "codex",
  model: "gpt-5-codex",
};
const LIMITS = {
  maxConcurrentWorkers: 4,
  maxNewWorkersPerTurn: 4,
  maxWorkerCreationsPerGoal: 12,
  maxAutomaticContinuationsPerGoal: 20,
  maxRepairRoundsPerTask: 2,
};

function makeProjectAgentHarness() {
  const providerStatuses: ServerProviderStatus[] = (
    Object.keys(DEFAULT_SERVER_SETTINGS.providers) as ProviderKind[]
  ).map((provider) => ({
    provider,
    driver: provider,
    instanceId: provider,
    status: "ready",
    available: true,
    authStatus: "authenticated",
    checkedAt: NOW,
  }));

  const snapshotLayer = Layer.effect(
    ProjectionSnapshotQuery,
    Effect.gen(function* () {
      const config = yield* ServerConfig;
      const getProjectShellById = (projectId: ProjectId) => {
        if (projectId === GROUP_A || projectId === GROUP_B) {
          return Effect.succeed(
            Option.some({
              id: projectId,
              kind: "group" as const,
              title: projectId === GROUP_A ? "Alpha" : "Beta",
              workspaceRoot: `${config.groupsWorkspaceRoot}/${projectId}`,
              defaultModelSelection: null,
              scripts: [],
              isPinned: false,
              spaceId: null,
              createdAt: NOW,
              updatedAt: NOW,
            }),
          );
        }
        return Effect.succeed(Option.none());
      };
      return {
        getProjectShellById,
        getProjectShellsByIds: (projectIds: ReadonlyArray<ProjectId>) =>
          Effect.forEach(projectIds, getProjectShellById).pipe(
            Effect.map((shells) => shells.filter(Option.isSome).map((shell) => shell.value)),
          ),
        getThreadShellById: () => Effect.succeed(Option.none()),
        getThreadShellsByIds: () => Effect.succeed([]),
        getThreadDetailById: () => Effect.succeed(Option.none()),
      } as unknown as ProjectionSnapshotQuery["Service"];
    }),
  );

  return ProjectAgentServiceLive.pipe(
    Layer.provide(snapshotLayer),
    Layer.provide(
      Layer.succeed(OrchestrationEngineService, {
        dispatch: () => Effect.void,
        readThreadEvents: () => Stream.empty,
      } as unknown as OrchestrationEngineService["Service"]),
    ),
    Layer.provide(
      Layer.succeed(AutomationService, {
        createProjectManaged: () =>
          Effect.succeed({ id: AutomationId.makeUnsafe("wave16-automation") }),
        list: () => Effect.succeed({ definitions: [], runs: [] }),
        delete: () => Effect.succeed({ deleted: true }),
        update: () => Effect.succeed({ id: "wave16-automation", prompt: "" }),
        runNow: () => Effect.succeed({ run: { id: "wave16-run" } }),
        listRunsForDefinition: () => Effect.succeed([]),
      } as unknown as AutomationService["Service"]),
    ),
    Layer.provide(
      Layer.succeed(ServerSettingsService, {
        getSettings: Effect.succeed(DEFAULT_SERVER_SETTINGS),
      } as unknown as ServerSettingsService["Service"]),
    ),
    Layer.provide(
      Layer.succeed(ProviderHealth, {
        getStatuses: Effect.succeed(providerStatuses),
      } as unknown as ProviderHealth["Service"]),
    ),
    Layer.provide(
      Layer.succeed(TextGeneration, {
        generateProjectDigest: () => Effect.succeed({ summary: "Wave 16 summary", focusItems: [] }),
      } as unknown as TextGeneration["Service"]),
    ),
    Layer.provide(
      Layer.succeed(GitCore, {
        withMutation: (_cwd: string, effect: Effect.Effect<unknown, unknown, unknown>) => effect,
        execute: () =>
          Effect.succeed({
            code: 0,
            stdout: "0123456789abcdef0123456789abcdef01234567\n",
            stderr: "",
          }),
      } as unknown as (typeof GitCore)["Service"]),
    ),
    Layer.provide(
      Layer.succeed(ProjectionThreadRepository, {
        listByProjectId: () => Effect.succeed([]),
      } as unknown as ProjectionThreadRepository["Service"]),
    ),
    Layer.provide(
      Layer.succeed(ProviderService, {
        listSessions: () => Effect.succeed([]),
      } as unknown as ProviderService["Service"]),
    ),
    Layer.provide(
      Layer.succeed(ProjectionThreadSessionRepository, {
        getToolInFlight: () => Effect.succeed([]),
      } as unknown as ProjectionThreadSessionRepository["Service"]),
    ),
    Layer.provideMerge(ProjectAgentRepositoryLive),
    Layer.provideMerge(HubWorkRepositoryLive),
    Layer.provideMerge(MateRepositoryLive),
    Layer.provideMerge(ProjectionTurnRepositoryLive),
    Layer.provideMerge(ProjectionThreadMessageRepositoryLive),
    Layer.provideMerge(ProviderRuntimeEventRepositoryLive),
    Layer.provideMerge(OrchestrationEventStoreLive),
    Layer.provideMerge(SqlitePersistenceMemory),
    Layer.provideMerge(ServerConfig.layerTest(process.cwd(), { prefix: "wave16-pa-" })),
    Layer.provideMerge(NodeServices.layer),
  );
}

describe("Wave 16: ProjectFaviconResolver bounds & linear-time extraction", () => {
  it("extracts HTML and object icon hrefs in linear time without quadratic backtracking", () => {
    expect(extractIconHref('<link href="/a.svg?v=1" rel="icon">')).toBe("/a.svg");
    expect(extractIconHref('<link rel="shortcut icon" href="/b.png">')).toBe("/b.png");
    expect(extractIconHref("const links = [{ rel: 'icon', href: '/c.ico?v=2' }];")).toBe("/c.ico");
    expect(extractIconHref('const links = [{ href: "/d.svg", rel: "shortcut icon" }];')).toBe(
      "/d.svg",
    );

    // Worst-case brace-free payload (256 KiB) that triggered O(N^2) backtracking in the old regex.
    const adversarial = `${"a".repeat(256 * 1024)}`;
    const startMs = performance.now();
    const result = extractIconHref(adversarial);
    const elapsedMs = performance.now() - startMs;

    expect(result).toBeNull();
    expect(elapsedMs).toBeLessThan(100);
  });

  it.layer(FaviconTestLayer)("reads bounded prefixes from oversized index.html files", (it) => {
    it.effect("resolves <head> icons from multi-megabyte HTML without reading the whole file", () =>
      Effect.gen(function* () {
        const resolver = yield* ProjectFaviconResolver;
        const fileSystem = yield* FileSystem.FileSystem;
        const cwd = yield* fileSystem.makeTempDirectoryScoped({ prefix: "wave16-favicon-" });
        const realCwd = yield* fileSystem.realPath(cwd);

        const oversizedHtml = `<!doctype html><head><link rel="icon" href="/brand/huge.svg"></head><body>${"x".repeat(2 * 1024 * 1024)}</body>`;
        yield* Effect.promise(async () => {
          await fs.mkdir(path.join(realCwd, "public", "brand"), { recursive: true });
          await fs.writeFile(path.join(realCwd, "public", "brand", "huge.svg"), "<svg/>", "utf8");
          await fs.writeFile(path.join(realCwd, "index.html"), oversizedHtml, "utf8");
        });

        const resolved = yield* resolver.resolvePath(realCwd);
        expect(resolved).toBe(path.join(realCwd, "public", "brand", "huge.svg"));
      }),
    );
  });
});

it.layer(NodeServices.layer)("Wave 16: document mirror symlink & size hardening", (it) => {
  it.effect("rejects leaf and directory symlink escapes on read, write, and remove", () =>
    Effect.gen(function* () {
      const fileSystem = yield* FileSystem.FileSystem;
      const base = yield* fileSystem.makeTempDirectoryScoped({ prefix: "wave16-mirror-" });
      const stateDir = path.join(base, "state");
      const outside = path.join(base, "outside");
      const projectId = "proj-mirror";
      const root = projectContextRoot(stateDir, projectId);

      yield* Effect.promise(async () => {
        await fs.mkdir(path.join(outside, "sub"), { recursive: true });
        await fs.mkdir(root, { recursive: true });
        await fs.writeFile(path.join(outside, "secret.md"), "TOP_SECRET", "utf8");
        await fs.writeFile(path.join(outside, "2026-10-20-keep.md"), "KEEP_ME", "utf8");
        await fs.writeFile(path.join(root, "decisions.md"), "ORIGINAL_DECISIONS", "utf8");
        await fs.symlink(path.join(outside, "secret.md"), path.join(root, "leaf-escape.md"));
        await fs.symlink(outside, path.join(root, "docs"), "dir");
        await fs.symlink(outside, path.join(root, "memory"), "dir");
        await fs.symlink(path.join(root, "decisions.md"), path.join(root, "in-root-link.md"));
      });

      // Read rejects external leaf symlink, directory symlink escape, and in-root symlink.
      for (const logicalPath of ["leaf-escape.md", "docs/secret.md", "in-root-link.md"]) {
        const exit = yield* Effect.exit(
          readProjectDocumentMirror({ stateDir, projectId, logicalPath }),
        );
        expect(Exit.isFailure(exit), `read ${logicalPath}`).toBe(true);
      }

      // Write rejects nested path behind escaping dir symlink and in-root leaf symlink.
      const dirEscapeWrite = yield* Effect.exit(
        writeProjectDocumentMirror({
          stateDir,
          projectId,
          logicalPath: "docs/sub/pwn.md",
          content: "OVERWRITTEN",
        }),
      );
      expect(Exit.isFailure(dirEscapeWrite)).toBe(true);

      const inRootLinkWrite = yield* Effect.exit(
        writeProjectDocumentMirror({
          stateDir,
          projectId,
          logicalPath: "in-root-link.md",
          content: "CORRUPTED",
        }),
      );
      expect(Exit.isFailure(inRootLinkWrite)).toBe(true);

      // Remove rejects escaping parent directory symlink without touching outside file.
      const removeEscape = yield* Effect.exit(
        removeProjectDocumentMirror({
          stateDir,
          projectId,
          logicalPath: "memory/2026-10-20-keep.md",
        }),
      );
      expect(Exit.isFailure(removeEscape)).toBe(true);

      // Verify untouched outside and in-root files.
      const outsideStillIntact = yield* Effect.promise(() =>
        fs.readFile(path.join(outside, "2026-10-20-keep.md"), "utf8"),
      );
      expect(outsideStillIntact).toBe("KEEP_ME");
      const decisionsIntact = yield* Effect.promise(() =>
        fs.readFile(path.join(root, "decisions.md"), "utf8"),
      );
      expect(decisionsIntact).toBe("ORIGINAL_DECISIONS");
      const escapedFileMissing = yield* Effect.promise(() =>
        fs.access(path.join(outside, "sub", "pwn.md")).then(
          () => false,
          () => true,
        ),
      );
      expect(escapedFileMissing).toBe(true);

      // Normal read/write/remove still succeed.
      yield* writeProjectDocumentMirror({
        stateDir,
        projectId,
        logicalPath: "notes.md",
        content: "hello mirror",
      });
      expect(
        yield* readProjectDocumentMirror({ stateDir, projectId, logicalPath: "notes.md" }),
      ).toBe("hello mirror");
      yield* removeProjectDocumentMirror({ stateDir, projectId, logicalPath: "notes.md" });
      expect(
        yield* readProjectDocumentMirror({ stateDir, projectId, logicalPath: "notes.md" }),
      ).toBeNull();
    }),
  );

  it.effect("rejects oversize mirror files on read before buffering them into memory", () =>
    Effect.gen(function* () {
      const fileSystem = yield* FileSystem.FileSystem;
      const base = yield* fileSystem.makeTempDirectoryScoped({ prefix: "wave16-mirror-size-" });
      const stateDir = path.join(base, "state");
      const projectId = "proj-size";
      const root = projectContextRoot(stateDir, projectId);
      const bigFile = path.join(root, "huge.md");

      yield* Effect.promise(async () => {
        await fs.mkdir(root, { recursive: true });
        await fs.writeFile(bigFile, Buffer.alloc(MAX_PROJECT_DOCUMENT_MIRROR_BYTES + 1, 0x61));
      });

      const exit = yield* Effect.exit(
        readProjectDocumentMirror({ stateDir, projectId, logicalPath: "huge.md" }),
      );
      expect(Exit.isFailure(exit)).toBe(true);
    }),
  );
});

it.layer(NodeServices.layer)("Wave 16: library containment, bounds & listing performance", (it) => {
  it.effect("blocks symlinked-ancestor bypasses on non-existent roots and nested moves", () =>
    Effect.gen(function* () {
      const fileSystem = yield* FileSystem.FileSystem;
      const base = yield* fileSystem.makeTempDirectoryScoped({ prefix: "wave16-lib-bounds-" });
      const realBase = yield* fileSystem.realPath(base);
      const aliasBase = path.join(realBase, "alias");
      const realArea = path.join(realBase, "real");
      const stateDir = path.join(realArea, "state");
      const groupsRoot = path.join(realArea, "groups");
      const studioRoot = path.join(realArea, "studio");
      const projectId = ProjectId.makeUnsafe("wave16-owner");

      yield* Effect.promise(async () => {
        await fs.mkdir(path.join(stateDir, "project-context"), { recursive: true });
        await fs.mkdir(groupsRoot, { recursive: true });
        await fs.mkdir(studioRoot, { recursive: true });
        await fs.symlink(realArea, aliasBase, "dir");
      });

      // Non-existent child of groupsWorkspaceRoot reached via a symlinked ancestor.
      const workspaceBypass = yield* Effect.flip(
        assertLibraryRootLocation({
          root: path.join(aliasBase, "groups", "new-hub"),
          stateDir,
          groupsWorkspaceRoot: groupsRoot,
          studioWorkspaceRoot: studioRoot,
          isCustomPath: true,
          projectId,
        }),
      );
      expect(workspaceBypass).toBeInstanceOf(LibraryError);
      expect(workspaceBypass.code).toBe("forbidden");

      // Non-existent path inside another hub's managed context reached via a symlinked ancestor.
      const crossHubBypass = yield* Effect.flip(
        assertLibraryRootLocation({
          root: path.join(aliasBase, "state", "project-context", "other-hub", "library"),
          stateDir,
          groupsWorkspaceRoot: groupsRoot,
          studioWorkspaceRoot: studioRoot,
          isCustomPath: true,
          projectId,
        }),
      );
      expect(crossHubBypass).toBeInstanceOf(LibraryError);
      expect(crossHubBypass.code).toBe("forbidden");

      // Dangling symlink pointing into a forbidden workspace folder is resolved and refused.
      const forbiddenDangling = path.join(realBase, "dangling-to-workspace");
      yield* Effect.promise(() =>
        fs.symlink(path.join(groupsRoot, "future-hub"), forbiddenDangling),
      );
      const forbiddenDanglingError = yield* Effect.flip(
        assertLibraryRootLocation({
          root: forbiddenDangling,
          stateDir,
          groupsWorkspaceRoot: groupsRoot,
          studioWorkspaceRoot: studioRoot,
          isCustomPath: true,
          projectId,
        }),
      );
      expect(forbiddenDanglingError).toBeInstanceOf(LibraryError);
      expect(forbiddenDanglingError.code).toBe("forbidden");

      // Dangling symlink aliasing the hub's own not-yet-created default root stays allowed.
      const ownAlias = path.join(realBase, "own-default-alias");
      yield* Effect.promise(() =>
        fs.symlink(path.join(stateDir, "project-context", projectId, "library"), ownAlias),
      );
      yield* assertLibraryRootLocation({
        root: ownAlias,
        stateDir,
        groupsWorkspaceRoot: groupsRoot,
        studioWorkspaceRoot: studioRoot,
        isCustomPath: true,
        projectId,
      });

      // moveLibraryRoot rejects a non-existent destination nested inside fromRoot via symlink alias.
      const fromRoot = path.join(realArea, "lib");
      yield* Effect.promise(() => fs.mkdir(fromRoot, { recursive: true }));
      const nestedViaAlias = yield* Effect.flip(
        moveLibraryRoot({
          fromRoot,
          toRoot: path.join(aliasBase, "lib", "nested-not-created"),
          projectId,
        }),
      );
      expect(nestedViaAlias).toBeInstanceOf(LibraryError);
      expect(nestedViaAlias.code).toBe("invalid");
    }),
  );

  it.effect("ignores symlinked/oversize push status and marker files and scans trees quickly", () =>
    Effect.gen(function* () {
      const fileSystem = yield* FileSystem.FileSystem;
      const base = yield* fileSystem.makeTempDirectoryScoped({ prefix: "wave16-lib-perf-" });
      const root = path.join(base, "lib");
      const outside = path.join(base, "outside");

      yield* Effect.promise(async () => {
        await fs.mkdir(path.join(root, ".git"), { recursive: true });
        await fs.mkdir(outside, { recursive: true });
        await fs.writeFile(
          path.join(outside, "fake-status.json"),
          JSON.stringify({ at: NOW, error: "leaked", failCount: 1 }),
          "utf8",
        );
        await fs.symlink(
          path.join(outside, "fake-status.json"),
          path.join(root, ".git", "qooqi-push-status.json"),
        );

        // Populate 20 folders x 20 files = 400 files + reserved & symlink noise.
        await fs.writeFile(path.join(root, ".DS_Store"), "", "utf8");
        await fs.writeFile(path.join(root, ".GITIGNORE"), "", "utf8");
        await fs.symlink(outside, path.join(root, "escape-link"), "dir");
        for (let dir = 0; dir < 20; dir += 1) {
          const dirPath = path.join(root, `dir-${String(dir).padStart(2, "0")}`);
          await fs.mkdir(dirPath, { recursive: true });
          for (let file = 0; file < 20; file += 1) {
            await fs.writeFile(
              path.join(dirPath, `item-${String(file).padStart(2, "0")}.md`),
              "x",
              "utf8",
            );
          }
        }
      });

      const status = yield* readLibraryPushStatus(root);
      expect(status).toEqual({ lastPushAt: null, lastPushError: null });

      const startMs = performance.now();
      const top = yield* listLibraryEntries(root);
      const search = yield* searchLibraryEntries(root, { query: "item-19" }, 50);
      const elapsedMs = performance.now() - startMs;

      expect(top).toHaveLength(20);
      expect(top.every((entry) => entry.kind === "directory")).toBe(true);
      expect(search.entries).toHaveLength(20);
      expect(search.truncated).toBe(false);
      expect(elapsedMs).toBeLessThan(2000);
    }),
  );

  it.effect("enforces depth bounds and rejects symlink destinations in copyLibrarySourceTree", () =>
    Effect.gen(function* () {
      const fileSystem = yield* FileSystem.FileSystem;
      const base = yield* fileSystem.makeTempDirectoryScoped({ prefix: "wave16-copy-bounds-" });

      // Deep nested chain (> 64 levels) triggers LibraryAddTooLargeError.
      let deepSrc = path.join(base, "deep");
      let current = deepSrc;
      yield* Effect.promise(async () => {
        for (let depth = 0; depth < 70; depth += 1) {
          current = path.join(current, `d${depth}`);
        }
        await fs.mkdir(current, { recursive: true });
      });

      const deepExit = yield* Effect.exit(
        Effect.tryPromise(() => copyLibrarySourceTree(deepSrc, path.join(base, "deep-out"))),
      );
      expect(Exit.isFailure(deepExit)).toBe(true);

      // Existing symlink at destination is refused rather than overwritten through.
      const srcFile = path.join(base, "src.txt");
      const victim = path.join(base, "victim.txt");
      const dstLink = path.join(base, "dst-link.txt");
      yield* Effect.promise(async () => {
        await fs.writeFile(srcFile, "ATTACKER", "utf8");
        await fs.writeFile(victim, "ORIGINAL", "utf8");
        await fs.symlink(victim, dstLink);
      });
      const symlinkDstExit = yield* Effect.exit(
        Effect.tryPromise(() => copyLibrarySourceTree(srcFile, dstLink)),
      );
      expect(Exit.isFailure(symlinkDstExit)).toBe(true);
      expect(yield* Effect.promise(() => fs.readFile(victim, "utf8"))).toBe("ORIGINAL");
    }),
  );
});

describe("Wave 16: ProjectAgentService hardening, bounds & query elimination", () => {
  it.effect("blocks symlink escapes in exportDocuments while allowing safe exports", () =>
    Effect.gen(function* () {
      const service = yield* ProjectAgentService;
      const fileSystem = yield* FileSystem.FileSystem;
      yield* service.configure(
        {
          requestId: "wave16-export-cfg",
          projectId: GROUP_A,
          coordinatorName: "Alpha",
          coordinatorModelSelection: MODEL_SELECTION,
          limits: LIMITS,
        },
        { kind: "user" },
      );

      const base = yield* fileSystem.makeTempDirectoryScoped({ prefix: "wave16-export-" });
      const dest = path.join(base, "export-dest");
      const outside = path.join(base, "outside");
      yield* Effect.promise(async () => {
        await fs.mkdir(dest, { recursive: true });
        await fs.mkdir(outside, { recursive: true });
        await fs.writeFile(path.join(outside, "victim.md"), "SAFE_OUTSIDE", "utf8");
        await fs.symlink(outside, path.join(dest, "docs"), "dir");
        await fs.symlink(path.join(outside, "victim.md"), path.join(dest, "instructions.md"));
      });

      const dirEscape = yield* Effect.flip(
        service.exportDocuments(
          {
            requestId: "wave16-export-dir-escape",
            projectId: GROUP_A,
            logicalPaths: ["docs/project-bot.md"],
            destinationDirectory: dest,
          },
          { kind: "user" },
        ),
      );
      expect(dirEscape).toBeInstanceOf(ProjectAgentServiceError);
      expect(dirEscape.code).toBe("invalid");

      const leafEscape = yield* Effect.flip(
        service.exportDocuments(
          {
            requestId: "wave16-export-leaf-escape",
            projectId: GROUP_A,
            logicalPaths: ["instructions.md"],
            destinationDirectory: dest,
          },
          { kind: "user" },
        ),
      );
      expect(leafEscape).toBeInstanceOf(ProjectAgentServiceError);
      expect(leafEscape.code).toBe("invalid");
      expect(
        yield* Effect.promise(() => fs.readFile(path.join(outside, "victim.md"), "utf8")),
      ).toBe("SAFE_OUTSIDE");

      // Safe export to a clean destination succeeds.
      const cleanDest = path.join(base, "clean-dest");
      const exported = yield* service.exportDocuments(
        {
          requestId: "wave16-export-clean",
          projectId: GROUP_A,
          logicalPaths: ["instructions.md", "docs/project-bot.md"],
          destinationDirectory: cleanDest,
        },
        { kind: "user" },
      );
      expect(exported.exportedPaths).toHaveLength(2);
    }).pipe(Effect.provide(makeProjectAgentHarness())),
  );

  it.effect(
    "trims oversized MEMORY.md in O(N) time and eliminates duplicate repository queries",
    () =>
      Effect.gen(function* () {
        const service = yield* ProjectAgentService;
        const repository = yield* ProjectAgentRepository;
        const hubWorkRepo = yield* HubWorkRepository;

        const overviewA = yield* service.configure(
          {
            requestId: "wave16-perf-cfg-a",
            projectId: GROUP_A,
            coordinatorName: "Alpha",
            coordinatorModelSelection: MODEL_SELECTION,
            limits: LIMITS,
          },
          { kind: "user" },
        );
        yield* service.configure(
          {
            requestId: "wave16-perf-cfg-b",
            projectId: GROUP_B,
            coordinatorName: "Beta",
            coordinatorModelSelection: MODEL_SELECTION,
            limits: LIMITS,
          },
          { kind: "user" },
        );
        const coordinatorThreadA = overviewA.config!.coordinatorThreadId;
        const coordinatorPrincipal = {
          kind: "coordinator" as const,
          threadId: coordinatorThreadA,
          projectId: GROUP_A,
        };

        // 1. O(N) MEMORY.md trimming with 1,500 pre-existing lines.
        const head = Option.getOrThrow(
          yield* repository.getDocumentHead(GROUP_A, MEMORY_AUTO_DOCUMENT_PATH),
        );
        const manyLines = [
          "# Memory",
          "",
          ...Array.from(
            { length: 1_500 },
            (_, idx) => `- [Old note ${idx}](memory/2026-01-01-old-${idx}.md) — old ${idx}`,
          ),
        ].join("\n");
        yield* service.writeDocument(
          {
            requestId: "wave16-seed-memory",
            projectId: GROUP_A,
            logicalPath: MEMORY_AUTO_DOCUMENT_PATH,
            content: `${manyLines}\n`,
            expectedRevision: head.revision,
          },
          { kind: "user" },
        );

        const memStartMs = performance.now();
        const remembered = yield* service.remember(
          {
            requestId: "wave16-remember-trim",
            projectId: GROUP_A,
            title: "Keep newest",
            note: "Releases ship on Tuesdays after smoke checks pass.",
          },
          coordinatorPrincipal,
        );
        const memElapsedMs = performance.now() - memStartMs;
        const memoryDoc = Option.getOrThrow(
          yield* repository.readDocumentRevision({
            projectId: GROUP_A,
            logicalPath: MEMORY_AUTO_DOCUMENT_PATH,
          }),
        );
        const bulletLines = memoryDoc.content.split("\n").filter((line) => line.startsWith("- ["));
        expect(bulletLines).toHaveLength(256);
        expect(bulletLines.at(-1)).toContain(remembered.path);
        expect(bulletLines[0]).toContain("old-1245.md");
        expect(memElapsedMs).toBeLessThan(1000);

        // 2. createTask reads each dependency once (not twice).
        const goal = yield* service.startGoal(
          {
            requestId: "wave16-goal",
            projectId: GROUP_A,
            objective: "Verify dependency reads",
          },
          { kind: "user" },
        );
        const depIds = [];
        for (let i = 0; i < 5; i += 1) {
          const dep = yield* service.createTask(
            {
              requestId: `wave16-dep-${i}`,
              projectId: GROUP_A,
              goalId: goal.id,
              title: `Dep ${i}`,
              dependsOnTaskIds: [],
            },
            { kind: "user" },
          );
          depIds.push(dep.id);
        }
        const getTaskSpy = vi.spyOn(repository, "getTask");
        yield* service.createTask(
          {
            requestId: "wave16-child",
            projectId: GROUP_A,
            goalId: goal.id,
            title: "Child task",
            dependsOnTaskIds: depIds,
          },
          { kind: "user" },
        );
        expect(getTaskSpy).toHaveBeenCalledTimes(5);
        getTaskSpy.mockRestore();

        // 3. listSummaries pre-filters by principal before per-hub managed worker lookups.
        const listWorkersSpy = vi.spyOn(repository, "listManagedWorkers");
        const scopedSummaries = yield* service.listSummaries({}, coordinatorPrincipal);
        expect(scopedSummaries.summaries.map((s) => s.projectId)).toEqual([GROUP_A]);
        expect(listWorkersSpy).toHaveBeenCalledTimes(1);
        expect(listWorkersSpy).toHaveBeenCalledWith(GROUP_A);
        listWorkersSpy.mockRestore();

        // 4. notifyWorkItemChanged never runs full-project hubWorkRepository.list().
        const workerThreadId = ThreadId.makeUnsafe("wave16-work-thread");
        const workRecord: HubWorkRecord = {
          id: "wave16-work-1",
          projectId: GROUP_A,
          targetProjectId: GROUP_A,
          requestId: "wave16-work-req",
          scopeKey: "source:wave16-scope",
          fingerprint: "fp-wave16",
          taskIndex: 0,
          sourceThreadId: coordinatorThreadA,
          sourceMessageId: MessageId.makeUnsafe("wave16-msg-1"),
          sourceMessages: [
            {
              threadId: coordinatorThreadA,
              messageId: MessageId.makeUnsafe("wave16-msg-1"),
              turnId: TurnId.makeUnsafe("wave16-turn-1"),
              text: "Do work",
              attachments: [],
              createdAt: NOW,
              updatedAt: NOW,
            },
          ],
          creationSpec: {
            prompt: "Do work",
            target: { provider: "codex", model: "gpt-5-codex" },
          },
          title: "Work item",
          workerThreadId,
          state: "working",
          queueReason: null,
          resultSummary: null,
          progress: null,
          slotHeld: true,
          admittedAt: NOW,
          admissionCommandId: CommandId.makeUnsafe("wave16-cmd-1"),
          admissionMessageId: MessageId.makeUnsafe("wave16-msg-1"),
          admissionPreviousState: "queued",
          admissionPreviousSlotHeld: false,
          revision: 0,
          createdAt: NOW,
          updatedAt: NOW,
        };
        yield* hubWorkRepo.submit({
          projectId: GROUP_A,
          requestId: "wave16-work-req",
          scopeKey: "source:wave16-scope",
          fingerprint: "fp-wave16",
          records: [workRecord],
        });
        const hubWorkListSpy = vi.spyOn(hubWorkRepo, "list");
        const hubWorkScopeSpy = vi.spyOn(hubWorkRepo, "listByScope");
        yield* service.notifyWorkItemChanged!({
          projectId: GROUP_A,
          workItemId: workRecord.id,
        });
        expect(hubWorkListSpy).not.toHaveBeenCalled();
        expect(hubWorkScopeSpy).not.toHaveBeenCalled();
        hubWorkListSpy.mockRestore();
        hubWorkScopeSpy.mockRestore();

        // 5. formatContextPacketForTurn batches document reads and does not double-resolve config.
        const getConfigSpy = vi.spyOn(repository, "getConfig");
        const readSingleDocSpy = vi.spyOn(repository, "readDocumentRevision");
        const readBatchDocsSpy = vi.spyOn(repository, "readDocumentRevisions");
        const packetText = yield* service.formatContextPacketForTurn(coordinatorThreadA);
        expect(packetText).toContain("Hub context packet");
        expect(getConfigSpy).toHaveBeenCalledTimes(1);
        // Only ensureProjectBotPlaybook reads a single doc; instructions, decisions, playbook & MEMORY.md batch in 1 call.
        expect(readSingleDocSpy).toHaveBeenCalledTimes(1);
        expect(readBatchDocsSpy).toHaveBeenCalledTimes(1);
        getConfigSpy.mockRestore();
        readSingleDocSpy.mockRestore();
        readBatchDocsSpy.mockRestore();
      }).pipe(Effect.provide(makeProjectAgentHarness())),
  );
});
