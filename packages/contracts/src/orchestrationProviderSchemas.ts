import { Effect, Schema, SchemaTransformation } from "effect";
import {
  AntigravityModelOptions,
  ClaudeModelOptions,
  CodexModelOptions,
  CursorModelOptions,
  DevinModelOptions,
  DroidModelOptions,
  GrokModelOptions,
  OpenCodeModelOptions,
  OmpModelOptions,
  PiModelOptions,
  DEFAULT_MODEL_BY_PROVIDER,
} from "./model";
import { ProviderInstanceId } from "./providerInstance";
import {
  NonNegativeInt,
  PositiveInt,
  ProcessEnvRecord,
  TrimmedNonEmptyString,
} from "./baseSchemas";

export const ProviderKind = Schema.Literals([
  "codex",
  "claudeAgent",
  "cursor",
  "antigravity",
  "grok",
  "droid",
  "opencode",
  "pi",
  "devin",
  "omp",
]);
export type ProviderKind = typeof ProviderKind.Type;

export const LEGACY_PROVIDER_MIGRATIONS: Readonly<Record<string, ProviderKind>> = {
  gemini: "antigravity",
  kilo: "opencode",
};

export const PersistedProviderKind = Schema.String.pipe(
  Schema.decodeTo(
    ProviderKind,
    SchemaTransformation.transform({
      decode: (provider) => (LEGACY_PROVIDER_MIGRATIONS[provider] ?? provider) as ProviderKind,
      encode: (provider: ProviderKind) => provider as string,
    }),
  ),
);
export const ProviderApprovalPolicy = Schema.Literals([
  "untrusted",
  "on-failure",
  "on-request",
  "never",
]);
export type ProviderApprovalPolicy = typeof ProviderApprovalPolicy.Type;
export const ProviderSandboxMode = Schema.Literals([
  "read-only",
  "workspace-write",
  "danger-full-access",
]);
export type ProviderSandboxMode = typeof ProviderSandboxMode.Type;

const ProviderInstanceIdForDriver = (_provider: ProviderKind) =>
  Schema.optional(ProviderInstanceId);

const isProviderKindValue = Schema.is(ProviderKind);

function inferProviderFromInstanceId(instanceId: string): ProviderKind | undefined {
  if (isProviderKindValue(instanceId)) {
    return instanceId;
  }

  const lowerInstanceId = instanceId.toLowerCase();
  if (lowerInstanceId.startsWith("claude")) {
    return "claudeAgent";
  }
  if (lowerInstanceId.startsWith("codex")) {
    return "codex";
  }
  if (lowerInstanceId.startsWith("cursor")) {
    return "cursor";
  }
  if (lowerInstanceId.startsWith("antigravity") || lowerInstanceId.startsWith("gemini")) {
    return "antigravity";
  }
  if (lowerInstanceId.startsWith("grok")) {
    return "grok";
  }
  if (lowerInstanceId.startsWith("droid")) {
    return "droid";
  }
  if (lowerInstanceId.startsWith("kilo")) {
    return "opencode";
  }
  if (lowerInstanceId.startsWith("opencode") || lowerInstanceId.startsWith("open_code")) {
    return "opencode";
  }
  if (lowerInstanceId.startsWith("omp")) {
    return "omp";
  }
  if (lowerInstanceId.startsWith("pi")) {
    return "pi";
  }
  if (lowerInstanceId.startsWith("devin")) {
    return "devin";
  }
  return undefined;
}

function inferProviderFromModel(model: string): ProviderKind {
  const lowerModel = model.toLowerCase();
  if (
    lowerModel.includes("claude") ||
    lowerModel.includes("sonnet") ||
    lowerModel.includes("opus") ||
    lowerModel.includes("haiku")
  ) {
    return "claudeAgent";
  }
  if (lowerModel.includes("gemini")) {
    return "antigravity";
  }
  if (lowerModel.includes("grok")) {
    return "grok";
  }
  if (lowerModel.includes("devin")) {
    return "devin";
  }
  if (lowerModel.includes("opencode") || lowerModel.includes("open_code")) {
    return "opencode";
  }
  if (lowerModel.includes("kilo")) {
    return "opencode";
  }
  if (lowerModel.includes("cursor")) {
    return "cursor";
  }
  if (lowerModel.startsWith("pi/") || lowerModel.includes("/pi/")) {
    return "pi";
  }
  return "codex";
}

function inferProviderForModelSelection(input: {
  readonly provider?: unknown;
  readonly instanceId?: unknown;
  readonly model?: unknown;
}): ProviderKind | undefined {
  if (isProviderKindValue(input.provider)) {
    return input.provider;
  }
  if (typeof input.provider === "string") {
    const migrated = LEGACY_PROVIDER_MIGRATIONS[input.provider];
    if (migrated) {
      return migrated;
    }
  }
  if (typeof input.instanceId === "string") {
    const provider = inferProviderFromInstanceId(input.instanceId);
    if (provider) {
      return provider;
    }
  }
  return typeof input.model === "string" ? inferProviderFromModel(input.model) : undefined;
}

function defaultModelForProvider(provider: ProviderKind): string {
  if (provider === "omp") return "";
  return provider === "pi" ? "openai/gpt-5.5" : DEFAULT_MODEL_BY_PROVIDER[provider];
}

export const CodexModelSelection = Schema.Struct({
  provider: Schema.Literal("codex"),
  instanceId: ProviderInstanceIdForDriver("codex"),
  model: TrimmedNonEmptyString,
  options: Schema.optional(CodexModelOptions),
});
export type CodexModelSelection = typeof CodexModelSelection.Type;

export const ClaudeModelSelection = Schema.Struct({
  provider: Schema.Literal("claudeAgent"),
  instanceId: ProviderInstanceIdForDriver("claudeAgent"),
  model: TrimmedNonEmptyString,
  options: Schema.optional(ClaudeModelOptions),
  supportsAutoMode: Schema.optional(Schema.Boolean),
});
export type ClaudeModelSelection = typeof ClaudeModelSelection.Type;

export const CursorModelSelection = Schema.Struct({
  provider: Schema.Literal("cursor"),
  instanceId: ProviderInstanceIdForDriver("cursor"),
  model: TrimmedNonEmptyString,
  options: Schema.optional(CursorModelOptions),
});
export type CursorModelSelection = typeof CursorModelSelection.Type;

export const AntigravityModelSelection = Schema.Struct({
  provider: Schema.Literal("antigravity"),
  instanceId: ProviderInstanceIdForDriver("antigravity"),
  model: TrimmedNonEmptyString,
  options: Schema.optional(AntigravityModelOptions),
});
export type AntigravityModelSelection = typeof AntigravityModelSelection.Type;

export const GrokModelSelection = Schema.Struct({
  provider: Schema.Literal("grok"),
  instanceId: ProviderInstanceIdForDriver("grok"),
  model: TrimmedNonEmptyString,
  options: Schema.optional(GrokModelOptions),
});
export type GrokModelSelection = typeof GrokModelSelection.Type;

export const DroidModelSelection = Schema.Struct({
  provider: Schema.Literal("droid"),
  instanceId: ProviderInstanceIdForDriver("droid"),
  model: TrimmedNonEmptyString,
  options: Schema.optional(DroidModelOptions),
});
export type DroidModelSelection = typeof DroidModelSelection.Type;

export const OpenCodeModelSelection = Schema.Struct({
  provider: Schema.Literal("opencode"),
  instanceId: ProviderInstanceIdForDriver("opencode"),
  model: TrimmedNonEmptyString,
  options: Schema.optional(OpenCodeModelOptions),
});
export type OpenCodeModelSelection = typeof OpenCodeModelSelection.Type;

export const PiModelSelection = Schema.Struct({
  provider: Schema.Literal("pi"),
  instanceId: ProviderInstanceIdForDriver("pi"),
  model: TrimmedNonEmptyString,
  options: Schema.optional(PiModelOptions),
});
export type PiModelSelection = typeof PiModelSelection.Type;
export const OmpModelSelection = Schema.Struct({
  provider: Schema.Literal("omp"),
  instanceId: ProviderInstanceIdForDriver("omp"),
  model: TrimmedNonEmptyString,
  options: Schema.optional(OmpModelOptions),
});
export type OmpModelSelection = typeof OmpModelSelection.Type;

export const DevinModelSelection = Schema.Struct({
  provider: Schema.Literal("devin"),
  instanceId: ProviderInstanceIdForDriver("devin"),
  model: TrimmedNonEmptyString,
  options: Schema.optional(DevinModelOptions),
});
export type DevinModelSelection = typeof DevinModelSelection.Type;

const ModelSelectionByProvider = Schema.Union([
  CodexModelSelection,
  ClaudeModelSelection,
  CursorModelSelection,
  DevinModelSelection,
  AntigravityModelSelection,
  GrokModelSelection,
  DroidModelSelection,
  OpenCodeModelSelection,
  PiModelSelection,
  OmpModelSelection,
]);

const ModelSelectionJsonValue: Schema.Codec<unknown, unknown> = Schema.Json.pipe(
  Schema.decodeTo(
    Schema.Unknown,
    SchemaTransformation.transform({
      decode: (value): unknown => value,
      encode: (value): Schema.Json => value as Schema.Json,
    }),
  ),
);

const ModelSelectionSource = Schema.Struct({
  provider: Schema.optional(ModelSelectionJsonValue),
  instanceId: Schema.optional(ModelSelectionJsonValue),
  model: Schema.optional(ModelSelectionJsonValue),
  options: Schema.optional(ModelSelectionJsonValue),
  supportsAutoMode: Schema.optional(ModelSelectionJsonValue),
});

export const ModelSelection: Schema.Codec<typeof ModelSelectionByProvider.Type, unknown> =
  ModelSelectionSource.pipe(
    Schema.decodeTo(
      ModelSelectionByProvider,
      SchemaTransformation.transformOrFail({
        decode: (raw) => {
          const provider = inferProviderForModelSelection(raw) ?? "codex";
          const model =
            typeof raw.model === "string" && raw.model.trim().length > 0
              ? raw.model
              : defaultModelForProvider(provider);
          const instanceId =
            typeof raw.instanceId === "string" && raw.instanceId.trim().length > 0
              ? raw.instanceId.trim()
              : provider;
          const base: Record<string, unknown> = {
            provider,
            instanceId,
            model,
          };
          if (raw.options !== undefined && raw.options !== null) {
            base.options = raw.options;
          }
          if (raw.supportsAutoMode !== undefined && raw.supportsAutoMode !== null) {
            base.supportsAutoMode = raw.supportsAutoMode;
          }
          return Effect.succeed(base as typeof ModelSelectionByProvider.Encoded);
        },
        encode: (value) => Effect.succeed(value as typeof ModelSelectionSource.Encoded),
      }),
    ),
  );
export type ModelSelection = typeof ModelSelection.Type;

export const CodexProviderStartOptions = Schema.Struct({
  binaryPath: Schema.optional(TrimmedNonEmptyString),
  homePath: Schema.optional(TrimmedNonEmptyString),
  shadowHomePath: Schema.optional(TrimmedNonEmptyString),
  accountId: Schema.optional(TrimmedNonEmptyString),
  environment: Schema.optional(ProcessEnvRecord),
});

export const ClaudeProviderStartOptions = Schema.Struct({
  binaryPath: Schema.optional(TrimmedNonEmptyString),
  homePath: Schema.optional(TrimmedNonEmptyString),
  permissionMode: Schema.optional(TrimmedNonEmptyString),
  maxThinkingTokens: Schema.optional(NonNegativeInt),
  enableArtifacts: Schema.optional(Schema.Boolean),
  environment: Schema.optional(ProcessEnvRecord),
});

export const AntigravityProviderStartOptions = Schema.Struct({
  binaryPath: Schema.optional(TrimmedNonEmptyString),
  environment: Schema.optional(ProcessEnvRecord),
});

export const CursorProviderStartOptions = Schema.Struct({
  binaryPath: Schema.optional(TrimmedNonEmptyString),
  apiEndpoint: Schema.optional(TrimmedNonEmptyString),
  environment: Schema.optional(ProcessEnvRecord),
});

export const GrokProviderStartOptions = Schema.Struct({
  binaryPath: Schema.optional(TrimmedNonEmptyString),
  environment: Schema.optional(ProcessEnvRecord),
});

export const DroidProviderStartOptions = Schema.Struct({
  binaryPath: Schema.optional(TrimmedNonEmptyString),
  environment: Schema.optional(ProcessEnvRecord),
});

export const OpenCodeProviderStartOptions = Schema.Struct({
  binaryPath: Schema.optional(TrimmedNonEmptyString),
  serverUrl: Schema.optional(TrimmedNonEmptyString),
  serverPassword: Schema.optional(TrimmedNonEmptyString),
  experimentalWebSockets: Schema.optional(Schema.Boolean),
  environment: Schema.optional(ProcessEnvRecord),
});

export const PiProviderStartOptions = Schema.Struct({
  binaryPath: Schema.optional(TrimmedNonEmptyString),
  agentDir: Schema.optional(TrimmedNonEmptyString),
  environment: Schema.optional(ProcessEnvRecord),
});
export const OmpProviderStartOptions = Schema.Struct({
  binaryPath: Schema.optional(TrimmedNonEmptyString),
  agentDir: Schema.optional(TrimmedNonEmptyString),
  environment: Schema.optional(ProcessEnvRecord),
});

export const DevinProviderStartOptions = Schema.Struct({
  binaryPath: Schema.optional(TrimmedNonEmptyString),
  environment: Schema.optional(ProcessEnvRecord),
});

export const ProviderStartOptions = Schema.Struct({
  codex: Schema.optional(CodexProviderStartOptions),
  claudeAgent: Schema.optional(ClaudeProviderStartOptions),
  cursor: Schema.optional(CursorProviderStartOptions),
  devin: Schema.optional(DevinProviderStartOptions),
  antigravity: Schema.optional(AntigravityProviderStartOptions),
  grok: Schema.optional(GrokProviderStartOptions),
  droid: Schema.optional(DroidProviderStartOptions),
  opencode: Schema.optional(OpenCodeProviderStartOptions),
  pi: Schema.optional(PiProviderStartOptions),
  omp: Schema.optional(OmpProviderStartOptions),
});
export type ProviderStartOptions = typeof ProviderStartOptions.Type;

export const RuntimeMode = Schema.Literals(["approval-required", "auto", "full-access"]);
export type RuntimeMode = typeof RuntimeMode.Type;
export const DEFAULT_RUNTIME_MODE: RuntimeMode = "full-access";
export const ProviderInteractionMode = Schema.Literals(["default", "plan", "debug"]);
export type ProviderInteractionMode = typeof ProviderInteractionMode.Type;
export const DEFAULT_PROVIDER_INTERACTION_MODE: ProviderInteractionMode = "default";

export const ThreadSidechatContext = Schema.Struct({
  kind: Schema.Literal("github-item"),
  // Same literals as `GitHubInboxItemKind`; importing it here would create a module cycle.
  itemKind: Schema.Literals(["pullRequest", "issue"]),
  repository: TrimmedNonEmptyString,
  number: PositiveInt,
  url: TrimmedNonEmptyString,
});
export type ThreadSidechatContext = typeof ThreadSidechatContext.Type;

export const ProviderRequestKind = Schema.Literals([
  "command",
  "file-read",
  "file-change",
  "permissions",
  "tool",
]);
export type ProviderRequestKind = typeof ProviderRequestKind.Type;
export const AssistantDeliveryMode = Schema.Literals(["buffered", "streaming"]);
export type AssistantDeliveryMode = typeof AssistantDeliveryMode.Type;
export const TurnDispatchMode = Schema.Literals(["queue", "steer"]);
export type TurnDispatchMode = typeof TurnDispatchMode.Type;
export const DEFAULT_TURN_DISPATCH_MODE: TurnDispatchMode = "queue";
export const MessageDispatchOrigin = Schema.Literals(["user", "automation", "agent"]);
export type MessageDispatchOrigin = typeof MessageDispatchOrigin.Type;
export const ThreadCreationSource = Schema.Literals([
  "qooqi_mcp",
  "external_mcp",
  "provider_native",
  "automation_run",
]);
export type ThreadCreationSource = typeof ThreadCreationSource.Type;
export const ProviderReviewTarget = Schema.Union([
  Schema.Struct({
    type: Schema.Literal("uncommittedChanges"),
  }),
  Schema.Struct({
    type: Schema.Literal("baseBranch"),
    branch: TrimmedNonEmptyString,
  }),
]);
export type ProviderReviewTarget = typeof ProviderReviewTarget.Type;
export const ProviderApprovalDecision = Schema.Literals([
  "accept",
  "acceptForSession",
  "decline",
  "cancel",
]);
export type ProviderApprovalDecision = typeof ProviderApprovalDecision.Type;
export const ProviderUserInputAnswer = Schema.NullOr(
  Schema.Union([Schema.String, Schema.Array(Schema.String)]),
);
export type ProviderUserInputAnswer = typeof ProviderUserInputAnswer.Type;
export const ProviderUserInputAnswers = Schema.Record(Schema.String, ProviderUserInputAnswer);
export type ProviderUserInputAnswers = typeof ProviderUserInputAnswers.Type;
export const ThreadHandoffBootstrapStatus = Schema.Literals(["pending", "completed"]);
export type ThreadHandoffBootstrapStatus = typeof ThreadHandoffBootstrapStatus.Type;
export const ThreadEnvironmentMode = Schema.Literals(["local", "worktree"]);
export type ThreadEnvironmentMode = typeof ThreadEnvironmentMode.Type;

export const OrchestrationMessageSource = Schema.Literals([
  "native",
  "async-user-input",
  "handoff-import",
  "fork-import",
]);
export type OrchestrationMessageSource = typeof OrchestrationMessageSource.Type;
