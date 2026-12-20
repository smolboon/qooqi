import type { OrchestrationEvent, OrchestrationReadModel, ThreadId } from "@qooqi/contracts";
import {
  OrchestrationMessage,
  OrchestrationThread,
  ThreadAsyncUserInputAnsweredPayload,
  ThreadClaudeCacheSetPayload,
  type OrchestrationCheckpointSummary,
  type OrchestrationMessageTextSegment,
  type OrchestrationSession,
} from "@qooqi/contracts";
import { clearRemovedAsyncUserInputResponses } from "@qooqi/shared/asyncUserInput";
import { isGroupContainerKind } from "@qooqi/shared/projectContainers";
import { isSidechatThread } from "@qooqi/shared/sidechatThread";
import { pullRequestLinksFromEventPayload } from "@qooqi/shared/threadPullRequestLinks";
import {
  addPinnedMessage,
  removePinnedMessage,
  setPinnedMessageDone,
  setPinnedMessageLabel,
} from "@qooqi/shared/pinnedMessages";
import { Effect, Schema } from "effect";
import { resolveModelSelectionInstanceId } from "@qooqi/shared/providerInstances";

import { toProjectorDecodeError, type OrchestrationProjectorDecodeError } from "./Errors.ts";
import {
  MessageSentPayloadSchema,
  SpaceCreatedPayload,
  SpaceDeletedPayload,
  SpaceMetaUpdatedPayload,
  SpaceOrderUpdatedPayload,
  ProjectCreatedPayload,
  ProjectDeletedPayload,
  ProjectMetaUpdatedPayload,
  ThreadArchivedPayload,
  ThreadActivityAppendedPayload,
  ThreadCreatedPayload,
  ThreadDeletedPayload,
  ThreadInteractionModeSetPayload,
  ThreadMetaUpdatedPayload,
  ThreadPinnedMessageAddedPayload,
  ThreadPinnedMessageDoneSetPayload,
  ThreadPinnedMessageLabelSetPayload,
  ThreadPinnedMessageRemovedPayload,
  ThreadProposedPlanUpsertedPayload,
  ThreadConversationRolledBackPayload,
  ThreadRuntimeModeSetPayload,
  ThreadUnarchivedPayload,
  ThreadRevertedPayload,
  ThreadSessionSetPayload,
  ThreadSidechatActivityRecordedPayload,
  ThreadSidechatExpiredPayload,
  ThreadTurnDiffCompletedPayload,
  ThreadTurnStartRequestedPayload,
} from "./Schemas.ts";
import { resolveStableMessageTurnId } from "./messageTurnId.ts";
import { deriveTurnStopActivity } from "@qooqi/shared/turnStopActivity";
import { maxIso, settleTurnStateFromSession } from "./turnLifecycle.ts";
import {
  canAdoptFirstTurnProvider,
  deriveTurnStartModelSelection,
  deriveTurnStartSession,
} from "./turnStartSession.ts";

type ThreadPatch = Partial<Omit<OrchestrationThread, "id" | "projectId">>;
const MAX_THREAD_MESSAGES = 2_000;
const MAX_THREAD_ACTIVITIES = 500;
const MAX_THREAD_CHECKPOINTS = 500;

function checkpointStatusToLatestTurnState(status: "ready" | "missing" | "error") {
  if (status === "error") return "error" as const;
  if (status === "missing") return "interrupted" as const;
  return "completed" as const;
}

function isTerminalLatestTurn(
  latestTurn: OrchestrationThread["latestTurn"] | null | undefined,
): boolean {
  if (!latestTurn?.completedAt) {
    return false;
  }
  return latestTurn.state === "completed" || latestTurn.state === "error";
}

// Turn lifecycle must settle with the session: once a session leaves "running",
// no provider event will ever mark the turn complete on its own, so a running
// latestTurn is settled here. Checkpoint diff events (thread.turn-diff-completed)
// only enrich the terminal state afterwards — they are not the lifecycle authority.
// A retained activeTurnId blocks settlement (except on error): stop-requested flows
// deliberately emit "interrupted" while keeping the turn active until the provider's
// terminal event decides the real outcome, and a premature settle here could never
// be corrected because settlement only applies to running turns.
function settleLatestTurnForSessionStatus(
  latestTurn: OrchestrationThread["latestTurn"],
  session: Pick<OrchestrationSession, "status" | "activeTurnId" | "updatedAt">,
): OrchestrationThread["latestTurn"] {
  if (latestTurn?.state !== "running") {
    return latestTurn;
  }
  const settledState = settleTurnStateFromSession(session, latestTurn.state);
  if (settledState === null) {
    return latestTurn;
  }
  return {
    ...latestTurn,
    state: settledState,
    completedAt: latestTurn.completedAt ?? session.updatedAt,
  };
}

// Every projected event patches exactly one thread, and streaming assistant
// deltas run this on the dispatch hot path, so patch the single affected slot
// instead of mapping a closure over every thread.
function findThreadIndex(threads: ReadonlyArray<OrchestrationThread>, threadId: ThreadId): number {
  for (let index = 0; index < threads.length; index += 1) {
    if (threads[index]!.id === threadId) {
      return index;
    }
  }
  return -1;
}

function updateThreadAt(
  threads: ReadonlyArray<OrchestrationThread>,
  index: number,
  patch: ThreadPatch,
): OrchestrationThread[] {
  const nextThreads = threads.slice();
  nextThreads[index] = { ...nextThreads[index]!, ...patch };
  return nextThreads;
}

function updateThread(
  threads: ReadonlyArray<OrchestrationThread>,
  threadId: ThreadId,
  patch: ThreadPatch,
): ReadonlyArray<OrchestrationThread> {
  const index = findThreadIndex(threads, threadId);
  if (index === -1) {
    return threads;
  }
  return updateThreadAt(threads, index, patch);
}

function upsertThreadCheckpoint(
  existingCheckpoints: ReadonlyArray<OrchestrationCheckpointSummary>,
  checkpoint: OrchestrationCheckpointSummary,
): OrchestrationCheckpointSummary[] {
  const len = existingCheckpoints.length;
  const next: OrchestrationCheckpointSummary[] = [];
  let inserted = false;
  let prevTurnCount = Number.NEGATIVE_INFINITY;
  let isSorted = true;
  for (let index = 0; index < len; index += 1) {
    const entry = existingCheckpoints[index]!;
    if (entry.turnId === checkpoint.turnId) {
      continue;
    }
    if (entry.checkpointTurnCount < prevTurnCount) {
      isSorted = false;
    }
    prevTurnCount = entry.checkpointTurnCount;
    if (!inserted && entry.checkpointTurnCount > checkpoint.checkpointTurnCount) {
      next.push(checkpoint);
      inserted = true;
    }
    next.push(entry);
  }
  if (!inserted) {
    next.push(checkpoint);
  }
  if (!isSorted) {
    const unsorted: OrchestrationCheckpointSummary[] = [];
    for (let index = 0; index < len; index += 1) {
      const entry = existingCheckpoints[index]!;
      if (entry.turnId !== checkpoint.turnId) {
        unsorted.push(entry);
      }
    }
    unsorted.push(checkpoint);
    unsorted.sort((left, right) => left.checkpointTurnCount - right.checkpointTurnCount);
    return unsorted.length > MAX_THREAD_CHECKPOINTS
      ? unsorted.slice(-MAX_THREAD_CHECKPOINTS)
      : unsorted;
  }
  return next.length > MAX_THREAD_CHECKPOINTS ? next.slice(-MAX_THREAD_CHECKPOINTS) : next;
}

function isAlreadyTrimmedNonEmptyString(value: unknown): value is string {
  if (typeof value !== "string" || value.length === 0) {
    return false;
  }
  const first = value.charCodeAt(0);
  const last = value.charCodeAt(value.length - 1);
  if (first > 0x20 && first < 0x7f && last > 0x20 && last < 0x7f) {
    return true;
  }
  return value.trim() === value;
}

function isFastThreadActivityAppendedPayload(rawPayload: unknown): rawPayload is {
  readonly threadId: ThreadId;
  readonly activity: OrchestrationThread["activities"][number];
} {
  if (rawPayload === null || typeof rawPayload !== "object" || Array.isArray(rawPayload)) {
    return false;
  }
  const record = rawPayload as Record<string, unknown>;
  if (!isAlreadyTrimmedNonEmptyString(record.threadId)) {
    return false;
  }
  const activity = record.activity as Record<string, unknown> | null | undefined;
  if (
    activity === null ||
    activity === undefined ||
    typeof activity !== "object" ||
    Array.isArray(activity) ||
    Object.getPrototypeOf(activity) !== Object.prototype
  ) {
    return false;
  }
  const { createdAt, id, kind, payload, sequence, sequenceSource, summary, tone, turnId } =
    activity;
  if (
    typeof createdAt !== "string" ||
    !isAlreadyTrimmedNonEmptyString(id) ||
    !isAlreadyTrimmedNonEmptyString(kind) ||
    !isAlreadyTrimmedNonEmptyString(summary) ||
    (tone !== "info" && tone !== "tool" && tone !== "approval" && tone !== "error") ||
    !(
      payload === null ||
      typeof payload === "string" ||
      typeof payload === "boolean" ||
      (typeof payload === "number" && Number.isFinite(payload)) ||
      typeof payload === "object"
    ) ||
    (turnId !== null && !isAlreadyTrimmedNonEmptyString(turnId)) ||
    (sequence !== undefined &&
      (typeof sequence !== "number" || !Number.isInteger(sequence) || sequence < 0)) ||
    (sequenceSource !== undefined && sequenceSource !== "orchestration")
  ) {
    return false;
  }
  // Ensure no unknown or explicit-undefined keys exist that Schema.Struct would strip.
  const expectedKeys =
    7 + (sequence !== undefined ? 1 : 0) + (sequenceSource !== undefined ? 1 : 0);
  let keyCount = 0;
  for (const key in activity) {
    if (Object.prototype.hasOwnProperty.call(activity, key)) {
      keyCount += 1;
    }
  }
  return keyCount === expectedKeys;
}

interface ProjectedProviderSessionBinding {
  readonly status: OrchestrationSession["status"];
  readonly providerName: string | null;
  readonly providerInstanceId?: string | null | undefined;
}

export function canProjectTurnModelSelectionForSession(
  session: ProjectedProviderSessionBinding | null | undefined,
  requestedInstanceId: string,
): boolean {
  if (!session || session.status === "stopped" || session.status === "error") {
    return true;
  }
  const boundInstanceId = session.providerInstanceId ?? session.providerName;
  return !boundInstanceId || requestedInstanceId === boundInstanceId;
}

function canProjectTurnModelSelection(
  thread: OrchestrationThread,
  modelSelection: OrchestrationThread["modelSelection"] | undefined,
): boolean {
  if (modelSelection === undefined) {
    return false;
  }
  return canProjectTurnModelSelectionForSession(
    thread.session,
    resolveModelSelectionInstanceId(modelSelection),
  );
}

// Message ids are unique within a thread and streamed deltas land on the newest
// message, so searching backwards finds the target in one step instead of
// scanning the whole (capped at MAX_THREAD_MESSAGES) transcript.
function findMessageIndexFromEnd(
  messages: ReadonlyArray<OrchestrationMessage>,
  messageId: string,
): number {
  for (let index = messages.length - 1; index >= 0; index -= 1) {
    if (messages[index]!.id === messageId) {
      return index;
    }
  }
  return -1;
}

const cachedSyncDecoders = new WeakMap<object, (value: unknown) => unknown>();

function getSyncDecoder<A>(schema: Schema.Schema<A>): (value: unknown) => A {
  let decoder = cachedSyncDecoders.get(schema as object);
  if (decoder === undefined) {
    decoder = Schema.decodeUnknownSync(schema as Schema.Decoder<A, never>);
    cachedSyncDecoders.set(schema as object, decoder);
  }
  return decoder as (value: unknown) => A;
}

function decodeForEvent<A>(
  schema: Schema.Schema<A>,
  value: unknown,
  eventType: OrchestrationEvent["type"],
  field: string,
): Effect.Effect<A, OrchestrationProjectorDecodeError> {
  return Effect.try({
    try: () => getSyncDecoder(schema)(value),
    catch: (error) => toProjectorDecodeError(`${eventType}:${field}`)(error as Schema.SchemaError),
  });
}

function retainThreadMessagesAfterRevert(
  messages: ReadonlyArray<OrchestrationMessage>,
  retainedTurnIds: ReadonlySet<string>,
  turnCount: number,
): ReadonlyArray<OrchestrationMessage> {
  const retainedMessageIds = new Set<string>();
  for (const message of messages) {
    if (message.role === "system") {
      retainedMessageIds.add(message.id);
      continue;
    }
    if (message.turnId !== null && retainedTurnIds.has(message.turnId)) {
      retainedMessageIds.add(message.id);
    }
  }

  let retainedUserCount = 0;
  let retainedAssistantCount = 0;
  for (const message of messages) {
    if (!retainedMessageIds.has(message.id)) {
      continue;
    }
    if (message.role === "user") {
      retainedUserCount += 1;
    } else if (message.role === "assistant") {
      retainedAssistantCount += 1;
    }
  }

  let missingUserCount = Math.max(0, turnCount - retainedUserCount);
  let missingAssistantCount = Math.max(0, turnCount - retainedAssistantCount);
  if (missingUserCount > 0 || missingAssistantCount > 0) {
    for (const message of messages) {
      if (missingUserCount === 0 && missingAssistantCount === 0) {
        break;
      }
      if (
        retainedMessageIds.has(message.id) ||
        (message.turnId !== null && !retainedTurnIds.has(message.turnId))
      ) {
        continue;
      }
      if (message.role === "user" && missingUserCount > 0) {
        retainedMessageIds.add(message.id);
        missingUserCount -= 1;
      } else if (message.role === "assistant" && missingAssistantCount > 0) {
        retainedMessageIds.add(message.id);
        missingAssistantCount -= 1;
      }
    }
  }

  return messages.filter((message) => retainedMessageIds.has(message.id));
}

function retainThreadActivitiesAfterRevert(
  activities: ReadonlyArray<OrchestrationThread["activities"][number]>,
  retainedTurnIds: ReadonlySet<string>,
): ReadonlyArray<OrchestrationThread["activities"][number]> {
  return activities.filter(
    (activity) => activity.turnId === null || retainedTurnIds.has(activity.turnId),
  );
}

function retainThreadProposedPlansAfterRevert(
  proposedPlans: ReadonlyArray<OrchestrationThread["proposedPlans"][number]>,
  retainedTurnIds: ReadonlySet<string>,
): ReadonlyArray<OrchestrationThread["proposedPlans"][number]> {
  return proposedPlans.filter(
    (proposedPlan) => proposedPlan.turnId === null || retainedTurnIds.has(proposedPlan.turnId),
  );
}

function rollbackThreadMessagesFromMessage(
  messages: ReadonlyArray<OrchestrationMessage>,
  messageId: string,
): {
  readonly messages: ReadonlyArray<OrchestrationMessage>;
  readonly removedTurnIds: ReadonlySet<string>;
} {
  const targetIndex = messages.findIndex((message) => message.id === messageId);
  if (targetIndex < 0) {
    return { messages, removedTurnIds: new Set() };
  }

  const removedMessages = messages.slice(targetIndex);
  return {
    messages: messages.slice(0, targetIndex),
    removedTurnIds: new Set(
      removedMessages.flatMap((message) => (message.turnId === null ? [] : [message.turnId])),
    ),
  };
}

function compareThreadActivities(
  left: OrchestrationThread["activities"][number],
  right: OrchestrationThread["activities"][number],
): number {
  if (left.sequence !== undefined && right.sequence !== undefined) {
    if (left.sequence !== right.sequence) {
      return left.sequence - right.sequence;
    }
  } else if (left.sequence !== undefined) {
    return 1;
  } else if (right.sequence !== undefined) {
    return -1;
  }

  if (left.createdAt !== right.createdAt) {
    const byCreatedAt = left.createdAt.localeCompare(right.createdAt);
    if (byCreatedAt !== 0) {
      return byCreatedAt;
    }
  }
  return left.id === right.id ? 0 : left.id.localeCompare(right.id);
}

function findActivityIndexFromEnd(
  activities: ReadonlyArray<OrchestrationThread["activities"][number]>,
  activityId: string,
): number {
  for (let index = activities.length - 1; index >= 0; index -= 1) {
    if (activities[index]!.id === activityId) {
      return index;
    }
  }
  return -1;
}

function upsertThreadActivity(
  activities: ReadonlyArray<OrchestrationThread["activities"][number]>,
  activity: OrchestrationThread["activities"][number],
): ReadonlyArray<OrchestrationThread["activities"][number]> {
  const length = activities.length;
  const existingIndex = findActivityIndexFromEnd(activities, activity.id);
  if (existingIndex >= 0 && compareThreadActivities(activities[existingIndex]!, activity) === 0) {
    if (length <= MAX_THREAD_ACTIVITIES) {
      const next = activities.slice();
      next[existingIndex] = activity;
      return next;
    }
    const start = length - MAX_THREAD_ACTIVITIES;
    const next = activities.slice(start);
    if (existingIndex >= start) {
      next[existingIndex - start] = activity;
    }
    return next;
  }

  if (existingIndex < 0) {
    if (length === 0 || compareThreadActivities(activities[length - 1]!, activity) <= 0) {
      if (length < MAX_THREAD_ACTIVITIES) {
        const next = activities.slice();
        next.push(activity);
        return next;
      }
      // Shift window in a single copy without creating an oversized temporary array.
      const next = activities.slice(length - MAX_THREAD_ACTIVITIES + 1);
      next.push(activity);
      return next;
    }

    let low = 0;
    let high = length;
    while (low < high) {
      const middle = (low + high) >>> 1;
      if (compareThreadActivities(activities[middle]!, activity) <= 0) {
        low = middle + 1;
      } else {
        high = middle;
      }
    }
    const combinedLength = length + 1;
    if (combinedLength <= MAX_THREAD_ACTIVITIES) {
      const next = activities.slice(0, low);
      next.push(activity);
      for (let index = low; index < length; index += 1) {
        next.push(activities[index]!);
      }
      return next;
    }
    const next = [...activities.slice(0, low), activity, ...activities.slice(low)];
    return next.slice(-MAX_THREAD_ACTIVITIES);
  }

  const withoutExisting = [
    ...activities.slice(0, existingIndex),
    ...activities.slice(existingIndex + 1),
  ];
  const last = withoutExisting.at(-1);
  if (!last || compareThreadActivities(last, activity) <= 0) {
    return [...withoutExisting, activity].slice(-MAX_THREAD_ACTIVITIES);
  }

  let low = 0;
  let high = withoutExisting.length;
  while (low < high) {
    const middle = (low + high) >>> 1;
    if (compareThreadActivities(withoutExisting[middle]!, activity) <= 0) {
      low = middle + 1;
    } else {
      high = middle;
    }
  }
  return [...withoutExisting.slice(0, low), activity, ...withoutExisting.slice(low)].slice(
    -MAX_THREAD_ACTIVITIES,
  );
}

export function createEmptyReadModel(nowIso: string): OrchestrationReadModel {
  return {
    snapshotSequence: 0,
    spaces: [],
    projects: [],
    threads: [],
    updatedAt: nowIso,
  };
}

/**
 * Mirrors the SQLite message_text_segments projection in the in-memory read
 * model: streamed assistant deltas accumulate into the current segment, a
 * row-making provider event between deltas starts a new segment at its own
 * time (segmentStartedAt), and completion keeps the boundaries when the
 * collated segment text matches the final text. Single-segment messages and
 * edits/rewrites/imports need no side table metadata and drop the segments.
 */
function deriveNextMessageTextSegments(
  previous: ReadonlyArray<OrchestrationMessageTextSegment> | undefined,
  text: string,
  streaming: boolean,
  segmentStartedAt: string | undefined,
  sequence: number,
  createdAt: string,
  updatedAt: string,
): ReadonlyArray<OrchestrationMessageTextSegment> | undefined {
  if (streaming) {
    if (segmentStartedAt) {
      const nextSegment: OrchestrationMessageTextSegment = {
        sequence,
        startedAt: segmentStartedAt,
        endedAt: updatedAt,
        text,
      };
      if (!previous || previous.length === 0) {
        return [nextSegment];
      }
      const next = previous.slice();
      next.push(nextSegment);
      return next;
    }
    if (previous && previous.length > 0) {
      const tailIndex = previous.length - 1;
      const tail = previous[tailIndex]!;
      const updatedTail: OrchestrationMessageTextSegment = {
        sequence: tail.sequence,
        startedAt: tail.startedAt,
        endedAt: updatedAt,
        text: `${tail.text}${text}`,
      };
      if (tailIndex === 0) {
        return [updatedTail];
      }
      const next = previous.slice();
      next[tailIndex] = updatedTail;
      return next;
    }
    return [
      {
        sequence,
        startedAt: createdAt,
        endedAt: updatedAt,
        text,
      },
    ];
  }

  // Completion / edit / rewrite / import.
  if (previous && previous.length > 1) {
    let collatedSegmentText = "";
    for (let index = 0; index < previous.length; index += 1) {
      collatedSegmentText += previous[index]!.text;
    }
    if (collatedSegmentText === text || text.length === 0) {
      const tailIndex = previous.length - 1;
      const tail = previous[tailIndex]!;
      const next = previous.slice();
      next[tailIndex] = { ...tail, endedAt: updatedAt };
      return next;
    }
  }
  return undefined;
}

/** PR links written by a `thread.meta-updated` payload; legacy payloads carry only `lastKnownPr`. */
function pullRequestLinksPatch(payload: {
  readonly pullRequests?: Parameters<typeof pullRequestLinksFromEventPayload>[0]["pullRequests"];
  readonly lastKnownPr?: Parameters<typeof pullRequestLinksFromEventPayload>[0]["lastKnownPr"];
  readonly updatedAt: string;
}) {
  const pullRequests = pullRequestLinksFromEventPayload(payload, payload.updatedAt);
  return pullRequests === undefined ? {} : { pullRequests };
}

export function projectEvent(
  model: OrchestrationReadModel,
  event: OrchestrationEvent,
): Effect.Effect<OrchestrationReadModel, OrchestrationProjectorDecodeError> {
  const nextBase: OrchestrationReadModel = {
    ...model,
    snapshotSequence: event.sequence,
    updatedAt: event.occurredAt,
  };

  switch (event.type) {
    case "space.created":
      return decodeForEvent(SpaceCreatedPayload, event.payload, event.type, "payload").pipe(
        Effect.map((payload) => {
          const existing = nextBase.spaces.find((entry) => entry.id === payload.spaceId);
          const nextSpace = {
            id: payload.spaceId,
            name: payload.name,
            icon: payload.icon,
            sortOrder: payload.sortOrder,
            createdAt: payload.createdAt,
            updatedAt: payload.updatedAt,
            deletedAt: null,
          };
          return {
            ...nextBase,
            spaces: existing
              ? nextBase.spaces.map((entry) => (entry.id === payload.spaceId ? nextSpace : entry))
              : [...nextBase.spaces, nextSpace],
          };
        }),
      );

    case "space.meta-updated":
      return decodeForEvent(SpaceMetaUpdatedPayload, event.payload, event.type, "payload").pipe(
        Effect.map((payload) => ({
          ...nextBase,
          spaces: nextBase.spaces.map((space) =>
            space.id === payload.spaceId
              ? {
                  ...space,
                  ...(payload.name !== undefined ? { name: payload.name } : {}),
                  ...(payload.icon !== undefined ? { icon: payload.icon } : {}),
                  updatedAt: payload.updatedAt,
                }
              : space,
          ),
        })),
      );

    case "space.order-updated":
      return decodeForEvent(SpaceOrderUpdatedPayload, event.payload, event.type, "payload").pipe(
        Effect.map((payload) => {
          const orderBySpaceId = new Map(
            payload.orderedSpaceIds.map((spaceId, index) => [spaceId, index] as const),
          );
          return {
            ...nextBase,
            spaces: nextBase.spaces.map((space) => {
              const sortOrder = orderBySpaceId.get(space.id);
              // A listed space whose position did not move is not a change; skipping it keeps
              // this read model, the SQL projection, and the client store byte-identical.
              return sortOrder === undefined || sortOrder === space.sortOrder
                ? space
                : { ...space, sortOrder, updatedAt: payload.updatedAt };
            }),
          };
        }),
      );

    case "space.deleted":
      return decodeForEvent(SpaceDeletedPayload, event.payload, event.type, "payload").pipe(
        Effect.map((payload) => ({
          ...nextBase,
          spaces: nextBase.spaces.map((space) =>
            space.id === payload.spaceId
              ? { ...space, deletedAt: payload.deletedAt, updatedAt: payload.deletedAt }
              : space,
          ),
          projects: nextBase.projects.map((project) =>
            project.spaceId === payload.spaceId
              ? {
                  ...project,
                  spaceId: null,
                  updatedAt:
                    project.updatedAt > payload.deletedAt ? project.updatedAt : payload.deletedAt,
                }
              : project,
          ),
        })),
      );

    case "project.created":
      return decodeForEvent(ProjectCreatedPayload, event.payload, event.type, "payload").pipe(
        Effect.map((payload) => {
          const existing = nextBase.projects.find((entry) => entry.id === payload.projectId);
          const nextProject = {
            id: payload.projectId,
            kind: payload.kind,
            title: payload.title,
            workspaceRoot: payload.workspaceRoot,
            defaultModelSelection: payload.defaultModelSelection,
            scripts: payload.scripts,
            isPinned: payload.isPinned ?? false,
            spaceId: payload.spaceId ?? null,
            additionalFolders: payload.additionalFolders ?? [],
            createdAt: payload.createdAt,
            updatedAt: payload.updatedAt,
            deletedAt: null,
          };

          return {
            ...nextBase,
            projects: existing
              ? nextBase.projects.map((entry) =>
                  entry.id === payload.projectId ? nextProject : entry,
                )
              : [...nextBase.projects, nextProject],
          };
        }),
      );

    case "project.meta-updated":
      return decodeForEvent(ProjectMetaUpdatedPayload, event.payload, event.type, "payload").pipe(
        Effect.map((payload) => ({
          ...nextBase,
          projects: nextBase.projects.map((project) =>
            project.id === payload.projectId
              ? {
                  ...project,
                  ...(payload.kind !== undefined ? { kind: payload.kind } : {}),
                  ...(payload.title !== undefined ? { title: payload.title } : {}),
                  ...(payload.workspaceRoot !== undefined
                    ? { workspaceRoot: payload.workspaceRoot }
                    : {}),
                  ...(payload.defaultModelSelection !== undefined
                    ? { defaultModelSelection: payload.defaultModelSelection }
                    : {}),
                  ...(payload.scripts !== undefined ? { scripts: payload.scripts } : {}),
                  ...(payload.isPinned !== undefined ? { isPinned: payload.isPinned } : {}),
                  ...(payload.spaceId !== undefined ? { spaceId: payload.spaceId } : {}),
                  ...(payload.additionalFolders !== undefined
                    ? { additionalFolders: payload.additionalFolders }
                    : {}),
                  updatedAt: payload.updatedAt,
                }
              : project,
          ),
        })),
      );

    case "project.deleted":
      return decodeForEvent(ProjectDeletedPayload, event.payload, event.type, "payload").pipe(
        Effect.map((payload) => ({
          ...nextBase,
          projects: nextBase.projects.map((project) =>
            project.id === payload.projectId
              ? {
                  ...project,
                  deletedAt: payload.deletedAt,
                  usageLimitRecovery: null,
                  usageLimitRecoverySource: null,
                  updatedAt: payload.deletedAt,
                }
              : project,
          ),
        })),
      );

    case "thread.created":
      return Effect.gen(function* () {
        const payload = yield* decodeForEvent(
          ThreadCreatedPayload,
          event.payload,
          event.type,
          "payload",
        );
        const isStudio = isGroupContainerKind(
          nextBase.projects.find((project) => project.id === payload.projectId)?.kind,
        );
        const thread: OrchestrationThread = yield* decodeForEvent(
          OrchestrationThread,
          {
            id: payload.threadId,
            projectId: payload.projectId,
            title: payload.title,
            modelSelection: payload.modelSelection,
            runtimeMode: payload.runtimeMode,
            interactionMode: payload.interactionMode,
            envMode: isStudio ? "local" : payload.envMode,
            branch: isStudio ? null : payload.branch,
            worktreePath: isStudio ? null : payload.worktreePath,
            workingDirectory: isStudio
              ? (payload.workingDirectory ?? payload.worktreePath)
              : payload.workingDirectory,
            associatedWorktreePath: isStudio ? null : payload.associatedWorktreePath,
            associatedWorktreeBranch: isStudio ? null : payload.associatedWorktreeBranch,
            associatedWorktreeRef: isStudio ? null : payload.associatedWorktreeRef,
            createBranchFlowCompleted: isStudio ? false : payload.createBranchFlowCompleted,
            isPinned: payload.isPinned,
            parentThreadId: payload.parentThreadId,
            creationSource: payload.creationSource ?? null,
            sourceThreadId: payload.sourceThreadId ?? null,
            sourceTurnId: payload.sourceTurnId ?? null,
            gatewayOperationId: payload.gatewayOperationId ?? null,
            gatewayOperationIndex: payload.gatewayOperationIndex ?? null,
            subagentAgentId: payload.subagentAgentId,
            subagentNickname: payload.subagentNickname,
            subagentRole: payload.subagentRole,
            forkSourceThreadId: payload.forkSourceThreadId,
            ...(payload.forkSourceMessageId
              ? { forkSourceMessageId: payload.forkSourceMessageId }
              : {}),
            sidechatSourceThreadId: payload.sidechatSourceThreadId,
            sidechatContext: payload.sidechatContext,
            sidechatLastActivityAt: payload.sidechatLastActivityAt,
            sidechatExpiredAt: payload.sidechatExpiredAt,
            lastKnownPr: payload.lastKnownPr ?? null,
            pullRequests: pullRequestLinksFromEventPayload(payload, payload.createdAt) ?? [],
            latestTurn: null,
            createdAt: payload.createdAt,
            updatedAt: payload.updatedAt,
            archivedAt: null,
            settledAt: null,
            snoozedUntil: null,
            snoozeReminderAt: null,
            deletedAt: null,
            handoff: payload.handoff,
            messages: [],
            activities: [],
            checkpoints: [],
            session: null,
          },
          event.type,
          "thread",
        );
        const existing = nextBase.threads.find((entry) => entry.id === thread.id);
        return {
          ...nextBase,
          threads: existing
            ? nextBase.threads.map((entry) => (entry.id === thread.id ? thread : entry))
            : [...nextBase.threads, thread],
        };
      });

    case "thread.sidechat-activity-recorded":
      return decodeForEvent(
        ThreadSidechatActivityRecordedPayload,
        event.payload,
        event.type,
        "payload",
      ).pipe(
        Effect.map((payload) => ({
          ...nextBase,
          threads: updateThread(nextBase.threads, payload.threadId, {
            sidechatLastActivityAt: payload.lastActivityAt,
            updatedAt: payload.lastActivityAt,
          }),
        })),
      );

    case "thread.sidechat-expired":
      return decodeForEvent(
        ThreadSidechatExpiredPayload,
        event.payload,
        event.type,
        "payload",
      ).pipe(
        Effect.map((payload) => ({
          ...nextBase,
          threads: updateThread(nextBase.threads, payload.threadId, {
            sidechatExpiredAt: payload.expiredAt,
            updatedAt: payload.expiredAt,
          }),
        })),
      );

    case "thread.deleted":
      return decodeForEvent(ThreadDeletedPayload, event.payload, event.type, "payload").pipe(
        Effect.map((payload) => ({
          ...nextBase,
          threads: updateThread(nextBase.threads, payload.threadId, {
            deletedAt: payload.deletedAt,
            usageLimitRecovery: null,
            usageLimitRecoverySource: null,
            snoozedUntil: null,
            snoozeReminderAt: null,
            updatedAt: payload.deletedAt,
          }),
        })),
      );

    case "thread.archived":
      return decodeForEvent(ThreadArchivedPayload, event.payload, event.type, "payload").pipe(
        Effect.map((payload) => {
          const archivedAt = payload.archivedAt ?? payload.updatedAt ?? event.occurredAt;
          return {
            ...nextBase,
            threads: updateThread(nextBase.threads, payload.threadId, {
              archivedAt,
              usageLimitRecovery: null,
              usageLimitRecoverySource: null,
              snoozedUntil: null,
              snoozeReminderAt: null,
              updatedAt: payload.updatedAt ?? archivedAt,
            }),
          };
        }),
      );

    case "thread.unarchived":
      return decodeForEvent(ThreadUnarchivedPayload, event.payload, event.type, "payload").pipe(
        Effect.map((payload) => {
          const updatedAt = payload.updatedAt ?? payload.unarchivedAt ?? event.occurredAt;
          return {
            ...nextBase,
            threads: updateThread(nextBase.threads, payload.threadId, {
              archivedAt: null,
              updatedAt,
            }),
          };
        }),
      );

    case "thread.meta-updated":
      return decodeForEvent(ThreadMetaUpdatedPayload, event.payload, event.type, "payload").pipe(
        Effect.map((payload) => {
          const existingThread =
            nextBase.threads.find((thread) => thread.id === payload.threadId) ?? null;
          const isStudio = isGroupContainerKind(
            nextBase.projects.find((project) => project.id === existingThread?.projectId)?.kind,
          );
          const nextCreateBranchFlowCompleted =
            payload.createBranchFlowCompleted !== undefined
              ? payload.createBranchFlowCompleted
              : payload.branch !== undefined &&
                  existingThread !== null &&
                  payload.branch !== existingThread.branch
                ? false
                : undefined;
          return {
            ...nextBase,
            threads: updateThread(nextBase.threads, payload.threadId, {
              ...(payload.title !== undefined ? { title: payload.title } : {}),
              ...(payload.modelSelection !== undefined
                ? { modelSelection: payload.modelSelection }
                : {}),
              ...(isStudio
                ? {
                    envMode: "local" as const,
                    branch: null,
                    worktreePath: null,
                    workingDirectory:
                      payload.workingDirectory !== undefined
                        ? payload.workingDirectory
                        : payload.worktreePath !== undefined
                          ? payload.worktreePath
                          : (existingThread?.workingDirectory ??
                            existingThread?.worktreePath ??
                            null),
                  }
                : {
                    ...(payload.envMode !== undefined ? { envMode: payload.envMode } : {}),
                    ...(payload.branch !== undefined ? { branch: payload.branch } : {}),
                    ...(payload.worktreePath !== undefined
                      ? { worktreePath: payload.worktreePath }
                      : {}),
                    ...(payload.workingDirectory !== undefined
                      ? { workingDirectory: payload.workingDirectory }
                      : {}),
                  }),
              ...(payload.associatedWorktreePath !== undefined
                ? { associatedWorktreePath: payload.associatedWorktreePath }
                : {}),
              ...(payload.associatedWorktreeBranch !== undefined
                ? { associatedWorktreeBranch: payload.associatedWorktreeBranch }
                : {}),
              ...(payload.associatedWorktreeRef !== undefined
                ? { associatedWorktreeRef: payload.associatedWorktreeRef }
                : {}),
              ...(nextCreateBranchFlowCompleted !== undefined
                ? { createBranchFlowCompleted: nextCreateBranchFlowCompleted }
                : {}),
              ...(isStudio
                ? {
                    associatedWorktreePath: null,
                    associatedWorktreeBranch: null,
                    associatedWorktreeRef: null,
                    createBranchFlowCompleted: false,
                  }
                : {}),
              ...(payload.isPinned !== undefined ? { isPinned: payload.isPinned } : {}),
              ...(payload.settledAt !== undefined ? { settledAt: payload.settledAt } : {}),
              ...(payload.usageLimitRecoverySource !== undefined
                ? { usageLimitRecoverySource: payload.usageLimitRecoverySource }
                : {}),
              ...(payload.usageLimitRecovery !== undefined
                ? { usageLimitRecovery: payload.usageLimitRecovery }
                : {}),
              ...(payload.usageLimitRecoveryCancelledAt !== undefined
                ? { usageLimitRecoveryCancelledAt: payload.usageLimitRecoveryCancelledAt }
                : {}),
              ...(payload.usageLimitRecoveryCancelledTurnId !== undefined
                ? { usageLimitRecoveryCancelledTurnId: payload.usageLimitRecoveryCancelledTurnId }
                : {}),
              ...(payload.usageLimitRecoveryLastResetAt !== undefined
                ? { usageLimitRecoveryLastResetAt: payload.usageLimitRecoveryLastResetAt }
                : {}),
              ...(payload.snoozedUntil !== undefined ? { snoozedUntil: payload.snoozedUntil } : {}),
              ...(payload.snoozeReminderAt !== undefined
                ? { snoozeReminderAt: payload.snoozeReminderAt }
                : {}),
              ...(payload.parentThreadId !== undefined
                ? { parentThreadId: payload.parentThreadId }
                : {}),
              ...(payload.subagentAgentId !== undefined
                ? { subagentAgentId: payload.subagentAgentId }
                : {}),
              ...(payload.subagentNickname !== undefined
                ? { subagentNickname: payload.subagentNickname }
                : {}),
              ...(payload.subagentRole !== undefined ? { subagentRole: payload.subagentRole } : {}),
              ...(payload.lastKnownPr !== undefined ? { lastKnownPr: payload.lastKnownPr } : {}),
              ...pullRequestLinksPatch(payload),
              ...(payload.handoff !== undefined ? { handoff: payload.handoff } : {}),
              ...(payload.pinnedMessages !== undefined
                ? { pinnedMessages: payload.pinnedMessages }
                : {}),

              ...(payload.notes !== undefined ? { notes: payload.notes } : {}),
              ...(payload.goal !== undefined ? { goal: payload.goal } : {}),
              ...(payload.goalStartedAt !== undefined
                ? { goalStartedAt: payload.goalStartedAt }
                : {}),
              ...(payload.goalPausedAt !== undefined ? { goalPausedAt: payload.goalPausedAt } : {}),
              ...(payload.goalAchievements !== undefined
                ? { goalAchievements: payload.goalAchievements }
                : {}),
              updatedAt: payload.updatedAt,
            }),
          };
        }),
      );

    case "thread.pinned-message-added":
      return decodeForEvent(
        ThreadPinnedMessageAddedPayload,
        event.payload,
        event.type,
        "payload",
      ).pipe(
        Effect.map((payload) => {
          const existingThread =
            nextBase.threads.find((thread) => thread.id === payload.threadId) ?? null;
          return {
            ...nextBase,
            threads: updateThread(nextBase.threads, payload.threadId, {
              pinnedMessages: addPinnedMessage(existingThread?.pinnedMessages, payload.pin),
              updatedAt: payload.updatedAt,
            }),
          };
        }),
      );

    case "thread.pinned-message-removed":
      return decodeForEvent(
        ThreadPinnedMessageRemovedPayload,
        event.payload,
        event.type,
        "payload",
      ).pipe(
        Effect.map((payload) => {
          const existingThread =
            nextBase.threads.find((thread) => thread.id === payload.threadId) ?? null;
          return {
            ...nextBase,
            threads: updateThread(nextBase.threads, payload.threadId, {
              pinnedMessages: removePinnedMessage(
                existingThread?.pinnedMessages,
                payload.messageId,
              ),
              updatedAt: payload.updatedAt,
            }),
          };
        }),
      );

    case "thread.pinned-message-done-set":
      return decodeForEvent(
        ThreadPinnedMessageDoneSetPayload,
        event.payload,
        event.type,
        "payload",
      ).pipe(
        Effect.map((payload) => {
          const existingThread =
            nextBase.threads.find((thread) => thread.id === payload.threadId) ?? null;
          return {
            ...nextBase,
            threads: updateThread(nextBase.threads, payload.threadId, {
              pinnedMessages: setPinnedMessageDone(
                existingThread?.pinnedMessages,
                payload.messageId,
                payload.done,
              ),
              updatedAt: payload.updatedAt,
            }),
          };
        }),
      );

    case "thread.pinned-message-label-set":
      return decodeForEvent(
        ThreadPinnedMessageLabelSetPayload,
        event.payload,
        event.type,
        "payload",
      ).pipe(
        Effect.map((payload) => {
          const existingThread =
            nextBase.threads.find((thread) => thread.id === payload.threadId) ?? null;
          return {
            ...nextBase,
            threads: updateThread(nextBase.threads, payload.threadId, {
              pinnedMessages: setPinnedMessageLabel(
                existingThread?.pinnedMessages,
                payload.messageId,
                payload.label,
              ),
              updatedAt: payload.updatedAt,
            }),
          };
        }),
      );

    case "thread.runtime-mode-set":
      return decodeForEvent(ThreadRuntimeModeSetPayload, event.payload, event.type, "payload").pipe(
        Effect.map((payload) => ({
          ...nextBase,
          threads: updateThread(nextBase.threads, payload.threadId, {
            runtimeMode: payload.runtimeMode,
            updatedAt: payload.updatedAt,
          }),
        })),
      );

    case "thread.interaction-mode-set":
      return decodeForEvent(
        ThreadInteractionModeSetPayload,
        event.payload,
        event.type,
        "payload",
      ).pipe(
        Effect.map((payload) => ({
          ...nextBase,
          threads: updateThread(nextBase.threads, payload.threadId, {
            interactionMode: payload.interactionMode,
            updatedAt: payload.updatedAt,
          }),
        })),
      );

    case "thread.claude-cache-set":
      return decodeForEvent(ThreadClaudeCacheSetPayload, event.payload, event.type, "payload").pipe(
        Effect.map((payload) => ({
          ...nextBase,
          threads: updateThread(nextBase.threads, payload.threadId, {
            claudeCacheReview: payload.review,
            updatedAt: payload.updatedAt,
          }),
        })),
      );

    case "thread.turn-start-requested":
      return decodeForEvent(
        ThreadTurnStartRequestedPayload,
        event.payload,
        event.type,
        "payload",
      ).pipe(
        Effect.map((payload) => {
          const thread = nextBase.threads.find((entry) => entry.id === payload.threadId);
          if (!thread) {
            return nextBase;
          }
          const projectedModelSelection = deriveTurnStartModelSelection({
            currentModelSelection: thread.modelSelection,
            requestedModelSelection: canProjectTurnModelSelection(thread, payload.modelSelection)
              ? payload.modelSelection
              : undefined,
            canAdoptRequestedProvider: canAdoptFirstTurnProvider({
              hasLatestTurn: thread.latestTurn !== null,
              hasSession: thread.session !== null,
              messages: thread.messages,
            }),
          });
          const modelSelectionPatch =
            projectedModelSelection !== thread.modelSelection
              ? { modelSelection: projectedModelSelection }
              : {};
          const turnStartSession = deriveTurnStartSession({
            threadId: thread.id,
            currentSession: thread.session,
            providerName: projectedModelSelection.provider,
            providerInstanceId:
              projectedModelSelection.instanceId ??
              thread.session?.providerInstanceId ??
              projectedModelSelection.provider,
            requestedRuntimeMode: payload.runtimeMode,
            requestedAt: payload.createdAt,
          });
          return {
            ...nextBase,
            threads: updateThread(nextBase.threads, payload.threadId, {
              ...modelSelectionPatch,
              ...(turnStartSession !== null ? { session: turnStartSession } : {}),
              runtimeMode: payload.runtimeMode,
              interactionMode: payload.interactionMode,
              ...(isSidechatThread(thread) ? { sidechatLastActivityAt: payload.createdAt } : {}),
              updatedAt: payload.createdAt,
            }),
          };
        }),
      );

    case "thread.async-user-input-answered":
      return decodeForEvent(
        ThreadAsyncUserInputAnsweredPayload,
        event.payload,
        event.type,
        "payload",
      ).pipe(
        Effect.map((payload) => {
          const thread = nextBase.threads.find((entry) => entry.id === payload.threadId);
          if (!thread) return nextBase;
          return {
            ...nextBase,
            threads: updateThread(nextBase.threads, payload.threadId, {
              messages: thread.messages.map((message) =>
                message.id === payload.messageId && message.asyncUserInput
                  ? Object.assign({}, message, {
                      asyncUserInput: Object.assign({}, message.asyncUserInput, {
                        response: payload.response,
                        responseSequence: event.sequence,
                      }),
                    })
                  : message,
              ),
            }),
          };
        }),
      );

    case "thread.message-sent": {
      const rawPayload = event.payload;
      // Fast path for validated streaming assistant deltas without optional
      // rich metadata (the 99.9% hot path during token streaming): avoids Effect.gen
      // generator overhead, two Effect Schema decodes, intermediate object spreads,
      // and V8 dictionary-mode rest-destructuring per token.
      if (
        rawPayload !== null &&
        typeof rawPayload === "object" &&
        rawPayload.streaming === true &&
        rawPayload.role === "assistant" &&
        typeof rawPayload.threadId === "string" &&
        typeof rawPayload.messageId === "string" &&
        typeof rawPayload.text === "string" &&
        typeof rawPayload.createdAt === "string" &&
        typeof rawPayload.updatedAt === "string" &&
        rawPayload.attachments === undefined &&
        rawPayload.skills === undefined &&
        rawPayload.mentions === undefined &&
        rawPayload.asyncUserInput === undefined &&
        rawPayload.dispatchMode === undefined &&
        rawPayload.dispatchOrigin === undefined &&
        rawPayload.startsNewTurn === undefined
      ) {
        const threadIndex = findThreadIndex(model.threads, rawPayload.threadId);
        if (threadIndex === -1) {
          return Effect.succeed(nextBase);
        }
        const thread = model.threads[threadIndex]!;
        const source = rawPayload.source ?? ("native" as const);
        const existingIndex = findMessageIndexFromEnd(thread.messages, rawPayload.messageId);
        let cappedMessages: ReadonlyArray<OrchestrationMessage>;
        if (existingIndex >= 0) {
          const entry = thread.messages[existingIndex]!;
          const nextSegments = deriveNextMessageTextSegments(
            entry.textSegments,
            rawPayload.text,
            true,
            rawPayload.segmentStartedAt,
            rawPayload.segmentSequence ?? event.sequence,
            rawPayload.createdAt,
            rawPayload.updatedAt,
          );
          const nextMessages = thread.messages.slice();
          nextMessages[existingIndex] = {
            ...entry,
            text: `${entry.text}${rawPayload.text}`,
            textSegments: nextSegments!,
            streaming: true,
            source,
            updatedAt: rawPayload.updatedAt,
            turnId: entry.turnId ?? rawPayload.turnId ?? null,
          };
          cappedMessages = nextMessages;
        } else {
          const nextSegments = deriveNextMessageTextSegments(
            undefined,
            rawPayload.text,
            true,
            rawPayload.segmentStartedAt,
            rawPayload.segmentSequence ?? event.sequence,
            rawPayload.createdAt,
            rawPayload.updatedAt,
          );
          const newMessage: OrchestrationMessage = {
            id: rawPayload.messageId,
            role: "assistant",
            text: rawPayload.text,
            turnId: rawPayload.turnId,
            streaming: true,
            source,
            createdAt: rawPayload.createdAt,
            updatedAt: rawPayload.updatedAt,
            textSegments: nextSegments!,
          };
          if (thread.messages.length >= MAX_THREAD_MESSAGES) {
            const nextMessages = thread.messages.slice(
              thread.messages.length - MAX_THREAD_MESSAGES + 1,
            );
            nextMessages.push(newMessage);
            cappedMessages = nextMessages;
          } else {
            const nextMessages = thread.messages.slice();
            nextMessages.push(newMessage);
            cappedMessages = nextMessages;
          }
        }

        const nextThreads = model.threads.slice();
        nextThreads[threadIndex] = {
          ...thread,
          messages: cappedMessages,
          updatedAt: event.occurredAt,
        };
        return Effect.succeed({
          snapshotSequence: event.sequence,
          spaces: model.spaces,
          projects: model.projects,
          threads: nextThreads,
          updatedAt: event.occurredAt,
        });
      }

      return Effect.gen(function* () {
        const payload = yield* decodeForEvent(
          MessageSentPayloadSchema,
          rawPayload,
          event.type,
          "payload",
        );
        const threadIndex = findThreadIndex(nextBase.threads, payload.threadId);
        if (threadIndex === -1) {
          return nextBase;
        }
        const thread = nextBase.threads[threadIndex]!;

        const message: OrchestrationMessage = yield* decodeForEvent(
          OrchestrationMessage,
          {
            id: payload.messageId,
            role: payload.role,
            text: payload.text,
            ...(payload.asyncUserInput ? { asyncUserInput: payload.asyncUserInput } : {}),
            ...(payload.attachments !== undefined ? { attachments: payload.attachments } : {}),
            ...(payload.skills !== undefined ? { skills: payload.skills } : {}),
            ...(payload.mentions !== undefined ? { mentions: payload.mentions } : {}),
            ...(payload.dispatchMode !== undefined ? { dispatchMode: payload.dispatchMode } : {}),
            ...(payload.dispatchOrigin !== undefined
              ? { dispatchOrigin: payload.dispatchOrigin }
              : {}),
            ...(payload.startsNewTurn !== undefined
              ? { startsNewTurn: payload.startsNewTurn }
              : {}),
            turnId: payload.turnId,
            streaming: payload.streaming,
            source: payload.source,
            createdAt: payload.createdAt,
            updatedAt: payload.updatedAt,
          },
          event.type,
          "message",
        );

        // Hot path: one streamed delta must not cost a full copy-and-rebuild of
        // the transcript. Update the one affected slot in a single shallow copy
        // and only re-cap when the transcript actually grew past the limit.
        const existingIndex = findMessageIndexFromEnd(thread.messages, message.id);
        let cappedMessages: ReadonlyArray<OrchestrationMessage>;
        if (existingIndex >= 0) {
          const entry = thread.messages[existingIndex]!;
          const resolvedText = message.streaming
            ? `${entry.text}${message.text}`
            : message.text.length > 0
              ? message.text
              : entry.text;
          const nextSegments =
            message.role === "assistant"
              ? deriveNextMessageTextSegments(
                  entry.textSegments,
                  // For streaming deltas the segment owns only this delta's
                  // text (resolvedText is the whole accumulated message).
                  message.streaming ? message.text : resolvedText,
                  message.streaming,
                  payload.segmentStartedAt,
                  payload.segmentSequence ?? event.sequence,
                  payload.createdAt,
                  payload.updatedAt,
                )
              : undefined;
          const nextMessages = thread.messages.slice();
          const { textSegments: _discardedSegments, ...entryWithoutTextSegments } = entry;
          nextMessages[existingIndex] = {
            ...entryWithoutTextSegments,
            ...(message.asyncUserInput ? { asyncUserInput: message.asyncUserInput } : {}),
            text: resolvedText,
            ...(nextSegments !== undefined ? { textSegments: nextSegments } : {}),
            streaming: message.streaming,
            source: message.source,
            updatedAt: message.updatedAt,
            turnId: resolveStableMessageTurnId({
              existingTurnId: entry.turnId,
              incomingTurnId: message.turnId,
            }),
            ...(message.attachments !== undefined ? { attachments: message.attachments } : {}),
            ...(message.skills !== undefined ? { skills: message.skills } : {}),
            ...(message.mentions !== undefined ? { mentions: message.mentions } : {}),
            ...(message.dispatchMode !== undefined
              ? { dispatchMode: message.dispatchMode }
              : entry.dispatchMode !== undefined
                ? { dispatchMode: entry.dispatchMode }
                : {}),
            ...(message.dispatchOrigin !== undefined
              ? { dispatchOrigin: message.dispatchOrigin }
              : entry.dispatchOrigin !== undefined
                ? { dispatchOrigin: entry.dispatchOrigin }
                : {}),
            ...(message.startsNewTurn !== undefined
              ? { startsNewTurn: message.startsNewTurn }
              : entry.startsNewTurn !== undefined
                ? { startsNewTurn: entry.startsNewTurn }
                : {}),
          };
          cappedMessages = nextMessages;
        } else {
          const nextSegments =
            message.role === "assistant"
              ? deriveNextMessageTextSegments(
                  undefined,
                  message.text,
                  message.streaming,
                  payload.segmentStartedAt,
                  payload.segmentSequence ?? event.sequence,
                  payload.createdAt,
                  payload.updatedAt,
                )
              : undefined;
          cappedMessages =
            thread.messages.length >= MAX_THREAD_MESSAGES
              ? [
                  ...thread.messages.slice(thread.messages.length - MAX_THREAD_MESSAGES + 1),
                  {
                    ...message,
                    ...(nextSegments !== undefined ? { textSegments: nextSegments } : {}),
                  },
                ]
              : [
                  ...thread.messages,
                  {
                    ...message,
                    ...(nextSegments !== undefined ? { textSegments: nextSegments } : {}),
                  },
                ];
        }

        const nextThreads = nextBase.threads.slice();
        nextThreads[threadIndex] = {
          ...thread,
          messages: cappedMessages,
          updatedAt: event.occurredAt,
        };
        return {
          ...nextBase,
          threads: nextThreads,
        };
      });
    }

    case "thread.session-set":
      return decodeForEvent(ThreadSessionSetPayload, event.payload, event.type, "payload").pipe(
        Effect.map((payload) => {
          const threadIndex = findThreadIndex(nextBase.threads, payload.threadId);
          if (threadIndex === -1) {
            return nextBase;
          }
          const thread = nextBase.threads[threadIndex]!;
          const session: OrchestrationSession = payload.session;

          return {
            ...nextBase,
            threads: updateThreadAt(nextBase.threads, threadIndex, {
              session,
              ...(isSidechatThread(thread) && !thread.sidechatExpiredAt
                ? { sidechatLastActivityAt: session.updatedAt }
                : {}),
              latestTurn:
                session.status === "running" && session.activeTurnId !== null
                  ? thread.latestTurn?.turnId === session.activeTurnId &&
                    isTerminalLatestTurn(thread.latestTurn)
                    ? thread.latestTurn
                    : {
                        turnId: session.activeTurnId,
                        state: "running",
                        requestedAt:
                          thread.latestTurn?.turnId === session.activeTurnId
                            ? thread.latestTurn.requestedAt
                            : session.updatedAt,
                        startedAt:
                          thread.latestTurn?.turnId === session.activeTurnId
                            ? (thread.latestTurn.startedAt ?? session.updatedAt)
                            : session.updatedAt,
                        completedAt: null,
                        assistantMessageId:
                          thread.latestTurn?.turnId === session.activeTurnId
                            ? thread.latestTurn.assistantMessageId
                            : null,
                      }
                  : settleLatestTurnForSessionStatus(thread.latestTurn, session),
              updatedAt: maxIso(thread.updatedAt, event.occurredAt),
            }),
          };
        }),
      );

    case "thread.proposed-plan-upserted":
      return Effect.gen(function* () {
        const payload = yield* decodeForEvent(
          ThreadProposedPlanUpsertedPayload,
          event.payload,
          event.type,
          "payload",
        );
        const thread = nextBase.threads.find((entry) => entry.id === payload.threadId);
        if (!thread) {
          return nextBase;
        }

        const proposedPlans = [
          ...thread.proposedPlans.filter((entry) => entry.id !== payload.proposedPlan.id),
          payload.proposedPlan,
        ]
          .toSorted(
            (left, right) =>
              left.createdAt.localeCompare(right.createdAt) || left.id.localeCompare(right.id),
          )
          .slice(-200);

        return {
          ...nextBase,
          threads: updateThread(nextBase.threads, payload.threadId, {
            proposedPlans,
            updatedAt: event.occurredAt,
          }),
        };
      });

    case "thread.turn-diff-completed":
      return decodeForEvent(
        ThreadTurnDiffCompletedPayload,
        event.payload,
        event.type,
        "payload",
      ).pipe(
        Effect.map((payload) => {
          const threadIndex = findThreadIndex(nextBase.threads, payload.threadId);
          if (threadIndex === -1) {
            return nextBase;
          }
          const thread = nextBase.threads[threadIndex]!;

          const checkpoint: OrchestrationCheckpointSummary = {
            turnId: payload.turnId,
            checkpointTurnCount: payload.checkpointTurnCount,
            checkpointRef: payload.checkpointRef,
            status: payload.status,
            files: payload.files,
            assistantMessageId: payload.assistantMessageId,
            completedAt: payload.completedAt,
          };

          // Do not let a placeholder (status "missing") overwrite a checkpoint
          // that has already been captured with a real git ref (status "ready").
          // ProviderRuntimeIngestion may fire multiple turn.diff.updated events
          // per turn; without this guard later placeholders would clobber the
          // real capture dispatched by CheckpointReactor.
          const latestTurnId = thread.latestTurn?.turnId;
          let existing: OrchestrationCheckpointSummary | undefined;
          let previousLatestCheckpointTurnCount: number | undefined;
          for (let index = 0; index < thread.checkpoints.length; index += 1) {
            const entry = thread.checkpoints[index]!;
            if (existing === undefined && entry.turnId === checkpoint.turnId) {
              existing = entry;
            }
            if (
              previousLatestCheckpointTurnCount === undefined &&
              latestTurnId !== undefined &&
              entry.turnId === latestTurnId
            ) {
              previousLatestCheckpointTurnCount = entry.checkpointTurnCount;
            }
          }
          if (existing && existing.status !== "missing" && checkpoint.status === "missing") {
            return nextBase;
          }

          const checkpoints = upsertThreadCheckpoint(thread.checkpoints, checkpoint);

          // Preserve the previous latestTurn assistantMessageId when the
          // incoming payload has none. Turn-diff placeholders can fire before
          // the assistant message is finalized — they must not erase a real id
          // that thread.message-sent has already recorded.
          const preservedAssistantMessageId =
            payload.assistantMessageId ??
            (thread.latestTurn?.turnId === payload.turnId
              ? thread.latestTurn.assistantMessageId
              : null);
          const preservesNewerLatestTurn =
            payload.preserveLatestTurn === true ||
            (previousLatestCheckpointTurnCount !== undefined &&
              previousLatestCheckpointTurnCount > payload.checkpointTurnCount);
          const matchingLatestTurn =
            thread.latestTurn?.turnId === payload.turnId ? thread.latestTurn : null;
          const latestTurn = preservesNewerLatestTurn
            ? thread.latestTurn
            : matchingLatestTurn !== null
              ? {
                  // Checkpoints describe filesystem state; the provider session is
                  // the lifecycle authority. In particular, a successful empty git
                  // capture must not turn an interrupted, answer-less turn into a
                  // completed one merely because both checkpoint commands and
                  // runtime ingestion subscribe to the same terminal event.
                  ...matchingLatestTurn,
                  assistantMessageId: preservedAssistantMessageId,
                }
              : {
                  // Historical/sessionless checkpoint projections have no matching
                  // lifecycle row to enrich, so retain the legacy reconstruction
                  // behavior for those imports and rollback paths.
                  turnId: payload.turnId,
                  state: checkpointStatusToLatestTurnState(payload.status),
                  requestedAt: payload.completedAt,
                  startedAt: payload.completedAt,
                  completedAt: payload.completedAt,
                  assistantMessageId: preservedAssistantMessageId,
                };

          return {
            ...nextBase,
            threads: updateThreadAt(nextBase.threads, threadIndex, {
              checkpoints,
              latestTurn,
              updatedAt: maxIso(thread.updatedAt, event.occurredAt),
            }),
          };
        }),
      );

    case "thread.reverted":
      return decodeForEvent(ThreadRevertedPayload, event.payload, event.type, "payload").pipe(
        Effect.map((payload) => {
          const thread = nextBase.threads.find((entry) => entry.id === payload.threadId);
          if (!thread) {
            return nextBase;
          }

          const checkpoints = thread.checkpoints
            .filter((entry) => entry.checkpointTurnCount <= payload.turnCount)
            .toSorted((left, right) => left.checkpointTurnCount - right.checkpointTurnCount)
            .slice(-MAX_THREAD_CHECKPOINTS);
          const retainedTurnIds = new Set(checkpoints.map((checkpoint) => checkpoint.turnId));
          const retainedMessages = retainThreadMessagesAfterRevert(
            thread.messages,
            retainedTurnIds,
            payload.turnCount,
          );
          const messages = clearRemovedAsyncUserInputResponses(
            retainedMessages,
            new Set(retainedMessages.map((message) => message.id)),
            event.sequence,
          ).slice(-MAX_THREAD_MESSAGES);
          const proposedPlans = retainThreadProposedPlansAfterRevert(
            thread.proposedPlans,
            retainedTurnIds,
          ).slice(-200);
          const activities = retainThreadActivitiesAfterRevert(thread.activities, retainedTurnIds);

          const latestCheckpoint = checkpoints.at(-1) ?? null;
          const latestTurn =
            latestCheckpoint === null
              ? null
              : {
                  turnId: latestCheckpoint.turnId,
                  state: checkpointStatusToLatestTurnState(latestCheckpoint.status),
                  requestedAt: latestCheckpoint.completedAt,
                  startedAt: latestCheckpoint.completedAt,
                  completedAt: latestCheckpoint.completedAt,
                  assistantMessageId: latestCheckpoint.assistantMessageId,
                };

          return {
            ...nextBase,
            threads: updateThread(nextBase.threads, payload.threadId, {
              checkpoints,
              messages,
              proposedPlans,
              activities,
              latestTurn,
              updatedAt: event.occurredAt,
            }),
          };
        }),
      );

    case "thread.conversation-rolled-back":
      return decodeForEvent(
        ThreadConversationRolledBackPayload,
        event.payload,
        event.type,
        "payload",
      ).pipe(
        Effect.map((payload) => {
          if (payload.numTurns === 0) {
            return nextBase;
          }
          const thread = nextBase.threads.find((entry) => entry.id === payload.threadId);
          if (!thread) {
            return nextBase;
          }

          const rollback = rollbackThreadMessagesFromMessage(thread.messages, payload.messageId);
          if (rollback.messages === thread.messages) {
            return nextBase;
          }

          const checkpoints = thread.checkpoints
            .filter((checkpoint) => !rollback.removedTurnIds.has(checkpoint.turnId))
            .toSorted((left, right) => left.checkpointTurnCount - right.checkpointTurnCount)
            .slice(-MAX_THREAD_CHECKPOINTS);
          const proposedPlans = thread.proposedPlans
            .filter((plan) => plan.turnId === null || !rollback.removedTurnIds.has(plan.turnId))
            .slice(-200);
          const activities = thread.activities.filter(
            (activity) => activity.turnId === null || !rollback.removedTurnIds.has(activity.turnId),
          );
          const latestCheckpoint = checkpoints.at(-1) ?? null;

          return {
            ...nextBase,
            threads: updateThread(nextBase.threads, payload.threadId, {
              checkpoints,
              messages: clearRemovedAsyncUserInputResponses(
                rollback.messages,
                new Set(rollback.messages.map((message) => message.id)),
                event.sequence,
              ).slice(-MAX_THREAD_MESSAGES),
              proposedPlans,
              activities,
              latestTurn:
                latestCheckpoint === null
                  ? null
                  : {
                      turnId: latestCheckpoint.turnId,
                      state: checkpointStatusToLatestTurnState(latestCheckpoint.status),
                      requestedAt: latestCheckpoint.completedAt,
                      startedAt: latestCheckpoint.completedAt,
                      completedAt: latestCheckpoint.completedAt,
                      assistantMessageId: latestCheckpoint.assistantMessageId,
                    },
              updatedAt: event.occurredAt,
            }),
          };
        }),
      );

    case "thread.session-stop-requested":
    case "thread.turn-interrupt-requested": {
      const thread = nextBase.threads.find((entry) => entry.id === event.payload.threadId);
      if (!thread) return Effect.succeed(nextBase);
      const activity =
        event.type === "thread.turn-interrupt-requested"
          ? deriveTurnStopActivity(event, thread.session?.activeTurnId ?? null)
          : null;
      const hasFence = event.payload.usageLimitRecoveryCancelledAt !== undefined;
      return Effect.succeed(
        activity || hasFence
          ? {
              ...nextBase,
              threads: updateThread(nextBase.threads, thread.id, {
                ...(hasFence
                  ? {
                      usageLimitRecoveryCancelledAt: event.payload.usageLimitRecoveryCancelledAt,
                      usageLimitRecoveryCancelledTurnId:
                        event.payload.usageLimitRecoveryCancelledTurnId ?? null,
                    }
                  : {}),
                ...(activity
                  ? {
                      activities: upsertThreadActivity(thread.activities, activity),
                      updatedAt: event.occurredAt,
                    }
                  : {}),
              }),
            }
          : nextBase,
      );
    }

    case "thread.activity-appended": {
      if (isFastThreadActivityAppendedPayload(event.payload)) {
        const payload = event.payload;
        const threadIndex = findThreadIndex(model.threads, payload.threadId);
        if (threadIndex === -1) {
          return Effect.succeed(nextBase);
        }
        const thread = model.threads[threadIndex]!;
        const activities = upsertThreadActivity(
          thread.activities,
          payload.activity.sequence !== undefined
            ? payload.activity
            : { ...payload.activity, sequence: event.sequence, sequenceSource: "orchestration" },
        );
        const nextThreads = model.threads.slice();
        nextThreads[threadIndex] = {
          ...thread,
          activities,
          updatedAt: event.occurredAt,
        };
        return Effect.succeed({
          snapshotSequence: event.sequence,
          spaces: model.spaces,
          projects: model.projects,
          threads: nextThreads,
          updatedAt: event.occurredAt,
        });
      }
      return decodeForEvent(
        ThreadActivityAppendedPayload,
        event.payload,
        event.type,
        "payload",
      ).pipe(
        Effect.map((payload) => {
          const threadIndex = findThreadIndex(nextBase.threads, payload.threadId);
          if (threadIndex === -1) {
            return nextBase;
          }
          const thread = nextBase.threads[threadIndex]!;

          const activities = upsertThreadActivity(
            thread.activities,
            payload.activity.sequence !== undefined
              ? payload.activity
              : { ...payload.activity, sequence: event.sequence, sequenceSource: "orchestration" },
          );

          const nextThreads = nextBase.threads.slice();
          nextThreads[threadIndex] = {
            ...thread,
            activities,
            updatedAt: event.occurredAt,
          };
          return {
            ...nextBase,
            threads: nextThreads,
          };
        }),
      );
    }

    default:
      return Effect.succeed(nextBase);
  }
}
