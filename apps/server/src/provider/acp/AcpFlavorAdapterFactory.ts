// FILE: AcpFlavorAdapterFactory.ts
// Purpose: Bridges GenericAcpAdapter, built-in AcpFlavor presets, custom declarative ACP flavors,
//          and AcpRegistryClient discovery with authoritative BETA_ONLY_FEATURES Stable refusal
//          and scoped Effect Layer composition ready for ProviderAdapterRegistry.
// Layer: Provider ACP flavor engine
// Exports: AcpFlavorAdapterFactory, AcpFlavorAdapters, AcpFlavorAdapterFactoryError,
//          makeAcpFlavorAdapterFactory, makeAcpFlavorAdapterFactoryLayer,
//          AcpFlavorAdapterFactoryLive, makeAcpFlavorAdaptersLayer,
//          makeAcpExtendedProviderAdapterRegistryLayer, composeProviderRegistryAdapters,
//          toProviderRegistryAdapters, isCustomAcpProvidersEnabled, isReservedCoreProviderId.

import {
  ProviderKind,
  type ProviderInstanceId,
  type ProviderKind as ProviderKindType,
} from "@qooqi/contracts";
import {
  CUSTOM_ACP_PROVIDERS_BETA_FEATURE,
  isBetaFeatureEnabled as defaultIsBetaFeatureEnabled,
} from "@qooqi/shared/betaFeatures";
import type { QooqiDesktopFlavor } from "@qooqi/shared/desktopIdentity";
import { Effect, type FileSystem, Layer, Schema, type Scope, ServiceMap } from "effect";
import type { ChildProcessSpawner } from "effect/unstable/process";

import { SERVER_DESKTOP_FLAVOR } from "../../betaFeatureGate.ts";
import type { ServerConfig } from "../../config.ts";
import { ServerSettingsService } from "../../serverSettings.ts";
import { type ProviderAdapterError, ProviderUnsupportedError } from "../Errors.ts";
import {
  assertProviderAdapterConformance,
  providerAdapterConformanceIssues,
  providerAdapterRegistrationIssues,
} from "../providerAdapterConformance.ts";
import type { ProviderAdapterShape } from "../Services/ProviderAdapter.ts";
import {
  ProviderAdapterRegistry,
  type ProviderAdapterRegistryShape,
} from "../Services/ProviderAdapterRegistry.ts";
import {
  type AcpFlavorDefinition,
  type AcpFlavorDefinitionInput,
  decodeAcpFlavorDefinition,
  isAcpFlavorEnabledForDesktopFlavor,
} from "./AcpFlavor.ts";
import {
  type AcpFlavorCandidate,
  type AcpRegistryClient,
  type AcpRegistryClientOptions,
  type AcpRegistryLoadResult,
  type AcpRegistryRejectedEntry,
  createAcpRegistryClient,
  toAcpFlavorDefinition,
} from "./AcpRegistryClient.ts";
import { BUILTIN_ACP_FLAVORS, type BuiltinAcpFlavorId } from "./builtinAcpFlavors.ts";
import {
  type GenericAcpAdapterDeps,
  type GenericAcpAdapterShape,
  makeGenericAcpAdapter,
} from "./GenericAcpAdapter.ts";

const CORE_PROVIDER_IDS_LOWER: ReadonlySet<string> = new Set(
  ProviderKind.literals.map((provider) => provider.toLowerCase()),
);

export type AcpFlavorAdapterFactoryErrorCode =
  | "FEATURE_DISABLED"
  | "FLAVOR_NOT_FOUND"
  | "INVALID_FLAVOR"
  | "DUPLICATE_FLAVOR"
  | "CORE_PROVIDER_COLLISION"
  | "REGISTRY_URL_ERROR"
  | "CONFORMANCE_ERROR";

export class AcpFlavorAdapterFactoryError extends Schema.TaggedErrorClass<AcpFlavorAdapterFactoryError>()(
  "AcpFlavorAdapterFactoryError",
  {
    code: Schema.Literals([
      "FEATURE_DISABLED",
      "FLAVOR_NOT_FOUND",
      "INVALID_FLAVOR",
      "DUPLICATE_FLAVOR",
      "CORE_PROVIDER_COLLISION",
      "REGISTRY_URL_ERROR",
      "CONFORMANCE_ERROR",
    ]),
    flavorId: Schema.optional(Schema.String),
    detail: Schema.String,
    cause: Schema.optional(Schema.Defect),
  },
) {
  override get message(): string {
    return this.flavorId
      ? `ACP flavor adapter factory error [${this.code}] (${this.flavorId}): ${this.detail}`
      : `ACP flavor adapter factory error [${this.code}]: ${this.detail}`;
  }
}

export type AcpFlavorAdapterRequirements =
  | Scope.Scope
  | ChildProcessSpawner.ChildProcessSpawner
  | FileSystem.FileSystem
  | ServerConfig;

export interface AcpFlavorDiscoveryResult {
  readonly status: AcpRegistryLoadResult["status"];
  readonly fromCache: boolean;
  readonly flavors: ReadonlyArray<AcpFlavorDefinition>;
  readonly candidates: ReadonlyArray<AcpFlavorCandidate>;
  readonly rejectedEntries: ReadonlyArray<AcpRegistryRejectedEntry>;
  readonly skippedIds: ReadonlyArray<string>;
  readonly registeredIds: ReadonlyArray<string>;
  readonly fetchedAt?: number | undefined;
  readonly error?: string | undefined;
}

export interface AcpFlavorAdapterFactoryOptions {
  /** Overrides the active desktop flavor for authoritative Stable beta gating. */
  readonly desktopFlavor?: QooqiDesktopFlavor | "unknown" | undefined;
  /** Overrides beta feature predicate (defaults to shared `isBetaFeatureEnabled`). */
  readonly isBetaFeatureEnabled?:
    | ((feature: string, desktopFlavor: QooqiDesktopFlavor | "unknown") => boolean)
    | undefined;
  /** Whether to include the 5 built-in third-party ACP presets (default: `true`). */
  readonly includeBuiltins?: boolean | undefined;
  /** Optional subset of built-in preset IDs to include when `includeBuiltins` is true. */
  readonly enabledBuiltinIds?: ReadonlyArray<BuiltinAcpFlavorId> | undefined;
  /** Optional custom declarative ACP flavor specs (validated on pre-release, inert on Stable). */
  readonly customFlavors?:
    | ReadonlyArray<AcpFlavorDefinition | AcpFlavorDefinitionInput>
    | undefined;
  /** Optional pre-built ACP Registry client (for testing or shared cache). */
  readonly registryClient?: AcpRegistryClient | undefined;
  /** Options used when constructing the default `AcpRegistryClient`. */
  readonly registryClientOptions?: AcpRegistryClientOptions | undefined;
  /** Shared defaults forwarded to every `GenericAcpAdapter` created by this factory. */
  readonly defaultAdapterDeps?:
    | Omit<GenericAcpAdapterDeps, "desktopFlavor" | "isBetaFeatureEnabled">
    | undefined;
}

export interface AcpFlavorAdapterFactoryShape {
  readonly enabled: boolean;
  readonly desktopFlavor: QooqiDesktopFlavor | "unknown";
  readonly betaFeatureKey: typeof CUSTOM_ACP_PROVIDERS_BETA_FEATURE;
  readonly listFlavors: () => ReadonlyArray<AcpFlavorDefinition>;
  readonly getFlavor: (flavorId: string) => AcpFlavorDefinition | undefined;
  readonly registerCustomFlavor: (
    flavor: AcpFlavorDefinition | AcpFlavorDefinitionInput,
  ) => Effect.Effect<AcpFlavorDefinition, AcpFlavorAdapterFactoryError>;
  readonly discoverRegistryFlavors: (
    catalogUrl: string,
    options?: {
      readonly forceRefresh?: boolean | undefined;
      readonly register?: boolean | undefined;
    },
  ) => Effect.Effect<AcpFlavorDiscoveryResult, AcpFlavorAdapterFactoryError>;
  readonly createAdapter: (
    flavorOrId: string | AcpFlavorDefinition | AcpFlavorDefinitionInput,
    adapterDeps?: Partial<GenericAcpAdapterDeps>,
  ) => Effect.Effect<
    GenericAcpAdapterShape,
    AcpFlavorAdapterFactoryError,
    AcpFlavorAdapterRequirements
  >;
  readonly buildAllAdapters: (options?: {
    readonly flavorIds?: ReadonlyArray<string> | undefined;
    readonly adapterDeps?: Partial<GenericAcpAdapterDeps> | undefined;
  }) => Effect.Effect<
    ReadonlyArray<GenericAcpAdapterShape>,
    AcpFlavorAdapterFactoryError,
    AcpFlavorAdapterRequirements
  >;
  readonly clearRegistryCache: () => void;
}

export class AcpFlavorAdapterFactory extends ServiceMap.Service<
  AcpFlavorAdapterFactory,
  AcpFlavorAdapterFactoryShape
>()("qooqi/provider/acp/AcpFlavorAdapterFactory") {}

export interface AcpFlavorAdaptersBundleShape {
  readonly enabled: boolean;
  readonly desktopFlavor: QooqiDesktopFlavor | "unknown";
  readonly betaFeatureKey: typeof CUSTOM_ACP_PROVIDERS_BETA_FEATURE;
  readonly flavors: ReadonlyArray<AcpFlavorDefinition>;
  readonly adapters: ReadonlyArray<GenericAcpAdapterShape>;
  readonly registryAdapters: ReadonlyArray<ProviderAdapterShape<ProviderAdapterError>>;
  readonly getByFlavorId: (flavorId: string) => GenericAcpAdapterShape | undefined;
}

export class AcpFlavorAdapters extends ServiceMap.Service<
  AcpFlavorAdapters,
  AcpFlavorAdaptersBundleShape
>()("qooqi/provider/acp/AcpFlavorAdapters") {}

export interface AcpFlavorAdaptersLayerOptions extends AcpFlavorAdapterFactoryOptions {
  /** Optional HTTPS ACP Registry catalog URLs discovered and registered on pre-release builds. */
  readonly catalogUrls?: ReadonlyArray<string> | undefined;
  /** Optional explicit subset of flavor IDs to instantiate into adapters. */
  readonly flavorIds?: ReadonlyArray<string> | undefined;
  /** Per-adapter dependency overrides forwarded to `makeGenericAcpAdapter`. */
  readonly adapterDeps?: Partial<GenericAcpAdapterDeps> | undefined;
}

/**
 * Authoritative beta gate for `customAcpProviders`.
 * Always returns `false` on Stable (`"production"`).
 */
export function isCustomAcpProvidersEnabled(
  desktopFlavor: QooqiDesktopFlavor | "unknown" = SERVER_DESKTOP_FLAVOR,
  predicate: (
    feature: string,
    flavor: QooqiDesktopFlavor | "unknown",
  ) => boolean = defaultIsBetaFeatureEnabled,
): boolean {
  return predicate(CUSTOM_ACP_PROVIDERS_BETA_FEATURE, desktopFlavor);
}

/** True when `flavorId` collides (case-insensitively) with a core built-in Qooqi provider ID. */
export function isReservedCoreProviderId(flavorId: string): boolean {
  return CORE_PROVIDER_IDS_LOWER.has(flavorId.trim().toLowerCase());
}

function featureDisabledError(operation: string, flavorId?: string): AcpFlavorAdapterFactoryError {
  return new AcpFlavorAdapterFactoryError({
    code: "FEATURE_DISABLED",
    ...(flavorId !== undefined ? { flavorId } : {}),
    detail: `Custom and declarative ACP providers (${CUSTOM_ACP_PROVIDERS_BETA_FEATURE}) are disabled on Stable builds (${operation}).`,
  });
}

function toRegistryAdapterShape(
  adapter: GenericAcpAdapterShape,
): ProviderAdapterShape<ProviderAdapterError> {
  return adapter as unknown as ProviderAdapterShape<ProviderAdapterError>;
}

/**
 * Verifies conformance and uniqueness of instantiated `GenericAcpAdapterShape` adapters
 * and returns them typed for `ProviderAdapterRegistry` registration.
 */
export function toProviderRegistryAdapters(
  adapters: ReadonlyArray<GenericAcpAdapterShape>,
): ReadonlyArray<ProviderAdapterShape<ProviderAdapterError>> {
  const registryAdapters = adapters.map(toRegistryAdapterShape);
  for (const adapter of registryAdapters) {
    assertProviderAdapterConformance(adapter);
  }
  const duplicateIssues = providerAdapterRegistrationIssues(registryAdapters);
  if (duplicateIssues.length > 0) {
    const detail = duplicateIssues
      .map((issue) => `${issue.provider} at index ${issue.duplicateIndex}`)
      .join(", ");
    throw new AcpFlavorAdapterFactoryError({
      code: "DUPLICATE_FLAVOR",
      detail: `Duplicate ACP adapter registrations: ${detail}.`,
    });
  }
  return registryAdapters;
}

/**
 * Composes core built-in provider adapters with enabled ACP flavor adapters into one
 * deduplicated, conformance-checked array ready for `ProviderAdapterRegistry`.
 * Rejects any ACP adapter whose ID collides with a core adapter.
 */
export function composeProviderRegistryAdapters(
  coreAdapters: ReadonlyArray<ProviderAdapterShape<ProviderAdapterError>>,
  acpAdapters: ReadonlyArray<GenericAcpAdapterShape> | AcpFlavorAdaptersBundleShape,
): ReadonlyArray<ProviderAdapterShape<ProviderAdapterError>> {
  const extraAdapters = "adapters" in acpAdapters ? acpAdapters.adapters : acpAdapters;
  if (extraAdapters.length === 0) {
    return [...coreAdapters];
  }
  const coreIdsLower = new Set(coreAdapters.map((adapter) => adapter.provider.toLowerCase()));
  for (const acpAdapter of extraAdapters) {
    if (
      coreIdsLower.has(acpAdapter.provider.toLowerCase()) ||
      isReservedCoreProviderId(acpAdapter.provider)
    ) {
      throw new AcpFlavorAdapterFactoryError({
        code: "CORE_PROVIDER_COLLISION",
        flavorId: acpAdapter.provider,
        detail: `ACP flavor '${acpAdapter.provider}' cannot shadow core built-in provider.`,
      });
    }
  }
  const merged = [...coreAdapters, ...toProviderRegistryAdapters(extraAdapters)];
  const duplicateIssues = providerAdapterRegistrationIssues(merged);
  if (duplicateIssues.length > 0) {
    const detail = duplicateIssues
      .map((issue) => `${issue.provider} at index ${issue.duplicateIndex}`)
      .join(", ");
    throw new AcpFlavorAdapterFactoryError({
      code: "DUPLICATE_FLAVOR",
      detail: `Duplicate provider adapter registrations: ${detail}.`,
    });
  }
  return merged;
}

function selectBuiltinFlavors(
  includeBuiltins: boolean,
  enabledBuiltinIds: ReadonlyArray<BuiltinAcpFlavorId> | undefined,
): ReadonlyArray<AcpFlavorDefinition> {
  if (!includeBuiltins) return [];
  if (enabledBuiltinIds === undefined) return BUILTIN_ACP_FLAVORS;
  const allowSet = new Set<string>(enabledBuiltinIds);
  return BUILTIN_ACP_FLAVORS.filter((flavor) => allowSet.has(flavor.id));
}

function isFlavorAllowedForHost(
  flavor: AcpFlavorDefinition,
  desktopFlavor: QooqiDesktopFlavor | "unknown",
  checkBeta: (feature: string, desktopFlavor: QooqiDesktopFlavor | "unknown") => boolean,
): boolean {
  if (!checkBeta(CUSTOM_ACP_PROVIDERS_BETA_FEATURE, desktopFlavor)) {
    return false;
  }
  if (flavor.betaFeatureKey === null) {
    return isAcpFlavorEnabledForDesktopFlavor(flavor, desktopFlavor);
  }
  return checkBeta(flavor.betaFeatureKey, desktopFlavor);
}

/**
 * Creates a clean-room factory bridging `BUILTIN_ACP_FLAVORS`, custom declarative
 * `AcpFlavorDefinition` specs, `AcpRegistryClient`, and `GenericAcpAdapter`.
 *
 * On Stable (`"production"`), the factory stays 100% inert: persisted custom flavors
 * are never activated, registry discovery performs zero network I/O, `listFlavors()`
 * returns `[]`, `buildAllAdapters()` returns `[]`, and mutating/instantiation methods
 * fail authoritatively with `AcpFlavorAdapterFactoryError(code: "FEATURE_DISABLED")`.
 */
export function makeAcpFlavorAdapterFactory(
  options: AcpFlavorAdapterFactoryOptions = {},
): Effect.Effect<AcpFlavorAdapterFactoryShape, AcpFlavorAdapterFactoryError> {
  return Effect.gen(function* () {
    const desktopFlavor = options.desktopFlavor ?? SERVER_DESKTOP_FLAVOR;
    const checkBeta = options.isBetaFeatureEnabled ?? defaultIsBetaFeatureEnabled;
    const enabled = isCustomAcpProvidersEnabled(desktopFlavor, checkBeta);

    // Authoritative Stable gate: stay 100% inert with zero I/O, zero validation/activation of
    // persisted custom flavors, and zero registry client construction.
    if (!enabled) {
      return {
        enabled: false,
        desktopFlavor,
        betaFeatureKey: CUSTOM_ACP_PROVIDERS_BETA_FEATURE,
        listFlavors: () => [],
        getFlavor: () => undefined,
        registerCustomFlavor: (flavor) => {
          const rawId =
            typeof flavor === "object" && flavor !== null && "id" in flavor
              ? typeof flavor.id === "string"
                ? flavor.id
                : undefined
              : undefined;
          return Effect.fail(featureDisabledError("registerCustomFlavor", rawId));
        },
        discoverRegistryFlavors: () =>
          Effect.succeed({
            status: "disabled",
            fromCache: false,
            flavors: [],
            candidates: [],
            rejectedEntries: [],
            skippedIds: [],
            registeredIds: [],
            error: `ACP Registry is disabled on Stable builds (gated by '${CUSTOM_ACP_PROVIDERS_BETA_FEATURE}').`,
          } satisfies AcpFlavorDiscoveryResult),
        createAdapter: (flavorOrId) => {
          const flavorId =
            typeof flavorOrId === "string"
              ? flavorOrId
              : typeof flavorOrId.id === "string"
                ? flavorOrId.id
                : undefined;
          return Effect.fail(featureDisabledError("createAdapter", flavorId));
        },
        buildAllAdapters: () => Effect.succeed([]),
        clearRegistryCache: () => undefined,
      } satisfies AcpFlavorAdapterFactoryShape;
    }

    const byId = new Map<string, AcpFlavorDefinition>();
    const byLowerId = new Map<string, string>();
    const registryClient =
      options.registryClient ??
      createAcpRegistryClient({
        ...options.registryClientOptions,
        desktopFlavor,
      });

    const insertFlavor = (
      rawFlavor: AcpFlavorDefinition | AcpFlavorDefinitionInput,
    ): Effect.Effect<AcpFlavorDefinition, AcpFlavorAdapterFactoryError> =>
      Effect.gen(function* () {
        const flavor = yield* decodeAcpFlavorDefinition(rawFlavor).pipe(
          Effect.mapError(
            (cause) =>
              new AcpFlavorAdapterFactoryError({
                code: "INVALID_FLAVOR",
                ...(cause.flavorId !== undefined ? { flavorId: cause.flavorId } : {}),
                detail: cause.message,
                cause,
              }),
          ),
        );
        if (isReservedCoreProviderId(flavor.id)) {
          return yield* new AcpFlavorAdapterFactoryError({
            code: "CORE_PROVIDER_COLLISION",
            flavorId: flavor.id,
            detail: `ACP flavor '${flavor.id}' cannot shadow core built-in provider.`,
          });
        }
        const normalizedId = flavor.id.toLowerCase();
        const existingId = byLowerId.get(normalizedId);
        if (existingId !== undefined) {
          return yield* new AcpFlavorAdapterFactoryError({
            code: "DUPLICATE_FLAVOR",
            flavorId: flavor.id,
            detail:
              existingId === flavor.id
                ? `Duplicate ACP flavor id '${flavor.id}'.`
                : `ACP flavor id '${flavor.id}' collides case-insensitively with '${existingId}'.`,
          });
        }
        byLowerId.set(normalizedId, flavor.id);
        byId.set(flavor.id, flavor);
        return flavor;
      });

    const builtins = selectBuiltinFlavors(
      options.includeBuiltins !== false,
      options.enabledBuiltinIds,
    );
    for (const builtin of builtins) {
      yield* insertFlavor(builtin);
    }
    for (const custom of options.customFlavors ?? []) {
      yield* insertFlavor(custom);
    }

    const listFlavors = (): ReadonlyArray<AcpFlavorDefinition> =>
      Array.from(byId.values()).filter((flavor) =>
        isFlavorAllowedForHost(flavor, desktopFlavor, checkBeta),
      );

    const getFlavor = (flavorId: string): AcpFlavorDefinition | undefined => {
      const flavor = byId.get(flavorId);
      if (!flavor) return undefined;
      return isFlavorAllowedForHost(flavor, desktopFlavor, checkBeta) ? flavor : undefined;
    };

    const registerCustomFlavor: AcpFlavorAdapterFactoryShape["registerCustomFlavor"] = (flavor) =>
      insertFlavor(flavor);

    const discoverRegistryFlavors: AcpFlavorAdapterFactoryShape["discoverRegistryFlavors"] = (
      catalogUrl,
      discoverOptions,
    ) =>
      registryClient.loadCatalog(catalogUrl, { forceRefresh: discoverOptions?.forceRefresh }).pipe(
        Effect.mapError(
          (cause) =>
            new AcpFlavorAdapterFactoryError({
              code: "REGISTRY_URL_ERROR",
              detail: cause.message,
              cause,
            }),
        ),
        Effect.map((result) => {
          const flavors: AcpFlavorDefinition[] = [];
          const skippedIds: string[] = [];
          const registeredIds: string[] = [];
          const shouldRegister = discoverOptions?.register === true;

          for (const candidate of result.candidates) {
            const normalizedId = candidate.id.toLowerCase();
            if (isReservedCoreProviderId(candidate.id) || byLowerId.has(normalizedId)) {
              skippedIds.push(candidate.id);
              continue;
            }
            const definition = toAcpFlavorDefinition(candidate);
            flavors.push(definition);
            if (shouldRegister) {
              byLowerId.set(normalizedId, definition.id);
              byId.set(definition.id, definition);
              registeredIds.push(definition.id);
            }
          }

          return {
            status: result.status,
            fromCache: result.fromCache,
            flavors,
            candidates: result.candidates,
            rejectedEntries: result.rejectedEntries,
            skippedIds,
            registeredIds,
            ...(result.fetchedAt !== undefined ? { fetchedAt: result.fetchedAt } : {}),
            ...(result.error !== undefined ? { error: result.error } : {}),
          } satisfies AcpFlavorDiscoveryResult;
        }),
      );

    const createAdapter: AcpFlavorAdapterFactoryShape["createAdapter"] = (
      flavorOrId,
      adapterDeps,
    ) =>
      Effect.gen(function* () {
        let flavor: AcpFlavorDefinition;
        if (typeof flavorOrId === "string") {
          const resolved = byId.get(flavorOrId);
          if (!resolved) {
            return yield* new AcpFlavorAdapterFactoryError({
              code: "FLAVOR_NOT_FOUND",
              flavorId: flavorOrId,
              detail: `ACP flavor '${flavorOrId}' is not registered.`,
            });
          }
          flavor = resolved;
        } else {
          flavor = yield* decodeAcpFlavorDefinition(flavorOrId).pipe(
            Effect.mapError(
              (cause) =>
                new AcpFlavorAdapterFactoryError({
                  code: "INVALID_FLAVOR",
                  ...(cause.flavorId !== undefined ? { flavorId: cause.flavorId } : {}),
                  detail: cause.message,
                  cause,
                }),
            ),
          );
          if (isReservedCoreProviderId(flavor.id)) {
            return yield* new AcpFlavorAdapterFactoryError({
              code: "CORE_PROVIDER_COLLISION",
              flavorId: flavor.id,
              detail: `ACP flavor '${flavor.id}' cannot shadow core built-in provider.`,
            });
          }
        }

        if (!isFlavorAllowedForHost(flavor, desktopFlavor, checkBeta)) {
          return yield* featureDisabledError("createAdapter", flavor.id);
        }

        const mergedDeps: GenericAcpAdapterDeps = {
          ...options.defaultAdapterDeps,
          ...adapterDeps,
          desktopFlavor,
          isBetaFeatureEnabled: checkBeta,
        };
        const adapter = yield* makeGenericAcpAdapter(flavor, mergedDeps).pipe(
          Effect.mapError(
            (cause) =>
              new AcpFlavorAdapterFactoryError({
                code: "INVALID_FLAVOR",
                flavorId: flavor.id,
                detail: cause.message,
                cause,
              }),
          ),
        );

        const conformanceIssues = providerAdapterConformanceIssues(toRegistryAdapterShape(adapter));
        if (conformanceIssues.length > 0) {
          const issueText = conformanceIssues
            .map((issue) =>
              issue.capability
                ? `${issue.capability} requires ${issue.missingMethod}()`
                : `missing ${issue.missingMethod}()`,
            )
            .join(", ");
          return yield* new AcpFlavorAdapterFactoryError({
            code: "CONFORMANCE_ERROR",
            flavorId: flavor.id,
            detail: `Constructed ACP adapter failed ProviderAdapter conformance: ${issueText}.`,
          });
        }

        return adapter;
      });

    const buildAllAdapters: AcpFlavorAdapterFactoryShape["buildAllAdapters"] = (buildOptions) =>
      Effect.gen(function* () {
        const targetIds = buildOptions?.flavorIds ?? listFlavors().map((flavor) => flavor.id);
        const seen = new Set<string>();
        const built: GenericAcpAdapterShape[] = [];
        for (const flavorId of targetIds) {
          if (seen.has(flavorId)) continue;
          seen.add(flavorId);
          built.push(yield* createAdapter(flavorId, buildOptions?.adapterDeps));
        }
        return built;
      });

    return {
      enabled: true,
      desktopFlavor,
      betaFeatureKey: CUSTOM_ACP_PROVIDERS_BETA_FEATURE,
      listFlavors,
      getFlavor,
      registerCustomFlavor,
      discoverRegistryFlavors,
      createAdapter,
      buildAllAdapters,
      clearRegistryCache: () => {
        registryClient.clearCache();
      },
    } satisfies AcpFlavorAdapterFactoryShape;
  });
}

export function makeAcpFlavorAdapterFactoryLayer(
  options?: AcpFlavorAdapterFactoryOptions,
): Layer.Layer<AcpFlavorAdapterFactory, AcpFlavorAdapterFactoryError> {
  return Layer.effect(AcpFlavorAdapterFactory, makeAcpFlavorAdapterFactory(options));
}

export const AcpFlavorAdapterFactoryLive = makeAcpFlavorAdapterFactoryLayer();

/**
 * Scoped Effect Layer that builds all enabled declarative ACP flavor adapters (from built-in
 * presets, custom specs, and optional ACP Registry catalog URLs) and exposes them as a
 * conformant, teardown-safe bundle ready for `ProviderAdapterRegistry`.
 *
 * On Stable (`"production"`), builds an empty bundle with ZERO I/O, ZERO network calls,
 * and ZERO adapter allocations.
 */
export function makeAcpFlavorAdaptersLayer(
  options: AcpFlavorAdaptersLayerOptions = {},
): Layer.Layer<
  AcpFlavorAdapters,
  AcpFlavorAdapterFactoryError,
  Exclude<AcpFlavorAdapterRequirements, Scope.Scope>
> {
  return Layer.effect(
    AcpFlavorAdapters,
    Effect.gen(function* () {
      const desktopFlavor = options.desktopFlavor ?? SERVER_DESKTOP_FLAVOR;
      const checkBeta = options.isBetaFeatureEnabled ?? defaultIsBetaFeatureEnabled;
      const enabled = isCustomAcpProvidersEnabled(desktopFlavor, checkBeta);

      if (!enabled) {
        return {
          enabled: false,
          desktopFlavor,
          betaFeatureKey: CUSTOM_ACP_PROVIDERS_BETA_FEATURE,
          flavors: [],
          adapters: [],
          registryAdapters: [],
          getByFlavorId: () => undefined,
        } satisfies AcpFlavorAdaptersBundleShape;
      }

      const factory = yield* makeAcpFlavorAdapterFactory(options);
      for (const catalogUrl of options.catalogUrls ?? []) {
        yield* factory.discoverRegistryFlavors(catalogUrl, { register: true });
      }
      const adapters = yield* factory.buildAllAdapters({
        flavorIds: options.flavorIds,
        adapterDeps: options.adapterDeps,
      });
      const registryAdapters = yield* Effect.try({
        try: () => toProviderRegistryAdapters(adapters),
        catch: (cause) =>
          cause instanceof AcpFlavorAdapterFactoryError
            ? cause
            : new AcpFlavorAdapterFactoryError({
                code: "CONFORMANCE_ERROR",
                detail: cause instanceof Error ? cause.message : String(cause),
                cause,
              }),
      });
      const byFlavorId = new Map<string, GenericAcpAdapterShape>(
        adapters.map((adapter) => [adapter.flavor.id, adapter]),
      );

      return {
        enabled: true,
        desktopFlavor,
        betaFeatureKey: CUSTOM_ACP_PROVIDERS_BETA_FEATURE,
        flavors: adapters.map((adapter) => adapter.flavor),
        adapters,
        registryAdapters,
        getByFlavorId: (flavorId) => byFlavorId.get(flavorId),
      } satisfies AcpFlavorAdaptersBundleShape;
    }),
  );
}

/**
 * Effect Layer extending an upstream `ProviderAdapterRegistry` with scoped `AcpFlavorAdapters`.
 *
 * - On Stable (`!acpBundle.enabled` or empty adapter bundle), returns the upstream
 *   `ProviderAdapterRegistry` verbatim with zero wrapper overhead or behavior change.
 * - On pre-release builds, exposes enabled ACP flavors via `getByProvider`, `listProviders`,
 *   `getByInstance`, and `listInstances` while keeping core built-in providers strictly higher
 *   precedence.
 */
export function makeAcpExtendedProviderAdapterRegistryLayer(): Layer.Layer<
  ProviderAdapterRegistry,
  never,
  ProviderAdapterRegistry | AcpFlavorAdapters | ServerSettingsService
> {
  return Layer.effect(
    ProviderAdapterRegistry,
    Effect.gen(function* () {
      const upstream = yield* ProviderAdapterRegistry;
      const acpBundle = yield* AcpFlavorAdapters;
      const serverSettings = yield* ServerSettingsService;

      if (!acpBundle.enabled || acpBundle.adapters.length === 0) {
        return upstream;
      }

      const acpById = new Map<string, ProviderAdapterShape<ProviderAdapterError>>(
        acpBundle.adapters
          .filter((adapter) => !isReservedCoreProviderId(adapter.flavor.id))
          .map((adapter) => [adapter.flavor.id, toRegistryAdapterShape(adapter)]),
      );

      const getByProvider: ProviderAdapterRegistryShape["getByProvider"] = (provider) =>
        upstream.getByProvider(provider).pipe(
          Effect.catchTag("ProviderUnsupportedError", (upstreamError) => {
            const acpAdapter = acpById.get(provider);
            return acpAdapter ? Effect.succeed(acpAdapter) : Effect.fail(upstreamError);
          }),
        );

      const listProviders: ProviderAdapterRegistryShape["listProviders"] = () =>
        upstream.listProviders().pipe(
          Effect.map((coreProviders) => {
            const seen = new Set<string>(coreProviders);
            const combined: ProviderKindType[] = [...coreProviders];
            for (const flavorId of acpById.keys()) {
              if (!seen.has(flavorId)) {
                seen.add(flavorId);
                combined.push(flavorId as ProviderKindType);
              }
            }
            return combined;
          }),
        );

      const getByInstance: NonNullable<ProviderAdapterRegistryShape["getByInstance"]> = (
        instanceId,
        lookupOptions,
      ) => {
        const resolveAcpInstance = serverSettings.getSettings.pipe(
          Effect.flatMap((settings) => {
            const configured = settings.providerInstances[instanceId];
            if (configured !== undefined) {
              if (configured.enabled === false && lookupOptions?.allowDisabled !== true) {
                return Effect.fail(new ProviderUnsupportedError({ provider: instanceId }));
              }
              const adapter = acpById.get(configured.driver);
              return adapter
                ? Effect.succeed(adapter)
                : Effect.fail(new ProviderUnsupportedError({ provider: instanceId }));
            }
            const directAdapter = acpById.get(instanceId);
            return directAdapter
              ? Effect.succeed(directAdapter)
              : Effect.fail(new ProviderUnsupportedError({ provider: instanceId }));
          }),
          Effect.mapError((cause) =>
            cause instanceof ProviderUnsupportedError
              ? cause
              : new ProviderUnsupportedError({ provider: instanceId, cause }),
          ),
        );

        if (!upstream.getByInstance) {
          return resolveAcpInstance;
        }
        return upstream
          .getByInstance(instanceId, lookupOptions)
          .pipe(Effect.catchTag("ProviderUnsupportedError", () => resolveAcpInstance));
      };

      const listInstances: NonNullable<ProviderAdapterRegistryShape["listInstances"]> = () =>
        Effect.gen(function* () {
          const coreInstances = upstream.listInstances ? yield* upstream.listInstances() : [];
          const settings = yield* serverSettings.getSettings.pipe(Effect.option);
          const seen = new Set<string>(coreInstances);
          const combined: ProviderInstanceId[] = [...coreInstances];
          const disabledDefaultDrivers = new Set<string>();

          if (settings._tag === "Some") {
            for (const [instanceId, config] of Object.entries(settings.value.providerInstances)) {
              if (!acpById.has(config.driver)) continue;
              if (config.enabled === false) {
                if (instanceId === config.driver) {
                  disabledDefaultDrivers.add(config.driver);
                }
                continue;
              }
              if (!seen.has(instanceId)) {
                seen.add(instanceId);
                combined.push(instanceId as ProviderInstanceId);
              }
            }
          }

          for (const flavorId of acpById.keys()) {
            if (!disabledDefaultDrivers.has(flavorId) && !seen.has(flavorId)) {
              seen.add(flavorId);
              combined.push(flavorId as ProviderInstanceId);
            }
          }

          return combined;
        });

      return {
        getByProvider,
        listProviders,
        getByInstance,
        listInstances,
      } satisfies ProviderAdapterRegistryShape;
    }),
  );
}
