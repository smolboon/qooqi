// FILE: AgentTablesService.ts
// Purpose: Effect ServiceMap tag and shape for isolated per-scope agent SQLite tables.
// Layer: Server agent tables service contract

import { ServiceMap, type Effect } from "effect";

import type {
  AgentTablesDescribeTableInput,
  AgentTablesDescribeTableResult,
  AgentTablesError,
  AgentTablesListTablesInput,
  AgentTablesQueryInput,
  AgentTablesQueryResult,
  AgentTablesShareTableInput,
  AgentTablesTableSummary,
  AgentTablesUnshareTableInput,
} from "../agentTablesSchema.ts";

export interface AgentTablesServiceShape {
  readonly enabled: boolean;
  readonly rootDir: string;
  readonly query: (
    input: AgentTablesQueryInput,
  ) => Effect.Effect<AgentTablesQueryResult, AgentTablesError>;
  readonly listTables: (
    input: AgentTablesListTablesInput,
  ) => Effect.Effect<readonly AgentTablesTableSummary[], AgentTablesError>;
  readonly describeTable: (
    input: AgentTablesDescribeTableInput,
  ) => Effect.Effect<AgentTablesDescribeTableResult, AgentTablesError>;
  readonly shareTable: (
    input: AgentTablesShareTableInput,
  ) => Effect.Effect<AgentTablesTableSummary, AgentTablesError>;
  readonly unshareTable: (
    input: AgentTablesUnshareTableInput,
  ) => Effect.Effect<AgentTablesTableSummary, AgentTablesError>;
  readonly closeScope: (scopeId: string) => Effect.Effect<void, AgentTablesError>;
  readonly getWorkerPid: (scopeId: string) => Effect.Effect<number | null>;
}

export class AgentTablesService extends ServiceMap.Service<
  AgentTablesService,
  AgentTablesServiceShape
>()("qooqi/agentTables/Services/AgentTablesService") {}
