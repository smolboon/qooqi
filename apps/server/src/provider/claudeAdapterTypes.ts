import type {
  AgentInfo,
  ModelInfo,
  Options as ClaudeQueryOptions,
  PermissionMode,
  PermissionUpdate,
  SDKAssistantMessageError,
  SDKControlGetContextUsageResponse,
  SDKMessage,
  SDKResultMessage,
  SDKUserMessage,
  SessionMessage,
  Settings,
  SlashCommand,
  SpawnOptions as ClaudeSpawnOptions,
} from "@anthropic-ai/claude-agent-sdk";
import type {
  ApprovalRequestId,
  CanonicalItemType,
  CanonicalRequestType,
  ClaudeApiEffort,
  ClaudeCacheObservation,
  ProviderApprovalDecision,
  ProviderInteractionMode,
  ProviderRuntimeEvent,
  ProviderRuntimeTurnStatus,
  ProviderSendTurnInput,
  ProviderSession,
  ProviderUserInputAnswers,
  RuntimeContentStreamKind,
  RuntimeTaskListItem,
  ThreadId,
  ThreadTokenUsageSnapshot,
  TurnId,
  UserInputQuestion,
} from "@qooqi/contracts";
import type { Deferred, Effect, Fiber, Queue } from "effect";

import type { AgentGatewaySessionLease } from "../agentGateway/sessionLease.ts";
import type { CLAUDE_LOGIN_EXPIRED_ERROR_CODE } from "./claudeAuthRefreshRetry.ts";
import type { makeClaudeBackgroundCompaction } from "./claudeBackgroundCompaction.ts";
import type { makeClaudeCompactionCopyStore } from "./claudeCompactionCopyStore.ts";
import type { CLAUDE_EDGE_BLOCKED_ERROR_CODE } from "./claudeEdgeBlock.ts";
import type { ClaudeMonitorEventCursor } from "./claudeMonitorEvents.ts";
import type { ClaudeOwnedProcess } from "./claudeOwnedProcess.ts";
import type { ClaudeRequestUsage } from "./claudeRequestUsage.ts";
import type { ClaudeResultUsageBaseline } from "./claudeResultUsage.ts";
import type { hasClaudeResumeTranscript } from "./claudeSessionStore.ts";
import type { ClaudeTrackedTask } from "./claudeTaskTracker.ts";
import type { ClaudeWorkflowRuntimeState } from "./claudeWorkflowRuntime.ts";
import type { ProviderAdapterProcessError } from "./Errors.ts";
import type { EventNdjsonLogger } from "./Layers/EventNdjsonLogger.ts";
import type { ClaudeAdapterShape } from "./Services/ClaudeAdapter.ts";
import type { teardownProviderProcessTree } from "./supervisedProcessTeardown.ts";
import type { UsageLimitWindows } from "./usageLimit.ts";

export type ClaudeToolResultStreamKind = Extract<
  RuntimeContentStreamKind,
  "command_output" | "file_change_output"
>;

export type PromptQueueItem =
  | {
      readonly type: "message";
      readonly message: SDKUserMessage;
    }
  | {
      readonly type: "terminate";
    };

/** Qooqi assistant message ids are not Claude message uuids, so the turn id is the only stable join. */
export interface ClaudeTurnBoundary {
  readonly turnId: string;
  readonly sessionId: string;
  readonly assistantUuid: string;
}

export interface ClaudeResumeState {
  readonly claudeCache?: ClaudeCacheObservation;
  readonly threadId?: ThreadId;
  readonly resume?: string;
  readonly resumeSessionAt?: string;
  // One-shot rewind point stamped after excising a safety-refused turn so the
  // replacement CLI resumes strictly at the last clean turn boundary.
  readonly exciseToAssistantUuid?: string;
  readonly turnBoundaries?: ReadonlyArray<ClaudeTurnBoundary>;
  readonly turnCount?: number;
  readonly trackedTasks?: ReadonlyArray<ClaudeTrackedTask>;
  readonly processedTokenTotal?: number;
  readonly tokenAccountingVersion?: 1;
}

export type ClaudeTurnErrorCode =
  | SDKAssistantMessageError
  | typeof CLAUDE_EDGE_BLOCKED_ERROR_CODE
  | typeof CLAUDE_LOGIN_EXPIRED_ERROR_CODE;

export interface ClaudeTurnState {
  readonly turnId: TurnId;
  readonly startedAt: string;
  readonly interactionMode: ProviderInteractionMode;
  readonly synthetic?: true;
  readonly compactionSelection?: ProviderSendTurnInput["modelSelection"];
  nativeCompactionObserved?: boolean;
  readonly explicitCompaction?: { readonly nativeSessionId: string; boundaryObserved: boolean };
  compactionInProgress?: boolean;
  readonly assistantTextBlocks: Map<number, AssistantTextBlockState>;
  readonly reasoningBlocks: Map<
    string,
    { itemId: string; text: string; completed: boolean; snapshotReceived?: boolean }
  >;
  reasoningMessageId?: string;
  lastAssistantUuid?: string;
  // Last known clean assistant UUID before this turn started; used to rewind
  // via `resumeSessionAt` when a safety refusal poisons the turn's native history.
  readonly cleanAssistantUuidBeforeTurn?: string;
  safetyRefused?: boolean;
  readonly assistantTextBlockOrder: Array<AssistantTextBlockState>;
  readonly capturedProposedPlanKeys: Set<string>;
  readonly sawFileChange: boolean;
  qooqiPlanTasks?: ReadonlyArray<RuntimeTaskListItem>;
  usageLimitWindows?: UsageLimitWindows;
  readonly assistantError?: {
    readonly code: ClaudeTurnErrorCode;
    readonly message: string;
    readonly httpStatus?: number;
  };
  readonly retriedLegs?: {
    readonly processedTokens: number;
    readonly cacheReadTokens: number;
    readonly lastResult: SDKResultMessage;
  };
  readonly edgeBlockRetryAttempts?: number;
  readonly authRefreshRetried?: true;
  nextSyntheticAssistantBlockIndex: number;
  // A turn spans many API messages, while snapshot backfill aligns by position within a single message.
  assistantMessageBlockBase: number;
}

export interface AssistantTextBlockState {
  readonly itemId: string;
  readonly blockIndex: number;
  emittedTextDelta: boolean;
  fallbackText: string;
  streamClosed: boolean;
  completionEmitted: boolean;
}

export interface PendingApproval {
  readonly requestType: CanonicalRequestType;
  readonly detail?: string;
  readonly suggestions?: ReadonlyArray<PermissionUpdate>;
  readonly decision: Deferred.Deferred<ProviderApprovalDecision>;
  readonly settled: Deferred.Deferred<ProviderApprovalDecision>;
  readonly turnId?: TurnId;
  readonly providerItemId?: string;
  readonly agentId?: string;
  settlementStarted: boolean;
}

export interface PendingUserInputResult {
  readonly answers: ProviderUserInputAnswers;
  readonly cancelled: boolean;
}

export interface PendingUserInput {
  readonly questions: ReadonlyArray<UserInputQuestion>;
  readonly result: Deferred.Deferred<PendingUserInputResult>;
  readonly settled: Deferred.Deferred<PendingUserInputResult>;
  readonly turnId?: TurnId;
  readonly providerItemId?: string;
  readonly agentId?: string;
  settlementStarted: boolean;
}

export interface ToolInFlight {
  readonly itemId: string;
  readonly itemType: CanonicalItemType;
  readonly toolName: string;
  readonly title: string;
  readonly detail?: string;
  readonly input: Record<string, unknown>;
  readonly partialInputJson: string;
  readonly lastEmittedInputFingerprint?: string;
}

export interface ClaudeSubagentRun {
  readonly toolUseId: string;
  taskId: string | undefined;
  readonly context: ClaudeSessionContext;
  readonly ownerToolUseId: string | undefined;
  background: boolean;
  launchTurnId: TurnId | undefined;
  launchTool: ToolInFlight | undefined;
  title: string | undefined;
  lastBrief: string | undefined;
  reportedModel: string | undefined;
}

export type ClaudeTokenUsageState = "current" | "skip-compaction-call" | "awaiting-fresh-assistant";

export interface ClaudeSessionContext {
  backgroundCompaction?: {
    selection?: ProviderSendTurnInput["modelSelection"];
    readonly job: ReturnType<typeof makeClaudeBackgroundCompaction>;
    readonly owner: ClaudeProcessOwner;
    readonly launch: Parameters<ClaudeAdapterShape["startSession"]>[0];
  };
  resultUsageBaseline?: ClaudeResultUsageBaseline;
  // Claude Code restores saved usage totals into the first result of a resumed process, so it is not one turn until a baseline exists.
  resultUsageMayIncludeResumedTotals?: boolean;
  readonly gatewaySessionLease?: AgentGatewaySessionLease;
  session: ProviderSession;
  readonly lifecycleGeneration?: string;
  readonly cacheProcessId: string;
  readonly promptQueue: Queue.Queue<PromptQueueItem>;
  readonly query: ClaudeQueryRuntime;
  readonly artifactsEnabled: boolean;
  initToolNames?: ReadonlySet<string>;
  readonly commandDiscoveryKey: string;
  readonly accountDiscoveryKey: string;
  readonly messageStream?: AsyncIterable<SDKMessage>;
  readonly processOwner: ClaudeProcessOwner;
  readonly stoppedSignal: Deferred.Deferred<void>;
  readonly pendingCompactionPreparations: Set<Deferred.Deferred<void>>;
  stopDeferred?: Deferred.Deferred<void, ProviderAdapterProcessError>;
  // Controls/attachment reads can yield before turnState is installed.
  pendingDispatches?: number;
  pendingCompactionPublication?: Deferred.Deferred<void>;
  streamFiber: Fiber.Fiber<void, Error> | undefined;
  readonly startedAt: string;
  readonly basePermissionMode: PermissionMode | undefined;
  // Only the spawn mode is provable: canUseTool is shadowed under bypassPermissions, so after any prompt the CLI's mode is opaque.
  readonly spawnPermissionMode: PermissionMode;
  firstTurnSpawnModeAuthoritative: boolean;
  lastInteractionMode: ProviderInteractionMode | undefined;
  currentApiModelId: string | undefined;
  resumeSessionId: string | undefined;
  readonly pendingApprovals: Map<ApprovalRequestId, PendingApproval>;
  approvalsAlwaysAllowedForSession: boolean;
  readonly pendingUserInputs: Map<ApprovalRequestId, PendingUserInput>;
  readonly resumedTurnCount?: number;
  // SDK message bodies are not retained: nothing reads them back and keeping them grew memory with every turn.
  readonly turns: Array<{ readonly id: TurnId }>;
  readonly inFlightTools: Map<number, ToolInFlight>;
  readonly trackedTasks: Map<string, ClaudeTrackedTask>;
  turnState: ClaudeTurnState | undefined;
  // Survives turnState clearing so a late terminal result still names its turn; an id-less turn.completed is dropped and strands the projection.
  lastTurnId: TurnId | undefined;
  lastCompletedTurnStatus: ProviderRuntimeTurnStatus | undefined;
  interruptRequestedTurnId: TurnId | undefined;
  pendingTurnRetry?:
    | {
        readonly turnId: TurnId;
        readonly steersWaitingForRefresh?: SDKUserMessage[];
        fiber?: Fiber.Fiber<void>;
      }
    | undefined;
  readonly credentialRefresh?: {
    readonly binaryPath: string;
    readonly env: NodeJS.ProcessEnv;
  };
  lastKnownContextWindow: number | undefined;
  currentAutoCompactWindow: number | undefined;
  currentAlwaysThinkingEnabled: boolean | undefined;
  currentEffort: ClaudeApiEffort | null;
  currentUltracode: boolean;
  currentFastMode: boolean;
  lastKnownAutoCompactThreshold: number | undefined;
  contextUsageControlEnabled: boolean;
  lastKnownTokenUsage: ThreadTokenUsageSnapshot | undefined;
  cacheObservation?: ClaudeCacheObservation | undefined;
  cacheRequestStartedAt?: { messageId: string; at: string };
  hasObservedCacheRequest?: boolean;
  tokenUsageState: ClaudeTokenUsageState;
  compactionMessageId: string | undefined;
  // Assistant snapshots report one API call; keep processed-token accounting apart from context size so compaction cannot reset the total.
  processedTokenTotal: number;
  processedTokenTurnBaseline: number;
  // A synthetic UI turn can close before its result, so every logical completion must advance this baseline.
  processedTokenResultBaseline: number;
  processedTokenBaselineKnown: boolean;
  readonly requestUsage: ClaudeRequestUsage;
  lastResultUuid: string | undefined;
  // currentFastMode is only what was requested; the account can still refuse it.
  lastFastModeSignature: string | undefined;
  lastAssistantUuid: string | undefined;
  exciseToAssistantUuid: string | undefined;
  turnBoundaries: Array<ClaudeTurnBoundary>;
  lastThreadStartedId: string | undefined;
  // Turn completion restores the selected model via setModel so the fallback cannot pin later turns.
  rerouteOriginalApiModelId: string | undefined;
  readonly emittedContextUsageWarnings: Set<string>;
  stopped: boolean;
  // De-dupe unknown SDK kinds so high-frequency telemetry like thinking_tokens cannot flood the timeline.
  readonly warnedUnhandledSdkKinds: Set<string>;
  readonly subagentRuns: Map<string, ClaudeSubagentRun>;
  readonly pendingSubagentSteers: Map<string, Array<string>>;
  readonly pendingSubagentStops: Set<string>;
  // Background patches never seed the set: they can race the aggregate snapshot and suppress its "Moved to background" notice.
  readonly knownBackgroundTaskIds: Set<string>;
  // Task messages can arrive after their turn ended and must stay attributed to it, not to whichever turn is active by then.
  readonly taskTurnIds: Map<string, TurnId>;
  readonly terminalTaskIds: Set<string>;
  // A foreground task cannot outlive its turn, but an aborted turn may never get a terminal task message; turn end publishes that evidence.
  readonly foregroundTasks: Map<string, string | undefined>;
  // The CLI reads a queued steer only when building its next request, so foreground Bash or a subagent would hold it for minutes.
  readonly pendingSteers: Map<string, TurnId>;
  readonly turnEndSettledTaskIds: Set<string>;
  // Late messages tagged with a settled task must not resurrect its run, or the synthetic child turn pins the strip row on "Running".
  readonly settledSubagentToolUseIds: Map<string, "completed" | "failed" | "stopped">;
  readonly subagentToolOwners: Map<string, string>;
  readonly subagentRunHistory: Map<string, ClaudeSubagentRun>;
  readonly subagentToolUseIdByTaskId: Map<string, string>;
  readonly subagentToolUseIdAliases: Map<string, string>;
  readonly subagentTaskOwners: Map<string, string>;
  // The SDK has no parent-task linkage, so agent tasks starting while exactly one workflow is live join it; concurrent ones stay ambiguous.
  readonly liveWorkflowTaskIds: Set<string>;
  readonly knownWorkflowTaskIds: Set<string>;
  readonly workflowTaskIdByMemberTaskId: Map<string, string>;
  readonly workflowRuntimePollers: Map<string, Fiber.Fiber<void>>;
  readonly workflowAgentLabels: Map<string, Array<string>>;
  // Kept so settle can backfill runtime-only fields (effort) into the final output-file snapshots.
  readonly workflowRuntimeStates: Map<string, ClaudeWorkflowRuntimeState>;
  readonly claudeConfigDir?: string;
  readonly monitorEventCursor?: ClaudeMonitorEventCursor;
  readonly subagentRefs?: {
    readonly providerThreadId: string;
    readonly providerParentThreadId: string;
  };
  readonly subagentRoot?: ClaudeSessionContext;
}

export interface ClaudeStopSessionOptions {
  readonly emitExitEvent?: boolean;
  // A terminal SDK message is handled on the stream fiber, so close the query instead of interrupting that fiber, which would abort teardown.
  readonly interruptStream?: boolean;
}

export interface ClaudeQueryRuntime extends AsyncIterable<SDKMessage> {
  readonly initializationResult?: () => Promise<unknown>;
  readonly interrupt: () => Promise<void>;
  readonly stopTask: (taskId: string) => Promise<void>;
  readonly backgroundTasks: (toolUseId?: string) => Promise<boolean>;
  readonly setModel: (model?: string) => Promise<void>;
  readonly setPermissionMode: (mode: PermissionMode) => Promise<void>;
  readonly setMaxThinkingTokens: (maxThinkingTokens: number | null) => Promise<void>;
  readonly applyFlagSettings: (settings: {
    [K in keyof Settings]?: Settings[K] | null;
  }) => Promise<void>;
  readonly getContextUsage: (options?: {
    readonly detail?: "summary" | "full";
  }) => Promise<SDKControlGetContextUsageResponse>;
  readonly supportedCommands: () => Promise<SlashCommand[]>;
  readonly supportedModels: () => Promise<ModelInfo[]>;
  readonly supportedAgents: () => Promise<AgentInfo[]>;
  readonly reconnectMcpServer?: (serverName: string) => Promise<void>;
  readonly close: () => void;
}

export interface ClaudeProcessOwner {
  process?: ClaudeOwnedProcess;
}

export interface ClaudeAdapterLiveOptions {
  readonly makeCompactionStore?: typeof makeClaudeCompactionCopyStore;
  readonly hasResumeTranscript?: typeof hasClaudeResumeTranscript;
  readonly createQuery?: (input: {
    readonly prompt: AsyncIterable<SDKUserMessage>;
    readonly options: ClaudeQueryOptions;
  }) => ClaudeQueryRuntime | Promise<ClaudeQueryRuntime>;
  readonly forkNativeSession?: (
    sessionId: string,
    options?: { readonly dir?: string; readonly upToMessageId?: string },
  ) => Promise<{ sessionId: string }>;
  readonly readNativeSessionMessages?: (
    sessionId: string,
    options?: { readonly dir?: string },
  ) => Promise<ReadonlyArray<SessionMessage>>;
  readonly nativeEventLogPath?: string;
  readonly nativeEventLogger?: EventNdjsonLogger;
  readonly workflowRuntimePollIntervalMs?: number;
  readonly edgeBlockRetryDelaysMs?: ReadonlyArray<number>;
  readonly refreshClaudeCredential?: (input: {
    readonly binaryPath: string;
    readonly env: NodeJS.ProcessEnv;
    readonly signal: AbortSignal;
  }) => Promise<void>;
  readonly spawnClaudeCodeProcess?: (options: ClaudeSpawnOptions) => ClaudeOwnedProcess;
  readonly teardownProcessTree?: typeof teardownProviderProcessTree;
  readonly readClaudeCliVersion?: (input: {
    readonly binaryPath: string;
    readonly cwd?: string;
    readonly env: NodeJS.ProcessEnv;
  }) => Promise<string | null>;
}

export type ClaudeAutoModeModelResolution =
  | { readonly status: "matched"; readonly model: ModelInfo }
  | { readonly status: "absent" }
  | { readonly status: "conflicting" };

export interface ClaudeModelRefusalFallback {
  readonly originalModel: string;
  readonly fallbackModel: string;
  readonly content?: string;
}

export interface ClaudeVcsStateChange {
  readonly kind?: string;
  readonly cwd?: string;
}

export interface ParsedJsonRecord {
  readonly value: Record<string, unknown>;
  readonly serialized: string;
}

export type PendingInteractionSettlementScope =
  | { readonly type: "session" }
  | { readonly type: "foregroundTurn"; readonly turnId: TurnId };

export interface ClaudePreflight {
  readonly claudeSdkEnv: NodeJS.ProcessEnv;
  readonly snapshotSupported: boolean;
}

export interface ClaudeChatLaunchRoute {
  readonly preflight: ClaudePreflight | undefined;
  readonly qooqiChatIdentity: boolean;
}

export type CreateClaudeQueryFn = (input: {
  readonly prompt: AsyncIterable<SDKUserMessage>;
  readonly options: ClaudeQueryOptions;
}) => Promise<ClaudeQueryRuntime>;

export type ForkNativeSessionFn = (
  sessionId: string,
  options?: { readonly dir?: string; readonly upToMessageId?: string },
) => Promise<{ sessionId: string }>;

export type ReadNativeSessionMessagesFn = (
  sessionId: string,
  options?: { readonly dir?: string },
) => Promise<ReadonlyArray<SessionMessage>>;

export type StopSessionInternalFn = (
  context: ClaudeSessionContext,
  options?: ClaudeStopSessionOptions,
) => Effect.Effect<void, ProviderAdapterProcessError>;

export type OfferClaudeRuntimeEventFn = (
  context: ClaudeSessionContext,
  event: ProviderRuntimeEvent,
) => Effect.Effect<void>;

export type LogClaudeNativeSdkMessageFn = (
  context: ClaudeSessionContext,
  message: SDKMessage,
) => Effect.Effect<void>;

export type EmitClaudeRuntimeErrorFn = (
  context: ClaudeSessionContext,
  message: string,
  cause?: unknown,
  errorCode?: string,
) => Effect.Effect<void>;

export type EmitClaudeRuntimeWarningFn = (
  context: ClaudeSessionContext,
  message: string,
  detail?: unknown,
) => Effect.Effect<void>;
