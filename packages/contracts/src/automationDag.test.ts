import { assert, it } from "@effect/vitest";
import { Effect, Schema } from "effect";

import {
  AUTOMATION_DAG_BETA_FEATURE_KEY,
  AUTOMATION_DAG_DEFAULT_POLL_INTERVAL_SECONDS,
  AUTOMATION_DAG_MAX_CASCADE_DEPTH,
  AUTOMATION_DAG_MAX_FAN_OUT,
  AgentWaitCondition,
  AgentWaitRecord,
  AutomationCascadeLineage,
  AutomationLinkEdge,
  AutomationOutputFieldSchema,
  AutomationOutputRule,
  CreateAgentWaitInput,
} from "./automationDag";

const decode = <S extends Schema.Top>(
  schema: S,
  input: unknown,
): Effect.Effect<Schema.Schema.Type<S>, Schema.SchemaError, never> =>
  Schema.decodeUnknownEffect(schema as never)(input) as Effect.Effect<
    Schema.Schema.Type<S>,
    Schema.SchemaError,
    never
  >;

it.effect("exports the authoritative automationDag beta feature key and safety constants", () =>
  Effect.sync(() => {
    assert.strictEqual(AUTOMATION_DAG_BETA_FEATURE_KEY, "automationDag");
    assert.strictEqual(AUTOMATION_DAG_MAX_FAN_OUT, 16);
    assert.strictEqual(AUTOMATION_DAG_MAX_CASCADE_DEPTH, 8);
  }),
);

it.effect("decodes safe built-in AgentWaitCondition variants", () =>
  Effect.gen(function* () {
    const timer = yield* decode(AgentWaitCondition, {
      type: "timer",
      wakeAt: "2026-12-14T10:00:00.000Z",
    });
    assert.strictEqual(timer.type, "timer");

    const threadSettled = yield* decode(AgentWaitCondition, {
      type: "thread-settled",
      threadId: "thread-1",
    });
    assert.strictEqual(threadSettled.type, "thread-settled");
    if (threadSettled.type === "thread-settled") {
      assert.strictEqual(threadSettled.expectedStatus, "any");
    }

    const prChecks = yield* decode(AgentWaitCondition, {
      type: "watch-gate",
      projectId: "project-1",
      gate: { type: "pr-checks", repository: "acme/qooqi", number: 42 },
    });
    assert.strictEqual(prChecks.type, "watch-gate");
    if (prChecks.type === "watch-gate") {
      assert.strictEqual(prChecks.mode, "changed");
      assert.isNull(prChecks.baseline);
      assert.isNull(prChecks.expectedFields);
    }

    const branchHead = yield* decode(AgentWaitCondition, {
      type: "watch-gate",
      projectId: "project-1",
      gate: { type: "branch-head", branch: "main", remote: "origin" },
      mode: "match",
      expectedFields: { head: "abcdef123456" },
    });
    assert.strictEqual(branchHead.type, "watch-gate");
    if (branchHead.type === "watch-gate") {
      assert.strictEqual(branchHead.mode, "match");
    }

    const urlGate = yield* decode(AgentWaitCondition, {
      type: "watch-gate",
      projectId: "project-1",
      gate: { type: "url", url: "https://status.example.com/health" },
    });
    assert.strictEqual(urlGate.type, "watch-gate");
  }),
);

it.effect("rejects arbitrary shell or script wait conditions and unsafe git branch options", () =>
  Effect.gen(function* () {
    const shellWait = yield* Effect.exit(
      decode(AgentWaitCondition, {
        type: "shell",
        command: "gh pr checks 42",
      }),
    );
    assert.strictEqual(shellWait._tag, "Failure");

    const scriptWait = yield* Effect.exit(
      decode(AgentWaitCondition, {
        type: "script",
        script: "exit 0",
      }),
    );
    assert.strictEqual(scriptWait._tag, "Failure");

    const watchGateShell = yield* Effect.exit(
      decode(AgentWaitCondition, {
        type: "watch-gate",
        projectId: "project-1",
        gate: { type: "shell", command: "ls" },
      }),
    );
    assert.strictEqual(watchGateShell._tag, "Failure");

    const optionBranch = yield* Effect.exit(
      decode(AgentWaitCondition, {
        type: "watch-gate",
        projectId: "project-1",
        gate: { type: "branch-head", branch: "--upload-pack=evil" },
      }),
    );
    assert.strictEqual(optionBranch._tag, "Failure");
  }),
);

it.effect("decodes AgentWaitRecord and CreateAgentWaitInput defaults and bounds", () =>
  Effect.gen(function* () {
    const input = yield* decode(CreateAgentWaitInput, {
      ownerThreadId: "thread-1",
      condition: { type: "timer", wakeAt: "2026-12-14T12:00:00.000Z" },
      timeoutSeconds: 600,
    });
    assert.strictEqual(input.pollIntervalSeconds, AUTOMATION_DAG_DEFAULT_POLL_INTERVAL_SECONDS);
    assert.isNull(input.ownerAutomationId);
    assert.isNull(input.ownerRunId);

    const record = yield* decode(AgentWaitRecord, {
      id: "wait-1",
      ownerThreadId: "thread-1",
      ownerAutomationId: null,
      condition: { type: "timer", wakeAt: "2026-12-14T12:00:00.000Z" },
      status: "waiting",
      pollIntervalSeconds: 15,
      deadlineAt: "2026-12-14T12:10:00.000Z",
      createdAt: "2026-12-14T11:00:00.000Z",
      updatedAt: "2026-12-14T11:00:00.000Z",
      nextPollAt: "2026-12-14T11:00:15.000Z",
      settledAt: null,
      probeCount: 0,
      consecutiveErrors: 0,
      baselineValue: null,
      lastProbeResult: null,
      wakeupPayload: null,
    });
    assert.strictEqual(record.status, "waiting");
    assert.isNull(record.ownerRunId);
    assert.isNull(record.label);

    const tooFastPoll = yield* Effect.exit(
      decode(CreateAgentWaitInput, {
        ownerThreadId: "thread-1",
        condition: { type: "timer", wakeAt: "2026-12-14T12:00:00.000Z" },
        pollIntervalSeconds: 1,
      }),
    );
    assert.strictEqual(tooFastPoll._tag, "Failure");
  }),
);

it.effect("decodes typed output field schemas, rules, and rejects prototype-pollution names", () =>
  Effect.gen(function* () {
    const enumField = yield* decode(AutomationOutputFieldSchema, {
      name: "deploy_status",
      type: "enum",
      required: true,
      enumValues: ["healthy", "degraded", "down"],
    });
    assert.strictEqual(enumField.required, true);
    assert.deepStrictEqual(enumField.enumValues, ["healthy", "degraded", "down"]);

    const defaultOptional = yield* decode(AutomationOutputFieldSchema, {
      name: "errorCount",
      type: "number",
    });
    assert.strictEqual(defaultOptional.required, false);

    const rule = yield* decode(AutomationOutputRule, {
      field: "errorCount",
      op: "gt",
      value: 5,
      action: "notify",
    });
    assert.strictEqual(rule.op, "gt");
    assert.strictEqual(rule.action, "notify");

    for (const forbidden of ["__proto__", "constructor", "prototype"]) {
      const badField = yield* Effect.exit(
        decode(AutomationOutputFieldSchema, { name: forbidden, type: "string" }),
      );
      assert.strictEqual(badField._tag, "Failure");
    }
  }),
);

it.effect("decodes AutomationLinkEdge and enforces AutomationCascadeLineage depth cap", () =>
  Effect.gen(function* () {
    const edge = yield* decode(AutomationLinkEdge, {
      id: "edge-1",
      sourceAutomationId: "auto-a",
      targetAutomationId: "auto-b",
      triggerOn: "notify-only",
      outputMapping: { deploy_status: "upstreamStatus" },
    });
    assert.strictEqual(edge.enabled, true);
    assert.strictEqual(edge.triggerOn, "notify-only");

    const maxDepth = yield* decode(AutomationCascadeLineage, {
      cascadeId: "cascade-1",
      rootAutomationId: "auto-0",
      rootRunId: "run-0",
      depth: 8,
      visitedAutomationIds: [
        "auto-0",
        "auto-1",
        "auto-2",
        "auto-3",
        "auto-4",
        "auto-5",
        "auto-6",
        "auto-7",
        "auto-8",
      ],
    });
    assert.strictEqual(maxDepth.depth, 8);

    const overDepth = yield* Effect.exit(
      decode(AutomationCascadeLineage, {
        cascadeId: "cascade-1",
        rootAutomationId: "auto-0",
        rootRunId: "run-0",
        depth: 9,
        visitedAutomationIds: ["auto-0"],
      }),
    );
    assert.strictEqual(overDepth._tag, "Failure");
  }),
);
