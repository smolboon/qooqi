// FILE: skillProposalCaptureContract.ts
// Purpose: Dependency-light error type, runtime bridge shape, and refused bridge for
//          opt-in skill proposal capture. The lazy runtime layer refuses calls on Stable
//          (or without an explicit opt-in) from here, without loading the capture module
//          and its `yaml` dependency onto the cold boot path.
// Layer: Server mates skill proposal capture
// Exports: SkillProposalCaptureErrorCode, SkillProposalCaptureError,
//          SkillProposalCaptureBridgeShape, SkillProposalCaptureBridgeStatus,
//          makeRefusedSkillProposalCaptureBridge

import { Data, Effect } from "effect";

import type {
  PackagedSkillProposalArchive,
  SkillProposalCandidate,
  SkillProposalCursor,
  SkillProposalMessage,
  SkillProposalPlan,
  SkillProposalRefusalReason,
  StagedSkillProposalMetadata,
} from "./skillProposalCapture.ts";

export type SkillProposalCaptureErrorCode =
  | "STABLE_REFUSED"
  | "BETA_FEATURE_DISABLED"
  | "OPT_IN_REQUIRED"
  | "FEATURE_DISABLED"
  | "INVALID_SKILL_NAME"
  | "TRUNCATED_DRAFT"
  | "INVALID_DRAFT"
  | "SECRET_REJECTED"
  | "ALREADY_STAGED"
  | "PROPOSAL_NOT_FOUND"
  | "APPROVAL_REQUIRED"
  | "SYMLINK_REJECTED"
  | "UNSAFE_PATH"
  | "TAMPER_DETECTED"
  | "IO_ERROR";

export class SkillProposalCaptureError extends Data.TaggedError("SkillProposalCaptureError")<{
  readonly code: SkillProposalCaptureErrorCode;
  readonly message: string;
  readonly details?: readonly string[] | undefined;
  readonly cause?: unknown;
}> {}

export interface SkillProposalCaptureBridgeStatus {
  readonly enabled: boolean;
  readonly refusalReason: SkillProposalRefusalReason | null;
  readonly trackedThreads: number;
  readonly reviewsPlanned: number;
  readonly proposalsStaged: number;
}

export interface SkillProposalCaptureBridgeShape {
  readonly enabled: boolean;
  readonly refusalReason: SkillProposalRefusalReason | null;
  /** Plans a post-chat review for one chat. Pure: no I/O, no timers. */
  readonly observeTurn: (input: {
    readonly threadId: string;
    readonly messages: readonly SkillProposalMessage[];
    readonly lastActivityMs: number;
    readonly turnRunning: boolean;
  }) => Effect.Effect<SkillProposalPlan>;
  /** Advances a chat's review cursor once a review pass has consumed its batch. */
  readonly commitReview: (input: {
    readonly threadId: string;
    readonly cursor: SkillProposalCursor;
  }) => Effect.Effect<void, SkillProposalCaptureError>;
  /** Drafts, redacts, validates, and stages candidates for owner approval (never installs). */
  readonly stageCandidates: (input: {
    readonly threadId?: string | undefined;
    readonly candidates: readonly SkillProposalCandidate[];
    readonly existingSkillIds?: ReadonlySet<string> | undefined;
    readonly extraSecrets?: readonly string[] | undefined;
  }) => Effect.Effect<readonly StagedSkillProposalMetadata[], SkillProposalCaptureError>;
  readonly listStaged: () => Effect.Effect<
    readonly StagedSkillProposalMetadata[],
    SkillProposalCaptureError
  >;
  readonly discardStaged: (
    skillId: string,
  ) => Effect.Effect<
    { readonly skillId: string; readonly removed: boolean },
    SkillProposalCaptureError
  >;
  /** Produces an installable archive only with explicit owner approval. */
  readonly packageForInstall: (input: {
    readonly skillId: string;
    readonly explicitApproval: boolean;
  }) => Effect.Effect<PackagedSkillProposalArchive, SkillProposalCaptureError>;
  readonly getStatus: () => Effect.Effect<SkillProposalCaptureBridgeStatus>;
}

function refusalError(reason: SkillProposalRefusalReason): SkillProposalCaptureError {
  switch (reason) {
    case "stable_build":
      return new SkillProposalCaptureError({
        code: "STABLE_REFUSED",
        message: 'Feature "skillProposalCapture" is disabled on Stable (production) builds.',
      });
    case "beta_feature_disabled":
      return new SkillProposalCaptureError({
        code: "BETA_FEATURE_DISABLED",
        message: 'Feature "skillProposalCapture" is disabled by the host pre-release policy.',
      });
    case "not_opted_in":
      return new SkillProposalCaptureError({
        code: "OPT_IN_REQUIRED",
        message: 'Feature "skillProposalCapture" requires explicit optIn: true.',
      });
    default:
      return new SkillProposalCaptureError({
        code: "FEATURE_DISABLED",
        message: 'Feature "skillProposalCapture" is disabled.',
      });
  }
}

/**
 * A bridge that refuses every call. Allocates no caches, starts no timers, and
 * performs no I/O; `observeTurn` answers with a refused plan.
 */
export function makeRefusedSkillProposalCaptureBridge(
  reason: SkillProposalRefusalReason,
): SkillProposalCaptureBridgeShape {
  const refuse = () => Effect.fail(refusalError(reason));
  return {
    enabled: false,
    refusalReason: reason,
    observeTurn: () => Effect.succeed({ kind: "refused", reason }),
    commitReview: refuse,
    stageCandidates: refuse,
    listStaged: refuse,
    discardStaged: refuse,
    packageForInstall: refuse,
    getStatus: () =>
      Effect.succeed({
        enabled: false,
        refusalReason: reason,
        trackedThreads: 0,
        reviewsPlanned: 0,
        proposalsStaged: 0,
      }),
  };
}
