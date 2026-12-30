import type {
  AgentDefinition,
  ModelInfo,
  PermissionMode,
  SDKAssistantMessageError,
  SDKMessage,
  SDKResultMessage,
  SDKUserMessage,
  SettingSource,
  SlashCommand,
} from "@anthropic-ai/claude-agent-sdk";
import {
  type ApprovalRequestId,
  type CanonicalItemType,
  type CanonicalRequestType,
  ClaudeCacheObservation,
  type EffortOption,
  EventId,
  type ModelCapabilities,
  type ProviderArtifactsState,
  type ProviderComposerCapabilities,
  ProviderItemId,
  type ProviderListCommandsResult,
  type ProviderListModelsResult,
  type ProviderRuntimeEvent,
  type ProviderRuntimeTurnStatus,
  type ProviderSendTurnInput,
  RuntimeItemId,
  RuntimeRequestId,
  type RuntimeSessionState,
  ThreadId,
  type ThreadTokenUsageSnapshot,
  type TurnId,
  type UserInputQuestion,
  getAgentMentionAliases,
} from "@qooqi/contracts";
import { buildClaudeSubagentPrompt } from "@qooqi/shared/agentMentions";
import {
  applyClaudePromptEffortPrefix,
  getClaudeContextWindowSuffix,
  getDefaultEffort,
  getModelCapabilities,
  getProviderOptionDescriptors,
  hasEffortLevel,
  stripClaudeContextWindowSuffix,
  trimOrNull,
} from "@qooqi/shared/model";
import { execProcessFile } from "@qooqi/shared/processRuntime";
import { nonEmptyTrimmed } from "@qooqi/shared/text";
import { Cause, DateTime, Deferred, Duration, Effect, FileSystem, Random, Schema } from "effect";

import { renderQooqiHarnessPolicy } from "../agentGateway/harnessPolicy.ts";
import { QOOQI_MCP_SERVER_NAME } from "../agentGateway/mcpInjection.ts";
import { QOOQI_UPDATE_PLAN_TOOL_NAME } from "../agentGateway/turnPlanTools.ts";
import { buildFileAttachmentsPromptBlock } from "./attachmentProjection.ts";
import {
  claudeLoginIsRefreshable,
  isClaudeExpiredLoginError,
  isClaudeStartupLoginExpiredText,
} from "./claudeAuthRefreshRetry.ts";
import { buildClaudeInstanceProcessEnv } from "./claudeEnvironment.ts";
import { hasUnfinishedClaudeTasks, parseClaudeTrackedTasks } from "./claudeTaskTracker.ts";
import {
  CLAUDE_CONTEXT_WINDOW_MAX_TOKENS,
  normalizeClaudeTokenUsage,
  resolveClaudeEffectiveContextBudget,
} from "./claudeTokenUsage.ts";
import {
  type ProviderAdapterError,
  ProviderAdapterRequestError,
  ProviderAdapterSessionClosedError,
  ProviderAdapterSessionNotFoundError,
} from "./Errors.ts";
import { isImageGenerationToolName } from "./imageGenerationTool.ts";
import { withProviderPlanModePrompt } from "./planMode.ts";
import { resolveProviderAttachmentPath } from "./providerAttachmentPaths.ts";
import { parseGenericCliVersion } from "./providerMaintenance.ts";
import type { ClaudeAdapterShape } from "./Services/ClaudeAdapter.ts";
import type {
  ClaudeAutoModeModelResolution,
  ClaudeModelRefusalFallback,
  ClaudeResumeState,
  ClaudeSessionContext,
  ClaudeSubagentRun,
  ClaudeToolResultStreamKind,
  ClaudeTurnBoundary,
  ClaudeTurnErrorCode,
  ClaudeVcsStateChange,
  ParsedJsonRecord,
  PendingApproval,
  PendingInteractionSettlementScope,
  ToolInFlight,
} from "./claudeAdapterTypes.ts";

export const PROVIDER = "claudeAgent" as const;
export const CLAUDE_DISCOVERY_THREAD_ID = ThreadId.makeUnsafe("claude:discovery");
export const CLAUDE_TURN_BOUNDARY_LIMIT = 64;
export const CLAUDE_WARM_LAUNCH_IDLE = Duration.seconds(25);
export const CLAUDE_NATIVE_COMMAND_LOOKUP_TIMEOUT_MS = 2_000;
export const DEFAULT_WORKFLOW_RUNTIME_POLL_INTERVAL_MS = 2_000;
export const WORKFLOW_AGENTS_PROGRESS_DESCRIPTION = "Workflow agents";

// Claude Code stopped offering its task-list tools to current models; the plan arrives through Qooqi's gateway tool under the SDK's MCP name.
export const CLAUDE_QOOQI_UPDATE_PLAN_TOOL_NAME = `mcp__${QOOQI_MCP_SERVER_NAME}__${QOOQI_UPDATE_PLAN_TOOL_NAME}`;

export const CLAUDE_DATA_WARNINGS: ReadonlyMap<string, string> = new Map([
  ["mirror_error", "Claude could not sync part of this session's transcript."],
  ["instruction_size_warning", "Some Claude instructions exceeded the size limit."],
  ["session_writes_lost", "Claude reported that some session data could not be saved."],
  ["file_attachments_missing", "Claude reported that some file attachments are missing."],
]);

export const CLAUDE_SETTING_SOURCES = [
  "user",
  "project",
  "local",
] as const satisfies ReadonlyArray<SettingSource>;

export const CLAUDE_CONTEXT_USAGE_TIMEOUT_MS = 1_000;
// The SDK's interrupt resolves only once the CLI acknowledges it; a wedged CLI would stall the caller forever.
export const CLAUDE_INTERRUPT_TIMEOUT = Duration.seconds(10);
// Best effort: the steer is already queued, so a wedged CLI must not hold the stream handler that requested it.
export const CLAUDE_STEER_BACKGROUND_TIMEOUT = Duration.seconds(10);

export const CLAUDE_COMPOSER_CAPABILITIES: ProviderComposerCapabilities = {
  provider: PROVIDER,
  supportsSkillMentions: false,
  supportsSkillDiscovery: false,
  supportsNativeSlashCommandDiscovery: true,
  supportsPluginMentions: false,
  supportsPluginDiscovery: false,
  supportsRuntimeModelList: true,
  supportsThreadCompaction: false,
  supportsThreadImport: true,
};

export const nowIso = Effect.map(DateTime.now, DateTime.formatIso);
export const nextEventId = Effect.map(Random.nextUUIDv4, (id) => EventId.makeUnsafe(id));
export const makeEventStamp = () => Effect.all({ eventId: nextEventId, createdAt: nowIso });

export function parseClaudeTurnBoundaries(value: unknown): ReadonlyArray<ClaudeTurnBoundary> {
  if (!Array.isArray(value)) return [];
  return value
    .filter(
      (entry): entry is ClaudeTurnBoundary =>
        entry !== null &&
        typeof entry === "object" &&
        typeof entry.turnId === "string" &&
        typeof entry.sessionId === "string" &&
        typeof entry.assistantUuid === "string",
    )
    .slice(-CLAUDE_TURN_BOUNDARY_LIMIT)
    .map(({ turnId, sessionId, assistantUuid }) => ({ turnId, sessionId, assistantUuid }));
}

function coerceClaudeAnswerValue(value: unknown): string {
  if (typeof value === "string") return value;
  if (Array.isArray(value)) {
    return value.filter((entry): entry is string => typeof entry === "string").join(", ");
  }
  return "";
}

// Claude's AskUserQuestion SDK expects answers keyed by question text; the web UI submits stable ids.
export function remapAnswersToClaudeQuestionText(
  questions: ReadonlyArray<UserInputQuestion>,
  answers: Record<string, unknown>,
): Record<string, string> {
  const remapped: Record<string, string> = {};
  for (const [key, value] of Object.entries(answers)) {
    remapped[key] = coerceClaudeAnswerValue(value);
  }

  for (const question of questions) {
    if (Object.hasOwn(remapped, question.question)) {
      continue;
    }

    if (Object.hasOwn(remapped, question.id)) {
      remapped[question.question] = remapped[question.id]!;
      delete remapped[question.id];
    }
  }

  return remapped;
}

function canonicalizeClaudeWarmLaunchValue(value: unknown): unknown {
  if (Array.isArray(value)) {
    return value.map(canonicalizeClaudeWarmLaunchValue);
  }
  if (typeof value === "object" && value !== null) {
    return Object.fromEntries(
      Object.entries(value)
        .filter(([, entry]) => entry !== undefined)
        .toSorted(([left], [right]) => (left < right ? -1 : left > right ? 1 : 0))
        .map(([key, entry]) => [key, canonicalizeClaudeWarmLaunchValue(entry)]),
    );
  }
  return value;
}

export function claudeWarmLaunchKey(
  input: Parameters<ClaudeAdapterShape["startSession"]>[0],
  qooqiChatIdentity: boolean,
): string {
  const { lifecycleGeneration: _generation, interactiveChat: _interactive, ...launch } = input;
  return JSON.stringify(canonicalizeClaudeWarmLaunchValue({ ...launch, qooqiChatIdentity }));
}

export async function readInstalledClaudeCliVersion(input: {
  readonly binaryPath: string;
  readonly cwd?: string;
  readonly env: NodeJS.ProcessEnv;
}): Promise<string | null> {
  return new Promise((resolve, reject) => {
    execProcessFile(
      input.binaryPath,
      ["--version"],
      {
        requireExecutable: true,
        ...(input.cwd ? { cwd: input.cwd } : {}),
        env: input.env,
        timeout: 10_000,
        maxBuffer: 64 * 1024,
        encoding: "utf8",
      },
      (error, stdout, stderr) => {
        if (error) {
          reject(error);
          return;
        }
        resolve(parseGenericCliVersion(`${stdout}\n${stderr}`));
      },
    );
  });
}

const CLAUDE_ARTIFACT_TOOL_NAME = "Artifact";
// `/slides` registers only while the Artifact tool is live. Used until a session
// reports its real tool list; discovery processes never reach that message.
const CLAUDE_ARTIFACT_PROBE_COMMAND = "slides";

export function resolveClaudeArtifactsState(input: {
  readonly artifactsEnabled: boolean;
  readonly commands: readonly SlashCommand[];
  readonly initToolNames?: ReadonlySet<string> | undefined;
}): ProviderArtifactsState {
  if (!input.artifactsEnabled) return "disabled";
  const available = input.initToolNames
    ? input.initToolNames.has(CLAUDE_ARTIFACT_TOOL_NAME)
    : input.commands.some((command) => command.name === CLAUDE_ARTIFACT_PROBE_COMMAND);
  return available ? "available" : "unavailable";
}

// Claude drops these while the Artifact tool is off; list them only when Claude did not, so the composer can explain why.
const CLAUDE_ARTIFACT_COMMANDS = [
  { name: "design", description: "Make a new Design artifact from a brief" },
  { name: "slides", description: "Make a new Slides deck artifact from a brief" },
] as const;

export function mapSupportedCommands(
  commands: SlashCommand[],
  artifacts: ProviderArtifactsState,
): ProviderListCommandsResult {
  const missingArtifactCommands =
    artifacts === "available"
      ? []
      : CLAUDE_ARTIFACT_COMMANDS.filter(
          (known) => !commands.some((command) => command.name === known.name),
        );
  return {
    commands: [
      ...commands.map((cmd) => ({
        name: cmd.name,
        description: cmd.description || undefined,
      })),
      ...missingArtifactCommands,
    ],
    artifacts,
    source: "claudeAgent",
    cached: false,
  };
}

export function neverResolvingUserMessageStream(): AsyncIterable<SDKUserMessage> {
  return {
    [Symbol.asyncIterator](): AsyncIterator<SDKUserMessage> {
      return {
        next: async () => new Promise<IteratorResult<SDKUserMessage>>(() => {}),
      };
    },
  };
}

// Every SDK query must name an executable. The SDK falls back to its bundled
// platform binary only when this is empty, and desktop builds do not ship it.
export function claudeExecutable(binaryPath: string | null | undefined): string {
  return nonEmptyTrimmed(binaryPath) ?? "claude";
}

export function claudeDiscoveryKey(input: {
  readonly instanceId?: string | null | undefined;
  readonly binaryPath?: string | null | undefined;
  readonly homePath?: string | null | undefined;
  readonly environment?: Readonly<Record<string, string>> | undefined;
  readonly cwd?: string | null | undefined;
  readonly includeCwd?: boolean;
}): string {
  return JSON.stringify({
    instanceId: input.instanceId?.trim() || null,
    binaryPath: claudeExecutable(input.binaryPath),
    homePath: input.homePath?.trim() || null,
    environment: environmentFingerprint(input.environment),
    cwd: input.includeCwd === false ? null : input.cwd?.trim() || null,
  });
}

function environmentFingerprint(
  environment: Readonly<Record<string, string>> | undefined,
): Record<string, string> | null {
  if (!environment || Object.keys(environment).length === 0) {
    return null;
  }
  return Object.fromEntries(
    Object.entries(environment)
      .toSorted(([left], [right]) => left.localeCompare(right))
      .map(([name, value]) => [name, hashCacheComponent(value)]),
  );
}

function hashCacheComponent(value: string): string {
  let hash = 0x811c9dc5;
  for (let index = 0; index < value.length; index += 1) {
    hash ^= value.charCodeAt(index);
    hash = Math.imul(hash, 0x01000193);
  }
  return (hash >>> 0).toString(36);
}

export function claudeEnvironment(
  homePath: string | null | undefined,
  fallbackHomePath?: string | undefined,
  environment?: Readonly<Record<string, string>> | undefined,
  providerInstanceId?: string,
  isolationRootDir?: string,
): Promise<NodeJS.ProcessEnv> {
  return buildClaudeInstanceProcessEnv(homePath, environment, {
    ...(fallbackHomePath ? { homeDir: fallbackHomePath } : {}),
    ...(providerInstanceId ? { providerInstanceId } : {}),
    ...(isolationRootDir ? { isolationRootDir } : {}),
  });
}

function isUuid(value: string): boolean {
  return /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i.test(value);
}

function isSyntheticClaudeThreadId(value: string): boolean {
  return value.startsWith("claude-thread-");
}

// Claude hook system messages can carry transient session ids; only durable
// conversation messages should advance the resumable provider cursor.
export function hasDurableClaudeSessionId(message: SDKMessage): boolean {
  if (message.type !== "system") {
    return true;
  }

  return (
    message.subtype !== "hook_started" &&
    message.subtype !== "hook_progress" &&
    message.subtype !== "hook_response"
  );
}

export function toMessage(cause: unknown, fallback: string): string {
  if (cause instanceof Error && cause.message.length > 0) {
    return cause.message;
  }
  return fallback;
}

function stripSupportedClaudeContextWindowQualifier(modelId: string): string {
  const qualifier = getClaudeContextWindowSuffix(modelId);
  return qualifier && Object.hasOwn(CLAUDE_CONTEXT_WINDOW_MAX_TOKENS, qualifier)
    ? stripClaudeContextWindowSuffix(modelId)
    : modelId;
}

function claudeModelIdentifiers(model: ModelInfo): ReadonlyArray<string> {
  return model.resolvedModel === undefined ? [model.value] : [model.value, model.resolvedModel];
}

export function resolveClaudeAutoModeModel(
  discoveredModels: ReadonlyArray<ModelInfo>,
  requestedModelIds: ReadonlySet<string>,
): ClaudeAutoModeModelResolution {
  const exactMatch = discoveredModels.find((model) =>
    claudeModelIdentifiers(model).some((identifier) => requestedModelIds.has(identifier)),
  );
  if (exactMatch) {
    return { status: "matched", model: exactMatch };
  }

  const unqualifiedRequestedModelIds = new Set(
    [...requestedModelIds].filter(
      (modelId) => stripSupportedClaudeContextWindowQualifier(modelId) === modelId,
    ),
  );
  const normalizedMatches = discoveredModels.filter((model) =>
    claudeModelIdentifiers(model).some((identifier) =>
      unqualifiedRequestedModelIds.has(stripSupportedClaudeContextWindowQualifier(identifier)),
    ),
  );
  const firstMatch = normalizedMatches[0];
  if (!firstMatch) {
    return { status: "absent" };
  }
  if (normalizedMatches.some((model) => model.supportsAutoMode !== firstMatch.supportsAutoMode)) {
    return { status: "conflicting" };
  }
  return { status: "matched", model: firstMatch };
}

export function toError(cause: unknown, fallback: string): Error {
  return cause instanceof Error ? cause : new Error(toMessage(cause, fallback));
}

function normalizeClaudeStreamMessages(cause: Cause.Cause<Error>): ReadonlyArray<string> {
  const errors = Cause.prettyErrors(cause)
    .map((error) => error.message.trim())
    .filter((message) => message.length > 0);
  if (errors.length > 0) {
    return errors;
  }

  const squashed = toMessage(Cause.squash(cause), "").trim();
  return squashed.length > 0 ? [squashed] : [];
}

function isClaudeInterruptedMessage(message: string): boolean {
  const normalized = message.toLowerCase();
  return (
    normalized.includes("all fibers interrupted without error") ||
    normalized.includes("request was aborted") ||
    normalized.includes("interrupted by user")
  );
}

export function isClaudeInterruptedCause(cause: Cause.Cause<Error>): boolean {
  return (
    Cause.hasInterruptsOnly(cause) ||
    normalizeClaudeStreamMessages(cause).some(isClaudeInterruptedMessage)
  );
}

export function messageFromClaudeStreamCause(cause: Cause.Cause<Error>, fallback: string): string {
  return normalizeClaudeStreamMessages(cause)[0] ?? fallback;
}

export function interruptionMessageFromClaudeCause(cause: Cause.Cause<Error>): string {
  const message = messageFromClaudeStreamCause(cause, "Claude runtime interrupted.");
  return isClaudeInterruptedMessage(message) ? "Claude runtime interrupted." : message;
}

// SIGINT/SIGTERM exits (130/143) outside our stop path are graceful stops, so suspend and resume; SIGKILL (137) is likely OOM.
const CLAUDE_BENIGN_TERMINATION_EXIT_CODES = new Set([130, 143]);

export const CLAUDE_BENIGN_TERMINATION_MESSAGE =
  "Claude runtime stopped and will resume on your next message.";

function isClaudeBenignTerminationMessage(message: string): boolean {
  const normalized = message.toLowerCase();
  const exitCode = normalized.match(/exited with code (\d+)/)?.[1];
  if (exitCode !== undefined) {
    return CLAUDE_BENIGN_TERMINATION_EXIT_CODES.has(Number.parseInt(exitCode, 10));
  }
  return normalized.includes("signal sigterm") || normalized.includes("signal sigint");
}

export function isClaudeBenignTerminationCause(cause: Cause.Cause<Error>): boolean {
  return normalizeClaudeStreamMessages(cause).some(isClaudeBenignTerminationMessage);
}

export function isClaudeMissingResumeConversationCause(cause: Cause.Cause<Error>): boolean {
  return normalizeClaudeStreamMessages(cause).some((message) =>
    message.toLowerCase().includes("no conversation found with session id"),
  );
}

export function resultErrorsText(result: SDKResultMessage): string {
  return "errors" in result && Array.isArray(result.errors)
    ? result.errors.join(" ").toLowerCase()
    : "";
}

function isInterruptedResult(result: SDKResultMessage): boolean {
  const errors = resultErrorsText(result);
  if (errors.includes("interrupt")) {
    return true;
  }

  return (
    result.subtype === "error_during_execution" &&
    result.is_error === false &&
    (errors.includes("request was aborted") ||
      errors.includes("interrupted by user") ||
      errors.includes("aborted"))
  );
}

export function hasPendingUserInterrupt(context: ClaudeSessionContext): boolean {
  const activeTurnId = context.turnState?.turnId;
  return activeTurnId !== undefined && context.interruptRequestedTurnId === activeTurnId;
}

export function canRetryExpiredLogin(
  context: ClaudeSessionContext,
  error: ClaudeTurnErrorCode,
  httpStatus: number | undefined,
): boolean {
  return (
    context.credentialRefresh !== undefined &&
    context.turnState !== undefined &&
    context.turnState.authRefreshRetried !== true &&
    isClaudeExpiredLoginError(error, httpStatus) &&
    claudeLoginIsRefreshable(context.credentialRefresh.env)
  );
}

export function isStartupLoginExpired(context: ClaudeSessionContext, errorText: string): boolean {
  return (
    context.credentialRefresh !== undefined &&
    claudeLoginIsRefreshable(context.credentialRefresh.env) &&
    isClaudeStartupLoginExpiredText(errorText)
  );
}

export function asRuntimeItemId(value: string): RuntimeItemId {
  return RuntimeItemId.makeUnsafe(value);
}

export function claudeResultLegUsage(
  context: ClaudeSessionContext,
  result: SDKResultMessage | undefined,
) {
  const snapshot = normalizeClaudeTokenUsage(result?.usage, claudeEffectiveContextBudget(context));
  const reportedZeroUsage =
    result?.usage?.input_tokens === 0 &&
    result.usage.output_tokens === 0 &&
    (result.usage.cache_creation_input_tokens ?? 0) === 0 &&
    (result.usage.cache_read_input_tokens ?? 0) === 0;
  const cacheReadTokens = result?.usage?.cache_read_input_tokens;
  return {
    snapshot,
    processedTokens:
      snapshot?.totalProcessedTokens ?? snapshot?.usedTokens ?? (reportedZeroUsage ? 0 : undefined),
    cacheReadTokens:
      snapshot !== undefined &&
      typeof cacheReadTokens === "number" &&
      Number.isFinite(cacheReadTokens)
        ? Math.max(0, Math.round(cacheReadTokens))
        : undefined,
  };
}

export function claudeEffectiveContextBudget(context: ClaudeSessionContext): number | undefined {
  return resolveClaudeEffectiveContextBudget(
    context.lastKnownAutoCompactThreshold,
    context.currentAutoCompactWindow,
    context.lastKnownContextWindow,
  );
}

const CLAUDE_SAFETY_REFUSAL_PATTERN =
  /\b(?:output blocked by content filtering policy|content filtering policy|content[-_\s]policy(?:[_\s]violation)?|violates? (?:our )?usage polic(?:y|ies)|safety refusal|refused (?:due to|by) (?:safety|content|usage) polic(?:y|ies))\b/i;

export function isClaudeSafetyRefusalMessage(text: string | undefined): boolean {
  return typeof text === "string" && CLAUDE_SAFETY_REFUSAL_PATTERN.test(text);
}

function readNonEmptyString(value: unknown): string | undefined {
  return typeof value === "string" && value.trim().length > 0 ? value : undefined;
}

export function readClaudeModelRefusalFallback(
  message: unknown,
): ClaudeModelRefusalFallback | undefined {
  if (!message || typeof message !== "object") {
    return undefined;
  }
  const record = message as {
    type?: unknown;
    subtype?: unknown;
    original_model?: unknown;
    fallback_model?: unknown;
    originalModel?: unknown;
    fallbackModel?: unknown;
    content?: unknown;
  };
  if (record.type !== "system" || record.subtype !== "model_refusal_fallback") {
    return undefined;
  }
  // SDK 0.3.x emits snake_case; accept camelCase too so a typed projection cannot silently disable reroute protection.
  const originalModel =
    readNonEmptyString(record.original_model) ?? readNonEmptyString(record.originalModel);
  const fallbackModel =
    readNonEmptyString(record.fallback_model) ?? readNonEmptyString(record.fallbackModel);
  if (!originalModel || !fallbackModel) {
    return undefined;
  }
  return {
    originalModel,
    fallbackModel,
    ...(typeof record.content === "string" && record.content.trim().length > 0
      ? { content: record.content }
      : {}),
  };
}

export function readClaudeVcsStateChange(message: unknown): ClaudeVcsStateChange | undefined {
  if (!message || typeof message !== "object") {
    return undefined;
  }
  const record = message as {
    type?: unknown;
    subtype?: unknown;
    kind?: unknown;
    cwd?: unknown;
  };
  if (record.type !== "system") {
    return undefined;
  }
  if (record.subtype === "code_change_published") {
    // Claude's publication fields are scraped, unverified hints. Trigger the
    // existing repo-scoped Git/forge lookup without trusting its URL or branch.
    return { kind: "code_change_published" };
  }
  if (record.subtype !== "vcs_state_changed") {
    return undefined;
  }
  const kind = readNonEmptyString(record.kind);
  const cwd = readNonEmptyString(record.cwd);
  return {
    ...(kind !== undefined ? { kind } : {}),
    ...(cwd !== undefined ? { cwd } : {}),
  };
}

export function resolveSelectedClaudeThinkingToggle(
  model: string | null | undefined,
  selectedThinking: boolean | null | undefined,
  caps: ModelCapabilities = getModelCapabilities("claudeAgent", model),
): boolean | undefined {
  if (typeof selectedThinking !== "boolean") {
    return undefined;
  }
  return caps.supportsThinkingToggle ? selectedThinking : undefined;
}

export function asCanonicalTurnId(value: TurnId): TurnId {
  return value;
}

export function taskTurnIdField(
  context: Pick<ClaudeSessionContext, "taskTurnIds" | "turnState">,
  taskId: string,
): { readonly turnId?: TurnId } {
  const turnId =
    context.taskTurnIds.get(taskId) ??
    (context.turnState ? asCanonicalTurnId(context.turnState.turnId) : undefined);
  return turnId ? { turnId } : {};
}

export function asRuntimeRequestId(value: ApprovalRequestId): RuntimeRequestId {
  return RuntimeRequestId.makeUnsafe(value);
}

export function toPermissionMode(value: unknown): PermissionMode | undefined {
  switch (value) {
    case "default":
    case "acceptEdits":
    case "bypassPermissions":
    case "plan":
    case "dontAsk":
      return value;
    default:
      return undefined;
  }
}

export function claudeModelCapabilities(model: ModelInfo): ModelCapabilities {
  const base = getModelCapabilities(PROVIDER, model.resolvedModel ?? model.value);
  const apiEfforts = model.supportsEffort === false ? [] : model.supportedEffortLevels;
  // The CLI lists levels without its default; keep the catalog default or menus show the first level while the default is dropped.
  const defaultEffort = getDefaultEffort(base);
  const nativeEfforts: EffortOption[] | undefined = apiEfforts?.map((value) => ({
    value,
    label:
      base.reasoningEffortLevels.find((level) => level.value === value)?.label ??
      (value === "xhigh" ? "Extra High" : value.charAt(0).toUpperCase() + value.slice(1)),
    controlSource: "api-effort",
    ...(value === defaultEffort ? { isDefault: true as const } : {}),
  }));
  const modes = nativeEfforts?.length
    ? base.reasoningEffortLevels.filter((level) =>
        level.controlSource === "provider-setting"
          ? level.apiEffortValue !== undefined &&
            apiEfforts?.some((value) => value === level.apiEffortValue)
          : level.controlSource === "prompt-prefix" && model.supportsAdaptiveThinking !== true,
      )
    : [];
  return {
    ...base,
    ...(nativeEfforts !== undefined
      ? {
          reasoningEffortLevels: [...nativeEfforts, ...modes],
          promptInjectedEffortLevels: modes
            .filter((level) => level.controlSource === "prompt-prefix")
            .map((level) => level.value),
        }
      : {}),
    ...(typeof model.supportsFastMode === "boolean"
      ? { supportsFastMode: model.supportsFastMode }
      : {}),
    ...(model.supportsAdaptiveThinking === true ? { supportsThinkingToggle: false } : {}),
  };
}

export function discoveredClaudeModelCapabilities(
  model: string,
  models: ReadonlyArray<ModelInfo> | undefined,
): ModelCapabilities | undefined {
  if (!models) return undefined;
  const resolved = resolveClaudeAutoModeModel(models, new Set([model]));
  return resolved.status === "matched" ? claudeModelCapabilities(resolved.model) : undefined;
}

export function mapClaudeModelInfo(model: ModelInfo): ProviderListModelsResult["models"][number] {
  const caps = claudeModelCapabilities(model);
  const optionDescriptors = getProviderOptionDescriptors({ provider: PROVIDER, caps });
  const hasNativeEfforts =
    model.supportsEffort === false || model.supportedEffortLevels !== undefined;
  return {
    slug: model.value,
    ...(model.resolvedModel ? { resolvedModel: model.resolvedModel } : {}),
    name: model.displayName,
    ...(optionDescriptors.length > 0 ? { optionDescriptors } : {}),
    ...(hasNativeEfforts
      ? {
          supportedReasoningEfforts: caps.reasoningEffortLevels.map(({ value, label }) => ({
            value,
            label,
          })),
        }
      : {}),
    ...(typeof model.supportsFastMode === "boolean"
      ? { supportsFastMode: model.supportsFastMode }
      : {}),
    ...(model.supportsAdaptiveThinking === true ? { supportsThinkingToggle: false } : {}),
    ...(typeof model.supportsAutoMode === "boolean"
      ? { supportsAutoMode: model.supportsAutoMode }
      : {}),
  };
}

export function readClaudeResumeState(resumeCursor: unknown): ClaudeResumeState | undefined {
  if (!resumeCursor || typeof resumeCursor !== "object") {
    return undefined;
  }
  const cursor = resumeCursor as {
    threadId?: unknown;
    resume?: unknown;
    sessionId?: unknown;
    resumeSessionAt?: unknown;
    exciseToAssistantUuid?: unknown;
    turnBoundaries?: unknown;
    turnCount?: unknown;
    trackedTasks?: unknown;
    processedTokenTotal?: unknown;
    tokenAccountingVersion?: unknown;
    claudeCache?: unknown;
  };

  const threadIdCandidate = typeof cursor.threadId === "string" ? cursor.threadId : undefined;
  const threadId =
    threadIdCandidate && !isSyntheticClaudeThreadId(threadIdCandidate)
      ? ThreadId.makeUnsafe(threadIdCandidate)
      : undefined;
  const resumeCandidate =
    typeof cursor.resume === "string"
      ? cursor.resume
      : typeof cursor.sessionId === "string"
        ? cursor.sessionId
        : undefined;
  const resume = resumeCandidate && isUuid(resumeCandidate) ? resumeCandidate : undefined;
  const resumeSessionAt =
    typeof cursor.resumeSessionAt === "string" ? cursor.resumeSessionAt : undefined;
  const exciseToAssistantUuid =
    typeof cursor.exciseToAssistantUuid === "string" &&
    cursor.exciseToAssistantUuid.trim().length > 0
      ? cursor.exciseToAssistantUuid.trim()
      : undefined;
  const turnBoundaries = parseClaudeTurnBoundaries(cursor.turnBoundaries);
  const turnCountValue = typeof cursor.turnCount === "number" ? cursor.turnCount : undefined;
  const trackedTasks = parseClaudeTrackedTasks(cursor.trackedTasks);
  const processedTokenTotal =
    typeof cursor.processedTokenTotal === "number" &&
    Number.isSafeInteger(cursor.processedTokenTotal) &&
    cursor.processedTokenTotal >= 0
      ? cursor.processedTokenTotal
      : undefined;

  return {
    ...(Schema.is(ClaudeCacheObservation)(cursor.claudeCache) &&
    cursor.claudeCache.nativeSessionId === resume
      ? { claudeCache: cursor.claudeCache }
      : {}),
    ...(threadId ? { threadId } : {}),
    ...(resume ? { resume } : {}),
    ...(resumeSessionAt ? { resumeSessionAt } : {}),
    ...(exciseToAssistantUuid ? { exciseToAssistantUuid } : {}),
    ...(turnBoundaries.length > 0 ? { turnBoundaries } : {}),
    ...(turnCountValue !== undefined && Number.isInteger(turnCountValue) && turnCountValue >= 0
      ? { turnCount: turnCountValue }
      : {}),
    ...(trackedTasks.length > 0 ? { trackedTasks } : {}),
    ...(processedTokenTotal !== undefined && cursor.tokenAccountingVersion === 1
      ? { processedTokenTotal, tokenAccountingVersion: 1 as const }
      : {}),
  };
}

export function withoutProcessedTokenTotal(
  snapshot: ThreadTokenUsageSnapshot,
): ThreadTokenUsageSnapshot {
  const { totalProcessedTokens: _totalProcessedTokens, ...contextUsage } = snapshot;
  return contextUsage;
}

export function invalidateClaudeCache(context: ClaudeSessionContext): void {
  delete context.cacheObservation;
  delete context.cacheRequestStartedAt;
  context.hasObservedCacheRequest = false;
  if (context.lastKnownTokenUsage?.claudeCache) {
    const { claudeCache: _claudeCache, ...usage } = context.lastKnownTokenUsage;
    context.lastKnownTokenUsage = usage;
  }
}

export function syncClaudeCacheResumeCursor(context: ClaudeSessionContext): void {
  const { claudeCache: _previous, ...resumeCursor } = context.session.resumeCursor as Record<
    string,
    unknown
  >;
  context.session = {
    ...context.session,
    resumeCursor: {
      ...resumeCursor,
      ...(context.cacheObservation ? { claudeCache: context.cacheObservation } : {}),
    },
  };
}

export function hasActiveClaudeRuntimeWork(context: ClaudeSessionContext): boolean {
  return (
    context.turnState !== undefined ||
    context.knownBackgroundTaskIds.size > 0 ||
    context.liveWorkflowTaskIds.size > 0 ||
    context.pendingApprovals.size > 0 ||
    context.pendingUserInputs.size > 0 ||
    Array.from(context.subagentRuns.values()).some((run) => run.context.turnState !== undefined)
  );
}

// Persistent TODOs block compaction but survive restart through the resume cursor.
export function hasActiveClaudeCompactionWork(context: ClaudeSessionContext): boolean {
  return hasActiveClaudeRuntimeWork(context) || hasUnfinishedClaudeTasks(context.trackedTasks);
}

export function canCompactInBackground(context: ClaudeSessionContext): boolean {
  return (
    !context.stopped &&
    !context.pendingDispatches &&
    context.pendingCompactionPreparations.size === 0 &&
    !hasActiveClaudeCompactionWork(context)
  );
}

export function classifyToolItemType(toolName: string): CanonicalItemType {
  if (toolName === CLAUDE_QOOQI_UPDATE_PLAN_TOOL_NAME) {
    return "plan";
  }
  const normalized = toolName.toLowerCase();
  // The SDK qualifies MCP tools as mcp__<server>__<tool>; match the terminal name first so server names do not trip edit/image checks.
  const mcpSeparator = toolName.startsWith("mcp__") ? toolName.indexOf("__", "mcp__".length) : -1;
  const nativeToolName =
    mcpSeparator > "mcp__".length ? toolName.slice(mcpSeparator + 2) : toolName;
  if (isImageGenerationToolName(nativeToolName)) {
    return "image_generation";
  }
  if (
    normalized === "todowrite" ||
    normalized.includes("todo") ||
    normalized === "taskcreate" ||
    normalized === "taskupdate" ||
    normalized === "taskget" ||
    normalized === "tasklist"
  ) {
    return "plan";
  }
  // Subagent launches are Claude's own tools; an MCP tool merely mentioning "agent" carries no routing data and must stay a plain tool call.
  const isMcpTool = mcpSeparator > "mcp__".length;
  if (!isMcpTool && normalized.includes("agent")) {
    return "collab_agent_tool_call";
  }
  if (
    normalized === "task" ||
    normalized === "agent" ||
    normalized.includes("subagent") ||
    normalized.includes("sub-agent")
  ) {
    return "collab_agent_tool_call";
  }
  if (
    normalized.includes("bash") ||
    normalized.includes("command") ||
    normalized.includes("shell") ||
    normalized.includes("terminal")
  ) {
    return "command_execution";
  }
  if (
    normalized.includes("edit") ||
    normalized.includes("write") ||
    normalized.includes("file") ||
    normalized.includes("patch") ||
    normalized.includes("replace") ||
    normalized.includes("create") ||
    normalized.includes("delete")
  ) {
    return "file_change";
  }
  if (normalized.includes("mcp")) {
    return "mcp_tool_call";
  }
  if (normalized.includes("websearch") || normalized.includes("web search")) {
    return "web_search";
  }
  if (normalized.includes("image")) {
    return "image_view";
  }
  return "dynamic_tool_call";
}

function isReadOnlyToolName(toolName: string): boolean {
  const normalized = toolName.toLowerCase();
  return (
    normalized === "read" ||
    normalized.includes("read file") ||
    normalized.includes("view") ||
    normalized.includes("grep") ||
    normalized.includes("glob") ||
    normalized.includes("search")
  );
}

export function classifyRequestType(toolName: string): CanonicalRequestType {
  // MCP tools are always generic approvals: a command or file kind would let "Always allow this session" on one tool widen the whole session.
  if (toolName.startsWith("mcp__")) {
    return "tool_approval";
  }
  if (isReadOnlyToolName(toolName)) {
    return "file_read_approval";
  }
  const itemType = classifyToolItemType(toolName);
  // Must be the canonical request type, not an item-type string: an unmapped value makes the approval unrenderable and hangs the turn.
  return itemType === "command_execution"
    ? "command_execution_approval"
    : itemType === "file_change"
      ? "file_change_approval"
      : "tool_approval";
}

export function summarizeToolRequest(
  toolName: string,
  input: Record<string, unknown>,
  serializedInput = JSON.stringify(input),
): string {
  const commandValue = input.command ?? input.cmd;
  const command = typeof commandValue === "string" ? commandValue : undefined;
  if (command && command.trim().length > 0) {
    // Truncation can land on whitespace even after trimming; display metadata must end trimmed.
    return `${toolName}: ${command.trim().slice(0, 400).trimEnd()}`;
  }
  if (serializedInput.length <= 400) {
    return `${toolName}: ${serializedInput}`;
  }
  return `${toolName}: ${serializedInput.slice(0, 397)}...`;
}

// AskUserQuestion and ExitPlanMode surface through their own flows; a generic tool item would duplicate them as a redundant row.
export function isClientSurfacedClaudeTool(toolName: string): boolean {
  return toolName === "AskUserQuestion" || toolName === "ExitPlanMode";
}

const QUIET_CLAUDE_SYSTEM_SUBTYPES: ReadonlySet<string> = new Set([
  "notification",
  "memory_recall",
  "memory_saved",
  "session_state_changed",
  "worker_shutting_down",
  "elicitation_complete",
  "control_request_progress",
  "plugin_install",
  "turn_duration",
  "agents_killed",
  "permission_retry",
]);

export function isQuietClaudeSystemSubtype(subtype: string): boolean {
  return QUIET_CLAUDE_SYSTEM_SUBTYPES.has(subtype) || subtype.startsWith("ui_");
}

export function toolLifecycleEventData(
  tool: Pick<ToolInFlight, "itemId" | "toolName" | "input">,
  extra?: Record<string, unknown>,
): Record<string, unknown> {
  return {
    toolCallId: tool.itemId,
    callId: tool.itemId,
    toolName: tool.toolName,
    input: tool.input,
    ...(tool.toolName === "Task" || tool.toolName === "Agent" ? subagentReceiverData(tool) : {}),
    ...extra,
  };
}

function subagentReceiverData(
  tool: Pick<ToolInFlight, "itemId" | "input">,
): Record<string, unknown> {
  const {
    subagent_type: subagentType,
    description,
    prompt,
    model,
    run_in_background: runInBackground,
  } = tool.input;
  const effort =
    typeof subagentType === "string" ? claudeWorkerEffortFromSubagentType(subagentType) : undefined;
  return {
    receiverThreadId: tool.itemId,
    ...(typeof subagentType === "string" ? { agentType: subagentType } : {}),
    ...(typeof description === "string" ? { nickname: description } : {}),
    ...(typeof prompt === "string" ? { prompt } : {}),
    ...(typeof model === "string" ? { model } : {}),
    ...(effort ? { effort } : {}),
    ...(runInBackground === true ? { background: true } : {}),
  };
}

export function titleForTool(itemType: CanonicalItemType): string {
  switch (itemType) {
    case "plan":
      return "Plan";
    case "command_execution":
      return "Command run";
    case "file_change":
      return "File change";
    case "mcp_tool_call":
      return "MCP tool call";
    case "collab_agent_tool_call":
      return "Subagent task";
    case "web_search":
      return "Web search";
    case "image_view":
      return "Image view";
    case "image_generation":
      return "Image generation";
    case "dynamic_tool_call":
      return "Tool call";
    default:
      return "Item";
  }
}

const SUPPORTED_CLAUDE_IMAGE_MIME_TYPES = new Set([
  "image/gif",
  "image/jpeg",
  "image/png",
  "image/webp",
]);

export const buildEmbeddedClaudeSystemPromptAppend = (
  gatewayControlAvailable: boolean,
  enableComputerControl = false,
) =>
  [
    "Running inside Qooqi (embeds Claude Agent SDK); do not present the host app as Claude Code unless explicitly asked.",
    "Treat cwd as the active workspace and inspect local files before asking where to look.",
    "Do the work yourself by default; spawn subagents only when asked or when independent tasks clearly benefit from parallelism (they share usage limits). Set the Agent `model` parameter and pick worker-low, worker-medium, worker-high, or worker-xhigh per task complexity (honor explicit user model/effort verbatim).",
    renderQooqiHarnessPolicy({
      gatewayControlAvailable,
      enableComputerControl,
      automationAuthoring: "tool-descriptions",
    }),
  ].join("\n");

const CLAUDE_WORKER_EFFORT_TIERS = ["low", "medium", "high", "xhigh"] as const;
const CLAUDE_WORKER_PROMPT =
  "You are a general-purpose worker agent. Complete the assigned task end to end with the available tools, then return a concise report covering what you did, key findings, and any remaining risks.";

function claudeWorkerEffortFromSubagentType(subagentType: string): string | undefined {
  return (CLAUDE_WORKER_EFFORT_TIERS as readonly string[]).find(
    (tier) => subagentType === `worker-${tier}`,
  );
}

export function claudeSubagentSteerContext(message: string): string {
  return `The user sent you a message mid-task: ${message}. Address it and adjust your work accordingly.`;
}

export function buildClaudeSdkSubagents(): Record<string, AgentDefinition> {
  const agents: Record<string, AgentDefinition> = {};

  for (const alias of getAgentMentionAliases("claudeAgent")) {
    if (alias.kind !== "claude-subagent" || agents[alias.agentName]) {
      continue;
    }

    agents[alias.agentName] = {
      description: alias.description,
      prompt: alias.prompt,
      ...(alias.tools ? { tools: [...alias.tools] } : {}),
      ...(alias.disallowedTools ? { disallowedTools: [...alias.disallowedTools] } : {}),
      ...(alias.model ? { model: alias.model } : {}),
    };
  }

  // The Agent tool has a `model` param but no effort param, so effort is chosen by worker type; model stays unset so it composes.
  for (const tier of CLAUDE_WORKER_EFFORT_TIERS) {
    const agentName = `worker-${tier}`;
    if (agents[agentName]) {
      continue;
    }
    agents[agentName] = {
      description: `General-purpose worker at ${tier} reasoning effort; choose per task complexity`,
      prompt: CLAUDE_WORKER_PROMPT,
      effort: tier,
    };
  }

  return agents;
}

export function isClaudeCompactionCommand(text: string | undefined): boolean {
  return /^\/compact(?:\s|$)/.test(text?.trim() ?? "");
}

// A path like `/Users/me/x` continues with another slash and stays model input; without the session's command list the shape alone decides.
export function isClaudeNativeSlashCommand(
  text: string | undefined,
  nativeCommandNames?: ReadonlySet<string>,
): boolean {
  const name = /^\/([a-z][\w:-]*)(?:\s|$)/i.exec(text?.trim() ?? "")?.[1];
  if (name === undefined) return false;
  if (nativeCommandNames === undefined || nativeCommandNames.size === 0) return true;
  return nativeCommandNames.has(name) || isClaudeCompactionCommand(text);
}

function buildPromptText(
  input: ProviderSendTurnInput,
  nativeCommandNames?: ReadonlySet<string>,
): string {
  // Native slash commands must start the payload; a prefix turns them into model input the model cannot invoke.
  if (isClaudeNativeSlashCommand(input.input, nativeCommandNames)) return input.input!.trim();
  const basePrompt = buildClaudeSubagentPrompt(input.input?.trim() ?? "").prompt;
  const rawEffort =
    input.modelSelection?.provider === "claudeAgent" ? input.modelSelection.options?.effort : null;
  const requestedEffort = trimOrNull(rawEffort);
  const claudeModel =
    input.modelSelection?.provider === "claudeAgent" ? input.modelSelection.model : undefined;
  const caps = getModelCapabilities("claudeAgent", claudeModel);
  const promptEffort =
    requestedEffort === "ultrathink" && caps.promptInjectedEffortLevels.includes("ultrathink")
      ? "ultrathink"
      : requestedEffort && hasEffortLevel(caps, requestedEffort)
        ? requestedEffort
        : null;
  return withProviderPlanModePrompt({
    text: applyClaudePromptEffortPrefix(basePrompt, promptEffort),
    interactionMode: input.interactionMode,
  });
}

export function buildUserMessage(input: {
  readonly sdkContent: Array<Record<string, unknown>>;
}): SDKUserMessage {
  return {
    type: "user",
    session_id: "",
    parent_tool_use_id: null,
    message: {
      role: "user",
      content: input.sdkContent,
    },
  } as unknown as SDKUserMessage;
}

function buildClaudeImageContentBlock(input: {
  readonly mimeType: string;
  readonly bytes: Uint8Array;
}): Record<string, unknown> {
  return {
    type: "image",
    source: {
      type: "base64",
      media_type: input.mimeType,
      data: Buffer.from(input.bytes).toString("base64"),
    },
  };
}

export function buildUserMessageEffect(
  input: ProviderSendTurnInput,
  dependencies: {
    readonly fileSystem: FileSystem.FileSystem;
    readonly attachmentsDir: string;
    readonly nativeCommandNames?: ReadonlySet<string> | undefined;
  },
): Effect.Effect<SDKUserMessage, ProviderAdapterRequestError> {
  return Effect.gen(function* () {
    const text = buildPromptText(input, dependencies.nativeCommandNames);
    const sdkContent: Array<Record<string, unknown>> = [];

    if (text.length > 0) {
      sdkContent.push({ type: "text", text });
    }

    for (const attachment of input.attachments ?? []) {
      if (attachment.type !== "image") {
        continue;
      }

      if (!SUPPORTED_CLAUDE_IMAGE_MIME_TYPES.has(attachment.mimeType.toLowerCase())) {
        continue;
      }

      const attachmentPath = resolveProviderAttachmentPath({
        attachmentsDir: dependencies.attachmentsDir,
        attachment,
      });
      if (!attachmentPath) {
        return yield* new ProviderAdapterRequestError({
          provider: PROVIDER,
          method: "turn/start",
          detail: `Invalid attachment id '${attachment.id}'.`,
        });
      }

      const bytes = yield* dependencies.fileSystem.readFile(attachmentPath).pipe(
        Effect.mapError(
          (cause) =>
            new ProviderAdapterRequestError({
              provider: PROVIDER,
              method: "turn/start",
              detail: toMessage(cause, "Failed to read attachment file."),
              cause,
            }),
        ),
      );

      sdkContent.push(
        buildClaudeImageContentBlock({
          mimeType: attachment.mimeType.toLowerCase(),
          bytes,
        }),
      );
    }

    const fileBlock = buildFileAttachmentsPromptBlock({
      attachments: input.attachments,
      attachmentsDir: dependencies.attachmentsDir,
      include: "all-files",
      includeImage: (attachment) =>
        !SUPPORTED_CLAUDE_IMAGE_MIME_TYPES.has(attachment.mimeType.toLowerCase()),
    });
    if (fileBlock) {
      sdkContent.push({ type: "text", text: fileBlock });
    }

    return buildUserMessage({ sdkContent });
  });
}

export function turnStatusFromResult(result: SDKResultMessage): ProviderRuntimeTurnStatus {
  if (result.subtype === "success") {
    return result.is_error === true ? "failed" : "completed";
  }

  const errors = resultErrorsText(result);
  if (isInterruptedResult(result)) {
    return "interrupted";
  }
  if (errors.includes("cancel")) {
    return "cancelled";
  }
  return "failed";
}

export function claudeFastModeSignature(message: {
  readonly fast_mode_state?: string | undefined;
  readonly fast_mode_disabled_reason?: string | undefined;
}): string | undefined {
  return message.fast_mode_state === undefined
    ? undefined
    : `${message.fast_mode_state}:${message.fast_mode_disabled_reason ?? ""}`;
}

export function nativeProviderRefs(
  context: ClaudeSessionContext,
  options?: {
    readonly providerItemId?: string | undefined;
  },
): NonNullable<ProviderRuntimeEvent["providerRefs"]> {
  return {
    ...context.subagentRefs,
    ...(options?.providerItemId
      ? { providerItemId: ProviderItemId.makeUnsafe(options.providerItemId) }
      : {}),
  };
}

export function hasPendingSteer(context: ClaudeSessionContext): boolean {
  const liveTurnId = context.turnState?.turnId;
  if (liveTurnId === undefined) return false;
  for (const steeredTurnId of context.pendingSteers.values()) {
    if (steeredTurnId === liveTurnId) return true;
  }
  return false;
}

export function handleCommandLifecycleMessage(
  context: ClaudeSessionContext,
  message: { readonly command_uuid?: unknown; readonly state?: unknown },
): void {
  if (typeof message.command_uuid !== "string" || message.state === "queued") return;
  context.pendingSteers.delete(message.command_uuid);
}

export function extractAssistantTextBlocks(message: SDKMessage): Array<string> {
  if (message.type !== "assistant") {
    return [];
  }

  const content = (message.message as { content?: unknown } | undefined)?.content;
  if (!Array.isArray(content)) {
    return [];
  }

  const fragments: string[] = [];
  for (const block of content) {
    if (!block || typeof block !== "object") {
      continue;
    }
    const candidate = block as { type?: unknown; text?: unknown };
    const sanitizedText =
      candidate.type === "text" && typeof candidate.text === "string"
        ? sanitizeClaudeDisplayText(candidate.text)
        : "";
    if (candidate.type === "text" && sanitizedText.length > 0) {
      fragments.push(sanitizedText);
    }
  }

  return fragments;
}

function sanitizeClaudeDisplayText(text: string): string {
  if (text.length === 0) {
    return text;
  }

  const lines = text.split(/\r?\n/);
  const filteredLines = lines.filter((line) => {
    const normalized = line.trim().toLowerCase();
    return !(
      normalized.startsWith("[ede_diagnostic]") &&
      normalized.includes("result_type=") &&
      normalized.includes("stop_reason=")
    );
  });

  if (
    filteredLines.length === 0 &&
    lines.some((line) => line.trim().toLowerCase().startsWith("[ede_diagnostic]"))
  ) {
    return "";
  }

  return filteredLines.join("\n");
}

export function normalizeClaudeUserVisibleErrorMessage(
  text: string | undefined,
  status: ProviderRuntimeTurnStatus,
): string | undefined {
  if (typeof text !== "string") {
    return undefined;
  }

  const sanitized = sanitizeClaudeDisplayText(text).trim();
  if (sanitized.length === 0) {
    return undefined;
  }

  if (sanitized === "User interrupted response.") {
    return status === "interrupted" ? "Claude runtime interrupted." : undefined;
  }

  if (/^[\]})"'`.,;:!?_-]+$/.test(sanitized)) {
    return status === "interrupted" ? "Claude runtime interrupted." : "Claude turn failed.";
  }

  return sanitized;
}

export function claudeApiErrorStatus(text: string): number | undefined {
  const status = Number(/\bAPI Error: (\d{3})\b/.exec(text)?.[1]);
  return status >= 100 && status <= 599 ? status : undefined;
}

export function claudeAssistantErrorMessage(error: SDKAssistantMessageError): string {
  switch (error) {
    case "authentication_failed":
      return "Claude is not authenticated. Run `claude auth login --claudeai`, then retry.";
    case "oauth_org_not_allowed":
      return "Claude authentication succeeded, but this organization does not allow Claude Code.";
    case "account_on_hold":
      return "The active Claude account is on hold. Resolve the account issue, then retry.";
    case "verification_required":
      return "Claude requires organization verification for this account. Complete it, then retry.";
    case "billing_error":
      return "Claude billing or subscription access failed. Check the active Claude account, then retry.";
    case "rate_limit":
      return "Claude rate limit reached. Wait briefly, then retry.";
    case "overloaded":
      return "Claude is temporarily overloaded. Retry in a moment.";
    case "invalid_request":
      return "Claude rejected the request as invalid.";
    case "model_not_found":
      return "The selected Claude model is unavailable for this account.";
    case "server_error":
      return "Claude returned a server error. Retry in a moment.";
    case "max_output_tokens":
      return "Claude reached the maximum output length before completing the turn.";
    case "unknown":
      return "Claude failed to complete the turn.";
    case "cloud_credential_error":
      return "Claude could not use the cloud provider credentials. Check or refresh them, then retry.";
  }
}

export function claudeAssistantErrorRequiresProcessRestart(error: ClaudeTurnErrorCode): boolean {
  return (
    error === "authentication_failed" ||
    error === "oauth_org_not_allowed" ||
    error === "account_on_hold" ||
    error === "verification_required" ||
    error === "billing_error" ||
    error === "cloud_credential_error"
  );
}

export function extractContentBlockText(block: unknown): string {
  if (!block || typeof block !== "object") {
    return "";
  }

  const candidate = block as { type?: unknown; text?: unknown };
  return candidate.type === "text" && typeof candidate.text === "string"
    ? sanitizeClaudeDisplayText(candidate.text)
    : "";
}

export function extractTextContent(value: unknown): string {
  if (typeof value === "string") {
    return sanitizeClaudeDisplayText(value);
  }

  if (Array.isArray(value)) {
    return value.map((entry) => extractTextContent(entry)).join("");
  }

  if (!value || typeof value !== "object") {
    return "";
  }

  const record = value as {
    text?: unknown;
    content?: unknown;
  };

  if (typeof record.text === "string") {
    return sanitizeClaudeDisplayText(record.text);
  }

  return extractTextContent(record.content);
}

export function extractExitPlanModePlan(value: unknown): string | undefined {
  if (!value || typeof value !== "object") {
    return undefined;
  }

  const record = value as {
    plan?: unknown;
  };
  return typeof record.plan === "string" && record.plan.trim().length > 0
    ? record.plan.trim()
    : undefined;
}

export function exitPlanCaptureKey(input: {
  readonly toolUseId?: string | undefined;
  readonly planMarkdown: string;
}): string {
  return input.toolUseId && input.toolUseId.length > 0
    ? `tool:${input.toolUseId}`
    : `plan:${input.planMarkdown}`;
}

export function tryParseCompleteJsonRecord(value: string): ParsedJsonRecord | undefined {
  if (!value.trimEnd().endsWith("}")) {
    return undefined;
  }
  try {
    const parsed = JSON.parse(value);
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
      return undefined;
    }
    return {
      value: parsed as Record<string, unknown>,
      serialized: JSON.stringify(parsed),
    };
  } catch {
    return undefined;
  }
}

export function toolInputFingerprint(input: Record<string, unknown>): string | undefined {
  try {
    return JSON.stringify(input);
  } catch {
    return undefined;
  }
}

export function toolResultStreamKind(
  itemType: CanonicalItemType,
): ClaudeToolResultStreamKind | undefined {
  switch (itemType) {
    case "command_execution":
      return "command_output";
    case "file_change":
      return "file_change_output";
    default:
      return undefined;
  }
}

export function toolResultBlocksFromUserMessage(message: SDKMessage): Array<{
  readonly toolUseId: string;
  readonly block: Record<string, unknown>;
  readonly text: string;
  readonly isError: boolean;
  readonly structuredResult: unknown;
}> {
  if (message.type !== "user") {
    return [];
  }

  const content = (message.message as { content?: unknown } | undefined)?.content;
  if (!Array.isArray(content)) {
    return [];
  }

  const blocks: Array<{
    readonly toolUseId: string;
    readonly block: Record<string, unknown>;
    readonly text: string;
    readonly isError: boolean;
    readonly structuredResult: unknown;
  }> = [];

  for (const entry of content) {
    if (!entry || typeof entry !== "object") {
      continue;
    }

    const block = entry as Record<string, unknown>;
    if (block.type !== "tool_result") {
      continue;
    }

    const toolUseId = typeof block.tool_use_id === "string" ? block.tool_use_id : undefined;
    if (!toolUseId) {
      continue;
    }

    blocks.push({
      toolUseId,
      block,
      text: extractTextContent(block.content),
      isError: block.is_error === true,
      structuredResult: message.tool_use_result,
    });
  }

  return blocks;
}

function toSessionError(
  threadId: ThreadId,
  cause: unknown,
): ProviderAdapterSessionNotFoundError | ProviderAdapterSessionClosedError | undefined {
  const normalized = toMessage(cause, "").toLowerCase();
  if (normalized.includes("unknown session") || normalized.includes("not found")) {
    return new ProviderAdapterSessionNotFoundError({
      provider: PROVIDER,
      threadId,
      cause,
    });
  }
  if (normalized.includes("closed")) {
    return new ProviderAdapterSessionClosedError({
      provider: PROVIDER,
      threadId,
      cause,
    });
  }
  return undefined;
}

export function toRequestError(
  threadId: ThreadId,
  method: string,
  cause: unknown,
): ProviderAdapterError {
  const sessionError = toSessionError(threadId, cause);
  if (sessionError) {
    return sessionError;
  }
  return new ProviderAdapterRequestError({
    provider: PROVIDER,
    method,
    detail: toMessage(cause, `${method} failed`),
    cause,
  });
}

function sdkMessageType(value: unknown): string | undefined {
  if (!value || typeof value !== "object") {
    return undefined;
  }
  const record = value as { type?: unknown };
  return typeof record.type === "string" ? record.type : undefined;
}

function sdkMessageSubtype(value: unknown): string | undefined {
  if (!value || typeof value !== "object") {
    return undefined;
  }
  const record = value as { subtype?: unknown };
  return typeof record.subtype === "string" ? record.subtype : undefined;
}

export function sdkNativeMethod(message: SDKMessage): string {
  const subtype = sdkMessageSubtype(message);
  if (subtype) {
    return `claude/${message.type}/${subtype}`;
  }

  if (message.type === "stream_event") {
    const streamType = sdkMessageType(message.event);
    if (streamType) {
      const deltaType =
        streamType === "content_block_delta"
          ? sdkMessageType((message.event as { delta?: unknown }).delta)
          : undefined;
      if (deltaType) {
        return `claude/${message.type}/${streamType}/${deltaType}`;
      }
      return `claude/${message.type}/${streamType}`;
    }
  }

  return `claude/${message.type}`;
}

export function sdkNativeItemId(message: SDKMessage): string | undefined {
  if (message.type === "assistant") {
    const maybeId = (message.message as { id?: unknown }).id;
    if (typeof maybeId === "string") {
      return maybeId;
    }
    return undefined;
  }

  if (message.type === "user") {
    return toolResultBlocksFromUserMessage(message)[0]?.toolUseId;
  }

  if (message.type === "stream_event") {
    const event = message.event as {
      type?: unknown;
      content_block?: { id?: unknown };
    };
    if (event.type === "content_block_start" && typeof event.content_block?.id === "string") {
      return event.content_block.id;
    }
  }

  return undefined;
}

// Heartbeat tool_progress ids are `<tool id>-heartbeat-<n>` with the tool as parent: it is that tool's own progress, not a child's.
export function claudeHeartbeatOwnToolUseId(
  message: Extract<SDKMessage, { type: "tool_progress" }>,
): string | undefined {
  const toolUseId = message.parent_tool_use_id;
  return typeof toolUseId === "string" &&
    toolUseId.length > 0 &&
    message.tool_use_id.startsWith(`${toolUseId}-heartbeat-`)
    ? toolUseId
    : undefined;
}

export function toolProgressToolUseId(
  message: Extract<SDKMessage, { type: "tool_progress" }>,
): string {
  return claudeHeartbeatOwnToolUseId(message) ?? message.tool_use_id;
}

export function parentToolUseId(message: SDKMessage): string | undefined {
  if (
    message.type !== "assistant" &&
    message.type !== "user" &&
    message.type !== "stream_event" &&
    message.type !== "tool_progress"
  ) {
    return undefined;
  }
  if (message.type === "tool_progress" && claudeHeartbeatOwnToolUseId(message) !== undefined) {
    return undefined;
  }
  return typeof message.parent_tool_use_id === "string" && message.parent_tool_use_id.length > 0
    ? message.parent_tool_use_id
    : undefined;
}

export function subagentRootContext(context: ClaudeSessionContext): ClaudeSessionContext {
  return context.subagentRoot ?? context;
}

// A resume (SendMessage to an existing agent) restarts the same task under a
// new tool use id; its traffic belongs to the original Task tool_use_id.
export function resolveSubagentToolUseId(context: ClaudeSessionContext, toolUseId: string): string {
  return subagentRootContext(context).subagentToolUseIdAliases.get(toolUseId) ?? toolUseId;
}

export function findInFlightTool(
  context: ClaudeSessionContext,
  toolUseId: string,
): ToolInFlight | undefined {
  for (const tool of context.inFlightTools.values()) {
    if (tool.itemId === toolUseId) {
      return tool;
    }
  }
  return undefined;
}

function isInFlightCollabTool(context: ClaudeSessionContext, toolUseId: string): boolean {
  return findInFlightTool(context, toolUseId)?.itemType === "collab_agent_tool_call";
}

function isRecognizedSubagentToolUseId(context: ClaudeSessionContext, toolUseId: string): boolean {
  if (context.subagentRuns.has(toolUseId) || context.settledSubagentToolUseIds.has(toolUseId)) {
    return true;
  }
  if (isInFlightCollabTool(context, toolUseId)) {
    return true;
  }
  for (const run of context.subagentRuns.values()) {
    if (isInFlightCollabTool(run.context, toolUseId)) {
      return true;
    }
  }
  return false;
}

// Matches Codex's 200-entry routing window; only inactive ownership is bounded, live runs and unfinished tasks keep their owners.
const CLAUDE_SUBAGENT_HISTORY_MAX_ENTRIES = 200;

export function pruneSubagentOwnershipHistory(root: ClaudeSessionContext): void {
  const liveTools = new Set<string>();
  for (const context of [
    root,
    ...Array.from(root.subagentRunHistory.values(), (run) => run.context),
  ]) {
    for (const tool of context.inFlightTools.values()) liveTools.add(tool.itemId);
  }
  const liveTask = (taskId: string) => !root.terminalTaskIds.has(taskId);
  const pinnedRuns = new Set(root.subagentRuns.keys());
  for (const [taskId, owner] of root.subagentTaskOwners) {
    if (liveTask(taskId)) pinnedRuns.add(owner);
  }
  for (const [taskId, toolId] of root.subagentToolUseIdByTaskId) {
    if (liveTask(taskId)) {
      liveTools.add(toolId);
      pinnedRuns.add(toolId);
    }
  }
  for (const toolId of liveTools) {
    const owner = root.subagentToolOwners.get(toolId);
    if (owner !== undefined) pinnedRuns.add(owner);
  }
  for (const toolId of pinnedRuns) {
    const owner = root.subagentRunHistory.get(toolId)?.ownerToolUseId;
    if (owner !== undefined) pinnedRuns.add(owner);
  }
  const trim = <Value>(map: Map<string, Value>, pinned: (key: string, value: Value) => boolean) => {
    let inactive = 0;
    for (const [key, value] of map) if (!pinned(key, value)) inactive += 1;
    for (const [key, value] of map) {
      if (inactive <= CLAUDE_SUBAGENT_HISTORY_MAX_ENTRIES) break;
      if (!pinned(key, value)) {
        map.delete(key);
        inactive -= 1;
      }
    }
  };
  trim(root.subagentRunHistory, (key) => pinnedRuns.has(key));
  trim(root.subagentToolOwners, (key) => liveTools.has(key));
  trim(root.subagentToolUseIdByTaskId, (key) => liveTask(key));
  trim(root.subagentTaskOwners, (key) => liveTask(key));
  trim(
    root.subagentToolUseIdAliases,
    (key, owner) => liveTools.has(key) || root.subagentRuns.has(owner),
  );
  trim(root.settledSubagentToolUseIds, (key) => pinnedRuns.has(key));
}

export function recognizedSubagentParentToolUseId(
  context: ClaudeSessionContext,
  message: SDKMessage,
): string | undefined {
  const rawToolUseId = parentToolUseId(message);
  if (!rawToolUseId) {
    return undefined;
  }
  const toolUseId = resolveSubagentToolUseId(context, rawToolUseId);
  return isRecognizedSubagentToolUseId(context, toolUseId) ? toolUseId : undefined;
}

export function subagentUserMessageText(message: SDKMessage): string | undefined {
  if (message.type !== "user") {
    return undefined;
  }
  const content = (message.message as { content?: unknown } | undefined)?.content;
  if (typeof content === "string") {
    return nonEmptyTrimmed(content);
  }
  if (!Array.isArray(content)) {
    return undefined;
  }
  const texts: string[] = [];
  for (const block of content) {
    const candidate = block as { type?: unknown; text?: unknown } | null;
    if (candidate?.type === "text" && typeof candidate.text === "string") {
      texts.push(candidate.text);
    }
  }
  return nonEmptyTrimmed(texts.join("\n\n"));
}

export function subagentLauncherContext(
  root: ClaudeSessionContext,
  run: ClaudeSubagentRun,
): ClaudeSessionContext {
  return (
    (run.ownerToolUseId !== undefined
      ? root.subagentRunHistory.get(run.ownerToolUseId)?.context
      : undefined) ?? root
  );
}

export function claudeTaskTurnStatus(
  status: "completed" | "failed" | "stopped",
): ProviderRuntimeTurnStatus {
  switch (status) {
    case "completed":
      return "completed";
    case "failed":
      return "failed";
    case "stopped":
      return "interrupted";
  }
}

export function runtimeSessionStateFromClaudeTaskStatus(
  status: string | undefined,
): RuntimeSessionState | undefined {
  switch (status) {
    case "pending":
      return "starting";
    case "running":
      return "running";
    case "paused":
      return "waiting";
    case "completed":
      return "ready";
    case "failed":
      return "error";
    case "killed":
      return "stopped";
    default:
      return undefined;
  }
}

export function subagentRunForTask(
  context: ClaudeSessionContext,
  toolUseId: string | undefined,
  taskId: string,
): ClaudeSubagentRun | undefined {
  const run = toolUseId
    ? context.subagentRuns.get(resolveSubagentToolUseId(context, toolUseId))
    : undefined;
  if (run) {
    run.taskId ??= taskId;
    return run;
  }
  for (const candidate of context.subagentRuns.values()) {
    if (candidate.taskId === taskId) {
      return candidate;
    }
  }
  return undefined;
}

export function pendingBelongsToSettlementScope(
  context: ClaudeSessionContext,
  pending: Pick<PendingApproval, "agentId" | "turnId">,
  scope: PendingInteractionSettlementScope,
): boolean {
  return (
    scope.type === "session" ||
    (pending.turnId === scope.turnId &&
      (pending.agentId === undefined || context.terminalTaskIds.has(pending.agentId)))
  );
}

export function requireSession(
  sessions: ReadonlyMap<ThreadId, ClaudeSessionContext>,
  threadId: ThreadId,
): Effect.Effect<ClaudeSessionContext, ProviderAdapterError> {
  const context = sessions.get(threadId);
  if (!context) {
    return Effect.fail(
      new ProviderAdapterSessionNotFoundError({
        provider: PROVIDER,
        threadId,
      }),
    );
  }
  if (context.stopped || context.session.status === "closed") {
    return Effect.fail(
      new ProviderAdapterSessionClosedError({
        provider: PROVIDER,
        threadId,
      }),
    );
  }
  return Effect.succeed(context);
}

export function awaitCancelledCompactionPublication(context: ClaudeSessionContext) {
  return context.pendingCompactionPublication
    ? Deferred.await(context.pendingCompactionPublication).pipe(
        Effect.raceFirst(Deferred.await(context.stoppedSignal)),
      )
    : Effect.void;
}

export const didResumeSession: NonNullable<ClaudeAdapterShape["didResumeSession"]> = (
  input,
  session,
) => {
  const requestedSessionId = readClaudeResumeState(input.resumeCursor)?.resume;
  return (
    requestedSessionId !== undefined &&
    readClaudeResumeState(session.resumeCursor)?.resume === requestedSessionId
  );
};
