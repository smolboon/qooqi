// FILE: AgentTablesService.ts
// Purpose: Effect Layer managing out-of-process agent SQLite workers with Scope finalizer teardown.
// Layer: Server agent tables service implementation

import path from "node:path";
import { Effect, Layer } from "effect";

import { isServerBetaFeatureEnabled } from "../../betaFeatureGate.ts";
import { ServerConfig } from "../../config.ts";
import { resolveAgentTablesRootDir } from "../agentTablesPaths.ts";
import { AgentTablesProcessManager } from "../agentTablesProcessManager.ts";
import {
  AGENT_TABLES_BETA_FEATURE_KEY,
  AGENT_TABLES_DIR_NAME,
  AgentTablesError,
} from "../agentTablesSchema.ts";
import {
  AgentTablesService,
  type AgentTablesServiceShape,
} from "../Services/AgentTablesService.ts";

export interface MakeAgentTablesServiceOptions {
  /** Override Qooqi home directory (resolves `<qooqiHome>/userdata/agent-tables`). */
  readonly qooqiHome?: string | undefined;
  /** Override exact agent-tables root directory. Takes precedence over `qooqiHome`. */
  readonly rootDir?: string | undefined;
  /** Explicit feature gate override; defaults to `isServerBetaFeatureEnabled("agentTables")`. */
  readonly enabled?: boolean | undefined;
  /** Default hard wall-clock query timeout in ms (default 5,000 ms). */
  readonly defaultTimeoutMs?: number | undefined;
  /** Maximum concurrent live scope worker processes (LRU-evicts idle workers). */
  readonly maxWorkers?: number | undefined;
  /** Optional worker script path override (primarily for tests). */
  readonly workerScriptPath?: string | undefined;
}

function toAgentTablesError(cause: unknown): AgentTablesError {
  if (cause instanceof AgentTablesError) return cause;
  return new AgentTablesError({
    code: "WORKER_UNAVAILABLE",
    message: cause instanceof Error ? cause.message : String(cause),
    cause,
  });
}

function disabledFailure(): Effect.Effect<never, AgentTablesError> {
  return Effect.fail(
    new AgentTablesError({
      code: "FEATURE_DISABLED",
      message: "Agent tables are not enabled on this server build.",
    }),
  );
}

const buildScopedAgentTablesService = (rootDir: string, options: MakeAgentTablesServiceOptions) =>
  Effect.gen(function* () {
    const enabled = options.enabled ?? isServerBetaFeatureEnabled(AGENT_TABLES_BETA_FEATURE_KEY);
    const manager = new AgentTablesProcessManager({
      rootDir,
      ...(options.defaultTimeoutMs !== undefined
        ? { defaultTimeoutMs: options.defaultTimeoutMs }
        : {}),
      ...(options.maxWorkers !== undefined ? { maxWorkers: options.maxWorkers } : {}),
      ...(options.workerScriptPath !== undefined
        ? { workerScriptPath: options.workerScriptPath }
        : {}),
    });

    yield* Effect.addFinalizer(() => Effect.promise(() => manager.dispose()));

    return {
      enabled,
      rootDir,
      query: (input) =>
        enabled
          ? Effect.tryPromise({
              try: () => manager.query(input),
              catch: toAgentTablesError,
            })
          : disabledFailure(),
      listTables: (input) =>
        enabled
          ? Effect.tryPromise({
              try: () => manager.listTables(input),
              catch: toAgentTablesError,
            })
          : disabledFailure(),
      describeTable: (input) =>
        enabled
          ? Effect.tryPromise({
              try: () => manager.describeTable(input),
              catch: toAgentTablesError,
            })
          : disabledFailure(),
      shareTable: (input) =>
        enabled
          ? Effect.tryPromise({
              try: () => manager.shareTable(input),
              catch: toAgentTablesError,
            })
          : disabledFailure(),
      unshareTable: (input) =>
        enabled
          ? Effect.tryPromise({
              try: () => manager.unshareTable(input),
              catch: toAgentTablesError,
            })
          : disabledFailure(),
      closeScope: (scopeId) =>
        enabled
          ? Effect.tryPromise({
              try: () => manager.closeScope(scopeId),
              catch: toAgentTablesError,
            })
          : Effect.void,
      getWorkerPid: (scopeId) =>
        Effect.sync(() => (enabled ? manager.getWorkerPid(scopeId) : null)),
    } satisfies AgentTablesServiceShape;
  });

export const makeAgentTablesService = (options: MakeAgentTablesServiceOptions = {}) =>
  Effect.gen(function* () {
    const rootDir =
      options.rootDir !== undefined
        ? path.resolve(options.rootDir)
        : options.qooqiHome !== undefined
          ? resolveAgentTablesRootDir(options.qooqiHome)
          : path.join((yield* ServerConfig).stateDir, AGENT_TABLES_DIR_NAME);
    return yield* buildScopedAgentTablesService(rootDir, options);
  });

/**
 * Standalone scoped Effect layer when `rootDir` or `qooqiHome` is supplied explicitly
 * (does not require `ServerConfig`).
 */
export const makeAgentTablesServiceLayer = (
  options: MakeAgentTablesServiceOptions &
    ({ readonly rootDir: string } | { readonly qooqiHome: string }),
): Layer.Layer<AgentTablesService> =>
  Layer.effect(
    AgentTablesService,
    buildScopedAgentTablesService(
      options.rootDir !== undefined
        ? path.resolve(options.rootDir)
        : resolveAgentTablesRootDir(options.qooqiHome!),
      options,
    ),
  );

/** Live layer wired to `ServerConfig` (`<stateDir>/agent-tables`). */
export const AgentTablesServiceLive = Layer.effect(AgentTablesService, makeAgentTablesService());
