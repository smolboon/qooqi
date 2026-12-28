import { registerPiNativeCatalog } from "./piNativeCatalog.ts";
import { refreshPiOpenCodeCatalog } from "./piOpenCodeCatalog";
import crypto from "node:crypto";
import path from "node:path";
import type { ChildProcess } from "node:child_process";

import type {
  BashOperations,
  ModelRegistry,
  ModelRuntime,
  AgentSession as PiAgentSession,
  ExtensionUIContext,
  InlineExtension,
  ToolDefinition,
} from "@earendil-works/pi-coding-agent";
import type { AgentToolResult, ThinkingLevel } from "@earendil-works/pi-agent-core";
import type { Api, ImageContent, Model, TextContent } from "@earendil-works/pi-ai";
import {
  ApprovalRequestId,
  EventId,
  type ProviderListModelsResult,
  type ProviderSession,
  type ProviderUserInputAnswers,
  RuntimeItemId,
  type ThreadTokenUsageSnapshot,
  TurnId,
  type UserInputQuestion,
} from "@qooqi/contracts";
import {
  execShellCommandSync,
  spawnProcess as spawnPlatformProcess,
  type RuntimeSpawnOptions,
} from "@qooqi/shared/processRuntime";
import { stripTerminalControlSequences } from "@qooqi/shared/text";

import {
  type QooqiHarnessPolicyDeliveryState,
  takeQooqiHarnessPolicyForProviderSession,
} from "../agentGateway/harnessPolicy.ts";
import {
  callAgentGatewayMcpTool,
  listAgentGatewayMcpTools,
  type AgentGatewayMcpFetch,
} from "../agentGateway/mcpInjection.ts";
import { type AgentGatewayMcpConnection } from "../agentGateway/Services/AgentGatewayCredentials.ts";
import { QOOQI_COMPUTER_TOOL_NAMES } from "../agentGateway/computerToolPermission.ts";
import {
  type AgentGatewayCapabilityInput,
  type AgentGatewaySessionLease,
} from "../agentGateway/sessionLease.ts";
import { type PiPackageImporter } from "./piSdkImports.ts";
import { buildProviderChildEnvironment } from "../providerChildEnvironment.ts";
import { resolveProviderSessionInstanceId } from "./Services/ProviderAdapter.ts";
import { fetchOpenRouterModels, OPENROUTER_BASE_URL } from "./OpenRouterDiscovery.ts";
import {
  buildProviderProcessEnv,
  computeProviderProcessEnv,
  ensurePrivateProviderHome,
  MODEL_PROVIDER_API_KEY_ENV_MAPPINGS,
} from "./providerProcessEnv.ts";
import { clampUsagePercent, nonNegativeFiniteNumber, positiveFiniteNumber } from "./tokenUsage.ts";
import { type EventNdjsonLogger } from "./Layers/EventNdjsonLogger.ts";
import {
  teardownChildProcessTree,
  teardownProviderProcessTree,
} from "./supervisedProcessTeardown.ts";

export const PROVIDER = "pi" as const;

export function buildPiTurnPrompt(
  state: QooqiHarnessPolicyDeliveryState,
  input: { readonly text: string; readonly gatewayControlAvailable: boolean },
): string {
  const harnessPolicy = takeQooqiHarnessPolicyForProviderSession(state, {
    provider: PROVIDER,
    scopedGatewayConnectionAvailable: input.gatewayControlAvailable,
  });
  return [harnessPolicy, input.text].filter(Boolean).join("\n\n");
}

export const resolvePiStartInstanceId = resolveProviderSessionInstanceId;

export const DEFAULT_PI_THINKING_LEVEL: ThinkingLevel = "medium";
const PI_THINKING_OPTIONS: ReadonlyArray<{
  readonly value: ThinkingLevel;
  readonly label: string;
  readonly description: string;
  readonly isDefault?: true;
}> = [
  { value: "off", label: "Off", description: "No extra reasoning" },
  { value: "minimal", label: "Minimal", description: "Light reasoning" },
  { value: "low", label: "Low", description: "Faster reasoning" },
  { value: "medium", label: "Medium", description: "Balanced reasoning", isDefault: true },
  { value: "high", label: "High", description: "Deeper reasoning" },
  { value: "xhigh", label: "Extra High", description: "Extra-high reasoning" },
  { value: "max", label: "Max", description: "Maximum reasoning" },
];
const PI_DEFAULT_SUPPORTED_THINKING_LEVELS = new Set<ThinkingLevel>([
  "off",
  "minimal",
  "low",
  "medium",
  "high",
]);
const PI_ANTHROPIC_ENSURED_MODEL_IDS = [
  "claude-fable-5-1",
  "claude-fable-5",
  "claude-opus-4-8",
] as const;
type PiAnthropicEnsuredModelId = (typeof PI_ANTHROPIC_ENSURED_MODEL_IDS)[number];

/** Metadata for models an OAuth/extension Anthropic catalog omits; mirrors `@earendil-works/pi-ai`, Fable 5.1 uses published pricing. */
const PI_ANTHROPIC_ENSURED_MODEL_TEMPLATES: Record<
  PiAnthropicEnsuredModelId,
  {
    readonly id: PiAnthropicEnsuredModelId;
    readonly name: string;
    readonly reasoning: true;
    readonly thinkingLevelMap: NonNullable<Model<Api>["thinkingLevelMap"]>;
    readonly compat: NonNullable<Model<Api>["compat"]>;
    readonly input: Array<"text" | "image">;
    readonly cost: Model<Api>["cost"];
    readonly contextWindow: number;
    readonly maxTokens: number;
  }
> = {
  "claude-fable-5-1": {
    id: "claude-fable-5-1",
    name: "Claude Fable 5.1",
    reasoning: true,
    thinkingLevelMap: { off: null, xhigh: "xhigh", max: "max" },
    compat: { forceAdaptiveThinking: true },
    input: ["text", "image"],
    cost: { input: 10, output: 50, cacheRead: 0.25, cacheWrite: 12.5 },
    contextWindow: 1_000_000,
    maxTokens: 128_000,
  },
  "claude-fable-5": {
    id: "claude-fable-5",
    name: "Claude Fable 5",
    reasoning: true,
    thinkingLevelMap: { off: null, xhigh: "xhigh", max: "max" },
    compat: { forceAdaptiveThinking: true },
    input: ["text", "image"],
    cost: { input: 10, output: 50, cacheRead: 1, cacheWrite: 12.5 },
    contextWindow: 1_000_000,
    maxTokens: 128_000,
  },
  "claude-opus-4-8": {
    id: "claude-opus-4-8",
    name: "Claude Opus 4.8",
    reasoning: true,
    thinkingLevelMap: { xhigh: "xhigh", max: "max" },
    compat: { forceAdaptiveThinking: true, supportsTemperature: false },
    input: ["text", "image"],
    cost: { input: 5, output: 25, cacheRead: 0.5, cacheWrite: 6.25 },
    contextWindow: 1_000_000,
    maxTokens: 128_000,
  },
};

type PiModelRegistry = Pick<ModelRegistry, "find" | "getAll">;
export type PiCodingAgentModule = typeof import("@earendil-works/pi-coding-agent");
type PiAgentRuntime = Awaited<ReturnType<PiCodingAgentModule["createAgentSessionRuntime"]>>;
type PiShellConfig = Omit<ReturnType<PiCodingAgentModule["getShellConfig"]>, "commandTransport"> & {
  readonly commandTransport?: "argv" | "stdin" | "env";
};

/** The Pi CLI supplies these as built-in extensions; wrapping them as built-ins preserves `noExtensions` and `-builtin:<name>` disabling. */
export function makePiBuiltInExtensionFactories(
  sdk: Pick<
    PiCodingAgentModule,
    "createCodemodeExtension" | "createToolSearchExtension" | "createMcpExtension"
  >,
): InlineExtension[] {
  return [
    {
      name: "codemode",
      factory: sdk.createCodemodeExtension(),
      replaceable: true,
      builtin: true,
    },
    {
      name: "tool-search",
      factory: sdk.createToolSearchExtension(),
      replaceable: true,
      builtin: true,
    },
    {
      name: "mcp",
      factory: sdk.createMcpExtension(),
      replaceable: true,
      builtin: true,
    },
  ];
}

interface PiActiveProcess {
  readonly child: ChildProcess;
  teardown: Promise<void> | undefined;
  teardownRequested: boolean;
  teardownProven: boolean;
}

export interface PiBashProcessSupervisor {
  readonly operations: BashOperations;
  readonly setShellPath: (shellPath: string | undefined) => void;
  readonly teardownAll: () => Promise<void>;
}

export interface PiBashProcessSupervisorOptions {
  readonly lowerPriority?: boolean;
  readonly getShellConfig: (shellPath?: string) => PiShellConfig;
  readonly environment?: Readonly<Record<string, string>>;
  readonly instanceId?: string;
  readonly homeDir?: string;
  readonly isolationRootDir?: string;
  readonly spawnProcess?: (
    command: string,
    args: ReadonlyArray<string>,
    options: RuntimeSpawnOptions,
  ) => ChildProcess;
  readonly teardownProcessTree?: typeof teardownProviderProcessTree;
}

export function makePiBashProcessSupervisor(
  options: PiBashProcessSupervisorOptions,
): PiBashProcessSupervisor {
  const spawnProcess =
    options.spawnProcess ??
    ((command: string, args: ReadonlyArray<string>, spawnOptions: RuntimeSpawnOptions) =>
      spawnPlatformProcess(command, args, {
        ...spawnOptions,
        requireExecutable: true,
        ownProcessGroup: true,
      }));
  const teardownProcessTree = options.teardownProcessTree ?? teardownProviderProcessTree;
  const activeProcesses = new Set<PiActiveProcess>();
  let configuredShellPath: string | undefined;

  const startTeardown = (active: PiActiveProcess): Promise<void> => {
    active.teardownRequested = true;
    active.teardown ??= teardownChildProcessTree(active.child, teardownProcessTree).then(
      () => {
        active.teardownProven = true;
      },
      (cause) => {
        active.teardown = undefined;
        throw cause;
      },
    );
    return active.teardown;
  };

  const operations: BashOperations = {
    exec: async (command, cwd, execution) => {
      if (execution.signal?.aborted) {
        throw new Error("aborted");
      }
      const timeoutMs = execution.timeout === undefined ? undefined : execution.timeout * 1_000;
      if (
        execution.timeout !== undefined &&
        (!Number.isFinite(execution.timeout) || execution.timeout <= 0)
      ) {
        throw new Error("Invalid timeout: must be a finite number of seconds");
      }
      if (timeoutMs !== undefined && timeoutMs > 2_147_483_647) {
        throw new Error(`Invalid timeout: maximum is ${String(2_147_483_647 / 1_000)} seconds`);
      }
      const shell = options.getShellConfig(configuredShellPath);
      const commandTransport = shell.commandTransport ?? "argv";
      const commandFromStdin = commandTransport === "stdin";
      const computedEnv = computeProviderProcessEnv({
        driver: PROVIDER,
        env: execution.env ?? process.env,
        overlay: commandTransport === "env" ? { PI_BASH_COMMAND: command } : undefined,
        ...(options.environment !== undefined ? { environment: options.environment } : {}),
        ...(options.instanceId !== undefined ? { instanceId: options.instanceId } : {}),
        ...(options.homeDir !== undefined ? { homeDir: options.homeDir } : {}),
        ...(options.isolationRootDir !== undefined
          ? { isolationRootDir: options.isolationRootDir }
          : {}),
      });
      if (computedEnv.privateHomeToPrepare) {
        await ensurePrivateProviderHome(
          computedEnv.privateHomeToPrepare.homePath,
          computedEnv.privateHomeToPrepare.platform,
        );
        if (execution.signal?.aborted) {
          throw new Error("aborted");
        }
      }
      const child = spawnProcess(
        shell.shell,
        commandTransport === "argv" ? [...shell.args, command] : shell.args,
        {
          cwd,
          lowerPriority: options.lowerPriority ?? true,
          env: buildProviderChildEnvironment({
            provider: "pi",
            baseEnv: computedEnv.env,
          }),
          stdio: [commandFromStdin ? "pipe" : "ignore", "pipe", "pipe"],
        },
      );
      const active: PiActiveProcess = {
        child,
        teardown: undefined,
        teardownRequested: false,
        teardownProven: false,
      };
      activeProcesses.add(active);

      if (commandFromStdin) {
        child.stdin?.on("error", () => undefined);
        child.stdin?.end(command);
      }
      child.stdout?.on("data", (chunk: Buffer | string) =>
        execution.onData(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk)),
      );
      child.stderr?.on("data", (chunk: Buffer | string) =>
        execution.onData(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk)),
      );

      let timedOut = false;
      let timeout: ReturnType<typeof setTimeout> | undefined;
      const requestTeardown = () => {
        void startTeardown(active).catch(() => undefined);
      };
      if (timeoutMs !== undefined) {
        timeout = setTimeout(() => {
          timedOut = true;
          requestTeardown();
        }, timeoutMs);
      }
      execution.signal?.addEventListener("abort", requestTeardown, { once: true });

      try {
        const exitCode = await new Promise<number | null>((resolve, reject) => {
          child.once("error", reject);
          child.once("exit", (code) => resolve(code));
        });
        if (active.teardown) {
          await active.teardown;
        }
        if (execution.signal?.aborted) {
          throw new Error("aborted");
        }
        if (timedOut) {
          throw new Error(`timeout:${String(execution.timeout)}`);
        }
        return { exitCode };
      } finally {
        if (timeout !== undefined) clearTimeout(timeout);
        execution.signal?.removeEventListener("abort", requestTeardown);
        if (!active.teardownRequested || active.teardownProven) {
          activeProcesses.delete(active);
        }
      }
    },
  };

  return {
    operations,
    setShellPath: (shellPath) => {
      configuredShellPath = shellPath;
    },
    teardownAll: async () => {
      const results = await Promise.allSettled(
        Array.from(activeProcesses, (active) => startTeardown(active)),
      );
      const failures = results.flatMap((result) =>
        result.status === "rejected" ? [result.reason] : [],
      );
      if (failures.length > 0) {
        throw new AggregateError(failures, "Failed to prove all Pi subprocess trees exited.");
      }
      for (const active of Array.from(activeProcesses)) {
        if (active.teardownProven) activeProcesses.delete(active);
      }
    },
  };
}

export interface PiSessionContext {
  harnessPolicyDelivered?: boolean;
  readonly enableComputerControl?: boolean;
  gatewayControlAvailable: boolean;
  gatewayCapabilityInput: AgentGatewayCapabilityInput;
  gatewaySessionLease?: AgentGatewaySessionLease;
  gatewayConnection?: AgentGatewayMcpConnection;
  /** The Pi SDK has no post-construction registration API, so rotation rebuilds the tool definitions in place. */
  gatewayTools: ToolDefinition[];
  readonly gatewayDefineTool: (tool: ToolDefinition) => ToolDefinition;
  readonly lifecycleGeneration?: string;
  runtime: PiAgentRuntime;
  readonly processSupervisor: PiBashProcessSupervisor;
  modelRegistry: PiModelRegistry;
  session: ProviderSession;
  turns: PiStoredTurn[];
  activeTurnId: TurnId | undefined;
  // The SDK's isStreaming flag flips only deep inside prompt()'s async preflight, so a concurrent send must treat a dispatched turn as live.
  promptCommitting: TurnId | undefined;
  promptCommit: Promise<void> | undefined;
  // Set when an interrupt lands during prompt()'s async preflight, when abort() has nothing to reach; fired on agent_start.
  pendingAbortTurnId: TurnId | undefined;
  activeTurnErrorMessage?: string;
  activeAssistantItemId: RuntimeItemId | undefined;
  activeReasoningItemId: RuntimeItemId | undefined;
  activeToolItems: Map<string, PiTrackedToolCall>;
  pendingUserInputs: Map<ApprovalRequestId, PiPendingUserInput>;
  stopped: boolean;
  lastKnownTokenUsage: ThreadTokenUsageSnapshot | undefined;
  unsubscribe: (() => void) | undefined;
  readonly extensionsEnabled: boolean;
}

export function resolvePiExtensionMode(input: {
  readonly isolatedAccount: boolean;
  readonly hasExtensionEnabledDefault: boolean;
  readonly hasIsolatedMode: boolean;
}): { readonly noExtensions: boolean } {
  if (input.isolatedAccount && input.hasExtensionEnabledDefault) {
    throw new Error(
      "Stop extension-enabled default Pi sessions before starting an isolated Pi account.",
    );
  }
  return { noExtensions: input.isolatedAccount || input.hasIsolatedMode };
}

export function makePiExtensionModeCoordinator(
  getActiveModes: () => {
    readonly hasExtensionEnabledDefault: boolean;
    readonly hasIsolatedMode: boolean;
  },
) {
  let pendingExtensionEnabledOperations = 0;
  let pendingIsolatedModeOperations = 0;
  return {
    reserve(
      isolatedAccount: boolean,
      activeOverride?: {
        readonly hasExtensionEnabledDefault: boolean;
        readonly hasIsolatedMode: boolean;
      },
    ) {
      const active = activeOverride ?? getActiveModes();
      const hasExtensionEnabledDefault =
        pendingExtensionEnabledOperations > 0 || active.hasExtensionEnabledDefault;
      const hasIsolatedMode = pendingIsolatedModeOperations > 0 || active.hasIsolatedMode;
      if (!isolatedAccount && hasExtensionEnabledDefault && hasIsolatedMode) {
        throw new Error(
          "Wait for the Pi account-mode transition to finish before starting default work.",
        );
      }
      const mode = resolvePiExtensionMode({
        isolatedAccount,
        hasExtensionEnabledDefault,
        hasIsolatedMode,
      });
      if (mode.noExtensions) pendingIsolatedModeOperations += 1;
      else pendingExtensionEnabledOperations += 1;
      let released = false;
      return {
        noExtensions: mode.noExtensions,
        release: () => {
          if (released) return;
          released = true;
          if (mode.noExtensions) pendingIsolatedModeOperations -= 1;
          else pendingExtensionEnabledOperations -= 1;
        },
      };
    },
  };
}

export function makePiRuntimeEventBase(
  context: {
    readonly lifecycleGeneration?: string;
    readonly session: Pick<ProviderSession, "threadId" | "providerInstanceId">;
    readonly activeTurnId: TurnId | undefined;
  },
  options?: { readonly includeTurnId?: boolean },
) {
  return {
    eventId: EventId.makeUnsafe(crypto.randomUUID()),
    provider: PROVIDER,
    ...(context.session.providerInstanceId !== undefined
      ? { providerInstanceId: context.session.providerInstanceId }
      : {}),
    threadId: context.session.threadId,
    createdAt: new Date().toISOString(),
    ...(context.lifecycleGeneration !== undefined
      ? { lifecycleGeneration: context.lifecycleGeneration }
      : {}),
    ...(options?.includeTurnId !== false && context.activeTurnId
      ? { turnId: context.activeTurnId }
      : {}),
  };
}

interface PiStoredTurn {
  readonly id: TurnId;
  readonly items: unknown[];
  readonly toolItemIndexes: Map<string, number>;
  leafId?: string | null;
}

export interface PiTrackedToolCall {
  readonly toolCallId: string;
  readonly toolName: string;
  readonly args: unknown;
  readonly itemId: RuntimeItemId;
  readonly itemType: "command_execution" | "file_change" | "dynamic_tool_call" | "web_search";
}

interface PiPendingUserInput {
  readonly resolve: (answers: ProviderUserInputAnswers) => void;
}

export interface PiUserInputOptionMapping {
  readonly value: string;
  readonly option: UserInputQuestion["options"][number];
}

export interface PiAdapterLiveOptions {
  readonly nativeEventLogPath?: string;
  readonly nativeEventLogger?: EventNdjsonLogger;
  readonly spawnProcess?: PiBashProcessSupervisorOptions["spawnProcess"];
  readonly teardownProcessTree?: typeof teardownProviderProcessTree;
  readonly agentGatewayFetch?: AgentGatewayMcpFetch;
}

export function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

function piGatewayToolResult(result: unknown): AgentToolResult<unknown> {
  if (isRecord(result) && result.isError === true) {
    const message = Array.isArray(result.content)
      ? result.content
          .flatMap((item) =>
            isRecord(item) && item.type === "text" && typeof item.text === "string"
              ? [item.text]
              : [],
          )
          .join("\n")
      : "";
    throw new Error(message || "Qooqi gateway tool failed.");
  }
  const content =
    isRecord(result) && Array.isArray(result.content)
      ? result.content.flatMap((item): Array<TextContent | ImageContent> => {
          if (isRecord(item) && item.type === "text" && typeof item.text === "string") {
            return [{ type: "text", text: item.text }];
          }
          if (
            isRecord(item) &&
            item.type === "image" &&
            typeof item.data === "string" &&
            typeof item.mimeType === "string"
          ) {
            return [{ type: "image", data: item.data, mimeType: item.mimeType }];
          }
          return [];
        })
      : [];
  return {
    content:
      content.length > 0
        ? content
        : [{ type: "text", text: JSON.stringify(result ?? null) } satisfies TextContent],
    details: result,
  };
}

export function piInstalledGatewayToolNames(freshNames: Iterable<string>): Set<string> {
  const installed = new Set(freshNames);
  if (QOOQI_COMPUTER_TOOL_NAMES.some((name) => installed.has(name))) {
    for (const name of QOOQI_COMPUTER_TOOL_NAMES) installed.add(name);
  }
  return installed;
}

export async function buildPiAgentGatewayCustomTools(input: {
  readonly connection: AgentGatewayMcpConnection;
  readonly defineTool: (tool: ToolDefinition) => ToolDefinition;
  readonly enableComputerControl?: boolean;
  readonly fetch?: AgentGatewayMcpFetch;
}): Promise<ReadonlyArray<ToolDefinition>> {
  const tools = await listAgentGatewayMcpTools({
    connection: input.connection,
    ...(input.fetch === undefined ? {} : { fetch: input.fetch }),
  });
  if (tools.length === 0) {
    throw new Error("Qooqi MCP returned an empty tool catalog.");
  }
  const catalog = new Map(tools.map((tool) => [tool.name, tool]));
  if (input.enableComputerControl === true) {
    const missing = [
      "computer_get_state",
      "computer_click",
      "computer_press_key",
      "computer_run",
    ].filter((name) => !catalog.has(name));
    if (missing.length > 0) {
      throw new Error(
        `Qooqi MCP catalog is missing required Computer tools: ${missing.join(", ")}.`,
      );
    }
  }
  return [...piInstalledGatewayToolNames(catalog.keys())].map((name) => {
    const tool = catalog.get(name);
    return input.defineTool({
      name,
      label: name,
      description:
        tool?.description ??
        (name.startsWith("computer_browser_")
          ? 'Read computer_help({topic:"browser"}) before calling. Gateway permissions apply.'
          : `Read computer_help({tool:"${name}"}) for arguments. Gateway permissions apply.`),
      parameters: (tool?.inputSchema ?? {
        type: "object",
        properties: {},
      }) as ToolDefinition["parameters"],
      execute: async (_toolCallId, params, signal) =>
        piGatewayToolResult(
          await callAgentGatewayMcpTool({
            connection: input.connection,
            name,
            arguments: params as Record<string, unknown>,
            ...(input.fetch === undefined ? {} : { fetch: input.fetch }),
            ...(signal === undefined ? {} : { signal }),
          }),
        ),
    });
  });
}

export function toMessage(cause: unknown, fallback: string): string {
  if (cause instanceof Error && cause.message.trim().length > 0) {
    return cause.message;
  }
  return fallback;
}

export function trimToUndefined(value: string | null | undefined): string | undefined {
  const trimmed = typeof value === "string" ? value.trim() : "";
  return trimmed.length > 0 ? trimmed : undefined;
}

export function trimPiDisplayText(value: string | undefined): string | undefined {
  return value === undefined ? undefined : trimToUndefined(stripTerminalControlSequences(value));
}

function isPiThinkingLevel(value: string | null | undefined): value is ThinkingLevel {
  return (
    value === "off" ||
    value === "minimal" ||
    value === "low" ||
    value === "medium" ||
    value === "high" ||
    value === "xhigh" ||
    value === "max"
  );
}

export function normalizePiThinkingLevel(
  value: string | null | undefined,
): ThinkingLevel | undefined {
  return isPiThinkingLevel(value) ? value : undefined;
}

function getLocalSupportedThinkingLevels(
  model: Pick<Model<Api>, "reasoning" | "thinkingLevelMap">,
): Set<ThinkingLevel> {
  if (!model.reasoning) {
    return new Set();
  }

  const thinkingLevelMap = model.thinkingLevelMap;
  if (thinkingLevelMap && Object.keys(thinkingLevelMap).length > 0) {
    return new Set(
      PI_THINKING_OPTIONS.filter((option) => {
        const mapped = thinkingLevelMap[option.value as keyof typeof thinkingLevelMap];
        if (mapped === null) {
          return false;
        }
        return mapped !== undefined || PI_DEFAULT_SUPPORTED_THINKING_LEVELS.has(option.value);
      }).map((option) => option.value),
    );
  }

  return new Set(PI_DEFAULT_SUPPORTED_THINKING_LEVELS);
}

export function getPiSupportedThinkingOptions(
  model: Pick<Model<Api>, "reasoning" | "thinkingLevelMap">,
): ReadonlyArray<(typeof PI_THINKING_OPTIONS)[number]> {
  if (!model.reasoning) {
    return [];
  }
  const supportedLevels = getLocalSupportedThinkingLevels(model);
  return PI_THINKING_OPTIONS.filter((option) => supportedLevels.has(option.value));
}

export function ensurePiAnthropicCatalogModels(
  available: ReadonlyArray<Model<Api>>,
  all: ReadonlyArray<Model<Api>> = available,
): Model<Api>[] {
  const hasAnthropic = available.some((model) => model.provider === "anthropic");
  if (!hasAnthropic) {
    return [...available];
  }

  const result = [...available];
  const peer = result.find((model) => model.provider === "anthropic");
  if (!peer) {
    return result;
  }

  for (const modelId of PI_ANTHROPIC_ENSURED_MODEL_IDS) {
    if (result.some((model) => model.provider === "anthropic" && model.id === modelId)) {
      continue;
    }
    const fromAll = all.find((model) => model.provider === "anthropic" && model.id === modelId);
    if (fromAll) {
      result.push(fromAll);
      continue;
    }
    const template = PI_ANTHROPIC_ENSURED_MODEL_TEMPLATES[modelId];
    result.push({
      ...peer,
      ...template,
      id: template.id,
      name: template.name,
      provider: "anthropic",
      api: peer.api,
      baseUrl: peer.baseUrl,
    });
  }

  return result;
}

export async function getPiDiscoverableModels(
  modelRuntime: Pick<ModelRuntime, "getAvailableOfType" | "getModels">,
  signal?: AbortSignal,
): Promise<ReadonlyArray<Model<Api>>> {
  const available = await modelRuntime.getAvailableOfType(
    "chat",
    undefined,
    signal ? { signal } : undefined,
  );
  return ensurePiAnthropicCatalogModels(available, modelRuntime.getModels());
}

/** A malformed Pi extension model must not make the whole Pi catalog unavailable. */
export function toPiProviderModelDescriptor(
  model: Model<Api>,
  getProviderDisplayName: (provider: string) => string,
): ProviderListModelsResult["models"][number] | null {
  const provider = trimToUndefined(model.provider);
  const modelId = trimToUndefined(model.id);
  if (!provider || !modelId || provider !== model.provider || modelId !== model.id) {
    return null;
  }

  const slug = `${provider}/${modelId}`;
  const supportedThinkingOptions = getPiSupportedThinkingOptions(model);
  return {
    slug,
    name: trimToUndefined(model.name) ?? slug,
    upstreamProviderId: provider,
    upstreamProviderName: trimToUndefined(getProviderDisplayName(model.provider)) ?? provider,
    ...(supportedThinkingOptions.length > 0
      ? {
          supportedReasoningEfforts: supportedThinkingOptions.map((option) => ({
            value: option.value,
            label: option.label,
            description: option.description,
          })),
          ...(supportedThinkingOptions.some((option) => option.value === DEFAULT_PI_THINKING_LEVEL)
            ? { defaultReasoningEffort: DEFAULT_PI_THINKING_LEVEL }
            : {}),
        }
      : {}),
  };
}

function isPiAnthropicEnsuredModelId(modelId: string): modelId is PiAnthropicEnsuredModelId {
  return (PI_ANTHROPIC_ENSURED_MODEL_IDS as ReadonlyArray<string>).includes(modelId);
}

export function parseModelReference(
  modelId: string | null | undefined,
): { readonly provider?: string; readonly id: string } | undefined {
  const trimmed = trimToUndefined(modelId);
  if (!trimmed) {
    return undefined;
  }
  if (trimmed.includes("/")) {
    const [provider, ...rest] = trimmed.split("/");
    const id = rest.join("/");
    if (provider && id) {
      return { provider, id };
    }
  }
  if (trimmed.includes(":")) {
    const [provider, ...rest] = trimmed.split(":");
    const id = rest.join(":");
    if (provider && id) {
      return { provider, id };
    }
  }
  return { id: trimmed };
}

function createProviderModelFallback(
  registry: PiModelRegistry,
  parsed: { readonly provider: string; readonly id: string },
): Model<Api> | undefined {
  const providerDefault = registry.getAll().find((model) => model.provider === parsed.provider);
  if (!providerDefault) {
    return undefined;
  }
  // Zen mixes four protocols. A missing model must not inherit an arbitrary API.
  if (
    parsed.provider === "opencode" &&
    /^https:\/\/opencode\.ai\/(?:zen|inference)(?:\/|$)/u.test(providerDefault.baseUrl)
  ) {
    return undefined;
  }
  if (parsed.provider === "anthropic" && isPiAnthropicEnsuredModelId(parsed.id)) {
    const template = PI_ANTHROPIC_ENSURED_MODEL_TEMPLATES[parsed.id];
    return {
      ...providerDefault,
      ...template,
      id: template.id,
      name: template.name,
      provider: "anthropic",
      api: providerDefault.api,
      baseUrl: providerDefault.baseUrl,
    };
  }
  return {
    id: parsed.id,
    name: parsed.id,
    api: providerDefault.api,
    provider: parsed.provider,
    baseUrl: providerDefault.baseUrl,
    reasoning: false,
    input: ["text"],
    cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
    contextWindow: 128_000,
    maxTokens: 16_384,
    ...(providerDefault.compat ? { compat: providerDefault.compat } : {}),
  };
}

export function findModelInRegistry(
  registry: PiModelRegistry,
  modelId: string | null | undefined,
): Model<Api> | undefined {
  const parsed = parseModelReference(modelId);
  if (!parsed) {
    return undefined;
  }
  if (parsed.provider) {
    return (
      registry.find(parsed.provider, parsed.id) ??
      createProviderModelFallback(registry, { provider: parsed.provider, id: parsed.id })
    );
  }
  return registry
    .getAll()
    .find((model) => model.id === parsed.id || `${model.provider}/${model.id}` === parsed.id);
}

export function extractResumeSessionFile(resumeCursor: unknown): string | undefined {
  if (typeof resumeCursor === "string" && resumeCursor.trim().length > 0) {
    return resumeCursor;
  }
  if (!resumeCursor || typeof resumeCursor !== "object") {
    return undefined;
  }
  const record = resumeCursor as Record<string, unknown>;
  for (const key of ["sessionFile", "sessionFilePath", "nativeHandle", "path"]) {
    const value = record[key];
    if (typeof value === "string" && value.trim().length > 0) {
      return value;
    }
  }
  return undefined;
}

export function getSessionFile(session: PiAgentSession): string | undefined {
  return session.sessionFile ?? session.sessionManager.getSessionFile();
}

export function makeSessionSnapshot(
  context: PiSessionContext,
  updatedAt = context.session.updatedAt,
): ProviderSession {
  const resumeCursor = getSessionFile(context.runtime.session);
  return {
    provider: PROVIDER,
    ...(context.session.providerInstanceId
      ? { providerInstanceId: context.session.providerInstanceId }
      : {}),
    status: context.stopped ? "closed" : context.activeTurnId ? "running" : "ready",
    runtimeMode: context.session.runtimeMode,
    threadId: context.session.threadId,
    createdAt: context.session.createdAt,
    updatedAt,
    ...(context.session.cwd ? { cwd: context.session.cwd } : {}),
    ...(context.session.model ? { model: context.session.model } : {}),
    ...(resumeCursor ? { resumeCursor } : {}),
    ...(context.activeTurnId ? { activeTurnId: context.activeTurnId } : {}),
    ...(context.session.lastError ? { lastError: context.session.lastError } : {}),
  };
}

export function normalizeTokenUsage(
  stats: ReturnType<PiAgentSession["getSessionStats"]>,
  contextWindow?: number | null,
): ThreadTokenUsageSnapshot | undefined {
  const inputTokens = stats.tokens.input;
  const cachedInputTokens = stats.tokens.cacheRead;
  const outputTokens = stats.tokens.output;
  const totalProcessedTokens = stats.tokens.total;
  const contextUsage = stats.contextUsage;
  const contextUsageWindowValue = positiveFiniteNumber(contextUsage?.contextWindow);
  const contextUsageWindow =
    contextUsageWindowValue !== undefined ? Math.floor(contextUsageWindowValue) : undefined;
  const fallbackWindowValue = positiveFiniteNumber(contextWindow);
  const fallbackWindow =
    fallbackWindowValue !== undefined ? Math.floor(fallbackWindowValue) : undefined;
  const maxTokens = contextUsageWindow ?? fallbackWindow;
  const contextUsageTokenValue = nonNegativeFiniteNumber(contextUsage?.tokens);
  const contextUsageTokens =
    contextUsageTokenValue !== undefined ? Math.round(contextUsageTokenValue) : undefined;
  const usedPercent = clampUsagePercent(contextUsage?.percent);
  const usedTokensFromPercent =
    contextUsageTokens === undefined && usedPercent !== undefined && maxTokens !== undefined
      ? Math.round((usedPercent / 100) * maxTokens)
      : undefined;
  const usedTokens =
    contextUsageTokens ??
    usedTokensFromPercent ??
    (contextUsage
      ? 0
      : maxTokens !== undefined
        ? Math.min(totalProcessedTokens, maxTokens)
        : totalProcessedTokens);
  if (
    usedTokens <= 0 &&
    inputTokens <= 0 &&
    cachedInputTokens <= 0 &&
    outputTokens <= 0 &&
    maxTokens === undefined &&
    usedPercent === undefined
  ) {
    return undefined;
  }
  return {
    usedTokens,
    ...(usedPercent !== undefined ? { usedPercent } : {}),
    ...(totalProcessedTokens > usedTokens ? { totalProcessedTokens } : {}),
    inputTokens,
    cachedInputTokens,
    outputTokens,
    ...(maxTokens !== undefined ? { maxTokens } : {}),
    lastUsedTokens: usedTokens,
    lastInputTokens: inputTokens,
    lastCachedInputTokens: cachedInputTokens,
    lastOutputTokens: outputTokens,
  };
}

export function isPiReloadCommand(text: string): boolean {
  return /^\/reload(?:\s|$)/iu.test(text.trim());
}

export function classifyPiRuntimeError(
  message: string,
): "provider_error" | "transport_error" | "permission_error" | "validation_error" | "unknown" {
  const normalized = message.toLowerCase();
  if (
    normalized.includes("network") ||
    normalized.includes("connection") ||
    normalized.includes("timeout") ||
    normalized.includes("econn") ||
    normalized.includes("fetch failed")
  ) {
    return "transport_error";
  }
  if (
    normalized.includes("api key") ||
    normalized.includes("auth") ||
    normalized.includes("unauthorized") ||
    normalized.includes("forbidden") ||
    normalized.includes("permission")
  ) {
    return "permission_error";
  }
  if (
    normalized.includes("invalid") ||
    normalized.includes("validation") ||
    normalized.includes("not available")
  ) {
    return "validation_error";
  }
  if (
    normalized.includes("rate limit") ||
    normalized.includes("quota") ||
    normalized.includes("usage limit") ||
    normalized.includes("overloaded") ||
    normalized.includes("provider")
  ) {
    return "provider_error";
  }
  return "unknown";
}

export function runtimeErrorDetail(cause: unknown): unknown {
  if (cause instanceof Error) {
    return {
      name: cause.name,
      message: cause.message,
      ...(cause.stack ? { stack: cause.stack } : {}),
    };
  }
  return cause;
}

function textFromContent(content: string | (TextContent | ImageContent)[]): string {
  if (typeof content === "string") {
    return content;
  }
  return content
    .filter((block): block is TextContent => block.type === "text")
    .map((block) => block.text)
    .join("\n\n");
}

function toolRecord(value: unknown): Record<string, unknown> | undefined {
  return value && typeof value === "object" && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : undefined;
}

function firstStringValue(
  record: Record<string, unknown> | undefined,
  keys: readonly string[],
): string | undefined {
  if (!record) return undefined;
  for (const key of keys) {
    const value = record[key];
    if (typeof value === "string" && value.trim().length > 0) {
      return value;
    }
  }
  return undefined;
}

export function textFromToolResult(result: unknown): string | undefined {
  if (typeof result === "string") {
    return result;
  }
  const record = toolRecord(result);
  if (!record) {
    return undefined;
  }
  const directText = firstStringValue(record, [
    "output",
    "stdout",
    "stderr",
    "text",
    "summary",
    "message",
    "error",
  ]);
  if (directText) {
    return directText;
  }
  const content = Array.isArray(record.content) ? record.content : [];
  const parts = content.flatMap((block) => {
    const blockRecord = toolRecord(block);
    return blockRecord?.type === "text" && typeof blockRecord.text === "string"
      ? [blockRecord.text]
      : [];
  });
  return parts.length > 0 ? parts.join("\n") : undefined;
}

function toolExitCode(result: unknown): number | null | undefined {
  const record = toolRecord(result);
  if (!record) return undefined;
  const exitCode = record.exitCode;
  if (typeof exitCode === "number" && Number.isFinite(exitCode)) return exitCode;
  const code = record.code;
  if (typeof code === "number" && Number.isFinite(code)) return code;
  return null;
}

function toolRawOutput(result: unknown): Record<string, unknown> | undefined {
  if (result === undefined) return undefined;
  const text = textFromToolResult(result);
  const exitCode = toolExitCode(result);
  if (typeof result === "string") {
    return { stdout: result, content: result };
  }
  if (result === null) {
    return {};
  }
  const record = toolRecord(result);
  if (!record) {
    return text ? { stdout: text, content: text } : undefined;
  }
  return {
    ...record,
    ...(text ? { stdout: text, content: text } : {}),
    ...(exitCode !== undefined ? { exitCode } : {}),
  };
}

function toolPath(args: unknown): string | undefined {
  return firstStringValue(toolRecord(args), ["path", "filePath", "file", "relativePath"]);
}

function toolCommand(args: unknown): string | undefined {
  return firstStringValue(toolRecord(args), ["command", "cmd"]);
}

function toolSearchQuery(toolName: string, args: unknown): string | undefined {
  const record = toolRecord(args);
  if (!record) return undefined;
  if (toolName === "grep" || toolName === "find") {
    return firstStringValue(record, ["pattern", "query"]);
  }
  return firstStringValue(record, ["query", "pattern"]);
}

function toolEditEntries(args: unknown): ReadonlyArray<Record<string, unknown>> | undefined {
  const record = toolRecord(args);
  if (!record) return undefined;
  if (Array.isArray(record.edits)) {
    return record.edits.flatMap((edit) => {
      const editRecord = toolRecord(edit);
      return editRecord ? [editRecord] : [];
    });
  }
  const oldText = firstStringValue(record, ["oldText", "old_string", "oldString"]);
  const newText = firstStringValue(record, ["newText", "new_string", "newString"]);
  if (oldText !== undefined || newText !== undefined) {
    return [
      {
        ...(oldText !== undefined ? { oldText } : {}),
        ...(newText !== undefined ? { newText } : {}),
      },
    ];
  }
  return undefined;
}

export function toolItemType(toolName: string): PiTrackedToolCall["itemType"] {
  switch (toolName) {
    case "bash":
      return "command_execution";
    case "edit":
    case "write":
      return "file_change";
    case "grep":
    case "find":
      return "web_search";
    default:
      return "dynamic_tool_call";
  }
}

export function toolTitle(toolName: string, args: unknown): string {
  const command = toolName === "bash" ? trimPiDisplayText(toolCommand(args)) : undefined;
  if (command) return command;
  const filePath = trimPiDisplayText(toolPath(args));
  if (
    filePath &&
    (toolName === "read" || toolName === "edit" || toolName === "write" || toolName === "ls")
  ) {
    return `${toolName} ${filePath}`;
  }
  const query = trimPiDisplayText(toolSearchQuery(toolName, args));
  if (query && (toolName === "find" || toolName === "grep")) {
    return `${toolName} ${query}`;
  }
  return toolName.trim() || "Tool";
}

export function toolLifecycleData(input: {
  toolCallId: string;
  toolName: string;
  args: unknown;
  result?: unknown;
  partialResult?: unknown;
  isError?: boolean;
}): Record<string, unknown> {
  const { toolCallId, toolName, args } = input;
  const rawOutput = toolRawOutput(input.result ?? input.partialResult);
  const path = toolPath(args);
  const query = toolSearchQuery(toolName, args);
  const command = toolCommand(args);
  const edits = toolEditEntries(args);
  const content = toolRecord(args)?.content;
  const outputDetails = toolRecord(rawOutput?.details);
  const unifiedDiff = firstStringValue(outputDetails, ["diff"]);
  const base: Record<string, unknown> = {
    toolCallId,
    callId: toolCallId,
    toolName,
    name: toolName,
    tool: toolName,
    kind: toolName,
    args,
    input: args,
    rawInput: args,
    ...(rawOutput ? { rawOutput } : {}),
    ...(input.partialResult !== undefined ? { partialResult: input.partialResult } : {}),
    ...(input.result !== undefined ? { result: input.result } : {}),
    ...(input.isError !== undefined ? { isError: input.isError } : {}),
  };

  switch (toolName) {
    case "bash":
      return {
        ...base,
        kind: "execute",
        ...(command ? { command } : {}),
        ...(rawOutput?.exitCode !== undefined ? { exitCode: rawOutput.exitCode } : {}),
      };
    case "read":
      return {
        ...base,
        kind: "read",
        ...(path
          ? {
              path,
              filePath: path,
              files: [{ path }],
              commandActions: [{ type: "read", name: "read", path }],
            }
          : {}),
      };
    case "edit": {
      let mappedEdits: Array<Record<string, unknown>> | undefined;
      if (edits) {
        mappedEdits = [];
        for (const edit of edits) {
          mappedEdits.push(path ? { ...edit, path } : { ...edit });
        }
      }
      return {
        ...base,
        kind: "edit",
        ...(path ? { path, filePath: path, files: [{ path }], changes: [{ path }] } : {}),
        ...(mappedEdits ? { edits: mappedEdits } : {}),
        ...(unifiedDiff ? { unifiedDiff } : {}),
      };
    }
    case "write":
      return {
        ...base,
        kind: "write",
        ...(path ? { path, filePath: path, files: [{ path }], changes: [{ path }] } : {}),
        ...(typeof content === "string" ? { content } : {}),
      };
    case "find":
      return {
        ...base,
        kind: "search",
        searchKind: "find",
        ...(query ? { query } : {}),
        ...(path ? { path } : {}),
        ...(query || path
          ? { commandActions: [{ type: "search", name: "find", query, path }] }
          : {}),
      };
    case "grep":
      return {
        ...base,
        kind: "search",
        searchKind: "grep",
        ...(query ? { query } : {}),
        ...(path ? { path } : {}),
        ...(query || path
          ? { commandActions: [{ type: "search", name: "grep", query, path }] }
          : {}),
      };
    case "ls":
      return {
        ...base,
        kind: "listFiles",
        ...(path
          ? {
              path,
              query: path,
              commandActions: [{ type: "listFiles", name: "ls", path }],
            }
          : {}),
      };
    default:
      return base;
  }
}

export function mapMessageHistory(session: PiAgentSession): unknown[] {
  const items: unknown[] = [];
  const pendingTools = new Map<string, { toolName: string; args: unknown }>();
  for (const message of session.messages) {
    if (message.role === "user") {
      const text = textFromContent(message.content);
      if (text) items.push({ type: "user_message", text });
      continue;
    }
    if (message.role === "assistant") {
      for (const content of message.content) {
        if (content.type === "text" && content.text) {
          items.push({ type: "assistant_message", text: content.text });
          continue;
        }
        if (content.type === "thinking" && content.thinking) {
          items.push({ type: "reasoning", text: content.thinking });
          continue;
        }
        if (content.type === "toolCall") {
          pendingTools.set(content.id, { toolName: content.name, args: content.arguments });
          items.push({
            type: "tool_call",
            status: "started",
            callId: content.id,
            toolName: content.name,
            itemType: toolItemType(content.name),
            title: toolTitle(content.name, content.arguments),
            args: content.arguments,
            data: toolLifecycleData({
              toolCallId: content.id,
              toolName: content.name,
              args: content.arguments,
            }),
          });
        }
      }
      continue;
    }
    if (message.role === "toolResult") {
      const pending = pendingTools.get(message.toolCallId);
      pendingTools.delete(message.toolCallId);
      const toolName = pending?.toolName ?? message.toolName;
      const args = pending?.args;
      const result = { content: message.content };
      items.push({
        type: "tool_call",
        status: message.isError ? "failed" : "completed",
        callId: message.toolCallId,
        toolName,
        itemType: toolItemType(toolName),
        title: toolTitle(toolName, args),
        output: textFromContent(message.content),
        isError: message.isError,
        data: toolLifecycleData({
          toolCallId: message.toolCallId,
          toolName,
          args,
          result,
          isError: message.isError,
        }),
      });
    }
  }
  return items;
}

function readPiRuntimeApiKeyOverrides(
  environment: Readonly<NodeJS.ProcessEnv> | undefined,
): ReadonlyArray<readonly [provider: string, envKey: string, value: string]> {
  if (!environment) {
    return [];
  }
  return MODEL_PROVIDER_API_KEY_ENV_MAPPINGS.flatMap(({ provider, envKeys }) => {
    const envKey = envKeys.find((key) => trimToUndefined(environment[key]) !== undefined);
    if (!envKey) {
      return [];
    }
    const value = trimToUndefined(environment[envKey]);
    return value ? [[provider, envKey, value] as const] : [];
  });
}

export async function applyPiRuntimeApiKeysFromEnvironment(
  runtime: Pick<ModelRuntime, "setRuntimeApiKey">,
  environment: Readonly<NodeJS.ProcessEnv> | undefined,
): Promise<boolean> {
  const overrides = readPiRuntimeApiKeyOverrides(environment);
  for (const [provider, _envKey, value] of overrides) {
    await runtime.setRuntimeApiKey(provider, value);
  }
  return overrides.length > 0;
}

interface PiModelRuntimeInternals {
  readonly models?: {
    authContext?: {
      env(name: string): Promise<string | undefined>;
      fileExists(path: string): Promise<boolean>;
    };
    refresh(options?: Record<string, unknown>): Promise<{
      aborted: boolean;
      errors: Map<string, Error>;
    }>;
  };
  readonly credentials?: {
    readonly store?: {
      read(providerId: string, options?: unknown): Promise<unknown>;
    };
  };
  readonly config?: {
    readonly providers?: Map<string, PiRuntimeProviderConfig>;
  };
  readonly rebuildProviders?: () => void;
  readonly recomposeProvider?: (providerId: string) => void;
  readonly updateModelSnapshot?: () => void;
  readonly queueAvailabilityRefresh?: (signal?: AbortSignal) => Promise<void>;
  readonly refreshProviderAvailability?: (providerId: string, signal: AbortSignal) => Promise<void>;
}

interface PiRuntimeProviderConfig {
  readonly apiKey?: string;
  readonly headers?: Readonly<Record<string, string>>;
  readonly models?: ReadonlyArray<
    Readonly<Record<string, unknown>> & {
      readonly headers?: Readonly<Record<string, string>>;
    }
  >;
  readonly modelOverrides?: Readonly<
    Record<
      string,
      Readonly<Record<string, unknown>> & {
        readonly headers?: Readonly<Record<string, string>>;
      }
    >
  >;
  readonly [key: string]: unknown;
}

const PI_CONFIG_COMMAND_INHERITED_ENV_KEYS = new Set([
  "ALL_PROXY",
  "APPDATA",
  "COMSPEC",
  "HOME",
  "HTTP_PROXY",
  "HTTPS_PROXY",
  "LANG",
  "LOCALAPPDATA",
  "LOGNAME",
  "NODE_EXTRA_CA_CERTS",
  "NO_PROXY",
  "PATH",
  "PATHEXT",
  "SHELL",
  "SSL_CERT_DIR",
  "SSL_CERT_FILE",
  "SYSTEMROOT",
  "TEMP",
  "TMP",
  "TMPDIR",
  "USER",
  "USERPROFILE",
  "WINDIR",
]);

function piConfigCommandEnvironment(
  selectedEnvironment: Readonly<NodeJS.ProcessEnv>,
): Promise<NodeJS.ProcessEnv> {
  const inherited = Object.fromEntries(
    Object.entries(process.env).filter(
      ([name]) =>
        PI_CONFIG_COMMAND_INHERITED_ENV_KEYS.has(name.toUpperCase()) ||
        name.toUpperCase().startsWith("LC_") ||
        name.toUpperCase().startsWith("XDG_"),
    ),
  );
  return buildProviderProcessEnv({
    driver: PROVIDER,
    env: inherited,
    environment: Object.fromEntries(
      Object.entries(selectedEnvironment).filter(
        (entry): entry is [string, string] => entry[1] !== undefined,
      ),
    ),
  });
}

async function makePiConfigValueResolver(selectedEnvironment: Readonly<NodeJS.ProcessEnv>) {
  const commandEnvironment = await piConfigCommandEnvironment(selectedEnvironment);
  const commandCache = new Map<string, string | undefined>();
  return (config: string): string | undefined => {
    if (config.startsWith("!")) {
      if (!commandCache.has(config)) {
        try {
          const value = execShellCommandSync(config.slice(1), {
            encoding: "utf8",
            env: commandEnvironment,
            stdio: ["ignore", "pipe", "ignore"],
            timeout: 10_000,
          }).trim();
          commandCache.set(
            config,
            value && value !== "undefined" && value !== "null" ? value : undefined,
          );
        } catch {
          commandCache.set(config, undefined);
        }
      }
      return commandCache.get(config);
    }

    let missing = false;
    const resolved = config.replace(
      /\$\$|\$!|\$\{([A-Za-z_][A-Za-z0-9_]*)\}|\$([A-Za-z_][A-Za-z0-9_]*)/gu,
      (match, bracedName: string | undefined, plainName: string | undefined) => {
        if (match === "$$") return "$";
        if (match === "$!") return "!";
        const value = selectedEnvironment[bracedName ?? plainName ?? ""];
        if (value === undefined) {
          missing = true;
          return "";
        }
        return value;
      },
    );
    return missing ? undefined : resolved;
  };
}

function resolvePiConfigHeaders(
  headers: Readonly<Record<string, string>> | undefined,
  resolveValue: (config: string) => string | undefined,
): Record<string, string> | undefined {
  if (!headers) return undefined;
  const resolved = Object.entries(headers).flatMap(([name, config]) => {
    const value = resolveValue(config);
    return value === undefined ? [] : [[name, value] as const];
  });
  return resolved.length > 0 ? Object.fromEntries(resolved) : undefined;
}

async function isolatePiRuntimeConfig(
  runtime: ModelRuntime,
  selectedEnvironment: Readonly<NodeJS.ProcessEnv>,
): Promise<void> {
  const internals = runtime as unknown as PiModelRuntimeInternals;
  const providers = internals.config?.providers;
  if (!providers) {
    throw new Error("Pi ModelRuntime config is unavailable for account isolation.");
  }
  const resolveValue = await makePiConfigValueResolver(selectedEnvironment);
  for (const [providerId, provider] of providers) {
    const apiKey = provider.apiKey === undefined ? undefined : resolveValue(provider.apiKey);
    const headers = resolvePiConfigHeaders(provider.headers, resolveValue);
    const models = provider.models?.map((model) => {
      const resolvedHeaders = resolvePiConfigHeaders(model.headers, resolveValue);
      const { headers: _modelHeaders, ...modelBase } = model;
      return {
        ...modelBase,
        ...(resolvedHeaders !== undefined ? { headers: resolvedHeaders } : {}),
      };
    });
    const modelOverrides = provider.modelOverrides
      ? Object.fromEntries(
          Object.entries(provider.modelOverrides).map(([modelId, model]) => {
            const resolvedHeaders = resolvePiConfigHeaders(model.headers, resolveValue);
            const { headers: _modelHeaders, ...modelBase } = model;
            return [
              modelId,
              {
                ...modelBase,
                ...(resolvedHeaders !== undefined ? { headers: resolvedHeaders } : {}),
              },
            ];
          }),
        )
      : undefined;
    const {
      apiKey: _apiKey,
      headers: _headers,
      models: _models,
      modelOverrides: _modelOverrides,
      ...providerBase
    } = provider;
    providers.set(providerId, {
      ...providerBase,
      ...(apiKey !== undefined ? { apiKey } : {}),
      ...(headers !== undefined ? { headers } : {}),
      ...(models !== undefined ? { models } : {}),
      ...(modelOverrides !== undefined ? { modelOverrides } : {}),
    });
  }
  internals.rebuildProviders?.();

  const store = internals.credentials?.store;
  if (store) {
    const read = store.read.bind(store);
    store.read = async (providerId, options) => {
      const credential = await read(providerId, options);
      if (
        typeof credential !== "object" ||
        credential === null ||
        !("type" in credential) ||
        credential.type !== "api_key" ||
        !("key" in credential) ||
        typeof credential.key !== "string" ||
        !credential.key.startsWith("!")
      ) {
        return credential;
      }
      const key = resolveValue(credential.key);
      return key === undefined ? undefined : { ...credential, key };
    };
  }

  const models = internals.models;
  if (
    !models ||
    !internals.rebuildProviders ||
    !internals.recomposeProvider ||
    !internals.updateModelSnapshot ||
    !internals.queueAvailabilityRefresh ||
    !internals.refreshProviderAvailability
  ) {
    throw new Error("Pi ModelRuntime refresh internals are unavailable for account isolation.");
  }
  runtime.refresh = async (options = {}) => {
    if (options.providers) {
      for (const providerId of new Set(options.providers)) internals.recomposeProvider!(providerId);
      internals.updateModelSnapshot!();
    } else {
      internals.rebuildProviders!();
    }
    const result = await models.refresh({
      ...options,
      allowNetwork: options.allowNetwork ?? false,
    });
    internals.updateModelSnapshot!();
    if (options.providers) {
      await Promise.all(
        [...new Set(options.providers)].map((providerId) =>
          internals.refreshProviderAvailability!(
            providerId,
            options.signal ?? new AbortController().signal,
          ),
        ),
      );
    } else {
      await internals.queueAvailabilityRefresh!(options.signal);
    }
    return result;
  };
}

async function isolatePiModelRuntimeFromAmbientEnvironment(
  runtime: ModelRuntime,
  environment: Readonly<NodeJS.ProcessEnv>,
): Promise<void> {
  const models = (runtime as unknown as PiModelRuntimeInternals).models;
  const authContext = models?.authContext;
  if (!models || !authContext) {
    throw new Error("Pi ModelRuntime auth context is unavailable for account isolation.");
  }
  models.authContext = {
    ...authContext,
    env: async (name) => trimToUndefined(environment[name]),
    // Vertex is the only built-in provider that probes a credential file.
    // An isolated account must not discover ADC under the real user home.
    fileExists: async () => false,
  };
  await isolatePiRuntimeConfig(runtime, environment);

  const getAuth = runtime.getAuth.bind(runtime);
  runtime.getAuth = (async (
    providerOrModel: string | Model<Api>,
    overrides?: Parameters<ModelRuntime["getAuth"]>[1],
  ) => {
    const provider =
      typeof providerOrModel === "string" ? providerOrModel : providerOrModel.provider;
    if (provider === "amazon-bedrock") {
      throw new Error(
        "Amazon Bedrock is disabled for isolated Pi accounts because the SDK falls back to the ambient AWS credential chain.",
      );
    }
    if (provider === "azure" || provider === "azure-openai-responses") {
      throw new Error(
        "Azure OpenAI is disabled for isolated Pi accounts because the SDK reads process-level Azure routing.",
      );
    }
    const result = await getAuth(providerOrModel as Model<Api>, overrides);
    if (
      provider === "google-vertex" &&
      result &&
      (!trimToUndefined(result.auth.apiKey) || result.auth.apiKey === "gcp-vertex-credentials")
    ) {
      throw new Error(
        "Vertex ADC is disabled for isolated Pi accounts; configure a real instance-scoped API key.",
      );
    }
    return result;
  }) as ModelRuntime["getAuth"];
}

export async function createPiModelRuntime(
  agentDir: string,
  piSdk: Pick<PiCodingAgentModule, "ModelRuntime">,
  importPackage: PiPackageImporter,
  signal?: AbortSignal,
  environment?: Readonly<Record<string, string>>,
  instanceId?: string,
  paths?: { readonly stateDir: string; readonly homeDir: string },
): Promise<ModelRuntime> {
  const hasAccountBoundary =
    environment !== undefined || (instanceId !== undefined && instanceId !== PROVIDER);
  const runtimeEnvironment = hasAccountBoundary
    ? await buildProviderProcessEnv({
        driver: PROVIDER,
        env: {},
        environment: environment ?? {},
        ...(instanceId !== undefined ? { instanceId } : {}),
        ...(paths ? { isolationRootDir: paths.stateDir, homeDir: paths.homeDir } : {}),
      })
    : environment;
  const runtime = await piSdk.ModelRuntime.create({
    authPath: path.join(agentDir, "auth.json"),
    modelsPath: path.join(agentDir, "models.json"),
    ...(hasAccountBoundary ? { refreshOnCreate: false } : {}),
  });
  if (hasAccountBoundary) {
    await isolatePiModelRuntimeFromAmbientEnvironment(runtime, runtimeEnvironment ?? {});
  }
  // Pi 1.3 switched Kimi's native protocol. Route legacy official endpoints at
  // request time so config reloads retain the repair without rewriting profiles.
  const getAuth = runtime.getAuth.bind(runtime);
  runtime.getAuth = (async (
    providerOrModel: string | Model<Api>,
    overrides?: Parameters<ModelRuntime["getAuth"]>[1],
  ) => {
    const resolution = await getAuth(providerOrModel as Model<Api>, overrides);
    if (
      !resolution ||
      typeof providerOrModel === "string" ||
      providerOrModel.provider !== "kimi-coding" ||
      providerOrModel.api !== "openai-completions" ||
      !/^https:\/\/api\.kimi\.com\/coding\/?$/u.test(
        resolution.auth.baseUrl ?? providerOrModel.baseUrl,
      )
    )
      return resolution;
    return {
      ...resolution,
      auth: { ...resolution.auth, baseUrl: "https://api.kimi.com/coding/v1" },
    };
  }) as ModelRuntime["getAuth"];

  // Pi renamed Azure in 1.0.3. Keep saved profiles, credentials and session model IDs
  // working under their original key; models.json and extensions still compose on top.
  const { azureProvider } = await importPackage<
    typeof import("@earendil-works/pi-ai/providers/azure")
  >("@earendil-works/pi-ai/providers/azure");
  const azure = azureProvider();
  const legacyAzureModels = azure
    .getModels()
    .filter((model) => model.api === "azure-openai-responses")
    .map((model) => Object.assign({}, model, { provider: "azure-openai-responses" }));
  await registerPiNativeCatalog(runtime, {
    ...azure,
    id: "azure-openai-responses",
    name: "Azure OpenAI",
    getModels: () => legacyAzureModels,
    getAllModels: () => legacyAzureModels,
  });
  if (await applyPiRuntimeApiKeysFromEnvironment(runtime, runtimeEnvironment)) {
    await runtime.refresh({ allowNetwork: false });
  }
  await refreshPiOpenCodeCatalog(runtime, importPackage, {
    signal,
    environment: runtimeEnvironment,
  });
  return runtime;
}

export async function refreshPiOpenRouterModels(
  runtime: ModelRuntime,
  importPackage: PiPackageImporter,
  options: {
    readonly environment?: Readonly<NodeJS.ProcessEnv> | undefined;
    readonly instanceId?: string | undefined;
  } = {},
): Promise<void> {
  const environment =
    options.environment ??
    (options.instanceId !== undefined && options.instanceId !== PROVIDER ? {} : process.env);
  if (
    environment.PI_OFFLINE !== undefined ||
    runtime.getRegisteredProviderIds().includes("openrouter") ||
    !runtime.hasConfiguredAuth("openrouter") ||
    runtime.getProvider("openrouter")?.baseUrl !== OPENROUTER_BASE_URL
  )
    return;
  const live = await fetchOpenRouterModels();
  if (live.length === 0) return;
  const [{ openrouterProvider }, { isModelType }] = await Promise.all([
    importPackage<typeof import("@earendil-works/pi-ai/providers/openrouter")>(
      "@earendil-works/pi-ai/providers/openrouter",
    ),
    importPackage<typeof import("@earendil-works/pi-ai/utils/model-operations")>(
      "@earendil-works/pi-ai/utils/model-operations",
    ),
  ]);
  const base = openrouterProvider();
  const models = new Map(base.getModels().map((model) => [model.id, model]));
  for (const model of live) models.set(model.id, model);
  const otherModels = base.getAllModels?.().filter((model) => !isModelType(model, "chat")) ?? [];
  await registerPiNativeCatalog(runtime, {
    ...base,
    getModels: () => [...models.values()],
    getAllModels: () => [...models.values(), ...otherModels],
    refreshModels: async ({ publish }) => {
      await publish({
        persist: { models: live, lastModified: Date.now(), checkedAt: Date.now() },
      });
    },
  });
}

export function modelRegistryFacade(
  modelRuntime: ModelRuntime,
  piSdk: Pick<PiCodingAgentModule, "ModelRegistry">,
): ModelRegistry {
  return new piSdk.ModelRegistry(modelRuntime);
}

export function extensionDisplayName(extension: {
  readonly path: string;
  readonly sourceInfo?: { readonly source?: string };
}): string {
  const source = trimToUndefined(extension.sourceInfo?.source);
  if (source) return source;
  const extensionPath = trimToUndefined(extension.path);
  return extensionPath ? path.basename(extensionPath).replace(/\.(?:ts|js)$/u, "") : "extension";
}

export function makePiUserInputOption(label: string): UserInputQuestion["options"][number] {
  const normalizedLabel = trimPiDisplayText(label) ?? "Option";
  return { label: normalizedLabel, description: normalizedLabel };
}

export function makePiUserInputOptions(
  labels: ReadonlyArray<string>,
): ReadonlyArray<PiUserInputOptionMapping> {
  const labelCounts = new Map<string, number>();
  return labels.map((label, index) => {
    const baseLabel = trimPiDisplayText(label) ?? `Option ${index + 1}`;
    const count = (labelCounts.get(baseLabel) ?? 0) + 1;
    labelCounts.set(baseLabel, count);
    const displayLabel = count === 1 ? baseLabel : `${baseLabel} (${count})`;
    return {
      value: label,
      option: { label: displayLabel, description: baseLabel },
    };
  });
}

export function firstPiUserInputAnswer(
  answers: ProviderUserInputAnswers,
  questionId: string,
): string | undefined {
  const answer = answers[questionId];
  if (typeof answer === "string") {
    return trimToUndefined(answer);
  }
  if (Array.isArray(answer)) {
    return trimToUndefined(answer.find((entry) => typeof entry === "string"));
  }
  return undefined;
}

export const PLAIN_PI_EXTENSION_THEME = {
  fg(_color: string, text: string) {
    return text;
  },
  bg(_color: string, text: string) {
    return text;
  },
  bold(text: string) {
    return text;
  },
  italic(text: string) {
    return text;
  },
  underline(text: string) {
    return text;
  },
  inverse(text: string) {
    return text;
  },
  strikethrough(text: string) {
    return text;
  },
  getFgAnsi() {
    return "";
  },
  getBgAnsi() {
    return "";
  },
  getColorMode() {
    return "truecolor";
  },
  getThinkingBorderColor() {
    return (text: string) => text;
  },
  getBashModeBorderColor() {
    return (text: string) => text;
  },
} as unknown as ExtensionUIContext["theme"];

export const noop = () => undefined;

export async function resetPiApiProviders(importPackage: PiPackageImporter) {
  const { resetApiProviders } = await importPackage<typeof import("@earendil-works/pi-ai/compat")>(
    "@earendil-works/pi-ai/compat",
  );
  resetApiProviders();
}

export function resolvePiExtensionUserInput(
  context: PiSessionContext,
  requestId: ApprovalRequestId,
  answers: ProviderUserInputAnswers,
) {
  const pending = context.pendingUserInputs.get(requestId);
  if (!pending) return false;
  pending.resolve(answers);
  return true;
}

export function abortPiSessionTurn(context: PiSessionContext) {
  // Otherwise the SDK can start a queued continuation after aborting backoff.
  context.runtime.session.clearQueue();
  return context.runtime.session.abort();
}
