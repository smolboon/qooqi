// FILE: skillProposalCaptureBridge.ts
// Purpose: Explicit, owner-gated runtime bridge over opt-in skill proposal capture.
//          Tracks per-chat review cursors in memory (bounded), plans post-chat reviews
//          with zero I/O, and stages accepted SKILL.md drafts for owner approval.
//          Disabled by default: requires an explicit runtime `optIn: true` AND a
//          non-Stable build (`skillProposalCapture` is listed in `BETA_ONLY_FEATURES`).
//          Never installs skills or writes `skills-lock.json`; starts no timers.
// Layer: Server mates skill proposal capture runtime bridge
// Exports: SKILL_PROPOSAL_BRIDGE_MAX_TRACKED_THREADS, SkillProposalCaptureBridge,
//          makeSkillProposalCaptureBridge

import type { QooqiDesktopFlavor } from "@qooqi/shared/desktopIdentity";
import { Effect, ServiceMap, type Scope } from "effect";

import {
  acceptSkillProposals,
  discardStagedSkillProposal,
  evaluateSkillProposalGate,
  listStagedSkillProposals,
  packageStagedSkillProposalForInstall,
  pendingSkillProposalMessages,
  planSkillProposalCapture,
  stageSkillProposalDraft,
  type SkillProposalCursor,
  type SkillProposalGateOptions,
  type SkillProposalPlan,
  type StagedSkillProposalMetadata,
} from "./skillProposalCapture.ts";
import {
  makeRefusedSkillProposalCaptureBridge,
  SkillProposalCaptureError,
  type SkillProposalCaptureBridgeShape,
  type SkillProposalCaptureBridgeStatus,
} from "./skillProposalCaptureContract.ts";

/** Upper bound on chats whose review cursor is remembered in memory (oldest evicted first). */
export const SKILL_PROPOSAL_BRIDGE_MAX_TRACKED_THREADS = 256;

export class SkillProposalCaptureBridge extends ServiceMap.Service<
  SkillProposalCaptureBridge,
  SkillProposalCaptureBridgeShape
>()("qooqi/mates/SkillProposalCaptureBridge") {}

export interface MakeSkillProposalCaptureBridgeOptions {
  /** `<qooqiHome>`; proposals stage under `<qooqiHome>/userdata/skill-proposals`. */
  readonly qooqiHome: string;
  readonly desktopFlavor: QooqiDesktopFlavor | "unknown";
  /** Strictly opt-in; anything but `true` refuses every call with zero I/O. */
  readonly optIn?: boolean | undefined;
  /** Optional switch; can only disable, never bypass Stable or a missing opt-in. */
  readonly enabled?: boolean | undefined;
  readonly maxTrackedThreads?: number | undefined;
  readonly now?: (() => number) | undefined;
}

function toCaptureError(cause: unknown, fallbackMessage: string): SkillProposalCaptureError {
  if (cause instanceof SkillProposalCaptureError) return cause;
  return new SkillProposalCaptureError({
    code: "IO_ERROR",
    message: fallbackMessage,
    cause,
  });
}

const disposedFailure = () =>
  Effect.fail(
    new SkillProposalCaptureError({
      code: "FEATURE_DISABLED",
      message: "Skill proposal capture has been shut down.",
    }),
  );

export const makeSkillProposalCaptureBridge = (
  options: MakeSkillProposalCaptureBridgeOptions,
): Effect.Effect<SkillProposalCaptureBridgeShape, never, Scope.Scope> =>
  Effect.gen(function* () {
    const gate: SkillProposalGateOptions = {
      optIn: options.optIn === true,
      flavor: options.desktopFlavor,
      ...(options.enabled !== undefined ? { enabled: options.enabled } : {}),
    };
    const gateResult = evaluateSkillProposalGate(gate);
    // Refused (Stable, disabled, or not opted in): no cursor map, no finalizer, no I/O.
    if (!gateResult.allowed) {
      return makeRefusedSkillProposalCaptureBridge(gateResult.reason ?? "disabled");
    }

    const now = options.now ?? (() => Date.now());
    const maxTrackedThreads = Math.max(
      1,
      Math.floor(options.maxTrackedThreads ?? SKILL_PROPOSAL_BRIDGE_MAX_TRACKED_THREADS),
    );
    const qooqiHome = options.qooqiHome;
    // Insertion order doubles as recency order: every touch re-inserts the entry.
    const cursors = new Map<string, SkillProposalCursor | null>();
    let disposed = false;
    let reviewsPlanned = 0;
    let proposalsStaged = 0;

    const touchThread = (threadId: string, cursor: SkillProposalCursor | null) => {
      cursors.delete(threadId);
      cursors.set(threadId, cursor);
      while (cursors.size > maxTrackedThreads) {
        const oldest = cursors.keys().next().value;
        if (oldest === undefined) break;
        cursors.delete(oldest);
      }
    };

    yield* Effect.addFinalizer(() =>
      Effect.sync(() => {
        disposed = true;
        cursors.clear();
      }),
    );

    const guarded = <A>(
      task: () => Promise<A>,
      fallbackMessage: string,
    ): Effect.Effect<A, SkillProposalCaptureError> =>
      Effect.suspend(() =>
        disposed
          ? disposedFailure()
          : Effect.tryPromise({
              try: task,
              catch: (cause) => toCaptureError(cause, fallbackMessage),
            }),
      );

    const service: SkillProposalCaptureBridgeShape = {
      enabled: true,
      refusalReason: null,

      observeTurn: (input) =>
        Effect.sync((): SkillProposalPlan => {
          if (disposed) return { kind: "refused", reason: "disabled" };
          const nowMs = now();
          const cursor = cursors.get(input.threadId) ?? null;
          const pending = pendingSkillProposalMessages({
            messages: input.messages,
            cursor,
            nowMs,
          });
          const plan = planSkillProposalCapture({
            gate,
            pending,
            lastActivityMs: input.lastActivityMs,
            turnRunning: input.turnRunning,
            nowMs,
          });
          touchThread(input.threadId, cursor);
          if (plan.kind === "review") reviewsPlanned += 1;
          return plan;
        }),

      commitReview: (input) =>
        Effect.suspend(() => {
          if (disposed) return disposedFailure();
          touchThread(input.threadId, {
            messageId: input.cursor.messageId,
            createdAt: input.cursor.createdAt,
          });
          return Effect.void;
        }),

      stageCandidates: (input) =>
        guarded(async () => {
          const drafts = acceptSkillProposals({
            gate,
            candidates: input.candidates,
            existingSkillIds: input.existingSkillIds,
            extraSecrets: input.extraSecrets,
            sourceThreadId: input.threadId,
            now: () => new Date(now()),
          });
          const staged: StagedSkillProposalMetadata[] = [];
          for (const draft of drafts) {
            if (disposed) break;
            try {
              const record = await stageSkillProposalDraft({ gate, qooqiHome, draft });
              staged.push(record.metadata);
              proposalsStaged += 1;
            } catch (error) {
              // A proposal already awaiting approval is left untouched.
              if (error instanceof SkillProposalCaptureError && error.code === "ALREADY_STAGED") {
                continue;
              }
              throw error;
            }
          }
          return staged;
        }, "Failed to stage skill proposals."),

      listStaged: () =>
        guarded(
          () => listStagedSkillProposals({ gate, qooqiHome }),
          "Failed to list staged skill proposals.",
        ),

      discardStaged: (skillId) =>
        guarded(
          () => discardStagedSkillProposal({ gate, qooqiHome, skillId }),
          "Failed to discard the staged skill proposal.",
        ),

      packageForInstall: (input) =>
        guarded(
          () =>
            packageStagedSkillProposalForInstall({
              gate,
              qooqiHome,
              skillId: input.skillId,
              explicitApproval: input.explicitApproval,
            }),
          "Failed to package the staged skill proposal.",
        ),

      getStatus: () =>
        Effect.sync(
          (): SkillProposalCaptureBridgeStatus => ({
            enabled: !disposed,
            refusalReason: disposed ? "disabled" : null,
            trackedThreads: cursors.size,
            reviewsPlanned,
            proposalsStaged,
          }),
        ),
    };
    return service;
  });
