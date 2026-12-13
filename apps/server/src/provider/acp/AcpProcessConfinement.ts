// FILE: AcpProcessConfinement.ts
// Purpose: Policy-driven OS confinement bridge for non-Claude/Codex provider CLI spawns.
// Layer: Provider ACP runtime
// Exports: PROVIDERS_WITH_NATIVE_SANDBOX, shouldConfineProviderDriver, prepareConfinedAcpSpawn

import { homedir } from "node:os";

import {
  resolveProviderConfinementPolicy,
  wrapProviderCommandWithConfinement,
  type ConfinedProviderCommand,
  type ConfinementPathKind,
  type ProviderConfinementPolicy,
  type ProviderConfinementSupport,
} from "../../platform/providerProcessConfinement.ts";
import { providerOwnedWritablePathsFromEnv } from "../providerProcessEnv.ts";

/**
 * Providers that manage their own OS-level sandbox internally and must not be
 * double-sandboxed by Qooqi's outer provider confinement wrapper.
 */
export const PROVIDERS_WITH_NATIVE_SANDBOX: ReadonlySet<string> = new Set([
  "claude",
  "claudeAgent",
  "codex",
]);

export interface PrepareConfinedAcpSpawnInput {
  /** Provider driver/kind (e.g. "cursor", "grok", "droid", "devin", "opencode", "pi", "omp", "antigravity", "gemini", "claudeAgent", "codex"). */
  readonly driver: string;
  readonly command: string;
  readonly args: ReadonlyArray<string>;
  readonly workspacePath: string | undefined;
  readonly env?: Readonly<NodeJS.ProcessEnv> | undefined;
  readonly hostEnv?: Readonly<NodeJS.ProcessEnv> | undefined;
  readonly homeDir?: string | undefined;
  readonly allowedWritePaths?: ReadonlyArray<string> | undefined;
  readonly allowedReadPaths?: ReadonlyArray<string> | undefined;
  readonly protectedWorkspaceSubpaths?: ReadonlyArray<string> | undefined;
  readonly extraProtectedWorkspaceSubpaths?: ReadonlyArray<string> | undefined;
  readonly deniedReadPaths?: ReadonlyArray<string> | undefined;
  readonly tempDirs?: ReadonlyArray<string> | undefined;
  readonly allowNetwork?: boolean | undefined;
  /** Explicit execution mode override (e.g. workspace-confined session mode). */
  readonly workspaceConfined?: boolean | undefined;
  readonly policy?: ProviderConfinementPolicy | undefined;
  /** Test/platform injection hooks forwarded to the platform confinement layer. */
  readonly platform?: NodeJS.Platform | undefined;
  readonly supportOverride?: ProviderConfinementSupport | undefined;
  readonly inspectPath?: ((target: string) => Promise<ConfinementPathKind>) | undefined;
  readonly resolvePath?: ((target: string) => Promise<string>) | undefined;
  readonly profileTempParentDir?: string | undefined;
}

const NOOP_CLEANUP = async (): Promise<void> => undefined;

/** Returns false for providers that ship their own native OS sandbox (Claude, Codex). */
export function shouldConfineProviderDriver(driver: string): boolean {
  return !PROVIDERS_WITH_NATIVE_SANDBOX.has(driver.trim());
}

/**
 * Decide whether to confine a provider CLI launch and wrap its argv via
 * `providerProcessConfinement` without double-sandboxing Claude/Codex or
 * breaking launches on unsupported platforms.
 */
export async function prepareConfinedAcpSpawn(
  input: PrepareConfinedAcpSpawnInput,
): Promise<ConfinedProviderCommand> {
  const unconfined = (reason: string): ConfinedProviderCommand => ({
    command: input.command,
    args: [...input.args],
    confined: false,
    backend: "none",
    reason,
    cleanup: NOOP_CLEANUP,
  });

  if (!shouldConfineProviderDriver(input.driver)) {
    return unconfined(
      `Provider "${input.driver}" manages its own native sandbox; skipping outer confinement to avoid double-sandboxing.`,
    );
  }

  const policy =
    input.policy ??
    (input.workspaceConfined === true
      ? "enabled"
      : input.workspaceConfined === false
        ? "disabled"
        : resolveProviderConfinementPolicy(input.hostEnv ?? process.env));

  if (policy === "disabled") {
    return unconfined("Provider process confinement is disabled.");
  }

  const workspacePath = input.workspacePath?.trim();
  if (!workspacePath) {
    return unconfined("Workspace path is required for provider process confinement.");
  }

  const effectiveHomeDir = input.homeDir ?? homedir();
  const envWritablePaths =
    input.env !== undefined
      ? providerOwnedWritablePathsFromEnv(input.env, {
          excludeHomeDir: effectiveHomeDir,
          ...(input.platform !== undefined ? { platform: input.platform } : {}),
        })
      : [];

  return await wrapProviderCommandWithConfinement({
    command: input.command,
    args: input.args,
    workspacePath,
    env: input.hostEnv ?? input.env,
    homeDir: effectiveHomeDir,
    allowedWritePaths: [...envWritablePaths, ...(input.allowedWritePaths ?? [])],
    allowedReadPaths: input.allowedReadPaths,
    protectedWorkspaceSubpaths: input.protectedWorkspaceSubpaths,
    extraProtectedWorkspaceSubpaths: input.extraProtectedWorkspaceSubpaths,
    deniedReadPaths: input.deniedReadPaths,
    tempDirs: input.tempDirs,
    allowNetwork: input.allowNetwork,
    policy,
    platform: input.platform,
    supportOverride: input.supportOverride,
    inspectPath: input.inspectPath,
    resolvePath: input.resolvePath,
    profileTempParentDir: input.profileTempParentDir,
  });
}
