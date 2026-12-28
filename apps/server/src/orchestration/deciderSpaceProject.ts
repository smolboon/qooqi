import type {
  OrchestrationCommand,
  OrchestrationEvent,
  OrchestrationReadModel,
} from "@qooqi/contracts";
import { RESERVED_VOID_SPACE_ID, SPACES_MAX_COUNT, TurnId } from "@qooqi/contracts";
import { workspaceRootsEqual } from "@qooqi/shared/threadWorkspace";
import { isGroupContainerKind } from "@qooqi/shared/projectContainers";
import { Effect } from "effect";

import { OrchestrationCommandInvariantError } from "./Errors.ts";
import { withProjectRelocationEvents } from "./projectRelocation.ts";
import { isExpiredSidechat } from "./sidechatLifecycle.ts";
import {
  findSpaceById,
  isLegacyHomeChatContainerRow,
  listActiveProjectsByWorkspaceRoot,
  listActiveSpaces,
  listThreadsByProjectId,
  requireProject,
  requireProjectAbsent,
  requireProjectHasNoThreads,
  requireProjectWorkspaceRootAvailable,
  requireSpace,
  requireSpaceAbsent,
  requireSpaceAssignableProject,
  requireSpaceNameAvailable,
  requireThread,
  requireValidProjectFolders,
  threadHasCheckpointRevertInProgress,
  threadHasInFlightTurn,
  type SpaceAssignmentWorkspacePaths,
} from "./commandInvariants.ts";
import {
  GROUP_CONTAINER_PROJECT_KIND_SET,
  WORKSPACE_OWNING_PROJECT_KIND_SET,
  nowIso,
  resolveThreadGoalPatch,
  usageLimitMetadataEvent,
  validateProjectPinLimit,
  withEventBase,
} from "./deciderHelpers.ts";

export type UsageLimitOrchestrationCommand = Extract<
  OrchestrationCommand,
  {
    type:
      | "thread.usage-limit.admit"
      | "thread.usage-limit.source"
      | "thread.usage-limit.defer"
      | "thread.usage-limit.started"
      | "thread.usage-limit.finish"
      | "thread.usage-limit.cancel-turn"
      | "thread.usage-limit.cancel"
      | "thread.usage-limit.schedule"
      | "thread.usage-limit.resume";
  }
>;

export type SpaceOrProjectOrchestrationCommand = Extract<
  OrchestrationCommand,
  {
    type:
      | "space.create"
      | "space.meta.update"
      | "space.reorder"
      | "space.delete"
      | "space.projects.assign"
      | "project.create"
      | "project.meta.update"
      | "project.delete";
  }
>;

export const decideUsageLimitCommand = Effect.fn("decideUsageLimitCommand")(function* ({
  command,
  readModel,
}: {
  readonly command: UsageLimitOrchestrationCommand;
  readonly readModel: OrchestrationReadModel;
}): Effect.fn.Return<
  Omit<OrchestrationEvent, "sequence"> | ReadonlyArray<Omit<OrchestrationEvent, "sequence">>,
  OrchestrationCommandInvariantError
> {
  switch (command.type) {
    case "thread.usage-limit.admit": {
      const thread = yield* requireThread({ readModel, command, threadId: command.threadId });
      if (
        command.recoveryId !== undefined &&
        (thread.usageLimitRecovery?.id !== command.recoveryId ||
          thread.usageLimitRecovery.state !== "resuming" ||
          thread.usageLimitRecovery.policyEpoch !== command.policyEpoch)
      ) {
        return usageLimitMetadataEvent(command, {});
      }
      const current = thread.usageLimitRecoverySource?.admissionSequence;
      return usageLimitMetadataEvent(
        command,
        current !== undefined && current > command.admissionSequence
          ? {}
          : {
              usageLimitRecoverySource: {
                turnId: TurnId.makeUnsafe(`pending:${command.admissionSequence}`),
                bindingKey: "admission",
                admissionSequence: command.admissionSequence,
                policyEpoch: command.policyEpoch,
              },
            },
      );
    }
    case "thread.usage-limit.source": {
      const thread = yield* requireThread({ readModel, command, threadId: command.threadId });
      return usageLimitMetadataEvent(
        command,
        thread.session?.activeTurnId === command.source.turnId &&
          (command.expectedBindingKey === undefined ||
            thread.usageLimitRecoverySource?.bindingKey === command.expectedBindingKey)
          ? { usageLimitRecoverySource: command.source }
          : {},
      );
    }
    case "thread.usage-limit.defer": {
      const thread = yield* requireThread({ readModel, command, threadId: command.threadId });
      const recovery = thread.usageLimitRecovery;
      const pausedAt = (thread.goal ?? "").trim() ? nowIso() : undefined;
      return usageLimitMetadataEvent(
        command,
        recovery?.id === command.recoveryId &&
          recovery.state === "resuming" &&
          recovery.resumedTurnId === undefined
          ? {
              usageLimitRecovery: {
                ...recovery,
                state: "waiting",
                ...(pausedAt
                  ? { goalStartedAt: thread.goalStartedAt ?? null, goalPausedAt: pausedAt }
                  : {}),
              },
              ...(pausedAt ? { goalPausedAt: pausedAt } : {}),
            }
          : {},
      );
    }
    case "thread.usage-limit.started":
    case "thread.usage-limit.finish": {
      const thread = yield* requireThread({ readModel, command, threadId: command.threadId });
      const recovery = thread.usageLimitRecovery;
      if (
        !recovery ||
        recovery.id !== command.recoveryId ||
        recovery.state !== "resuming" ||
        (recovery.resumedTurnId !== undefined && recovery.resumedTurnId !== command.turnId)
      )
        return usageLimitMetadataEvent(command, {});
      return usageLimitMetadataEvent(command, {
        usageLimitRecovery:
          command.type === "thread.usage-limit.finish"
            ? null
            : { ...recovery, resumedTurnId: command.turnId },
      });
    }
    case "thread.usage-limit.cancel-turn": {
      const thread = yield* requireThread({ readModel, command, threadId: command.threadId });
      if (
        thread.latestTurn?.turnId !== command.sourceTurnId &&
        thread.latestTurn?.turnId !== command.turnId &&
        thread.session?.activeTurnId !== command.turnId
      )
        return usageLimitMetadataEvent(command, {});
      const recovery = thread.usageLimitRecovery;
      return usageLimitMetadataEvent(command, {
        usageLimitRecoveryCancelledAt: nowIso(),
        usageLimitRecoveryCancelledTurnId: command.turnId,
        ...(recovery &&
        (recovery.id === command.recoveryId ||
          recovery.turnId === command.turnId ||
          recovery.resumedTurnId === command.turnId)
          ? {
              usageLimitRecovery: null,
              ...(recovery.goalPausedAt !== undefined &&
              thread.goalPausedAt == null &&
              thread.goal?.trim()
                ? { goalPausedAt: nowIso() }
                : {}),
            }
          : {}),
      });
    }
    case "thread.usage-limit.cancel": {
      const thread = yield* requireThread({ readModel, command, threadId: command.threadId });
      const matches =
        command.recoveryId === undefined || thread.usageLimitRecovery?.id === command.recoveryId;
      return usageLimitMetadataEvent(
        command,
        matches
          ? {
              usageLimitRecovery: null,
              usageLimitRecoverySource: null,
              usageLimitRecoveryCancelledAt: nowIso(),
              usageLimitRecoveryCancelledTurnId:
                thread.session?.activeTurnId ?? thread.latestTurn?.turnId ?? null,
              ...(thread.usageLimitRecovery?.goalPausedAt !== undefined &&
              thread.goalPausedAt == null &&
              thread.goal?.trim()
                ? { goalPausedAt: nowIso() }
                : {}),
            }
          : {},
      );
    }
    case "thread.usage-limit.schedule": {
      const thread = yield* requireThread({ readModel, command, threadId: command.threadId });
      const recovery = command.recovery;
      const latest = thread.latestTurn;
      const resetMs = Date.parse(recovery.resetAt);
      const cancelled =
        thread.usageLimitRecoveryCancelledTurnId === recovery.turnId ||
        (thread.usageLimitRecoveryCancelledTurnId == null &&
          thread.usageLimitRecoveryCancelledAt != null &&
          latest != null &&
          latest.requestedAt <= thread.usageLimitRecoveryCancelledAt);
      const source = thread.usageLimitRecoverySource;
      if (
        !source ||
        source.bindingKey === "pending" ||
        source.turnId !== recovery.turnId ||
        source.bindingKey !== recovery.bindingKey ||
        source.policyEpoch !== recovery.policyEpoch ||
        !latest ||
        latest.turnId !== recovery.turnId ||
        latest.state !== "error" ||
        cancelled ||
        thread.archivedAt != null ||
        thread.settledAt != null ||
        thread.parentThreadId != null ||
        thread.interactionMode === "plan" ||
        isExpiredSidechat(thread) ||
        thread.claudeCacheReview != null ||
        !Number.isFinite(resetMs) ||
        resetMs <= Date.parse(command.createdAt) ||
        (thread.usageLimitRecoveryLastResetAt != null &&
          resetMs <= Date.parse(thread.usageLimitRecoveryLastResetAt)) ||
        thread.modelSelection.provider !== recovery.provider ||
        (thread.modelSelection.instanceId ?? thread.modelSelection.provider) !==
          recovery.providerInstanceId ||
        thread.modelSelection.model !== recovery.model ||
        ((thread.goal ?? "").trim() && thread.goalPausedAt != null)
      ) {
        return usageLimitMetadataEvent(command, {});
      }
      const pausedAt = (thread.goal ?? "").trim() ? nowIso() : undefined;
      return usageLimitMetadataEvent(command, {
        usageLimitRecovery: {
          ...recovery,
          state: "waiting",
          ...(pausedAt
            ? { goalStartedAt: thread.goalStartedAt ?? null, goalPausedAt: pausedAt }
            : {}),
        },
        ...(pausedAt ? { goalPausedAt: pausedAt } : {}),
      });
    }
    case "thread.usage-limit.resume": {
      const thread = yield* requireThread({ readModel, command, threadId: command.threadId });
      const recovery = thread.usageLimitRecovery;
      if (!recovery || recovery.id !== command.recoveryId || recovery.state === "resuming")
        return usageLimitMetadataEvent(command, {});
      if (
        recovery.policyEpoch !== command.policyEpoch ||
        thread.archivedAt != null ||
        thread.settledAt != null ||
        thread.parentThreadId != null ||
        isExpiredSidechat(thread) ||
        thread.latestTurn?.turnId !== recovery.turnId ||
        thread.latestTurn.state !== "error" ||
        thread.modelSelection.provider !== recovery.provider ||
        (thread.modelSelection.instanceId ?? thread.modelSelection.provider) !==
          recovery.providerInstanceId ||
        thread.modelSelection.model !== recovery.model ||
        (recovery.goalPausedAt !== undefined &&
          (thread.goalPausedAt !== recovery.goalPausedAt ||
            (thread.goalStartedAt ?? null) !== recovery.goalStartedAt))
      ) {
        return usageLimitMetadataEvent(command, { usageLimitRecovery: null });
      }
      if (
        Date.parse(recovery.resetAt) > Date.now() ||
        threadHasInFlightTurn(thread) ||
        thread.hasPendingApprovals ||
        thread.hasPendingUserInput ||
        thread.claudeCacheReview != null ||
        threadHasCheckpointRevertInProgress(thread) ||
        thread.interactionMode === "plan" ||
        (thread.snoozedUntil != null && Date.parse(thread.snoozedUntil) > Date.now())
      ) {
        return yield* new OrchestrationCommandInvariantError({
          commandType: command.type,
          detail: "Usage-limit recovery is not ready.",
        });
      }
      const goalPatch =
        recovery.goalPausedAt !== undefined
          ? resolveThreadGoalPatch(
              {
                type: "thread.meta.update",
                commandId: command.commandId,
                threadId: thread.id,
                goalPaused: false,
              },
              thread,
              nowIso(),
            )
          : {};
      const nextRecovery = { ...recovery, state: "resuming" as const };
      return [
        usageLimitMetadataEvent(command, {
          usageLimitRecovery: nextRecovery,
          usageLimitRecoveryLastResetAt: recovery.resetAt,
          ...goalPatch,
        }),
        {
          ...withEventBase({
            aggregateKind: "thread",
            aggregateId: thread.id,
            occurredAt: command.createdAt,
            commandId: command.commandId,
          }),
          type: "thread.goal-continuation-requested",
          payload: {
            threadId: thread.id,
            goalStartedAt: goalPatch.goalStartedAt ?? thread.goalStartedAt ?? null,
            trigger: "turn-completed",
            sourceTurnId: recovery.turnId,
            usageLimitRecovery: nextRecovery,
            createdAt: command.createdAt,
          },
        },
      ];
    }
  }
});

export const decideSpaceAndProjectCommand = Effect.fn("decideSpaceAndProjectCommand")(function* ({
  command,
  readModel,
  workspacePaths,
}: {
  readonly command: SpaceOrProjectOrchestrationCommand;
  readonly readModel: OrchestrationReadModel;
  readonly workspacePaths?: SpaceAssignmentWorkspacePaths | undefined;
}): Effect.fn.Return<
  Omit<OrchestrationEvent, "sequence"> | ReadonlyArray<Omit<OrchestrationEvent, "sequence">>,
  OrchestrationCommandInvariantError
> {
  switch (command.type) {
    case "space.create": {
      yield* requireSpaceAbsent({ readModel, command, spaceId: command.spaceId });
      if (command.spaceId === RESERVED_VOID_SPACE_ID) {
        return yield* new OrchestrationCommandInvariantError({
          commandType: command.type,
          detail: "The reserved Void identity cannot be used for a custom space.",
        });
      }
      yield* requireSpaceNameAvailable({ readModel, command, name: command.name });
      const activeSpaces = listActiveSpaces(readModel);
      if (activeSpaces.length >= SPACES_MAX_COUNT) {
        return yield* new OrchestrationCommandInvariantError({
          commandType: command.type,
          detail: `A maximum of ${SPACES_MAX_COUNT} custom spaces is supported.`,
        });
      }
      const sortOrder = activeSpaces.reduce(
        (maximum, space) => Math.max(maximum, space.sortOrder + 1),
        0,
      );
      return {
        ...withEventBase({
          aggregateKind: "space",
          aggregateId: command.spaceId,
          occurredAt: command.createdAt,
          commandId: command.commandId,
        }),
        type: "space.created",
        payload: {
          spaceId: command.spaceId,
          name: command.name,
          icon: command.icon,
          sortOrder,
          createdAt: command.createdAt,
          updatedAt: command.createdAt,
        },
      };
    }

    case "space.meta.update": {
      const existingSpace = yield* requireSpace({ readModel, command, spaceId: command.spaceId });
      const nextName =
        command.name !== undefined && command.name !== existingSpace.name
          ? command.name
          : undefined;
      const nextIcon =
        command.icon !== undefined && command.icon !== existingSpace.icon
          ? command.icon
          : undefined;
      if (nextName === undefined && nextIcon === undefined) {
        return yield* new OrchestrationCommandInvariantError({
          commandType: command.type,
          detail: "Space metadata update must change a name or icon.",
        });
      }
      if (nextName !== undefined) {
        yield* requireSpaceNameAvailable({
          readModel,
          command,
          name: nextName,
          excludeSpaceId: command.spaceId,
        });
      }
      const occurredAt = nowIso();
      return {
        ...withEventBase({
          aggregateKind: "space",
          aggregateId: command.spaceId,
          occurredAt,
          commandId: command.commandId,
        }),
        type: "space.meta-updated",
        payload: {
          spaceId: command.spaceId,
          ...(nextName !== undefined ? { name: nextName } : {}),
          ...(nextIcon !== undefined ? { icon: nextIcon } : {}),
          updatedAt: occurredAt,
        },
      };
    }

    case "space.reorder": {
      yield* requireSpace({ readModel, command, spaceId: command.spaceId });
      const activeSpaceIds = listActiveSpaces(readModel).map((space) => space.id);
      const orderedSpaceIds = command.orderedSpaceIds;
      const orderedSpaceIdSet = new Set(orderedSpaceIds);
      const hasExactActiveSet =
        orderedSpaceIds.length === activeSpaceIds.length &&
        orderedSpaceIdSet.size === activeSpaceIds.length &&
        activeSpaceIds.every((spaceId) => orderedSpaceIdSet.has(spaceId));
      if (!hasExactActiveSet) {
        return yield* new OrchestrationCommandInvariantError({
          commandType: command.type,
          detail: "Space order must contain every active custom space exactly once.",
        });
      }
      const occurredAt = nowIso();
      return {
        ...withEventBase({
          aggregateKind: "space",
          aggregateId: command.spaceId,
          occurredAt,
          commandId: command.commandId,
        }),
        type: "space.order-updated",
        payload: {
          spaceId: command.spaceId,
          orderedSpaceIds,
          updatedAt: occurredAt,
        },
      };
    }

    case "space.delete": {
      yield* requireSpace({ readModel, command, spaceId: command.spaceId });
      const occurredAt = nowIso();
      // Projectors clear every matching assignment in one pass, avoiding event fanout, and include soft-deleted projects a recovery could resurrect.
      return {
        ...withEventBase({
          aggregateKind: "space",
          aggregateId: command.spaceId,
          occurredAt,
          commandId: command.commandId,
        }),
        type: "space.deleted",
        payload: { spaceId: command.spaceId, deletedAt: occurredAt },
      };
    }

    case "space.projects.assign": {
      yield* requireSpace({ readModel, command, spaceId: command.spaceId });
      const occurredAt = nowIso();
      const seenProjectIds = new Set<string>();
      const events: Array<Omit<OrchestrationEvent, "sequence">> = [];
      for (const projectId of command.projectIds) {
        if (seenProjectIds.has(projectId)) continue;
        seenProjectIds.add(projectId);
        const project = yield* requireProject({ readModel, command, projectId });
        if (project.deletedAt !== null || project.spaceId === command.spaceId) continue;
        if ((project.kind ?? "project") !== "project") {
          return yield* new OrchestrationCommandInvariantError({
            commandType: command.type,
            detail: "Only ordinary projects can be assigned to a space.",
          });
        }
        yield* requireSpaceAssignableProject({
          command,
          projectTitle: project.title,
          projectWorkspaceRoot: project.workspaceRoot,
          workspacePaths,
        });
        events.push({
          ...withEventBase({
            aggregateKind: "project",
            aggregateId: project.id,
            occurredAt,
            commandId: command.commandId,
          }),
          type: "project.meta-updated" as const,
          payload: {
            projectId: project.id,
            spaceId: command.spaceId,
            updatedAt: occurredAt,
          },
        });
      }
      if (events.length === 0) {
        return yield* new OrchestrationCommandInvariantError({
          commandType: command.type,
          detail: "None of the selected projects need to be assigned to this space.",
        });
      }
      return events;
    }

    case "project.create": {
      yield* requireProjectAbsent({
        readModel,
        command,
        projectId: command.projectId,
      });
      const events: Array<Omit<OrchestrationEvent, "sequence">> = [];
      const staleProjects: Array<OrchestrationReadModel["projects"][number]> = [];
      const nextProjectKind = command.kind ?? "project";
      const additionalFolders = command.additionalFolders ?? [];
      yield* requireValidProjectFolders({
        command,
        kind: nextProjectKind,
        workspaceRoot: command.workspaceRoot,
        additionalFolders,
      });
      if (nextProjectKind === "project") {
        // The Studio container owns its root and is never retired here; deleting it would orphan Studio threads.
        const existingStudioProject = listActiveProjectsByWorkspaceRoot(
          readModel,
          command.workspaceRoot,
          { kinds: GROUP_CONTAINER_PROJECT_KIND_SET },
        )[0];
        if (existingStudioProject) {
          return yield* new OrchestrationCommandInvariantError({
            commandType: command.type,
            detail: `Project '${existingStudioProject.id}' already uses workspace root '${existingStudioProject.workspaceRoot}'.`,
          });
        }
        const existingProjects = listActiveProjectsByWorkspaceRoot(
          readModel,
          command.workspaceRoot,
        );
        for (const existingProject of existingProjects) {
          const remainingThreads = listThreadsByProjectId(readModel, existingProject.id).filter(
            (thread) => thread.deletedAt === null,
          );
          if (remainingThreads.length > 0 || command.preserveExistingProject) {
            return yield* new OrchestrationCommandInvariantError({
              commandType: command.type,
              detail: `Project '${existingProject.id}' already uses workspace root '${existingProject.workspaceRoot}'.`,
            });
          }
          staleProjects.push(existingProject);
        }

        for (const staleProject of staleProjects) {
          events.push({
            ...withEventBase({
              aggregateKind: "project",
              aggregateId: staleProject.id,
              occurredAt: command.createdAt,
              commandId: command.commandId,
            }),
            type: "project.deleted",
            payload: {
              projectId: staleProject.id,
              deletedAt: command.createdAt,
            },
          });
        }
      }
      if (isGroupContainerKind(nextProjectKind)) {
        // Cross-kind on purpose: a regular project on this root would break the root-to-project uniqueness shell mapping and recovery rely on.
        const existingOwningProject = listActiveProjectsByWorkspaceRoot(
          readModel,
          command.workspaceRoot,
          { kinds: WORKSPACE_OWNING_PROJECT_KIND_SET },
        )[0];
        if (existingOwningProject) {
          return yield* new OrchestrationCommandInvariantError({
            commandType: command.type,
            detail: `Project '${existingOwningProject.id}' already uses workspace root '${existingOwningProject.workspaceRoot}'.`,
          });
        }
      }
      yield* validateProjectPinLimit({
        command,
        readModel,
        projectId: command.projectId,
        nextKind: nextProjectKind,
        staleProjectIds: new Set(staleProjects.map((project) => project.id)),
      });

      const requestedSpace =
        command.spaceId != null ? findSpaceById(readModel, command.spaceId) : undefined;
      const creationSpaceId =
        command.spaceId != null &&
        nextProjectKind === "project" &&
        requestedSpace !== undefined &&
        requestedSpace.deletedAt === null &&
        !isLegacyHomeChatContainerRow({
          projectTitle: command.title,
          projectWorkspaceRoot: command.workspaceRoot,
          workspacePaths,
        })
          ? command.spaceId
          : null;

      events.push({
        ...withEventBase({
          aggregateKind: "project",
          aggregateId: command.projectId,
          occurredAt: command.createdAt,
          commandId: command.commandId,
        }),
        type: "project.created",
        payload: {
          projectId: command.projectId,
          kind: nextProjectKind,
          title: command.title,
          workspaceRoot: command.workspaceRoot,
          defaultModelSelection: command.defaultModelSelection ?? null,
          scripts: [],
          isPinned: command.isPinned,
          spaceId: creationSpaceId,
          additionalFolders,
          createdAt: command.createdAt,
          updatedAt: command.createdAt,
        },
      });
      return events.length === 1 ? events[0]! : events;
    }

    case "project.meta.update": {
      const existingProject = yield* requireProject({
        readModel,
        command,
        projectId: command.projectId,
      });
      const nextProjectKind = command.kind ?? existingProject.kind ?? "project";
      const requestedSpaceId =
        command.spaceId !== undefined
          ? command.spaceId
          : nextProjectKind !== "project" && existingProject.spaceId !== null
            ? null
            : undefined;
      const effectiveSpaceId =
        requestedSpaceId !== undefined ? requestedSpaceId : existingProject.spaceId;
      const changedSpaceId =
        requestedSpaceId !== undefined && requestedSpaceId !== existingProject.spaceId
          ? requestedSpaceId
          : undefined;
      const hasOtherMetadataInput =
        command.kind !== undefined ||
        command.title !== undefined ||
        command.workspaceRoot !== undefined ||
        command.defaultModelSelection !== undefined ||
        command.scripts !== undefined ||
        command.isPinned !== undefined ||
        command.additionalFolders !== undefined;
      const isLegacyHomeChatContainer = isLegacyHomeChatContainerRow({
        projectTitle: existingProject.title,
        projectWorkspaceRoot: existingProject.workspaceRoot,
        workspacePaths,
      });
      if (
        command.title !== undefined &&
        command.title !== existingProject.title &&
        isLegacyHomeChatContainer
      ) {
        return yield* new OrchestrationCommandInvariantError({
          commandType: command.type,
          detail: "The legacy Chats container cannot be renamed.",
        });
      }
      if (
        command.workspaceRoot !== undefined &&
        !workspaceRootsEqual(command.workspaceRoot, existingProject.workspaceRoot, {
          platform: process.platform,
        }) &&
        isLegacyHomeChatContainer
      ) {
        return yield* new OrchestrationCommandInvariantError({
          commandType: command.type,
          detail: "The legacy Chats container workspace root cannot be changed.",
        });
      }
      if (
        command.workspaceRoot !== undefined ||
        command.additionalFolders !== undefined ||
        command.kind !== undefined
      ) {
        yield* requireValidProjectFolders({
          command,
          kind: nextProjectKind,
          workspaceRoot: command.workspaceRoot ?? existingProject.workspaceRoot,
          additionalFolders: command.additionalFolders ?? existingProject.additionalFolders ?? [],
        });
      }
      if (effectiveSpaceId !== null) {
        // Assignability is an invariant of the resulting row; metadata-only updates must not turn a filed project into the Home container.
        yield* requireSpaceAssignableProject({
          command,
          projectTitle: command.title ?? existingProject.title,
          projectWorkspaceRoot: command.workspaceRoot ?? existingProject.workspaceRoot,
          workspacePaths,
        });
      }
      if (command.spaceId !== undefined && command.spaceId !== null) {
        if (existingProject.deletedAt !== null) {
          return yield* new OrchestrationCommandInvariantError({
            commandType: command.type,
            detail: "Deleted projects cannot be assigned to a space.",
          });
        }
        if (nextProjectKind !== "project") {
          return yield* new OrchestrationCommandInvariantError({
            commandType: command.type,
            detail: "Only ordinary projects can be assigned to a space.",
          });
        }
        yield* requireSpace({ readModel, command, spaceId: command.spaceId });
      }
      if (
        requestedSpaceId !== undefined &&
        changedSpaceId === undefined &&
        !hasOtherMetadataInput
      ) {
        return yield* new OrchestrationCommandInvariantError({
          commandType: command.type,
          detail: "Project is already assigned to this space.",
        });
      }
      // Check ownership on the effective root; a kind-only update could otherwise put a second owner on an already claimed root.
      const ownershipMayChange =
        command.workspaceRoot !== undefined ||
        (command.kind !== undefined && command.kind !== (existingProject.kind ?? "project"));
      if (ownershipMayChange && nextProjectKind !== "chat") {
        yield* requireProjectWorkspaceRootAvailable({
          readModel,
          command,
          workspaceRoot: command.workspaceRoot ?? existingProject.workspaceRoot,
          excludeProjectId: command.projectId,
          kinds: WORKSPACE_OWNING_PROJECT_KIND_SET,
        });
      }
      yield* validateProjectPinLimit({
        command,
        readModel,
        projectId: command.projectId,
        nextKind: nextProjectKind,
        nextDeletedAt: existingProject.deletedAt,
        wasPinned: existingProject.isPinned === true,
      });
      const occurredAt = nowIso();
      const event = {
        ...withEventBase({
          aggregateKind: "project",
          aggregateId: command.projectId,
          occurredAt,
          commandId: command.commandId,
        }),
        type: "project.meta-updated",
        payload: {
          projectId: command.projectId,
          ...(command.kind !== undefined ? { kind: command.kind } : {}),
          ...(command.title !== undefined ? { title: command.title } : {}),
          ...(command.workspaceRoot !== undefined ? { workspaceRoot: command.workspaceRoot } : {}),
          ...(command.defaultModelSelection !== undefined
            ? { defaultModelSelection: command.defaultModelSelection }
            : {}),
          ...(command.scripts !== undefined ? { scripts: command.scripts } : {}),
          ...(command.isPinned !== undefined ? { isPinned: command.isPinned } : {}),
          ...(changedSpaceId !== undefined ? { spaceId: changedSpaceId } : {}),
          ...(command.additionalFolders !== undefined
            ? { additionalFolders: command.additionalFolders }
            : {}),
          updatedAt: occurredAt,
        },
      } satisfies Omit<Extract<OrchestrationEvent, { type: "project.meta-updated" }>, "sequence">;
      return yield* withProjectRelocationEvents({
        event,
        previousProject: existingProject,
        readModel,
      });
    }

    case "project.delete": {
      yield* requireProject({
        readModel,
        command,
        projectId: command.projectId,
      });
      yield* requireProjectHasNoThreads({
        readModel,
        command,
        projectId: command.projectId,
      });
      const occurredAt = nowIso();
      return {
        ...withEventBase({
          aggregateKind: "project",
          aggregateId: command.projectId,
          occurredAt,
          commandId: command.commandId,
        }),
        type: "project.deleted",
        payload: {
          projectId: command.projectId,
          deletedAt: occurredAt,
        },
      };
    }
  }
});
