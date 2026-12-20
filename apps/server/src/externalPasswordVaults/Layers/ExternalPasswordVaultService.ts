// FILE: ExternalPasswordVaultService.ts
// Purpose: Effect Layer wiring `ExternalPasswordVaultService` with authoritative Stable beta gating,
//          least-privilege 1Password & Bitwarden connectors, strict origin matching, and blind autofill.
// Layer: Server external password vaults service implementation

import {
  ExternalVaultConfig,
  type ExternalVaultConfigInput,
  type ExternalVaultProviderKind,
} from "@qooqi/contracts";
import { Effect, Layer, Schema } from "effect";

import {
  createExternalPasswordVaultsDisabledError,
  isExternalPasswordVaultsBetaEnabled,
  type ExternalPasswordVaultDesktopFlavor,
} from "../betaGate.ts";
import { createBitwardenConnector } from "../bitwardenConnector.ts";
import { executeBlindAutofill } from "../blindAutofillGuard.ts";
import type { VaultCliRunner } from "../cliProcessRunner.ts";
import type { ExternalVaultConnector } from "../connectorTypes.ts";
import { ExternalPasswordVaultError, scrubVaultDiagnosticText } from "../errors.ts";
import { createOnePasswordConnector } from "../onePasswordConnector.ts";
import { matchAnyItemOriginParsed, parseStrictOrigin } from "../originMatcher.ts";
import {
  ExternalPasswordVaultService,
  type ExternalPasswordVaultServiceShape,
} from "../Services/ExternalPasswordVaultService.ts";

export interface MakeExternalPasswordVaultServiceOptions {
  /** Explicit desktop flavor override for beta-gate evaluation (primarily for tests). */
  readonly desktopFlavor?: ExternalPasswordVaultDesktopFlavor | undefined;
  /** Explicit disable override; cannot override a Stable (`production`) refusal. */
  readonly enabled?: boolean | undefined;
  /** Injectable process runner for deterministic CLI testing. */
  readonly cliRunner?: VaultCliRunner | undefined;
  /** Base environment passed into `buildVaultCliEnvironment` (primarily for tests). */
  readonly baseEnv?: NodeJS.ProcessEnv | undefined;
  /** Platform override for process runtime boundary (primarily for tests). */
  readonly platform?: NodeJS.Platform | undefined;
  /** Optional custom connector overrides per provider (primarily for tests). */
  readonly connectors?:
    | Partial<Record<ExternalVaultProviderKind, ExternalVaultConnector>>
    | undefined;
}

function toExternalPasswordVaultError(cause: unknown): ExternalPasswordVaultError {
  if (cause instanceof ExternalPasswordVaultError) return cause;
  const rawMessage = cause instanceof Error ? cause.message : String(cause);
  return new ExternalPasswordVaultError({
    code: "CLI_EXECUTION_FAILED",
    message: scrubVaultDiagnosticText(rawMessage),
  });
}

function decodeConfig(raw: ExternalVaultConfigInput): ExternalVaultConfig {
  try {
    return Schema.decodeUnknownSync(ExternalVaultConfig)(raw);
  } catch (cause) {
    throw new ExternalPasswordVaultError({
      code: "INVALID_CONFIG",
      message: "Invalid external password vault configuration.",
      cause,
    });
  }
}

export const makeExternalPasswordVaultService = (
  options: MakeExternalPasswordVaultServiceOptions = {},
): Effect.Effect<ExternalPasswordVaultServiceShape> =>
  Effect.sync(() => {
    // Strictly monotonic: callers may disable the feature, never override a Stable refusal.
    const enabled =
      isExternalPasswordVaultsBetaEnabled(options.desktopFlavor) && (options.enabled ?? true);

    const connectorOptions = {
      ...(options.cliRunner !== undefined ? { cliRunner: options.cliRunner } : {}),
      ...(options.baseEnv !== undefined ? { baseEnv: options.baseEnv } : {}),
      ...(options.platform !== undefined ? { platform: options.platform } : {}),
    };

    const connectors: Record<ExternalVaultProviderKind, ExternalVaultConnector> = {
      onepassword: options.connectors?.onepassword ?? createOnePasswordConnector(connectorOptions),
      bitwarden: options.connectors?.bitwarden ?? createBitwardenConnector(connectorOptions),
    };

    const resolveConnector = (config: ExternalVaultConfig): ExternalVaultConnector =>
      connectors[config.provider];

    const gateAsync = <A>(task: () => Promise<A>): Effect.Effect<A, ExternalPasswordVaultError> =>
      enabled
        ? Effect.tryPromise({
            try: task,
            catch: toExternalPasswordVaultError,
          })
        : Effect.fail(createExternalPasswordVaultsDisabledError());

    return {
      enabled,

      verifyVaultAccess: (rawConfig, signal) =>
        gateAsync(async () => {
          const config = decodeConfig(rawConfig);
          return await resolveConnector(config).verifyVaultAccess(config, signal);
        }),

      listItems: (rawConfig, signal) =>
        gateAsync(async () => {
          const config = decodeConfig(rawConfig);
          return await resolveConnector(config).listItems(config, signal);
        }),

      listItemsForOrigin: (rawConfig, targetOrigin, matchOptions, signal) =>
        gateAsync(async () => {
          const config = decodeConfig(rawConfig);
          // Call-site options may only narrow (never weaken) the vault config's origin policy.
          const allowLoopbackHttp =
            config.allowLoopbackHttp && (matchOptions?.allowLoopbackHttp ?? true);
          const mode =
            config.originMatchMode === "exact" || matchOptions?.mode === "exact"
              ? "exact"
              : "same-registrable-domain";

          const parsedTarget = parseStrictOrigin(targetOrigin, { allowLoopbackHttp });
          if (!parsedTarget.ok) {
            throw new ExternalPasswordVaultError({
              code: "INVALID_ORIGIN",
              message: parsedTarget.message,
              details: { reason: parsedTarget.reason },
            });
          }

          const items = await resolveConnector(config).listItems(config, signal);
          return items.filter(
            (item) =>
              matchAnyItemOriginParsed(item.origins, parsedTarget.origin, {
                mode,
                allowLoopbackHttp,
              }).matched,
          );
        }),

      getItemSummary: (rawConfig, itemId, signal) =>
        gateAsync(async () => {
          const config = decodeConfig(rawConfig);
          return await resolveConnector(config).getItemSummary(config, itemId, signal);
        }),

      blindAutofill: (input) =>
        gateAsync(async () => {
          const config = decodeConfig(input.config);
          return await executeBlindAutofill({
            connector: resolveConnector(config),
            config,
            request: input.request,
            applySecret: input.applySecret,
            desktopFlavor: options.desktopFlavor,
            enabled,
            signal: input.signal,
          });
        }),
    } satisfies ExternalPasswordVaultServiceShape;
  });

/** Configurable Effect Layer for `ExternalPasswordVaultService`. */
export const makeExternalPasswordVaultServiceLayer = (
  options: MakeExternalPasswordVaultServiceOptions = {},
): Layer.Layer<ExternalPasswordVaultService> =>
  Layer.effect(ExternalPasswordVaultService, makeExternalPasswordVaultService(options));

/** Live Effect Layer backed by `@qooqi/shared/processRuntime` and the host desktop flavor gate. */
export const ExternalPasswordVaultServiceLive = makeExternalPasswordVaultServiceLayer();
