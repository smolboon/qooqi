// FILE: errors.ts
// Purpose: Structured tagged errors for the automation DAG, typed outputs, and durable waits engine.
// Layer: Server automation DAG

import { Data } from "effect";

export type AutomationDagErrorCode =
  | "FEATURE_DISABLED"
  | "INVALID_INPUT"
  | "UNSAFE_CONDITION"
  | "CYCLE_DETECTED"
  | "FAN_OUT_LIMIT_EXCEEDED"
  | "DUPLICATE_EDGE"
  | "EDGE_NOT_FOUND"
  | "WAIT_NOT_FOUND"
  | "WAIT_LIMIT_EXCEEDED"
  | "STORAGE_ERROR"
  | "PATH_CONTAINMENT_VIOLATION";

export class AutomationDagError extends Data.TaggedError("AutomationDagError")<{
  readonly code: AutomationDagErrorCode;
  readonly message: string;
  readonly details?: Readonly<Record<string, unknown>> | undefined;
  readonly cause?: unknown;
}> {}
