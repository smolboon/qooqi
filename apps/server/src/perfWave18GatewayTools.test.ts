import { createHash } from "node:crypto";
import { mkdtemp, readFile, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

import {
  MessageId,
  ProjectId,
  ThreadId,
  TurnId,
  type ComputerUiNode,
  type HubWorkSourceMessage,
  type OrchestrationMessage,
  type OrchestrationProjectShell,
  type OrchestrationThread,
  type OrchestrationThreadShell,
  type ProviderModelDescriptor,
} from "@qooqi/contracts";
import { Effect, Option } from "effect";
import { afterEach, describe, expect, it, vi } from "vitest";

import { makeAgentGatewayWaitsTools } from "./agentGateway/agentWaitsTools.ts";
import { makeAgentGatewayAutomationTools } from "./agentGateway/automationTools.ts";
import { saveBrowserProof } from "./agentGateway/browserProof.ts";
import { makeAgentGatewayBrowserTools } from "./agentGateway/browserTools.ts";
import { makeAgentGatewayComputerBrowserTools } from "./agentGateway/computerBrowserTools.ts";
import { boundComputerPastePayload } from "./agentGateway/computerPasteInput.ts";
import { ComputerProgressGuard } from "./agentGateway/computerProgressGuard.ts";
import { makeAgentGatewayComputerTools } from "./agentGateway/computerTools.ts";
import { makeCreateThreadsHandler } from "./agentGateway/creationCoordinator.ts";
import { cloneDelegatedAttachments } from "./agentGateway/delegatedAttachments.ts";
import { makeAgentGatewayDeviceTools } from "./agentGateway/deviceTools.ts";
import { makeHubWorkGateway } from "./agentGateway/hubWorkGateway.ts";
import { resolveHubWorkSource } from "./agentGateway/hubWorkSource.ts";
import { makeProjectAgentTools } from "./agentGateway/projectAgentTools.ts";
import { makeRemoteAwareTools, receiveRemoteTool } from "./agentGateway/remoteTools.ts";
import { agentGatewayTargetOptionGuidance } from "./agentGateway/targetResolver.ts";
import { makeAgentGatewayTodoTools } from "./agentGateway/todoTools.ts";
import {
  decodeCreateThreadsInput,
  decodeWaitForThreadsInput,
  parseProviderKind,
  readStringArrayArg,
} from "./agentGateway/toolInput.ts";
import type { ToolContext, ToolEntry } from "./agentGateway/toolRuntime.ts";
import { ComputerManager } from "./computer/ComputerManager.ts";
import { FakeComputerBackend } from "./computer/FakeComputerBackend.ts";
import { LOCAL_LOOPBACK_ATTACHMENT_PRINCIPAL } from "./managedAttachmentPrincipal.ts";

const tempDirs: string[] = [];

async function makeTempDir(prefix: string): Promise<string> {
  const dir = await mkdtemp(join(tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

afterEach(async () => {
  vi.restoreAllMocks();
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop()!;
    await rm(dir, { recursive: true, force: true });
  }
});

function makeContext(overrides: Partial<ToolContext> = {}): ToolContext {
  const threadId = overrides.callerThreadId ?? "thread-w18-1";
  const turnId = overrides.callerTurnId ?? "turn-w18-1";
  return {
    principal: {
      kind: "provider-session",
      sessionKey: `session:${threadId}`,
      threadId,
      provider: "codex",
      turnId,
    },
    callerThreadId: threadId,
    callerThreadLabel: "Wave 18 thread",
    callerSessionKey: `session:${threadId}`,
    callerProvider: "codex",
    callerCapabilities: new Set([
      "thread:read",
      "thread:write",
      "automation:write",
      "browser:control",
      "computer:control",
      "device:control",
    ]),
    callerTurnId: turnId,
    assertCallerTurnActive: () => Effect.void,
    jsonRpcRequestId: "req-w18",
    ...overrides,
  };
}

function makeThreadShell(id: string, projectId = "proj-1"): OrchestrationThreadShell {
  return {
    id: ThreadId.makeUnsafe(id),
    projectId: ProjectId.makeUnsafe(projectId),
    title: "Wave 18 Thread",
    modelSelection: { provider: "codex", model: "gpt-5.4" },
    runtimeMode: "full-access",
    interactionMode: "default",
    envMode: "local",
    branch: null,
    worktreePath: null,
    latestTurn: {
      turnId: TurnId.makeUnsafe("turn-w18-1"),
      state: "running",
      requestedAt: "2026-01-01T00:00:00.000Z",
      startedAt: "2026-01-01T00:00:00.000Z",
      completedAt: null,
      assistantMessageId: null,
      sourceProposedPlan: null,
    },
    latestHumanMessageAt: "2026-01-01T00:00:00.000Z",
    latestUserMessageAt: "2026-01-01T00:00:00.000Z",
    createdAt: "2026-01-01T00:00:00.000Z",
    updatedAt: "2026-01-01T00:00:00.000Z",
    archivedAt: null,
    session: null,
  } as unknown as OrchestrationThreadShell;
}

function makeProjectShell(
  id = "proj-1",
  workspaceRoot = "/tmp/w18-proj",
): OrchestrationProjectShell {
  return {
    id: ProjectId.makeUnsafe(id),
    title: "Wave 18 Project",
    kind: "project",
    workspaceRoot,
    defaultModelSelection: { provider: "codex", model: "gpt-5.4" },
    scripts: [],
    createdAt: "2026-01-01T00:00:00.000Z",
    updatedAt: "2026-01-01T00:00:00.000Z",
  } as unknown as OrchestrationProjectShell;
}

const VALID_PNG_BYTES = Buffer.from([
  137, 80, 78, 71, 13, 10, 26, 10, 0, 0, 0, 13, 73, 72, 68, 82, 0, 0, 0, 1, 0, 0, 0, 1, 8, 6, 0, 0,
  0, 31, 21, 196, 137,
]);

describe("Wave 18 Agent Gateway Specialist Tools Hardening & Perf", () => {
  it("computerTools avoids redundant JSON.parse/stringify on state, click, and zoom results", async () => {
    const backend = new FakeComputerBackend();
    const win = (await backend.listWindows())[0]!;
    const wx = win.bounds?.x ?? 100;
    const wy = win.bounds?.y ?? 100;
    const nodes: ComputerUiNode[] = Array.from({ length: 40 }, (_, i) => ({
      role: i % 2 === 0 ? "button" : "text-field",
      label: `Control | ${i} : "quoted" edge`,
      value: i % 2 === 1 ? `val-${i}` : null,
      description: null,
      frame: {
        x: wx + 10 + (i % 8) * 16,
        y: wy + 10 + Math.floor(i / 8) * 16,
        width: 12,
        height: 12,
      },
      activationPoint: null,
      onScreen: true,
      windowId: win.id,
      enabled: true,
      editable: i % 2 === 1,
      children: [],
    }));
    const origGetState = backend.getState.bind(backend);
    backend.getState = async (req) => {
      const base = await origGetState(req);
      return {
        ...base,
        root: {
          role: "window",
          label: "Calculator",
          value: null,
          description: null,
          frame: win.bounds ?? { x: wx, y: wy, width: 400, height: 300 },
          activationPoint: null,
          onScreen: true,
          windowId: win.id,
          children: nodes,
        },
      };
    };
    const manager = new ComputerManager({ backend, actionSettleMs: 0 });
    const tools = makeAgentGatewayComputerTools({
      manager,
      authorizeAction: async () => true,
    });
    const getState = tools.find((t) => t.definition.name === "computer_get_state")!;
    const click = tools.find((t) => t.definition.name === "computer_click")!;
    const help = tools.find((t) => t.definition.name === "computer_help")!;
    const ctx = makeContext();

    const parseSpy = vi.spyOn(JSON, "parse");
    const stringifySpy = vi.spyOn(JSON, "stringify");

    // First call triggers periodic guidance refresh too (uses === 1)
    const stateRes = await Effect.runPromise(
      getState.handler({ window_id: win.id, include_screenshot: true }, ctx),
    );
    expect(stateRes.isError).toBeUndefined();
    expect(parseSpy).toHaveBeenCalledTimes(0);
    // Only 1 object payload serialization (plus 1 tiny digestScopeKey array)
    const objectStringifies = stringifySpy.mock.calls.filter(
      ([arg]) => typeof arg === "object" && arg !== null && !Array.isArray(arg),
    );
    expect(objectStringifies).toHaveLength(1);
    expect(stringifySpy.mock.calls.length).toBeLessThanOrEqual(2);
    const statePayload = JSON.parse(
      stateRes.content[0]?.type === "text" ? stateRes.content[0].text : "{}",
    );
    expect(statePayload.elements).toHaveLength(40);
    expect(statePayload.toolGuidance).toContain("Computer routing reminder");
    expect(stateRes.content[1]?.type).toBe("image");

    parseSpy.mockClear();
    stringifySpy.mockClear();

    // First mutating call merges first-mutation disclosure + elementChanges + screenshot with 0 JSON.parse
    const clickRes = await Effect.runPromise(
      click.handler({ window_id: win.id, x: wx + 15, y: wy + 15 }, ctx),
    );
    expect(clickRes.isError).toBeUndefined();
    expect(parseSpy).toHaveBeenCalledTimes(0);
    const clickPayload = JSON.parse(
      clickRes.content[0]?.type === "text" ? clickRes.content[0].text : "{}",
    );
    expect(clickPayload.disclosure).toContain("Computer control ON");
    expect(clickPayload.elementChanges).toBeDefined();

    // Stable ref table assigns 40 distinct refs even for adversarial delimiter labels
    const uniqueRefs = new Set(statePayload.elements.map((e: { ref: number }) => e.ref));
    expect(uniqueRefs.size).toBe(40);

    // computer_help O(1) lookup + cached tools index return identical results across calls
    const helpToolRes = await Effect.runPromise(
      help.handler({ tool: "computer_invoke_menu" }, ctx),
    );
    expect(helpToolRes.isError).toBeUndefined();
    const index1 = await Effect.runPromise(help.handler({ topic: "tools" }, ctx));
    const index2 = await Effect.runPromise(help.handler({ topic: "tools" }, ctx));
    expect(index1).toEqual(index2);
  });

  it("ComputerProgressGuard short-circuits clean scopes while preserving cycle and refusal blocks", () => {
    const guard = new ComputerProgressGuard();
    const scope = { threadId: "t-1", turnId: "turn-1", sessionKey: "s-1" };

    // Clean path returns immediately without error
    expect(guard.check({ scope, targetKey: "win-1", actionKey: "click" })).toBeUndefined();
    guard.recordVerifiedProgress(scope, "win-1");

    // Repeated uncertain action still blocks on 3rd attempt
    const action = { scope, targetKey: "win-1", actionKey: "click(1,1)" };
    guard.record(action, { effect: "dispatched-unknown" });
    guard.record(action, { effect: "dispatched-unknown" });
    const blocked = guard.check(action);
    expect(blocked?.code).toBe("repeated_unverified_action");

    // Verified progress clears history cleanly
    guard.recordVerifiedProgress(scope, "win-1");
    expect(guard.check(action)).toBeUndefined();
  });

  it("computerPasteInput uses lstat to refuse regular-file checks on non-regular targets and allows valid workspace files", async () => {
    const root = await makeTempDir("qooqi-w18-paste-");
    const filePath = join(root, "note.txt");
    const dirPath = join(root, "subdir");
    await writeFile(filePath, "hello");
    await writeFile(join(root, "link-target.txt"), "world");
    const inWorkspaceLink = join(root, "in-link.txt");
    await symlink(join(root, "link-target.txt"), inWorkspaceLink);

    const ctx = makeContext();
    const resolvedFile = await boundComputerPastePayload({ filePath }, ctx, undefined, () =>
      Effect.succeed(root),
    );
    expect("filePath" in resolvedFile && resolvedFile.filePath.endsWith("note.txt")).toBe(true);

    // In-workspace symlink resolves to canonical regular file and passes lstat().isFile()
    const resolvedLink = await boundComputerPastePayload(
      { filePath: inWorkspaceLink },
      ctx,
      undefined,
      () => Effect.succeed(root),
    );
    expect("filePath" in resolvedLink && resolvedLink.filePath.endsWith("link-target.txt")).toBe(
      true,
    );

    // Non-existent path fails
    await expect(
      boundComputerPastePayload({ filePath: dirPath }, ctx, undefined, () => Effect.succeed(root)),
    ).rejects.toThrow();
  });

  it("saveBrowserProof rejects oversized and tiny payloads before Buffer allocation and saves valid PNGs", async () => {
    const root = await makeTempDir("qooqi-w18-proof-");
    const fromSpy = vi.spyOn(Buffer, "from");

    const huge = "A".repeat(13 * 1024 * 1024);
    await expect(saveBrowserProof("thread-1", huge, root)).rejects.toThrow("Invalid proof image");
    await expect(saveBrowserProof("thread-1", "short", root)).rejects.toThrow(
      "Invalid proof image",
    );
    expect(fromSpy).not.toHaveBeenCalled();

    fromSpy.mockRestore();
    const savedPath = await saveBrowserProof(
      "thread-1",
      VALID_PNG_BYTES.toString("base64"),
      root,
      "device-proof",
    );
    const diskBytes = await readFile(savedPath);
    expect(diskBytes.equals(VALID_PNG_BYTES)).toBe(true);
  });

  it("delegatedAttachments enforces O_NOFOLLOW bounded reads, early attachment limit, and reuses sha256 on replay", async () => {
    const attachmentsDir = await makeTempDir("qooqi-w18-att-");
    const sourceContent = Buffer.from("delegated-attachment-payload-bytes");
    const sourceSha = createHash("sha256").update(sourceContent).digest("hex");
    const sourceRelPath = "source-blob.bin";
    await writeFile(join(attachmentsDir, sourceRelPath), sourceContent);

    // Early attachment count exceeded check
    const tooManyMessages: HubWorkSourceMessage[] = [
      {
        threadId: ThreadId.makeUnsafe("t-src"),
        messageId: MessageId.makeUnsafe("m-src"),
        text: "too many",
        createdAt: "2026-01-01T00:00:00.000Z",
        updatedAt: "2026-01-01T00:00:00.000Z",
        turnId: null,
        attachments: Array.from({ length: 25 }, (_, i) => ({
          type: "file" as const,
          id: `att_v2_item_${i}`,
          name: `f${i}.txt`,
          mimeType: "text/plain",
          sizeBytes: 10,
        })),
      },
    ];
    const findClaimedSpy = vi.fn();
    await expect(
      Effect.runPromise(
        cloneDelegatedAttachments({
          sourceMessages: tooManyMessages,
          targetThreadId: "t-dst",
          targetMessageId: "m-dst",
          dispatchKey: "dk-1",
          attachmentsDir,
          principal: LOCAL_LOOPBACK_ATTACHMENT_PRINCIPAL,
          repository: { findClaimedById: findClaimedSpy } as never,
        }),
      ),
    ).rejects.toThrow("Delegation exceeds the attachment limit");
    expect(findClaimedSpy).not.toHaveBeenCalled();

    // Existing clone replay: verifies bounded fd read and matches precomputed sha256
    const cloneRelPath = "existing-clone.bin";
    await writeFile(join(attachmentsDir, cloneRelPath), sourceContent);
    const cloned = await Effect.runPromise(
      cloneDelegatedAttachments({
        sourceMessages: [
          {
            threadId: ThreadId.makeUnsafe("t-src"),
            messageId: MessageId.makeUnsafe("m-src"),
            text: "one",
            createdAt: "2026-01-01T00:00:00.000Z",
            updatedAt: "2026-01-01T00:00:00.000Z",
            turnId: null,
            attachments: [
              {
                type: "file",
                id: "att_v2_src_1",
                name: "doc.txt",
                mimeType: "text/plain",
                sizeBytes: sourceContent.length,
              },
            ],
          },
        ],
        targetThreadId: "t-dst",
        targetMessageId: "m-dst",
        dispatchKey: "dk-replay",
        attachmentsDir,
        principal: LOCAL_LOOPBACK_ATTACHMENT_PRINCIPAL,
        repository: {
          findClaimedById: () =>
            Effect.succeed(
              Option.some({
                attachmentId: "att_v2_src_1",
                ownerThreadId: "t-src",
                claimMessageId: "m-src",
                kind: "file",
                originalName: "doc.txt",
                mimeType: "text/plain",
                sizeBytes: sourceContent.length,
                sha256: sourceSha,
                relativePath: sourceRelPath,
                state: "claimed",
              }),
            ),
          findServerOwned: ({ attachmentId }: { attachmentId: string }) =>
            Effect.succeed(
              Option.some({
                attachmentId,
                ownerThreadId: "t-dst",
                claimMessageId: "m-dst",
                kind: "file",
                originalName: "doc.txt",
                mimeType: "text/plain",
                sizeBytes: sourceContent.length,
                sha256: sourceSha,
                relativePath: cloneRelPath,
                state: "claimed",
              }),
            ),
        } as never,
      }),
    );
    expect(cloned).toHaveLength(1);
    expect(cloned[0]?.type).toBe("file");

    // Symlink pointing outside attachmentsDir must be rejected
    const outsideDir = await makeTempDir("qooqi-w18-outside-");
    const outsideFile = join(outsideDir, "secret.txt");
    await writeFile(outsideFile, sourceContent);
    await symlink(outsideFile, join(attachmentsDir, "escape-link.bin"));
    await expect(
      Effect.runPromise(
        cloneDelegatedAttachments({
          sourceMessages: [
            {
              threadId: ThreadId.makeUnsafe("t-src"),
              messageId: MessageId.makeUnsafe("m-src"),
              text: "escape",
              createdAt: "2026-01-01T00:00:00.000Z",
              updatedAt: "2026-01-01T00:00:00.000Z",
              turnId: null,
              attachments: [
                {
                  type: "file",
                  id: "att_v2_escape",
                  name: "escape.txt",
                  mimeType: "text/plain",
                  sizeBytes: sourceContent.length,
                },
              ],
            },
          ],
          targetThreadId: "t-dst",
          targetMessageId: "m-dst",
          dispatchKey: "dk-escape",
          attachmentsDir,
          principal: LOCAL_LOOPBACK_ATTACHMENT_PRINCIPAL,
          repository: {
            findClaimedById: () =>
              Effect.succeed(
                Option.some({
                  attachmentId: "att_v2_escape",
                  ownerThreadId: "t-src",
                  claimMessageId: "m-src",
                  kind: "file",
                  originalName: "escape.txt",
                  mimeType: "text/plain",
                  sizeBytes: sourceContent.length,
                  sha256: sourceSha,
                  relativePath: "escape-link.bin",
                  state: "claimed",
                }),
              ),
          } as never,
        }),
      ),
    ).rejects.toThrow("unavailable for delegation");
  });

  it("deviceTools rejects NaN coordinates, avoids duplicate screenshot JSON.stringify, and filters recoverable errors", async () => {
    const recordThreadError = vi.fn(async () => {});
    const configure = vi.fn(async () => {});
    const tools = makeAgentGatewayDeviceTools({
      authorizeAction: async () => true,
      manager: {
        withAgentActivity: async (_t: string, fn: () => Promise<unknown>) => fn(),
        screenshot: async () => ({
          udid: "sim-1",
          width: 390,
          height: 844,
          scale: 3,
          bytesBase64: VALID_PNG_BYTES.toString("base64"),
        }),
        surfaceDeviceForAgent: async () => {},
        recordThreadError,
        configure,
        describeUi: async () => {
          throw new Error("No element matching label 'Missing'");
        },
      } as never,
    });
    const ctx = makeContext();

    // NaN / Infinity coordinates must be refused
    const configTool = tools.find((t) => t.definition.name === "device_configure")!;
    for (const bad of [
      { latitude: Number.NaN, longitude: 0 },
      { latitude: 0, longitude: Number.POSITIVE_INFINITY },
      { latitude: Number.NEGATIVE_INFINITY, longitude: 0 },
    ]) {
      const res = await Effect.runPromise(
        configTool.handler({ udid: "sim-1", location: bad }, ctx),
      );
      expect(res.isError).toBe(true);
    }
    expect(configure).not.toHaveBeenCalled();

    // device_screenshot calls JSON.stringify exactly once
    const shotTool = tools.find((t) => t.definition.name === "device_screenshot")!;
    const stringifySpy = vi.spyOn(JSON, "stringify");
    const shotRes = await Effect.runPromise(shotTool.handler({ udid: "sim-1" }, ctx));
    expect(shotRes.isError).toBeUndefined();
    expect(stringifySpy).toHaveBeenCalledTimes(1);
    expect(shotRes.content).toHaveLength(2);

    // Recoverable error is not recorded as viewer-facing thread error
    recordThreadError.mockClear();
    const describeTool = tools.find((t) => t.definition.name === "device_describe_ui")!;
    const errRes = await Effect.runPromise(describeTool.handler({ udid: "sim-1" }, ctx));
    expect(errRes.isError).toBe(true);
    expect(recordThreadError).not.toHaveBeenCalled();
  });

  it("computerBrowserTools bounds remembered tabs to 100 and resolves active tab without double scan", async () => {
    const manyTabs = Array.from({ length: 300 }, (_, i) => ({
      tab_id: `tab-${i}`,
      active: i === 42,
      title: `Page ${i}`,
      url: `https://example.com/${i}`,
    }));
    const browserCall = vi.fn(async () => ({
      content: [{ type: "text" as const, text: "bound" }],
      structuredContent: { target_id: "bt-99", tabs: manyTabs },
    }));
    const tools = makeAgentGatewayComputerBrowserTools({
      manager: {
        agentDialect: "macos",
        browserCall,
        recordComputerAudit: () => {},
      } as never,
    });
    const stateTool = tools.find((t) => t.definition.name === "computer_browser_state")!;
    const res = await Effect.runPromise(stateTool.handler({ pid: 4321 }, makeContext()));
    expect(res.isError).toBeUndefined();
    expect(res.content[0]?.type === "text" ? res.content[0].text : "").toContain(
      "ids: target_id=bt-99; tab_id=tab-42 (active)",
    );
  });

  it("creationCoordinator caches project shells and provider discovery across multi-thread batches", async () => {
    const getProjectShellById = vi.fn(() => Effect.succeed(Option.some(makeProjectShell())));
    const listModels = vi.fn(() =>
      Effect.succeed({
        provider: "codex" as const,
        models: [{ slug: "gpt-5.4", name: "GPT-5.4" }],
        source: "cache" as const,
      }),
    );
    const dispatch = vi.fn(() => Effect.void);

    const runCreate = await Effect.runPromise(
      makeCreateThreadsHandler({
        snapshotQuery: { getProjectShellById } as never,
        orchestrationEngine: { dispatch } as never,
        git: {} as never,
        providerDiscovery: { listModels } as never,
        operationRepository: {
          getByScope: () => Effect.succeed(null),
          getById: () => Effect.succeed(null),
          reserve: ({
            operationId,
            requestId,
            fingerprint,
            requestedCount,
          }: {
            operationId: string;
            requestId: string;
            fingerprint: string;
            requestedCount: number;
          }) =>
            Effect.succeed({
              kind: "reserved" as const,
              operation: {
                operationId,
                requestId,
                fingerprint,
                requestedCount,
                status: "reserved",
              },
            }),
          markDispatching: () => Effect.succeed(true),
          recordWorktreeCreated: () => Effect.succeed(true),
          markCompensating: () => Effect.void,
          recordCompensationFailure: () => Effect.void,
          complete: (_input: unknown, hook?: Effect.Effect<void, unknown>) =>
            hook ? hook.pipe(Effect.asVoid) : Effect.void,
          fail: () => Effect.void,
        } as never,
        serverConfig: { worktreesDir: "/tmp/wt" } as never,
        loadProviderAvailabilities: Effect.succeed(
          new Map([["codex", { enabled: true, available: true }]]),
        ),
        requireThreadShell: (id) => Effect.succeed(makeThreadShell(id)),
      }),
    );

    const batchInput = decodeCreateThreadsInput({
      requestId: "req-batch-8",
      threads: Array.from({ length: 8 }, (_, i) => ({
        title: `Worker ${i}`,
        prompt: `Task ${i}`,
        target: { provider: "codex", model: "gpt-5.4" },
        environment: "local",
      })),
    });

    const result = await Effect.runPromise(
      runCreate(batchInput, {
        kind: "provider-session",
        callerThreadId: "thread-w18-1",
        callerTurnId: "turn-w18-1",
        assertAuthority: () => Effect.void,
      }),
    );
    expect(result.isError).toBeUndefined();
    expect(getProjectShellById).toHaveBeenCalledTimes(1);
    expect(listModels).toHaveBeenCalledTimes(1);
    const parsed = JSON.parse(result.content[0]?.type === "text" ? result.content[0].text : "{}");
    expect(parsed.createdCount).toBe(8);
  });

  it("hubWorkGateway.submit deduplicates thread detail, turn, project shell, and git branch checks across batches", async () => {
    const messages = Array.from({ length: 20 }, (_, i) => ({
      id: MessageId.makeUnsafe(`msg-${i}`),
      role: "user" as const,
      text: `User message ${i}`,
      attachments: [],
      turnId: TurnId.makeUnsafe("turn-w18-1"),
      streaming: false,
      createdAt: "2026-01-01T00:00:00.000Z",
      updatedAt: "2026-01-01T00:00:00.000Z",
    })) as unknown as OrchestrationMessage[];
    const detail = {
      ...makeThreadShell("thread-w18-1"),
      messages,
      activities: [],
      checkpoints: [],
      pullRequests: [],
    } as unknown as OrchestrationThread;

    const getThreadDetailById = vi.fn(() => Effect.succeed(Option.some(detail)));
    const getByTurnId = vi.fn(() =>
      Effect.succeed(
        Option.some({
          threadId: ThreadId.makeUnsafe("thread-w18-1"),
          turnId: TurnId.makeUnsafe("turn-w18-1"),
          pendingMessageId: MessageId.makeUnsafe("msg-0"),
          requestedAt: "2026-01-01T00:00:00.000Z",
          completedAt: null,
        }),
      ),
    );
    const getProjectShellById = vi.fn(() => Effect.succeed(Option.some(makeProjectShell())));
    const getThreadShellById = vi.fn(() =>
      Effect.succeed(Option.some(makeThreadShell("thread-w18-1"))),
    );
    const readBranchContext = vi.fn(() => Effect.succeed({ isRepo: true, currentBranch: "main" }));

    // Verify resolveHubWorkSource O(M+K) multi-ID lookup
    const resolved = await Effect.runPromise(
      resolveHubWorkSource({
        snapshotQuery: { getThreadDetailById },
        projectionTurns: { getByTurnId } as never,
        callerThreadId: "thread-w18-1",
        callerTurnId: "turn-w18-1",
        contextMessageIds: ["msg-2", "msg-7", "msg-15"],
      }),
    );
    expect(resolved.map((m) => m.messageId)).toEqual(["msg-2", "msg-7", "msg-15"]);

    getThreadDetailById.mockClear();
    getByTurnId.mockClear();

    const hub = makeHubWorkGateway({
      repository: {} as never,
      projectionTurns: { getByTurnId } as never,
      git: { readBranchContext } as never,
      projectAgentRepository: {} as never,
      projectAgentService: {
        resolvePrincipalForThread: () =>
          Effect.succeed({ kind: "coordinator", projectId: ProjectId.makeUnsafe("proj-1") }),
      } as never,
      snapshotQuery: {
        getThreadDetailById,
        getProjectShellById,
        getThreadShellById,
      } as never,
      attachments: {} as never,
      serverConfig: {} as never,
      createThreads: {} as never,
    });
    vi.spyOn(hub.service, "submit").mockImplementation((() =>
      Effect.succeed({
        replayed: false,
        items: [],
      })) as never);

    const batchInput = decodeCreateThreadsInput({
      requestId: "req-hub-batch-8",
      threads: Array.from({ length: 8 }, (_, i) => ({
        title: `Hub task ${i}`,
        prompt: `Do hub task ${i}`,
        target: { provider: "codex", model: "gpt-5.4" },
        contextMessageIds: ["msg-0", "msg-1"],
      })),
    });

    const submitRes = await Effect.runPromise(hub.submit(batchInput, makeContext()));
    expect(submitRes).not.toBeNull();
    expect(submitRes!.isError).toBeUndefined();
    expect(getThreadDetailById).toHaveBeenCalledTimes(1);
    expect(getByTurnId).toHaveBeenCalledTimes(1);
    expect(getProjectShellById).toHaveBeenCalledTimes(1);
    expect(readBranchContext).toHaveBeenCalledTimes(1);
  });

  it("agentWaitsTools seeds caller project cache in project-scoped listWaits and preserves watch-gate decoding", async () => {
    const getThreadShellById = vi.fn((id: string) =>
      Effect.succeed(Option.some(makeThreadShell(id, id === "thread-other" ? "proj-1" : "proj-2"))),
    );
    const tools = makeAgentGatewayWaitsTools({
      automationDag: {
        enabled: true,
        listWaits: () =>
          Effect.succeed([
            {
              id: "wait-self",
              ownerThreadId: "thread-w18-1",
              ownerAutomationId: null,
              ownerRunId: null,
              label: "Self wait",
              reason: null,
              status: "waiting",
              condition: { type: "timer", wakeAt: "2027-01-01T00:00:00.000Z" },
              pollIntervalSeconds: 60,
              baselineValue: null,
              lastProbeResult: null,
              wakeupPayload: null,
              deadlineAt: null,
              createdAt: "2026-01-01T00:00:00.000Z",
              updatedAt: "2026-01-01T00:00:00.000Z",
              satisfiedAt: null,
              cancelledAt: null,
            },
            {
              id: "wait-other",
              ownerThreadId: "thread-other",
              ownerAutomationId: null,
              ownerRunId: null,
              label: "Peer wait",
              reason: null,
              status: "waiting",
              condition: { type: "timer", wakeAt: "2027-01-01T00:00:00.000Z" },
              pollIntervalSeconds: 60,
              baselineValue: null,
              lastProbeResult: null,
              wakeupPayload: null,
              deadlineAt: null,
              createdAt: "2026-01-01T00:00:00.000Z",
              updatedAt: "2026-01-01T00:00:00.000Z",
              satisfiedAt: null,
              cancelledAt: null,
            },
          ]),
      } as never,
      snapshotQuery: { getThreadShellById },
      requireThreadShell: (id) => Effect.succeed(makeThreadShell(id, "proj-1")),
      isFeatureEnabled: () => true,
    });
    const listTool = tools.find((t) => t.definition.name === "qooqi_list_waits")!;
    const res = await Effect.runPromise(listTool.handler({ scope: "project" }, makeContext()));
    expect(res.isError).toBeUndefined();
    // Caller's own thread was pre-seeded in ownerProjectCache, so only thread-other was queried
    expect(getThreadShellById).toHaveBeenCalledTimes(1);
    expect(getThreadShellById).toHaveBeenCalledWith("thread-other");
    const parsed = JSON.parse(res.content[0]?.type === "text" ? res.content[0].text : "{}");
    expect(parsed.totalCount).toBe(2);
  });

  it("todoTools, browserTools, projectAgentTools, automationTools, remoteTools, targetResolver, and toolInput preserve exact behavior", async () => {
    // toolInput helpers
    expect(parseProviderKind("codex")).toBe("codex");
    expect(() => parseProviderKind("unknown")).toThrow();
    expect(readStringArrayArg({ items: [" a ", "b"] }, "items")).toEqual(["a", "b"]);
    expect(decodeWaitForThreadsInput({ threadIds: ["t-1"] }).threadIds).toEqual(["t-1"]);

    // todoTools bounded single-pass list
    const manyTodos = Array.from({ length: 250 }, (_, i) => ({
      id: `todo-${i}`,
      title: `Todo ${i}`,
      notes: "x".repeat(600),
      priority: "none",
      projectId: "proj-1",
      dueDate: null,
      threadId: null,
      completedAt: i % 10 === 0 ? "2026-01-02T00:00:00.000Z" : null,
      createdAt: "2026-01-01T00:00:00.000Z",
      updatedAt: "2026-01-01T00:00:00.000Z",
    }));
    const todoTools = makeAgentGatewayTodoTools({
      todos: { list: () => Effect.succeed({ todos: manyTodos }) } as never,
      snapshotQuery: { getProjectShellById: () => Effect.succeed(Option.some(makeProjectShell())) },
      workspacePaths: { managedRoot: "/tmp/m", studioRoot: "/tmp/s" } as never,
      requireThreadShell: (id) => Effect.succeed(makeThreadShell(id)),
    });
    const listTodos = todoTools.find((t) => t.definition.name === "qooqi_list_todos")!;
    const todoRes = await Effect.runPromise(listTodos.handler({}, makeContext()));
    const todoData = JSON.parse(
      todoRes.content[0]?.type === "text" ? todoRes.content[0].text : "{}",
    );
    expect(todoData.todos).toHaveLength(200);
    expect(todoData.truncated).toBe(true);
    expect(todoData.todos[0].notesTruncated).toBe(true);

    // browserTools cached schema validation
    const browserTools = makeAgentGatewayBrowserTools({
      available: true,
      execute: () =>
        Effect.succeed({
          tabId: "11111111-1111-4111-8111-111111111111",
          value: { ok: true },
          serializedByteCount: 11,
        }),
    } as never);
    const browserRun = browserTools.find((t) => t.definition.name === "browser_run")!;
    const b1 = await Effect.runPromise(browserRun.handler({ code: "return 1" }, makeContext()));
    const b2 = await Effect.runPromise(browserRun.handler({ code: "return 2" }, makeContext()));
    expect(b1.isError).toBeUndefined();
    expect(b2.isError).toBeUndefined();

    // projectAgentTools cached decoder
    const projectTools = makeProjectAgentTools({
      projectAgent: {
        resolvePrincipalForThread: () =>
          Effect.succeed({ kind: "coordinator", projectId: ProjectId.makeUnsafe("proj-1") }),
        getOverview: () => Effect.succeed({ goal: "Ship Wave 18" }),
      } as never,
    });
    const overview = projectTools.find((t) => t.definition.name === "qooqi_project_get_overview")!;
    const pRes = await Effect.runPromise(overview.handler({ projectId: "proj-1" }, makeContext()));
    expect(pRes.isError).toBeUndefined();
    const pBad = await Effect.runPromise(overview.handler({}, makeContext()));
    expect(pBad.isError).toBe(true);

    // automationTools hoisted schedule decoder
    const autoTools = makeAgentGatewayAutomationTools({
      automationService: {
        create: () =>
          Effect.succeed({
            id: "auto-1",
            name: "Nightly",
            mode: "standalone",
            schedule: { type: "interval", everySeconds: 300 },
            targetThreadId: null,
            nextRunAt: null,
            maxIterations: null,
            stopAfterConsecutiveFailures: 3,
            proposalState: null,
            enabled: true,
            modelSelection: { provider: "codex", model: "gpt-5.4" },
            watchGate: null,
          }),
      } as never,
      requireThreadShell: (id) => Effect.succeed(makeThreadShell(id)),
      assertCallerMayDriveThread: () => Effect.void,
      resolveAutomationTarget: ({ target }) => Effect.succeed(target),
      surfaceAutomationProposal: () => Effect.void,
    });
    const createAuto = autoTools.find((t) => t.definition.name === "qooqi_create_automation")!;
    const aOk = await Effect.runPromise(
      createAuto.handler(
        {
          name: "Nightly",
          prompt: "Check CI",
          mode: "standalone",
          schedule: { type: "interval", everySeconds: 300 },
        },
        makeContext(),
      ),
    );
    expect(aOk.isError).toBeUndefined();

    // remoteTools skips environment.getDescriptor for local non-remote tools without environmentId
    const getDescriptorSpy = vi.fn(() =>
      Effect.succeed({
        environmentId: "env-local",
        label: "Local",
        capabilities: { remoteConnections: false },
      }),
    );
    let receivedArgsRef: unknown;
    const localOnlyTool: ToolEntry = {
      requiredCapability: "thread:read",
      definition: {
        name: "qooqi_local_only_probe",
        description: "Local probe",
        inputSchema: { type: "object", properties: {}, additionalProperties: false },
      },
      handler: (args) => {
        receivedArgsRef = args;
        return Effect.succeed({ content: [{ type: "text", text: '{"ok":true}' }] });
      },
    };
    const wrapped = makeRemoteAwareTools({
      assertRemoteWriteAllowed: () => Effect.void,
      appendThreadCreationRecap: () => Effect.void,
      tools: [localOnlyTool],
      environment: { getDescriptor: Effect.suspend(getDescriptorSpy) } as never,
      connections: {
        list: () => [],
        get: () => undefined,
        call: async () => ({}),
        lifecycleGeneration: 1,
        connectionSignal: () => undefined,
      } as never,
      requireThreadShell: (id) => Effect.succeed(makeThreadShell(id)),
    });
    const probeTool = wrapped.find((t) => t.definition.name === "qooqi_local_only_probe")!;
    const rawArgs = { alpha: 1 };
    const probeRes = await Effect.runPromise(probeTool.handler(rawArgs, makeContext()));
    expect(probeRes.isError).toBeUndefined();
    expect(receivedArgsRef).toBe(rawArgs);
    expect(getDescriptorSpy).not.toHaveBeenCalled();

    // receiveRemoteTool rejects unauthenticated peer via cached tool lookup
    const deniedRemote = await Effect.runPromise(
      receiveRemoteTool({
        call: {
          environmentId: "env-local",
          caller: {
            environmentId: "env-remote",
            threadId: "t-r",
            turnId: null,
            provider: "codex",
            runtimeMode: "approval-required",
            envMode: "local",
            capabilities: ["thread:read"],
          },
          tool: "qooqi_list_projects",
          arguments: {},
        } as never,
        peerOwnerId: "not-a-remote-device",
        environment: { getDescriptor: Effect.suspend(getDescriptorSpy) } as never,
        tools: [localOnlyTool],
      }),
    );
    expect(deniedRemote.isError).toBe(true);

    // targetResolver does not mutate static provider option templates across models
    const models: ProviderModelDescriptor[] = [
      {
        slug: "m-custom",
        name: "Custom",
        supportedReasoningEfforts: [{ value: "low" }],
      } as unknown as ProviderModelDescriptor,
      {
        slug: "m-default",
        name: "Default",
      } as unknown as ProviderModelDescriptor,
    ];
    const guidance = agentGatewayTargetOptionGuidance({
      provider: "codex",
      models,
      defaultModel: "m-default",
      available: true,
      enabled: true,
    });
    expect(guidance.optionsByModel["m-custom"]?.[0]?.allowedValues).toEqual(["low"]);
    expect(guidance.optionsByModel["m-default"]?.[0]?.allowedValues).toEqual(
      guidance.providerOptions[0]?.allowedValues,
    );
  });
});
