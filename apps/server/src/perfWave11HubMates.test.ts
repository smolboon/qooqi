import { Cause, Deferred, Effect, Exit, Fiber, Queue, Semaphore } from "effect";
import { describe, expect, it } from "vitest";

/**
 * Wave 11 Track 2 (Hub / Mates / Automation / PR Auto-Fix) regression tests and
 * interleaved before/after micro-benchmarks.
 */

function median(values: ReadonlyArray<number>): number {
  const sorted = [...values].toSorted((a, b) => a - b);
  const mid = Math.floor(sorted.length / 2);
  return sorted.length % 2 === 0 ? (sorted[mid - 1]! + sorted[mid]!) / 2 : sorted[mid]!;
}

function benchmarkInterleaved(
  before: () => unknown,
  after: () => unknown,
  rounds = 9,
  iterationsPerRound = 200,
): { readonly beforeMs: number; readonly afterMs: number; readonly speedup: number } {
  // Warm up both paths before timing.
  for (let i = 0; i < 20; i += 1) {
    before();
    after();
  }
  const beforeTimes: number[] = [];
  const afterTimes: number[] = [];
  for (let round = 0; round < rounds; round += 1) {
    const runBeforeFirst = round % 2 === 0;
    const measure = (fn: () => unknown) => {
      const start = performance.now();
      for (let i = 0; i < iterationsPerRound; i += 1) {
        fn();
      }
      return performance.now() - start;
    };
    if (runBeforeFirst) {
      beforeTimes.push(measure(before));
      afterTimes.push(measure(after));
    } else {
      afterTimes.push(measure(after));
      beforeTimes.push(measure(before));
    }
  }
  const beforeMs = median(beforeTimes);
  const afterMs = median(afterTimes);
  return {
    beforeMs,
    afterMs,
    speedup: afterMs > 0 ? beforeMs / afterMs : Number.POSITIVE_INFINITY,
  };
}

function setBoundedMap<K, V>(map: Map<K, V>, key: K, value: V, max: number): void {
  map.delete(key);
  map.set(key, value);
  while (map.size > max) {
    const oldest = map.keys().next();
    if (oldest.done) break;
    map.delete(oldest.value);
  }
}

function addBoundedSet<T>(set: Set<T>, value: T, max: number): void {
  set.delete(value);
  set.add(value);
  while (set.size > max) {
    const oldest = set.values().next();
    if (oldest.done) break;
    set.delete(oldest.value);
  }
}

function pad4(n: number): string {
  return String(n).padStart(4, "0");
}

describe("Wave 11 Hub/Mates/Automation leak & bound regressions", () => {
  it("evicts idle projectLocks semaphores while preserving per-project mutual exclusion", async () => {
    const projectLocks = new Map<
      string,
      { readonly semaphore: Semaphore.Semaphore; active: number }
    >();
    const withProjectLock = <A, E, R>(projectId: string, effect: Effect.Effect<A, E, R>) =>
      Effect.acquireUseRelease(
        Effect.sync(() => {
          let entry = projectLocks.get(projectId);
          if (!entry) {
            entry = { semaphore: Effect.runSync(Semaphore.make(1)), active: 0 };
            projectLocks.set(projectId, entry);
          }
          entry.active += 1;
          return entry;
        }),
        (entry) => entry.semaphore.withPermits(1)(effect),
        (entry) =>
          Effect.sync(() => {
            entry.active -= 1;
            if (entry.active === 0 && projectLocks.get(projectId) === entry) {
              projectLocks.delete(projectId);
            }
          }),
      );

    // 1. Mutual exclusion under concurrent access on the same projectId.
    const events: string[] = [];
    const gate = Effect.runSync(Deferred.make<void>());
    const enteredFirst = Effect.runSync(Deferred.make<void>());

    await Effect.runPromise(
      Effect.gen(function* () {
        const first = yield* Effect.forkChild(
          withProjectLock(
            "project-shared",
            Effect.gen(function* () {
              events.push("first:start");
              yield* Deferred.succeed(enteredFirst, undefined);
              yield* Deferred.await(gate);
              events.push("first:end");
            }),
          ),
        );
        yield* Deferred.await(enteredFirst);
        const second = yield* Effect.forkChild(
          withProjectLock(
            "project-shared",
            Effect.sync(() => {
              events.push("second:run");
            }),
          ),
        );
        // Yield once so second fiber registers on the shared lock entry.
        yield* Effect.yieldNow;
        expect(projectLocks.size).toBe(1);
        yield* Deferred.succeed(gate, undefined);
        yield* Fiber.join(first);
        yield* Fiber.join(second);
      }),
    );

    expect(events).toEqual(["first:start", "first:end", "second:run"]);
    expect(projectLocks.size).toBe(0);

    // 2. Evicts across 1,500 distinct projects and on error/interruption.
    await Effect.runPromise(
      Effect.gen(function* () {
        for (let i = 0; i < 1_500; i += 1) {
          yield* withProjectLock(`project-${i}`, Effect.void);
        }
        const failed = yield* Effect.exit(withProjectLock("project-failing", Effect.fail("boom")));
        expect(Exit.isFailure(failed)).toBe(true);
      }),
    );
    expect(projectLocks.size).toBe(0);
  });

  it("caps MateService ship/merge/declined caches with LRU eviction", () => {
    const shipNotes = new Map<string, string>();
    const shipTried = new Set<string>();
    const maxMap = 64;
    const maxSet = 128;

    for (let i = 0; i < 1_000; i += 1) {
      setBoundedMap(shipNotes, `thread-${i}`, `note-${i}`, maxMap);
      addBoundedSet(shipTried, `thread-${i}`, maxSet);
    }

    expect(shipNotes.size).toBe(maxMap);
    expect(shipNotes.has("thread-0")).toBe(false);
    expect(shipNotes.get("thread-999")).toBe("note-999");

    // Re-inserting an existing key refreshes its recency so it survives subsequent eviction.
    setBoundedMap(shipNotes, "thread-936", "refreshed", maxMap);
    setBoundedMap(shipNotes, "thread-1000", "newest", maxMap);
    expect(shipNotes.size).toBe(maxMap);
    expect(shipNotes.get("thread-936")).toBe("refreshed");
    expect(shipNotes.has("thread-937")).toBe(false);

    expect(shipTried.size).toBe(maxSet);
    expect(shipTried.has("thread-0")).toBe(false);
    expect(shipTried.has("thread-999")).toBe(true);
  });

  it("clears PullRequestAutoFix intents when all in-flight enables settle while preserving race detection", async () => {
    const mutations = Effect.runSync(Semaphore.make(1));
    let intentRevision = 0;
    let inFlightEnableCount = 0;
    const intents = new Map<string, number>();

    const disable = (key: string) =>
      mutations.withPermits(1)(
        Effect.sync(() => {
          const revision = ++intentRevision;
          if (inFlightEnableCount > 0) {
            intents.set(key, revision);
          }
        }),
      );

    const enable = (key: string, waitFor: Deferred.Deferred<void>) =>
      Effect.acquireUseRelease(
        mutations.withPermits(1)(
          Effect.sync(() => {
            inFlightEnableCount += 1;
            const revision = ++intentRevision;
            intents.set(key, revision);
            return revision;
          }),
        ),
        (revision) =>
          Effect.gen(function* () {
            yield* Deferred.await(waitFor);
            return yield* mutations.withPermits(1)(
              Effect.sync(() => intents.get(key) === revision),
            );
          }),
        () =>
          Effect.sync(() => {
            inFlightEnableCount = Math.max(0, inFlightEnableCount - 1);
            if (inFlightEnableCount === 0) {
              intents.clear();
            }
          }),
      );

    // Sequential disables with no in-flight enable leave intents empty.
    for (let i = 0; i < 500; i += 1) {
      await Effect.runPromise(disable(`thread-${i}:https://github.com/org/repo/pull/${i}`));
    }
    expect(intents.size).toBe(0);

    // Concurrent disable during an in-flight enable still invalidates the stale enable.
    const gate = Effect.runSync(Deferred.make<void>());
    const key = "thread-race:https://github.com/org/repo/pull/42";
    const applied = await Effect.runPromise(
      Effect.gen(function* () {
        const fiber = yield* Effect.forkChild(enable(key, gate));
        yield* Effect.yieldNow;
        yield* disable(key);
        yield* Deferred.succeed(gate, undefined);
        return yield* Fiber.join(fiber);
      }),
    );

    expect(applied).toBe(false);
    expect(inFlightEnableCount).toBe(0);
    expect(intents.size).toBe(0);
  });

  it("releases queuedCompletionEvaluationRunIds when Queue.offer is interrupted", async () => {
    const queue = Effect.runSync(Queue.bounded<string>(1));
    const queuedRunIds = new Set<string>();

    const enqueue = (runId: string) =>
      Effect.sync(() => {
        if (queuedRunIds.has(runId)) return false;
        queuedRunIds.add(runId);
        return true;
      }).pipe(
        Effect.flatMap((added) =>
          added
            ? Queue.offer(queue, runId).pipe(
                Effect.onError(() =>
                  Effect.sync(() => {
                    queuedRunIds.delete(runId);
                  }),
                ),
                Effect.asVoid,
              )
            : Effect.void,
        ),
      );

    await Effect.runPromise(
      Effect.gen(function* () {
        // Fill capacity = 1.
        yield* enqueue("run-1");
        expect(queuedRunIds.has("run-1")).toBe(true);

        // Second enqueue blocks on bounded Queue.offer; interrupting it must roll back queuedRunIds.
        const blocked = yield* Effect.forkChild(enqueue("run-2"));
        yield* Effect.yieldNow;
        expect(queuedRunIds.has("run-2")).toBe(true);
        yield* Fiber.interrupt(blocked);
        const exit = yield* Fiber.await(blocked);
        expect(Exit.isFailure(exit) && Cause.hasInterruptsOnly(exit.cause)).toBe(true);
        expect(queuedRunIds.has("run-2")).toBe(false);
        expect(queuedRunIds.size).toBe(1);
      }),
    );
  });

  it("releases mergingCards lock even when card resolution fails after action succeeds", async () => {
    const mergingCards = new Set<string>();
    const cardId = "card-ship-1";

    const exit = await Effect.runPromise(
      Effect.exit(
        Effect.gen(function* () {
          mergingCards.add(cardId);
          // Action succeeds, then resolveCardSilently fails.
          yield* Effect.void;
          yield* Effect.fail(new Error("resolve failed")).pipe(
            Effect.ensuring(Effect.sync(() => mergingCards.delete(cardId))),
          );
        }),
      ),
    );

    expect(Exit.isFailure(exit)).toBe(true);
    expect(mergingCards.has(cardId)).toBe(false);
  });
});

describe("Wave 11 Hub/Mates/Automation interleaved before/after micro-benchmarks", () => {
  it("delegation provenance matching: precomputed matchedItemIds Set matches nested scan and is faster", () => {
    const items = Array.from({ length: 200 }, (_, i) => ({
      id: `item-${pad4(i)}`,
      title: `Implement feature module ${pad4(i)}`,
    }));
    const candidates = Array.from({ length: 40 }, (_, i) => ({
      id: `deleg-${i}`,
      taskIds: [
        `item-${pad4(i * 4)}`,
        `item-${pad4(i * 4 + 1)}`,
        `item-${pad4(i * 4 + 2)}`,
        `item-${pad4(i * 4 + 3)}`,
      ],
    }));
    const messageText = "Worker completed Implement feature module 0155 and posted results.";

    const before = () =>
      candidates.find((record) =>
        items.some(
          (item) =>
            record.taskIds.includes(item.id) &&
            (messageText.includes(item.id) || messageText.includes(item.title)),
        ),
      );

    const after = () => {
      const matchedItemIds = new Set<string>();
      for (const item of items) {
        if (messageText.includes(item.id) || messageText.includes(item.title)) {
          matchedItemIds.add(item.id);
        }
      }
      return matchedItemIds.size > 0
        ? candidates.find((record) => record.taskIds.some((taskId) => matchedItemIds.has(taskId)))
        : undefined;
    };

    expect(after()?.id).toBe(before()?.id);
    expect(after()?.id).toBe("deleg-38");

    const result = benchmarkInterleaved(before, after, 9, 100);
    expect(result.speedup).toBeGreaterThan(2);
  });

  it("otherDelegationItems filtering: precomputed Set matches nested filter/some/includes and is faster", () => {
    const items = Array.from({ length: 300 }, (_, i) => ({ id: `task-${i}` }));
    const activeOnTarget = Array.from({ length: 50 }, (_, i) => ({
      id: `deleg-${i}`,
      taskIds: Array.from({ length: 10 }, (__, j) => `task-${(i * 5 + j) % 300}`),
    }));

    const before = () =>
      items.filter((item) => activeOnTarget.some((other) => other.taskIds.includes(item.id)));

    const after = () => {
      const otherTaskIds = new Set(activeOnTarget.flatMap((other) => other.taskIds));
      return otherTaskIds.size > 0 ? items.filter((item) => otherTaskIds.has(item.id)) : [];
    };

    expect(after().map((x) => x.id)).toEqual(before().map((x) => x.id));

    const result = benchmarkInterleaved(before, after, 9, 100);
    expect(result.speedup).toBeGreaterThan(2);
  });

  it("requireProject point lookup vs full shell snapshot scan: exact parity and faster", () => {
    const projects = Array.from({ length: 500 }, (_, i) => ({
      id: `proj-${i}`,
      title: `Project ${i}`,
    }));
    const projectById = new Map(projects.map((project) => [project.id, project] as const));
    const targetId = "proj-487";

    const before = () => {
      // Simulates cloning/scanning full project list as getShellSnapshot() + .find() does.
      const snapshotProjects = projects.slice();
      return snapshotProjects.find((entry) => entry.id === targetId) ?? null;
    };
    const after = () => projectById.get(targetId) ?? null;

    expect(after()).toEqual(before());
    expect(after()?.id).toBe(targetId);

    const result = benchmarkInterleaved(before, after, 9, 2_000);
    expect(result.speedup).toBeGreaterThan(2);
  });

  it("unblockDependents prerequisite lookup: Map hit avoids redundant repository reads with parity", () => {
    const tasks = Array.from({ length: 100 }, (_, i) => ({
      id: `task-${i}`,
      status: i < 50 ? ("done" as const) : ("blocked" as const),
      dependsOnTaskIds: i >= 50 ? [`task-${i - 50}`, `task-${i - 49}`, `task-${i - 48}`] : [],
    }));
    const taskStore = new Map(tasks.map((task) => [task.id, task] as const));

    let beforeReads = 0;
    const before = () => {
      const ready: string[] = [];
      for (const task of tasks) {
        if (task.status !== "blocked") continue;
        const ok = task.dependsOnTaskIds.every((id) => {
          beforeReads += 1;
          return taskStore.get(id)?.status === "done";
        });
        if (ok) ready.push(task.id);
      }
      return ready;
    };

    let afterReads = 0;
    const after = () => {
      const taskById = new Map(tasks.map((task) => [task.id, task] as const));
      const ready: string[] = [];
      for (const task of tasks) {
        if (task.status !== "blocked") continue;
        const ok = task.dependsOnTaskIds.every((id) => {
          const cached = taskById.get(id);
          if (cached !== undefined) return cached.status === "done";
          afterReads += 1;
          return taskStore.get(id)?.status === "done";
        });
        if (ok) ready.push(task.id);
      }
      return ready;
    };

    expect(after()).toEqual(before());
    expect(beforeReads).toBeGreaterThan(100);
    expect(afterReads).toBe(0);
  });
});
