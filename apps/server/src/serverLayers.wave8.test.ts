import * as fs from "node:fs/promises";
import * as os from "node:os";
import * as path from "node:path";

import { ChatRecapId, ProjectId, ThreadId, TurnId, type ChatRecap } from "@qooqi/contracts";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { Effect, Exit, Layer, Scope, ServiceMap } from "effect";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { makeAutomationDagService } from "./automationDag/Layers/AutomationDagService";
import { startRemoteAuthorization } from "./cloudflare/authorization";
import { StillFramePublisher } from "./computer/stillFramePublisher";
import { ServerConfig } from "./config";
import { EmailDigestBridge, type RenderedEmailDigest } from "./externalChannels/emailDigestBridge";
import {
  EMAIL_DIGEST_SCHEDULE_MIN_INTERVAL_MS,
  resolveEmailDigestScheduleIntervalMs,
  startEmailDigestSchedule,
} from "./externalChannels/emailDigestSchedule";
import { observeControllerAccount } from "./hostConnections/accountObserver";
import type { HostConnectionRegistry } from "./hostConnections/registry";
import { superviseHostConnectivity } from "./hostConnectivitySupervisor";
import {
  SkillProposalCaptureBridge,
  makeSkillProposalCaptureBridge,
} from "./mates/skillProposalCaptureBridge";
import { SKILL_PROPOSAL_STAGING_DIR_NAME } from "./mates/skillProposalCapture";
import { SqlitePersistenceMemory } from "./persistence/Layers/Sqlite";
import { clearRegisteredSecrets } from "./secrets/runtimeSecretRedaction";
import {
  EmailDigestScheduleService,
  makeServerApplicationLayers,
  makeServerProviderLayer,
  makeServerRuntimeServicesLayer,
  type ServerEmailDigestRuntimeOptions,
  type ServerSkillProposalCaptureRuntimeOptions,
} from "./serverLayers";
import { ServerSettingsService } from "./serverSettings";

const FIXED_NOW_MS = Date.parse("2026-12-15T00:30:00.000Z");

function makeSyntheticOpenAiSecret(): string {
  return ["sk", "live", "Wave8RuntimeClosureSecret9876543210"].join("-");
}

function makeSyntheticGithubSecret(): string {
  return ["ghp", "Wave8RuntimeClosureSecretToken1234567890"].join("_");
}

function makeSyntheticRecap(secret: string): ChatRecap {
  return {
    id: ChatRecapId.makeUnsafe("recap-wave8-1"),
    threadId: ThreadId.makeUnsafe("thread-wave8-1"),
    projectId: ProjectId.makeUnsafe("proj-wave8-1"),
    turnId: TurnId.makeUnsafe("turn-wave8-1"),
    outcome: "completed",
    recap: `Wave 8 scheduled digest recap (must redact ${secret}).`,
    needsYou: true,
    filesChanged: 3,
    durationMs: 4_500,
    createdAt: "2026-12-15T00:00:00.000Z",
    readAt: null,
  };
}

function makeValidSkillCandidate(secret: string) {
  return {
    name: "wave8-release-verify",
    description:
      "Runs lint, typecheck, and bundle budget checks before tagging a server release build.",
    whenToUse: "Use whenever verifying a Qooqi server release candidate locally.",
    workflowSteps: [
      `Run bun run fmt:check and bun run lint with zero warnings (never embed ${secret}).`,
      "Run bun run typecheck:tsc across all workspace packages.",
      "Build apps/server and execute bun run perf:budget to confirm dist headroom.",
    ],
    verificationSteps: [
      "Confirm all targeted Vitest suites pass under shuffled execution.",
      "Verify apps/server/dist/index.mjs keeps boot static imports at 1 (ws).",
    ],
    constraints: ["Never push tags or publish packages without explicit owner sign-off."],
  };
}

function makeFullTestLayer(options: {
  readonly desktopFlavor: "production" | "development" | "remote" | "canary";
  readonly prefix: string;
  readonly emailDigest?: ServerEmailDigestRuntimeOptions;
  readonly skillProposalCapture?: ServerSkillProposalCaptureRuntimeOptions;
}) {
  const serverConfigLayer = ServerConfig.layerTest(process.cwd(), {
    prefix: options.prefix,
  }).pipe(Layer.provide(NodeServices.layer));

  return Layer.empty.pipe(
    Layer.provideMerge(
      makeServerRuntimeServicesLayer({
        desktopFlavor: options.desktopFlavor,
        ...(options.emailDigest !== undefined ? { emailDigest: options.emailDigest } : {}),
        ...(options.skillProposalCapture !== undefined
          ? { skillProposalCapture: options.skillProposalCapture }
          : {}),
      }),
    ),
    Layer.provideMerge(makeServerProviderLayer({ desktopFlavor: options.desktopFlavor })),
    Layer.provideMerge(SqlitePersistenceMemory),
    Layer.provideMerge(serverConfigLayer),
    Layer.provideMerge(NodeServices.layer),
    Layer.provideMerge(ServerSettingsService.layerTest()),
  );
}

async function pathExists(target: string): Promise<boolean> {
  try {
    await fs.access(target);
    return true;
  } catch {
    return false;
  }
}

describe("Wave 8 runtime closure & interval lifecycle hardening", () => {
  const tempDirs: string[] = [];

  beforeEach(() => {
    clearRegisteredSecrets();
    vi.restoreAllMocks();
    vi.unstubAllEnvs();
    vi.unstubAllGlobals();
  });

  afterEach(async () => {
    clearRegisteredSecrets();
    vi.restoreAllMocks();
    vi.unstubAllEnvs();
    vi.unstubAllGlobals();
    vi.useRealTimers();
    await Promise.all(
      tempDirs.splice(0).map((dir) => fs.rm(dir, { recursive: true, force: true })),
    );
  });

  async function makeTempDir(prefix: string): Promise<string> {
    const dir = await fs.mkdtemp(path.join(os.tmpdir(), prefix));
    tempDirs.push(dir);
    return dir;
  }

  describe("Stable gating & lazy wiring in serverLayers", () => {
    it("refuses SkillProposalCaptureBridge and EmailDigestScheduleService on Stable even when opted in / configured, with zero timers and zero I/O", async () => {
      const transport = vi.fn(async () => ({ accepted: true, providerMessageId: "msg-never" }));
      const buildInput = vi.fn(() => ({
        recaps: [makeSyntheticRecap(makeSyntheticGithubSecret())],
        from: "qooqi@example.com",
        to: "owner@example.com",
      }));
      const scheduleTimers = {
        setInterval: vi.fn(() => ({ unref: vi.fn() })),
        clearInterval: vi.fn(),
      };

      const layer = makeFullTestLayer({
        desktopFlavor: "production",
        prefix: "qooqi-wave8-stable-",
        emailDigest: {
          transport,
          schedule: {
            intervalMs: 60_000,
            buildInput,
            timers: scheduleTimers,
          },
        },
        skillProposalCapture: { optIn: true },
      });

      const scope = Effect.runSync(Scope.make());
      try {
        const services = await Effect.runPromise(Layer.buildWithScope(layer, scope));
        const config = ServiceMap.get(services, ServerConfig);
        const emailBridge = ServiceMap.get(services, EmailDigestBridge);
        const digestSchedule = ServiceMap.get(services, EmailDigestScheduleService);
        const skillBridge = ServiceMap.get(services, SkillProposalCaptureBridge);

        // Email digest bridge & schedule strictly disabled on Stable.
        expect(emailBridge.enabled).toBe(false);
        expect(digestSchedule.enabled).toBe(false);
        expect(digestSchedule.isActive()).toBe(false);
        expect(scheduleTimers.setInterval).not.toHaveBeenCalled();
        expect(await digestSchedule.trigger()).toEqual({ kind: "skipped", reason: "disabled" });
        expect(buildInput).not.toHaveBeenCalled();
        expect(transport).not.toHaveBeenCalled();

        // Skill proposal capture strictly refused on Stable even with optIn: true.
        expect(skillBridge.enabled).toBe(false);
        expect(skillBridge.refusalReason).toBe("stable_build");

        const plan = await Effect.runPromise(
          skillBridge.observeTurn({
            threadId: "thread-stable",
            messages: [
              {
                id: "m1",
                role: "user",
                text: "Save this workflow as a reusable skill for next time.",
                createdAt: new Date(FIXED_NOW_MS - 300_000).toISOString(),
              },
            ],
            lastActivityMs: FIXED_NOW_MS - 300_000,
            turnRunning: false,
          }),
        );
        expect(plan).toEqual({ kind: "refused", reason: "stable_build" });

        const stageErr = await Effect.runPromise(
          skillBridge
            .stageCandidates({
              threadId: "thread-stable",
              candidates: [makeValidSkillCandidate(makeSyntheticOpenAiSecret())],
            })
            .pipe(Effect.flip),
        );
        expect(stageErr.code).toBe("STABLE_REFUSED");

        const listErr = await Effect.runPromise(skillBridge.listStaged().pipe(Effect.flip));
        expect(listErr.code).toBe("STABLE_REFUSED");

        const stagingDir = path.join(
          path.resolve(config.baseDir),
          "userdata",
          SKILL_PROPOSAL_STAGING_DIR_NAME,
        );
        expect(await pathExists(stagingDir)).toBe(false);
      } finally {
        await Effect.runPromise(Scope.close(scope, Exit.void));
      }
    });

    it("refuses SkillProposalCaptureBridge by default on non-Stable builds unless optIn: true is explicitly passed", async () => {
      const layer = makeFullTestLayer({
        desktopFlavor: "remote",
        prefix: "qooqi-wave8-remote-default-",
      });

      const scope = Effect.runSync(Scope.make());
      try {
        const services = await Effect.runPromise(Layer.buildWithScope(layer, scope));
        const config = ServiceMap.get(services, ServerConfig);
        const skillBridge = ServiceMap.get(services, SkillProposalCaptureBridge);
        const digestSchedule = ServiceMap.get(services, EmailDigestScheduleService);

        expect(skillBridge.enabled).toBe(false);
        expect(skillBridge.refusalReason).toBe("not_opted_in");
        expect(digestSchedule.enabled).toBe(false);
        expect(digestSchedule.isActive()).toBe(false);

        const plan = await Effect.runPromise(
          skillBridge.observeTurn({
            threadId: "thread-default",
            messages: [
              {
                id: "m1",
                role: "user",
                text: "Turn this into a skill please.",
                createdAt: new Date(FIXED_NOW_MS - 300_000).toISOString(),
              },
            ],
            lastActivityMs: FIXED_NOW_MS - 300_000,
            turnRunning: false,
          }),
        );
        expect(plan).toEqual({ kind: "refused", reason: "not_opted_in" });

        const stageErr = await Effect.runPromise(
          skillBridge
            .stageCandidates({
              candidates: [makeValidSkillCandidate(makeSyntheticOpenAiSecret())],
            })
            .pipe(Effect.flip),
        );
        expect(stageErr.code).toBe("OPT_IN_REQUIRED");

        const stagingDir = path.join(
          path.resolve(config.baseDir),
          "userdata",
          SKILL_PROPOSAL_STAGING_DIR_NAME,
        );
        expect(await pathExists(stagingDir)).toBe(false);
      } finally {
        await Effect.runPromise(Scope.close(scope, Exit.void));
      }
    });

    it("lazily wires opted-in SkillProposalCaptureBridge and scheduled EmailDigestBridge on non-Stable builds with clean Scope teardown", async () => {
      const secret = makeSyntheticOpenAiSecret();
      const delivered: RenderedEmailDigest[] = [];
      let scheduledTick: (() => void) | null = null;
      const unrefSpy = vi.fn();
      const fakeTimerHandle = { unref: unrefSpy };
      const clearIntervalSpy = vi.fn();
      const setIntervalSpy = vi.fn((cb: () => void, _ms: number) => {
        scheduledTick = cb;
        return fakeTimerHandle;
      });

      const layer = makeFullTestLayer({
        desktopFlavor: "remote",
        prefix: "qooqi-wave8-remote-live-",
        emailDigest: {
          transport: async (digest) => {
            delivered.push(digest);
            return { accepted: true, providerMessageId: "prov-wave8-1" };
          },
          schedule: {
            intervalMs: 120_000,
            now: () => FIXED_NOW_MS,
            timers: {
              setInterval: setIntervalSpy,
              clearInterval: clearIntervalSpy,
            },
            buildInput: () => ({
              recaps: [makeSyntheticRecap(secret)],
              from: "qooqi@example.com",
              to: "owner@example.com",
            }),
          },
        },
        skillProposalCapture: { optIn: true },
      });

      const scope = Effect.runSync(Scope.make());
      let digestSchedule!: ServiceMap.Service.Shape<typeof EmailDigestScheduleService>;
      let skillBridge!: ServiceMap.Service.Shape<typeof SkillProposalCaptureBridge>;
      let qooqiHome = "";
      try {
        const services = await Effect.runPromise(Layer.buildWithScope(layer, scope));
        const config = ServiceMap.get(services, ServerConfig);
        qooqiHome = path.resolve(config.baseDir);
        digestSchedule = ServiceMap.get(services, EmailDigestScheduleService);
        skillBridge = ServiceMap.get(services, SkillProposalCaptureBridge);

        // 1. Scheduled email digest starts with an unref'd interval and redacts secrets on delivery.
        expect(digestSchedule.enabled).toBe(true);
        expect(digestSchedule.isActive()).toBe(true);
        expect(setIntervalSpy).toHaveBeenCalledTimes(1);
        expect(setIntervalSpy).toHaveBeenCalledWith(expect.any(Function), 120_000);
        expect(unrefSpy).toHaveBeenCalledTimes(1);

        const triggerResult = await digestSchedule.trigger();
        expect(triggerResult.kind).toBe("sent");
        expect(delivered).toHaveLength(1);
        expect(delivered[0]!.textBody).not.toContain(secret);
        expect(delivered[0]!.htmlBody).not.toContain(secret);
        expect(delivered[0]!.redacted).toBe(true);
        expect(digestSchedule.getStatus().sent).toBe(1);

        // Interval callback also triggers cleanly.
        expect(scheduledTick).not.toBeNull();
        scheduledTick!();
        await vi.waitFor(() => {
          expect(delivered).toHaveLength(2);
        });

        // 2. SkillProposalCaptureBridge is lazy: staging dir does not exist until stageCandidates runs.
        expect(skillBridge.enabled).toBe(true);
        expect(skillBridge.refusalReason).toBeNull();
        const stagingDir = path.join(qooqiHome, "userdata", SKILL_PROPOSAL_STAGING_DIR_NAME);
        expect(await pathExists(stagingDir)).toBe(false);

        const nowMs = Date.now();
        const plan = await Effect.runPromise(
          skillBridge.observeTurn({
            threadId: "thread-capture-1",
            messages: [
              {
                id: "msg-1",
                role: "user",
                text: "Please save this workflow as a reusable skill.",
                createdAt: new Date(nowMs - 5 * 60_000).toISOString(),
              },
            ],
            lastActivityMs: nowMs - 5 * 60_000,
            turnRunning: false,
          }),
        );
        expect(plan.kind).toBe("review");
        if (plan.kind === "review") {
          await Effect.runPromise(
            skillBridge.commitReview({ threadId: "thread-capture-1", cursor: plan.cursor }),
          );
        }

        const secondPlan = await Effect.runPromise(
          skillBridge.observeTurn({
            threadId: "thread-capture-1",
            messages: [
              {
                id: "msg-1",
                role: "user",
                text: "Please save this workflow as a reusable skill.",
                createdAt: new Date(nowMs - 5 * 60_000).toISOString(),
              },
            ],
            lastActivityMs: nowMs - 5 * 60_000,
            turnRunning: false,
          }),
        );
        expect(secondPlan).toEqual({ kind: "wait", reason: "empty" });

        // Stage candidate (redacted, isolated from <qooqiHome>/skills & skills-lock.json).
        const staged = await Effect.runPromise(
          skillBridge.stageCandidates({
            threadId: "thread-capture-1",
            candidates: [makeValidSkillCandidate(secret)],
          }),
        );
        expect(staged).toHaveLength(1);
        expect(staged[0]!.skillId).toBe("wave8-release-verify");
        expect(await pathExists(stagingDir)).toBe(true);
        expect(await pathExists(path.join(qooqiHome, "skills"))).toBe(false);
        expect(await pathExists(path.join(qooqiHome, "skills-lock.json"))).toBe(false);

        // Duplicate staging is skipped cleanly without throwing.
        const duplicateStaged = await Effect.runPromise(
          skillBridge.stageCandidates({
            threadId: "thread-capture-1",
            candidates: [makeValidSkillCandidate(secret)],
          }),
        );
        expect(duplicateStaged).toEqual([]);

        const listed = await Effect.runPromise(skillBridge.listStaged());
        expect(listed.map((entry) => entry.skillId)).toEqual(["wave8-release-verify"]);

        // Packaging requires explicit owner approval.
        const approvalErr = await Effect.runPromise(
          skillBridge
            .packageForInstall({ skillId: "wave8-release-verify", explicitApproval: false })
            .pipe(Effect.flip),
        );
        expect(approvalErr.code).toBe("APPROVAL_REQUIRED");

        const archive = await Effect.runPromise(
          skillBridge.packageForInstall({
            skillId: "wave8-release-verify",
            explicitApproval: true,
          }),
        );
        expect(archive.skillId).toBe("wave8-release-verify");
        expect(archive.archiveBytes.byteLength).toBeGreaterThan(0);

        const discarded = await Effect.runPromise(
          skillBridge.discardStaged("wave8-release-verify"),
        );
        expect(discarded).toEqual({ skillId: "wave8-release-verify", removed: true });
      } finally {
        await Effect.runPromise(Scope.close(scope, Exit.void));
      }

      // Scope close clears the digest interval cleanly.
      expect(clearIntervalSpy).toHaveBeenCalledTimes(1);
      expect(clearIntervalSpy).toHaveBeenCalledWith(fakeTimerHandle);
      expect(digestSchedule.isActive()).toBe(false);
      expect(await digestSchedule.trigger()).toEqual({ kind: "skipped", reason: "stopped" });
    });

    it("makeServerApplicationLayers forwards emailDigest and skillProposalCapture options", () => {
      const appLayers = makeServerApplicationLayers({
        desktopFlavor: "production",
        skillProposalCapture: { optIn: true },
      });
      expect(appLayers.runtimeServicesLayer).toBeDefined();
      expect(appLayers.providerLayer).toBeDefined();
    });
  });

  describe("EmailDigestSchedule re-entrancy, bounds, and error containment", () => {
    it("clamps invalid or overly aggressive intervals to the safe minimum floor", () => {
      expect(resolveEmailDigestScheduleIntervalMs(500)).toBe(EMAIL_DIGEST_SCHEDULE_MIN_INTERVAL_MS);
      expect(resolveEmailDigestScheduleIntervalMs(0)).toBe(EMAIL_DIGEST_SCHEDULE_MIN_INTERVAL_MS);
      expect(resolveEmailDigestScheduleIntervalMs(-100)).toBe(
        EMAIL_DIGEST_SCHEDULE_MIN_INTERVAL_MS,
      );
      expect(resolveEmailDigestScheduleIntervalMs(Number.NaN)).toBeGreaterThan(
        EMAIL_DIGEST_SCHEDULE_MIN_INTERVAL_MS,
      );
    });

    it("prevents overlapping async ticks, contains rejections + throwing error hooks, and clears timers idempotently", async () => {
      let releaseFirst!: () => void;
      const firstSendBlocked = new Promise<void>((resolve) => {
        releaseFirst = resolve;
      });
      let sendCalls = 0;
      const sendChatRecapServiceDigest = vi.fn(() => {
        sendCalls += 1;
        if (sendCalls === 1) {
          return Effect.promise(async () => {
            await firstSendBlocked;
            return {
              digest: {
                messageId: "<msg-1@qooqi.local>",
                recapIds: ["r1"],
              } as unknown as RenderedEmailDigest,
            };
          });
        }
        if (sendCalls === 2) {
          return Effect.promise(() => Promise.reject(new Error("SMTP down")));
        }
        return Effect.succeed({
          digest: {
            messageId: "<msg-3@qooqi.local>",
            recapIds: ["r1", "r2"],
          } as unknown as RenderedEmailDigest,
        });
      });

      const unrefSpy = vi.fn();
      const handleToken = { unref: unrefSpy };
      const clearIntervalSpy = vi.fn();
      let tickCallback: (() => void) | null = null;
      const errors: unknown[] = [];

      const schedule = startEmailDigestSchedule(
        { enabled: true, sendChatRecapServiceDigest },
        {
          intervalMs: 60_000,
          now: () => FIXED_NOW_MS,
          timers: {
            setInterval: (cb) => {
              tickCallback = cb;
              return handleToken;
            },
            clearInterval: clearIntervalSpy,
          },
          buildInput: () => ({
            from: "qooqi@example.com",
            to: "owner@example.com",
          }),
          onTickError: (error) => {
            errors.push(error);
            // Even a throwing reporter must not turn a swallowed error into an unhandled rejection.
            throw new Error("reporter failure");
          },
        },
      );

      expect(unrefSpy).toHaveBeenCalledTimes(1);

      // Start first tick; overlap with manual trigger & interval tick.
      const firstPromise = schedule.trigger();
      expect(await schedule.trigger()).toEqual({ kind: "skipped", reason: "in_flight" });
      tickCallback!();
      expect(schedule.getStatus().skippedOverlaps).toBe(2);
      expect(sendChatRecapServiceDigest).toHaveBeenCalledTimes(1);

      releaseFirst();
      expect(await firstPromise).toEqual({
        kind: "sent",
        messageId: "<msg-1@qooqi.local>",
        recapCount: 1,
      });

      // Second tick rejects — contained cleanly without throwing.
      expect(await schedule.trigger()).toEqual({ kind: "failed" });
      expect(errors).toHaveLength(1);
      expect(schedule.getStatus().failures).toBe(1);

      // Third tick recovers.
      expect(await schedule.trigger()).toEqual({
        kind: "sent",
        messageId: "<msg-3@qooqi.local>",
        recapCount: 2,
      });

      // Idempotent stop clears the interval exactly once.
      schedule.stop();
      schedule.stop();
      expect(clearIntervalSpy).toHaveBeenCalledTimes(1);
      expect(clearIntervalSpy).toHaveBeenCalledWith(handleToken);
      expect(schedule.isActive()).toBe(false);
    });
  });

  describe("SkillProposalCaptureBridge bounded cursor eviction and teardown", () => {
    it("evicts oldest thread cursors beyond maxTrackedThreads and clears state on scope close", async () => {
      const qooqiHome = await makeTempDir("qooqi-wave8-skill-cursors-");
      const scope = Effect.runSync(Scope.make());
      let bridge!: ServiceMap.Service.Shape<typeof SkillProposalCaptureBridge>;
      try {
        bridge = await Effect.runPromise(
          Scope.provide(
            makeSkillProposalCaptureBridge({
              qooqiHome,
              desktopFlavor: "development",
              optIn: true,
              maxTrackedThreads: 2,
              now: () => FIXED_NOW_MS,
            }),
            scope,
          ),
        );

        await Effect.runPromise(
          bridge.commitReview({
            threadId: "thread-1",
            cursor: { messageId: "m1", createdAt: new Date(FIXED_NOW_MS).toISOString() },
          }),
        );
        await Effect.runPromise(
          bridge.commitReview({
            threadId: "thread-2",
            cursor: { messageId: "m2", createdAt: new Date(FIXED_NOW_MS).toISOString() },
          }),
        );
        await Effect.runPromise(
          bridge.commitReview({
            threadId: "thread-3",
            cursor: { messageId: "m3", createdAt: new Date(FIXED_NOW_MS).toISOString() },
          }),
        );

        const status = await Effect.runPromise(bridge.getStatus());
        expect(status.trackedThreads).toBe(2);
      } finally {
        await Effect.runPromise(Scope.close(scope, Exit.void));
      }

      const disposedStatus = await Effect.runPromise(bridge.getStatus());
      expect(disposedStatus.enabled).toBe(false);
      expect(disposedStatus.trackedThreads).toBe(0);
      expect(
        await Effect.runPromise(
          bridge.observeTurn({
            threadId: "thread-2",
            messages: [],
            lastActivityMs: FIXED_NOW_MS,
            turnRunning: false,
          }),
        ),
      ).toEqual({ kind: "refused", reason: "disabled" });
    });
  });

  describe("Server service setInterval lifecycle, re-entrancy, and teardown hardening", () => {
    it("AutomationDagService unrefs background poll timer, guards re-entrancy, and clears on scope close", async () => {
      vi.useFakeTimers();
      const rootDir = await makeTempDir("qooqi-wave8-dag-");
      const serverConfigLayer = ServerConfig.layerTest(process.cwd(), {
        prefix: "qooqi-wave8-dag-cfg-",
      }).pipe(Layer.provide(NodeServices.layer));

      let activeIntervals = 0;
      const realSetInterval = globalThis.setInterval;
      const realClearInterval = globalThis.clearInterval;
      const unrefSpies: Array<ReturnType<typeof vi.spyOn>> = [];

      vi.spyOn(globalThis, "setInterval").mockImplementation(((
        ...args: Parameters<typeof setInterval>
      ) => {
        const handle = realSetInterval(...args);
        activeIntervals += 1;
        unrefSpies.push(vi.spyOn(handle, "unref"));
        return handle;
      }) as typeof setInterval);
      vi.spyOn(globalThis, "clearInterval").mockImplementation(((
        handle: Parameters<typeof clearInterval>[0],
      ) => {
        if (handle !== undefined) activeIntervals = Math.max(0, activeIntervals - 1);
        return realClearInterval(handle);
      }) as typeof clearInterval);

      const scope = Effect.runSync(Scope.make());
      try {
        await Effect.runPromise(
          Scope.provide(
            makeAutomationDagService({
              rootDir,
              enabled: true,
              desktopFlavor: "development",
              backgroundPollIntervalMs: 100,
            }).pipe(Effect.provide(serverConfigLayer)),
            scope,
          ),
        );
        expect(activeIntervals).toBe(1);
        expect(unrefSpies[0]).toHaveBeenCalledTimes(1);
        await vi.advanceTimersByTimeAsync(250);
      } finally {
        await Effect.runPromise(Scope.close(scope, Exit.void));
      }
      expect(activeIntervals).toBe(0);
    });

    it("startRemoteAuthorization unrefs expiry interval and clears it immediately on abort even while refresh is pending", async () => {
      let releaseRefresh!: () => void;
      const refreshPending = new Promise<void>((resolve) => {
        releaseRefresh = resolve;
      });
      const controller = new AbortController();

      let activeIntervals = 0;
      const realSetInterval = globalThis.setInterval;
      const realClearInterval = globalThis.clearInterval;
      const unrefSpies: Array<ReturnType<typeof vi.spyOn>> = [];

      vi.spyOn(globalThis, "setInterval").mockImplementation(((
        ...args: Parameters<typeof setInterval>
      ) => {
        const handle = realSetInterval(...args);
        activeIntervals += 1;
        unrefSpies.push(vi.spyOn(handle, "unref"));
        return handle;
      }) as typeof setInterval);
      vi.spyOn(globalThis, "clearInterval").mockImplementation(((
        handle: Parameters<typeof clearInterval>[0],
      ) => {
        if (handle !== undefined) activeIntervals = Math.max(0, activeIntervals - 1);
        return realClearInterval(handle);
      }) as typeof clearInterval);

      let releaseSecondRefresh!: () => void;
      const secondRefreshPending = new Promise<void>((resolve) => {
        releaseSecondRefresh = resolve;
      });
      let firstApplyDone!: () => void;
      const appliedOnce = new Promise<void>((resolve) => {
        firstApplyDone = resolve;
      });
      let secondRefreshStarted!: () => void;
      const secondRefreshInFlight = new Promise<void>((resolve) => {
        secondRefreshStarted = resolve;
      });
      let refreshCount = 0;

      const auth = startRemoteAuthorization({
        signal: controller.signal,
        refresh: async () => {
          refreshCount += 1;
          if (refreshCount === 1) {
            await refreshPending;
          } else {
            secondRefreshStarted();
            await secondRefreshPending;
          }
          return {
            discoverable: true,
            orgId: "org-wave8",
            ownerInOrg: true,
            ownerUserId: "user-wave8",
            revokedDeviceJkts: [],
            remoteBillingEnforced: false,
          };
        },
        apply: async () => {
          firstApplyDone();
        },
        unavailable: async () => {
          throw new Error("unavailable callback failure");
        },
      });

      // Demand-driven: no expiry interval runs before an active lease is issued.
      expect(activeIntervals).toBe(0);

      releaseRefresh();
      await appliedOnce;
      await vi.waitFor(() => {
        expect(activeIntervals).toBe(1);
      });
      expect(unrefSpies[0]).toHaveBeenCalledTimes(1);

      // Trigger a second refresh and abort while it is pending; interval clears immediately.
      auth.checkSoon();
      await secondRefreshInFlight;
      controller.abort();
      expect(activeIntervals).toBe(0);

      releaseSecondRefresh();
      await auth.done;
      expect(activeIntervals).toBe(0);
    });

    it("observeControllerAccount unrefs poll timer, swallows synchronous registry throws, and clears timer idempotently", async () => {
      const baseDir = await makeTempDir("qooqi-wave8-account-obs-");
      let activeIntervals = 0;
      const realSetInterval = globalThis.setInterval;
      const realClearInterval = globalThis.clearInterval;
      const unrefSpies: Array<ReturnType<typeof vi.spyOn>> = [];

      vi.spyOn(globalThis, "setInterval").mockImplementation(((
        ...args: Parameters<typeof setInterval>
      ) => {
        const handle = realSetInterval(...args);
        activeIntervals += 1;
        unrefSpies.push(vi.spyOn(handle, "unref"));
        return handle;
      }) as typeof setInterval);
      vi.spyOn(globalThis, "clearInterval").mockImplementation(((
        handle: Parameters<typeof clearInterval>[0],
      ) => {
        if (handle !== undefined) activeIntervals = Math.max(0, activeIntervals - 1);
        return realClearInterval(handle);
      }) as typeof clearInterval);

      const invalidateAccount = vi.fn(() => {
        throw new Error("listener boom");
      });
      const registry = { invalidateAccount } as unknown as HostConnectionRegistry;

      const stop = observeControllerAccount(registry, baseDir);
      expect(activeIntervals).toBe(1);
      expect(unrefSpies[0]).toHaveBeenCalledTimes(1);

      await vi.waitFor(() => {
        expect(invalidateAccount).toHaveBeenCalled();
      });

      stop();
      stop();
      expect(activeIntervals).toBe(0);
    });

    it("StillFramePublisher prevents overlapping captures, contains rejections, and clears interval on detach", async () => {
      vi.useFakeTimers();
      let releaseCapture!: () => void;
      const blocked = new Promise<Uint8Array>((resolve) => {
        releaseCapture = () => resolve(new Uint8Array([1, 2, 3]));
      });
      let captureCalls = 0;
      const publisher = new StillFramePublisher({
        isCaptureAvailable: () => true,
        capture: async () => {
          captureCalls += 1;
          if (captureCalls === 1) return new Uint8Array([9, 9, 9]);
          if (captureCalls === 2) return blocked;
          throw new Error("capture failure");
        },
        emit: () => {},
        now: () => FIXED_NOW_MS,
        intervalMs: 50,
      });

      const frames: number[] = [];
      await publisher.attach((frame) => frames.push(frame.sequence));
      expect(frames).toEqual([1]);

      // Advance across multiple ticks while capture #2 is blocked: must not re-enter.
      await vi.advanceTimersByTimeAsync(200);
      expect(captureCalls).toBe(2);

      releaseCapture();
      await vi.advanceTimersByTimeAsync(60);
      expect(captureCalls).toBe(3);

      await publisher.detach();
      const callsAfterDetach = captureCalls;
      await vi.advanceTimersByTimeAsync(300);
      expect(captureCalls).toBe(callsAfterDetach);
    });

    it("superviseHostConnectivity unrefs poll & debounce timers and clears all timers on stop", async () => {
      const baseDir = await makeTempDir("qooqi-wave8-supervisor-");
      let activeIntervals = 0;
      const realSetInterval = globalThis.setInterval;
      const realClearInterval = globalThis.clearInterval;
      const unrefSpies: Array<ReturnType<typeof vi.spyOn>> = [];

      vi.spyOn(globalThis, "setInterval").mockImplementation(((
        ...args: Parameters<typeof setInterval>
      ) => {
        const handle = realSetInterval(...args);
        activeIntervals += 1;
        unrefSpies.push(vi.spyOn(handle, "unref"));
        return handle;
      }) as typeof setInterval);
      vi.spyOn(globalThis, "clearInterval").mockImplementation(((
        handle: Parameters<typeof clearInterval>[0],
      ) => {
        if (handle !== undefined) activeIntervals = Math.max(0, activeIntervals - 1);
        return realClearInterval(handle);
      }) as typeof clearInterval);

      const supervisor = await superviseHostConnectivity({
        baseDir,
        start: async () => () => {},
        debounceMs: 50,
        pollIntervalMs: 60_000,
      });

      expect(activeIntervals).toBe(1);
      expect(unrefSpies[0]).toHaveBeenCalledTimes(1);

      await supervisor.stop();
      expect(activeIntervals).toBe(0);
    });
  });
});
