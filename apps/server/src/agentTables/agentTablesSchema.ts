// FILE: agentTablesSchema.ts
// Purpose: Effect-facing schemas, tagged errors, and re-exports for AgentTablesService.
// Layer: Server agent tables

import { Data } from "effect";

import type { AgentTablesErrorCode } from "./agentTablesProtocol.ts";

export * from "./agentTablesProtocol.ts";

export class AgentTablesError extends Data.TaggedError("AgentTablesError")<{
  readonly code: AgentTablesErrorCode;
  readonly message: string;
  readonly cause?: unknown;
}> {}
