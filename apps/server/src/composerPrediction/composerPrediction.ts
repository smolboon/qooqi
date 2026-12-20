// FILE: composerPrediction.ts
// Purpose: The pure decisions and warm-session fast-path resolution behind composer
//          predictions: which turn may be predicted, which conversation text the model
//          reads, which provider instance, model, and effort generate it, and how
//          native/warm-session predictions fall back cleanly to the cold prediction path.
// Layer: Server domain logic
// Exports: resolveComposerPredictionTurnBlocker, isComposerPredictionTurnCurrent,
//          redactComposerPredictionSecrets, buildComposerPredictionConversation,
//          resolveComposerPredictionRouting, lowestSupportedEffort,
//          resolveComposerPredictionHedgeDelayMs, resolveWarmCachedComposerPrediction,
//          resolveWarmSessionSamplerPrediction, resolveComposerPredictionWithFastPath

import {
  DEFAULT_GIT_TEXT_GENERATION_MODEL,
  type GitTextGenerationProvider,
  type MessageId,
  type ModelSelection,
  type OrchestrationMessage,
  type OrchestrationThreadShell,
  type ProviderKind,
  type ServerSettings,
  type ThreadId,
  type TurnId,
} from "@qooqi/contracts";
import { getModelCapabilities } from "@qooqi/shared/model";
import {
  providerStartOptionsFromInstance,
  resolveModelSelectionInstanceId,
  resolveProviderInstance,
} from "@qooqi/shared/providerInstances";
import { Cause, Duration, Effect, Option } from "effect";

import {
  COMPOSER_PREDICTION_CONTEXT_BUDGET,
  isStandaloneGreeting,
} from "../git/textGenerationShared.ts";
import {
  hasDedicatedTextGenerationProvider,
  resolveTextGenerationInputForSelection,
  type TextGenerationProviderInput,
} from "../git/textGenerationSelection.ts";
import {
  COMPOSER_PREDICTION_REDACTED_VALUE,
  defaultHotSessionPredictionCache,
  getHotSessionPredictionSampler,
  redactComposerPredictionSecrets,
  type HotSessionPredictionCache,
  type HotSessionPredictionSampler,
} from "./hotSessionPredictions.ts";

export { COMPOSER_PREDICTION_REDACTED_VALUE, redactComposerPredictionSecrets };

type ComposerPredictionThread = Pick<
  OrchestrationThreadShell,
  "archivedAt" | "latestTurn" | "session" | "hasPendingApprovals" | "hasPendingUserInput"
>;

/** Why a turn cannot be predicted right now; a content-free code for logs. */
export type ComposerPredictionTurnBlocker =
  | "thread-missing"
  | "thread-archived"
  | "turn-not-latest"
  | "turn-incomplete"
  | "session-busy"
  | "pending-approval"
  | "pending-user-input";

/**
 * Null while `expectedTurnId` is still the thread's latest turn, that turn completed with a
 * final assistant reply, and nothing is running or waiting on the user; otherwise the first
 * reason it is not. Checked before and again after generation.
 */
export function resolveComposerPredictionTurnBlocker(
  thread: ComposerPredictionThread | undefined,
  expectedTurnId: TurnId,
): ComposerPredictionTurnBlocker | null {
  if (!thread) return "thread-missing";
  if (thread.archivedAt != null) return "thread-archived";
  const turn = thread.latestTurn;
  if (!turn || turn.turnId !== expectedTurnId) return "turn-not-latest";
  if (turn.state !== "completed" || turn.completedAt === null || turn.assistantMessageId === null) {
    return "turn-incomplete";
  }
  const sessionStatus = thread.session?.status;
  if (sessionStatus === "running" || sessionStatus === "starting") return "session-busy";
  if (thread.hasPendingApprovals === true) return "pending-approval";
  if (thread.hasPendingUserInput === true) return "pending-user-input";
  return null;
}

/** True when {@link resolveComposerPredictionTurnBlocker} finds nothing in the way. */
export function isComposerPredictionTurnCurrent(
  thread: ComposerPredictionThread | undefined,
  expectedTurnId: TurnId,
): boolean {
  return resolveComposerPredictionTurnBlocker(thread, expectedTurnId) === null;
}

type ComposerPredictionMessage = Pick<
  OrchestrationMessage,
  "id" | "role" | "text" | "streaming" | "attachments"
>;

interface ComposerPredictionExchange {
  readonly requests: string[];
  reply: string | null;
}

const OMITTED_MARKER = "[...]";
const USER_LABEL = "User: ";
const ASSISTANT_LABEL = "Assistant: ";
const MESSAGE_SEPARATOR = "\n\n";
const TRIVIAL_GREETING_MAX_REPLY_CHARS = 200;

function isTrivialGreetingOnlyExchange(
  exchanges: ReadonlyArray<ComposerPredictionExchange>,
): boolean {
  if (exchanges.length !== 1) return false;
  const only = exchanges[0];
  if (!only || only.requests.length !== 1 || only.reply === null) return false;
  return (
    isStandaloneGreeting(only.requests[0] ?? "") &&
    only.reply.length < TRIVIAL_GREETING_MAX_REPLY_CHARS &&
    !only.reply.includes("```")
  );
}

function keepTail(text: string, maxChars: number): string {
  if (text.length <= maxChars) return text;
  const tailLength = Math.max(0, maxChars - OMITTED_MARKER.length - 1);
  return `${OMITTED_MARKER}\n${text.slice(text.length - tailLength)}`;
}

function keepHeadAndTail(text: string, maxChars: number): string {
  if (text.length <= maxChars) return text;
  const available = Math.max(0, maxChars - OMITTED_MARKER.length - 2);
  const headLength = Math.ceil(available / 2);
  const tailLength = available - headLength;
  return `${text.slice(0, headLength)}\n${OMITTED_MARKER}\n${text.slice(text.length - tailLength)}`;
}

function joinedLength(lines: ReadonlyArray<string>): number {
  return lines.reduce(
    (total, line, index) => total + line.length + (index > 0 ? MESSAGE_SEPARATOR.length : 0),
    0,
  );
}

/**
 * The transcript a prediction reads: visible user and assistant text only (no
 * tool output, attachments, or activities) from the newest exchanges, oldest
 * first. The latest request and the final reply always come first in the
 * budget; older exchanges are dropped whole, and an oversized final reply keeps
 * its end. Returns null when the final reply is missing, empty, or streaming, or
 * when the user already wrote after it.
 */
export function buildComposerPredictionConversation(input: {
  readonly messages: ReadonlyArray<ComposerPredictionMessage>;
  readonly finalReplyMessageId: MessageId;
}): string | null {
  const budget = COMPOSER_PREDICTION_CONTEXT_BUDGET;
  const finalIndex = input.messages.findIndex(
    (message) => message.id === input.finalReplyMessageId,
  );
  const finalReply = finalIndex >= 0 ? input.messages[finalIndex] : undefined;
  if (
    !finalReply ||
    finalReply.role !== "assistant" ||
    finalReply.streaming ||
    finalReply.text.trim().length === 0
  ) {
    return null;
  }
  for (let index = finalIndex + 1; index < input.messages.length; index += 1) {
    if (input.messages[index]!.role === "user") {
      return null;
    }
  }

  const exchanges: ComposerPredictionExchange[] = [];
  let hasAnyAttachment = false;
  for (let index = 0; index <= finalIndex; index += 1) {
    const message = input.messages[index]!;
    if (!hasAnyAttachment && message.attachments?.length) {
      hasAnyAttachment = true;
    }
    const rawText = message.text.trim();
    if (message.streaming || rawText.length === 0) continue;
    const text = redactComposerPredictionSecrets(rawText);
    const current = exchanges.at(-1);
    if (message.role === "user") {
      if (current && current.reply === null) current.requests.push(text);
      else exchanges.push({ requests: [text], reply: null });
    } else if (message.role === "assistant" && current) {
      // The last assistant message of an exchange is the reply that closed it.
      current.reply = text;
    }
  }
  const latest = exchanges.at(-1);
  if (!latest || latest.reply === null) return null;
  // An attachment can make a short greeting a substantive request. Keep
  // its follow-up eligible without adding attachment metadata to the prompt.
  if (isTrivialGreetingOnlyExchange(exchanges) && !hasAnyAttachment) {
    return null;
  }

  // The latest request (newest message first) gets its own share of the budget.
  const reversedRequestLines: string[] = [];
  let requestJoinedChars = 0;
  for (let index = latest.requests.length - 1; index >= 0; index -= 1) {
    const request = latest.requests[index]!;
    const line =
      reversedRequestLines.length === 0
        ? `${USER_LABEL}${keepHeadAndTail(request, budget.maxLatestRequestChars - USER_LABEL.length)}`
        : `${USER_LABEL}${request}`;
    const nextChars =
      requestJoinedChars +
      line.length +
      (reversedRequestLines.length > 0 ? MESSAGE_SEPARATOR.length : 0);
    if (nextChars > budget.maxLatestRequestChars) break;
    reversedRequestLines.push(line);
    requestJoinedChars = nextChars;
  }
  reversedRequestLines.reverse();
  const replyBudget =
    budget.maxChars - requestJoinedChars - MESSAGE_SEPARATOR.length - ASSISTANT_LABEL.length;
  const replyLine = `${ASSISTANT_LABEL}${keepTail(latest.reply, replyBudget)}`;
  const latestLines = [...reversedRequestLines, replyLine];

  // Older exchanges fill what is left, newest first, and only whole.
  const olderBlocksReversed: string[][] = [];
  let used =
    requestJoinedChars +
    (reversedRequestLines.length > 0 ? MESSAGE_SEPARATOR.length : 0) +
    replyLine.length;
  const earliestExchangeIndex = Math.max(0, exchanges.length - budget.maxExchanges);
  for (let index = exchanges.length - 2; index >= earliestExchangeIndex; index -= 1) {
    const exchange = exchanges[index]!;
    const lines = [
      ...exchange.requests.map((request) => `${USER_LABEL}${request}`),
      ...(exchange.reply === null ? [] : [`${ASSISTANT_LABEL}${exchange.reply}`]),
    ];
    const nextUsed = used + joinedLength(lines) + MESSAGE_SEPARATOR.length;
    if (nextUsed > budget.maxChars) break;
    olderBlocksReversed.push(lines);
    used = nextUsed;
  }
  const outputLines: string[] = [];
  for (let index = olderBlocksReversed.length - 1; index >= 0; index -= 1) {
    outputLines.push(...olderBlocksReversed[index]!);
  }
  outputLines.push(...latestLines);
  return outputLines.join(MESSAGE_SEPARATOR);
}

/** Option key each dedicated text-generation provider reads its effort from. */
const EFFORT_OPTION_KEY: Readonly<Record<GitTextGenerationProvider, string>> = {
  claudeAgent: "effort",
  codex: "reasoningEffort",
  cursor: "reasoningEffort",
  droid: "reasoningEffort",
  opencode: "variant",
};

/** Ladder order across providers; a level outside it ranks after every known one. */
const EFFORT_ORDER = ["none", "off", "minimal", "low", "medium", "high", "xhigh", "max", "ultra"];

/**
 * The least effort the model's capability data lists, ignoring prompt-prefix and
 * provider-setting modes. Null when the catalog lists no effort for the model.
 */
export function lowestSupportedEffort(provider: ProviderKind, model: string): string | null {
  const capabilities = getModelCapabilities(provider, model);
  const levels = (
    provider === "opencode"
      ? (capabilities.variantOptions ?? [])
      : capabilities.reasoningEffortLevels.filter(
          (level) => level.controlSource === undefined || level.controlSource === "api-effort",
        )
  ).map((level, index) => {
    const rank = EFFORT_ORDER.indexOf(level.value);
    return { value: level.value, rank: rank >= 0 ? rank : EFFORT_ORDER.length + index };
  });
  if (levels.length === 0) return null;
  return levels.reduce((lowest, level) => (level.rank < lowest.rank ? level : lowest)).value;
}

function withLowestEffort(selection: ModelSelection, provider: GitTextGenerationProvider) {
  const lowest = lowestSupportedEffort(provider, selection.model);
  // Without catalog data the chat keeps its own effort rather than an invented one.
  if (lowest === null) return selection;
  const key = EFFORT_OPTION_KEY[provider];
  const options: unknown = selection.options;
  // Options travel either as a record or as a list of `{ id, value }` selections.
  if (Array.isArray(options)) {
    return {
      ...selection,
      options: [
        ...options.filter((option: { readonly id?: unknown }) => option?.id !== key),
        { id: key, value: lowest },
      ],
    } as ModelSelection;
  }
  return {
    ...selection,
    options: { ...(options as Record<string, unknown> | undefined), [key]: lowest },
  } as ModelSelection;
}

/** Earliest a second attempt may start, once a route has shown how fast it usually is. */
export const COMPOSER_PREDICTION_MIN_HEDGE_DELAY_MS = 6_000;
/** Second-attempt delay for a route that has not completed a generation yet. */
export const COMPOSER_PREDICTION_DEFAULT_HEDGE_DELAY_MS = 10_000;

/**
 * When a still-running generation should be raced by a second attempt: after twice the
 * route's usual time (never sooner than the minimum), or after the default when the route
 * has no history. Null when a second attempt could not finish inside the timeout anyway,
 * which is the case for a route that is slow by nature.
 */
export function resolveComposerPredictionHedgeDelayMs(input: {
  readonly recentDurationsMs: ReadonlyArray<number>;
  readonly timeoutMs: number;
}): number | null {
  if (input.recentDurationsMs.length === 0) return COMPOSER_PREDICTION_DEFAULT_HEDGE_DELAY_MS;
  const sorted = input.recentDurationsMs.toSorted((left, right) => left - right);
  const median = sorted[Math.floor(sorted.length / 2)] ?? 0;
  const delayMs = Math.max(COMPOSER_PREDICTION_MIN_HEDGE_DELAY_MS, median * 2);
  return delayMs + median <= input.timeoutMs ? delayMs : null;
}

export type ComposerPredictionRouting = TextGenerationProviderInput & {
  readonly source: "git-writing-model" | "prediction-model" | "chat-model";
};

/**
 * Smaller model a provider predicts with when the Git-writing model belongs to
 * another instance, so a chat on a frontier model does not pay frontier rates for
 * a one-line guess after every turn. Providers without an entry keep the chat's model.
 */
const COMPOSER_PREDICTION_MODEL: Partial<Record<GitTextGenerationProvider, string>> = {
  claudeAgent: "claude-sonnet-5-5",
  codex: DEFAULT_GIT_TEXT_GENERATION_MODEL,
};

/**
 * Routes a prediction to the chat's own provider instance (its account). The
 * configured Git-writing model is used only when it resolves to that same
 * instance; otherwise the provider's smaller prediction model, or the chat's
 * model when the provider has none. Each runs at its lowest catalog effort. Null
 * when the instance is missing or disabled, its driver has no dedicated text
 * generation, or the session and the thread disagree about the instance.
 */
export function resolveComposerPredictionRouting(input: {
  readonly thread: Pick<OrchestrationThreadShell, "modelSelection" | "session">;
  readonly settings: ServerSettings;
}): ComposerPredictionRouting | null {
  const chatSelection = input.thread.modelSelection;
  const chatInstanceId = resolveModelSelectionInstanceId(chatSelection);
  const sessionInstanceId = input.thread.session?.providerInstanceId;
  if (sessionInstanceId !== undefined && sessionInstanceId !== chatInstanceId) return null;

  const instance = resolveProviderInstance(input.settings, { instanceId: chatInstanceId });
  if (!instance || !instance.enabled) return null;
  const driver = instance.driver;
  if (!hasDedicatedTextGenerationProvider(driver) || driver !== chatSelection.provider) return null;

  const configured = input.settings.textGenerationModelSelection;
  const useConfigured =
    configured.provider === driver &&
    resolveModelSelectionInstanceId(configured) === instance.instanceId;
  const predictionModel = COMPOSER_PREDICTION_MODEL[driver];
  const source: ComposerPredictionRouting["source"] = useConfigured
    ? "git-writing-model"
    : predictionModel
      ? "prediction-model"
      : "chat-model";
  // The prediction model drops the chat's options: they belong to another model, and
  // one such as fast mode would bill a premium for a throwaway suggestion.
  const base =
    source === "git-writing-model"
      ? configured
      : source === "prediction-model"
        ? ({ provider: driver, model: predictionModel } as ModelSelection)
        : chatSelection;
  // Lowest effort on every path: a short prediction gains nothing from reasoning, and a
  // Git-writing selection without an effort would otherwise run at the Git-writing default.
  const selection = withLowestEffort(base, driver);
  // Only the instance's own options: global defaults could name another account.
  const routed = resolveTextGenerationInputForSelection(
    { ...selection, provider: driver, instanceId: instance.instanceId } as ModelSelection,
    providerStartOptionsFromInstance(instance),
  );
  return routed ? { ...routed, source } : null;
}

export type ComposerPredictionResolutionSource = "hot-cache" | "warm-sampler" | "cold-fallback";

export interface ComposerPredictionResolution {
  readonly suggestion: string | null;
  readonly source: ComposerPredictionResolutionSource;
}

function sanitizePredictionSuggestion(suggestion: string | null): string | null {
  if (suggestion === null) return null;
  const sanitized = redactComposerPredictionSecrets(suggestion).trim();
  return sanitized.length > 0 ? sanitized : null;
}

/**
 * Zero-spawn native hot-cache lookup (e.g. Claude `promptSuggestions` / `prompt_suggestion`
 * messages emitted at turn end). Always applies secret masking before returning.
 */
export function resolveWarmCachedComposerPrediction(input: {
  readonly threadId: ThreadId;
  readonly turnId: TurnId;
  readonly provider: ProviderKind;
  readonly hotSessionCache?: HotSessionPredictionCache;
  readonly nowMs?: number;
}): { readonly suggestion: string | null; readonly source: "hot-cache" } | null {
  const cache = input.hotSessionCache ?? defaultHotSessionPredictionCache;
  const cached = cache.get({
    threadId: input.threadId,
    turnId: input.turnId,
    provider: input.provider,
    ...(input.nowMs !== undefined ? { nowMs: input.nowMs } : {}),
  });
  if (cached === undefined) {
    return null;
  }
  return {
    suggestion: sanitizePredictionSuggestion(cached),
    source: "hot-cache",
  };
}

/**
 * Warm-session RPC sampler fast path (e.g. Codex `thread/sample`). Applies secret
 * masking to both the outbound conversation and inbound suggestion, bounds execution
 * by `timeout`, preserves Effect fiber interrupts, and returns `null` on miss,
 * timeout, or failure so callers fall back cleanly to the cold prediction path.
 */
export function resolveWarmSessionSamplerPrediction(input: {
  readonly threadId: ThreadId;
  readonly turnId: TurnId;
  readonly conversation: string;
  readonly modelSelection: ModelSelection;
  readonly timeout?: Duration.Input;
  readonly getHotSessionSampler?: (
    provider: ProviderKind,
  ) => HotSessionPredictionSampler | undefined;
}): Effect.Effect<{ readonly suggestion: string | null; readonly source: "warm-sampler" } | null> {
  const resolveSampler = input.getHotSessionSampler ?? getHotSessionPredictionSampler;
  const sampler = resolveSampler(input.modelSelection.provider);
  if (!sampler) {
    return Effect.succeed(null);
  }
  const maskedConversation = redactComposerPredictionSecrets(input.conversation);
  return sampler
    .sample({
      threadId: input.threadId,
      turnId: input.turnId,
      conversation: maskedConversation,
      modelSelection: input.modelSelection,
    })
    .pipe(
      Effect.timeoutOption(input.timeout ?? Duration.seconds(20)),
      Effect.catchCause((cause) =>
        Cause.hasInterruptsOnly(cause) ? Effect.interrupt : Effect.succeed(Option.none()),
      ),
      Effect.map((sampled) => {
        if (Option.isNone(sampled) || sampled.value === null) {
          return null;
        }
        return {
          suggestion: sanitizePredictionSuggestion(sampled.value.suggestion),
          source: "warm-sampler" as const,
        };
      }),
    );
}

/**
 * Resolves a composer prediction using the warm-session fast path first
 * (Claude native `promptSuggestions` cache -> Codex `thread/sample` / registered
 * warm sampler) with mandatory secret masking and seamless fallback to the
 * existing cold text-generation flow.
 */
export function resolveComposerPredictionWithFastPath<E, R>(input: {
  readonly threadId: ThreadId;
  readonly turnId: TurnId;
  readonly conversation: string;
  readonly routing: ComposerPredictionRouting;
  readonly hotSessionCache?: HotSessionPredictionCache;
  readonly getHotSessionSampler?: (
    provider: ProviderKind,
  ) => HotSessionPredictionSampler | undefined;
  readonly warmTimeout?: Duration.Input;
  readonly nowMs?: number;
  readonly fallbackCold: (coldInput: {
    readonly conversation: string;
    readonly routing: ComposerPredictionRouting;
  }) => Effect.Effect<{ readonly suggestion: string | null }, E, R>;
}): Effect.Effect<ComposerPredictionResolution, E, R> {
  return Effect.gen(function* () {
    const cached = resolveWarmCachedComposerPrediction({
      threadId: input.threadId,
      turnId: input.turnId,
      provider: input.routing.modelSelection.provider,
      ...(input.hotSessionCache !== undefined ? { hotSessionCache: input.hotSessionCache } : {}),
      ...(input.nowMs !== undefined ? { nowMs: input.nowMs } : {}),
    });
    if (cached !== null) {
      return cached;
    }

    const maskedConversation = redactComposerPredictionSecrets(input.conversation);
    const sampled = yield* resolveWarmSessionSamplerPrediction({
      threadId: input.threadId,
      turnId: input.turnId,
      conversation: maskedConversation,
      modelSelection: input.routing.modelSelection,
      ...(input.warmTimeout !== undefined ? { timeout: input.warmTimeout } : {}),
      ...(input.getHotSessionSampler !== undefined
        ? { getHotSessionSampler: input.getHotSessionSampler }
        : {}),
    });
    if (sampled !== null) {
      return sampled;
    }

    const cold = yield* input.fallbackCold({
      conversation: maskedConversation,
      routing: input.routing,
    });
    return {
      suggestion: sanitizePredictionSuggestion(cold.suggestion),
      source: "cold-fallback" as const,
    };
  });
}
