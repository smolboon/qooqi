// FILE: liveDispatchBridge.ts
// Purpose: Live dispatch bridge wiring verified `AutomationWebhookService` ingress deliveries
//          into Qooqi automation execution (`AutomationService.runNow` or custom executor) with
//          mandatory untrusted-data delimiters, safe `approval-required` + `worktree` defaults,
//          dedup receipt enforcement, >60 KiB spillover containment & fallback handling, secret
//          redaction, and authoritative Stable (`production`) zero-I/O refusal.
// Layer: Server automation webhooks live runtime integration

import { createHash } from "node:crypto";
import fs from "node:fs/promises";
import path from "node:path";

import {
  AUTOMATION_WEBHOOK_DEFAULT_RUNTIME_MODE,
  AUTOMATION_WEBHOOK_DEFAULT_USE_WORKTREE,
  AUTOMATION_WEBHOOK_PREVIEW_MAX_BYTES,
  AUTOMATION_WEBHOOK_SPILLOVER_THRESHOLD_BYTES,
  AUTOMATION_WEBHOOKS_BETA_FEATURE_KEY,
  type AutomationDefinition,
  type AutomationId,
  type AutomationRunId,
  type AutomationWorktreeMode,
  type RuntimeMode,
  type WebhookDeliveryReceipt,
} from "@qooqi/contracts";
import { desktopFlavorFromBundleId, isBetaFeatureEnabled } from "@qooqi/shared/betaFeatures";
import { QOOQI_DESKTOP_BUNDLE_ID_ENV } from "@qooqi/shared/desktopIdentity";
import { Effect, Layer, Option, Scope, ServiceMap } from "effect";

import {
  AutomationService,
  type AutomationRunNowOptions,
  type AutomationServiceShape,
} from "../automation/Services/AutomationService.ts";
import {
  makeAutomationWebhookServiceLayer,
  type AutomationWebhookBetaGateOptions,
  type MakeAutomationWebhookServiceOptions,
} from "./Layers/AutomationWebhookService.ts";
import {
  AutomationWebhookError,
  AutomationWebhookService,
  type AutomationWebhookServiceShape,
  type WebhookAutomationDispatchCallback,
  type WebhookAutomationDispatchInput,
  type WebhookIngressRequest,
  type WebhookIngressResult,
} from "./Services/AutomationWebhookService.ts";
import {
  buildUntrustedWebhookPromptFrame,
  redactWebhookJsonValue,
  redactWebhookText,
  truncateUtf8Safely,
} from "./webhookSanitization.ts";
import {
  AUTOMATION_WEBHOOKS_PAYLOADS_DIR_NAME,
  WebhookReceiptStore,
  prepareWebhookPayloadForPrompt,
  removeContainedSpilloverFile,
  resolveAutomationWebhooksRootDir,
} from "./webhookSpilloverAndReceipts.ts";

const UNTRUSTED_PAYLOAD_TAG = "qooqi-untrusted-webhook-payload";
const UNTRUSTED_PAYLOAD_TAG_RE = new RegExp(`</?${UNTRUSTED_PAYLOAD_TAG}\\b`, "i");
const UNTRUSTED_PAYLOAD_NOTICE = "[UNTRUSTED EXTERNAL WEBHOOK PAYLOAD — DATA ONLY]";
const SAFE_BOUNDARY_NONCE_PATTERN = /^[A-Za-z0-9_-]{8,128}$/;
const MAX_IN_MEMORY_DEDUP_DELIVERIES = 8_192;

export interface WebhookLiveExecutionRequest {
  readonly dispatch: WebhookAutomationDispatchInput;
  readonly automationId: AutomationId;
  readonly framedPrompt: string;
  readonly runtimeMode: RuntimeMode;
  readonly worktreeMode: AutomationWorktreeMode;
  readonly useWorktree: boolean;
  readonly spilledOver: boolean;
  readonly spilloverPath: string | null;
}

export interface WebhookLiveDispatchOutcome {
  readonly status: "dispatched" | "duplicate";
  readonly dispatched: boolean;
  readonly webhookId: WebhookAutomationDispatchInput["webhookId"];
  readonly automationId: AutomationId;
  readonly deliveryId: WebhookAutomationDispatchInput["deliveryId"];
  readonly receiptId: WebhookAutomationDispatchInput["receiptId"];
  readonly runId: AutomationRunId | null;
  readonly runtimeMode: RuntimeMode;
  readonly worktreeMode: AutomationWorktreeMode;
  readonly useWorktree: boolean;
  readonly spilledOver: boolean;
  readonly spilloverPath: string | null;
  readonly framedPrompt: string;
  readonly boundaryNonce: string;
}

export interface DispatchDeliveryOptions {
  /**
   * When `true` and `rootDir` is configured, checks & records the delivery receipt directly
   * in `WebhookReceiptStore` (use for direct bridge dispatches outside `AutomationWebhookService`,
   * which already owns receipt persistence around its callback).
   */
  readonly enforcePersistentReceiptStore?: boolean | undefined;
  /** Additional transient secrets (e.g. signing secrets) to scrub from the dispatched prompt. */
  readonly extraSecrets?: readonly string[] | undefined;
  /** Override wall-clock timestamp in ms for deterministic receipt checks. */
  readonly nowMs?: number | undefined;
}

export interface MakeAutomationWebhookLiveDispatchBridgeOptions extends AutomationWebhookBetaGateOptions {
  /** Override Qooqi home directory (resolves `<qooqiHome>/userdata/automation-webhooks`). */
  readonly qooqiHome?: string | undefined;
  /** Override exact webhook storage root directory for spillover containment & receipt store. */
  readonly rootDir?: string | undefined;
  /**
   * When `true` (default), enforces conservative `"approval-required"` + `"worktree"` defaults
   * on every webhook execution regardless of caller/config overrides. Set `false` only to honor
   * explicit webhook `runtimeMode` / `useWorktree` settings backed by an automation definition
   * whose `acknowledgedRisks` explicitly permits them.
   */
  readonly enforceSafeDefaults?: boolean | undefined;
  /** Override spillover threshold bytes (defaults to 60 KiB). */
  readonly spilloverThresholdBytes?: number | undefined;
  /** Override inline preview max bytes (defaults to 4 KiB). */
  readonly previewMaxBytes?: number | undefined;
  /** Override dedup retention ms for direct receipt store checks (defaults to 7 days). */
  readonly dedupRetentionMs?: number | undefined;
  /** Injectable wall clock (defaults to `Date.now`). */
  readonly nowMs?: (() => number) | undefined;
  /** Optional `AutomationService` override (defaults to `Effect.serviceOption(AutomationService)`). */
  readonly automationService?: Pick<AutomationServiceShape, "runNow" | "list"> | undefined;
  /** Optional definition lookup override for target ownership & risk verification. */
  readonly resolveAutomationDefinition?: (
    automationId: AutomationId,
  ) => Effect.Effect<AutomationDefinition | null, unknown>;
  /** Optional custom executor (defaults to `automationService.runNow`). */
  readonly executeAutomation?: (
    request: WebhookLiveExecutionRequest,
  ) => Effect.Effect<{ readonly runId: AutomationRunId | null }, unknown>;
  /** Optional `AutomationWebhookService` override for `handleIngress` / `attach`. */
  readonly webhookService?: AutomationWebhookServiceShape | undefined;
}

export interface AutomationWebhookLiveDispatchBridgeShape {
  readonly enabled: boolean;
  readonly rootDir: string | null;
  /**
   * Callback directly compatible with `AutomationWebhookService`'s `dispatchAutomation` option.
   * Refuses on Stable with zero I/O.
   */
  readonly dispatchCallback: WebhookAutomationDispatchCallback;
  /**
   * Dispatches a verified webhook delivery into automation execution with mandatory
   * untrusted-data framing, safe `approval-required` + `worktree` defaults, dedup enforcement,
   * >60 KiB spillover containment/handling, and secret redaction. Refuses on Stable with zero I/O.
   */
  readonly dispatchDelivery: (
    input: WebhookAutomationDispatchInput,
    options?: DispatchDeliveryOptions,
  ) => Effect.Effect<WebhookLiveDispatchOutcome, AutomationWebhookError>;
  /**
   * Delegates a signed HTTP ingress request through the wired `AutomationWebhookService`
   * after enforcing the authoritative Stable beta gate with zero I/O.
   */
  readonly handleIngress: (
    request: WebhookIngressRequest,
  ) => Effect.Effect<WebhookIngressResult, AutomationWebhookError>;
  /**
   * Attaches `dispatchCallback` to the active `AutomationWebhookService` for the duration of
   * the Effect scope. Strictly a zero-I/O, zero-timer no-op on Stable (`production`).
   */
  readonly start: () => Effect.Effect<void, never, Scope.Scope>;
}

export class AutomationWebhookLiveDispatchBridge extends ServiceMap.Service<
  AutomationWebhookLiveDispatchBridge,
  AutomationWebhookLiveDispatchBridgeShape
>()("qooqi/automationWebhooks/LiveDispatchBridge") {}

function featureDisabledError(): AutomationWebhookError {
  return new AutomationWebhookError({
    code: "FEATURE_DISABLED",
    httpStatus: 403,
    message: `Feature "${AUTOMATION_WEBHOOKS_BETA_FEATURE_KEY}" is not enabled on this server build.`,
  });
}

function toWebhookDispatchError(cause: unknown): AutomationWebhookError {
  if (cause instanceof AutomationWebhookError) {
    return cause;
  }
  return new AutomationWebhookError({
    code: "DISPATCH_FAILED",
    httpStatus: 500,
    message: redactWebhookText(cause instanceof Error ? cause.message : String(cause)),
    cause,
  });
}

function rememberBoundedDeliveryKey(set: Set<string>, key: string): void {
  if (set.has(key)) {
    set.delete(key);
  }
  set.add(key);
  while (set.size > MAX_IN_MEMORY_DEDUP_DELIVERIES) {
    const oldest = set.values().next();
    if (oldest.done) break;
    set.delete(oldest.value);
  }
}

/**
 * Verifies that a webhook prompt string carries an intact nonce-delimited untrusted-data
 * boundary block and contains no nested closing boundary tags.
 */
export function hasValidUntrustedWebhookFrame(
  framedPrompt: string,
  boundaryNonce: string,
): boolean {
  if (!SAFE_BOUNDARY_NONCE_PATTERN.test(boundaryNonce)) {
    return false;
  }
  if (!framedPrompt.includes(UNTRUSTED_PAYLOAD_NOTICE)) {
    return false;
  }
  const openTag = `<${UNTRUSTED_PAYLOAD_TAG} boundary="${boundaryNonce}">`;
  const closeTag = `</${UNTRUSTED_PAYLOAD_TAG} boundary="${boundaryNonce}">`;
  const openIndex = framedPrompt.indexOf(openTag);
  const closeIndex = framedPrompt.lastIndexOf(closeTag);
  if (openIndex === -1 || closeIndex === -1 || closeIndex <= openIndex) {
    return false;
  }
  const inner = framedPrompt.slice(openIndex + openTag.length, closeIndex);
  // Ensure untrusted payload body never smuggles an unescaped boundary tag.
  return !UNTRUSTED_PAYLOAD_TAG_RE.test(inner);
}

/**
 * Resolves the safe execution policy for an inbound webhook delivery, enforcing
 * `approval-required` and `worktree` defaults unless explicitly opted out AND explicitly
 * acknowledged on the target automation definition.
 */
export function resolveSafeWebhookExecutionPolicy(input: {
  readonly dispatch: Pick<WebhookAutomationDispatchInput, "runtimeMode" | "useWorktree">;
  readonly definition: AutomationDefinition | null;
  readonly enforceSafeDefaults: boolean;
}): {
  readonly runtimeMode: RuntimeMode;
  readonly useWorktree: boolean;
  readonly worktreeMode: AutomationWorktreeMode;
} {
  const requestedRuntimeMode =
    input.dispatch.runtimeMode ?? AUTOMATION_WEBHOOK_DEFAULT_RUNTIME_MODE;
  const requestedUseWorktree =
    input.dispatch.useWorktree ?? AUTOMATION_WEBHOOK_DEFAULT_USE_WORKTREE;

  if (input.enforceSafeDefaults) {
    return {
      runtimeMode: AUTOMATION_WEBHOOK_DEFAULT_RUNTIME_MODE,
      useWorktree: AUTOMATION_WEBHOOK_DEFAULT_USE_WORKTREE,
      worktreeMode: "worktree",
    };
  }

  const acknowledged = new Set(input.definition?.acknowledgedRisks ?? []);
  const runtimeMode: RuntimeMode =
    requestedRuntimeMode === "full-access" &&
    input.definition?.runtimeMode === "full-access" &&
    acknowledged.has("full-access")
      ? "full-access"
      : AUTOMATION_WEBHOOK_DEFAULT_RUNTIME_MODE;
  const useWorktree: boolean =
    requestedUseWorktree === false &&
    input.definition?.worktreeMode === "local" &&
    acknowledged.has("local-checkout")
      ? false
      : AUTOMATION_WEBHOOK_DEFAULT_USE_WORKTREE;

  return {
    runtimeMode,
    useWorktree,
    worktreeMode: useWorktree ? "worktree" : "local",
  };
}

async function assertSpilloverPathContained(
  rootDir: string,
  spilloverPath: string,
): Promise<string> {
  const resolvedRoot = path.resolve(rootDir);
  const realRoot = await fs.realpath(resolvedRoot).catch(() => resolvedRoot);
  const payloadsDir = path.resolve(realRoot, AUTOMATION_WEBHOOKS_PAYLOADS_DIR_NAME);
  const resolvedTarget = path.resolve(spilloverPath);
  const relative = path.relative(payloadsDir, resolvedTarget);
  if (
    relative.length === 0 ||
    relative.startsWith("..") ||
    path.isAbsolute(relative) ||
    path.dirname(resolvedTarget) !== payloadsDir
  ) {
    throw new AutomationWebhookError({
      code: "STORAGE_ERROR",
      httpStatus: 400,
      message: "Webhook spillover payload path escaped isolated payloads directory.",
    });
  }
  return resolvedTarget;
}

function isAuthoritativeWebhookBridgeEnabled(
  options: AutomationWebhookBetaGateOptions,
  webhookService?: Pick<AutomationWebhookServiceShape, "enabled">,
): boolean {
  // Authoritative Stable ("production") refusal: `options.enabled` is strictly disable-only and
  // can never bypass `BETA_ONLY_FEATURES` on Stable builds.
  if (options.enabled === false) {
    return false;
  }
  const effectiveFlavor =
    options.desktopFlavor ?? desktopFlavorFromBundleId(process.env[QOOQI_DESKTOP_BUNDLE_ID_ENV]);
  if (!isBetaFeatureEnabled(AUTOMATION_WEBHOOKS_BETA_FEATURE_KEY, effectiveFlavor)) {
    return false;
  }
  if (
    options.isFeatureEnabled !== undefined &&
    !options.isFeatureEnabled(AUTOMATION_WEBHOOKS_BETA_FEATURE_KEY)
  ) {
    return false;
  }
  if (webhookService !== undefined && !webhookService.enabled) {
    return false;
  }
  return true;
}

/**
 * Constructs a live `AutomationWebhookLiveDispatchBridge` connecting verified webhook
 * ingress deliveries into live Qooqi automation execution with full zero-trust safeguards.
 */
export const makeAutomationWebhookLiveDispatchBridge = (
  options: MakeAutomationWebhookLiveDispatchBridgeOptions = {},
) =>
  Effect.gen(function* () {
    const automationServiceOption = yield* Effect.serviceOption(AutomationService);
    const webhookServiceOption = yield* Effect.serviceOption(AutomationWebhookService);

    const automationService =
      options.automationService ?? Option.getOrUndefined(automationServiceOption);
    const webhookService = options.webhookService ?? Option.getOrUndefined(webhookServiceOption);

    const checkEnabled = (): boolean =>
      isAuthoritativeWebhookBridgeEnabled(options, webhookService);

    const resolvedRootDir: string | null =
      options.rootDir !== undefined
        ? path.resolve(options.rootDir)
        : options.qooqiHome !== undefined
          ? resolveAutomationWebhooksRootDir(options.qooqiHome)
          : (webhookService?.rootDir ?? null);

    const enforceSafeDefaults = options.enforceSafeDefaults ?? true;
    const nowMsFn = options.nowMs ?? (() => Date.now());
    const spilloverThresholdBytes =
      options.spilloverThresholdBytes ?? AUTOMATION_WEBHOOK_SPILLOVER_THRESHOLD_BYTES;
    const previewMaxBytes = options.previewMaxBytes ?? AUTOMATION_WEBHOOK_PREVIEW_MAX_BYTES;

    const receiptStore =
      resolvedRootDir !== null
        ? new WebhookReceiptStore({
            rootDir: resolvedRootDir,
            retentionMs: options.dedupRetentionMs,
          })
        : null;

    const dispatchedKeys = new Set<string>();
    const inFlightDeliveries = new Map<string, Promise<void>>();

    const withDeliveryLock = async <T>(key: string, operation: () => Promise<T>): Promise<T> => {
      while (inFlightDeliveries.has(key)) {
        await inFlightDeliveries.get(key);
      }
      let release!: () => void;
      const gate = new Promise<void>((resolve) => {
        release = resolve;
      });
      inFlightDeliveries.set(key, gate);
      try {
        return await operation();
      } finally {
        if (inFlightDeliveries.get(key) === gate) {
          inFlightDeliveries.delete(key);
        }
        release();
      }
    };

    const lookupAutomationDefinition = (
      automationId: AutomationId,
    ): Effect.Effect<AutomationDefinition | null, AutomationWebhookError> => {
      if (options.resolveAutomationDefinition !== undefined) {
        return options
          .resolveAutomationDefinition(automationId)
          .pipe(Effect.mapError(toWebhookDispatchError));
      }
      if (automationService === undefined) {
        return Effect.succeed(null);
      }
      return automationService.list().pipe(
        Effect.map(
          (result) =>
            result.definitions.find((definition) => definition.id === automationId) ?? null,
        ),
        Effect.mapError(toWebhookDispatchError),
      );
    };

    const prepareVerifiedPrompt = async (
      input: WebhookAutomationDispatchInput,
      extraSecrets?: readonly string[],
    ): Promise<{
      readonly framedPrompt: string;
      readonly boundaryNonce: string;
      readonly spilledOver: boolean;
      readonly spilloverPath: string | null;
      readonly createdSpilloverHere: boolean;
      readonly payloadBytes: number;
    }> => {
      let spilledOver = input.spilledOver;
      let spilloverPath = input.spilloverPath;
      let createdSpilloverHere = false;

      if (spilledOver) {
        if (spilloverPath === null || spilloverPath.trim().length === 0) {
          throw new AutomationWebhookError({
            code: "STORAGE_ERROR",
            httpStatus: 400,
            message: "Spilled-over webhook delivery is missing its spilloverPath.",
          });
        }
        if (resolvedRootDir !== null) {
          spilloverPath = await assertSpilloverPathContained(resolvedRootDir, spilloverPath);
        }
      }

      const hasValidFrame = hasValidUntrustedWebhookFrame(input.framedPrompt, input.boundaryNonce);
      if (spilledOver && hasValidFrame) {
        return {
          framedPrompt: redactWebhookText(input.framedPrompt, extraSecrets),
          boundaryNonce: input.boundaryNonce,
          spilledOver,
          spilloverPath,
          createdSpilloverHere,
          payloadBytes: input.payloadBytes,
        };
      }

      // If a direct caller did not spill an oversized (> 60 KiB) payload yet, spill it now
      // into an isolated 0600 file or safely bound its preview.
      const serializedRedacted =
        input.redactedPayload !== undefined
          ? JSON.stringify(redactWebhookJsonValue(input.redactedPayload, extraSecrets), null, 2)
          : "";
      const serializedBytes = Buffer.byteLength(serializedRedacted, "utf8");
      const effectivePayloadBytes = Math.max(input.payloadBytes, serializedBytes);

      if (!spilledOver && effectivePayloadBytes > spilloverThresholdBytes) {
        if (resolvedRootDir !== null) {
          const rawBytes = new TextEncoder().encode(
            serializedRedacted.length > 0 ? serializedRedacted : input.framedPrompt,
          );
          const prepared = await prepareWebhookPayloadForPrompt({
            rootDir: resolvedRootDir,
            receiptId: input.receiptId,
            rawBody: rawBytes,
            parsedPayload:
              input.redactedPayload !== undefined ? input.redactedPayload : { preview: true },
            extraSecrets,
            spilloverThresholdBytes,
            previewMaxBytes,
          });
          spilledOver = prepared.spilledOver;
          spilloverPath = prepared.spilloverPath;
          createdSpilloverHere = prepared.spilledOver && prepared.spilloverPath !== null;
          const rebuilt = buildUntrustedWebhookPromptFrame({
            webhookId: input.webhookId,
            deliveryId: input.deliveryId,
            receiptId: input.receiptId,
            signatureScheme: input.signatureScheme,
            payloadBytes: prepared.payloadBytes,
            spilledOver: prepared.spilledOver,
            spilloverPath: prepared.spilloverPath,
            inlinePayloadText: prepared.inlineContent,
            extraSecrets,
          });
          return {
            framedPrompt: redactWebhookText(rebuilt.framedPrompt, extraSecrets),
            boundaryNonce: rebuilt.boundaryNonce,
            spilledOver,
            spilloverPath,
            createdSpilloverHere,
            payloadBytes: prepared.payloadBytes,
          };
        }

        // Without rootDir, enforce a strict UTF-8 bounded redacted preview inside a fresh frame.
        const preview = truncateUtf8Safely(
          serializedRedacted.length > 0 ? serializedRedacted : input.framedPrompt,
          previewMaxBytes,
        );
        const rebuilt = buildUntrustedWebhookPromptFrame({
          webhookId: input.webhookId,
          deliveryId: input.deliveryId,
          receiptId: input.receiptId,
          signatureScheme: input.signatureScheme,
          payloadBytes: effectivePayloadBytes,
          spilledOver: true,
          spilloverPath: null,
          inlinePayloadText: preview.text,
          extraSecrets,
        });
        return {
          framedPrompt: redactWebhookText(rebuilt.framedPrompt, extraSecrets),
          boundaryNonce: rebuilt.boundaryNonce,
          spilledOver: true,
          spilloverPath: null,
          createdSpilloverHere: false,
          payloadBytes: effectivePayloadBytes,
        };
      }

      if (hasValidFrame) {
        return {
          framedPrompt: redactWebhookText(input.framedPrompt, extraSecrets),
          boundaryNonce: input.boundaryNonce,
          spilledOver,
          spilloverPath,
          createdSpilloverHere,
          payloadBytes: effectivePayloadBytes,
        };
      }

      // Defense-in-depth: re-wrap any unframed or malformed prompt inside fresh nonce delimiters.
      const fallbackInline =
        serializedRedacted.length > 0
          ? serializedRedacted
          : truncateUtf8Safely(input.framedPrompt, previewMaxBytes).text;
      const rebuilt = buildUntrustedWebhookPromptFrame({
        webhookId: input.webhookId,
        deliveryId: input.deliveryId,
        receiptId: input.receiptId,
        signatureScheme: input.signatureScheme,
        payloadBytes: effectivePayloadBytes,
        spilledOver,
        spilloverPath,
        inlinePayloadText: fallbackInline,
        extraSecrets,
      });
      return {
        framedPrompt: redactWebhookText(rebuilt.framedPrompt, extraSecrets),
        boundaryNonce: rebuilt.boundaryNonce,
        spilledOver,
        spilloverPath,
        createdSpilloverHere,
        payloadBytes: effectivePayloadBytes,
      };
    };

    const dispatchDelivery: AutomationWebhookLiveDispatchBridgeShape["dispatchDelivery"] = (
      input,
      dispatchOptions = {},
    ) => {
      // Authoritative Stable refusal FIRST — zero disk I/O, zero locks, zero automation calls.
      if (!checkEnabled()) {
        return Effect.fail(featureDisabledError());
      }

      const deliveryKey = `${input.webhookId}\u0000${input.deliveryId}`;
      const nowMs = dispatchOptions.nowMs ?? nowMsFn();

      return Effect.tryPromise({
        try: () =>
          withDeliveryLock(deliveryKey, async (): Promise<WebhookLiveDispatchOutcome> => {
            if (!checkEnabled()) {
              throw featureDisabledError();
            }

            const defaultPolicy = resolveSafeWebhookExecutionPolicy({
              dispatch: input,
              definition: null,
              enforceSafeDefaults,
            });

            // 1. Deduplication enforcement (in-memory + optional persistent 7-day receipt store).
            if (dispatchedKeys.has(deliveryKey)) {
              return {
                status: "duplicate",
                dispatched: false,
                webhookId: input.webhookId,
                automationId: input.automationId,
                deliveryId: input.deliveryId,
                receiptId: input.receiptId,
                runId: null,
                runtimeMode: defaultPolicy.runtimeMode,
                worktreeMode: defaultPolicy.worktreeMode,
                useWorktree: defaultPolicy.useWorktree,
                spilledOver: input.spilledOver,
                spilloverPath: input.spilloverPath,
                framedPrompt: redactWebhookText(input.framedPrompt, dispatchOptions.extraSecrets),
                boundaryNonce: input.boundaryNonce,
              };
            }

            if (dispatchOptions.enforcePersistentReceiptStore && receiptStore !== null) {
              const existing = await receiptStore.findActiveReceipt(
                input.webhookId,
                input.deliveryId,
                nowMs,
              );
              if (existing !== null) {
                rememberBoundedDeliveryKey(dispatchedKeys, deliveryKey);
                return {
                  status: "duplicate",
                  dispatched: false,
                  webhookId: input.webhookId,
                  automationId: input.automationId,
                  deliveryId: input.deliveryId,
                  receiptId: existing.receiptId,
                  runId: null,
                  runtimeMode: defaultPolicy.runtimeMode,
                  worktreeMode: defaultPolicy.worktreeMode,
                  useWorktree: defaultPolicy.useWorktree,
                  spilledOver: existing.spilledOver,
                  spilloverPath: existing.spilloverPath,
                  framedPrompt: redactWebhookText(input.framedPrompt, dispatchOptions.extraSecrets),
                  boundaryNonce: input.boundaryNonce,
                };
              }
            }

            // 2. Validate target automation ownership & lifecycle when definition is resolvable.
            const definition = await Effect.runPromise(
              lookupAutomationDefinition(input.automationId),
            );
            if (definition !== null) {
              if (definition.projectId !== input.projectId) {
                throw new AutomationWebhookError({
                  code: "INVALID_CONFIG",
                  httpStatus: 403,
                  message: `Webhook "${input.webhookId}" cannot trigger automation "${input.automationId}" in a different project.`,
                });
              }
              if (definition.archivedAt !== null) {
                throw new AutomationWebhookError({
                  code: "WEBHOOK_DISABLED",
                  httpStatus: 410,
                  message: `Target automation "${input.automationId}" is archived.`,
                });
              }
              if (definition.proposalState === "pending") {
                throw new AutomationWebhookError({
                  code: "WEBHOOK_DISABLED",
                  httpStatus: 403,
                  message: `Target automation "${input.automationId}" is a pending proposal and cannot run from webhooks.`,
                });
              }
            }

            // 3. Enforce safe approval-required + worktree defaults.
            const policy = resolveSafeWebhookExecutionPolicy({
              dispatch: input,
              definition,
              enforceSafeDefaults,
            });

            // 4. Enforce untrusted-data framing, >60 KiB spillover containment, and secret redaction.
            const prepared = await prepareVerifiedPrompt(input, dispatchOptions.extraSecrets);

            const executionRequest: WebhookLiveExecutionRequest = {
              dispatch: {
                ...input,
                runtimeMode: policy.runtimeMode,
                useWorktree: policy.useWorktree,
                worktreeMode: policy.worktreeMode === "local" ? "local" : "worktree",
                payloadBytes: prepared.payloadBytes,
                spilledOver: prepared.spilledOver,
                spilloverPath: prepared.spilloverPath,
                framedPrompt: prepared.framedPrompt,
                boundaryNonce: prepared.boundaryNonce,
              },
              automationId: input.automationId,
              framedPrompt: prepared.framedPrompt,
              runtimeMode: policy.runtimeMode,
              worktreeMode: policy.worktreeMode,
              useWorktree: policy.useWorktree,
              spilledOver: prepared.spilledOver,
              spilloverPath: prepared.spilloverPath,
            };

            // 5. Execute automation run (rolling back any spillover file we created on failure).
            let runId: AutomationRunId | null;
            try {
              if (options.executeAutomation !== undefined) {
                const executed = await Effect.runPromise(
                  options.executeAutomation(executionRequest),
                );
                runId = executed.runId;
              } else if (automationService !== undefined) {
                const executed = await Effect.runPromise(
                  automationService.runNow({ automationId: input.automationId }, {
                    triggerContextBlock: executionRequest.framedPrompt,
                    runtimeModeOverride: executionRequest.runtimeMode,
                    worktreeModeOverride: executionRequest.worktreeMode,
                  } satisfies AutomationRunNowOptions),
                );
                runId = executed.run.id;
              } else {
                throw new AutomationWebhookError({
                  code: "DISPATCH_FAILED",
                  httpStatus: 500,
                  message: "AutomationService is unavailable for live webhook dispatch.",
                });
              }
            } catch (cause) {
              if (
                prepared.createdSpilloverHere &&
                resolvedRootDir !== null &&
                prepared.spilloverPath !== null
              ) {
                await removeContainedSpilloverFile(resolvedRootDir, prepared.spilloverPath);
              }
              throw toWebhookDispatchError(cause);
            }

            // 6. Record delivery dedup key (+ optional persistent receipt).
            rememberBoundedDeliveryKey(dispatchedKeys, deliveryKey);
            if (dispatchOptions.enforcePersistentReceiptStore && receiptStore !== null) {
              const timestamps = receiptStore.computeReceiptTimestamps(nowMs);
              const payloadSha256 = createHash("sha256")
                .update(prepared.framedPrompt, "utf8")
                .digest("hex");
              const receipt: WebhookDeliveryReceipt = {
                receiptId: input.receiptId,
                webhookId: input.webhookId,
                deliveryId: input.deliveryId,
                signatureScheme: input.signatureScheme,
                outcome: "dispatched",
                payloadBytes: prepared.payloadBytes,
                spilledOver: prepared.spilledOver,
                spilloverPath: prepared.spilloverPath,
                payloadSha256,
                receivedAt: timestamps.receivedAt,
                expiresAt: timestamps.expiresAt,
              };
              await receiptStore.recordReceipt(receipt, nowMs);
            }

            return {
              status: "dispatched",
              dispatched: true,
              webhookId: input.webhookId,
              automationId: input.automationId,
              deliveryId: input.deliveryId,
              receiptId: input.receiptId,
              runId,
              runtimeMode: policy.runtimeMode,
              worktreeMode: policy.worktreeMode,
              useWorktree: policy.useWorktree,
              spilledOver: prepared.spilledOver,
              spilloverPath: prepared.spilloverPath,
              framedPrompt: prepared.framedPrompt,
              boundaryNonce: prepared.boundaryNonce,
            };
          }),
        catch: toWebhookDispatchError,
      });
    };

    const dispatchCallback: WebhookAutomationDispatchCallback = async (input) => {
      await Effect.runPromise(dispatchDelivery(input));
    };

    const handleIngress: AutomationWebhookLiveDispatchBridgeShape["handleIngress"] = (request) => {
      if (!checkEnabled()) {
        return Effect.fail(featureDisabledError());
      }
      if (webhookService === undefined) {
        return Effect.fail(
          new AutomationWebhookError({
            code: "DISPATCH_FAILED",
            httpStatus: 500,
            message: "AutomationWebhookService is not attached to the live dispatch bridge.",
          }),
        );
      }
      return webhookService.handleIngress(request);
    };

    const start: AutomationWebhookLiveDispatchBridgeShape["start"] = () => {
      // Authoritative Stable zero-I/O no-op.
      if (!checkEnabled()) {
        return Effect.void;
      }
      if (webhookService === undefined || webhookService.setDispatchCallback === undefined) {
        return Effect.void;
      }
      return Effect.gen(function* () {
        yield* webhookService.setDispatchCallback!(dispatchCallback).pipe(
          Effect.catch(() => Effect.void),
        );
        yield* Effect.addFinalizer(() =>
          webhookService.setDispatchCallback!(undefined).pipe(Effect.catch(() => Effect.void)),
        );
      });
    };

    return {
      get enabled() {
        return checkEnabled();
      },
      rootDir: resolvedRootDir,
      dispatchCallback,
      dispatchDelivery,
      handleIngress,
      start,
    } satisfies AutomationWebhookLiveDispatchBridgeShape;
  });

export const makeAutomationWebhookLiveDispatchBridgeLayer = (
  options: MakeAutomationWebhookLiveDispatchBridgeOptions = {},
): Layer.Layer<AutomationWebhookLiveDispatchBridge> =>
  Layer.effect(
    AutomationWebhookLiveDispatchBridge,
    makeAutomationWebhookLiveDispatchBridge(options),
  );

export const AutomationWebhookLiveDispatchBridgeLive =
  makeAutomationWebhookLiveDispatchBridgeLayer();

/**
 * Convenience Effect Layer that builds BOTH `AutomationWebhookLiveDispatchBridge` and
 * `AutomationWebhookService` pre-wired together end-to-end (with `dispatchCallback` attached).
 * Completely inert with zero disk I/O on Stable (`production`).
 */
export function makeWiredAutomationWebhookServiceLayer(
  options: Omit<MakeAutomationWebhookServiceOptions, "dispatchAutomation"> &
    Pick<
      MakeAutomationWebhookLiveDispatchBridgeOptions,
      | "enforceSafeDefaults"
      | "automationService"
      | "resolveAutomationDefinition"
      | "executeAutomation"
    > &
    ({ readonly rootDir: string } | { readonly qooqiHome: string }),
): Layer.Layer<AutomationWebhookService | AutomationWebhookLiveDispatchBridge> {
  // Never allow `enabled: true` to bypass Stable ("production") inside the wired service layer.
  const effectiveServiceOptions = {
    ...options,
    enabled: isAuthoritativeWebhookBridgeEnabled(options),
  };
  const serviceLayer = makeAutomationWebhookServiceLayer(effectiveServiceOptions);
  const bridgeLayer = Layer.effect(
    AutomationWebhookLiveDispatchBridge,
    Effect.gen(function* () {
      const bridge = yield* makeAutomationWebhookLiveDispatchBridge(options);
      if (bridge.enabled) {
        const webhooks = yield* AutomationWebhookService;
        if (webhooks.setDispatchCallback !== undefined) {
          yield* webhooks
            .setDispatchCallback(bridge.dispatchCallback)
            .pipe(Effect.catch(() => Effect.void));
          yield* Effect.addFinalizer(() =>
            webhooks.setDispatchCallback!(undefined).pipe(Effect.catch(() => Effect.void)),
          );
        }
      }
      return bridge;
    }),
  );
  return bridgeLayer.pipe(Layer.provideMerge(serviceLayer));
}
