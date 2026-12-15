import * as Crypto from "node:crypto";

import { OrchestrationCommand, type OrchestrationCommand as Command } from "@qooqi/contracts";
import { Schema } from "effect";

export const ORCHESTRATION_COMMAND_FINGERPRINT_VERSION = 1;

export interface OrchestrationCommandFingerprint {
  readonly version: number;
  readonly value: string;
}

const decodeOrchestrationCommand = Schema.decodeUnknownSync(OrchestrationCommand);

function isAlreadyTrimmedNonEmptyString(value: unknown): value is string {
  if (typeof value !== "string" || value.length === 0) {
    return false;
  }
  const first = value.charCodeAt(0);
  const last = value.charCodeAt(value.length - 1);
  if (first > 0x20 && first < 0x7f && last > 0x20 && last < 0x7f) {
    return true;
  }
  return value.trim() === value;
}

function isValidActivityPayload(value: unknown): boolean {
  return (
    value === null ||
    typeof value === "string" ||
    typeof value === "boolean" ||
    (typeof value === "number" && Number.isFinite(value)) ||
    typeof value === "object"
  );
}

function stringifyCanonicalJson(value: unknown): string {
  if (value === null) {
    return "null";
  }
  if (typeof value === "string") {
    return JSON.stringify(value);
  }
  if (typeof value === "boolean") {
    return value ? "true" : "false";
  }
  if (typeof value === "number") {
    return Number.isFinite(value) ? String(value) : "null";
  }
  if (Array.isArray(value)) {
    const length = value.length;
    if (length === 0) {
      return "[]";
    }
    let out = "[";
    for (let index = 0; index < length; index += 1) {
      if (index > 0) {
        out += ",";
      }
      const entry = value[index];
      out +=
        entry === undefined || typeof entry === "function" || typeof entry === "symbol"
          ? "null"
          : stringifyCanonicalJson(entry);
    }
    return `${out}]`;
  }
  if (typeof value === "object") {
    const record = value as Record<string, unknown>;
    const keys = Object.keys(record);
    const length = keys.length;
    if (length === 0) {
      return "{}";
    }
    if (length > 1) {
      keys.sort();
    }
    let out = "{";
    let emitted = false;
    for (let index = 0; index < length; index += 1) {
      const key = keys[index]!;
      const entry = record[key];
      if (entry === undefined || typeof entry === "function" || typeof entry === "symbol") {
        continue;
      }
      if (emitted) {
        out += ",";
      } else {
        emitted = true;
      }
      out += `${JSON.stringify(key)}:${stringifyCanonicalJson(entry)}`;
    }
    return `${out}}`;
  }
  return JSON.stringify(value) ?? "null";
}

function commandIntent(command: Command): Record<string, unknown> {
  const decoded = decodeOrchestrationCommand(command);
  const { commandId: _commandId, ...intent } = decoded;
  if (intent.type !== "thread.turn.start") {
    return intent;
  }

  return {
    ...intent,
    message: {
      ...intent.message,
      attachments: intent.message.attachments.map((attachment) => {
        switch (attachment.type) {
          case "assistant-selection":
            return {
              type: attachment.type,
              assistantMessageId: attachment.assistantMessageId,
              text: attachment.text,
            };
          case "image":
          case "file":
            // Name, MIME, and size are resolved from the managed server ledger. Only the
            // attachment identity belongs to the idempotent client command intent.
            return { type: attachment.type, id: attachment.id };
        }
      }),
    },
  };
}

function tryBuildFastAssistantDeltaCanonicalJson(command: Command): string | null {
  if (command.type !== "thread.message.assistant.delta" || command.attachments !== undefined) {
    return null;
  }
  const { createdAt, delta, messageId, segmentSequence, segmentStartedAt, threadId, turnId } =
    command;
  if (
    typeof createdAt !== "string" ||
    typeof delta !== "string" ||
    typeof messageId !== "string" ||
    typeof threadId !== "string" ||
    (segmentSequence !== undefined &&
      (typeof segmentSequence !== "number" ||
        !Number.isInteger(segmentSequence) ||
        segmentSequence < 0)) ||
    (segmentStartedAt !== undefined && typeof segmentStartedAt !== "string") ||
    (turnId !== undefined && typeof turnId !== "string")
  ) {
    return null;
  }
  // Exact same sorted-key JSON as `stringifyCanonicalJson({ version, command: intent })`.
  let json = `{"command":{"createdAt":${JSON.stringify(createdAt)},"delta":${JSON.stringify(delta)},"messageId":${JSON.stringify(messageId)}`;
  if (segmentSequence !== undefined) {
    json += `,"segmentSequence":${segmentSequence}`;
  }
  if (segmentStartedAt !== undefined) {
    json += `,"segmentStartedAt":${JSON.stringify(segmentStartedAt)}`;
  }
  json += `,"threadId":${JSON.stringify(threadId)}`;
  if (turnId !== undefined) {
    json += `,"turnId":${JSON.stringify(turnId)}`;
  }
  json += `,"type":"thread.message.assistant.delta"},"version":${ORCHESTRATION_COMMAND_FINGERPRINT_VERSION}}`;
  return json;
}

function tryBuildFastActivityAppendCanonicalJson(command: Command): string | null {
  if (command.type !== "thread.activity.append") {
    return null;
  }
  const { activity, commandId, createdAt, requireUnarchived, threadId } = command;
  if (
    !isAlreadyTrimmedNonEmptyString(commandId) ||
    !isAlreadyTrimmedNonEmptyString(threadId) ||
    typeof createdAt !== "string" ||
    (requireUnarchived !== undefined && typeof requireUnarchived !== "boolean") ||
    activity === null ||
    typeof activity !== "object" ||
    Array.isArray(activity)
  ) {
    return null;
  }
  const {
    createdAt: activityCreatedAt,
    id,
    kind,
    payload,
    sequence,
    sequenceSource,
    summary,
    tone,
    turnId,
  } = activity;
  if (
    typeof activityCreatedAt !== "string" ||
    !isAlreadyTrimmedNonEmptyString(id) ||
    !isAlreadyTrimmedNonEmptyString(kind) ||
    !isAlreadyTrimmedNonEmptyString(summary) ||
    (tone !== "info" && tone !== "tool" && tone !== "approval" && tone !== "error") ||
    !isValidActivityPayload(payload) ||
    (turnId !== null && !isAlreadyTrimmedNonEmptyString(turnId)) ||
    (sequence !== undefined &&
      (typeof sequence !== "number" || !Number.isInteger(sequence) || sequence < 0)) ||
    (sequenceSource !== undefined && sequenceSource !== "orchestration")
  ) {
    return null;
  }
  // Exact same sorted-key JSON as `stringifyCanonicalJson({ version, command: intent })`.
  let activityJson = `{"createdAt":${JSON.stringify(activityCreatedAt)},"id":${JSON.stringify(id)},"kind":${JSON.stringify(kind)},"payload":${stringifyCanonicalJson(payload)}`;
  if (sequence !== undefined) {
    activityJson += `,"sequence":${sequence}`;
  }
  if (sequenceSource !== undefined) {
    activityJson += `,"sequenceSource":"orchestration"`;
  }
  activityJson += `,"summary":${JSON.stringify(summary)},"tone":"${tone}","turnId":${turnId === null ? "null" : JSON.stringify(turnId)}}`;

  let json = `{"command":{"activity":${activityJson},"createdAt":${JSON.stringify(createdAt)}`;
  if (requireUnarchived !== undefined) {
    json += `,"requireUnarchived":${requireUnarchived ? "true" : "false"}`;
  }
  json += `,"threadId":${JSON.stringify(threadId)},"type":"thread.activity.append"},"version":${ORCHESTRATION_COMMAND_FINGERPRINT_VERSION}}`;
  return json;
}

export function fingerprintOrchestrationCommand(command: Command): OrchestrationCommandFingerprint {
  const canonical =
    tryBuildFastAssistantDeltaCanonicalJson(command) ??
    tryBuildFastActivityAppendCanonicalJson(command) ??
    stringifyCanonicalJson({
      version: ORCHESTRATION_COMMAND_FINGERPRINT_VERSION,
      command: commandIntent(command),
    });
  return {
    version: ORCHESTRATION_COMMAND_FINGERPRINT_VERSION,
    value: Crypto.createHash("sha256").update(canonical).digest("hex"),
  };
}
