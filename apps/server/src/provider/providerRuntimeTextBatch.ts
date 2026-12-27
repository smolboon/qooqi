import type { ProviderRuntimeEvent, RuntimeEventRawSource } from "@qooqi/contracts";
import { Stream } from "effect";
import { isDeepStrictEqual } from "node:util";

export const PROVIDER_RUNTIME_TEXT_BATCH_WINDOW_MS = 40;
export const PROVIDER_RUNTIME_TEXT_BATCH_MAX_BYTES = 32 * 1024;
export const PROVIDER_RUNTIME_TEXT_BATCH_MAX_EVENTS = 256;

type TextEvent = Extract<ProviderRuntimeEvent, { readonly type: "content.delta" }>;

const EVENT_KEYS = new Set([
  "type",
  "eventId",
  "provider",
  "providerInstanceId",
  "threadId",
  "createdAt",
  "turnId",
  "parentTurnId",
  "itemId",
  "requestId",
  "lifecycleGeneration",
  "providerRefs",
  "raw",
  "payload",
]);
const PAYLOAD_KEYS = new Set(["streamKind", "delta", "contentIndex", "summaryIndex"]);
const REF_KEYS = new Set([
  "providerThreadId",
  "providerParentThreadId",
  "providerTurnId",
  "parentProviderTurnId",
  "providerItemId",
  "providerRequestId",
]);
const RAW_KEYS = new Set(["source", "method", "messageType", "payload"]);

const isPlainProto = (value: object): boolean => {
  const proto = Object.getPrototypeOf(value);
  return proto === Object.prototype || proto === null;
};

const knownKeys = (value: object, allowed: ReadonlySet<string>): boolean => {
  if (isPlainProto(value)) {
    for (const key in value) {
      if (!allowed.has(key)) return false;
    }
    return true;
  }
  const keys = Object.keys(value);
  for (let i = 0; i < keys.length; i += 1) {
    if (!allowed.has(keys[i]!)) return false;
  }
  return true;
};

const emptyPlainRecord = (value: unknown): boolean => {
  if (value === null || typeof value !== "object" || !isPlainProto(value)) return false;
  return Reflect.ownKeys(value).length === 0;
};

// Fallback for non-equal primitives (e.g. NaN) or unexpected nested objects.
const sameFallbackValue = (firstVal: unknown, nextVal: unknown): boolean => {
  if (
    (firstVal !== null && typeof firstVal === "object") ||
    (nextVal !== null && typeof nextVal === "object")
  ) {
    return isDeepStrictEqual(firstVal, nextVal);
  }
  return Object.is(firstVal, nextVal);
};

function sameOptionalProviderRefs(
  first: TextEvent["providerRefs"],
  next: TextEvent["providerRefs"],
  firstEvent: object,
  nextEvent: object,
): boolean {
  if (first === next) {
    return first !== undefined || "providerRefs" in firstEvent === "providerRefs" in nextEvent;
  }
  if (first === undefined || next === undefined) return false;
  if (
    Object.getPrototypeOf(first) !== Object.getPrototypeOf(next) ||
    !isPlainProto(first) ||
    !knownKeys(first, REF_KEYS)
  ) {
    return isDeepStrictEqual(first, next);
  }
  if (first.providerThreadId !== next.providerThreadId) {
    if (!sameFallbackValue(first.providerThreadId, next.providerThreadId)) return false;
  } else if (
    first.providerThreadId === undefined &&
    "providerThreadId" in first !== "providerThreadId" in next
  ) {
    return false;
  }
  if (first.providerParentThreadId !== next.providerParentThreadId) {
    if (!sameFallbackValue(first.providerParentThreadId, next.providerParentThreadId)) return false;
  } else if (
    first.providerParentThreadId === undefined &&
    "providerParentThreadId" in first !== "providerParentThreadId" in next
  ) {
    return false;
  }
  if (first.providerTurnId !== next.providerTurnId) {
    if (!sameFallbackValue(first.providerTurnId, next.providerTurnId)) return false;
  } else if (
    first.providerTurnId === undefined &&
    "providerTurnId" in first !== "providerTurnId" in next
  ) {
    return false;
  }
  if (first.parentProviderTurnId !== next.parentProviderTurnId) {
    if (!sameFallbackValue(first.parentProviderTurnId, next.parentProviderTurnId)) return false;
  } else if (
    first.parentProviderTurnId === undefined &&
    "parentProviderTurnId" in first !== "parentProviderTurnId" in next
  ) {
    return false;
  }
  if (first.providerItemId !== next.providerItemId) {
    if (!sameFallbackValue(first.providerItemId, next.providerItemId)) return false;
  } else if (
    first.providerItemId === undefined &&
    "providerItemId" in first !== "providerItemId" in next
  ) {
    return false;
  }
  if (first.providerRequestId !== next.providerRequestId) {
    if (!sameFallbackValue(first.providerRequestId, next.providerRequestId)) return false;
  } else if (
    first.providerRequestId === undefined &&
    "providerRequestId" in first !== "providerRequestId" in next
  ) {
    return false;
  }
  return true;
}

function sameOptionalRaw(
  first: TextEvent["raw"],
  next: TextEvent["raw"],
  firstEvent: object,
  nextEvent: object,
): boolean {
  if (first === next) {
    return first !== undefined || "raw" in firstEvent === "raw" in nextEvent;
  }
  if (first === undefined || next === undefined) return false;
  if (
    Object.getPrototypeOf(first) !== Object.getPrototypeOf(next) ||
    !isPlainProto(first) ||
    !knownKeys(first, RAW_KEYS)
  ) {
    return isDeepStrictEqual(first, next);
  }
  if (first.source !== next.source) {
    if (!sameFallbackValue(first.source, next.source)) return false;
  } else if (first.source === undefined && "source" in first !== "source" in next) {
    return false;
  }
  if (first.method !== next.method) {
    if (!sameFallbackValue(first.method, next.method)) return false;
  } else if (first.method === undefined && "method" in first !== "method" in next) {
    return false;
  }
  if (first.messageType !== next.messageType) {
    if (!sameFallbackValue(first.messageType, next.messageType)) return false;
  } else if (first.messageType === undefined && "messageType" in first !== "messageType" in next) {
    return false;
  }
  if (first.payload === next.payload) return true;
  return (
    emptyPlainRecord(first.payload) &&
    Object.getPrototypeOf(first.payload) === Object.getPrototypeOf(next.payload)
  );
}

const BATCHABLE_STREAM_KINDS = new Set([
  "assistant_text",
  "reasoning_text",
  "reasoning_summary_text",
  "command_output",
  "file_change_output",
]);

const STRIP_RAW_PAYLOAD_STREAM_KINDS = new Set([
  "assistant_text",
  "reasoning_summary_text",
  "command_output",
  "file_change_output",
]);

/** Unknown metadata can encode ordering/segmentation semantics: never discard it. */
export function isBatchableAssistantText(event: ProviderRuntimeEvent): event is TextEvent {
  return (
    event.type === "content.delta" &&
    BATCHABLE_STREAM_KINDS.has(event.payload.streamKind) &&
    event.turnId !== undefined &&
    knownKeys(event, EVENT_KEYS) &&
    knownKeys(event.payload, PAYLOAD_KEYS) &&
    (event.providerRefs === undefined || knownKeys(event.providerRefs, REF_KEYS)) &&
    (event.raw === undefined ||
      (knownKeys(event.raw, RAW_KEYS) && emptyPlainRecord(event.raw.payload)))
  );
}

export function freshMappedRuntimeEvents(
  stream: Stream.Stream<ProviderRuntimeEvent>,
  diagnosticSource: RuntimeEventRawSource,
) {
  return {
    runtimeEventDelivery: "fresh-ids-once" as const,
    streamEvents: Stream.map(stream, (event) => {
      if (
        event.type !== "content.delta" ||
        !STRIP_RAW_PAYLOAD_STREAM_KINDS.has(event.payload.streamKind) ||
        event.raw?.source !== diagnosticSource
      )
        return event;
      const mapped = { ...event, raw: { ...event.raw, payload: {} } };
      return isBatchableAssistantText(mapped) ? mapped : event;
    }),
  };
}

function compatibleAssistantTextFallback(first: TextEvent, next: TextEvent): boolean {
  const { eventId: _firstId, createdAt: _firstAt, payload: firstPayload, ...firstEnvelope } = first;
  const { eventId: _nextId, createdAt: _nextAt, payload: nextPayload, ...nextEnvelope } = next;
  const { delta: _firstDelta, ...firstIndices } = firstPayload;
  const { delta: _nextDelta, ...nextIndices } = nextPayload;
  return (
    isDeepStrictEqual(firstEnvelope, nextEnvelope) && isDeepStrictEqual(firstIndices, nextIndices)
  );
}

export function compatibleAssistantText(
  first: TextEvent,
  next: ProviderRuntimeEvent,
): next is TextEvent {
  if (!isBatchableAssistantText(next) || first.eventId === next.eventId) return false;
  if (
    first.type !== next.type ||
    first.provider !== next.provider ||
    first.threadId !== next.threadId ||
    first.turnId !== next.turnId ||
    first.payload.streamKind !== next.payload.streamKind
  ) {
    return false;
  }
  if (
    !isPlainProto(first) ||
    !isPlainProto(next) ||
    !isPlainProto(first.payload) ||
    !isPlainProto(next.payload)
  ) {
    return compatibleAssistantTextFallback(first, next);
  }
  if (first.providerInstanceId !== next.providerInstanceId) {
    if (!sameFallbackValue(first.providerInstanceId, next.providerInstanceId)) return false;
  } else if (
    first.providerInstanceId === undefined &&
    "providerInstanceId" in first !== "providerInstanceId" in next
  ) {
    return false;
  }
  if (first.parentTurnId !== next.parentTurnId) {
    if (!sameFallbackValue(first.parentTurnId, next.parentTurnId)) return false;
  } else if (
    first.parentTurnId === undefined &&
    "parentTurnId" in first !== "parentTurnId" in next
  ) {
    return false;
  }
  if (first.itemId !== next.itemId) {
    if (!sameFallbackValue(first.itemId, next.itemId)) return false;
  } else if (first.itemId === undefined && "itemId" in first !== "itemId" in next) {
    return false;
  }
  if (first.requestId !== next.requestId) {
    if (!sameFallbackValue(first.requestId, next.requestId)) return false;
  } else if (first.requestId === undefined && "requestId" in first !== "requestId" in next) {
    return false;
  }
  if (first.lifecycleGeneration !== next.lifecycleGeneration) {
    if (!sameFallbackValue(first.lifecycleGeneration, next.lifecycleGeneration)) return false;
  } else if (
    first.lifecycleGeneration === undefined &&
    "lifecycleGeneration" in first !== "lifecycleGeneration" in next
  ) {
    return false;
  }
  const fp = first.payload;
  const np = next.payload;
  if (fp.contentIndex !== np.contentIndex) {
    if (!sameFallbackValue(fp.contentIndex, np.contentIndex)) return false;
  } else if (fp.contentIndex === undefined) {
    if ("contentIndex" in fp !== "contentIndex" in np) return false;
  } else if (fp.contentIndex === 0 && !Object.is(fp.contentIndex, np.contentIndex)) {
    return false;
  }
  if (fp.summaryIndex !== np.summaryIndex) {
    if (!sameFallbackValue(fp.summaryIndex, np.summaryIndex)) return false;
  } else if (fp.summaryIndex === undefined) {
    if ("summaryIndex" in fp !== "summaryIndex" in np) return false;
  } else if (fp.summaryIndex === 0 && !Object.is(fp.summaryIndex, np.summaryIndex)) {
    return false;
  }
  if (!knownKeys(first, EVENT_KEYS) || !knownKeys(fp, PAYLOAD_KEYS)) return false;
  if (!sameOptionalProviderRefs(first.providerRefs, next.providerRefs, first, next)) return false;
  return sameOptionalRaw(first.raw, next.raw, first, next);
}
