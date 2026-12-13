// FILE: index.ts
// Purpose: Public entrypoint for Qooqi's isolated out-of-process agent SQLite sidecar engine.
// Layer: Server agent tables

export {
  AGENT_TABLES_DIR_MODE,
  AGENT_TABLES_FILE_MODE,
  AgentTablesPathError,
  ensureAgentTablesRootDir,
  ensurePrivateScopeDbFile,
  resolveAgentTablesRootDir,
  resolveContainedScopeDbPath,
} from "./agentTablesPaths.ts";
export {
  AgentTablesProcessManager,
  type AgentTablesManagerOptions,
} from "./agentTablesProcessManager.ts";
export * from "./agentTablesSchema.ts";
export {
  redactAgentTableText,
  redactAgentTableValue,
  redactAndBoundQueryResult,
} from "./secretRedaction.ts";
export {
  validateAndClassifySql,
  type ClassifiedSqlStatement,
  type SqlToken,
  type SqlTokenKind,
  type SqlValidationResult,
} from "./sqlGuard.ts";
export { AgentTablesService, type AgentTablesServiceShape } from "./Services/AgentTablesService.ts";
export {
  AgentTablesServiceLive,
  makeAgentTablesService,
  makeAgentTablesServiceLayer,
  type MakeAgentTablesServiceOptions,
} from "./Layers/AgentTablesService.ts";
