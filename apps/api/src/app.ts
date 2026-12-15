import {
  createMemoryAdvisoryLockCoordinator,
  createPostgresAdvisoryLockCoordinator,
  type AdvisoryLockCoordinator,
} from "./advisoryLock";
import { createArtifactStorage } from "./artifactStorage";
import { sweepArtifactStorage } from "./artifactMigration";
import { createBillingService } from "./billing/service";
import { decideRemoteBillingAccess } from "./billing/accessPolicy";
import { createPolarBillingProvider } from "./billing/polar";
import { createApnsSender } from "./liveActivities/apns";
import { createAccountActivity, pruneAccountActivity } from "./accountActivity";
import { createAccountDeletionService } from "./accountDeletion";
import { createLiveActivityService } from "./liveActivities/service";
import { createCloudflareClient } from "./remote/cloudflare";
import { createPairingRendezvous } from "./remote/pairing";
import { createTunnelCoordinator } from "./remote/tunnels";
import type { AccountErrorBody } from "@qooqi/contracts";
import { Hono } from "hono";
import type { Context } from "hono";
import { bodyLimit } from "hono/body-limit";
import type pg from "pg";
import { createAvatarStorage } from "./avatarStorage";
import {
  DEFAULT_READINESS_DB_PING_TIMEOUT_MS,
  type AdvisoryLockMode,
  type ApiConfig,
  type RateLimitStoreMode,
} from "./config";
import { createDb } from "./db";
import { registerHealthReadinessRoutes, type HealthReadinessOptions } from "./healthReadiness";
import { createIdentityAdapters } from "./identity";
import type { PerfRecorder } from "./perf";
import type { IdentityAdapters } from "./identity/interfaces";
import { ARTIFACT_MAX_HTML_BYTES } from "@qooqi/contracts";
import { createConnectorsCatalogRoutes } from "./connectorsCatalog";
import { resolveRateLimitStoreFactory, type RateLimitStoreFactory } from "./rateLimit";
import {
  createMemoryRateLimitStore,
  createPostgresRateLimitStore,
  type RateLimitStore,
} from "./rateLimitStore";
import { createWebhookRelayRoutes, type WebhookRelayRouteOptions } from "./webhookRelay";
import { AVATAR_MAX_BYTES, createV1Routes } from "./routes/v1";

/**
 * The default request limit outside avatar and artifact uploads. Each regular payload
 * this API takes is small structured data — an email address, a token, a
 * profile, a host record whose contract-level field bounds sum to a few tens
 * of KB — so 64 KB is comfortably above any honest request while stopping an
 * unauthenticated caller from making `c.req.json()` buffer megabytes before
 * schema validation ever runs. The middleware rejects both an oversized
 * `Content-Length` up front and a streaming body the moment it crosses the
 * limit. The one binary route — the avatar upload — gets its own, larger
 * limit below, aligned with the route's own byte cap.
 */
export const API_MAX_BODY_BYTES = 64 * 1024;

const WEBHOOK_INGRESS_PATH_RE = /^\/api\/v1\/webhooks\/ingress\/[^/]+$/;
const ARTIFACT_PUT_PATH_RE = /^\/api\/v1\/artifacts\/[0-9a-f]{32}$/;

// Before the routes, so no handler ever parses an oversized body. 413 in
// the documented error shape: `validation_failed` because the cure is the
// caller's (shrink the request), and the client already renders that code.
function oversizedBody(c: Context) {
  const body: AccountErrorBody = {
    error: "validation_failed",
    message: "Request body is too large",
  };
  return c.json(body, 413);
}

const defaultApiBodyLimit = bodyLimit({
  maxSize: API_MAX_BODY_BYTES,
  onError: oversizedBody,
});

// Allow for JSON escaping without relaxing unrelated routes.
const artifactPutBodyLimit = bodyLimit({
  maxSize: 2 * ARTIFACT_MAX_HTML_BYTES + 2048,
  onError: oversizedBody,
});

export async function createApp(
  config: ApiConfig,
  dependencies: {
    createTunnels?: typeof createTunnelCoordinator;
    /** Opt-in instrumentation (QOOQI_API_PERF=1); absent means no overhead and no headers. */
    perf?: PerfRecorder;
    /** Stateless inbound webhook relay resolver/transport overrides. */
    webhookRelay?: WebhookRelayRouteOptions;
    /** Optional distributed or custom rate-limit store (or factory) override. */
    rateLimitStore?: RateLimitStore | RateLimitStoreFactory;
    /** Optional single-flight advisory lock coordinator override. */
    advisoryLock?: AdvisoryLockCoordinator;
    /** Optional overrides for /health, /livez, and /readyz probes. */
    readiness?: Partial<
      Pick<HealthReadinessOptions, "db" | "checkRateLimitStore" | "dbPingTimeoutMs" | "now">
    >;
  } = {},
): Promise<{
  app: Hono;
  identity: IdentityAdapters;
  pool: pg.Pool;
  tunnels?: ReturnType<typeof createTunnelCoordinator>;
  advisoryLock: AdvisoryLockCoordinator;
  rateLimitStoreMode: RateLimitStoreMode;
  advisoryLockMode: AdvisoryLockMode;
  cleanup: () => Promise<void>;
  flushLiveActivities: () => Promise<void>;
  flushArtifacts?: () => Promise<void>;
  flushBilling?: () => Promise<void>;
}> {
  const { db, pool } = createDb(config.databaseUrl);
  dependencies.perf?.instrumentPool(pool);
  const identity = await createIdentityAdapters(config, db);
  const artifactConfig = config.artifactStorage;
  const artifactStorage = artifactConfig ? createArtifactStorage(artifactConfig) : undefined;
  const avatarStorage = config.avatarStorage
    ? createAvatarStorage(config.avatarStorage)
    : undefined;
  const billing = config.polarBilling
    ? createBillingService({ pool, provider: createPolarBillingProvider(config.polarBilling) })
    : undefined;
  try {
    // Refuse mixing sandbox and production ledgers before serving any request.
    await billing?.initialize();
  } catch (error) {
    await identity.close();
    await pool.end();
    throw error;
  }
  const accountActivity = config.accountActivityHmacKey
    ? createAccountActivity(db, config.accountActivityHmacKey)
    : undefined;
  const accountDeletion = createAccountDeletionService({
    ...(accountActivity ? { accountActivity } : {}),
    ...(billing ? { billing } : {}),
    db,
    verifier: identity.verifier,
    ...(avatarStorage ? { avatarStorage } : {}),
  });

  const tunnels = config.cloudflareTunnel
    ? (dependencies.createTunnels ?? createTunnelCoordinator)(
        db,
        createCloudflareClient(config.cloudflareTunnel),
        config.cloudflareTunnel.domain,
      )
    : undefined;
  const sendPush = config.apns ? createApnsSender(config.apns) : undefined;
  const liveActivities =
    config.apns && sendPush
      ? createLiveActivityService({
          pool,
          environment: config.apns.environment,
          send: sendPush,
          sendNotification: sendPush,
          isMember: async (userId, orgId) =>
            (await identity.grants.listUserOrganizations(userId, { freshMembership: true })).some(
              (org) => org.orgId === orgId,
            ),
          ...(config.remoteBillingEnforced === true
            ? {
                isRemoteAccessAllowed: async (userId: string) =>
                  decideRemoteBillingAccess({
                    enforcementEnabled: true,
                    status: await billing?.access(userId),
                  }).allowed,
              }
            : {}),
        })
      : undefined;
  const rateLimitStoreMode: RateLimitStoreMode = config.rateLimit?.store ?? "memory";
  const rateLimitWindowMode = config.rateLimit?.windowMode ?? "sliding";
  const rateLimitFailurePolicy = config.rateLimit?.failurePolicy ?? "fail-closed";
  const advisoryLockMode: AdvisoryLockMode = config.advisoryLock?.mode ?? "memory";

  let rateLimitStoreFactory: RateLimitStoreFactory | undefined;
  let pruneRateLimits: (() => Promise<unknown> | unknown) | undefined;

  if (dependencies.rateLimitStore) {
    rateLimitStoreFactory = resolveRateLimitStoreFactory(dependencies.rateLimitStore);
    if (typeof dependencies.rateLimitStore === "object" && dependencies.rateLimitStore.prune) {
      const injectedPrune = dependencies.rateLimitStore.prune;
      pruneRateLimits = () => injectedPrune();
    }
  } else if (rateLimitStoreMode === "postgres") {
    const pgStoreBase = {
      db: pool,
      mode: rateLimitWindowMode,
      failurePolicy: rateLimitFailurePolicy,
      ...(config.rateLimit?.schemaName ? { schemaName: config.rateLimit.schemaName } : {}),
      ...(config.rateLimit?.tableName ? { tableName: config.rateLimit.tableName } : {}),
      ...(config.rateLimit?.pruneBatchSize !== undefined
        ? { pruneBatchSize: config.rateLimit.pruneBatchSize }
        : {}),
      ...(config.rateLimit?.pruneEveryNConsumes !== undefined
        ? { pruneEveryNConsumes: config.rateLimit.pruneEveryNConsumes }
        : {}),
      onError: (
        _error: unknown,
        context: { readonly namespace: string; readonly operation: "consume" | "prune" },
      ) => {
        console.warn(
          `[api] rate-limit store ${context.operation} degraded (namespace=${context.namespace})`,
        );
      },
    };
    rateLimitStoreFactory = (namespace: string) =>
      createPostgresRateLimitStore({ ...pgStoreBase, namespace });
    const pgRateLimitPruner = createPostgresRateLimitStore({
      ...pgStoreBase,
      namespace: "cleanup",
    });
    pruneRateLimits = () => pgRateLimitPruner.prune?.();
  } else if (rateLimitWindowMode === "fixed") {
    rateLimitStoreFactory = () => createMemoryRateLimitStore({ mode: "fixed" });
  }

  const advisoryLock: AdvisoryLockCoordinator =
    dependencies.advisoryLock ??
    (advisoryLockMode === "postgres"
      ? createPostgresAdvisoryLockCoordinator({
          pool,
          onUnlockError: (_error, context) => {
            console.warn(
              `[api] advisory lock unlock degraded (namespace=${context.namespace}, key=${context.key})`,
            );
          },
        })
      : createMemoryAdvisoryLockCoordinator());

  const app = new Hono();
  if (dependencies.perf) app.use("*", dependencies.perf.middleware);

  registerHealthReadinessRoutes(app, {
    db: dependencies.readiness?.db ?? pool,
    rateLimitStoreMode,
    rateLimitWindowMode,
    rateLimitFailurePolicy,
    ...(dependencies.readiness?.checkRateLimitStore
      ? { checkRateLimitStore: dependencies.readiness.checkRateLimitStore }
      : {}),
    advisoryLockMode,
    advisoryLock,
    dbPingTimeoutMs:
      dependencies.readiness?.dbPingTimeoutMs ??
      config.readiness?.dbPingTimeoutMs ??
      DEFAULT_READINESS_DB_PING_TIMEOUT_MS,
    ...(dependencies.readiness?.now ? { now: dependencies.readiness.now } : {}),
  });

  // The avatar upload is the one binary route and legitimately exceeds the
  // JSON cap. Its transport limit sits ABOVE the route's own AVATAR_MAX_BYTES
  // so the documented cap answers as the route's 400 (with the actionable
  // message), and this middleware only stops grossly oversized streams.
  app.use(
    "/api/v1/profile/avatar",
    bodyLimit({ maxSize: AVATAR_MAX_BYTES + API_MAX_BODY_BYTES, onError: oversizedBody }),
  );
  app.use("/api/*", async (c, next) =>
    c.req.path === "/api/v1/profile/avatar" ||
    (c.req.method === "POST" && WEBHOOK_INGRESS_PATH_RE.test(c.req.path))
      ? next()
      : (c.req.method === "PUT" && ARTIFACT_PUT_PATH_RE.test(c.req.path)
          ? artifactPutBodyLimit
          : defaultApiBodyLimit)(c, next),
  );

  app.route("/api/v1/connectors", createConnectorsCatalogRoutes());
  app.route("/api/v1/webhooks", createWebhookRelayRoutes(dependencies.webhookRelay));
  app.route(
    "/api/v1",
    createV1Routes({
      accountDeletion,
      ...(accountActivity ? { accountActivity } : {}),
      ...(billing ? { billing } : {}),
      ...(config.polarBilling
        ? { webCheckoutOrigin: new URL(config.polarBilling.checkoutSuccessUrl).origin }
        : {}),
      ...(tunnels ? { tunnels } : {}),
      ...(liveActivities ? { liveActivities } : {}),
      ...(config.remoteTestUserIds ? { remoteTestUserIds: config.remoteTestUserIds } : {}),
      remoteBetaAccessEnabled: config.remoteBetaAccessEnabled === true,
      remoteBillingEnforced: config.remoteBillingEnforced === true,
      profileBillingEnforced: config.profileBillingEnforced === true,
      verifier: identity.verifier,
      grants: identity.grants,
      signing: identity.signing,
      hostKeys: identity.hostKeys,
      devices: identity.devices,
      hostGrants: identity.hostGrants,
      hostSecrets: identity.hostSecrets,
      accountBaseUrl: config.baseUrl,
      apiIssuer: config.apiPublicUrl,
      ...(artifactStorage ? { artifactStorage } : {}),
      ...(config.artifactPublicOrigin ? { artifactPublicOrigin: config.artifactPublicOrigin } : {}),
      db,
      ...(avatarStorage ? { avatarStorage } : {}),
      trustedProxyHops: config.trustedProxyHops,
      ...(config.profileProxySecret ? { profileProxySecret: config.profileProxySecret } : {}),
      ...(rateLimitStoreFactory ? { rateLimitStore: rateLimitStoreFactory } : {}),
    }),
  );
  // Older relay clients fail closed; there is no internal revocation feed.
  app.get("/internal/revocations", (c) =>
    c.json(
      { error: "unauthorized", message: "Relay service token invalid" } satisfies AccountErrorBody,
      401,
    ),
  );

  /**
   * Safety net: any unhandled throw under an API route still answers with an
   * AccountErrorBody. Without this Hono emits plain-text "Internal Server
   * Error", so a client parsing the documented JSON shape fails on exactly the
   * responses it most needs to read. Non-API paths keep the default handler.
   */
  app.onError((error, c) => {
    if (!c.req.path.startsWith("/api/") && !c.req.path.startsWith("/internal/")) throw error;
    // Database errors can embed SQL parameters (including rendezvous secrets).
    console.error(`[api] unhandled error on ${c.req.method} ${c.req.routePath}`);
    const body: AccountErrorBody = {
      error: "internal_error",
      message: "Something went wrong handling this request",
    };
    return c.json(body, 500);
  });

  /**
   * This service is an API and nothing else — there is no auth ceremony UI to
   * serve: email-code sign-in happens in the app, and SSO finishes on the
   * identity provider's own hosted page. A human who reaches the root (or any
   * other non-API path) gets a sentence telling them where they are rather
   * than a 404 that reads like an outage.
   */
  app.notFound((c) => {
    if (c.req.path.startsWith("/api/") || c.req.path.startsWith("/internal/")) {
      const body: AccountErrorBody = { error: "validation_failed", message: "Unknown API route" };
      return c.json(body, 404);
    }
    return c.text(
      "Qooqi account API. Sign in from the Qooqi app. See https://github.com/smolboon/qooqi",
      200,
    );
  });

  return {
    app,
    identity,
    pool,
    ...(tunnels ? { tunnels } : {}),
    advisoryLock,
    rateLimitStoreMode,
    advisoryLockMode,
    ...(artifactStorage && artifactConfig
      ? {
          flushArtifacts: () =>
            sweepArtifactStorage(db, artifactStorage, artifactConfig.mode, { advisoryLock }),
        }
      : {}),
    flushLiveActivities: async () => {
      if (!liveActivities) return;
      await advisoryLock.withLock("api:maintenance", "live-activities-flush", () =>
        liveActivities.flush(),
      );
    },
    ...(billing
      ? {
          flushBilling: async () => {
            await advisoryLock.withLock("api:maintenance", "billing-flush", () => billing.flush());
          },
        }
      : {}),
    cleanup: async () => {
      await advisoryLock.withLock("api:maintenance", "cleanup", async () => {
        try {
          await accountDeletion.flush();
          await createPairingRendezvous(db, config.apiPublicUrl).cleanup();
          // Before tunnel cleanup, so a host unlinked here retires its tunnel in the same pass.
          const retired = await identity.hostKeys.retireStaleHosts();
          if (retired.superseded > 0 || retired.abandoned > 0) {
            console.log(
              `[api] unlinked stale hosts: ${retired.superseded} superseded, ${retired.abandoned} abandoned`,
            );
          }
          await tunnels?.cleanup();
        } finally {
          // Retention used to run with every push sweep; a failing sweep above
          // must not stop it.
          await Promise.all([
            liveActivities?.prune(),
            pruneAccountActivity(db),
            Promise.resolve()
              .then(() => pruneRateLimits?.())
              .catch(() => {}),
          ]);
        }
      });
    },
  };
}
