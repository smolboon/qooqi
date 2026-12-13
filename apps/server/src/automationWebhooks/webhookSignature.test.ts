import { describe, expect, it } from "vitest";

import {
  QOOQI_WEBHOOK_DELIVERY_ID_HEADER,
  QOOQI_WEBHOOK_SIGNATURE_HEADER,
  QOOQI_WEBHOOK_TIMESTAMP_HEADER,
  STANDARD_WEBHOOK_ID_HEADER,
  STANDARD_WEBHOOK_SIGNATURE_HEADER,
  STANDARD_WEBHOOK_TIMESTAMP_HEADER,
  decodeStandardWebhookSecret,
  signQooqiWebhook,
  signStandardWebhook,
  verifyWebhookSignature,
} from "./webhookSignature.ts";

describe("webhookSignature", () => {
  const FIXED_NOW_MS = 1_765_000_000_000;
  const FIXED_NOW_SEC = Math.floor(FIXED_NOW_MS / 1_000);

  describe("qooqi-hmac-sha256", () => {
    it("verifies valid raw-byte signatures and preserves exact whitespace/byte sensitivity", () => {
      const rawBody = new TextEncoder().encode('{ "action" : "opened",\n "n": 1 }');
      const secret = "qooqi-test-signing-secret-0123456789";
      const signed = signQooqiWebhook({
        rawBody,
        secret,
        timestampSeconds: FIXED_NOW_SEC,
        deliveryId: "deliv_001",
      });

      const ok = verifyWebhookSignature({
        rawBody,
        headers: signed.headers,
        scheme: "qooqi-hmac-sha256",
        secrets: [secret],
        nowMs: FIXED_NOW_MS,
      });
      expect(ok).toEqual({
        ok: true,
        scheme: "qooqi-hmac-sha256",
        deliveryId: "deliv_001",
        timestampSeconds: FIXED_NOW_SEC,
        matchedKeyIndex: 0,
      });

      // Re-serialized equivalent JSON MUST fail because signing covers raw bytes.
      const reserialized = new TextEncoder().encode('{"action":"opened","n":1}');
      const tampered = verifyWebhookSignature({
        rawBody: reserialized,
        headers: signed.headers,
        scheme: "qooqi-hmac-sha256",
        secrets: [secret],
        nowMs: FIXED_NOW_MS,
      });
      expect(tampered.ok).toBe(false);
      if (!tampered.ok) {
        expect(tampered.code).toBe("INVALID_SIGNATURE");
      }
    });

    it("rejects malformed JSON with an invalid signature strictly as INVALID_SIGNATURE (never parses)", () => {
      const malformedJson = new TextEncoder().encode("<<<not json at all{{{");
      const result = verifyWebhookSignature({
        rawBody: malformedJson,
        headers: {
          [QOOQI_WEBHOOK_SIGNATURE_HEADER]: `sha256=${"0".repeat(64)}`,
          [QOOQI_WEBHOOK_TIMESTAMP_HEADER]: String(FIXED_NOW_SEC),
          [QOOQI_WEBHOOK_DELIVERY_ID_HEADER]: "deliv_bad_json",
        },
        scheme: "qooqi-hmac-sha256",
        secrets: ["real-secret"],
        nowMs: FIXED_NOW_MS,
      });
      expect(result.ok).toBe(false);
      if (!result.ok) {
        expect(result.code).toBe("INVALID_SIGNATURE");
      }
    });

    it("enforces the 300s replay window for both past and future timestamps", () => {
      const rawBody = new TextEncoder().encode('{"ok":true}');
      const secret = "replay-window-secret";

      // Exactly 300s old & 300s future: allowed
      for (const offset of [-300, 0, 300]) {
        const ts = FIXED_NOW_SEC + offset;
        const signed = signQooqiWebhook({
          rawBody,
          secret,
          timestampSeconds: ts,
          deliveryId: `deliv_ok_${offset}`,
        });
        const res = verifyWebhookSignature({
          rawBody,
          headers: signed.headers,
          scheme: "qooqi-hmac-sha256",
          secrets: [secret],
          nowMs: FIXED_NOW_MS,
        });
        expect(res.ok).toBe(true);
      }

      // 301s old & 301s future: rejected
      for (const offset of [-301, 301]) {
        const ts = FIXED_NOW_SEC + offset;
        const signed = signQooqiWebhook({
          rawBody,
          secret,
          timestampSeconds: ts,
          deliveryId: `deliv_expired_${offset}`,
        });
        const res = verifyWebhookSignature({
          rawBody,
          headers: signed.headers,
          scheme: "qooqi-hmac-sha256",
          secrets: [secret],
          nowMs: FIXED_NOW_MS,
        });
        expect(res.ok).toBe(false);
        if (!res.ok) {
          expect(res.code).toBe("TIMESTAMP_OUT_OF_WINDOW");
        }
      }
    });

    it("prevents timestamp or delivery-id substitution attacks", () => {
      const rawBody = new TextEncoder().encode('{"event":"push"}');
      const secret = "binding-secret";
      const signed = signQooqiWebhook({
        rawBody,
        secret,
        timestampSeconds: FIXED_NOW_SEC - 10,
        deliveryId: "deliv_original",
      });

      const swappedTs = verifyWebhookSignature({
        rawBody,
        headers: {
          ...signed.headers,
          [QOOQI_WEBHOOK_TIMESTAMP_HEADER]: String(FIXED_NOW_SEC),
        },
        scheme: "qooqi-hmac-sha256",
        secrets: [secret],
        nowMs: FIXED_NOW_MS,
      });
      expect(swappedTs.ok).toBe(false);

      const swappedId = verifyWebhookSignature({
        rawBody,
        headers: {
          ...signed.headers,
          [QOOQI_WEBHOOK_DELIVERY_ID_HEADER]: "deliv_forged",
        },
        scheme: "qooqi-hmac-sha256",
        secrets: [secret],
        nowMs: FIXED_NOW_MS,
      });
      expect(swappedId.ok).toBe(false);
    });

    it("rejects missing, malformed, and conflicting duplicate headers", () => {
      const rawBody = new TextEncoder().encode("{}");
      expect(
        verifyWebhookSignature({
          rawBody,
          headers: {},
          scheme: "qooqi-hmac-sha256",
          secrets: ["s"],
          nowMs: FIXED_NOW_MS,
        }),
      ).toMatchObject({ ok: false, code: "MISSING_HEADER" });

      expect(
        verifyWebhookSignature({
          rawBody,
          headers: {
            [QOOQI_WEBHOOK_SIGNATURE_HEADER]: "sha256=not-hex",
            [QOOQI_WEBHOOK_TIMESTAMP_HEADER]: String(FIXED_NOW_SEC),
            [QOOQI_WEBHOOK_DELIVERY_ID_HEADER]: "d1",
          },
          scheme: "qooqi-hmac-sha256",
          secrets: ["s"],
          nowMs: FIXED_NOW_MS,
        }),
      ).toMatchObject({ ok: false, code: "MALFORMED_HEADER" });

      expect(
        verifyWebhookSignature({
          rawBody,
          headers: {
            [QOOQI_WEBHOOK_SIGNATURE_HEADER]: `sha256=${"a".repeat(64)}`,
            [QOOQI_WEBHOOK_TIMESTAMP_HEADER]: [String(FIXED_NOW_SEC), String(FIXED_NOW_SEC - 1)],
            [QOOQI_WEBHOOK_DELIVERY_ID_HEADER]: "d1",
          },
          scheme: "qooqi-hmac-sha256",
          secrets: ["s"],
          nowMs: FIXED_NOW_MS,
        }),
      ).toMatchObject({ ok: false, code: "MALFORMED_HEADER" });
    });
  });

  describe("standard-webhooks (Svix)", () => {
    const secretOld = `whsec_${Buffer.from("old-rotation-key-material-32bytes!").toString("base64")}`;
    const secretNew = `whsec_${Buffer.from("new-rotation-key-material-32bytes!").toString("base64")}`;
    const secretWrong = `whsec_${Buffer.from("completely-wrong-key-material-999!").toString("base64")}`;

    it("decodes whsec_<base64> secrets strictly and rejects invalid base64", () => {
      const decoded = decodeStandardWebhookSecret(secretNew);
      expect(decoded?.toString("utf8")).toBe("new-rotation-key-material-32bytes!");
      expect(decodeStandardWebhookSecret("whsec_not*valid*base64!")).toBeNull();
      expect(decodeStandardWebhookSecret("whsec_")).toBeNull();
      expect(decodeStandardWebhookSecret("")).toBeNull();
    });

    it("verifies whsec_ signatures and supports multi-key + multi-signature space-separated rotation", () => {
      const rawBody = new TextEncoder().encode('{"type":"invoice.paid","amount":4200}');
      const signedOld = signStandardWebhook({
        rawBody,
        secret: secretOld,
        timestampSeconds: FIXED_NOW_SEC,
        webhookId: "msg_svix_1",
      });
      const signedWrong = signStandardWebhook({
        rawBody,
        secret: secretWrong,
        timestampSeconds: FIXED_NOW_SEC,
        webhookId: "msg_svix_1",
      });

      // Space-separated multi-signature header with an unknown v2 token, a wrong v1, and the rotated old v1.
      const headers = new Headers({
        [STANDARD_WEBHOOK_ID_HEADER]: "msg_svix_1",
        [STANDARD_WEBHOOK_TIMESTAMP_HEADER]: String(FIXED_NOW_SEC),
        [STANDARD_WEBHOOK_SIGNATURE_HEADER]: `v2,ignoredtoken ${signedWrong.signature} ${signedOld.signature}`,
      });

      const verified = verifyWebhookSignature({
        rawBody,
        headers,
        scheme: "standard-webhooks",
        secrets: [secretNew, secretOld],
        nowMs: FIXED_NOW_MS,
      });
      expect(verified).toEqual({
        ok: true,
        scheme: "standard-webhooks",
        deliveryId: "msg_svix_1",
        timestampSeconds: FIXED_NOW_SEC,
        matchedKeyIndex: 1,
      });
    });

    it("rejects Standard Webhooks signatures outside the replay window or signed with unknown keys", () => {
      const rawBody = new TextEncoder().encode('{"type":"ping"}');
      const expired = signStandardWebhook({
        rawBody,
        secret: secretNew,
        timestampSeconds: FIXED_NOW_SEC - 305,
        webhookId: "msg_stale",
      });
      expect(
        verifyWebhookSignature({
          rawBody,
          headers: expired.headers,
          scheme: "standard-webhooks",
          secrets: [secretNew],
          nowMs: FIXED_NOW_MS,
        }),
      ).toMatchObject({ ok: false, code: "TIMESTAMP_OUT_OF_WINDOW" });

      const wrong = signStandardWebhook({
        rawBody,
        secret: secretWrong,
        timestampSeconds: FIXED_NOW_SEC,
        webhookId: "msg_wrong",
      });
      expect(
        verifyWebhookSignature({
          rawBody,
          headers: wrong.headers,
          scheme: "standard-webhooks",
          secrets: [secretNew, secretOld],
          nowMs: FIXED_NOW_MS,
        }),
      ).toMatchObject({ ok: false, code: "INVALID_SIGNATURE" });
    });
  });
});
