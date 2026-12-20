// FILE: storeProjection.ts
// Purpose: Owns normalized slice writes, sidebar projections, and snapshot integration.
// Exports: Pure projection transitions used by the facade and orchestration reducer.

import {
  type MessageId,
  type OrchestrationReadModel,
  type OrchestrationShellSnapshot,
  type OrchestrationShellStreamEvent,
  type OrchestrationSpaceShell,
  type ThreadId,
  type TurnId,
} from "@qooqi/contracts";
import { deriveThreadSummaryMetadata } from "@qooqi/shared/threadSummary";

import {
  clearThreadDetailResumeCursor,
  resetThreadDetailResumeCursors,
  retainThreadDetailResumeCursors,
} from "./threadDetailResumeCursors";
import { getThreadFromState, primeCollectedByIds } from "./threadDerivation";
import {
  arraysShallowEqual,
  capThreadActivities,
  dedupeActivitiesByIdAfterAppend,
  deepEqualJson,
  mapProjects,
  mapSpaces,
  mergeReadModelThreadDetailWithLiveHotPath,
  normalizeProject,
  normalizeSpace,
  normalizeThreadFromReadModel,
  normalizeThreadShellSnapshotFromSlices,
  recordsShallowEqual,
  resolveThreadSidebarMetadata,
  threadSessionsEqual,
  threadShellsEqual,
  threadTurnStatesEqual,
  type ProjectNormalizationInput,
} from "./storeNormalization";
import {
  forgetProjectState,
  projectCwdKey,
  rememberProjectState,
  resetStaleRememberedProjectState,
} from "./storePersistence";
import {
  EMPTY_ACTIVITY_BY_THREAD,
  EMPTY_ACTIVITY_IDS_BY_THREAD,
  EMPTY_MESSAGE_BY_THREAD,
  EMPTY_MESSAGE_IDS_BY_THREAD,
  EMPTY_PROPOSED_PLAN_BY_THREAD,
  EMPTY_PROPOSED_PLAN_IDS_BY_THREAD,
  EMPTY_THREAD_IDS,
  EMPTY_THREAD_SESSION_BY_ID,
  EMPTY_THREAD_SHELL_BY_ID,
  EMPTY_THREAD_TURN_STATE_BY_ID,
  EMPTY_TURN_DIFF_BY_THREAD,
  EMPTY_TURN_DIFF_IDS_BY_THREAD,
  type AppState,
  type ThreadDetailSyncState,
} from "./storeState";
import type {
  ChatMessage,
  Project,
  Space,
  SidebarThreadSummary,
  Thread,
  ThreadSession,
  ThreadShell,
  ThreadTurnState,
} from "./types";

type ReadModelThread = OrchestrationReadModel["threads"][number];
export type ProjectMatchPolicy = "id-only" | "id-or-cwd";

function toThreadShell(thread: Thread): ThreadShell {
  return {
    id: thread.id,
    codexThreadId: thread.codexThreadId,
    projectId: thread.projectId,
    title: thread.title,
    modelSelection: thread.modelSelection,
    runtimeMode: thread.runtimeMode,
    interactionMode: thread.interactionMode,
    error: thread.error,
    createdAt: thread.createdAt,
    archivedAt: thread.archivedAt ?? null,
    settledAt: thread.settledAt ?? null,
    snoozedUntil: thread.snoozedUntil ?? null,
    snoozeReminderAt: thread.snoozeReminderAt ?? null,
    updatedAt: thread.updatedAt,
    isPinned: thread.isPinned ?? false,
    envMode: thread.envMode,
    branch: thread.branch,
    worktreePath: thread.worktreePath,
    workingDirectory: thread.workingDirectory ?? null,
    associatedWorktreePath: thread.associatedWorktreePath ?? null,
    associatedWorktreeBranch: thread.associatedWorktreeBranch ?? null,
    associatedWorktreeRef: thread.associatedWorktreeRef ?? null,
    createBranchFlowCompleted: thread.createBranchFlowCompleted ?? false,
    parentThreadId: thread.parentThreadId ?? null,
    creationSource: thread.creationSource ?? null,
    sourceThreadId: thread.sourceThreadId ?? null,
    subagentAgentId: thread.subagentAgentId ?? null,
    subagentNickname: thread.subagentNickname ?? null,
    subagentRole: thread.subagentRole ?? null,
    forkSourceThreadId: thread.forkSourceThreadId ?? null,
    sidechatSourceThreadId: thread.sidechatSourceThreadId ?? null,
    sidechatContext: thread.sidechatContext ?? null,
    sidechatLastActivityAt: thread.sidechatLastActivityAt ?? null,
    sidechatExpiredAt: thread.sidechatExpiredAt ?? null,
    lastKnownPr: thread.lastKnownPr ?? null,
    pullRequests: thread.pullRequests ?? [],
    handoff: thread.handoff ?? null,
    ...(thread.isProjectImport ? { isProjectImport: true } : {}),
    usageLimitRecovery: thread.usageLimitRecovery ?? null,
    ...(thread.usageLimitRecoverySequence !== undefined
      ? { usageLimitRecoverySequence: thread.usageLimitRecoverySequence }
      : {}),
    claudeCacheReview: thread.claudeCacheReview ?? null,
    ...(thread.snoozeSequence !== undefined ? { snoozeSequence: thread.snoozeSequence } : {}),
    ...(thread.claudeCacheReviewSequence !== undefined
      ? { claudeCacheReviewSequence: thread.claudeCacheReviewSequence }
      : {}),
    ...(thread.pinnedMessages !== undefined ? { pinnedMessages: thread.pinnedMessages } : {}),
    ...(thread.notes !== undefined ? { notes: thread.notes } : {}),
    ...(thread.goal !== undefined ? { goal: thread.goal } : {}),
    ...(thread.goalStartedAt !== undefined ? { goalStartedAt: thread.goalStartedAt } : {}),
    ...(thread.goalPausedAt !== undefined ? { goalPausedAt: thread.goalPausedAt } : {}),
    ...(thread.goalAchievements !== undefined ? { goalAchievements: thread.goalAchievements } : {}),
    ...(thread.latestHumanMessageAt !== undefined
      ? { latestHumanMessageAt: thread.latestHumanMessageAt }
      : {}),
    ...(thread.latestUserMessageAt !== undefined
      ? { latestUserMessageAt: thread.latestUserMessageAt }
      : {}),
    ...(thread.hasPendingApprovals !== undefined
      ? { hasPendingApprovals: thread.hasPendingApprovals }
      : {}),
    ...(thread.hasPendingUserInput !== undefined
      ? { hasPendingUserInput: thread.hasPendingUserInput }
      : {}),
    ...(thread.hasActionableProposedPlan !== undefined
      ? { hasActionableProposedPlan: thread.hasActionableProposedPlan }
      : {}),
    ...(thread.pendingBackgroundTaskCount !== undefined
      ? { pendingBackgroundTaskCount: thread.pendingBackgroundTaskCount }
      : {}),
    ...(thread.latestReplyPreview !== undefined
      ? { latestReplyPreview: thread.latestReplyPreview }
      : {}),
    ...(thread.pendingInteractions !== undefined
      ? { pendingInteractions: thread.pendingInteractions }
      : {}),
    ...(thread.lastVisitedAt !== undefined ? { lastVisitedAt: thread.lastVisitedAt } : {}),
  };
}
function toThreadTurnState(thread: Thread): ThreadTurnState {
  return {
    latestTurn: thread.latestTurn,
    ...(thread.pendingSourceProposedPlan
      ? { pendingSourceProposedPlan: thread.pendingSourceProposedPlan }
      : {}),
    ...(thread.pendingTurnStartMessageId !== undefined
      ? { pendingTurnStartMessageId: thread.pendingTurnStartMessageId }
      : {}),
  };
}

interface NormalizedSlice<TId extends string, TValue> {
  readonly ids: TId[];
  readonly byId: Record<TId, TValue>;
  /**
   * True when `ids`/`byId` were rebuilt from `items` and every id was distinct, so collecting
   * `ids` through `byId` yields exactly `items` (same values, same order).
   */
  readonly mirrorsItems: boolean;
}

/** Id lists built by `buildNormalizedSlice` whose entries are known to be pairwise distinct. */
const distinctIdLists = new WeakSet<readonly string[]>();

/**
 * Builds the `{ ids, byId }` pair for one thread-scoped detail slice, reusing the previous
 * containers by reference whenever they are still correct.
 *
 * Two things matter for the streaming hot path (a delta rewrites one of up to 2k messages):
 * - `ids` only changes when the order or membership changes, so it is reused by reference. That
 *   keeps the outer `...ByThreadId` record from being re-spread and keeps `collectByIds`' cache
 *   and every selector comparing slice identity from invalidating.
 * - `byId` is rebuilt in one keyed pass rather than copied from the previous record. Copying a
 *   ~2k-key dictionary object (`{ ...previous }`) measures ~5x slower in V8 than building a fresh
 *   object with the same keys, and ~4x slower than this loop.
 */
function buildNormalizedSlice<TId extends string, TValue>(
  items: readonly TValue[],
  getId: (item: TValue) => TId,
  previousItems: readonly TValue[] | undefined,
  previousIds: TId[] | undefined,
  previousById: Record<TId, TValue> | undefined,
): NormalizedSlice<TId, TValue> {
  let reusableIds: TId[] | undefined;
  if (
    previousItems !== undefined &&
    previousIds !== undefined &&
    previousById !== undefined &&
    previousItems.length === items.length &&
    previousIds.length === items.length
  ) {
    // Object identity proves a slot is untouched with a pointer compare, so a no-op rewrite of the
    // array (same contents, new reference) costs a scan instead of a rebuild.
    let firstChangedIndex = -1;
    for (let index = 0; index < items.length; index += 1) {
      if (previousItems[index] !== items[index]) {
        firstChangedIndex = index;
        break;
      }
    }
    if (firstChangedIndex < 0) {
      return { ids: previousIds, byId: previousById, mirrorsItems: false };
    }
    // Everything before the first changed slot is identical, so only the tail can have reordered.
    reusableIds = previousIds;
    for (let index = firstChangedIndex; index < items.length; index += 1) {
      if (previousIds[index] !== getId(items[index]!)) {
        reusableIds = undefined;
        break;
      }
    }
  }

  const byId = {} as Record<TId, TValue>;
  if (reusableIds !== undefined) {
    for (let index = 0; index < items.length; index += 1) {
      const item = items[index]!;
      byId[getId(item)] = item;
    }
    // `reusableIds[i] === getId(items[i])` was just verified, so distinct ids imply `byId`
    // resolves every id back to its own slot.
    return { ids: reusableIds, byId, mirrorsItems: distinctIdLists.has(reusableIds) };
  }

  // Membership or order changed (an append, a snapshot): rare next to per-delta rewrites, so the
  // duplicate probe stays off the reuse path above.
  const ids: TId[] = [];
  let distinct = true;
  for (let index = 0; index < items.length; index += 1) {
    const item = items[index]!;
    const id = getId(item);
    if (distinct && byId[id] !== undefined) distinct = false;
    ids.push(id);
    byId[id] = item;
  }
  if (distinct) distinctIdLists.add(ids);
  return { ids, byId, mirrorsItems: distinct };
}

/**
 * Seeds `collectByIds`' cache with the array the slice was just built from. Without this the next
 * `getThreadFromState` (the following streaming delta) re-collects up to 2k entries into a fresh
 * array whose contents are identical to the one the reducer already produced.
 */
function primeSliceCollection<TId extends string, TValue>(
  slice: NormalizedSlice<TId, TValue>,
  items: readonly TValue[],
): void {
  if (slice.mirrorsItems) {
    primeCollectedByIds(slice.ids, slice.byId, items);
  }
}

const messageId = (message: ChatMessage): MessageId => message.id;
const activityId = (activity: Thread["activities"][number]): string => activity.id;
const proposedPlanId = (plan: Thread["proposedPlans"][number]): string => plan.id;
const turnDiffId = (summary: Thread["turnDiffSummaries"][number]): TurnId => summary.turnId;

export function upsertProject(
  state: AppState,
  incoming: ProjectNormalizationInput,
  matchPolicy: ProjectMatchPolicy,
): AppState {
  if (state.deletedProjectIdsById?.[incoming.id] !== undefined) {
    return state;
  }
  const existingProject =
    state.projects.find((project) => project.id === incoming.id) ??
    (matchPolicy === "id-or-cwd"
      ? state.projects.find(
          (project) => projectCwdKey(project.cwd) === projectCwdKey(incoming.workspaceRoot),
        )
      : undefined);
  const nextProject = normalizeProject(incoming, existingProject);

  if (existingProject) {
    if (existingProject === nextProject) {
      return state;
    }
    return {
      ...state,
      projects: state.projects.map((project) =>
        project.id === existingProject.id ? nextProject : project,
      ),
    };
  }

  return {
    ...state,
    projects: [...state.projects, nextProject],
  };
}

export function upsertSpace(
  state: AppState,
  incoming: OrchestrationReadModel["spaces"][number] | OrchestrationSpaceShell,
): AppState {
  const existing = state.spaces.find((space) => space.id === incoming.id);
  const nextSpace = normalizeSpace(incoming, existing);
  if (existing === nextSpace) return state;
  const spaces = existing
    ? state.spaces.map((space) => (space.id === incoming.id ? nextSpace : space))
    : [...state.spaces, nextSpace];
  return {
    ...state,
    spaces: spaces.toSorted(
      (left, right) => left.sortOrder - right.sortOrder || left.id.localeCompare(right.id),
    ),
  };
}

export function removeSpace(
  state: AppState,
  spaceId: Space["id"],
  assignmentUpdatedAt?: string,
): AppState {
  const spaces = state.spaces.filter((space) => space.id !== spaceId);
  let projectsChanged = false;
  const projects = state.projects.map((project) => {
    if ((project.spaceId ?? null) !== spaceId) return project;
    projectsChanged = true;
    return {
      ...project,
      spaceId: null,
      ...(assignmentUpdatedAt !== undefined
        ? {
            updatedAt:
              project.updatedAt && project.updatedAt > assignmentUpdatedAt
                ? project.updatedAt
                : assignmentUpdatedAt,
          }
        : {}),
    };
  });
  if (spaces.length === state.spaces.length && !projectsChanged) return state;
  return { ...state, spaces, projects: projectsChanged ? projects : state.projects };
}

export function applySpaceOrder(
  state: AppState,
  orderedSpaceIds: ReadonlyArray<Space["id"]>,
  updatedAt?: string,
): AppState {
  const orderById = new Map(orderedSpaceIds.map((spaceId, index) => [spaceId, index] as const));
  const spaces = state.spaces
    .map((space) => {
      const sortOrder = orderById.get(space.id);
      return sortOrder === undefined || sortOrder === space.sortOrder
        ? space
        : { ...space, sortOrder, ...(updatedAt !== undefined ? { updatedAt } : {}) };
    })
    .toSorted((left, right) => left.sortOrder - right.sortOrder || left.id.localeCompare(right.id));
  return arraysShallowEqual(spaces, state.spaces) ? state : { ...state, spaces };
}

function sidebarThreadSummariesEqual(
  left: SidebarThreadSummary | undefined,
  right: SidebarThreadSummary,
): boolean {
  return (
    left !== undefined &&
    left.id === right.id &&
    left.projectId === right.projectId &&
    left.title === right.title &&
    left.modelSelection === right.modelSelection &&
    left.interactionMode === right.interactionMode &&
    left.envMode === right.envMode &&
    left.branch === right.branch &&
    left.worktreePath === right.worktreePath &&
    (left.workingDirectory ?? null) === (right.workingDirectory ?? null) &&
    (left.associatedWorktreePath ?? null) === (right.associatedWorktreePath ?? null) &&
    (left.associatedWorktreeBranch ?? null) === (right.associatedWorktreeBranch ?? null) &&
    (left.associatedWorktreeRef ?? null) === (right.associatedWorktreeRef ?? null) &&
    left.session === right.session &&
    left.createdAt === right.createdAt &&
    (left.archivedAt ?? null) === (right.archivedAt ?? null) &&
    (left.settledAt ?? null) === (right.settledAt ?? null) &&
    (left.snoozedUntil ?? null) === (right.snoozedUntil ?? null) &&
    (left.snoozeReminderAt ?? null) === (right.snoozeReminderAt ?? null) &&
    left.updatedAt === right.updatedAt &&
    (left.isPinned ?? false) === (right.isPinned ?? false) &&
    left.latestTurn === right.latestTurn &&
    left.lastVisitedAt === right.lastVisitedAt &&
    (left.parentThreadId ?? null) === (right.parentThreadId ?? null) &&
    (left.creationSource ?? null) === (right.creationSource ?? null) &&
    (left.sourceThreadId ?? null) === (right.sourceThreadId ?? null) &&
    (left.subagentAgentId ?? null) === (right.subagentAgentId ?? null) &&
    (left.subagentNickname ?? null) === (right.subagentNickname ?? null) &&
    (left.subagentRole ?? null) === (right.subagentRole ?? null) &&
    left.latestUserMessageAt === right.latestUserMessageAt &&
    left.latestHumanMessageAt === right.latestHumanMessageAt &&
    left.hasPendingApprovals === right.hasPendingApprovals &&
    left.hasPendingUserInput === right.hasPendingUserInput &&
    left.hasActionableProposedPlan === right.hasActionableProposedPlan &&
    left.hasLiveTailWork === right.hasLiveTailWork &&
    left.pendingBackgroundWorkCount === right.pendingBackgroundWorkCount &&
    left.hasUsageLimitRecovery === right.hasUsageLimitRecovery &&
    left.hasClaudeCacheReview === right.hasClaudeCacheReview &&
    (left.forkSourceThreadId ?? null) === (right.forkSourceThreadId ?? null) &&
    (left.sidechatSourceThreadId ?? null) === (right.sidechatSourceThreadId ?? null) &&
    // The context never changes after creation; its URL identifies the item.
    (left.sidechatContext?.url ?? null) === (right.sidechatContext?.url ?? null) &&
    (left.sidechatLastActivityAt ?? null) === (right.sidechatLastActivityAt ?? null) &&
    (left.sidechatExpiredAt ?? null) === (right.sidechatExpiredAt ?? null) &&
    deepEqualJson(left.lastKnownPr ?? null, right.lastKnownPr ?? null) &&
    deepEqualJson(left.pullRequests ?? [], right.pullRequests ?? []) &&
    (left.handoff ?? null) === (right.handoff ?? null) &&
    left.latestReplyPreview === right.latestReplyPreview
  );
}

function buildSidebarThreadSummary(
  thread: Thread,
  previous?: SidebarThreadSummary,
): SidebarThreadSummary {
  const metadata = resolveThreadSidebarMetadata(thread);
  const nextSummary: SidebarThreadSummary = {
    id: thread.id,
    projectId: thread.projectId,
    title: thread.title,
    modelSelection: thread.modelSelection,
    interactionMode: thread.interactionMode,
    envMode: thread.envMode,
    branch: thread.branch,
    worktreePath: thread.worktreePath,
    workingDirectory: thread.workingDirectory ?? null,
    associatedWorktreePath: thread.associatedWorktreePath ?? null,
    associatedWorktreeBranch: thread.associatedWorktreeBranch ?? null,
    associatedWorktreeRef: thread.associatedWorktreeRef ?? null,
    session: thread.session,
    createdAt: thread.createdAt,
    archivedAt: thread.archivedAt ?? null,
    settledAt: thread.settledAt ?? null,
    snoozedUntil: thread.snoozedUntil ?? null,
    snoozeReminderAt: thread.snoozeReminderAt ?? null,
    updatedAt: thread.updatedAt,
    isPinned: thread.isPinned ?? false,
    latestTurn: thread.latestTurn,
    lastVisitedAt: thread.lastVisitedAt,
    parentThreadId: thread.parentThreadId ?? null,
    creationSource: thread.creationSource ?? null,
    sourceThreadId: thread.sourceThreadId ?? null,
    subagentAgentId: thread.subagentAgentId ?? null,
    subagentNickname: thread.subagentNickname ?? null,
    subagentRole: thread.subagentRole ?? null,
    latestUserMessageAt: metadata.latestUserMessageAt,
    latestHumanMessageAt: metadata.latestHumanMessageAt ?? null,
    hasPendingApprovals: metadata.hasPendingApprovals,
    hasPendingUserInput: metadata.hasPendingUserInput,
    hasActionableProposedPlan: metadata.hasActionableProposedPlan,
    hasLiveTailWork: metadata.hasLiveTailWork,
    pendingBackgroundWorkCount: metadata.pendingBackgroundWorkCount,
    hasUsageLimitRecovery: thread.usageLimitRecovery != null,
    hasClaudeCacheReview: thread.claudeCacheReview != null,
    forkSourceThreadId: thread.forkSourceThreadId ?? null,
    sidechatSourceThreadId: thread.sidechatSourceThreadId ?? null,
    sidechatContext: thread.sidechatContext ?? null,
    sidechatLastActivityAt: thread.sidechatLastActivityAt ?? null,
    sidechatExpiredAt: thread.sidechatExpiredAt ?? null,
    lastKnownPr: thread.lastKnownPr ?? null,
    pullRequests: thread.pullRequests ?? [],
    handoff: thread.handoff ?? null,
    ...(thread.latestReplyPreview !== undefined
      ? { latestReplyPreview: thread.latestReplyPreview }
      : {}),
  };
  if (previous && sidebarThreadSummariesEqual(previous, nextSummary)) {
    return previous;
  }
  return nextSummary;
}

/**
 * The thread-id registry a full resync should install, reusing the previous array when it already
 * says the same thing.
 *
 * Both full-sync paths used to seed `threadIds: []` and let `ensureThreadRegistered` append id by
 * id. That copied the whole array once per thread — quadratic memory traffic in the thread count —
 * and, worse, guaranteed a brand-new array reference on every single snapshot even when not one id
 * had moved. Every consumer memoizing on `state.threadIds` therefore recomputed on each snapshot,
 * and the "nothing changed" fast path in `syncServerReadModel` could never fire, because its
 * identity check on this exact field always failed.
 *
 * Seeding the finished order up front makes the loop's `ensureThreadRegistered` calls no-ops, so
 * the reference survives whenever the set and the order of threads survive.
 */
function reuseThreadIdRegistry(
  previous: ThreadId[] | undefined,
  nextThreadIds: ReadonlySet<ThreadId>,
): ThreadId[] {
  if (previous && previous.length === nextThreadIds.size) {
    let index = 0;
    let identical = true;
    for (const threadId of nextThreadIds) {
      if (previous[index] !== threadId) {
        identical = false;
        break;
      }
      index += 1;
    }
    if (identical) {
      return previous;
    }
  }
  return [...nextThreadIds];
}

function ensureThreadRegistered(state: AppState, threadId: ThreadId): AppState {
  const threadIds = state.threadIds ?? EMPTY_THREAD_IDS;
  if (threadIds.includes(threadId)) {
    return state;
  }
  return {
    ...state,
    threadIds: [...threadIds, threadId],
  };
}

function retainThreadScopedRecord<T>(
  record: Record<ThreadId, T> | undefined,
  nextThreadIds: ReadonlySet<ThreadId>,
): Record<ThreadId, T> {
  if (!record) {
    return {};
  }
  let changed = false;
  for (const threadId in record) {
    if (Object.hasOwn(record, threadId) && !nextThreadIds.has(threadId as ThreadId)) {
      changed = true;
      break;
    }
  }
  if (!changed) {
    return record;
  }
  const nextRecord: Record<ThreadId, T> = {};
  for (const threadId in record) {
    if (Object.hasOwn(record, threadId) && nextThreadIds.has(threadId as ThreadId)) {
      nextRecord[threadId as ThreadId] = record[threadId as ThreadId] as T;
    }
  }
  return nextRecord;
}

/**
 * The per-entry "keep the object already stored, or take the new one" rule for the three
 * thread-keyed shell slices.
 *
 * Both writers below need it: `writeThreadShellProjection` upserts a single thread into the
 * existing records, `rebuildThreadShellRecords` builds all three from scratch for a snapshot.
 * Keeping the rule in one place is what makes their outputs comparable — a thread that did not
 * actually change has to yield the same object either way, or a snapshot arriving after an event
 * would swap references that consumers memoize on for no reason.
 */
function resolveShellEntry(previous: ThreadShell | undefined, next: ThreadShell): ThreadShell {
  return previous !== undefined && threadShellsEqual(previous, next) ? previous : next;
}

/**
 * `undefined` here means "store no key at all", not "store `undefined`".
 *
 * A thread without a session is represented by an absent key rather than an explicit `null`, so the
 * event path and the snapshot path agree on the record's shape and not just on what it says — two
 * records that differ only in that detail compare unequal and force a needless rebuild downstream.
 * `threadDerivation` reads both back as `null`.
 */
function resolveSessionEntry(
  previous: ThreadSession | null | undefined,
  next: ThreadSession | null,
): ThreadSession | undefined {
  if (next === null) {
    return undefined;
  }
  return previous != null && threadSessionsEqual(previous, next) ? previous : next;
}

function resolveTurnStateEntry(
  previous: ThreadTurnState | undefined,
  next: ThreadTurnState,
): ThreadTurnState {
  return previous !== undefined && threadTurnStatesEqual(previous, next) ? previous : next;
}

function writeThreadShellProjection(
  state: AppState,
  nextThread: {
    shell: ThreadShell;
    session: ThreadSession | null;
    turnState: ThreadTurnState;
  },
): AppState {
  const threadId = nextThread.shell.id;
  let nextState = ensureThreadRegistered(state, threadId);

  const previousShellById = nextState.threadShellById ?? EMPTY_THREAD_SHELL_BY_ID;
  const shell = resolveShellEntry(previousShellById[threadId], nextThread.shell);
  if (shell !== previousShellById[threadId]) {
    nextState = {
      ...nextState,
      threadShellById: { ...previousShellById, [threadId]: shell },
    };
  }

  const previousSessionById = nextState.threadSessionById ?? EMPTY_THREAD_SESSION_BY_ID;
  const previousSession = previousSessionById[threadId];
  const session = resolveSessionEntry(previousSession, nextThread.session);
  if (session !== previousSession) {
    const threadSessionById = { ...previousSessionById };
    if (session === undefined) {
      delete threadSessionById[threadId];
    } else {
      threadSessionById[threadId] = session;
    }
    nextState = { ...nextState, threadSessionById };
  }

  const previousTurnStateById = nextState.threadTurnStateById ?? EMPTY_THREAD_TURN_STATE_BY_ID;
  const turnState = resolveTurnStateEntry(previousTurnStateById[threadId], nextThread.turnState);
  if (turnState !== previousTurnStateById[threadId]) {
    nextState = {
      ...nextState,
      threadTurnStateById: { ...previousTurnStateById, [threadId]: turnState },
    };
  }

  return nextState;
}

/**
 * Rebuilds the three thread-keyed shell records for a full snapshot in a single pass.
 *
 * `writeThreadShellProjection` is the right shape for a single upserted thread, but a full snapshot
 * used to run it once per thread against records this function had just emptied. Every equality
 * guard therefore failed by construction, so each of the three records was re-spread for every
 * thread: O(n²) property copies per snapshot. Measured on this projection, a snapshot cost 1.3 ms at
 * 200 threads, 59.5 ms at 1000 and 418 ms at 2000 — the last two are a visible main-thread stall on
 * every shell push. Accumulating into three plain objects and comparing once at the end brings the
 * same work to 0.26 ms / 2.4 ms / 4.0 ms.
 *
 * Each entry goes through the same `resolve*Entry` rule the per-thread writer uses, so the two
 * paths cannot drift: a thread that did not change keeps the object already stored, and a thread
 * without a session leaves no key behind. Reusing the previous object per entry is also what lets
 * the whole record be returned by reference when a snapshot changes nothing.
 */
function rebuildThreadShellRecords(
  state: AppState,
  snapshotThreads: readonly OrchestrationShellSnapshot["threads"][number][],
  snapshotSequence: number,
): {
  threadShellById: Record<ThreadId, ThreadShell>;
  threadSessionById: Record<ThreadId, ThreadSession | null>;
  threadTurnStateById: Record<ThreadId, ThreadTurnState>;
} {
  const previousShellById = state.threadShellById ?? EMPTY_THREAD_SHELL_BY_ID;
  const previousSessionById = state.threadSessionById ?? EMPTY_THREAD_SESSION_BY_ID;
  const previousTurnStateById = state.threadTurnStateById ?? EMPTY_THREAD_TURN_STATE_BY_ID;

  const threadShellById = {} as Record<ThreadId, ThreadShell>;
  const threadSessionById = {} as Record<ThreadId, ThreadSession | null>;
  const threadTurnStateById = {} as Record<ThreadId, ThreadTurnState>;

  for (let index = 0; index < snapshotThreads.length; index += 1) {
    const thread = snapshotThreads[index]!;
    const previousShell = previousShellById[thread.id];
    const previousSession = previousSessionById[thread.id];
    const previousTurnState = previousTurnStateById[thread.id];
    const next = normalizeThreadShellSnapshotFromSlices(
      thread,
      previousShell,
      previousSession,
      previousTurnState,
      thread.claudeCacheReview != null ||
        previousShell?.claudeCacheReviewSequence !== undefined ||
        thread.snoozedUntil != null ||
        thread.snoozeReminderAt != null ||
        previousShell?.snoozeSequence !== undefined
        ? snapshotSequence
        : undefined,
      { restoringSession: true },
    );
    const threadId = next.shell.id;

    threadShellById[threadId] = resolveShellEntry(previousShell, next.shell);

    const session = resolveSessionEntry(previousSession, next.session);
    if (session !== undefined) {
      threadSessionById[threadId] = session;
    }

    threadTurnStateById[threadId] = resolveTurnStateEntry(previousTurnState, next.turnState);
  }

  return {
    threadShellById: recordsShallowEqual(previousShellById, threadShellById)
      ? previousShellById
      : threadShellById,
    threadSessionById: recordsShallowEqual(previousSessionById, threadSessionById)
      ? previousSessionById
      : threadSessionById,
    threadTurnStateById: recordsShallowEqual(previousTurnStateById, threadTurnStateById)
      ? previousTurnStateById
      : threadTurnStateById,
  };
}

function writeThreadDetailSyncState(
  state: AppState,
  threadId: ThreadId,
  syncState: ThreadDetailSyncState,
): AppState {
  if (state.threadDetailSyncById?.[threadId] === syncState) {
    return state;
  }
  return {
    ...state,
    threadDetailSyncById: {
      ...state.threadDetailSyncById,
      [threadId]: syncState,
    },
  };
}

function clearThreadDetailSyncState(state: AppState, threadId: ThreadId): AppState {
  // Single-thread detail-wipe choke point: every transition that removes or
  // invalidates a thread's cached detail (removeThreadState, eviction, sync
  // failure reset) funnels through here, so this is where the resume-cursor
  // invariant is enforced — wiped detail must never leave a cursor that would
  // let a resubscribe gap-replay on top of missing history. The full-sync
  // paths cover their bulk invalidations separately: the shell snapshot prunes
  // with `retainThreadDetailResumeCursors`, the read-model resync resets all.
  clearThreadDetailResumeCursor(threadId);
  if (
    !Object.hasOwn(state.threadDetailSyncById ?? {}, threadId) &&
    !Object.hasOwn(state.threadDetailRevisionSequenceById ?? {}, threadId)
  ) {
    return state;
  }
  const { [threadId]: _removed, ...threadDetailSyncById } = state.threadDetailSyncById ?? {};
  const { [threadId]: _revision, ...threadDetailRevisionSequenceById } =
    state.threadDetailRevisionSequenceById ?? {};
  return { ...state, threadDetailSyncById, threadDetailRevisionSequenceById };
}

export function markThreadDetailSyncFailedInClientState(
  state: AppState,
  threadId: ThreadId,
): AppState {
  // A "synced" thread downgrades too: the caller reports a terminally dead
  // stream, and keeping "synced" would let the client treat frozen cached
  // detail as live. Cached timeline entries keep rendering regardless
  // (resolveThreadDetailHydration treats a populated timeline as ready), so
  // the downgrade only surfaces the failure, it never blanks applied detail.
  return writeThreadDetailSyncState(state, threadId, "failed");
}

export function clearThreadDetailSyncFailureInClientState(
  state: AppState,
  threadId: ThreadId,
): AppState {
  if (state.threadDetailSyncById?.[threadId] !== "failed") {
    return state;
  }
  return clearThreadDetailSyncState(state, threadId);
}

function writeThreadState(state: AppState, nextThread: Thread, previousThread?: Thread): AppState {
  const nextShell = toThreadShell(nextThread);
  const nextTurnState = toThreadTurnState(nextThread);
  const previousShell = state.threadShellById?.[nextThread.id];
  const previousTurnState = state.threadTurnStateById?.[nextThread.id];

  let nextState = ensureThreadRegistered(state, nextThread.id);

  if (!threadShellsEqual(previousShell, nextShell)) {
    nextState = {
      ...nextState,
      threadShellById: {
        ...(nextState.threadShellById ?? EMPTY_THREAD_SHELL_BY_ID),
        [nextThread.id]: nextShell,
      },
    };
  }

  if (!threadSessionsEqual(previousThread?.session ?? null, nextThread.session)) {
    nextState = {
      ...nextState,
      threadSessionById: {
        ...(nextState.threadSessionById ?? EMPTY_THREAD_SESSION_BY_ID),
        [nextThread.id]: nextThread.session,
      },
    };
  }

  if (!threadTurnStatesEqual(previousTurnState, nextTurnState)) {
    nextState = {
      ...nextState,
      threadTurnStateById: {
        ...(nextState.threadTurnStateById ?? EMPTY_THREAD_TURN_STATE_BY_ID),
        [nextThread.id]: nextTurnState,
      },
    };
  }

  if (previousThread?.messages !== nextThread.messages) {
    const previousIds = nextState.messageIdsByThreadId?.[nextThread.id];
    const previousById = nextState.messageByThreadId?.[nextThread.id];
    const slice = buildNormalizedSlice(
      nextThread.messages,
      messageId,
      previousThread?.messages,
      previousIds,
      previousById,
    );
    primeSliceCollection(slice, nextThread.messages);
    if (slice.ids !== previousIds) {
      nextState = {
        ...nextState,
        messageIdsByThreadId: {
          ...(nextState.messageIdsByThreadId ?? EMPTY_MESSAGE_IDS_BY_THREAD),
          [nextThread.id]: slice.ids,
        },
      };
    }
    if (slice.byId !== previousById) {
      nextState = {
        ...nextState,
        messageByThreadId: {
          ...(nextState.messageByThreadId ?? EMPTY_MESSAGE_BY_THREAD),
          [nextThread.id]: slice.byId,
        },
      };
    }
  }

  if (previousThread?.activities !== nextThread.activities) {
    const previousIds = nextState.activityIdsByThreadId?.[nextThread.id];
    const previousById = nextState.activityByThreadId?.[nextThread.id];
    const activities = capThreadActivities(
      dedupeActivitiesByIdAfterAppend(
        nextThread.activities,
        previousThread?.activities,
        previousById,
      ),
    );
    const slice = buildNormalizedSlice(
      activities,
      activityId,
      previousThread?.activities,
      previousIds,
      previousById,
    );
    primeSliceCollection(slice, activities);
    if (slice.ids !== previousIds) {
      nextState = {
        ...nextState,
        activityIdsByThreadId: {
          ...(nextState.activityIdsByThreadId ?? EMPTY_ACTIVITY_IDS_BY_THREAD),
          [nextThread.id]: slice.ids,
        },
      };
    }
    if (slice.byId !== previousById) {
      nextState = {
        ...nextState,
        activityByThreadId: {
          ...(nextState.activityByThreadId ?? EMPTY_ACTIVITY_BY_THREAD),
          [nextThread.id]: slice.byId,
        },
      };
    }
  }

  if (previousThread?.proposedPlans !== nextThread.proposedPlans) {
    const previousIds = nextState.proposedPlanIdsByThreadId?.[nextThread.id];
    const previousById = nextState.proposedPlanByThreadId?.[nextThread.id];
    const slice = buildNormalizedSlice(
      nextThread.proposedPlans,
      proposedPlanId,
      previousThread?.proposedPlans,
      previousIds,
      previousById,
    );
    primeSliceCollection(slice, nextThread.proposedPlans);
    if (slice.ids !== previousIds) {
      nextState = {
        ...nextState,
        proposedPlanIdsByThreadId: {
          ...(nextState.proposedPlanIdsByThreadId ?? EMPTY_PROPOSED_PLAN_IDS_BY_THREAD),
          [nextThread.id]: slice.ids,
        },
      };
    }
    if (slice.byId !== previousById) {
      nextState = {
        ...nextState,
        proposedPlanByThreadId: {
          ...(nextState.proposedPlanByThreadId ?? EMPTY_PROPOSED_PLAN_BY_THREAD),
          [nextThread.id]: slice.byId,
        },
      };
    }
  }

  if (previousThread?.turnDiffSummaries !== nextThread.turnDiffSummaries) {
    const previousIds = nextState.turnDiffIdsByThreadId?.[nextThread.id];
    const previousById = nextState.turnDiffSummaryByThreadId?.[nextThread.id];
    const slice = buildNormalizedSlice(
      nextThread.turnDiffSummaries,
      turnDiffId,
      previousThread?.turnDiffSummaries,
      previousIds,
      previousById,
    );
    primeSliceCollection(slice, nextThread.turnDiffSummaries);
    if (slice.ids !== previousIds) {
      nextState = {
        ...nextState,
        turnDiffIdsByThreadId: {
          ...(nextState.turnDiffIdsByThreadId ?? EMPTY_TURN_DIFF_IDS_BY_THREAD),
          [nextThread.id]: slice.ids,
        },
      };
    }
    if (slice.byId !== previousById) {
      nextState = {
        ...nextState,
        turnDiffSummaryByThreadId: {
          ...(nextState.turnDiffSummaryByThreadId ?? EMPTY_TURN_DIFF_BY_THREAD),
          [nextThread.id]: slice.byId,
        },
      };
    }
  }

  return nextState;
}

const EMPTY_STRING_SET: ReadonlySet<string> = new Set();

function writeThreadStatesBatch(
  state: AppState,
  nextThreads: readonly Thread[],
  previousState: AppState,
): AppState {
  if (nextThreads.length === 0) {
    return state;
  }

  let threadShellById = state.threadShellById;
  let threadShellCopied = false;
  let threadSessionById = state.threadSessionById;
  let threadSessionCopied = false;
  let threadTurnStateById = state.threadTurnStateById;
  let threadTurnStateCopied = false;
  let messageIdsByThreadId = state.messageIdsByThreadId;
  let messageIdsCopied = false;
  let messageByThreadId = state.messageByThreadId;
  let messageByCopied = false;
  let activityIdsByThreadId = state.activityIdsByThreadId;
  let activityIdsCopied = false;
  let activityByThreadId = state.activityByThreadId;
  let activityByCopied = false;
  let proposedPlanIdsByThreadId = state.proposedPlanIdsByThreadId;
  let proposedPlanIdsCopied = false;
  let proposedPlanByThreadId = state.proposedPlanByThreadId;
  let proposedPlanByCopied = false;
  let turnDiffIdsByThreadId = state.turnDiffIdsByThreadId;
  let turnDiffIdsCopied = false;
  let turnDiffSummaryByThreadId = state.turnDiffSummaryByThreadId;
  let turnDiffSummaryCopied = false;
  let threadDetailSyncById = state.threadDetailSyncById;
  let threadDetailSyncCopied = false;

  for (const nextThread of nextThreads) {
    const threadId = nextThread.id;
    const previousThread = getThreadFromState(previousState, threadId);
    const nextShell = toThreadShell(nextThread);
    const nextTurnState = toThreadTurnState(nextThread);
    const previousShell = threadShellById?.[threadId];
    const previousTurnState = threadTurnStateById?.[threadId];

    if (!threadShellsEqual(previousShell, nextShell)) {
      if (!threadShellCopied) {
        threadShellById = { ...(threadShellById ?? EMPTY_THREAD_SHELL_BY_ID) };
        threadShellCopied = true;
      }
      threadShellById![threadId] = nextShell;
    }

    if (!threadSessionsEqual(previousThread?.session ?? null, nextThread.session)) {
      if (!threadSessionCopied) {
        threadSessionById = { ...(threadSessionById ?? EMPTY_THREAD_SESSION_BY_ID) };
        threadSessionCopied = true;
      }
      threadSessionById![threadId] = nextThread.session;
    }

    if (!threadTurnStatesEqual(previousTurnState, nextTurnState)) {
      if (!threadTurnStateCopied) {
        threadTurnStateById = { ...(threadTurnStateById ?? EMPTY_THREAD_TURN_STATE_BY_ID) };
        threadTurnStateCopied = true;
      }
      threadTurnStateById![threadId] = nextTurnState;
    }

    if (previousThread?.messages !== nextThread.messages) {
      const previousIds = messageIdsByThreadId?.[threadId];
      const previousById = messageByThreadId?.[threadId];
      const slice = buildNormalizedSlice(
        nextThread.messages,
        messageId,
        previousThread?.messages,
        previousIds,
        previousById,
      );
      primeSliceCollection(slice, nextThread.messages);
      if (slice.ids !== previousIds) {
        if (!messageIdsCopied) {
          messageIdsByThreadId = { ...(messageIdsByThreadId ?? EMPTY_MESSAGE_IDS_BY_THREAD) };
          messageIdsCopied = true;
        }
        messageIdsByThreadId![threadId] = slice.ids;
      }
      if (slice.byId !== previousById) {
        if (!messageByCopied) {
          messageByThreadId = { ...(messageByThreadId ?? EMPTY_MESSAGE_BY_THREAD) };
          messageByCopied = true;
        }
        messageByThreadId![threadId] = slice.byId;
      }
    }

    if (previousThread?.activities !== nextThread.activities) {
      const previousIds = activityIdsByThreadId?.[threadId];
      const previousById = activityByThreadId?.[threadId];
      const activities = capThreadActivities(
        dedupeActivitiesByIdAfterAppend(
          nextThread.activities,
          previousThread?.activities,
          previousById,
        ),
      );
      const slice = buildNormalizedSlice(
        activities,
        activityId,
        previousThread?.activities,
        previousIds,
        previousById,
      );
      primeSliceCollection(slice, activities);
      if (slice.ids !== previousIds) {
        if (!activityIdsCopied) {
          activityIdsByThreadId = { ...(activityIdsByThreadId ?? EMPTY_ACTIVITY_IDS_BY_THREAD) };
          activityIdsCopied = true;
        }
        activityIdsByThreadId![threadId] = slice.ids;
      }
      if (slice.byId !== previousById) {
        if (!activityByCopied) {
          activityByThreadId = { ...(activityByThreadId ?? EMPTY_ACTIVITY_BY_THREAD) };
          activityByCopied = true;
        }
        activityByThreadId![threadId] = slice.byId;
      }
    }

    if (previousThread?.proposedPlans !== nextThread.proposedPlans) {
      const previousIds = proposedPlanIdsByThreadId?.[threadId];
      const previousById = proposedPlanByThreadId?.[threadId];
      const slice = buildNormalizedSlice(
        nextThread.proposedPlans,
        proposedPlanId,
        previousThread?.proposedPlans,
        previousIds,
        previousById,
      );
      primeSliceCollection(slice, nextThread.proposedPlans);
      if (slice.ids !== previousIds) {
        if (!proposedPlanIdsCopied) {
          proposedPlanIdsByThreadId = {
            ...(proposedPlanIdsByThreadId ?? EMPTY_PROPOSED_PLAN_IDS_BY_THREAD),
          };
          proposedPlanIdsCopied = true;
        }
        proposedPlanIdsByThreadId![threadId] = slice.ids;
      }
      if (slice.byId !== previousById) {
        if (!proposedPlanByCopied) {
          proposedPlanByThreadId = {
            ...(proposedPlanByThreadId ?? EMPTY_PROPOSED_PLAN_BY_THREAD),
          };
          proposedPlanByCopied = true;
        }
        proposedPlanByThreadId![threadId] = slice.byId;
      }
    }

    if (previousThread?.turnDiffSummaries !== nextThread.turnDiffSummaries) {
      const previousIds = turnDiffIdsByThreadId?.[threadId];
      const previousById = turnDiffSummaryByThreadId?.[threadId];
      const slice = buildNormalizedSlice(
        nextThread.turnDiffSummaries,
        turnDiffId,
        previousThread?.turnDiffSummaries,
        previousIds,
        previousById,
      );
      primeSliceCollection(slice, nextThread.turnDiffSummaries);
      if (slice.ids !== previousIds) {
        if (!turnDiffIdsCopied) {
          turnDiffIdsByThreadId = { ...(turnDiffIdsByThreadId ?? EMPTY_TURN_DIFF_IDS_BY_THREAD) };
          turnDiffIdsCopied = true;
        }
        turnDiffIdsByThreadId![threadId] = slice.ids;
      }
      if (slice.byId !== previousById) {
        if (!turnDiffSummaryCopied) {
          turnDiffSummaryByThreadId = {
            ...(turnDiffSummaryByThreadId ?? EMPTY_TURN_DIFF_BY_THREAD),
          };
          turnDiffSummaryCopied = true;
        }
        turnDiffSummaryByThreadId![threadId] = slice.byId;
      }
    }

    if (threadDetailSyncById?.[threadId] !== "synced") {
      if (!threadDetailSyncCopied) {
        threadDetailSyncById = Object.assign({}, state.threadDetailSyncById);
        threadDetailSyncCopied = true;
      }
      threadDetailSyncById![threadId] = "synced";
    }
  }

  if (
    !threadShellCopied &&
    !threadSessionCopied &&
    !threadTurnStateCopied &&
    !messageIdsCopied &&
    !messageByCopied &&
    !activityIdsCopied &&
    !activityByCopied &&
    !proposedPlanIdsCopied &&
    !proposedPlanByCopied &&
    !turnDiffIdsCopied &&
    !turnDiffSummaryCopied &&
    !threadDetailSyncCopied
  ) {
    return state;
  }

  return {
    ...state,
    ...(threadShellCopied ? { threadShellById } : {}),
    ...(threadSessionCopied ? { threadSessionById } : {}),
    ...(threadTurnStateCopied ? { threadTurnStateById } : {}),
    ...(messageIdsCopied ? { messageIdsByThreadId } : {}),
    ...(messageByCopied ? { messageByThreadId } : {}),
    ...(activityIdsCopied ? { activityIdsByThreadId } : {}),
    ...(activityByCopied ? { activityByThreadId } : {}),
    ...(proposedPlanIdsCopied ? { proposedPlanIdsByThreadId } : {}),
    ...(proposedPlanByCopied ? { proposedPlanByThreadId } : {}),
    ...(turnDiffIdsCopied ? { turnDiffIdsByThreadId } : {}),
    ...(turnDiffSummaryCopied ? { turnDiffSummaryByThreadId } : {}),
    ...(threadDetailSyncCopied ? { threadDetailSyncById } : {}),
  };
}

function removeThreadState(state: AppState, threadId: ThreadId): AppState {
  const { [threadId]: _removedShell, ...threadShellById } =
    state.threadShellById ?? EMPTY_THREAD_SHELL_BY_ID;
  const { [threadId]: _removedSession, ...threadSessionById } =
    state.threadSessionById ?? EMPTY_THREAD_SESSION_BY_ID;
  const { [threadId]: _removedTurnState, ...threadTurnStateById } =
    state.threadTurnStateById ?? EMPTY_THREAD_TURN_STATE_BY_ID;
  const { [threadId]: _removedMessageIds, ...messageIdsByThreadId } =
    state.messageIdsByThreadId ?? EMPTY_MESSAGE_IDS_BY_THREAD;
  const { [threadId]: _removedMessages, ...messageByThreadId } =
    state.messageByThreadId ?? EMPTY_MESSAGE_BY_THREAD;
  const { [threadId]: _removedActivityIds, ...activityIdsByThreadId } =
    state.activityIdsByThreadId ?? EMPTY_ACTIVITY_IDS_BY_THREAD;
  const { [threadId]: _removedActivities, ...activityByThreadId } =
    state.activityByThreadId ?? EMPTY_ACTIVITY_BY_THREAD;
  const { [threadId]: _removedPlanIds, ...proposedPlanIdsByThreadId } =
    state.proposedPlanIdsByThreadId ?? EMPTY_PROPOSED_PLAN_IDS_BY_THREAD;
  const { [threadId]: _removedPlans, ...proposedPlanByThreadId } =
    state.proposedPlanByThreadId ?? EMPTY_PROPOSED_PLAN_BY_THREAD;
  const { [threadId]: _removedDiffIds, ...turnDiffIdsByThreadId } =
    state.turnDiffIdsByThreadId ?? EMPTY_TURN_DIFF_IDS_BY_THREAD;
  const { [threadId]: _removedDiffs, ...turnDiffSummaryByThreadId } =
    state.turnDiffSummaryByThreadId ?? EMPTY_TURN_DIFF_BY_THREAD;
  const { [threadId]: _removedSummary, ...sidebarThreadSummaryById } =
    state.sidebarThreadSummaryById;
  const nextThreadIds = (state.threadIds ?? EMPTY_THREAD_IDS).filter((id) => id !== threadId);

  if (
    nextThreadIds === state.threadIds &&
    sidebarThreadSummaryById === state.sidebarThreadSummaryById
  ) {
    return clearThreadDetailSyncState(state, threadId);
  }

  return clearThreadDetailSyncState(
    {
      ...state,
      threadIds: nextThreadIds,
      threadShellById,
      threadSessionById,
      threadTurnStateById,
      messageIdsByThreadId,
      messageByThreadId,
      activityIdsByThreadId,
      activityByThreadId,
      proposedPlanIdsByThreadId,
      proposedPlanByThreadId,
      turnDiffIdsByThreadId,
      turnDiffSummaryByThreadId,
      sidebarThreadSummaryById,
    },
    threadId,
  );
}

export function evictThreadDetailFromClientState(state: AppState, threadId: ThreadId): AppState {
  const detailRecords = [
    state.messageIdsByThreadId,
    state.messageByThreadId,
    state.activityIdsByThreadId,
    state.activityByThreadId,
    state.proposedPlanIdsByThreadId,
    state.proposedPlanByThreadId,
    state.turnDiffIdsByThreadId,
    state.turnDiffSummaryByThreadId,
  ];
  const hasNormalizedDetail = detailRecords.some(
    (record) => record !== undefined && Object.hasOwn(record, threadId),
  );
  if (!hasNormalizedDetail) {
    // A sync flag without normalized detail is stale; clear it so hydration restarts cleanly.
    return clearThreadDetailSyncState(state, threadId);
  }

  const { [threadId]: _removedMessageIds, ...messageIdsByThreadId } =
    state.messageIdsByThreadId ?? EMPTY_MESSAGE_IDS_BY_THREAD;
  const { [threadId]: _removedMessages, ...messageByThreadId } =
    state.messageByThreadId ?? EMPTY_MESSAGE_BY_THREAD;
  const { [threadId]: _removedActivityIds, ...activityIdsByThreadId } =
    state.activityIdsByThreadId ?? EMPTY_ACTIVITY_IDS_BY_THREAD;
  const { [threadId]: _removedActivities, ...activityByThreadId } =
    state.activityByThreadId ?? EMPTY_ACTIVITY_BY_THREAD;
  const { [threadId]: _removedPlanIds, ...proposedPlanIdsByThreadId } =
    state.proposedPlanIdsByThreadId ?? EMPTY_PROPOSED_PLAN_IDS_BY_THREAD;
  const { [threadId]: _removedPlans, ...proposedPlanByThreadId } =
    state.proposedPlanByThreadId ?? EMPTY_PROPOSED_PLAN_BY_THREAD;
  const { [threadId]: _removedDiffIds, ...turnDiffIdsByThreadId } =
    state.turnDiffIdsByThreadId ?? EMPTY_TURN_DIFF_IDS_BY_THREAD;
  const { [threadId]: _removedDiffs, ...turnDiffSummaryByThreadId } =
    state.turnDiffSummaryByThreadId ?? EMPTY_TURN_DIFF_BY_THREAD;

  // Summary fields derived from the wiped detail (background work, live tail)
  // would otherwise keep their last value until an unrelated shell event lands.
  return commitThreadProjection(
    clearThreadDetailSyncState(
      {
        ...state,
        messageIdsByThreadId,
        messageByThreadId,
        activityIdsByThreadId,
        activityByThreadId,
        proposedPlanIdsByThreadId,
        proposedPlanByThreadId,
        turnDiffIdsByThreadId,
        turnDiffSummaryByThreadId,
      },
      threadId,
    ),
    threadId,
  );
}

/**
 * Sequence at (or after) which a deletion is guaranteed to be reflected in server snapshots.
 * When the deletion arrives as a domain event we know it exactly; for optimistic client-side
 * deletes we only have a lower bound — the delete cannot have been recorded before the newest
 * snapshot we have already integrated, so `shellSnapshotSequence + 1` is safe. Re-deleting keeps
 * the highest known sequence, because retiring later is always the safe direction.
 */
function nextTombstoneSequence<TId extends string>(
  tombstones: Record<TId, number> | undefined,
  id: TId,
  state: AppState,
  deletedAtSequence: number | undefined,
): number {
  const candidate = deletedAtSequence ?? (state.shellSnapshotSequence ?? 0) + 1;
  const existing = tombstones?.[id];
  return existing === undefined ? candidate : Math.max(existing, candidate);
}

/**
 * Retires tombstones the late-snapshot guard no longer needs.
 *
 * A tombstone only has to survive until an authoritative snapshot generated at or after the
 * deletion proves the row is gone. Snapshots older than that can still carry the deleted row, so
 * they must never retire it; that is what keeps the resurrection guard intact.
 */
function retireDeletionTombstones<TId extends string>(
  tombstones: Record<TId, number> | undefined,
  snapshotSequence: number,
  presentIds: ReadonlySet<string>,
): Record<TId, number> | undefined {
  if (tombstones === undefined) {
    return tombstones;
  }
  let retiredAny = false;
  const retained = {} as Record<TId, number>;
  for (const [id, deletedAtSequence] of Object.entries(tombstones) as [TId, number][]) {
    if (snapshotSequence >= deletedAtSequence && !presentIds.has(id)) {
      retiredAny = true;
      continue;
    }
    retained[id] = deletedAtSequence;
  }
  return retiredAny ? retained : tombstones;
}

/**
 * True when `snapshotSequence` predates the newest snapshot we have already integrated.
 *
 * Such a snapshot can still carry rows deleted after it was generated, and the tombstone that
 * would have filtered them may already have been retired by the newer snapshot — at which point
 * the row silently comes back. The tombstone map cannot tell "never deleted" from "deleted and
 * already confirmed gone", so the whole stale payload has to be rejected before it is merged.
 */
function isStaleSnapshot(state: AppState, snapshotSequence: number): boolean {
  return snapshotSequence < (state.shellSnapshotSequence ?? 0);
}

/**
 * Drops thread/project tombstones that `snapshot` has authoritatively confirmed absent.
 *
 * The sequence guard here only keeps retirement honest; it is not what stops a stale snapshot from
 * resurrecting a row. That is `isStaleSnapshot`, applied before any merge happens.
 */
function retireConfirmedDeletionTombstones(
  state: AppState,
  snapshotSequence: number,
  presentThreadIds: ReadonlySet<string>,
  presentProjectIds: ReadonlySet<string>,
): AppState {
  if (snapshotSequence < (state.shellSnapshotSequence ?? 0)) {
    return state;
  }
  const deletedThreadIdsById = retireDeletionTombstones(
    state.deletedThreadIdsById,
    snapshotSequence,
    presentThreadIds,
  );
  const deletedProjectIdsById = retireDeletionTombstones(
    state.deletedProjectIdsById,
    snapshotSequence,
    presentProjectIds,
  );
  if (
    deletedThreadIdsById === state.deletedThreadIdsById &&
    deletedProjectIdsById === state.deletedProjectIdsById
  ) {
    return state;
  }
  return {
    ...state,
    ...(deletedThreadIdsById !== undefined ? { deletedThreadIdsById } : {}),
    ...(deletedProjectIdsById !== undefined ? { deletedProjectIdsById } : {}),
  };
}

export function removeDeletedThreadFromClientState(
  state: AppState,
  threadId: ThreadId,
  deletedAtSequence?: number,
): AppState {
  const sequence = nextTombstoneSequence(
    state.deletedThreadIdsById,
    threadId,
    state,
    deletedAtSequence,
  );
  const deletedThreadIdsById =
    state.deletedThreadIdsById?.[threadId] === sequence
      ? state.deletedThreadIdsById
      : {
          ...state.deletedThreadIdsById,
          [threadId]: sequence,
        };
  const nextState = removeThreadState(state, threadId);
  return nextState.deletedThreadIdsById === deletedThreadIdsById
    ? nextState
    : {
        ...nextState,
        deletedThreadIdsById,
      };
}

function omitThreadScopedKeys<T>(
  record: Record<string, T> | undefined,
  removedIds: ReadonlySet<ThreadId>,
  fallback: Record<string, T>,
): Record<string, T> {
  if (!record) return fallback;
  let removedAny = false;
  for (const id of removedIds) {
    if (Object.hasOwn(record, id)) {
      removedAny = true;
      break;
    }
  }
  if (!removedAny) return record;
  const next: Record<string, T> = {};
  for (const key in record) {
    if (Object.hasOwn(record, key) && !removedIds.has(key as ThreadId)) {
      next[key] = record[key]!;
    }
  }
  return next;
}

function removeThreadsStateBatch(state: AppState, removedIds: ReadonlySet<ThreadId>): AppState {
  if (removedIds.size === 0) return state;
  if (removedIds.size === 1) {
    const onlyId = removedIds.values().next().value!;
    return removeThreadState(state, onlyId);
  }
  for (const threadId of removedIds) {
    clearThreadDetailResumeCursor(threadId);
  }
  const previousThreadIds = state.threadIds ?? EMPTY_THREAD_IDS;
  const nextThreadIds = previousThreadIds.filter((id) => !removedIds.has(id));
  const threadIdsChanged = nextThreadIds.length !== previousThreadIds.length;
  const sidebarThreadSummaryById = omitThreadScopedKeys(
    state.sidebarThreadSummaryById,
    removedIds,
    state.sidebarThreadSummaryById,
  );
  const threadDetailSyncById = omitThreadScopedKeys(
    state.threadDetailSyncById,
    removedIds,
    state.threadDetailSyncById ?? {},
  ) as Record<ThreadId, ThreadDetailSyncState>;
  const threadDetailRevisionSequenceById = omitThreadScopedKeys(
    state.threadDetailRevisionSequenceById,
    removedIds,
    state.threadDetailRevisionSequenceById ?? {},
  ) as Record<ThreadId, number>;
  if (
    !threadIdsChanged &&
    sidebarThreadSummaryById === state.sidebarThreadSummaryById &&
    threadDetailSyncById === state.threadDetailSyncById &&
    threadDetailRevisionSequenceById === state.threadDetailRevisionSequenceById
  ) {
    return state;
  }
  return {
    ...state,
    ...(threadIdsChanged ? { threadIds: nextThreadIds } : {}),
    threadShellById: omitThreadScopedKeys(
      state.threadShellById,
      removedIds,
      EMPTY_THREAD_SHELL_BY_ID,
    ) as Record<ThreadId, ThreadShell>,
    threadSessionById: omitThreadScopedKeys(
      state.threadSessionById,
      removedIds,
      EMPTY_THREAD_SESSION_BY_ID,
    ) as Record<ThreadId, ThreadSession | null>,
    threadTurnStateById: omitThreadScopedKeys(
      state.threadTurnStateById,
      removedIds,
      EMPTY_THREAD_TURN_STATE_BY_ID,
    ) as Record<ThreadId, ThreadTurnState>,
    messageIdsByThreadId: omitThreadScopedKeys(
      state.messageIdsByThreadId,
      removedIds,
      EMPTY_MESSAGE_IDS_BY_THREAD,
    ) as Record<ThreadId, MessageId[]>,
    messageByThreadId: omitThreadScopedKeys(
      state.messageByThreadId,
      removedIds,
      EMPTY_MESSAGE_BY_THREAD,
    ) as Record<ThreadId, Record<MessageId, ChatMessage>>,
    activityIdsByThreadId: omitThreadScopedKeys(
      state.activityIdsByThreadId,
      removedIds,
      EMPTY_ACTIVITY_IDS_BY_THREAD,
    ) as Record<ThreadId, string[]>,
    activityByThreadId: omitThreadScopedKeys(
      state.activityByThreadId,
      removedIds,
      EMPTY_ACTIVITY_BY_THREAD,
    ) as Record<ThreadId, Record<string, Thread["activities"][number]>>,
    proposedPlanIdsByThreadId: omitThreadScopedKeys(
      state.proposedPlanIdsByThreadId,
      removedIds,
      EMPTY_PROPOSED_PLAN_IDS_BY_THREAD,
    ) as Record<ThreadId, string[]>,
    proposedPlanByThreadId: omitThreadScopedKeys(
      state.proposedPlanByThreadId,
      removedIds,
      EMPTY_PROPOSED_PLAN_BY_THREAD,
    ) as Record<ThreadId, Record<string, Thread["proposedPlans"][number]>>,
    turnDiffIdsByThreadId: omitThreadScopedKeys(
      state.turnDiffIdsByThreadId,
      removedIds,
      EMPTY_TURN_DIFF_IDS_BY_THREAD,
    ) as Record<ThreadId, TurnId[]>,
    turnDiffSummaryByThreadId: omitThreadScopedKeys(
      state.turnDiffSummaryByThreadId,
      removedIds,
      EMPTY_TURN_DIFF_BY_THREAD,
    ) as Record<ThreadId, Record<TurnId, Thread["turnDiffSummaries"][number]>>,
    sidebarThreadSummaryById,
    threadDetailSyncById,
    threadDetailRevisionSequenceById,
  };
}

function removeProjectState(state: AppState, projectId: Project["id"]): AppState {
  const threadIds = new Set<ThreadId>();
  for (const shell of Object.values(state.threadShellById ?? EMPTY_THREAD_SHELL_BY_ID)) {
    if (shell.projectId === projectId) {
      threadIds.add(shell.id);
    }
  }

  const removedProject = state.projects.find((project) => project.id === projectId);
  if (removedProject) {
    forgetProjectState(removedProject.cwd);
  }

  const nextProjects = state.projects.some((project) => project.id === projectId)
    ? state.projects.filter((project) => project.id !== projectId)
    : state.projects;
  const nextState = removeThreadsStateBatch(state, threadIds);

  if (nextProjects === state.projects && nextState === state) {
    return state;
  }

  return nextProjects === nextState.projects
    ? nextState
    : {
        ...nextState,
        projects: nextProjects,
      };
}

export function removeDeletedProjectFromClientState(
  state: AppState,
  projectId: Project["id"],
  deletedAtSequence?: number,
): AppState {
  const sequence = nextTombstoneSequence(
    state.deletedProjectIdsById,
    projectId,
    state,
    deletedAtSequence,
  );
  const deletedProjectIdsById =
    state.deletedProjectIdsById?.[projectId] === sequence
      ? state.deletedProjectIdsById
      : {
          ...state.deletedProjectIdsById,
          [projectId]: sequence,
        };
  const nextState = removeProjectState(state, projectId);
  return nextState.deletedProjectIdsById === deletedProjectIdsById
    ? nextState
    : {
        ...nextState,
        deletedProjectIdsById,
      };
}

function commitThreadProjection(
  state: AppState,
  threadId: ThreadId,
  options?: {
    updateSidebarSummary?: boolean;
  },
): AppState {
  const shouldUpdateSidebarSummary = options?.updateSidebarSummary ?? true;
  const previousSummary = state.sidebarThreadSummaryById[threadId];
  // Skip deriving the thread entirely when the summary is pinned to its previous value —
  // this runs on the streaming hot path where most flushes change no summary input.
  if (!shouldUpdateSidebarSummary && previousSummary !== undefined) {
    return state;
  }

  const nextThread = getThreadFromState(state, threadId);
  if (!nextThread) {
    return state;
  }

  const nextSummary = buildSidebarThreadSummary(nextThread, previousSummary);

  if (nextSummary === previousSummary) {
    return state;
  }

  return {
    ...state,
    sidebarThreadSummaryById:
      nextSummary === previousSummary || nextSummary === undefined
        ? state.sidebarThreadSummaryById
        : {
            ...state.sidebarThreadSummaryById,
            [threadId]: nextSummary,
          },
  };
}

function deriveThreadStateSignals(
  thread: Thread,
): Pick<
  Thread,
  | "latestUserMessageAt"
  | "latestHumanMessageAt"
  | "hasPendingApprovals"
  | "hasPendingUserInput"
  | "hasActionableProposedPlan"
> {
  const metadata = deriveThreadSummaryMetadata({
    messages: thread.messages,
    activities: thread.activities,
    proposedPlans: thread.proposedPlans,
    latestTurn: thread.latestTurn,
  });
  const actionableInteractions = thread.pendingInteractions?.filter(
    (interaction) => interaction.status === "pending" || interaction.status === "retryable",
  );
  return {
    latestUserMessageAt: metadata.latestUserMessageAt,
    latestHumanMessageAt:
      thread.latestHumanMessageAt !== undefined
        ? thread.latestHumanMessageAt
        : metadata.latestHumanMessageAt,
    hasPendingApprovals:
      actionableInteractions?.some((interaction) => interaction.interactionKind === "approval") ??
      metadata.hasPendingApprovals,
    hasPendingUserInput:
      actionableInteractions?.some((interaction) => interaction.interactionKind === "userInput") ??
      metadata.hasPendingUserInput,
    hasActionableProposedPlan: metadata.hasActionableProposedPlan,
  };
}

function withDerivedThreadStateSignals(thread: Thread): Thread {
  const nextSignals = deriveThreadStateSignals(thread);
  if (
    thread.latestUserMessageAt === nextSignals.latestUserMessageAt &&
    thread.latestHumanMessageAt === nextSignals.latestHumanMessageAt &&
    thread.hasPendingApprovals === nextSignals.hasPendingApprovals &&
    thread.hasPendingUserInput === nextSignals.hasPendingUserInput &&
    thread.hasActionableProposedPlan === nextSignals.hasActionableProposedPlan
  ) {
    return thread;
  }
  return {
    ...thread,
    ...nextSignals,
  };
}

export function applyThreadUpdate(
  state: AppState,
  threadId: ThreadId,
  updater: (thread: Thread) => Thread,
  options?: {
    recomputeSummarySignals?: boolean;
    updateSidebarSummary?: boolean;
  },
): AppState {
  const currentThread = getThreadFromState(state, threadId);
  if (!currentThread) {
    return state;
  }
  const updatedThread =
    options?.recomputeSummarySignals === false
      ? updater(currentThread)
      : withDerivedThreadStateSignals(updater(currentThread));
  if (updatedThread === currentThread) {
    return state;
  }
  return commitThreadProjection(writeThreadState(state, updatedThread, currentThread), threadId, {
    updateSidebarSummary: options?.updateSidebarSummary ?? true,
  });
}

function rebuildSidebarThreadSummaries(
  previousState: AppState,
  normalizedState: AppState,
): Record<string, SidebarThreadSummary> {
  const threadIds = normalizedState.threadIds ?? EMPTY_THREAD_IDS;
  const prevSummaries = previousState.sidebarThreadSummaryById;
  const allThreadSlicesUnchanged =
    normalizedState.threadIds === previousState.threadIds &&
    normalizedState.threadShellById === previousState.threadShellById &&
    normalizedState.threadSessionById === previousState.threadSessionById &&
    normalizedState.threadTurnStateById === previousState.threadTurnStateById &&
    normalizedState.messageIdsByThreadId === previousState.messageIdsByThreadId &&
    normalizedState.messageByThreadId === previousState.messageByThreadId &&
    normalizedState.activityIdsByThreadId === previousState.activityIdsByThreadId &&
    normalizedState.activityByThreadId === previousState.activityByThreadId &&
    normalizedState.proposedPlanIdsByThreadId === previousState.proposedPlanIdsByThreadId &&
    normalizedState.proposedPlanByThreadId === previousState.proposedPlanByThreadId;

  if (allThreadSlicesUnchanged) {
    let summaryCount = 0;
    let allPresent = true;
    for (let index = 0; index < threadIds.length; index += 1) {
      const threadId = threadIds[index]!;
      if (normalizedState.threadShellById?.[threadId] === undefined) continue;
      if (prevSummaries[threadId] === undefined) {
        allPresent = false;
        break;
      }
      summaryCount += 1;
    }
    if (allPresent && Object.keys(prevSummaries).length === summaryCount) {
      return prevSummaries;
    }
  }

  const nextSidebarThreadSummaryById: Record<string, SidebarThreadSummary> = {};
  for (let index = 0; index < threadIds.length; index += 1) {
    const threadId = threadIds[index]!;
    const previousSummary = prevSummaries[threadId];
    if (
      previousSummary !== undefined &&
      normalizedState.threadShellById?.[threadId] !== undefined &&
      normalizedState.threadShellById?.[threadId] === previousState.threadShellById?.[threadId] &&
      normalizedState.threadSessionById?.[threadId] ===
        previousState.threadSessionById?.[threadId] &&
      normalizedState.threadTurnStateById?.[threadId] ===
        previousState.threadTurnStateById?.[threadId] &&
      normalizedState.messageIdsByThreadId?.[threadId] ===
        previousState.messageIdsByThreadId?.[threadId] &&
      normalizedState.messageByThreadId?.[threadId] ===
        previousState.messageByThreadId?.[threadId] &&
      normalizedState.activityIdsByThreadId?.[threadId] ===
        previousState.activityIdsByThreadId?.[threadId] &&
      normalizedState.activityByThreadId?.[threadId] ===
        previousState.activityByThreadId?.[threadId] &&
      normalizedState.proposedPlanIdsByThreadId?.[threadId] ===
        previousState.proposedPlanIdsByThreadId?.[threadId] &&
      normalizedState.proposedPlanByThreadId?.[threadId] ===
        previousState.proposedPlanByThreadId?.[threadId]
    ) {
      nextSidebarThreadSummaryById[threadId] = previousSummary;
      continue;
    }
    const thread = getThreadFromState(normalizedState, threadId);
    if (!thread) continue;
    nextSidebarThreadSummaryById[threadId] = buildSidebarThreadSummary(thread, previousSummary);
  }
  return recordsShallowEqual(prevSummaries, nextSidebarThreadSummaryById)
    ? prevSummaries
    : nextSidebarThreadSummaryById;
}

export function syncServerShellSnapshot(
  state: AppState,
  snapshot: OrchestrationShellSnapshot,
): AppState {
  if (isStaleSnapshot(state, snapshot.snapshotSequence)) {
    return state;
  }
  rememberProjectState(state.projects);
  const deletedProjectIdsById = state.deletedProjectIdsById ?? {};
  const deletedThreadIdsById = state.deletedThreadIdsById ?? {};
  const snapshotThreads = snapshot.threads.filter(
    (thread) =>
      deletedProjectIdsById[thread.projectId] === undefined &&
      deletedThreadIdsById[thread.id] === undefined,
  );
  const snapshotProjects = snapshot.projects.filter(
    (project) => deletedProjectIdsById[project.id] === undefined,
  );
  // The snapshot is the authoritative project set; drop remembered UI state that
  // cannot match it before the new projects are normalized and remembered.
  resetStaleRememberedProjectState(
    new Set(snapshotProjects.map((project) => projectCwdKey(project.workspaceRoot))),
  );
  const spaces = mapSpaces(snapshot.spaces ?? [], state.spaces ?? []);
  const projects = mapProjects(snapshotProjects, state.projects);
  rememberProjectState(projects);
  const nextThreadIds = new Set(snapshotThreads.map((thread) => thread.id));
  // The retains below prune detail slices down to the snapshot's threads; any
  // resume cursor for a pruned thread must fall with its detail.
  retainThreadDetailResumeCursors(nextThreadIds);

  const normalizedState: AppState = {
    ...state,
    threadIds: reuseThreadIdRegistry(state.threadIds, nextThreadIds),
    ...rebuildThreadShellRecords(state, snapshotThreads, snapshot.snapshotSequence),
    messageIdsByThreadId: retainThreadScopedRecord(state.messageIdsByThreadId, nextThreadIds),
    messageByThreadId: retainThreadScopedRecord(state.messageByThreadId, nextThreadIds),
    activityIdsByThreadId: retainThreadScopedRecord(state.activityIdsByThreadId, nextThreadIds),
    activityByThreadId: retainThreadScopedRecord(state.activityByThreadId, nextThreadIds),
    proposedPlanIdsByThreadId: retainThreadScopedRecord(
      state.proposedPlanIdsByThreadId,
      nextThreadIds,
    ),
    proposedPlanByThreadId: retainThreadScopedRecord(state.proposedPlanByThreadId, nextThreadIds),
    turnDiffIdsByThreadId: retainThreadScopedRecord(state.turnDiffIdsByThreadId, nextThreadIds),
    turnDiffSummaryByThreadId: retainThreadScopedRecord(
      state.turnDiffSummaryByThreadId,
      nextThreadIds,
    ),
    threadDetailSyncById: retainThreadScopedRecord(state.threadDetailSyncById, nextThreadIds),
    threadDetailRevisionSequenceById: retainThreadScopedRecord(
      state.threadDetailRevisionSequenceById,
      nextThreadIds,
    ),
  };

  const sidebarThreadSummaryById = rebuildSidebarThreadSummaries(state, normalizedState);

  const presentThreadIds =
    state.deletedThreadIdsById !== undefined
      ? new Set(snapshot.threads.map((thread) => thread.id))
      : EMPTY_STRING_SET;
  const presentProjectIds =
    state.deletedProjectIdsById !== undefined
      ? new Set(snapshot.projects.map((project) => project.id))
      : EMPTY_STRING_SET;

  if (
    spaces === state.spaces &&
    projects === state.projects &&
    sidebarThreadSummaryById === state.sidebarThreadSummaryById &&
    normalizedState.threadIds === state.threadIds &&
    normalizedState.threadShellById === state.threadShellById &&
    normalizedState.threadSessionById === state.threadSessionById &&
    normalizedState.threadTurnStateById === state.threadTurnStateById &&
    normalizedState.messageIdsByThreadId === state.messageIdsByThreadId &&
    normalizedState.messageByThreadId === state.messageByThreadId &&
    normalizedState.activityIdsByThreadId === state.activityIdsByThreadId &&
    normalizedState.activityByThreadId === state.activityByThreadId &&
    normalizedState.proposedPlanIdsByThreadId === state.proposedPlanIdsByThreadId &&
    normalizedState.proposedPlanByThreadId === state.proposedPlanByThreadId &&
    normalizedState.turnDiffIdsByThreadId === state.turnDiffIdsByThreadId &&
    normalizedState.turnDiffSummaryByThreadId === state.turnDiffSummaryByThreadId &&
    normalizedState.threadDetailSyncById === state.threadDetailSyncById &&
    normalizedState.threadDetailRevisionSequenceById === state.threadDetailRevisionSequenceById &&
    state.threadsHydrated
  ) {
    const advanced =
      snapshot.snapshotSequence > (state.shellSnapshotSequence ?? 0)
        ? { ...state, shellSnapshotSequence: snapshot.snapshotSequence }
        : state;
    return retireConfirmedDeletionTombstones(
      advanced,
      snapshot.snapshotSequence,
      presentThreadIds,
      presentProjectIds,
    );
  }

  return retireConfirmedDeletionTombstones(
    {
      ...normalizedState,
      shellSnapshotSequence: Math.max(state.shellSnapshotSequence ?? 0, snapshot.snapshotSequence),
      spaces,
      projects,
      sidebarThreadSummaryById,
      threadsHydrated: true,
    },
    snapshot.snapshotSequence,
    presentThreadIds,
    presentProjectIds,
  );
}

function syncServerThreadDetailWithOptions(
  state: AppState,
  thread: ReadModelThread,
  options?: {
    updateSidebarSummary?: boolean;
    snapshotSequence?: number;
    replaceHistory?: boolean;
  },
): AppState {
  const previousThread = getThreadFromState(state, thread.id);
  const nextThreadDetail =
    options && !options.replaceHistory
      ? mergeReadModelThreadDetailWithLiveHotPath(thread, previousThread, options.snapshotSequence)
      : thread;
  return writeThreadDetailSyncState(
    commitThreadProjection(
      writeThreadState(
        state,
        normalizeThreadFromReadModel(nextThreadDetail, previousThread, options?.snapshotSequence, {
          restoringSession: !state.threadsHydrated,
        }),
        previousThread,
      ),
      thread.id,
      {
        updateSidebarSummary: false,
      },
    ),
    thread.id,
    "synced",
  );
}

export function syncServerThreadDetail(state: AppState, thread: ReadModelThread): AppState {
  if (
    state.deletedProjectIdsById?.[thread.projectId] !== undefined ||
    state.deletedThreadIdsById?.[thread.id] !== undefined
  ) {
    return removeThreadState(state, thread.id);
  }
  return syncServerThreadDetailWithOptions(state, thread);
}

export function syncServerThreadDetailHotPath(
  state: AppState,
  thread: ReadModelThread,
  snapshotSequence?: number,
  historyRevisionSequence?: number,
): AppState {
  if (
    state.deletedProjectIdsById?.[thread.projectId] !== undefined ||
    state.deletedThreadIdsById?.[thread.id] !== undefined
  ) {
    return removeThreadState(state, thread.id);
  }
  const previousRevision = state.threadDetailRevisionSequenceById?.[thread.id];
  const next = syncServerThreadDetailWithOptions(state, thread, {
    updateSidebarSummary: false,
    // Streaming text can legitimately be ahead of an ordinary projection. A
    // newly observed rollback is different: preserving those rows would revive
    // messages the server deliberately removed. Live rollback events also
    // advance this fence, so subsequent snapshots keep newer in-flight text.
    replaceHistory:
      previousRevision !== undefined &&
      historyRevisionSequence !== undefined &&
      historyRevisionSequence !== previousRevision,
    ...(snapshotSequence !== undefined ? { snapshotSequence } : {}),
  });
  if (historyRevisionSequence === undefined || historyRevisionSequence === previousRevision) {
    return next;
  }
  return {
    ...next,
    threadDetailRevisionSequenceById: {
      ...next.threadDetailRevisionSequenceById,
      [thread.id]: historyRevisionSequence,
    },
  };
}

export function applyShellEvent(state: AppState, event: OrchestrationShellStreamEvent): AppState {
  switch (event.kind) {
    case "space-upserted":
      return upsertSpace(state, event.space);
    case "space-removed":
      return removeSpace(state, event.spaceId, event.updatedAt);
    case "space-order-updated":
      return applySpaceOrder(state, event.orderedSpaceIds);
    case "project-upserted":
      return upsertProject(state, event.project, "id-or-cwd");
    case "project-removed":
      return removeDeletedProjectFromClientState(state, event.projectId, event.sequence);
    case "thread-upserted": {
      if (
        state.deletedProjectIdsById?.[event.thread.projectId] !== undefined ||
        state.deletedThreadIdsById?.[event.thread.id] !== undefined
      ) {
        return removeThreadState(state, event.thread.id);
      }
      const nextState = writeThreadShellProjection(
        state,
        normalizeThreadShellSnapshotFromSlices(
          event.thread,
          state.threadShellById?.[event.thread.id],
          state.threadSessionById?.[event.thread.id],
          state.threadTurnStateById?.[event.thread.id],
          event.sequence,
          { restoringSession: !state.threadsHydrated },
        ),
      );
      return commitThreadProjection(nextState, event.thread.id);
    }
    case "thread-removed":
      // Shell removals can be retryable draft rollbacks; explicit delete reconciliation owns tombstones.
      return removeThreadState(state, event.threadId);
  }
}

export function syncServerReadModel(state: AppState, readModel: OrchestrationReadModel): AppState {
  if (isStaleSnapshot(state, readModel.snapshotSequence)) {
    return state;
  }
  rememberProjectState(state.projects);
  const deletedProjectIdsById = state.deletedProjectIdsById ?? {};
  const deletedThreadIdsById = state.deletedThreadIdsById ?? {};
  // Ids the server still reports as live at this snapshot sequence; anything else is either
  // absent or server-side soft-deleted, which is what lets a tombstone retire safely.
  const livePresentThreadIds =
    state.deletedThreadIdsById !== undefined
      ? new Set<string>(
          readModel.threads
            .filter((thread) => thread.deletedAt === null)
            .map((thread) => thread.id),
        )
      : EMPTY_STRING_SET;
  const livePresentProjectIds =
    state.deletedProjectIdsById !== undefined
      ? new Set<string>(
          readModel.projects
            .filter((project) => project.deletedAt === null)
            .map((project) => project.id),
        )
      : EMPTY_STRING_SET;
  const spaces = mapSpaces(
    (readModel.spaces ?? []).filter((space) => space.deletedAt === null),
    state.spaces ?? [],
  );
  const liveProjects = readModel.projects.filter(
    (project) => project.deletedAt === null && deletedProjectIdsById[project.id] === undefined,
  );
  // The read model is the authoritative project set; drop remembered UI state that
  // cannot match it before the new projects are normalized and remembered.
  resetStaleRememberedProjectState(
    new Set(liveProjects.map((project) => projectCwdKey(project.workspaceRoot))),
  );
  const projects = mapProjects(liveProjects, state.projects);
  rememberProjectState(projects);
  const nextThreads = readModel.threads
    .filter(
      (thread) =>
        thread.deletedAt === null &&
        deletedProjectIdsById[thread.projectId] === undefined &&
        deletedThreadIdsById[thread.id] === undefined,
    )
    .map((thread) => {
      const existing = getThreadFromState(state, thread.id);
      return normalizeThreadFromReadModel(
        thread,
        existing,
        thread.claudeCacheReview != null ||
          existing?.claudeCacheReviewSequence !== undefined ||
          thread.snoozedUntil != null ||
          thread.snoozeReminderAt != null ||
          existing?.snoozeSequence !== undefined
          ? readModel.snapshotSequence
          : undefined,
        { restoringSession: true },
      );
    });
  const nextThreadIds = new Set(nextThreads.map((thread) => thread.id));
  // This full resync (including the "Repair local state" action) replaces
  // every thread's detail wholesale: pruned threads lose their detail, and a
  // surviving thread's cursor would vouch for history the replacement does not
  // contain. No cursor survives — the next subscribe takes a snapshot and
  // re-establishes one that matches what is actually cached.
  resetThreadDetailResumeCursors();
  let normalizedState: AppState = {
    ...state,
    threadIds: reuseThreadIdRegistry(state.threadIds, nextThreadIds),
    threadShellById: retainThreadScopedRecord(state.threadShellById, nextThreadIds),
    threadSessionById: retainThreadScopedRecord(state.threadSessionById, nextThreadIds),
    threadTurnStateById: retainThreadScopedRecord(state.threadTurnStateById, nextThreadIds),
    messageIdsByThreadId: retainThreadScopedRecord(state.messageIdsByThreadId, nextThreadIds),
    messageByThreadId: retainThreadScopedRecord(state.messageByThreadId, nextThreadIds),
    activityIdsByThreadId: retainThreadScopedRecord(state.activityIdsByThreadId, nextThreadIds),
    activityByThreadId: retainThreadScopedRecord(state.activityByThreadId, nextThreadIds),
    proposedPlanIdsByThreadId: retainThreadScopedRecord(
      state.proposedPlanIdsByThreadId,
      nextThreadIds,
    ),
    proposedPlanByThreadId: retainThreadScopedRecord(state.proposedPlanByThreadId, nextThreadIds),
    turnDiffIdsByThreadId: retainThreadScopedRecord(state.turnDiffIdsByThreadId, nextThreadIds),
    turnDiffSummaryByThreadId: retainThreadScopedRecord(
      state.turnDiffSummaryByThreadId,
      nextThreadIds,
    ),
    threadDetailSyncById: retainThreadScopedRecord(state.threadDetailSyncById, nextThreadIds),
    threadDetailRevisionSequenceById: retainThreadScopedRecord(
      state.threadDetailRevisionSequenceById,
      nextThreadIds,
    ),
  };
  // Batch-write all thread slices in one pass instead of re-spreading 12 thread-keyed records per
  // thread (O(n^2) property copies on cold hydrate / full resync).
  normalizedState = writeThreadStatesBatch(normalizedState, nextThreads, state);
  const sidebarThreadSummaryById = rebuildSidebarThreadSummaries(state, normalizedState);
  if (
    spaces === state.spaces &&
    projects === state.projects &&
    sidebarThreadSummaryById === state.sidebarThreadSummaryById &&
    normalizedState.threadIds === state.threadIds &&
    normalizedState.threadShellById === state.threadShellById &&
    normalizedState.threadSessionById === state.threadSessionById &&
    normalizedState.threadTurnStateById === state.threadTurnStateById &&
    normalizedState.messageIdsByThreadId === state.messageIdsByThreadId &&
    normalizedState.messageByThreadId === state.messageByThreadId &&
    normalizedState.activityIdsByThreadId === state.activityIdsByThreadId &&
    normalizedState.activityByThreadId === state.activityByThreadId &&
    normalizedState.proposedPlanIdsByThreadId === state.proposedPlanIdsByThreadId &&
    normalizedState.proposedPlanByThreadId === state.proposedPlanByThreadId &&
    normalizedState.turnDiffIdsByThreadId === state.turnDiffIdsByThreadId &&
    normalizedState.turnDiffSummaryByThreadId === state.turnDiffSummaryByThreadId &&
    normalizedState.threadDetailSyncById === state.threadDetailSyncById &&
    normalizedState.threadDetailRevisionSequenceById === state.threadDetailRevisionSequenceById &&
    state.threadsHydrated
  ) {
    // Nothing to merge, but the snapshot is still authoritative at its own sequence. Recording it
    // keeps `shellSnapshotSequence` honest, which is what later optimistic deletes derive their
    // tombstone lower bound from — otherwise a tombstone created after this point could be retired
    // by a snapshot that predates the deletion.
    const advanced =
      readModel.snapshotSequence > (state.shellSnapshotSequence ?? 0)
        ? { ...state, shellSnapshotSequence: readModel.snapshotSequence }
        : state;
    return retireConfirmedDeletionTombstones(
      advanced,
      readModel.snapshotSequence,
      livePresentThreadIds,
      livePresentProjectIds,
    );
  }
  return retireConfirmedDeletionTombstones(
    {
      ...normalizedState,
      shellSnapshotSequence: Math.max(state.shellSnapshotSequence ?? 0, readModel.snapshotSequence),
      spaces,
      projects,
      sidebarThreadSummaryById,
      threadsHydrated: true,
    },
    readModel.snapshotSequence,
    livePresentThreadIds,
    livePresentProjectIds,
  );
}
