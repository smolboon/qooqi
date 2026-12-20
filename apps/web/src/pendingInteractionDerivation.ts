import {
  ApprovalRequestId,
  type OrchestrationPendingInteraction,
  type OrchestrationThreadActivity,
  type ProviderApprovalDecision,
  type TurnId,
  type UserInputQuestion,
} from "@qooqi/contracts";
import {
  createStalePendingInteractionMatcher,
  isPendingInteractionResponseClaimable,
} from "@qooqi/shared/pendingInteractions";
import {
  approvalRequestKindFromRequestType,
  pendingRequestInstanceKey,
} from "@qooqi/shared/threadSummary";

import { orderedActivities, parseUserInputQuestions } from "./workLog";

export interface PendingApproval {
  requestId: ApprovalRequestId;
  lifecycleGeneration?: string;
  /** Changes only when the durable retryable response attempt changes. */
  responseAttemptKey?: string;
  requestKind: "command" | "file-read" | "file-change" | "permissions" | "tool";
  createdAt: string;
  detail?: string;
  permissionProfile?: Record<string, unknown>;
  sessionApprovalAvailable?: boolean;
  approvalScope?: "computer-task" | "computer-foreground" | "device-task";
  toolName?: string;
  toolParamsDisplay?: ReadonlyArray<PendingToolParamDisplay>;
}

export interface PendingToolParamDisplay {
  name: string;
  value: unknown;
  displayName?: string;
}

export interface PendingUserInput {
  requestId: ApprovalRequestId;
  lifecycleGeneration?: string;
  createdAt: string;
  questions: ReadonlyArray<UserInputQuestion>;
}

type PendingInteractionKind = OrchestrationPendingInteraction["interactionKind"];

export interface PendingInteractionDerivationOptions {
  // Aggregate flags cannot identify a pending request. When detailed
  // settlements are missing, an explicit false clears everything. Undefined
  // trusts only latest-turn requests; true additionally retains the newest
  // unresolved older request so a background prompt can outlive later turns.
  readonly authoritativeHasPending: boolean | undefined;
  readonly latestTurnId: TurnId | undefined;
  // The active composer supplies a wall-clock reference so durable failures
  // and orphaned response claims become actionable under the same atomic
  // reclaim policy enforced by persistence. Historical/sidebar derivations
  // can omit it to remain time-independent.
  readonly responseClaimReferenceAt?: string;
}

interface PendingInteractionReplay<T extends { requestId: ApprovalRequestId }> {
  interactionKind: PendingInteractionKind;
  requestedActivityKind: string;
  resolvedActivityKind: string;
  parseRequested: (input: {
    activity: OrchestrationThreadActivity;
    payload: Record<string, unknown> | null;
    requestId: ApprovalRequestId;
    lifecycleGeneration: string | undefined;
  }) => T | null;
}

function activityPayload(activity: OrchestrationThreadActivity): Record<string, unknown> | null {
  return activity.payload && typeof activity.payload === "object"
    ? (activity.payload as Record<string, unknown>)
    : null;
}

function activityLifecycleGeneration(payload: Record<string, unknown> | null): string | undefined {
  const generation = payload?.lifecycleGeneration;
  return typeof generation === "string" && generation.length > 0 ? generation : undefined;
}

function deletePendingInteraction<T extends { requestId: ApprovalRequestId }>(
  openByInstance: Map<string, T>,
  requestId: ApprovalRequestId,
  lifecycleGeneration: string | undefined,
): void {
  if (lifecycleGeneration !== undefined) {
    openByInstance.delete(pendingRequestInstanceKey(requestId, lifecycleGeneration));
    return;
  }
  for (const [key, pending] of openByInstance) {
    if (pending.requestId === requestId) openByInstance.delete(key);
  }
}

function replacePendingInteraction<T extends { requestId: ApprovalRequestId }>(
  openByInstance: Map<string, T>,
  pending: T,
  lifecycleGeneration: string | undefined,
): void {
  deletePendingInteraction(openByInstance, pending.requestId, undefined);
  openByInstance.set(pendingRequestInstanceKey(pending.requestId, lifecycleGeneration), pending);
}

function collectActionableSettlementKeys(
  settlements: ReadonlyArray<OrchestrationPendingInteraction>,
  interactionKind: PendingInteractionKind,
  responseClaimReferenceAt: string | undefined,
): Set<string> | null {
  let actionableKeys: Set<string> | null = null;
  for (let index = 0; index < settlements.length; index += 1) {
    const settlement = settlements[index]!;
    if (
      settlement.interactionKind === interactionKind &&
      (settlement.status === "pending" ||
        settlement.status === "retryable" ||
        (responseClaimReferenceAt !== undefined &&
          isPendingInteractionResponseClaimable({
            status: settlement.status,
            responseRequestedAt: settlement.responseRequestedAt,
            requestedAt: responseClaimReferenceAt,
          })))
    ) {
      (actionableKeys ??= new Set()).add(
        pendingRequestInstanceKey(
          settlement.requestId,
          settlement.lifecycleGeneration ?? undefined,
        ),
      );
    }
  }
  return actionableKeys;
}

function replayPendingInteractions<
  T extends { requestId: ApprovalRequestId; createdAt: string; lifecycleGeneration?: string },
>(
  activities: ReadonlyArray<OrchestrationThreadActivity>,
  settlements: ReadonlyArray<OrchestrationPendingInteraction> | undefined,
  replay: PendingInteractionReplay<T>,
  options?: PendingInteractionDerivationOptions,
): T[] {
  const isAggregateFallback = settlements === undefined && options !== undefined;
  if (isAggregateFallback && options.authoritativeHasPending === false) {
    return [];
  }
  // When durable settlements are present, any open request not in `actionableKeys` is dropped
  // below; if none are actionable for this kind, we can skip sorting & replaying activities.
  let actionableSettlementKeys: Set<string> | null = null;
  if (settlements !== undefined) {
    actionableSettlementKeys = collectActionableSettlementKeys(
      settlements,
      replay.interactionKind,
      options?.responseClaimReferenceAt,
    );
    if (actionableSettlementKeys === null) {
      return [];
    }
  }
  let hasRequestedActivity = false;
  for (let index = 0; index < activities.length; index += 1) {
    if (activities[index]!.kind === replay.requestedActivityKind) {
      hasRequestedActivity = true;
      break;
    }
  }
  if (!hasRequestedActivity) {
    return [];
  }

  const openByInstance = new Map<string, T>();
  const fallbackLatestTurnId = isAggregateFallback ? options.latestTurnId : undefined;
  const latestTurnRequestedKeys = new Set<string>();
  const replayActivities = activities;

  for (const activity of orderedActivities(replayActivities)) {
    const payload = activityPayload(activity);
    const requestId =
      typeof payload?.requestId === "string"
        ? ApprovalRequestId.makeUnsafe(payload.requestId)
        : null;
    if (!requestId) {
      continue;
    }

    const lifecycleGeneration = activityLifecycleGeneration(payload);
    if (activity.kind === replay.requestedActivityKind) {
      const isLatestTurnRequest =
        fallbackLatestTurnId !== undefined && activity.turnId === fallbackLatestTurnId;
      // While aggregate state is absent, only a request tied to the latest turn
      // is fresh enough to trust. An explicit true is stronger evidence: replay
      // all request lifecycles, then bound the ambiguous result below.
      if (isAggregateFallback && options.authoritativeHasPending !== true && !isLatestTurnRequest) {
        continue;
      }
      const pending = replay.parseRequested({
        activity,
        payload,
        requestId,
        lifecycleGeneration,
      });
      if (pending) {
        replacePendingInteraction(openByInstance, pending, lifecycleGeneration);
        if (isLatestTurnRequest) {
          latestTurnRequestedKeys.add(
            pendingRequestInstanceKey(pending.requestId, lifecycleGeneration),
          );
        }
      }
      continue;
    }

    if (activity.kind === replay.resolvedActivityKind) {
      deletePendingInteraction(openByInstance, requestId, lifecycleGeneration);
      continue;
    }
  }

  // Explicit stale-callback failures are terminal for their request instance.
  // Apply them after replay: their orchestration sequence may be below an older
  // request's runtime sequence, which must not resurrect an invalid callback.
  if (openByInstance.size > 0) {
    const isStale = createStalePendingInteractionMatcher(replayActivities);
    for (const [key, pending] of openByInstance) {
      if (isStale({ ...pending, interactionKind: replay.interactionKind })) {
        openByInstance.delete(key);
      }
    }
  }
  if (actionableSettlementKeys !== null) {
    for (const key of openByInstance.keys()) {
      if (!actionableSettlementKeys.has(key)) {
        openByInstance.delete(key);
      }
    }
  }
  if (isAggregateFallback && options.authoritativeHasPending === true) {
    const actionableLatestTurnKeys = [...openByInstance.keys()].filter((key) =>
      latestTurnRequestedKeys.has(key),
    );
    if (actionableLatestTurnKeys.length > 0) {
      const retainedKeys = new Set(actionableLatestTurnKeys);
      for (const key of openByInstance.keys()) {
        if (!retainedKeys.has(key)) {
          openByInstance.delete(key);
        }
      }
    } else if (openByInstance.size > 1) {
      // A boolean shell cannot express concurrent older interactions. Keep the
      // newest unresolved lifecycle as the safest actionable fallback; current
      // servers provide detailed settlements and preserve all concurrency.
      const newest = [...openByInstance.entries()]
        .toSorted(([, left], [, right]) =>
          left.createdAt === right.createdAt
            ? left.requestId.localeCompare(right.requestId)
            : left.createdAt.localeCompare(right.createdAt),
        )
        .at(-1);
      openByInstance.clear();
      if (newest) {
        openByInstance.set(newest[0], newest[1]);
      }
    }
  }
  return [...openByInstance.values()].toSorted((left, right) =>
    left.createdAt.localeCompare(right.createdAt),
  );
}

/** A pending approval from its `approval.requested` activity, or null for a request kind the
 * client does not know. */
export function parseApprovalRequest({
  activity,
  payload,
  requestId,
  lifecycleGeneration,
}: {
  activity: OrchestrationThreadActivity;
  payload: Record<string, unknown> | null;
  requestId: ApprovalRequestId;
  lifecycleGeneration: string | undefined;
}): PendingApproval | null {
  const requestKind =
    payload?.requestKind === "command" ||
    payload?.requestKind === "file-read" ||
    payload?.requestKind === "file-change" ||
    payload?.requestKind === "permissions" ||
    payload?.requestKind === "tool"
      ? payload.requestKind
      : approvalRequestKindFromRequestType(payload?.requestType);
  if (!requestKind) {
    return null;
  }
  const detail = typeof payload?.detail === "string" ? payload.detail : undefined;
  const permissionProfile =
    payload?.permissionProfile !== null &&
    typeof payload?.permissionProfile === "object" &&
    !Array.isArray(payload.permissionProfile)
      ? (payload.permissionProfile as Record<string, unknown>)
      : undefined;
  const sessionApprovalAvailable =
    typeof payload?.sessionApprovalAvailable === "boolean"
      ? payload.sessionApprovalAvailable
      : undefined;
  const toolName = typeof payload?.toolName === "string" ? payload.toolName : undefined;
  const toolParamsDisplay = parseToolParamsDisplay(payload?.toolParamsDisplay);
  return {
    requestId,
    ...(lifecycleGeneration !== undefined ? { lifecycleGeneration } : {}),
    requestKind,
    createdAt: activity.createdAt,
    ...(detail ? { detail } : {}),
    ...(permissionProfile ? { permissionProfile } : {}),
    ...(sessionApprovalAvailable !== undefined ? { sessionApprovalAvailable } : {}),
    ...(payload?.approvalScope === "computer-task" || payload?.approvalScope === "device-task"
      ? { approvalScope: payload.approvalScope as "computer-task" | "device-task" }
      : payload?.approvalScope === "computer-foreground"
        ? { approvalScope: "computer-foreground" as const }
        : {}),
    ...(toolName ? { toolName } : {}),
    ...(toolParamsDisplay ? { toolParamsDisplay } : {}),
  };
}

export function derivePendingApprovals(
  activities: ReadonlyArray<OrchestrationThreadActivity>,
  settlements?: ReadonlyArray<OrchestrationPendingInteraction>,
  options?: PendingInteractionDerivationOptions,
): PendingApproval[] {
  const approvals = replayPendingInteractions(
    activities,
    settlements,
    {
      interactionKind: "approval",
      requestedActivityKind: "approval.requested",
      resolvedActivityKind: "approval.resolved",
      parseRequested: parseApprovalRequest,
    },
    options,
  );
  if (settlements === undefined || approvals.length === 0) {
    return approvals;
  }

  const retryableAttemptKeys = new Map<string, string>();
  for (const settlement of settlements) {
    if (settlement.interactionKind !== "approval" || settlement.status !== "retryable") {
      continue;
    }
    retryableAttemptKeys.set(
      pendingRequestInstanceKey(settlement.requestId, settlement.lifecycleGeneration ?? undefined),
      JSON.stringify([settlement.responseCommandId, settlement.responseRequestedAt]),
    );
  }

  return approvals.map((approval) => {
    const responseAttemptKey = retryableAttemptKeys.get(
      pendingRequestInstanceKey(approval.requestId, approval.lifecycleGeneration),
    );
    return responseAttemptKey === undefined
      ? approval
      : Object.assign({}, approval, { responseAttemptKey });
  });
}

export interface AnsweredApproval {
  readonly approval: PendingApproval;
  readonly decision: ProviderApprovalDecision;
  /** When the answer was recorded. */
  readonly answeredAt: string;
}

/**
 * Every approval request that got an answer, oldest first: its request (as it was asked) and
 * the decision it was resolved with. A request resolved without a recorded decision (it expired
 * or its session ended) is left out, as is a resolution with no request before it.
 */
export function deriveAnsweredApprovals(
  activities: ReadonlyArray<OrchestrationThreadActivity>,
): AnsweredApproval[] {
  const asked = new Map<string, PendingApproval>();
  const answered: AnsweredApproval[] = [];
  for (const activity of orderedActivities(activities)) {
    if (activity.kind !== "approval.requested" && activity.kind !== "approval.resolved") continue;
    const payload = activityPayload(activity);
    if (typeof payload?.requestId !== "string") continue;
    const requestId = ApprovalRequestId.makeUnsafe(payload.requestId);
    const lifecycleGeneration = activityLifecycleGeneration(payload);
    const key = pendingRequestInstanceKey(requestId, lifecycleGeneration);
    if (activity.kind === "approval.requested") {
      const approval = parseApprovalRequest({ activity, payload, requestId, lifecycleGeneration });
      if (approval) asked.set(key, approval);
      continue;
    }
    const approval = asked.get(key);
    asked.delete(key);
    const decision = payload.decision;
    if (
      approval &&
      (decision === "accept" ||
        decision === "acceptForSession" ||
        decision === "decline" ||
        decision === "cancel")
    ) {
      answered.push({ approval, decision, answeredAt: activity.createdAt });
    }
  }
  return answered;
}

function parseToolParamsDisplay(
  value: unknown,
): ReadonlyArray<PendingToolParamDisplay> | undefined {
  if (!Array.isArray(value)) {
    return undefined;
  }
  const entries = value.flatMap<PendingToolParamDisplay>((entry) => {
    if (!entry || typeof entry !== "object" || Array.isArray(entry)) {
      return [];
    }
    const record = entry as Record<string, unknown>;
    if (typeof record.name !== "string" || !Object.hasOwn(record, "value")) {
      return [];
    }
    const displayName =
      typeof record.displayName === "string"
        ? record.displayName
        : typeof record.display_name === "string"
          ? record.display_name
          : undefined;
    return [
      {
        name: record.name,
        value: record.value,
        ...(displayName ? { displayName } : {}),
      },
    ];
  });
  return entries.length > 0 ? entries : undefined;
}

export function derivePendingUserInputs(
  activities: ReadonlyArray<OrchestrationThreadActivity>,
  settlements?: ReadonlyArray<OrchestrationPendingInteraction>,
  options?: PendingInteractionDerivationOptions,
): PendingUserInput[] {
  return replayPendingInteractions(
    activities,
    settlements,
    {
      interactionKind: "userInput",
      requestedActivityKind: "user-input.requested",
      resolvedActivityKind: "user-input.resolved",
      parseRequested: ({ activity, payload, requestId, lifecycleGeneration }) => {
        const questions = parseUserInputQuestions(payload);
        if (!questions) {
          return null;
        }
        return {
          requestId,
          ...(lifecycleGeneration !== undefined ? { lifecycleGeneration } : {}),
          createdAt: activity.createdAt,
          questions,
        };
      },
    },
    options,
  );
}
