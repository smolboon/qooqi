// FILE: AutomationWebhookService.ts
// Purpose: Effect Layer implementing the zero-trust host-side webhook ingress pipeline:
//   beta-gate -> body-size -> raw-byte HMAC signature -> 7-day dedup -> JSON.parse ->
//   RFC 6901 JSON Pointer filters -> >60 KiB 0600 spillover & untrusted-data framing +
//   secret redaction -> automation callback with approval-required & worktree defaults.
// Layer: Server automation webhooks service implementation (zero main DB migrations, zero sync fs)

import { createHash, randomBytes, randomUUID } from "node:crypto";
import path from "node:path";

import {
  AUTOMATION_WEBHOOK_MAX_BODY_BYTES,
  AUTOMATION_WEBHOOKS_BETA_FEATURE_KEY,
  AutomationWebhookConfig,
  AutomationWebhookId,
  WebhookReceiptId,
  WebhookRouteId,
  type WebhookDeliveryReceipt,
} from "@qooqi/contracts";
import { desktopFlavorFromBundleId, isBetaFeatureEnabled } from "@qooqi/shared/betaFeatures";
import {
  QOOQI_DESKTOP_BUNDLE_ID_ENV,
  type QooqiDesktopFlavor,
} from "@qooqi/shared/desktopIdentity";
import { Effect, Layer, Schema } from "effect";

import { ServerConfig } from "../../config.ts";
import {
  AutomationWebhookError,
  AutomationWebhookService,
  type AutomationWebhookServiceShape,
  type RegisterAutomationWebhookInput,
  type RotateAutomationWebhookSecretsInput,
  type WebhookAutomationDispatchCallback,
  type WebhookAutomationDispatchInput,
  type WebhookIngressRequest,
  type WebhookIngressResult,
} from "../Services/AutomationWebhookService.ts";
import { WebhookFilterError, evaluateWebhookFilters } from "../webhookFilters.ts";
import { buildUntrustedWebhookPromptFrame } from "../webhookSanitization.ts";
import {
  decodeStandardWebhookSecret,
  verifyWebhookSignature,
  type WebhookSignatureErrorCode,
} from "../webhookSignature.ts";
import {
  AUTOMATION_WEBHOOKS_DIR_NAME,
  WebhookReceiptStore,
  WebhookStorageError,
  ensurePrivateWebhookDirectory,
  prepareWebhookPayloadForPrompt,
  readPrivateWebhookFileUtf8WithStat,
  removeContainedSpilloverFile,
  resolveAutomationWebhooksRootDir,
  statPrivateWebhookFileFingerprint,
  writePrivateWebhookFileAtomically,
} from "../webhookSpilloverAndReceipts.ts";

const AUTOMATION_WEBHOOKS_CONFIGS_FILE = "configs.json" as const;
const AUTOMATION_WEBHOOKS_SECRETS_FILE = "secrets.json" as const;
const MAX_SECRETS_PER_WEBHOOK = 16;

const PersistedConfigsSchema = Schema.Struct({
  version: Schema.Literal(1),
  webhooks: Schema.Array(AutomationWebhookConfig),
});

const PersistedSecretsSchema = Schema.Struct({
  version: Schema.Literal(1),
  secretsByRef: Schema.Record(Schema.String, Schema.Array(Schema.String)),
});

export interface AutomationWebhookBetaGateOptions {
  /** Explicit boolean override (takes highest precedence). */
  readonly enabled?: boolean | undefined;
  /** Injectable beta-feature gate compatible with `isServerBetaFeatureEnabled`. */
  readonly isFeatureEnabled?: ((feature: string) => boolean) | undefined;
  /** Optional desktop flavor override (defaults to `QOOQI_DESKTOP_BUNDLE_ID` env). */
  readonly desktopFlavor?: QooqiDesktopFlavor | "unknown" | undefined;
}

/**
 * Authoritative host-side beta gate for `"automationWebhooks"`.
 * Refuses execution on Stable (`flavor === "production"`) fail-closed even before
 * `"automationWebhooks"` is merged into `BETA_ONLY_FEATURES`, while staying directly
 * compatible with `isServerBetaFeatureEnabled` and injectable test checks.
 */
export function isAutomationWebhooksFeatureEnabled(
  options: AutomationWebhookBetaGateOptions = {},
): boolean {
  if (options.enabled !== undefined) {
    return options.enabled;
  }
  if (options.isFeatureEnabled !== undefined) {
    return options.isFeatureEnabled(AUTOMATION_WEBHOOKS_BETA_FEATURE_KEY);
  }
  const flavor =
    options.desktopFlavor ?? desktopFlavorFromBundleId(process.env[QOOQI_DESKTOP_BUNDLE_ID_ENV]);
  return isBetaFeatureEnabled(AUTOMATION_WEBHOOKS_BETA_FEATURE_KEY, flavor);
}

export interface MakeAutomationWebhookServiceOptions extends AutomationWebhookBetaGateOptions {
  /** Override Qooqi home directory (resolves `<qooqiHome>/userdata/automation-webhooks`). */
  readonly qooqiHome?: string | undefined;
  /** Override exact storage root directory (takes precedence over `qooqiHome`). */
  readonly rootDir?: string | undefined;
  /** Callback invoked when an authenticated, non-duplicate, filter-matching webhook fires. */
  readonly dispatchAutomation?: WebhookAutomationDispatchCallback | undefined;
  /** Injectable wall-clock function (defaults to `Date.now`). */
  readonly nowMs?: (() => number) | undefined;
  /** Override dedup retention window in ms (defaults to 7 days). */
  readonly dedupRetentionMs?: number | undefined;
  /** Override spillover byte threshold (defaults to 60 KiB). */
  readonly spilloverThresholdBytes?: number | undefined;
  /** Override inline preview max bytes (defaults to 4 KiB). */
  readonly previewMaxBytes?: number | undefined;
}

function featureDisabledError(): AutomationWebhookError {
  return new AutomationWebhookError({
    code: "FEATURE_DISABLED",
    httpStatus: 403,
    message: `Feature "${AUTOMATION_WEBHOOKS_BETA_FEATURE_KEY}" is not enabled on this server build.`,
  });
}

function toAutomationWebhookError(cause: unknown): AutomationWebhookError {
  if (cause instanceof AutomationWebhookError) return cause;
  if (cause instanceof WebhookStorageError) {
    return new AutomationWebhookError({
      code: cause.code === "PAYLOAD_TOO_LARGE" ? "PAYLOAD_TOO_LARGE" : "STORAGE_ERROR",
      httpStatus: cause.code === "PAYLOAD_TOO_LARGE" ? 413 : 500,
      message: cause.message,
      cause,
    });
  }
  if (cause instanceof WebhookFilterError) {
    return new AutomationWebhookError({
      code: "INVALID_FILTER",
      httpStatus: 400,
      message: cause.message,
      cause,
    });
  }
  return new AutomationWebhookError({
    code: "STORAGE_ERROR",
    httpStatus: 500,
    message: cause instanceof Error ? cause.message : String(cause),
    cause,
  });
}

function signatureErrorToWebhookError(
  code: WebhookSignatureErrorCode,
  message: string,
): AutomationWebhookError {
  return new AutomationWebhookError({
    code,
    httpStatus: 401,
    message,
  });
}

function validateSecretsForScheme(
  secrets: readonly string[],
  scheme: AutomationWebhookConfig["signatureScheme"],
): readonly string[] {
  if (!Array.isArray(secrets) || secrets.length === 0 || secrets.length > MAX_SECRETS_PER_WEBHOOK) {
    throw new AutomationWebhookError({
      code: "INVALID_CONFIG",
      httpStatus: 400,
      message: `Webhook must configure between 1 and ${MAX_SECRETS_PER_WEBHOOK} signing secrets.`,
    });
  }
  const normalized: string[] = [];
  for (const secret of secrets) {
    if (typeof secret !== "string" || secret.length === 0) {
      throw new AutomationWebhookError({
        code: "INVALID_CONFIG",
        httpStatus: 400,
        message: "Webhook signing secrets must be non-empty strings.",
      });
    }
    if (scheme === "standard-webhooks" && decodeStandardWebhookSecret(secret) === null) {
      throw new AutomationWebhookError({
        code: "INVALID_CONFIG",
        httpStatus: 400,
        message:
          "Standard Webhooks signing secrets must be valid base64 (optionally prefixed with whsec_).",
      });
    }
    normalized.push(secret);
  }
  return normalized;
}

interface CachedConfigsIndex {
  readonly fingerprint: string | null;
  readonly configs: readonly AutomationWebhookConfig[];
  readonly byId: ReadonlyMap<string, AutomationWebhookConfig>;
  readonly byRouteId: ReadonlyMap<string, AutomationWebhookConfig>;
}

interface CachedSecretsIndex {
  readonly fingerprint: string | null;
  readonly secretsByRef: Readonly<Record<string, readonly string[]>>;
}

function indexConfigs(
  configs: readonly AutomationWebhookConfig[],
  fingerprint: string | null,
): CachedConfigsIndex {
  const byId = new Map<string, AutomationWebhookConfig>();
  const byRouteId = new Map<string, AutomationWebhookConfig>();
  for (const config of configs) {
    byId.set(config.id, config);
    byRouteId.set(config.routeId, config);
  }
  return { fingerprint, configs, byId, byRouteId };
}

class AutomationWebhookHostEngine {
  private readonly rootDir: string;
  private readonly receiptStore: WebhookReceiptStore;
  private dispatchAutomation: WebhookAutomationDispatchCallback | undefined;
  private readonly nowMsFn: () => number;
  private readonly spilloverThresholdBytes: number | undefined;
  private readonly previewMaxBytes: number | undefined;
  private readonly checkEnabled: () => boolean;
  private configLockTail: Promise<void> = Promise.resolve();
  private readonly inFlightDeliveries = new Map<string, Promise<void>>();
  private configsCache: CachedConfigsIndex | null = null;
  private secretsCache: CachedSecretsIndex | null = null;

  constructor(rootDir: string, options: MakeAutomationWebhookServiceOptions) {
    this.rootDir = path.resolve(rootDir);
    this.receiptStore = new WebhookReceiptStore({
      rootDir: this.rootDir,
      retentionMs: options.dedupRetentionMs,
    });
    this.dispatchAutomation = options.dispatchAutomation;
    this.nowMsFn = options.nowMs ?? (() => Date.now());
    this.spilloverThresholdBytes = options.spilloverThresholdBytes;
    this.previewMaxBytes = options.previewMaxBytes;
    this.checkEnabled = () => isAutomationWebhooksFeatureEnabled(options);
  }

  get isEnabled(): boolean {
    return this.checkEnabled();
  }

  private assertEnabled(): void {
    if (!this.checkEnabled()) {
      throw featureDisabledError();
    }
  }

  private async withConfigLock<T>(operation: () => Promise<T>): Promise<T> {
    const previous = this.configLockTail;
    let release!: () => void;
    this.configLockTail = new Promise<void>((resolve) => {
      release = resolve;
    });
    await previous;
    try {
      return await operation();
    } finally {
      release();
    }
  }

  private async withDeliveryLock<T>(key: string, operation: () => Promise<T>): Promise<T> {
    while (this.inFlightDeliveries.has(key)) {
      await this.inFlightDeliveries.get(key);
    }
    let release!: () => void;
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    this.inFlightDeliveries.set(key, gate);
    try {
      return await operation();
    } finally {
      if (this.inFlightDeliveries.get(key) === gate) {
        this.inFlightDeliveries.delete(key);
      }
      release();
    }
  }

  private async loadConfigsIndex(realRootDir?: string): Promise<CachedConfigsIndex> {
    const dir = realRootDir ?? (await ensurePrivateWebhookDirectory(this.rootDir));
    const filePath = path.join(dir, AUTOMATION_WEBHOOKS_CONFIGS_FILE);
    const cached = this.configsCache;
    const readResult = await readPrivateWebhookFileUtf8WithStat(
      filePath,
      cached !== null ? cached.fingerprint : null,
    );
    if (readResult.kind === "unchanged" && cached !== null) {
      return cached;
    }
    if (readResult.kind !== "loaded" || readResult.content.trim().length === 0) {
      const empty = indexConfigs([], readResult.kind === "loaded" ? readResult.fingerprint : null);
      this.configsCache = empty;
      return empty;
    }
    const parsed: unknown = JSON.parse(readResult.content);
    const decoded = Schema.decodeUnknownSync(PersistedConfigsSchema)(parsed);
    const indexed = indexConfigs([...decoded.webhooks], readResult.fingerprint);
    this.configsCache = indexed;
    return indexed;
  }

  private async loadConfigs(realRootDir?: string): Promise<AutomationWebhookConfig[]> {
    const indexed = await this.loadConfigsIndex(realRootDir);
    return [...indexed.configs];
  }

  private async saveConfigs(
    webhooks: readonly AutomationWebhookConfig[],
    realRootDir?: string,
  ): Promise<void> {
    const dir = realRootDir ?? (await ensurePrivateWebhookDirectory(this.rootDir));
    const filePath = path.join(dir, AUTOMATION_WEBHOOKS_CONFIGS_FILE);
    try {
      await writePrivateWebhookFileAtomically(
        filePath,
        JSON.stringify({ version: 1 as const, webhooks }, null, 2),
      );
    } catch (error) {
      this.configsCache = null;
      throw error;
    }
    const fingerprint = await statPrivateWebhookFileFingerprint(filePath);
    this.configsCache = indexConfigs([...webhooks], fingerprint);
  }

  private async loadSecretsMap(
    realRootDir?: string,
  ): Promise<Readonly<Record<string, readonly string[]>>> {
    const dir = realRootDir ?? (await ensurePrivateWebhookDirectory(this.rootDir));
    const filePath = path.join(dir, AUTOMATION_WEBHOOKS_SECRETS_FILE);
    const cached = this.secretsCache;
    const readResult = await readPrivateWebhookFileUtf8WithStat(
      filePath,
      cached !== null ? cached.fingerprint : null,
    );
    if (readResult.kind === "unchanged" && cached !== null) {
      return cached.secretsByRef;
    }
    if (readResult.kind !== "loaded" || readResult.content.trim().length === 0) {
      const empty: Record<string, readonly string[]> = {};
      this.secretsCache = {
        fingerprint: readResult.kind === "loaded" ? readResult.fingerprint : null,
        secretsByRef: empty,
      };
      return empty;
    }
    const parsed: unknown = JSON.parse(readResult.content);
    const decoded = Schema.decodeUnknownSync(PersistedSecretsSchema)(parsed);
    const secretsByRef = { ...decoded.secretsByRef };
    this.secretsCache = { fingerprint: readResult.fingerprint, secretsByRef };
    return secretsByRef;
  }

  private async loadSecrets(realRootDir?: string): Promise<Record<string, readonly string[]>> {
    return { ...(await this.loadSecretsMap(realRootDir)) };
  }

  private async saveSecrets(
    secretsByRef: Readonly<Record<string, readonly string[]>>,
    realRootDir?: string,
  ): Promise<void> {
    const dir = realRootDir ?? (await ensurePrivateWebhookDirectory(this.rootDir));
    const filePath = path.join(dir, AUTOMATION_WEBHOOKS_SECRETS_FILE);
    try {
      await writePrivateWebhookFileAtomically(
        filePath,
        JSON.stringify({ version: 1 as const, secretsByRef }, null, 2),
      );
    } catch (error) {
      this.secretsCache = null;
      throw error;
    }
    const fingerprint = await statPrivateWebhookFileFingerprint(filePath);
    this.secretsCache = { fingerprint, secretsByRef: { ...secretsByRef } };
  }

  async registerWebhook(input: RegisterAutomationWebhookInput): Promise<AutomationWebhookConfig> {
    this.assertEnabled();

    return this.withConfigLock(async () => {
      const nowIso = new Date(this.nowMsFn()).toISOString();
      const id = input.id ?? `wh_${randomUUID().replaceAll("-", "")}`;
      const routeId = input.routeId ?? `whr_${randomBytes(16).toString("hex")}`;
      const signingSecretRef = `whsec_ref_${randomUUID().replaceAll("-", "")}`;

      let config: AutomationWebhookConfig;
      try {
        config = Schema.decodeUnknownSync(AutomationWebhookConfig)({
          id,
          automationId: input.automationId,
          projectId: input.projectId,
          routeId,
          name: input.name,
          ...(input.enabled !== undefined ? { enabled: input.enabled } : {}),
          ...(input.signatureScheme !== undefined
            ? { signatureScheme: input.signatureScheme }
            : {}),
          signingSecretRef,
          ...(input.filter !== undefined ? { filter: input.filter } : {}),
          ...(input.runtimeMode !== undefined ? { runtimeMode: input.runtimeMode } : {}),
          ...(input.useWorktree !== undefined ? { useWorktree: input.useWorktree } : {}),
          ...(input.replayWindowSeconds !== undefined
            ? { replayWindowSeconds: input.replayWindowSeconds }
            : {}),
          ...(input.maxBodyBytes !== undefined ? { maxBodyBytes: input.maxBodyBytes } : {}),
          createdAt: nowIso,
          updatedAt: nowIso,
          revokedAt: null,
        });
      } catch (cause) {
        throw new AutomationWebhookError({
          code: "INVALID_CONFIG",
          httpStatus: 400,
          message: `Invalid automation webhook configuration: ${
            cause instanceof Error ? cause.message : String(cause)
          }`,
          cause,
        });
      }

      const validatedSecrets = validateSecretsForScheme(input.secrets, config.signatureScheme);
      const configs = await this.loadConfigs();
      if (configs.some((existing) => existing.id === config.id)) {
        throw new AutomationWebhookError({
          code: "INVALID_CONFIG",
          httpStatus: 400,
          message: `Webhook "${config.id}" already exists.`,
        });
      }
      if (configs.some((existing) => existing.routeId === config.routeId)) {
        throw new AutomationWebhookError({
          code: "INVALID_CONFIG",
          httpStatus: 400,
          message: `Webhook route "${config.routeId}" is already registered.`,
        });
      }

      const secretsByRef = await this.loadSecrets();
      secretsByRef[config.signingSecretRef] = validatedSecrets;

      await this.saveSecrets(secretsByRef);
      configs.push(config);
      await this.saveConfigs(configs);
      return config;
    });
  }

  async rotateWebhookSecrets(input: RotateAutomationWebhookSecretsInput): Promise<void> {
    this.assertEnabled();

    return this.withConfigLock(async () => {
      const configs = await this.loadConfigs();
      const index = configs.findIndex((entry) => entry.id === input.webhookId);
      if (index === -1) {
        throw new AutomationWebhookError({
          code: "WEBHOOK_NOT_FOUND",
          httpStatus: 404,
          message: `Webhook "${input.webhookId}" was not found.`,
        });
      }
      const existing = configs[index]!;
      if (existing.revokedAt !== null) {
        throw new AutomationWebhookError({
          code: "WEBHOOK_REVOKED",
          httpStatus: 410,
          message: `Webhook "${input.webhookId}" has been revoked.`,
        });
      }

      const validatedSecrets = validateSecretsForScheme(input.secrets, existing.signatureScheme);
      const secretsByRef = await this.loadSecrets();
      secretsByRef[existing.signingSecretRef] = validatedSecrets;
      await this.saveSecrets(secretsByRef);

      configs[index] = {
        ...existing,
        updatedAt: new Date(this.nowMsFn()).toISOString(),
      };
      await this.saveConfigs(configs);
    });
  }

  async revokeWebhook(webhookId: AutomationWebhookId): Promise<AutomationWebhookConfig> {
    this.assertEnabled();

    return this.withConfigLock(async () => {
      const configs = await this.loadConfigs();
      const index = configs.findIndex((entry) => entry.id === webhookId);
      if (index === -1) {
        throw new AutomationWebhookError({
          code: "WEBHOOK_NOT_FOUND",
          httpStatus: 404,
          message: `Webhook "${webhookId}" was not found.`,
        });
      }
      const existing = configs[index]!;
      const nowIso = new Date(this.nowMsFn()).toISOString();
      const revoked: AutomationWebhookConfig = {
        ...existing,
        enabled: false,
        revokedAt: existing.revokedAt ?? nowIso,
        updatedAt: nowIso,
      };
      configs[index] = revoked;

      const secretsByRef = await this.loadSecrets();
      delete secretsByRef[existing.signingSecretRef];
      await this.saveSecrets(secretsByRef);
      await this.saveConfigs(configs);
      return revoked;
    });
  }

  async getWebhook(webhookId: AutomationWebhookId): Promise<AutomationWebhookConfig | null> {
    this.assertEnabled();
    const indexed = await this.loadConfigsIndex();
    return indexed.byId.get(webhookId) ?? null;
  }

  async getWebhookByRouteId(routeId: WebhookRouteId): Promise<AutomationWebhookConfig | null> {
    this.assertEnabled();
    const indexed = await this.loadConfigsIndex();
    return indexed.byRouteId.get(routeId) ?? null;
  }

  async listWebhooks(): Promise<readonly AutomationWebhookConfig[]> {
    this.assertEnabled();
    return this.loadConfigs();
  }

  private async resolveWebhookForIngress(request: WebhookIngressRequest): Promise<{
    readonly config: AutomationWebhookConfig;
    readonly secrets: readonly string[];
  }> {
    if (request.webhookOverride) {
      return request.webhookOverride;
    }

    const realRootDir = await ensurePrivateWebhookDirectory(this.rootDir);
    const indexed = await this.loadConfigsIndex(realRootDir);
    const matched =
      request.webhookId !== undefined
        ? indexed.byId.get(request.webhookId)
        : request.routeId !== undefined
          ? indexed.byRouteId.get(request.routeId)
          : undefined;

    if (!matched) {
      throw new AutomationWebhookError({
        code: "WEBHOOK_NOT_FOUND",
        httpStatus: 404,
        message: "Webhook trigger configuration was not found.",
      });
    }

    const secretsByRef = await this.loadSecretsMap(realRootDir);
    const secrets = secretsByRef[matched.signingSecretRef] ?? [];
    return { config: matched, secrets };
  }

  /**
   * Executes the full zero-trust webhook ingress pipeline in strict security order:
   * 1. Beta-gate check (`"automationWebhooks"`)
   * 2. Config / revocation / enabled check
   * 3. Body-size check (`<= 1 MiB`)
   * 4. Constant-time raw-byte HMAC-SHA256 verification (STRICTLY BEFORE `JSON.parse`)
   * 5. 7-day idempotent delivery deduplication check
   * 6. Strict UTF-8 decode + `JSON.parse`
   * 7. Pure RFC 6901 JSON Pointer filter evaluation (`<= 128` rules)
   * 8. `> 60 KiB` isolated `0600` spillover + untrusted-data framing + secret redaction
   * 9. Automation callback dispatch (`approval-required` + `worktree` defaults) & atomic receipt save
   */
  async handleIngress(request: WebhookIngressRequest): Promise<WebhookIngressResult> {
    // Step 1: Authoritative beta gate (refuse Stable immediately).
    this.assertEnabled();

    // Step 2: Resolve webhook target and enforce lifecycle state.
    const { config, secrets } = await this.resolveWebhookForIngress(request);
    if (config.revokedAt !== null) {
      throw new AutomationWebhookError({
        code: "WEBHOOK_REVOKED",
        httpStatus: 410,
        message: `Webhook "${config.id}" has been revoked.`,
      });
    }
    if (!config.enabled) {
      throw new AutomationWebhookError({
        code: "WEBHOOK_DISABLED",
        httpStatus: 403,
        message: `Webhook "${config.id}" is disabled.`,
      });
    }

    // Step 3: Enforce hard body-size cap BEFORE signature hashing or JSON parsing.
    const effectiveMaxBodyBytes = Math.min(config.maxBodyBytes, AUTOMATION_WEBHOOK_MAX_BODY_BYTES);
    if (request.rawBody.byteLength > effectiveMaxBodyBytes) {
      throw new AutomationWebhookError({
        code: "PAYLOAD_TOO_LARGE",
        httpStatus: 413,
        message: `Webhook payload size (${request.rawBody.byteLength} bytes) exceeds maximum of ${effectiveMaxBodyBytes} bytes.`,
      });
    }

    // Step 4: Constant-time raw-byte HMAC-SHA256 signature + replay-window check BEFORE JSON.parse.
    const nowMs = request.nowMs ?? this.nowMsFn();
    const verified = verifyWebhookSignature({
      rawBody: request.rawBody,
      headers: request.headers,
      scheme: config.signatureScheme,
      secrets,
      nowMs,
      replayWindowSeconds: config.replayWindowSeconds,
    });
    if (!verified.ok) {
      throw signatureErrorToWebhookError(verified.code, verified.message);
    }

    // Step 5+: Serialize concurrent deliveries for the same (webhookId, deliveryId).
    const deliveryLockKey = `${config.id}\u0000${verified.deliveryId}`;
    return this.withDeliveryLock(deliveryLockKey, async () => {
      // Step 5: 7-day idempotent deduplication receipt lookup (auto-prunes expired >7d receipts).
      const existingReceipt = await this.receiptStore.findActiveReceipt(
        config.id,
        verified.deliveryId,
        nowMs,
      );
      if (existingReceipt !== null) {
        return {
          status: "duplicate",
          httpStatus: 200,
          deliveryId: verified.deliveryId,
          receipt: existingReceipt,
          dispatched: false,
        } satisfies WebhookIngressResult;
      }

      // Step 6: Strict UTF-8 decode + JSON.parse (ONLY reached after auth & dedup pass!).
      let parsedPayload: unknown;
      try {
        const utf8Text = new TextDecoder("utf-8", { fatal: true }).decode(request.rawBody);
        parsedPayload = JSON.parse(utf8Text);
      } catch (cause) {
        throw new AutomationWebhookError({
          code: "INVALID_JSON",
          httpStatus: 400,
          message: "Webhook request body must be valid UTF-8 JSON.",
          cause,
        });
      }

      // Step 7: Pure RFC 6901 JSON Pointer filter evaluation.
      const filterResult = evaluateWebhookFilters(parsedPayload, config.filter);
      const payloadSha256 = createHash("sha256").update(request.rawBody).digest("hex");
      const receiptId = WebhookReceiptId.makeUnsafe(`whrcpt_${randomUUID().replaceAll("-", "")}`);
      const timestamps = this.receiptStore.computeReceiptTimestamps(nowMs);

      if (!filterResult.matched) {
        const filteredReceipt: WebhookDeliveryReceipt = {
          receiptId,
          webhookId: config.id,
          deliveryId: verified.deliveryId,
          signatureScheme: verified.scheme,
          outcome: "filtered",
          payloadBytes: request.rawBody.byteLength,
          spilledOver: false,
          spilloverPath: null,
          payloadSha256,
          receivedAt: timestamps.receivedAt,
          expiresAt: timestamps.expiresAt,
        };
        const recorded = await this.receiptStore.recordReceipt(filteredReceipt, nowMs);
        if (!recorded.inserted) {
          return {
            status: "duplicate",
            httpStatus: 200,
            deliveryId: verified.deliveryId,
            receipt: recorded.receipt,
            dispatched: false,
          };
        }
        return {
          status: "filtered",
          httpStatus: 202,
          deliveryId: verified.deliveryId,
          receipt: recorded.receipt,
          dispatched: false,
          filterResult,
        };
      }

      // Step 8: Spillover (> 60 KiB) + secret redaction + untrusted-data boundary framing.
      const prepared = await prepareWebhookPayloadForPrompt({
        rootDir: this.rootDir,
        receiptId,
        rawBody: request.rawBody,
        parsedPayload,
        extraSecrets: secrets,
        spilloverThresholdBytes: this.spilloverThresholdBytes,
        previewMaxBytes: this.previewMaxBytes,
        maxBodyBytes: effectiveMaxBodyBytes,
      });

      const framed = buildUntrustedWebhookPromptFrame({
        webhookId: config.id,
        deliveryId: verified.deliveryId,
        receiptId,
        signatureScheme: verified.scheme,
        payloadBytes: prepared.payloadBytes,
        spilledOver: prepared.spilledOver,
        spilloverPath: prepared.spilloverPath,
        inlinePayloadText: prepared.inlineContent,
        extraSecrets: secrets,
      });

      const dispatchPayload: WebhookAutomationDispatchInput = {
        webhookId: config.id,
        automationId: config.automationId,
        projectId: config.projectId,
        routeId: config.routeId,
        deliveryId: verified.deliveryId,
        receiptId,
        signatureScheme: verified.scheme,
        receivedAt: timestamps.receivedAt,
        runtimeMode: config.runtimeMode,
        useWorktree: config.useWorktree,
        worktreeMode: config.useWorktree ? "worktree" : "local",
        payloadBytes: prepared.payloadBytes,
        spilledOver: prepared.spilledOver,
        spilloverPath: prepared.spilloverPath,
        framedPrompt: framed.framedPrompt,
        boundaryNonce: framed.boundaryNonce,
        redactedPayload: prepared.redactedPayload,
      };

      // Step 9: Dispatch into automation callback; roll back spillover artifact on dispatch failure.
      if (this.dispatchAutomation) {
        try {
          await this.dispatchAutomation(dispatchPayload);
        } catch (cause) {
          if (prepared.spilledOver && prepared.spilloverPath !== null) {
            await removeContainedSpilloverFile(this.rootDir, prepared.spilloverPath);
          }
          throw new AutomationWebhookError({
            code: "DISPATCH_FAILED",
            httpStatus: 500,
            message: `Automation webhook dispatch failed: ${
              cause instanceof Error ? cause.message : String(cause)
            }`,
            cause,
          });
        }
      }

      const dispatchedReceipt: WebhookDeliveryReceipt = {
        receiptId,
        webhookId: config.id,
        deliveryId: verified.deliveryId,
        signatureScheme: verified.scheme,
        outcome: "dispatched",
        payloadBytes: prepared.payloadBytes,
        spilledOver: prepared.spilledOver,
        spilloverPath: prepared.spilloverPath,
        payloadSha256,
        receivedAt: timestamps.receivedAt,
        expiresAt: timestamps.expiresAt,
      };
      const recorded = await this.receiptStore.recordReceipt(dispatchedReceipt, nowMs);

      return {
        status: "dispatched",
        httpStatus: 202,
        deliveryId: verified.deliveryId,
        receipt: recorded.receipt,
        dispatched: true,
        filterResult,
        dispatch: dispatchPayload,
      };
    });
  }

  setDispatchCallback(callback: WebhookAutomationDispatchCallback | undefined): void {
    this.assertEnabled();
    this.dispatchAutomation = callback;
  }

  async pruneExpiredReceipts(nowMs?: number): Promise<number> {
    this.assertEnabled();
    return this.receiptStore.pruneExpired(nowMs ?? this.nowMsFn());
  }

  async listReceipts(
    webhookId?: AutomationWebhookId,
    nowMs?: number,
  ): Promise<readonly WebhookDeliveryReceipt[]> {
    this.assertEnabled();
    return this.receiptStore.listReceipts(webhookId, nowMs ?? this.nowMsFn());
  }
}

const buildAutomationWebhookService = (
  rootDir: string,
  options: MakeAutomationWebhookServiceOptions,
): Effect.Effect<AutomationWebhookServiceShape> =>
  Effect.sync(() => {
    const engine = new AutomationWebhookHostEngine(rootDir, options);

    const run = <A>(operation: () => Promise<A>): Effect.Effect<A, AutomationWebhookError> =>
      Effect.tryPromise({
        try: operation,
        catch: toAutomationWebhookError,
      });

    return {
      get enabled() {
        return engine.isEnabled;
      },
      rootDir: path.resolve(rootDir),
      registerWebhook: (input) => run(() => engine.registerWebhook(input)),
      rotateWebhookSecrets: (input) => run(() => engine.rotateWebhookSecrets(input)),
      revokeWebhook: (webhookId) => run(() => engine.revokeWebhook(webhookId)),
      getWebhook: (webhookId) => run(() => engine.getWebhook(webhookId)),
      getWebhookByRouteId: (routeId) => run(() => engine.getWebhookByRouteId(routeId)),
      listWebhooks: () => run(() => engine.listWebhooks()),
      handleIngress: (input) => run(() => engine.handleIngress(input)),
      pruneExpiredReceipts: (nowMs) => run(() => engine.pruneExpiredReceipts(nowMs)),
      listReceipts: (webhookId, nowMs) => run(() => engine.listReceipts(webhookId, nowMs)),
      setDispatchCallback: (callback) =>
        Effect.try({
          try: () => engine.setDispatchCallback(callback),
          catch: toAutomationWebhookError,
        }),
    } satisfies AutomationWebhookServiceShape;
  });

export const makeAutomationWebhookService = (options: MakeAutomationWebhookServiceOptions = {}) =>
  Effect.gen(function* () {
    const rootDir =
      options.rootDir !== undefined
        ? path.resolve(options.rootDir)
        : options.qooqiHome !== undefined
          ? resolveAutomationWebhooksRootDir(options.qooqiHome)
          : path.join((yield* ServerConfig).stateDir, AUTOMATION_WEBHOOKS_DIR_NAME);
    return yield* buildAutomationWebhookService(rootDir, options);
  });

/**
 * Standalone Effect Layer when `rootDir` or `qooqiHome` is supplied explicitly
 * (does not require `ServerConfig`).
 */
export const makeAutomationWebhookServiceLayer = (
  options: MakeAutomationWebhookServiceOptions &
    ({ readonly rootDir: string } | { readonly qooqiHome: string }),
): Layer.Layer<AutomationWebhookService> =>
  Layer.effect(
    AutomationWebhookService,
    buildAutomationWebhookService(
      options.rootDir !== undefined
        ? path.resolve(options.rootDir)
        : resolveAutomationWebhooksRootDir(options.qooqiHome!),
      options,
    ),
  );

/** Live layer wired to `ServerConfig` (`<stateDir>/automation-webhooks`). */
export const AutomationWebhookServiceLive = Layer.effect(
  AutomationWebhookService,
  makeAutomationWebhookService(),
);
