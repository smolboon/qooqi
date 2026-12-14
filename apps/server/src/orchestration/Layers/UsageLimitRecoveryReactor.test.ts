import {
  EventId,
  ProjectId,
  ThreadId,
  TurnId,
  type FailoverDecision,
  type OrchestrationCommand,
  type OrchestrationEvent,
  type OrchestrationReadModel,
  type OrchestrationThread,
  type ProviderAccountPoolConfig,
  type ProviderAccountQuotaSnapshot,
  type ServerSettings,
  type UsageLimitRecovery,
} from "@qooqi/contracts";
import { assert, it } from "@effect/vitest";
import { Effect, Layer, PubSub, Stream } from "effect";
import { TestClock } from "effect/testing";
import { afterEach, vi } from "vitest";

import { makeProviderFailoverServiceLayer } from "../../providerFailover/Layers/ProviderFailoverService.ts";
import {
  ProviderFailoverService,
  type ProviderFailoverServiceShape,
} from "../../providerFailover/Services/ProviderFailoverService.ts";
import {
  ProviderCommandReactor,
  type ProviderCommandReactorShape,
} from "../Services/ProviderCommandReactor.ts";
import { ServerSettingsService } from "../../serverSettings.ts";
import { OrchestrationCommandInvariantError } from "../Errors.ts";
import {
  OrchestrationEngineService,
  type OrchestrationEngineShape,
} from "../Services/OrchestrationEngine.ts";
import {
  ProjectionSnapshotQuery,
  type ProjectionSnapshotQueryShape,
} from "../Services/ProjectionSnapshotQuery.ts";
import { UsageLimitRecoveryReactor } from "../Services/UsageLimitRecoveryReactor.ts";
import {
  makeUsageLimitRecoveryReactorLive,
  type UsageLimitRecoveryReactorOptions,
} from "./UsageLimitRecoveryReactor.ts";

afterEach(() => vi.restoreAllMocks());

const drain = Effect.gen(function* () {
  for (let i = 0; i < 50; i++) yield* Effect.yieldNow;
});

function recovery(
  resetAt: string,
  id = "limit-episode",
  overrides: Partial<UsageLimitRecovery> = {},
): UsageLimitRecovery {
  return {
    id,
    turnId: TurnId.makeUnsafe("limited-turn"),
    resetAt,
    autoResume: true,
    provider: "codex",
    providerInstanceId: "codex",
    model: "gpt-5-codex",
    bindingKey: "opaque-account-binding",
    policyEpoch: 0,
    ...overrides,
  };
}

function thread(wait: UsageLimitRecovery | null): OrchestrationThread {
  return {
    id: ThreadId.makeUnsafe("usage-limit-thread"),
    projectId: ProjectId.makeUnsafe("usage-limit-project"),
    title: "Limited task",
    modelSelection: { provider: "codex", model: "gpt-5-codex" },
    interactionMode: "default",
    runtimeMode: "full-access",
    branch: null,
    worktreePath: null,
    createdAt: new Date().toISOString(),
    updatedAt: new Date().toISOString(),
    latestTurn: null,
    handoff: null,
    messages: [],
    session: null,
    activities: [],
    proposedPlans: [],
    checkpoints: [],
    deletedAt: null,
    usageLimitRecovery: wait,
  };
}

const fixture = (
  initial: OrchestrationThread,
  settings: Partial<ServerSettings> = { autoResumeAfterUsageLimits: true },
  options: {
    readonly reactorOptions?: UsageLimitRecoveryReactorOptions;
    readonly failoverLayer?: Layer.Layer<ProviderFailoverService>;
  } = {},
) =>
  Effect.gen(function* () {
    const events = yield* PubSub.unbounded<OrchestrationEvent>();
    let model: OrchestrationReadModel = {
      snapshotSequence: 0,
      spaces: [],
      projects: [],
      threads: [initial],
      updatedAt: new Date().toISOString(),
    };
    const commands: OrchestrationCommand[] = [];
    let snapshotReads = 0;
    let blocked = false;
    let deferImmediately = false;
    let failStream = false;
    let deliveryBlocked = false;
    let deliveryReadFailed = false;
    const providerCommands = {
      listBlockingDeliveries: () =>
        deliveryReadFailed
          ? Effect.fail(new Error("Journal temporarily unavailable"))
          : Effect.succeed(deliveryBlocked ? [{ state: "uncertain" }] : []),
    } as unknown as ProviderCommandReactorShape;
    const updateRecovery = (wait: UsageLimitRecovery | null) =>
      Effect.gen(function* () {
        const event: OrchestrationEvent = {
          type: "thread.meta-updated",
          sequence: model.snapshotSequence + 1,
          eventId: EventId.makeUnsafe(`event-${model.snapshotSequence + 1}`),
          aggregateKind: "thread",
          aggregateId: initial.id,
          occurredAt: new Date().toISOString(),
          commandId: null,
          causationEventId: null,
          correlationId: null,
          metadata: {},
          payload: {
            threadId: initial.id,
            usageLimitRecovery: wait,
            updatedAt: new Date().toISOString(),
          },
        };
        model = {
          ...model,
          snapshotSequence: event.sequence,
          threads: [{ ...model.threads[0]!, usageLimitRecovery: wait }],
        };
        yield* PubSub.publish(events, event);
      });
    const dispatch = (command: OrchestrationCommand) =>
      Effect.gen(function* () {
        commands.push(command);
        if (command.type === "thread.usage-limit.resume" && blocked) {
          return yield* Effect.fail(
            new OrchestrationCommandInvariantError({
              commandType: command.type,
              detail: "Pending user decision still owns the task.",
            }),
          );
        }
        if (command.type === "thread.meta.update" && command.modelSelection !== undefined) {
          model = {
            ...model,
            threads: [
              {
                ...model.threads[0]!,
                modelSelection: command.modelSelection,
              },
            ],
          };
          yield* updateRecovery(null);
          return { sequence: model.snapshotSequence };
        }
        const current = model.threads[0]?.usageLimitRecovery;
        if (
          command.type === "thread.usage-limit.resume" &&
          deferImmediately &&
          current?.id === command.recoveryId
        ) {
          yield* updateRecovery({ ...current, state: "resuming" });
          yield* updateRecovery({ ...current, state: "waiting" });
          return { sequence: model.snapshotSequence };
        }
        if (
          (command.type === "thread.usage-limit.resume" ||
            command.type === "thread.usage-limit.cancel") &&
          command.recoveryId === model.threads[0]?.usageLimitRecovery?.id
        ) {
          yield* updateRecovery(null);
        }
        return { sequence: model.snapshotSequence };
      });
    const engine = {
      dispatch,
      getReadModel: () => Effect.sync(() => model),
      subscribeDomainEvents: Effect.map(PubSub.subscribe(events), (subscription) =>
        Stream.fromEffectRepeat(PubSub.take(subscription)).pipe(
          Stream.tap(() => {
            if (!failStream) return Effect.void;
            failStream = false;
            return Effect.die("lost domain event consumer");
          }),
        ),
      ),
    } as unknown as OrchestrationEngineShape;
    const query = {
      getShellSnapshot: () =>
        Effect.sync(() => {
          snapshotReads++;
          return { ...model, threads: model.threads.filter((item) => item.deletedAt == null) };
        }),
    } as unknown as ProjectionSnapshotQueryShape;
    const baseLayer = makeUsageLimitRecoveryReactorLive(options.reactorOptions).pipe(
      Layer.provide(Layer.succeed(ProviderCommandReactor, providerCommands)),
      Layer.provide(Layer.succeed(OrchestrationEngineService, engine)),
      Layer.provide(Layer.succeed(ProjectionSnapshotQuery, query)),
      Layer.provideMerge(ServerSettingsService.layerTest(settings)),
    );
    const layer = options.failoverLayer
      ? baseLayer.pipe(Layer.provide(options.failoverLayer))
      : baseLayer;
    return {
      layer,
      commands,
      updateRecovery,
      read: () => model.threads[0]!,
      snapshotReads: () => snapshotReads,
      setDeliveryBlocked: (value: boolean) => {
        deliveryBlocked = value;
      },
      setDeliveryReadFailed: (value: boolean) => {
        deliveryReadFailed = value;
      },
      setBlocked: (value: boolean) => {
        blocked = value;
      },
      setDeferImmediately: (value: boolean) => {
        deferImmediately = value;
      },
      failStream: () => {
        failStream = true;
      },
    };
  });

it.effect("restores an overdue wait and requests one continuation through command dispatch", () =>
  Effect.gen(function* () {
    const wait = recovery(new Date(Date.now() - 1_000).toISOString());
    const state = yield* fixture(thread(wait));
    yield* Effect.gen(function* () {
      yield* (yield* UsageLimitRecoveryReactor).start();
      yield* drain;
      yield* TestClock.adjust("10 seconds");
      yield* drain;
      const resume = state.commands.filter(
        (command) => command.type === "thread.usage-limit.resume",
      );
      assert.strictEqual(resume.length, 1);
      assert.strictEqual(resume[0]?.recoveryId, wait.id);
      assert.strictEqual(resume[0]?.policyEpoch, 0);
      assert.isNull(state.read().usageLimitRecovery);
      assert.isNull(state.read().session);
      assert.strictEqual(state.read().messages.length, 0);
    }).pipe(Effect.provide(state.layer), Effect.scoped);
  }),
);

it.effect("uses replacement deadlines and never dispatches a cancelled wait", () =>
  Effect.gen(function* () {
    let now = Date.now();
    vi.spyOn(Date, "now").mockImplementation(() => now);
    const state = yield* fixture(thread(recovery(new Date(now + 3_600_000).toISOString())));
    yield* Effect.gen(function* () {
      yield* (yield* UsageLimitRecoveryReactor).start();
      yield* drain;
      yield* state.updateRecovery(recovery(new Date(now + 1_000).toISOString(), "replacement"));
      yield* drain;
      yield* state.updateRecovery(null);
      yield* drain;
      now += 3_600_000;
      yield* TestClock.adjust("60 seconds");
      yield* drain;
      assert.strictEqual(state.commands.length, 0);
      assert.strictEqual(state.snapshotReads(), 1);
    }).pipe(Effect.provide(state.layer), Effect.scoped);
  }),
);

it.effect("rechecks wall time after suspension and retries temporary admission blockers", () =>
  Effect.gen(function* () {
    let now = Date.now();
    vi.spyOn(Date, "now").mockImplementation(() => now);
    const state = yield* fixture(thread(recovery(new Date(now + 3_600_000).toISOString())));
    state.setBlocked(true);
    yield* Effect.gen(function* () {
      yield* (yield* UsageLimitRecoveryReactor).start();
      yield* drain;
      now += 7_200_000;
      yield* TestClock.adjust("60 seconds");
      yield* drain;
      assert.strictEqual(state.commands.length, 1);
      assert.isNotNull(state.read().usageLimitRecovery);
      state.setBlocked(false);
      yield* TestClock.adjust("5 seconds");
      yield* drain;
      assert.strictEqual(state.commands.length, 2);
      assert.notStrictEqual(state.commands[0]?.commandId, state.commands[1]?.commandId);
      assert.isNull(state.read().usageLimitRecovery);
    }).pipe(Effect.provide(state.layer), Effect.scoped);
  }),
);

it.effect("a deferred episode waits five seconds despite immediate metadata wakeups", () =>
  Effect.gen(function* () {
    const wait = recovery(new Date(Date.now() - 1_000).toISOString());
    const state = yield* fixture(thread(wait));
    state.setDeferImmediately(true);
    yield* Effect.gen(function* () {
      yield* (yield* UsageLimitRecoveryReactor).start();
      yield* drain;
      assert.strictEqual(state.commands.length, 1);
      assert.strictEqual(state.read().usageLimitRecovery?.state, "waiting");
      yield* TestClock.adjust("4999 millis");
      yield* state.updateRecovery({ ...wait, state: "waiting" });
      yield* drain;
      assert.strictEqual(state.commands.length, 1);
      yield* TestClock.adjust("1 millis");
      yield* drain;
      assert.strictEqual(state.commands.length, 2);
      assert.notStrictEqual(state.commands[0]?.commandId, state.commands[1]?.commandId);
      state.setDeferImmediately(false);
      yield* state.updateRecovery({ ...wait, id: "replacement-episode" });
      yield* drain;
      assert.strictEqual(state.commands.length, 3);
      assert.strictEqual(
        state.commands[2]?.type === "thread.usage-limit.resume"
          ? state.commands[2].recoveryId
          : undefined,
        "replacement-episode",
      );
      assert.isNull(state.read().usageLimitRecovery);
    }).pipe(Effect.provide(state.layer), Effect.scoped);
  }),
);

it.effect("cancels pending waits while disabled rather than resuming them", () =>
  Effect.gen(function* () {
    const state = yield* fixture(thread(recovery(new Date(Date.now() - 1_000).toISOString())), {
      autoResumeAfterUsageLimits: false,
    });
    yield* Effect.gen(function* () {
      yield* (yield* UsageLimitRecoveryReactor).start();
      yield* drain;
      assert.deepStrictEqual(
        state.commands.map((command) => command.type),
        ["thread.usage-limit.cancel"],
      );
      assert.isNull(state.read().usageLimitRecovery);
    }).pipe(Effect.provide(state.layer), Effect.scoped);
  }),
);

it.effect("an off/on settings toggle cancels the previous policy epoch before its deadline", () =>
  Effect.gen(function* () {
    const state = yield* fixture(thread(recovery(new Date(Date.now() + 3_600_000).toISOString())));
    yield* Effect.gen(function* () {
      yield* (yield* UsageLimitRecoveryReactor).start();
      const settings = yield* ServerSettingsService;
      yield* drain;
      yield* settings.updateSettings({ autoResumeAfterUsageLimits: false });
      yield* settings.updateSettings({ autoResumeAfterUsageLimits: true });
      yield* drain;
      assert.isNull(state.read().usageLimitRecovery);
      assert.strictEqual(state.commands[0]?.type, "thread.usage-limit.cancel");
      assert.strictEqual(
        state.commands.some((command) => command.type === "thread.usage-limit.resume"),
        false,
      );
    }).pipe(Effect.provide(state.layer), Effect.scoped);
  }),
);

it.effect("restores waits when its live event consumer fails and stops on scope closure", () =>
  Effect.gen(function* () {
    let now = Date.now();
    vi.spyOn(Date, "now").mockImplementation(() => now);
    const state = yield* fixture(thread(recovery(new Date(now + 3_600_000).toISOString())));
    yield* Effect.gen(function* () {
      yield* (yield* UsageLimitRecoveryReactor).start();
      yield* drain;
      state.failStream();
      yield* state.updateRecovery(recovery(new Date(now - 1_000).toISOString(), "restored"));
      yield* drain;
      yield* TestClock.adjust("5 seconds");
      yield* drain;
      assert.isNull(state.read().usageLimitRecovery);
      assert.strictEqual(state.snapshotReads(), 2);
      yield* state.updateRecovery(recovery(new Date(now + 1_000).toISOString(), "closed"));
      yield* drain;
    }).pipe(Effect.provide(state.layer), Effect.scoped);
    now += 60_000;
    yield* TestClock.adjust("60 seconds");
    assert.strictEqual(state.read().usageLimitRecovery?.id, "closed");
  }),
);

it.effect("a recovered wait from a disabled policy epoch stays cancelled after re-enable", () =>
  Effect.gen(function* () {
    const state = yield* fixture(thread(recovery(new Date(Date.now() - 1_000).toISOString())));
    yield* Effect.gen(function* () {
      const settings = yield* ServerSettingsService;
      yield* settings.updateSettings({ autoResumeAfterUsageLimits: false });
      yield* settings.updateSettings({ autoResumeAfterUsageLimits: true });
      yield* (yield* UsageLimitRecoveryReactor).start();
      yield* drain;
      assert.deepStrictEqual(
        state.commands.map((command) => command.type),
        ["thread.usage-limit.cancel"],
      );
      assert.isNull(state.read().usageLimitRecovery);
    }).pipe(Effect.provide(state.layer), Effect.scoped);
  }),
);

it.effect(
  "does not schedule archived, deleted, or already resuming tasks from a restored snapshot",
  () =>
    Effect.gen(function* () {
      const past = new Date(Date.now() - 1_000).toISOString();
      for (const patch of [
        { archivedAt: past },
        { deletedAt: past },
        { usageLimitRecovery: { ...recovery(past), state: "resuming" as const } },
      ]) {
        const state = yield* fixture({ ...thread(recovery(past)), ...patch });
        yield* Effect.gen(function* () {
          yield* (yield* UsageLimitRecoveryReactor).start();
          yield* drain;
          yield* TestClock.adjust("60 seconds");
          yield* drain;
          assert.strictEqual(state.commands.length, 0);
        }).pipe(Effect.provide(state.layer), Effect.scoped);
      }
    }),
);

it.effect(
  "leaves an overdue wait unconsumed while provider delivery is uncertain or unreadable",
  () =>
    Effect.gen(function* () {
      const wait = recovery(new Date(Date.now() - 1_000).toISOString());
      const state = yield* fixture(thread(wait));
      state.setDeliveryBlocked(true);
      yield* Effect.gen(function* () {
        yield* (yield* UsageLimitRecoveryReactor).start();
        yield* drain;
        assert.strictEqual(state.commands.length, 0);
        assert.strictEqual(state.read().usageLimitRecovery?.id, wait.id);
        state.setDeliveryBlocked(false);
        state.setDeliveryReadFailed(true);
        yield* TestClock.adjust("5 seconds");
        yield* drain;
        assert.strictEqual(state.commands.length, 0);
        state.setDeliveryReadFailed(false);
        yield* TestClock.adjust("5 seconds");
        yield* drain;
        assert.strictEqual(
          state.commands.filter((command) => command.type === "thread.usage-limit.resume").length,
          1,
        );
      }).pipe(Effect.provide(state.layer), Effect.scoped);
    }),
);

function makeCodexPool(
  strategy: ProviderAccountPoolConfig["strategy"],
  overrides: Partial<ProviderAccountPoolConfig> = {},
): ProviderAccountPoolConfig {
  return {
    poolId: "pool-codex",
    provider: "codex",
    strategy,
    spreadHysteresisRatio: 1.25,
    minRemainingQuotaPercent: 5,
    members: [
      { accountId: "codex-acct-1", instanceId: "codex", priority: 0, enabled: true },
      { accountId: "codex-acct-2", instanceId: "codex_2", priority: 1, enabled: true },
      { accountId: "codex-acct-3", instanceId: "codex_3", priority: 2, enabled: true },
    ],
    ...overrides,
  };
}

it.effect(
  "rotates fill-first pooled accounts immediately on usage limit without waiting for resetAt",
  () =>
    Effect.gen(function* () {
      const now = Date.parse("2026-12-14T20:00:00.000Z");
      const decisions: FailoverDecision[] = [];
      const failoverLayer = makeProviderFailoverServiceLayer({
        desktopFlavor: "remote",
        now: () => now,
        pools: [makeCodexPool("fill-first")],
        snapshots: [
          {
            accountId: "codex-acct-1",
            health: "healthy",
            fiveHourWindow: { remainingPercent: 10 },
          },
          {
            accountId: "codex-acct-2",
            health: "healthy",
            fiveHourWindow: { remainingPercent: 80 },
          },
          {
            accountId: "codex-acct-3",
            health: "healthy",
            fiveHourWindow: { remainingPercent: 90 },
          },
        ],
      });
      const wait = recovery(new Date(now + 3_600_000).toISOString(), "ep-1");
      const state = yield* fixture(
        thread(wait),
        { autoResumeAfterUsageLimits: true },
        {
          failoverLayer,
          reactorOptions: {
            desktopFlavor: "remote",
            nowMs: () => now,
            onFailoverDecision: ({ decision }) => {
              decisions.push(decision);
            },
          },
        },
      );

      yield* Effect.gen(function* () {
        yield* (yield* UsageLimitRecoveryReactor).start();
        yield* drain;

        assert.deepStrictEqual(
          state.commands.map((command) => command.type),
          ["thread.meta.update", "thread.turn.resume"],
        );
        const metaUpdate = state.commands[0];
        assert.strictEqual(metaUpdate?.type, "thread.meta.update");
        if (metaUpdate?.type === "thread.meta.update") {
          assert.deepStrictEqual(metaUpdate.modelSelection, {
            provider: "codex",
            instanceId: "codex_2",
            model: "gpt-5-codex",
          });
        }
        assert.isNull(state.read().usageLimitRecovery);
        assert.strictEqual(decisions[0]?.kind, "rotate_account");
        assert.strictEqual(decisions[0]?.selected?.accountId, "codex-acct-2");

        // Second usage limit on codex_2 rotates to priority-2 account codex_3.
        yield* state.updateRecovery(
          recovery(new Date(now + 3_600_000).toISOString(), "ep-2", {
            providerInstanceId: "codex_2",
          }),
        );
        yield* drain;

        assert.deepStrictEqual(
          state.commands.map((command) => command.type),
          ["thread.meta.update", "thread.turn.resume", "thread.meta.update", "thread.turn.resume"],
        );
        const secondUpdate = state.commands[2];
        assert.strictEqual(secondUpdate?.type, "thread.meta.update");
        if (secondUpdate?.type === "thread.meta.update") {
          assert.deepStrictEqual(secondUpdate.modelSelection, {
            provider: "codex",
            instanceId: "codex_3",
            model: "gpt-5-codex",
          });
        }
        assert.strictEqual(decisions[1]?.kind, "rotate_account");
        assert.strictEqual(decisions[1]?.selected?.accountId, "codex-acct-3");
      }).pipe(Effect.provide(state.layer), Effect.scoped);
    }),
);

it.effect(
  "selects highest-headroom spread account on usage limit and respects 1.25x hysteresis on due resume",
  () =>
    Effect.gen(function* () {
      const now = Date.parse("2026-12-14T20:00:00.000Z");

      // Case 1: Active account hits usage limit -> spread picks highest-headroom eligible member.
      const limitFailoverLayer = makeProviderFailoverServiceLayer({
        desktopFlavor: "remote",
        now: () => now,
        pools: [makeCodexPool("spread")],
        snapshots: [
          {
            accountId: "codex-acct-1",
            health: "healthy",
            fiveHourWindow: { remainingPercent: 5 },
          },
          {
            accountId: "codex-acct-2",
            health: "healthy",
            fiveHourWindow: { remainingPercent: 45 },
          },
          {
            accountId: "codex-acct-3",
            health: "healthy",
            fiveHourWindow: { remainingPercent: 85 },
          },
        ],
      });
      const limitState = yield* fixture(
        thread(recovery(new Date(now + 1_800_000).toISOString(), "spread-limit")),
        { autoResumeAfterUsageLimits: true },
        {
          failoverLayer: limitFailoverLayer,
          reactorOptions: { desktopFlavor: "remote", nowMs: () => now },
        },
      );
      yield* Effect.gen(function* () {
        yield* (yield* UsageLimitRecoveryReactor).start();
        yield* drain;
        const metaUpdate = limitState.commands[0];
        assert.strictEqual(metaUpdate?.type, "thread.meta.update");
        if (metaUpdate?.type === "thread.meta.update") {
          assert.strictEqual(metaUpdate.modelSelection?.instanceId, "codex_3");
        }
      }).pipe(Effect.provide(limitState.layer), Effect.scoped);

      // Case 2: Due wait with peer below 1.25x hysteresis (70% < 60% * 1.25 = 75%) holds active account.
      const holdDecisions: FailoverDecision[] = [];
      const holdFailoverLayer = makeProviderFailoverServiceLayer({
        desktopFlavor: "remote",
        now: () => now,
        pools: [
          makeCodexPool("spread", {
            members: [
              { accountId: "codex-acct-1", instanceId: "codex", priority: 0, enabled: true },
              { accountId: "codex-acct-2", instanceId: "codex_2", priority: 1, enabled: true },
            ],
          }),
        ],
        snapshots: [
          {
            accountId: "codex-acct-1",
            health: "healthy",
            fiveHourWindow: { remainingPercent: 60 },
          },
          {
            accountId: "codex-acct-2",
            health: "healthy",
            fiveHourWindow: { remainingPercent: 70 },
          },
        ],
      });
      const holdState = yield* fixture(
        thread(recovery(new Date(now - 1_000).toISOString(), "spread-hold")),
        { autoResumeAfterUsageLimits: true },
        {
          failoverLayer: holdFailoverLayer,
          reactorOptions: {
            desktopFlavor: "remote",
            nowMs: () => now,
            onFailoverDecision: ({ decision }) => {
              holdDecisions.push(decision);
            },
          },
        },
      );
      yield* Effect.gen(function* () {
        yield* (yield* UsageLimitRecoveryReactor).start();
        yield* drain;
        assert.deepStrictEqual(
          holdState.commands.map((command) => command.type),
          ["thread.usage-limit.resume"],
        );
        assert.strictEqual(holdDecisions[0]?.reasonCode, "spread_hysteresis_hold");
      }).pipe(Effect.provide(holdState.layer), Effect.scoped);

      // Case 3: Due wait with peer meeting 1.25x hysteresis (60% >= 40% * 1.25 = 50%) switches cleanly.
      const switchFailoverLayer = makeProviderFailoverServiceLayer({
        desktopFlavor: "remote",
        now: () => now,
        pools: [
          makeCodexPool("spread", {
            members: [
              { accountId: "codex-acct-1", instanceId: "codex", priority: 0, enabled: true },
              { accountId: "codex-acct-2", instanceId: "codex_2", priority: 1, enabled: true },
            ],
          }),
        ],
        snapshots: [
          {
            accountId: "codex-acct-1",
            health: "healthy",
            fiveHourWindow: { remainingPercent: 40 },
          },
          {
            accountId: "codex-acct-2",
            health: "healthy",
            fiveHourWindow: { remainingPercent: 60 },
          },
        ],
      });
      const switchState = yield* fixture(
        thread(recovery(new Date(now - 1_000).toISOString(), "spread-switch")),
        { autoResumeAfterUsageLimits: true },
        {
          failoverLayer: switchFailoverLayer,
          reactorOptions: { desktopFlavor: "remote", nowMs: () => now },
        },
      );
      yield* Effect.gen(function* () {
        yield* (yield* UsageLimitRecoveryReactor).start();
        yield* drain;
        assert.deepStrictEqual(
          switchState.commands.map((command) => command.type),
          ["thread.meta.update", "thread.turn.resume"],
        );
        const metaUpdate = switchState.commands[0];
        assert.strictEqual(metaUpdate?.type, "thread.meta.update");
        if (metaUpdate?.type === "thread.meta.update") {
          assert.strictEqual(metaUpdate.modelSelection?.instanceId, "codex_2");
        }
      }).pipe(Effect.provide(switchState.layer), Effect.scoped);
    }),
);

it.effect(
  "fails over through ordered backupModelSelections when primary pool is exhausted and avoids loops",
  () =>
    Effect.gen(function* () {
      const now = Date.parse("2026-12-14T20:00:00.000Z");
      const exhaustedPool = makeCodexPool("fill-first", {
        members: [{ accountId: "codex-acct-1", instanceId: "codex", priority: 0, enabled: true }],
      });
      const decisions: FailoverDecision[] = [];
      const failoverLayer = makeProviderFailoverServiceLayer({
        desktopFlavor: "remote",
        now: () => now,
        pools: [exhaustedPool],
      });
      const state = yield* fixture(
        thread(recovery(new Date(now + 3_600_000).toISOString(), "backup-ep-1")),
        { autoResumeAfterUsageLimits: true },
        {
          failoverLayer,
          reactorOptions: {
            desktopFlavor: "remote",
            nowMs: () => now,
            failoverPolicy: {
              primaryAccountPoolId: "pool-codex",
              backupModelSelections: [
                { provider: "claudeAgent", model: "claude-sonnet-4-6" },
                { provider: "codex", model: "gpt-6-astra", instanceId: "codex_backup" },
              ],
            },
            onFailoverDecision: ({ decision }) => {
              decisions.push(decision);
            },
          },
        },
      );

      yield* Effect.gen(function* () {
        yield* (yield* UsageLimitRecoveryReactor).start();
        yield* drain;

        // First failover selects backup #1 (claudeAgent / claude-sonnet-4-6).
        assert.deepStrictEqual(
          state.commands.map((command) => command.type),
          ["thread.meta.update", "thread.turn.resume"],
        );
        const firstSwitch = state.commands[0];
        assert.strictEqual(firstSwitch?.type, "thread.meta.update");
        if (firstSwitch?.type === "thread.meta.update") {
          assert.deepStrictEqual(firstSwitch.modelSelection, {
            provider: "claudeAgent",
            instanceId: "claudeAgent",
            model: "claude-sonnet-4-6",
          });
        }
        assert.strictEqual(decisions[0]?.kind, "failover_backup_model");

        // Backup #1 also hits a usage limit -> advances to backup #2 (codex / gpt-6-astra).
        yield* state.updateRecovery(
          recovery(new Date(now + 3_600_000).toISOString(), "backup-ep-2", {
            provider: "claudeAgent",
            providerInstanceId: "claudeAgent",
            model: "claude-sonnet-4-6",
          }),
        );
        yield* drain;

        const secondSwitch = state.commands[2];
        assert.strictEqual(secondSwitch?.type, "thread.meta.update");
        if (secondSwitch?.type === "thread.meta.update") {
          assert.deepStrictEqual(secondSwitch.modelSelection, {
            provider: "codex",
            instanceId: "codex_backup",
            model: "gpt-6-astra",
          });
        }
        assert.strictEqual(decisions[1]?.kind, "failover_backup_model");

        // Backup #2 also hits a usage limit -> all candidates exhausted; falls back to legacy wait.
        yield* state.updateRecovery(
          recovery(new Date(now + 3_600_000).toISOString(), "backup-ep-3", {
            provider: "codex",
            providerInstanceId: "codex_backup",
            model: "gpt-6-astra",
          }),
        );
        yield* drain;

        assert.strictEqual(state.commands.length, 4);
        assert.strictEqual(decisions[2]?.kind, "exhausted");
        assert.strictEqual(state.read().usageLimitRecovery?.id, "backup-ep-3");
      }).pipe(Effect.provide(state.layer), Effect.scoped);
    }),
);

it.effect(
  "stays 100% legacy with zero failover I/O on Stable even when pools and backups are configured",
  () =>
    Effect.gen(function* () {
      let now = Date.parse("2026-12-14T20:00:00.000Z");
      const listPools = vi.fn(() => Effect.succeed([makeCodexPool("fill-first")]));
      const planFailover = vi.fn(() =>
        Effect.die(new Error("planFailover must not run on Stable")),
      );
      const selectTarget = vi.fn(() =>
        Effect.die(new Error("selectTarget must not run on Stable")),
      );
      const spyFailover = {
        enabled: true,
        desktopFlavor: "remote",
        betaFeatureKey: "providerAccountPools",
        listPools,
        planFailover,
        selectTarget,
      } as unknown as ProviderFailoverServiceShape;

      const state = yield* fixture(
        thread(recovery(new Date(now + 30_000).toISOString(), "stable-ep")),
        { autoResumeAfterUsageLimits: true },
        {
          failoverLayer: Layer.succeed(ProviderFailoverService, spyFailover),
          reactorOptions: {
            desktopFlavor: "production",
            nowMs: () => now,
            failoverPolicy: {
              primaryAccountPoolId: "pool-codex",
              backupModelSelections: [{ provider: "claudeAgent", model: "claude-sonnet-4-6" }],
            },
          },
        },
      );

      yield* Effect.gen(function* () {
        yield* (yield* UsageLimitRecoveryReactor).start();
        yield* drain;

        // Before resetAt: zero failover calls, zero dispatches.
        assert.strictEqual(state.commands.length, 0);
        assert.strictEqual(listPools.mock.calls.length, 0);
        assert.strictEqual(planFailover.mock.calls.length, 0);
        assert.strictEqual(selectTarget.mock.calls.length, 0);

        // Once resetAt arrives: legacy thread.usage-limit.resume fires untouched.
        now += 31_000;
        yield* TestClock.adjust("31 seconds");
        yield* drain;

        assert.deepStrictEqual(
          state.commands.map((command) => command.type),
          ["thread.usage-limit.resume"],
        );
        assert.strictEqual(listPools.mock.calls.length, 0);
        assert.strictEqual(planFailover.mock.calls.length, 0);
        assert.strictEqual(selectTarget.mock.calls.length, 0);
      }).pipe(Effect.provide(state.layer), Effect.scoped);
    }),
);

it.effect(
  "preserves legacy wait behavior when no pool or backup is configured on pre-release builds",
  () =>
    Effect.gen(function* () {
      let now = Date.parse("2026-12-14T20:00:00.000Z");
      const failoverLayer = makeProviderFailoverServiceLayer({
        desktopFlavor: "remote",
        now: () => now,
      });
      const state = yield* fixture(
        thread(recovery(new Date(now + 30_000).toISOString(), "no-pool-ep")),
        { autoResumeAfterUsageLimits: true },
        {
          failoverLayer,
          reactorOptions: {
            desktopFlavor: "remote",
            nowMs: () => now,
          },
        },
      );

      yield* Effect.gen(function* () {
        yield* (yield* UsageLimitRecoveryReactor).start();
        yield* drain;
        assert.strictEqual(state.commands.length, 0);

        now += 31_000;
        yield* TestClock.adjust("31 seconds");
        yield* drain;

        assert.deepStrictEqual(
          state.commands.map((command) => command.type),
          ["thread.usage-limit.resume"],
        );
      }).pipe(Effect.provide(state.layer), Effect.scoped);
    }),
);

it.effect("does not fail over while provider delivery is blocked, then rotates once cleared", () =>
  Effect.gen(function* () {
    const now = Date.parse("2026-12-14T20:00:00.000Z");
    const failoverLayer = makeProviderFailoverServiceLayer({
      desktopFlavor: "remote",
      now: () => now,
      pools: [makeCodexPool("fill-first")],
      snapshots: [
        { accountId: "codex-acct-2", health: "healthy", fiveHourWindow: { remainingPercent: 80 } },
      ] satisfies readonly ProviderAccountQuotaSnapshot[],
    });
    const state = yield* fixture(
      thread(recovery(new Date(now + 3_600_000).toISOString(), "blocked-ep")),
      { autoResumeAfterUsageLimits: true },
      {
        failoverLayer,
        reactorOptions: {
          desktopFlavor: "remote",
          nowMs: () => now,
        },
      },
    );
    state.setDeliveryBlocked(true);

    yield* Effect.gen(function* () {
      yield* (yield* UsageLimitRecoveryReactor).start();
      yield* drain;
      assert.strictEqual(state.commands.length, 0);
      assert.strictEqual(state.read().usageLimitRecovery?.id, "blocked-ep");

      state.setDeliveryBlocked(false);
      yield* TestClock.adjust("5 seconds");
      yield* drain;

      assert.deepStrictEqual(
        state.commands.map((command) => command.type),
        ["thread.meta.update", "thread.turn.resume"],
      );
      const update = state.commands[0];
      assert.strictEqual(update?.type, "thread.meta.update");
      if (update?.type === "thread.meta.update") {
        assert.strictEqual(update.modelSelection?.instanceId, "codex_2");
      }
    }).pipe(Effect.provide(state.layer), Effect.scoped);
  }),
);
