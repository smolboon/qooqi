/**
 * hotSessionPredictions - Zero-spawn warm cache and sampler seam for composer predictions.
 *
 * Active provider sessions that emit turn-end prompt suggestions natively (such
 * as Claude Agent SDK's `promptSuggestions: true` -> `prompt_suggestion` stream
 * message) publish their latest turn suggestion here. `ComposerPredictionService`
 * consults this cache first before spawning a cold CLI process.
 *
 * Also defines an opt-in warm-session RPC sampler interface for providers that
 * support in-session low-effort sampling without a cold subprocess. Note: as of
 * current Qooqi Codex integration (`codexAppServerManager.ts`), the Codex
 * app-server JSON-RPC protocol does not expose `thread/sample` or an equivalent
 * warm sampling RPC, so Codex uses the existing cold text-generation path until
 * a warm sampling RPC ships upstream.
 *
 * @module hotSessionPredictions
 */
import type { ModelSelection, ProviderKind, ThreadId, TurnId } from "@qooqi/contracts";
import type * as Effect from "effect/Effect";

export const HOT_SESSION_PREDICTION_CACHE_LIMIT = 128;
export const HOT_SESSION_PREDICTION_TTL_MS = 5 * 60 * 1_000;

export interface HotSessionPredictionEntry {
  readonly threadId: ThreadId;
  readonly turnId: TurnId;
  readonly provider: ProviderKind;
  readonly suggestion: string;
  readonly capturedAtMs: number;
}

export interface HotSessionPredictionCache {
  readonly record: (input: {
    readonly threadId: ThreadId;
    readonly turnId: TurnId;
    readonly provider: ProviderKind;
    readonly suggestion: string;
    readonly capturedAtMs?: number;
  }) => boolean;
  readonly get: (input: {
    readonly threadId: ThreadId;
    readonly turnId: TurnId;
    readonly provider?: ProviderKind;
    readonly nowMs?: number;
  }) => string | undefined;
  readonly invalidate: (threadId: ThreadId) => void;
  readonly clear: () => void;
  readonly size: () => number;
}

export function createHotSessionPredictionCache(
  options: {
    readonly limit?: number;
    readonly ttlMs?: number;
    readonly nowMs?: () => number;
  } = {},
): HotSessionPredictionCache {
  const limit = Math.max(1, options.limit ?? HOT_SESSION_PREDICTION_CACHE_LIMIT);
  const ttlMs = Math.max(1, options.ttlMs ?? HOT_SESSION_PREDICTION_TTL_MS);
  const nowMs = options.nowMs ?? Date.now;
  // Keyed by threadId (oldest first) so each thread retains at most its latest
  // turn-end suggestion and evicts LRU entries cleanly.
  const entries = new Map<ThreadId, HotSessionPredictionEntry>();

  return {
    record(input): boolean {
      const suggestion = input.suggestion.trim();
      if (suggestion.length === 0) {
        entries.delete(input.threadId);
        return false;
      }
      entries.delete(input.threadId);
      entries.set(input.threadId, {
        threadId: input.threadId,
        turnId: input.turnId,
        provider: input.provider,
        suggestion,
        capturedAtMs: input.capturedAtMs ?? nowMs(),
      });
      for (const oldest of entries.keys()) {
        if (entries.size <= limit) break;
        entries.delete(oldest);
      }
      return true;
    },
    get(input): string | undefined {
      const entry = entries.get(input.threadId);
      if (!entry) {
        return undefined;
      }
      const now = input.nowMs ?? nowMs();
      if (now - entry.capturedAtMs > ttlMs) {
        entries.delete(input.threadId);
        return undefined;
      }
      if (entry.turnId !== input.turnId) {
        return undefined;
      }
      if (input.provider !== undefined && entry.provider !== input.provider) {
        return undefined;
      }
      // Refresh LRU position on hit.
      entries.delete(input.threadId);
      entries.set(input.threadId, entry);
      return entry.suggestion;
    },
    invalidate(threadId): void {
      entries.delete(threadId);
    },
    clear(): void {
      entries.clear();
    },
    size(): number {
      return entries.size;
    },
  };
}

export interface HotSessionPredictionSampleInput {
  readonly threadId: ThreadId;
  readonly turnId: TurnId;
  readonly conversation: string;
  readonly modelSelection: ModelSelection;
}

export interface HotSessionPredictionSampler {
  readonly provider: ProviderKind;
  /**
   * Attempts to sample a composer prediction from a warm provider session.
   * Returns `{ suggestion }` when answered, or `null` to fall back cleanly to
   * the cold text-generation path.
   */
  readonly sample: (
    input: HotSessionPredictionSampleInput,
  ) => Effect.Effect<{ readonly suggestion: string | null } | null, unknown>;
}

export const defaultHotSessionPredictionCache: HotSessionPredictionCache =
  createHotSessionPredictionCache();

const defaultHotSessionSamplers = new Map<ProviderKind, HotSessionPredictionSampler>();

export function recordHotSessionPrediction(input: {
  readonly threadId: ThreadId;
  readonly turnId: TurnId;
  readonly provider: ProviderKind;
  readonly suggestion: string;
  readonly capturedAtMs?: number;
}): boolean {
  return defaultHotSessionPredictionCache.record(input);
}

export function getHotSessionPrediction(input: {
  readonly threadId: ThreadId;
  readonly turnId: TurnId;
  readonly provider?: ProviderKind;
  readonly nowMs?: number;
}): string | undefined {
  return defaultHotSessionPredictionCache.get(input);
}

export function invalidateHotSessionPrediction(threadId: ThreadId): void {
  defaultHotSessionPredictionCache.invalidate(threadId);
}

export function clearHotSessionPredictions(): void {
  defaultHotSessionPredictionCache.clear();
}

export function registerHotSessionPredictionSampler(sampler: HotSessionPredictionSampler): void {
  defaultHotSessionSamplers.set(sampler.provider, sampler);
}

export function unregisterHotSessionPredictionSampler(
  provider: ProviderKind,
  sampler?: HotSessionPredictionSampler,
): void {
  if (sampler === undefined || defaultHotSessionSamplers.get(provider) === sampler) {
    defaultHotSessionSamplers.delete(provider);
  }
}

export function getHotSessionPredictionSampler(
  provider: ProviderKind,
): HotSessionPredictionSampler | undefined {
  return defaultHotSessionSamplers.get(provider);
}

export function clearHotSessionPredictionSamplers(): void {
  defaultHotSessionSamplers.clear();
}
