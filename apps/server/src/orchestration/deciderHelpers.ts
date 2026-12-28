import type {
  CommandId,
  OrchestrationCommand,
  OrchestrationEvent,
  OrchestrationReadModel,
  OrchestrationThread,
  OrchestrationThreadPullRequest,
  OrchestrationThreadPullRequestLink,
  ProjectKind,
  ThreadGoalAchievement,
  TurnId,
} from "@qooqi/contracts";
import { EventId, MAX_PINNED_PROJECTS, THREAD_GOAL_ACHIEVEMENTS_MAX_COUNT } from "@qooqi/contracts";
import {
  deriveAssociatedWorktreeMetadata,
  deriveAssociatedWorktreeMetadataPatch,
} from "@qooqi/shared/threadWorkspace";
import {
  linkPullRequest,
  pullRequestLinksEqual,
  resolveCurrentPullRequest,
  syncDiscoveredPullRequest,
} from "@qooqi/shared/threadPullRequestLinks";
import { autoRuntimeModeSelectionIssue } from "@qooqi/shared/runtimeMode";
import { isGroupContainerKind } from "@qooqi/shared/projectContainers";
import { collectTailTurnIds } from "@qooqi/shared/conversationEdit";
import { Effect } from "effect";

import { OrchestrationCommandInvariantError } from "./Errors.ts";
import { isExpiredSidechat, SIDECHAT_EXPIRED_EXECUTION_MESSAGE } from "./sidechatLifecycle.ts";
import { CHECKPOINT_REVERT_SUCCEEDED_ACTIVITY_KIND } from "./commandInvariants.ts";

export function isDifferentUsageLimitStopTarget(
  thread: OrchestrationThread,
  turnId: TurnId | undefined,
): boolean {
  if (turnId === undefined || thread.session?.activeTurnId === turnId) return false;
  const recovery = thread.usageLimitRecovery;
  if (recovery != null) {
    return recovery.state === "resuming"
      ? turnId !== recovery.resumedTurnId
      : turnId !== recovery.turnId;
  }
  const source = thread.usageLimitRecoverySource;
  return source?.admissionSequence !== undefined && turnId !== source.turnId;
}

export const nowIso = () => new Date().toISOString();
// The web always sends a mode; the default covers legacy fields and falls back to streaming, never a silent buffer.
export const DEFAULT_ASSISTANT_DELIVERY_MODE = "streaming" as const;
export const GROUP_CONTAINER_PROJECT_KIND_SET = new Set<ProjectKind>(["studio", "group"]);
export const WORKSPACE_OWNING_PROJECT_KIND_SET = new Set<ProjectKind>([
  "project",
  "studio",
  "group",
]);

export function validateSidechatExecutionAvailable(
  command: Pick<OrchestrationCommand, "type">,
  thread: Pick<OrchestrationThread, "sidechatExpiredAt">,
) {
  return isExpiredSidechat(thread)
    ? Effect.fail(
        new OrchestrationCommandInvariantError({
          commandType: command.type,
          detail: SIDECHAT_EXPIRED_EXECUTION_MESSAGE,
        }),
      )
    : Effect.void;
}

export function validateStandaloneSidechatCreate(
  command: Extract<OrchestrationCommand, { type: "thread.create" }>,
) {
  const conflict =
    command.sourceThreadId !== undefined ||
    command.sourceTurnId !== undefined ||
    command.creationSource !== undefined ||
    command.parentThreadId != null
      ? "A standalone side chat cannot also have a source or parent thread."
      : (command.envMode ?? "local") !== "local" || command.worktreePath != null
        ? "A standalone side chat runs in the project's local checkout."
        : null;
  return conflict === null
    ? Effect.void
    : Effect.fail(
        new OrchestrationCommandInvariantError({
          commandType: command.type,
          detail: conflict,
        }),
      );
}

export function validateAutoRuntimeMode(
  command: OrchestrationCommand,
  modelSelection: OrchestrationThread["modelSelection"],
  runtimeMode: OrchestrationThread["runtimeMode"],
) {
  const issue = autoRuntimeModeSelectionIssue({ runtimeMode, modelSelection });
  return issue === null
    ? Effect.void
    : Effect.fail(
        new OrchestrationCommandInvariantError({
          commandType: command.type,
          detail: issue,
        }),
      );
}

export function validateProviderHandoff(
  command: Extract<OrchestrationCommand, { type: "thread.meta.update" }>,
  thread: OrchestrationThread,
) {
  const target = command.modelSelection;
  const detail =
    target === undefined
      ? "A provider handoff needs a target model selection."
      : target.provider === thread.modelSelection.provider &&
          (target.instanceId ?? target.provider) ===
            (thread.modelSelection.instanceId ?? thread.modelSelection.provider)
        ? `Thread '${command.threadId}' already runs on '${target.instanceId ?? target.provider}'.`
        : thread.session?.status === "starting" || thread.session?.status === "running"
          ? `Thread '${command.threadId}' still has a running turn.`
          : thread.hasPendingApprovals || thread.hasPendingUserInput
            ? `Thread '${command.threadId}' is waiting for an approval or an answer.`
            : null;
  return detail === null
    ? Effect.void
    : Effect.fail(new OrchestrationCommandInvariantError({ commandType: command.type, detail }));
}

const defaultMetadata: Omit<OrchestrationEvent, "sequence" | "type" | "payload"> = {
  eventId: crypto.randomUUID() as OrchestrationEvent["eventId"],
  aggregateKind: "thread",
  aggregateId: "" as OrchestrationEvent["aggregateId"],
  occurredAt: nowIso(),
  commandId: null,
  causationEventId: null,
  correlationId: null,
  metadata: {},
};

export function withEventBase(
  input: Pick<OrchestrationCommand, "commandId"> & {
    readonly aggregateKind: OrchestrationEvent["aggregateKind"];
    readonly aggregateId: OrchestrationEvent["aggregateId"];
    readonly occurredAt: string;
    readonly metadata?: OrchestrationEvent["metadata"];
  },
): Omit<OrchestrationEvent, "sequence" | "type" | "payload"> {
  return {
    ...defaultMetadata,
    eventId: crypto.randomUUID() as OrchestrationEvent["eventId"],
    aggregateKind: input.aggregateKind,
    aggregateId: input.aggregateId,
    occurredAt: input.occurredAt,
    commandId: input.commandId,
    correlationId: input.commandId,
    metadata: input.metadata ?? {},
  };
}

export function pullRequestLinksEvent(input: {
  readonly command: Pick<OrchestrationCommand, "commandId">;
  readonly thread: OrchestrationThread;
  readonly nextLinks: ReadonlyArray<OrchestrationThreadPullRequestLink>;
  readonly occurredAt: string;
}): ReadonlyArray<Omit<OrchestrationEvent, "sequence">> {
  if (pullRequestLinksEqual(input.thread.pullRequests, input.nextLinks)) return [];
  return [
    {
      ...withEventBase({
        aggregateKind: "thread",
        aggregateId: input.thread.id,
        occurredAt: input.occurredAt,
        commandId: input.command.commandId,
      }),
      type: "thread.meta-updated",
      payload: {
        threadId: input.thread.id,
        pullRequests: [...input.nextLinks],
        lastKnownPr: resolveCurrentPullRequest(input.nextLinks),
        updatedAt: input.occurredAt,
      },
    },
  ];
}

/** Old clients still send lastKnownPr; null now clears only branch-managed links and keeps explicit ones. */
export function legacyPullRequestPatch(
  thread: OrchestrationThread,
  lastKnownPr: OrchestrationThreadPullRequest | null | undefined,
  occurredAt: string,
): {
  readonly pullRequests?: OrchestrationThreadPullRequestLink[];
  readonly lastKnownPr?: OrchestrationThreadPullRequest | null;
} {
  if (lastKnownPr === undefined) return {};
  const pullRequests =
    lastKnownPr === null
      ? syncDiscoveredPullRequest(thread.pullRequests, null, occurredAt)
      : linkPullRequest(thread.pullRequests, {
          pullRequest: lastKnownPr,
          source: "user",
          linkedAt: occurredAt,
        });
  return { pullRequests, lastKnownPr: resolveCurrentPullRequest(pullRequests) };
}

export function userMessageUpsertEvent(input: {
  readonly commandId: OrchestrationCommand["commandId"];
  readonly threadId: OrchestrationThread["id"];
  readonly message: OrchestrationThread["messages"][number];
  readonly turnId: OrchestrationThread["messages"][number]["turnId"];
  readonly startsNewTurn?: boolean;
  readonly occurredAt: string;
}): Omit<OrchestrationEvent, "sequence"> {
  return {
    ...withEventBase({
      aggregateKind: "thread",
      aggregateId: input.threadId,
      occurredAt: input.occurredAt,
      commandId: input.commandId,
    }),
    type: "thread.message-sent",
    payload: {
      threadId: input.threadId,
      messageId: input.message.id,
      role: "user",
      text: input.message.text,
      ...(input.message.attachments !== undefined
        ? { attachments: input.message.attachments }
        : {}),
      ...(input.message.skills !== undefined ? { skills: input.message.skills } : {}),
      ...(input.message.mentions !== undefined ? { mentions: input.message.mentions } : {}),
      ...(input.message.dispatchMode !== undefined
        ? { dispatchMode: input.message.dispatchMode }
        : {}),
      ...(input.message.dispatchOrigin !== undefined
        ? { dispatchOrigin: input.message.dispatchOrigin }
        : {}),
      ...(input.startsNewTurn !== undefined
        ? { startsNewTurn: input.startsNewTurn }
        : input.message.startsNewTurn !== undefined
          ? { startsNewTurn: input.message.startsNewTurn }
          : {}),
      turnId: input.turnId,
      streaming: false,
      source: input.message.source,
      createdAt: input.message.createdAt,
      updatedAt: input.message.updatedAt,
    },
  };
}

export function checkpointRevertSucceededEvent(input: {
  readonly commandId: OrchestrationCommand["commandId"];
  readonly threadId: Extract<OrchestrationCommand, { type: "thread.revert.complete" }>["threadId"];
  readonly turnCount: number;
  readonly createdAt: string;
  readonly causationEventId: OrchestrationEvent["eventId"];
}): Omit<OrchestrationEvent, "sequence"> {
  return {
    ...withEventBase({
      aggregateKind: "thread",
      aggregateId: input.threadId,
      occurredAt: input.createdAt,
      commandId: input.commandId,
    }),
    causationEventId: input.causationEventId,
    type: "thread.activity-appended",
    payload: {
      threadId: input.threadId,
      activity: {
        id: EventId.makeUnsafe(crypto.randomUUID()),
        tone: "info",
        kind: CHECKPOINT_REVERT_SUCCEEDED_ACTIVITY_KIND,
        summary: "Checkpoint revert completed",
        payload: { turnCount: input.turnCount },
        turnId: null,
        createdAt: input.createdAt,
      },
    },
  };
}

export function omitNullUserInputAnswers(
  command: Extract<OrchestrationCommand, { type: "thread.user-input.respond" }>,
) {
  return Object.fromEntries(
    Object.entries(command.answers).filter(([, answer]) => answer !== null && answer !== undefined),
  );
}

function countPinnedProjects(
  readModel: OrchestrationReadModel,
  options?: { readonly excludeProjectIds?: ReadonlySet<string> },
): number {
  return readModel.projects.filter(
    (project) =>
      project.deletedAt === null &&
      project.kind === "project" &&
      project.isPinned === true &&
      !options?.excludeProjectIds?.has(project.id),
  ).length;
}

export function validateProjectPinLimit(input: {
  readonly command: Extract<
    OrchestrationCommand,
    { type: "project.create" | "project.meta.update" }
  >;
  readonly readModel: OrchestrationReadModel;
  readonly projectId: OrchestrationEvent["aggregateId"];
  readonly nextKind: ProjectKind;
  readonly nextDeletedAt?: string | null;
  readonly wasPinned?: boolean;
  readonly staleProjectIds?: ReadonlySet<string>;
}): Effect.Effect<void, OrchestrationCommandInvariantError> {
  // Check the kind invariant on the effective pin state; a kind-only update would otherwise carry a pin onto an unpinnable kind.
  const nextIsPinned = input.command.isPinned ?? input.wasPinned ?? false;
  if (nextIsPinned && input.nextKind !== "project") {
    return Effect.fail(
      new OrchestrationCommandInvariantError({
        commandType: input.command.type,
        detail: `Only projects can be pinned.`,
      }),
    );
  }

  if (input.command.isPinned !== true) {
    return Effect.void;
  }

  if (input.nextDeletedAt !== undefined && input.nextDeletedAt !== null) {
    return Effect.fail(
      new OrchestrationCommandInvariantError({
        commandType: input.command.type,
        detail: `Deleted project '${input.projectId}' cannot be pinned.`,
      }),
    );
  }

  if (input.wasPinned === true) {
    return Effect.void;
  }

  const excludeProjectIds = new Set<string>([input.projectId, ...(input.staleProjectIds ?? [])]);
  const pinnedProjectCount = countPinnedProjects(input.readModel, { excludeProjectIds });
  if (pinnedProjectCount < MAX_PINNED_PROJECTS) {
    return Effect.void;
  }

  return Effect.fail(
    new OrchestrationCommandInvariantError({
      commandType: input.command.type,
      detail: `Only ${MAX_PINNED_PROJECTS} projects can be pinned at once.`,
    }),
  );
}

function deriveCommandAssociatedWorktreeMetadata(input: {
  readonly branch: string | null;
  readonly worktreePath: string | null;
  readonly associatedWorktreePath?: string | null;
  readonly associatedWorktreeBranch?: string | null;
  readonly associatedWorktreeRef?: string | null;
}) {
  return deriveAssociatedWorktreeMetadata({
    branch: input.branch,
    worktreePath: input.worktreePath,
    ...(input.associatedWorktreePath !== undefined
      ? { associatedWorktreePath: input.associatedWorktreePath }
      : {}),
    ...(input.associatedWorktreeBranch !== undefined
      ? { associatedWorktreeBranch: input.associatedWorktreeBranch }
      : {}),
    ...(input.associatedWorktreeRef !== undefined
      ? { associatedWorktreeRef: input.associatedWorktreeRef }
      : {}),
  });
}

function deriveCommandAssociatedWorktreeMetadataPatch(input: {
  readonly branch?: string | null;
  readonly worktreePath?: string | null;
  readonly associatedWorktreePath?: string | null;
  readonly associatedWorktreeBranch?: string | null;
  readonly associatedWorktreeRef?: string | null;
}) {
  return deriveAssociatedWorktreeMetadataPatch({
    ...(input.branch !== undefined ? { branch: input.branch } : {}),
    ...(input.worktreePath !== undefined ? { worktreePath: input.worktreePath } : {}),
    ...(input.associatedWorktreePath !== undefined
      ? { associatedWorktreePath: input.associatedWorktreePath }
      : {}),
    ...(input.associatedWorktreeBranch !== undefined
      ? { associatedWorktreeBranch: input.associatedWorktreeBranch }
      : {}),
    ...(input.associatedWorktreeRef !== undefined
      ? { associatedWorktreeRef: input.associatedWorktreeRef }
      : {}),
  });
}

type CreatedThreadWorkspaceCommand = Pick<
  Extract<
    OrchestrationCommand,
    {
      type:
        | "thread.create"
        | "thread.handoff.create"
        | "thread.remote-handoff.create"
        | "thread.fork.create";
    }
  >,
  | "envMode"
  | "branch"
  | "worktreePath"
  | "workingDirectory"
  | "associatedWorktreePath"
  | "associatedWorktreeBranch"
  | "associatedWorktreeRef"
>;

export function resolveCreatedThreadWorkspaceMetadata(
  projectKind: ProjectKind | undefined,
  command: CreatedThreadWorkspaceCommand,
) {
  if (isGroupContainerKind(projectKind)) {
    return {
      envMode: "local" as const,
      branch: null,
      worktreePath: null,
      workingDirectory:
        command.workingDirectory !== undefined ? command.workingDirectory : command.worktreePath,
      associatedWorktreePath: null,
      associatedWorktreeBranch: null,
      associatedWorktreeRef: null,
    };
  }

  return {
    envMode: command.envMode,
    branch: command.branch,
    worktreePath: command.worktreePath,
    workingDirectory: command.workingDirectory ?? null,
    ...deriveCommandAssociatedWorktreeMetadata({
      branch: command.branch,
      worktreePath: command.worktreePath,
      ...(command.associatedWorktreePath !== undefined
        ? { associatedWorktreePath: command.associatedWorktreePath }
        : {}),
      ...(command.associatedWorktreeBranch !== undefined
        ? { associatedWorktreeBranch: command.associatedWorktreeBranch }
        : {}),
      ...(command.associatedWorktreeRef !== undefined
        ? { associatedWorktreeRef: command.associatedWorktreeRef }
        : {}),
    }),
  };
}

/** goalAchieved beats a goal change, which beats goalPaused; resume rebases goalStartedAt to exclude the paused span. */
export function resolveThreadGoalPatch(
  command: Extract<OrchestrationCommand, { type: "thread.meta.update" }>,
  currentThread: OrchestrationThread,
  occurredAt: string,
): {
  goal?: string;
  goalStartedAt?: string | null;
  goalPausedAt?: string | null;
  goalAchievements?: readonly ThreadGoalAchievement[];
} {
  const activeGoal = (currentThread.goal ?? "").trim();
  if (command.goalAchieved === true) {
    if (activeGoal.length === 0) {
      return {};
    }
    const startedMs = Date.parse(currentThread.goalStartedAt ?? "");
    const pausedMs = Date.parse(currentThread.goalPausedAt ?? "");
    const occurredMs = Date.parse(occurredAt);
    const endMs = Number.isFinite(pausedMs) ? pausedMs : occurredMs;
    const elapsedMs =
      Number.isFinite(startedMs) && Number.isFinite(endMs) ? Math.max(0, endMs - startedMs) : null;
    const achievement: ThreadGoalAchievement = {
      goal: activeGoal,
      achievedAt: occurredAt,
      elapsedMs,
      turnId: currentThread.latestTurn?.turnId ?? null,
    };
    return {
      goal: "",
      goalStartedAt: null,
      goalPausedAt: null,
      goalAchievements: [...(currentThread.goalAchievements ?? []), achievement].slice(
        -THREAD_GOAL_ACHIEVEMENTS_MAX_COUNT,
      ),
    };
  }
  if (command.goal !== undefined) {
    if (command.goal.trim().length === 0) {
      return { goal: command.goal, goalStartedAt: null, goalPausedAt: null };
    }
    if (activeGoal.length > 0) {
      return { goal: command.goal };
    }
    return { goal: command.goal, goalStartedAt: occurredAt, goalPausedAt: null };
  }
  if (command.goalPaused === undefined || activeGoal.length === 0) {
    return {};
  }
  const pausedAt = currentThread.goalPausedAt ?? null;
  if (command.goalPaused) {
    return pausedAt === null ? { goalPausedAt: occurredAt } : {};
  }
  if (pausedAt === null) {
    return {};
  }
  const startedMs = Date.parse(currentThread.goalStartedAt ?? "");
  const pausedMs = Date.parse(pausedAt);
  const occurredMs = Date.parse(occurredAt);
  const rebasedStartedAt =
    Number.isFinite(startedMs) && Number.isFinite(pausedMs) && Number.isFinite(occurredMs)
      ? new Date(occurredMs - Math.max(0, pausedMs - startedMs)).toISOString()
      : occurredAt;
  return { goalStartedAt: rebasedStartedAt, goalPausedAt: null };
}

export function resolveThreadWorkspaceMetadataPatch(
  projectKind: ProjectKind | undefined,
  command: Extract<OrchestrationCommand, { type: "thread.meta.update" }>,
  currentThread: OrchestrationThread,
) {
  if (isGroupContainerKind(projectKind)) {
    return {
      envMode: "local" as const,
      branch: null,
      worktreePath: null,
      workingDirectory:
        command.workingDirectory !== undefined
          ? command.workingDirectory
          : command.worktreePath
            ? command.worktreePath
            : (currentThread.workingDirectory ?? currentThread.worktreePath),
      associatedWorktreePath: null,
      associatedWorktreeBranch: null,
      associatedWorktreeRef: null,
      createBranchFlowCompleted: false,
    };
  }

  return {
    ...(command.envMode !== undefined ? { envMode: command.envMode } : {}),
    ...(command.branch !== undefined ? { branch: command.branch } : {}),
    ...(command.worktreePath !== undefined ? { worktreePath: command.worktreePath } : {}),
    ...(command.workingDirectory !== undefined
      ? { workingDirectory: command.workingDirectory }
      : {}),
    ...deriveCommandAssociatedWorktreeMetadataPatch({
      ...(command.branch !== undefined ? { branch: command.branch } : {}),
      ...(command.worktreePath !== undefined ? { worktreePath: command.worktreePath } : {}),
      ...(command.associatedWorktreePath !== undefined
        ? { associatedWorktreePath: command.associatedWorktreePath }
        : {}),
      ...(command.associatedWorktreeBranch !== undefined
        ? { associatedWorktreeBranch: command.associatedWorktreeBranch }
        : {}),
      ...(command.associatedWorktreeRef !== undefined
        ? { associatedWorktreeRef: command.associatedWorktreeRef }
        : {}),
    }),
    ...(command.createBranchFlowCompleted !== undefined
      ? { createBranchFlowCompleted: command.createBranchFlowCompleted }
      : {}),
  };
}

export function deriveConversationRollbackTarget(
  messages: OrchestrationReadModel["threads"][number]["messages"],
  messageId: string,
): {
  readonly role: OrchestrationReadModel["threads"][number]["messages"][number]["role"];
  readonly removedTurnIds: ReadonlySet<string>;
} | null {
  const targetIndex = messages.findIndex((message) => message.id === messageId);
  if (targetIndex < 0) {
    return null;
  }

  return {
    role: messages[targetIndex]!.role,
    removedTurnIds: new Set(collectTailTurnIds({ messages, messageId })),
  };
}

export function usageLimitMetadataEvent(
  command: {
    readonly commandId: CommandId;
    readonly threadId: import("@qooqi/contracts").ThreadId;
  },
  patch: Partial<Extract<OrchestrationEvent, { type: "thread.meta-updated" }>["payload"]>,
): Omit<Extract<OrchestrationEvent, { type: "thread.meta-updated" }>, "sequence"> {
  const occurredAt = nowIso();
  return {
    ...withEventBase({
      aggregateKind: "thread",
      aggregateId: command.threadId,
      occurredAt,
      commandId: command.commandId,
    }),
    type: "thread.meta-updated",
    payload: { threadId: command.threadId, updatedAt: occurredAt, ...patch },
  };
}
