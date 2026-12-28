import type {
  ProviderInstanceId,
  ProviderKind,
  ServerProviderStatus,
  ServerSettings,
} from "@qooqi/contracts";
import {
  deriveProviderInstances,
  deriveUnsupportedProviderInstances,
  type ResolvedProviderInstance,
  type UnsupportedProviderInstance,
} from "@qooqi/shared/providerInstances";

import {
  computeSleepGapMs,
  defaultMonotonicMs,
  DEFAULT_ACP_TURN_IDLE_SLEEP_GAP_THRESHOLD_MS,
} from "./acp/AcpTurnIdleWatchdog";
import { PROVIDER_COMMAND_TIMEOUT_DETAIL } from "./providerCliOutput";
import { orderProviderStatuses, withoutProviderAccountIdentity } from "./providerStatusCache";
import {
  isDefiniteProviderAuthRejection,
  isTransientProviderNetworkOrTimeoutError,
  providerStatusIdentityKey,
  providerStatusInstanceKey,
  providerTargetIdentityKey,
} from "./providerHealthParsing.ts";

type ProviderStatuses = ReadonlyArray<ServerProviderStatus>;
export const DISABLED_PROVIDER_STATUS_MESSAGE = "Provider is disabled in Qooqi settings.";
export const POST_WAKE_AUTH_GRACE_WINDOW_MS = 30_000;

export const PROVIDERS = [
  "codex",
  "claudeAgent",
  "cursor",
  "antigravity",
  "grok",
  "droid",
  "devin",
  "opencode",
  "pi",
  "omp",
] as const satisfies ReadonlyArray<ProviderKind>;

function comparableProviderVersionAdvisory(
  advisory: ServerProviderStatus["versionAdvisory"] | undefined,
): Omit<NonNullable<ServerProviderStatus["versionAdvisory"]>, "checkedAt"> | null {
  if (!advisory) {
    return null;
  }
  const { checkedAt: _checkedAt, ...comparableAdvisory } = advisory;
  return comparableAdvisory;
}

export function providerStatusesEqual(
  left: ReadonlyArray<ServerProviderStatus>,
  right: ReadonlyArray<ServerProviderStatus>,
): boolean {
  if (left.length !== right.length) {
    return false;
  }
  return left.every((status, index) => {
    const next = right[index];
    return (
      next !== undefined &&
      status.provider === next.provider &&
      (status.instanceId ?? null) === (next.instanceId ?? null) &&
      (status.driver ?? null) === (next.driver ?? null) &&
      (status.displayName ?? null) === (next.displayName ?? null) &&
      (status.enabled ?? null) === (next.enabled ?? null) &&
      status.status === next.status &&
      status.available === next.available &&
      status.authStatus === next.authStatus &&
      (status.authType ?? null) === (next.authType ?? null) &&
      (status.authLabel ?? null) === (next.authLabel ?? null) &&
      (status.accountEmail ?? null) === (next.accountEmail ?? null) &&
      (status.accountOrganization ?? null) === (next.accountOrganization ?? null) &&
      status.voiceTranscriptionAvailable === next.voiceTranscriptionAvailable &&
      status.supportsAutoRuntimeMode === next.supportsAutoRuntimeMode &&
      (status.autoRuntimeModeBinaryPath ?? null) === (next.autoRuntimeModeBinaryPath ?? null) &&
      (status.version ?? null) === (next.version ?? null) &&
      (status.message ?? null) === (next.message ?? null) &&
      JSON.stringify(comparableProviderVersionAdvisory(status.versionAdvisory)) ===
        JSON.stringify(comparableProviderVersionAdvisory(next.versionAdvisory)) &&
      JSON.stringify(status.updateState ?? null) === JSON.stringify(next.updateState ?? null)
    );
  });
}

function isTransientProviderCommandTimeout(status: ServerProviderStatus): boolean {
  const message = status.message ?? "";
  const describesTimeout =
    message.includes(PROVIDER_COMMAND_TIMEOUT_DETAIL) || /\btimed out\b/i.test(message);
  return status.status !== "ready" && status.authStatus === "unknown" && describesTimeout;
}

function wasPreviouslyUsableProviderStatus(status: ServerProviderStatus): boolean {
  return status.available && status.status === "ready";
}

function preservePreviousReadyStatus(
  previous: ServerProviderStatus,
  next: ServerProviderStatus,
): ServerProviderStatus {
  // A single slow or post-wake transient CLI probe should not make an already
  // usable provider look broken. The previous update advisory is network-backed
  // evidence, though, so it must not survive a probe that could not confirm the
  // installed version. Keep the account label tied to a confirmed login as well.
  const stabilizedStatus = {
    ...withoutProviderAccountIdentity(previous),
    checkedAt: next.checkedAt,
    ...(next.updateState !== undefined ? { updateState: next.updateState } : {}),
  };
  return previous.versionAdvisory
    ? suppressProviderVersionAdvisory(stabilizedStatus)
    : stabilizedStatus;
}

export function stabilizeProviderStatusesAgainstTransientTimeouts(
  previousStatuses: ReadonlyArray<ServerProviderStatus>,
  nextStatuses: ReadonlyArray<ServerProviderStatus>,
): ReadonlyArray<ServerProviderStatus> {
  if (previousStatuses.length === 0) {
    return nextStatuses;
  }

  const previousByInstance = new Map(
    previousStatuses.map((status) => [providerStatusIdentityKey(status), status] as const),
  );

  return nextStatuses.map((status) => {
    const previous = previousByInstance.get(providerStatusIdentityKey(status));
    if (
      !previous ||
      !wasPreviouslyUsableProviderStatus(previous) ||
      !isTransientProviderCommandTimeout(status)
    ) {
      return status;
    }

    return preservePreviousReadyStatus(previous, status);
  });
}

export interface ProviderPostWakeGraceTrackerOptions {
  readonly nowWallMs?: () => number;
  readonly nowMonotonicMs?: () => number;
  readonly graceWindowMs?: number;
  readonly sleepGapThresholdMs?: number;
  /** Maximum consecutive transient network/DNS failures graced outside a wake jump (default 1). */
  readonly maxTransientFailuresWithoutWake?: number;
}

export interface ProviderPostWakeGraceTracker {
  readonly stabilize: (
    previousStatuses: ReadonlyArray<ServerProviderStatus>,
    nextStatuses: ReadonlyArray<ServerProviderStatus>,
  ) => ReadonlyArray<ServerProviderStatus>;
  readonly isInWakeGraceWindow: () => boolean;
}

/**
 * Tracks host clock-jump / wake events and per-instance transient probe failure
 * streaks so previously ready/authenticated providers retain their cached ready
 * status during a bounded post-wake / network-blip grace window, while definite
 * auth rejections (401/403/revoked/signed-out) always surface immediately.
 */
export function createProviderPostWakeGraceTracker(
  options: ProviderPostWakeGraceTrackerOptions = {},
): ProviderPostWakeGraceTracker {
  const nowWallMs = options.nowWallMs ?? Date.now;
  const nowMonotonicMs = options.nowMonotonicMs ?? defaultMonotonicMs;
  const graceWindowMs = Math.max(0, options.graceWindowMs ?? POST_WAKE_AUTH_GRACE_WINDOW_MS);
  const sleepGapThresholdMs = Math.max(
    0,
    options.sleepGapThresholdMs ?? DEFAULT_ACP_TURN_IDLE_SLEEP_GAP_THRESHOLD_MS,
  );
  const maxTransientFailuresWithoutWake = Math.max(0, options.maxTransientFailuresWithoutWake ?? 1);

  let checkpoint = {
    wallClockMs: nowWallMs(),
    monotonicMs: nowMonotonicMs(),
  };
  let wakeGraceUntilMonotonicMs = -Infinity;
  const transientStateByInstance = new Map<
    string,
    { readonly firstFailureMonotonicMs: number; readonly consecutiveFailures: number }
  >();

  const advanceClock = (): { readonly monoNow: number; readonly inWakeGrace: boolean } => {
    const current = {
      wallClockMs: nowWallMs(),
      monotonicMs: nowMonotonicMs(),
    };
    const sleepGapMs = computeSleepGapMs({
      previous: checkpoint,
      current,
      thresholdMs: sleepGapThresholdMs,
    });
    checkpoint = current;
    if (sleepGapMs > 0) {
      wakeGraceUntilMonotonicMs = current.monotonicMs + graceWindowMs;
    }
    return {
      monoNow: current.monotonicMs,
      inWakeGrace: current.monotonicMs <= wakeGraceUntilMonotonicMs,
    };
  };

  return {
    isInWakeGraceWindow(): boolean {
      return advanceClock().inWakeGrace;
    },
    stabilize(
      previousStatuses: ReadonlyArray<ServerProviderStatus>,
      nextStatuses: ReadonlyArray<ServerProviderStatus>,
    ): ReadonlyArray<ServerProviderStatus> {
      const { monoNow, inWakeGrace } = advanceClock();
      if (previousStatuses.length === 0) {
        return nextStatuses;
      }

      const previousByInstance = new Map(
        previousStatuses.map((status) => [providerStatusIdentityKey(status), status] as const),
      );

      return nextStatuses.map((status) => {
        const key = providerStatusIdentityKey(status);
        const previous = previousByInstance.get(key);

        if (status.status === "ready" && status.available) {
          transientStateByInstance.delete(key);
          return status;
        }

        // Definite auth rejections (401/403/revoked/signed out) must always
        // surface immediately, even inside a post-wake grace window.
        if (
          status.authStatus === "unauthenticated" ||
          isDefiniteProviderAuthRejection(status.message)
        ) {
          transientStateByInstance.delete(key);
          return status;
        }

        if (!previous || !wasPreviouslyUsableProviderStatus(previous)) {
          transientStateByInstance.delete(key);
          return status;
        }

        const isCommandTimeout = isTransientProviderCommandTimeout(status);
        const isTransientNetworkFailure =
          status.status !== "ready" &&
          status.authStatus === "unknown" &&
          isTransientProviderNetworkOrTimeoutError(status.message);
        if (!isCommandTimeout && !isTransientNetworkFailure) {
          transientStateByInstance.delete(key);
          return status;
        }

        const prior = transientStateByInstance.get(key);
        const nextCount = (prior?.consecutiveFailures ?? 0) + 1;
        const firstFailureMonotonicMs = prior?.firstFailureMonotonicMs ?? monoNow;
        const withinBoundedGrace =
          inWakeGrace ||
          isCommandTimeout ||
          (nextCount <= maxTransientFailuresWithoutWake &&
            monoNow - firstFailureMonotonicMs <= graceWindowMs);

        if (!withinBoundedGrace) {
          return status;
        }

        transientStateByInstance.set(key, {
          firstFailureMonotonicMs,
          consecutiveFailures: nextCount,
        });
        return preservePreviousReadyStatus(previous, status);
      });
    },
  };
}

export function isProviderEnabledForSettings(
  provider: ProviderKind,
  settings: ServerSettings,
): boolean {
  return (
    settings.providers[provider]?.enabled !== false && settings.providers[provider] !== undefined
  );
}

export function makeDisabledProviderStatus(
  provider: ProviderKind,
  checkedAt = new Date().toISOString(),
): ServerProviderStatus {
  return {
    provider,
    instanceId: provider,
    driver: provider,
    status: "warning" as const,
    available: false,
    authStatus: "unknown" as const,
    checkedAt,
    message: DISABLED_PROVIDER_STATUS_MESSAGE,
  } satisfies ServerProviderStatus;
}

export function isDisabledProviderStatusOverlay(status: ServerProviderStatus): boolean {
  return status.message === DISABLED_PROVIDER_STATUS_MESSAGE && status.available === false;
}

interface ProviderStatusProjectionInstance {
  readonly instanceId: ProviderInstanceId;
  readonly driver: ProviderKind;
  readonly displayName: string;
  readonly enabled: boolean;
  readonly isDefault?: boolean;
}

function projectStatusForProviderInstance(
  status: ServerProviderStatus,
  instance: ProviderStatusProjectionInstance,
  enabled = instance.enabled,
): ServerProviderStatus {
  const projected = {
    ...status,
    instanceId: instance.instanceId,
    driver: instance.driver,
    displayName: instance.displayName,
    enabled,
  } satisfies ServerProviderStatus;
  const isExactInstanceStatus =
    providerStatusInstanceKey(status) === instance.instanceId &&
    (status.driver ?? status.provider) === instance.driver;
  if (isExactInstanceStatus || instance.isDefault || status.authStatus === "unknown") {
    return projected;
  }
  const {
    authType,
    authLabel,
    accountEmail,
    accountOrganization,
    voiceTranscriptionAvailable,
    ...withoutAuthMetadata
  } = projected;
  void authType;
  void authLabel;
  void accountEmail;
  void accountOrganization;
  void voiceTranscriptionAvailable;
  return {
    ...withoutAuthMetadata,
    status: projected.status === "ready" ? "warning" : projected.status,
    authStatus: "unknown",
    message: projected.message ?? "Authentication has not been checked for this provider instance.",
  } satisfies ServerProviderStatus;
}

function makeUncheckedProviderInstanceStatus(
  provider: ProviderKind,
  instance: ProviderStatusProjectionInstance,
  checkedAt: string,
): ServerProviderStatus {
  return {
    provider,
    instanceId: instance.instanceId,
    driver: instance.driver,
    displayName: instance.displayName,
    enabled: instance.enabled,
    status: "warning",
    available: false,
    authStatus: "unknown",
    checkedAt,
    message: "Provider instance has not been checked yet.",
  } satisfies ServerProviderStatus;
}

function makeUnsupportedProviderInstanceStatus(
  instance: UnsupportedProviderInstance,
  checkedAt: string,
): ServerProviderStatus {
  const unavailableReason = `Provider driver '${instance.driver}' is not supported by this Qooqi build.`;
  return {
    provider: instance.driver,
    instanceId: instance.instanceId,
    driver: instance.driver,
    displayName: instance.displayName,
    enabled: false,
    status: "error",
    available: false,
    availability: "unavailable",
    unavailableReason,
    authStatus: "unknown",
    checkedAt,
    message: unavailableReason,
  } satisfies ServerProviderStatus;
}

export function mergeProviderStatusUpdates(
  previousStatuses: ReadonlyArray<ServerProviderStatus>,
  updatedStatuses: ReadonlyArray<ServerProviderStatus>,
): ProviderStatuses {
  const statusByInstance = new Map(
    previousStatuses.map((status) => [providerStatusIdentityKey(status), status] as const),
  );
  for (const status of updatedStatuses) {
    const instanceId = providerStatusInstanceKey(status);
    for (const [key, previous] of statusByInstance) {
      if (
        providerStatusInstanceKey(previous) === instanceId &&
        providerStatusIdentityKey(previous) !== providerStatusIdentityKey(status)
      ) {
        statusByInstance.delete(key);
      }
    }
    statusByInstance.set(providerStatusIdentityKey(status), status);
  }
  return orderProviderStatuses([...statusByInstance.values()]);
}

function makeSuppressedProviderVersionAdvisory(
  status: ServerProviderStatus,
  currentVersion?: string | null,
): NonNullable<ServerProviderStatus["versionAdvisory"]> {
  return {
    status: "unknown",
    currentVersion: currentVersion ?? status.version ?? null,
    latestVersion: null,
    updateCommand: null,
    canUpdate: false,
    checkedAt: status.checkedAt,
    message: null,
  };
}

export function suppressProviderVersionAdvisory(
  status: ServerProviderStatus,
): ServerProviderStatus {
  return {
    ...status,
    versionAdvisory: makeSuppressedProviderVersionAdvisory(status),
  };
}

export function projectProviderStatusesForSettings(
  statuses: ReadonlyArray<ServerProviderStatus>,
  settings: ServerSettings,
  checkedAt = new Date().toISOString(),
): ProviderStatuses {
  const statusByInstance = new Map(
    statuses.map((status) => [providerStatusIdentityKey(status), status] as const),
  );
  const legacyStatusByProvider = new Map(
    statuses
      .filter((status) => status.instanceId === undefined)
      .map((status) => [status.driver ?? status.provider, status] as const),
  );
  const instancesByProvider = new Map<ProviderKind, ReturnType<typeof deriveProviderInstances>>();
  for (const instance of deriveProviderInstances(settings)) {
    const entries = instancesByProvider.get(instance.driver) ?? [];
    instancesByProvider.set(instance.driver, [...entries, instance]);
  }
  const projected: ServerProviderStatus[] = [];

  for (const provider of PROVIDERS) {
    const providerInstances = instancesByProvider.get(provider) ?? [];
    const instances: ReadonlyArray<ResolvedProviderInstance> =
      providerInstances.length > 0
        ? providerInstances
        : [
            {
              instanceId: provider,
              driver: provider,
              displayName: provider,
              enabled: true,
              isDefault: true,
              config: {},
              environment: {},
              raw: { driver: provider },
            },
          ];
    const defaultStatus =
      statusByInstance.get(providerTargetIdentityKey({ provider, instanceId: provider })) ??
      legacyStatusByProvider.get(provider);

    if (instances.every((instance) => !instance.enabled)) {
      const disabledStatus = makeDisabledProviderStatus(
        provider,
        defaultStatus?.checkedAt ?? checkedAt,
      );
      const disabledStatusWithAdvisory = {
        ...disabledStatus,
        versionAdvisory: makeSuppressedProviderVersionAdvisory(
          disabledStatus,
          defaultStatus?.version,
        ),
        ...(defaultStatus?.updateState ? { updateState: defaultStatus.updateState } : {}),
      } satisfies ServerProviderStatus;
      for (const instance of instances) {
        projected.push(
          projectStatusForProviderInstance(disabledStatusWithAdvisory, instance, false),
        );
      }
      continue;
    }

    for (const instance of instances) {
      const exactStatus = statusByInstance.get(
        providerTargetIdentityKey({
          provider: instance.driver,
          instanceId: instance.instanceId,
        }),
      );
      const status = exactStatus ?? (instance.isDefault ? defaultStatus : undefined);
      if (!instance.enabled) {
        const disabledStatus = makeDisabledProviderStatus(
          provider,
          status?.checkedAt ?? defaultStatus?.checkedAt ?? checkedAt,
        );
        const updateState = status?.updateState ?? defaultStatus?.updateState;
        const disabledStatusWithAdvisory = {
          ...disabledStatus,
          versionAdvisory: makeSuppressedProviderVersionAdvisory(
            disabledStatus,
            status?.version ?? defaultStatus?.version,
          ),
          ...(updateState ? { updateState } : {}),
        } satisfies ServerProviderStatus;
        projected.push(
          projectStatusForProviderInstance(disabledStatusWithAdvisory, instance, false),
        );
        continue;
      }
      if (status && !isDisabledProviderStatusOverlay(status)) {
        const visibleStatus = settings.enableProviderUpdateChecks
          ? status
          : suppressProviderVersionAdvisory(status);
        projected.push(projectStatusForProviderInstance(visibleStatus, instance));
        continue;
      }
      if (!instance.isDefault || instances.length > 1) {
        projected.push(
          makeUncheckedProviderInstanceStatus(
            provider,
            instance,
            defaultStatus?.checkedAt ?? checkedAt,
          ),
        );
      }
    }
  }

  for (const instance of deriveUnsupportedProviderInstances(settings)) {
    projected.push(makeUnsupportedProviderInstanceStatus(instance, checkedAt));
  }

  return orderProviderStatuses(projected);
}
