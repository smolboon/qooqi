import { connect } from "node:http2";
import { importPKCS8, SignJWT } from "jose";
import type { CompletionPreviewEnvelope } from "@qooqi/contracts";
import type { ApnsConfig } from "../config";

export type ActivityDelivery = {
  environment: "sandbox" | "production";
  token: string;
  activityId: string;
  timestamp: number;
  event: "update" | "end";
  contentState: unknown;
};
export type NotificationDelivery = {
  environment: "sandbox" | "production";
  token: string;
  notificationId: string;
  threadId: string;
  turnId: string;
  result: "completed" | "failed";
  preview?: CompletionPreviewEnvelope & {
    notificationId: string;
    deviceJkt: string;
    hostId: string;
    sourceThreadId: string;
    sourceTurnId: string;
  };
};
export type ApnsResult = "delivered" | "invalid-token" | "retry" | "rejected";

function serializeNotification(delivery: NotificationDelivery): string {
  const generic = {
    aps: {
      alert: {
        title: "Qooqi",
        body: delivery.result === "completed" ? "Response ready" : "Run failed",
      },
      sound: "default",
    },
    source: "codex.runCompletion",
    threadId: delivery.threadId,
    turnId: delivery.turnId,
    result: delivery.result,
  };
  if (delivery.preview && delivery.result === "completed") {
    const enriched = JSON.stringify({
      ...generic,
      aps: { ...generic.aps, "mutable-content": 1 },
      completionPreview: delivery.preview,
    });
    // A large routing ID or ciphertext must not drop the completion alert.
    if (Buffer.byteLength(enriched) <= 4096) return enriched;
  }
  return JSON.stringify(generic);
}

/** One bounded HTTP/2 request. No credentials or Apple response bodies escape this boundary. */
export function createApnsSender(config: ApnsConfig) {
  // Import keys lazily on first send so malformed PEM config fails on delivery
  // rather than emitting an unhandled rejection at factory construction time.
  let keyPromise: ReturnType<typeof importPKCS8> | undefined;
  let productionKeyPromise: ReturnType<typeof importPKCS8> | undefined;
  const loadKey = (environment: ActivityDelivery["environment"]) => {
    if (environment === "production" && config.productionCredentials) {
      if (!productionKeyPromise) {
        const pending = importPKCS8(config.productionCredentials.privateKey, "ES256");
        productionKeyPromise = pending;
        pending.catch(() => {
          if (productionKeyPromise === pending) productionKeyPromise = undefined;
        });
      }
      return productionKeyPromise;
    }
    if (!keyPromise) {
      const pending = importPKCS8(config.privateKey, "ES256");
      keyPromise = pending;
      pending.catch(() => {
        if (keyPromise === pending) keyPromise = undefined;
      });
    }
    return keyPromise;
  };
  const cached: Partial<Record<ActivityDelivery["environment"], { jwt: string; created: number }>> =
    {};
  return async (delivery: ActivityDelivery | NotificationDelivery): Promise<ApnsResult> => {
    const notification = "notificationId" in delivery;
    if (config.environment !== "both" && delivery.environment !== config.environment)
      return "rejected";
    const now = Math.floor(Date.now() / 1000);
    // A cached Sandbox JWT cannot authenticate a Production-only Apple key.
    let credential = cached[delivery.environment];
    if (!credential || now - credential.created >= 3000) {
      credential = {
        jwt: await new SignJWT({})
          .setProtectedHeader({
            alg: "ES256",
            kid:
              delivery.environment === "production"
                ? (config.productionCredentials?.keyId ?? config.keyId)
                : config.keyId,
          })
          .setIssuer(config.teamId)
          .setIssuedAt(now)
          .sign(await loadKey(delivery.environment)),
        created: now,
      };
      cached[delivery.environment] = credential;
    }
    const authorization = credential.jwt;
    // Each persisted subscription retains its signing environment; TestFlight
    // must not redirect existing development tokens to the production gateway.
    const origin =
      delivery.environment === "sandbox"
        ? "https://api.sandbox.push.apple.com"
        : "https://api.push.apple.com";
    return new Promise<ApnsResult>((resolve) => {
      const session = connect(origin);
      const timer = setTimeout(() => finish("retry"), 8000);
      timer.unref?.();
      let settled = false;
      function finish(result: ApnsResult) {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        session.destroy();
        resolve(result);
      }
      session.on("error", () => finish("retry"));
      session.on("close", () => finish("retry"));
      session.on("connect", () => {
        if (settled) return;
        const stream = session.request({
          ":method": "POST",
          ":path": `/3/device/${delivery.token}`,
          authorization: `bearer ${authorization}`,
          "apns-topic": notification
            ? config.bundleId
            : `${config.bundleId}.push-type.liveactivity`,
          "apns-push-type": notification ? "alert" : "liveactivity",
          "apns-priority": notification || delivery.event === "end" ? "10" : "5",
          "apns-expiration": String(now + (notification ? 3600 : 60)),
          "apns-collapse-id": notification ? delivery.notificationId : delivery.activityId,
        });
        let status = 0;
        const bodyChunks: Buffer[] = [];
        let bodyBytes = 0;
        stream.on("response", (headers) => {
          status = Number(headers[":status"]);
        });
        stream.on("data", (chunk: Buffer) => {
          const remaining = 1024 - bodyBytes;
          if (remaining <= 0) return;
          const slice = chunk.byteLength <= remaining ? chunk : chunk.subarray(0, remaining);
          bodyChunks.push(slice);
          bodyBytes += slice.byteLength;
        });
        stream.on("error", () => finish("retry"));
        stream.on("aborted", () => finish("retry"));
        stream.on("close", () => finish("retry"));
        stream.on("end", () => {
          if (status === 200) {
            finish("delivered");
            return;
          }
          let reason: unknown;
          try {
            const body = bodyBytes > 0 ? Buffer.concat(bodyChunks, bodyBytes).toString("utf8") : "";
            reason = (JSON.parse(body) as { reason?: string }).reason;
          } catch {
            /* No raw response logging. */
          }
          finish(
            status === 410 || reason === "BadDeviceToken" || reason === "DeviceTokenNotForTopic"
              ? "invalid-token"
              : status === 429 || status >= 500
                ? "retry"
                : "rejected",
          );
        });
        stream.end(
          notification
            ? serializeNotification(delivery)
            : JSON.stringify({
                aps: {
                  timestamp: delivery.timestamp,
                  event: delivery.event,
                  "content-state": delivery.contentState,
                  ...(delivery.event === "end"
                    ? { "dismissal-date": now + 60 }
                    : { "stale-date": now + 90 }),
                },
              }),
        );
      });
    });
  };
}
