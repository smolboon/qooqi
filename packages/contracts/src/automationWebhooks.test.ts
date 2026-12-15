import { assert, describe, it } from "@effect/vitest";
import { Effect, Schema } from "effect";

import {
  AUTOMATION_WEBHOOK_MAX_BODY_BYTES,
  AUTOMATION_WEBHOOK_MAX_FILTER_RULES,
  AUTOMATION_WEBHOOK_REPLAY_WINDOW_SECONDS,
  AUTOMATION_WEBHOOKS_BETA_FEATURE_KEY,
  AutomationWebhookConfig,
  isValidRfc6901JsonPointer,
  isValidWebhookRouteId,
  Rfc6901JsonPointer,
  WebhookDeliveryReceipt,
  WebhookFilterOperator,
  WebhookJsonPointerFilter,
  WebhookRelayErrorBody,
  WebhookRelayStatusCode,
  WebhookSignatureScheme,
} from "./automationWebhooks";

const decode = <S extends Schema.Top>(
  schema: S,
  input: unknown,
): Effect.Effect<Schema.Schema.Type<S>, Schema.SchemaError, never> =>
  Schema.decodeUnknownEffect(schema as never)(input) as Effect.Effect<
    Schema.Schema.Type<S>,
    Schema.SchemaError,
    never
  >;

describe("automationWebhooks contracts", () => {
  it.effect("exports beta feature key and safe defaults for AutomationWebhookConfig", () =>
    Effect.gen(function* () {
      assert.strictEqual(AUTOMATION_WEBHOOKS_BETA_FEATURE_KEY, "automationWebhooks");

      const config = yield* decode(AutomationWebhookConfig, {
        id: "wh_github_pr",
        automationId: "auto-1",
        projectId: "proj-1",
        routeId: "whr_abcdef1234",
        name: "GitHub PR Trigger",
        signingSecretRef: "secret_ref_1",
        createdAt: "2026-12-13T10:00:00.000Z",
        updatedAt: "2026-12-13T10:00:00.000Z",
      });

      assert.strictEqual(config.runtimeMode, "approval-required");
      assert.strictEqual(config.useWorktree, true);
      assert.strictEqual(config.enabled, true);
      assert.strictEqual(config.signatureScheme, "qooqi-hmac-sha256");
      assert.strictEqual(config.replayWindowSeconds, AUTOMATION_WEBHOOK_REPLAY_WINDOW_SECONDS);
      assert.strictEqual(config.maxBodyBytes, AUTOMATION_WEBHOOK_MAX_BODY_BYTES);
      assert.deepStrictEqual(config.filter, { match: "all", rules: [] });
      assert.isNull(config.revokedAt);
    }),
  );

  it.effect("validates signature schemes and filter operators", () =>
    Effect.gen(function* () {
      assert.strictEqual(
        yield* decode(WebhookSignatureScheme, "qooqi-hmac-sha256"),
        "qooqi-hmac-sha256",
      );
      assert.strictEqual(
        yield* decode(WebhookSignatureScheme, "standard-webhooks"),
        "standard-webhooks",
      );
      const badScheme = yield* Effect.exit(decode(WebhookSignatureScheme, "md5"));
      assert.strictEqual(badScheme._tag, "Failure");

      for (const op of ["equals", "notEquals", "in", "exists", "prefix", "contains"] as const) {
        assert.strictEqual(yield* decode(WebhookFilterOperator, op), op);
      }
      const badOp = yield* Effect.exit(decode(WebhookFilterOperator, "regex"));
      assert.strictEqual(badOp._tag, "Failure");
    }),
  );

  it.effect(
    "enforces strict RFC 6901 JSON Pointer syntax and rejects prototype pollution paths",
    () =>
      Effect.gen(function* () {
        const validPointers = [
          "",
          "/action",
          "/pull_request/base/ref",
          "/items/0/name",
          "/a~1b/c~0d",
          "/~01/literal",
          "/",
        ];
        for (const pointer of validPointers) {
          assert.isTrue(isValidRfc6901JsonPointer(pointer));
          assert.strictEqual(yield* decode(Rfc6901JsonPointer, pointer), pointer);
        }

        const invalidPointers = [
          "action", // missing leading slash
          "/a~2b", // invalid escape sequence
          "/trailing~", // incomplete escape
          "/~a", // invalid escape
          "/__proto__/polluted",
          "/a/constructor/prototype",
          "/nested/prototype/x",
          "/a\u0000b", // NUL control char
          "/a\nb", // newline control char
          `/${Array.from({ length: 65 }, (_, i) => `k${i}`).join("/")}`, // >64 segments
        ];
        for (const pointer of invalidPointers) {
          assert.isFalse(isValidRfc6901JsonPointer(pointer), `Expected invalid: ${pointer}`);
          const res = yield* Effect.exit(decode(Rfc6901JsonPointer, pointer));
          assert.strictEqual(res._tag, "Failure");
        }
      }),
  );

  it.effect("accepts up to 128 filter rules and rejects 129 filter rules", () =>
    Effect.gen(function* () {
      const maxRules = Array.from({ length: AUTOMATION_WEBHOOK_MAX_FILTER_RULES }, (_, index) => ({
        pointer: `/fields/k${index}`,
        operator: "equals" as const,
        value: index,
      }));
      const accepted = yield* decode(WebhookJsonPointerFilter, { rules: maxRules });
      assert.strictEqual(accepted.match, "all");
      assert.strictEqual(accepted.rules.length, 128);

      const tooManyRules = [
        ...maxRules,
        { pointer: "/fields/overflow", operator: "exists" as const },
      ];
      const rejected = yield* Effect.exit(
        decode(WebhookJsonPointerFilter, { rules: tooManyRules }),
      );
      assert.strictEqual(rejected._tag, "Failure");
    }),
  );

  it.effect(
    "decodes all 6 filter rule operator variants and defaults exists.expected to true",
    () =>
      Effect.gen(function* () {
        const parsed = yield* decode(WebhookJsonPointerFilter, {
          match: "any",
          rules: [
            { pointer: "/action", operator: "equals", value: "opened" },
            { pointer: "/draft", operator: "notEquals", value: true },
            { pointer: "/state", operator: "in", values: ["open", "reopened"] },
            { pointer: "/pull_request/id", operator: "exists" },
            { pointer: "/ref", operator: "prefix", value: "refs/heads/" },
            { pointer: "/labels", operator: "contains", value: "urgent" },
          ],
        });
        assert.strictEqual(parsed.match, "any");
        assert.strictEqual(parsed.rules.length, 6);
        const existsRule = parsed.rules[3];
        assert.isDefined(existsRule);
        if (existsRule?.operator === "exists") {
          assert.strictEqual(existsRule.expected, true);
        }
      }),
  );

  it.effect("validates WebhookDeliveryReceipt and relay response schemas", () =>
    Effect.gen(function* () {
      const receipt = yield* decode(WebhookDeliveryReceipt, {
        receiptId: "whrcpt_0123456789abcdef",
        webhookId: "wh_1",
        deliveryId: "msg_abc123",
        signatureScheme: "standard-webhooks",
        outcome: "dispatched",
        payloadBytes: 70_000,
        spilledOver: true,
        spilloverPath:
          "/tmp/qooqi/userdata/automation-webhooks/payloads/whrcpt_0123456789abcdef.json",
        payloadSha256: "a".repeat(64),
        receivedAt: "2026-12-13T10:00:00.000Z",
        expiresAt: "2026-12-20T10:00:00.000Z",
      });
      assert.strictEqual(receipt.spilledOver, true);

      const errorBody = yield* decode(WebhookRelayErrorBody, {
        error: "host_offline",
        message: "Target host tunnel is currently offline",
        retryAfterSeconds: 30,
      });
      assert.strictEqual(errorBody.retryAfterSeconds, 30);

      for (const code of [200, 202, 400, 401, 404, 410, 413, 503] as const) {
        assert.strictEqual(yield* decode(WebhookRelayStatusCode, code), code);
      }

      assert.isTrue(isValidWebhookRouteId("whr_12345678"));
      assert.isFalse(isValidWebhookRouteId("bad"));
      assert.isFalse(isValidWebhookRouteId("../escape"));
      assert.isFalse(isValidWebhookRouteId("route with space"));
    }),
  );
});
