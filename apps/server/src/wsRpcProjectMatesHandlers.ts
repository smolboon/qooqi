import { MateService, MateServiceError, type MateServiceShape } from "./mates/Services/MateService";
import {
  CHAT_RECAPS_UNAVAILABLE_MESSAGE,
  ChatRecapService,
  ChatRecapServiceError,
  type ChatRecapServiceShape,
} from "./chatRecaps/Services/ChatRecapService";
import { MATES_UNAVAILABLE_MESSAGE } from "./mates/matesGate";

import {
  WS_METHODS,
  WsInboxRecapsRpcGroup,
  WsMatesRpcGroup,
  WsProjectAgentRpcGroup,
  WsRpcError,
  type ProjectId,
} from "@qooqi/contracts";
import { WsRequestAdmissionMiddleware } from "./wsRequestAdmission";
import { Effect, Option, Stream } from "effect";
import { ProjectAgentService } from "./projectAgent/Services/ProjectAgentService";
import { isGroupCoordinatorHostProject } from "./projectAgent/groupCoordinatorHost";
import { GROUPS_BETA_ONLY_MESSAGE, isServerGroupsEnabled } from "./projectAgent/groupsBetaGate";
import {
  assertLibraryRootLocation,
  createLibraryDirectory,
  deleteLibraryEntry,
  ensureLibraryRepo,
  listLibraryEntries,
  searchLibraryEntries,
  normalizeLibraryRelativePath,
  renameLibraryEntry,
  resolveLibraryRoot,
} from "./projectAgent/libraryStore";
import {
  commitLibraryChange,
  libraryHistory,
  pushLibraryIfConfigured,
  readLibraryPushStatus,
  restoreLibraryEntry,
  withLibraryQueue,
  withLibraryRootLock,
} from "./projectAgent/libraryGit";
import { ProjectAgentRepository } from "./persistence/Services/ProjectAgentRepository";
import { ServerConfig } from "./config";
import { GitCore } from "./git/Services/GitCore";
import { ProjectionSnapshotQuery } from "./orchestration/Services/ProjectionSnapshotQuery";
import { makeWsStreamAdmission } from "./wsStreamAdmission";
import { requireWsOwnerSession, withHubPausePermission } from "./wsOwnerAuthorization";
import { snapshotEventStream } from "./wsSnapshotEventStream";

import { toWsRpcError } from "./wsRpcHelpers.ts";

const AdmittedProjectMatesRpcGroup = WsProjectAgentRpcGroup.merge(WsMatesRpcGroup)
  .merge(WsInboxRecapsRpcGroup)
  .middleware(WsRequestAdmissionMiddleware);

export const makeWsProjectMatesRpcHandlers = (deps: {
  readonly streamAdmission: Effect.Success<ReturnType<typeof makeWsStreamAdmission>>;
}) =>
  Effect.gen(function* () {
    const { streamAdmission } = deps;
    const config = yield* ServerConfig;
    const git = yield* GitCore;
    const projectionReadModelQuery = yield* ProjectionSnapshotQuery;
    const rpcEffect = <A, E, R>(effect: Effect.Effect<A, E, R>, fallbackMessage: string) =>
      effect.pipe(Effect.mapError((cause) => toWsRpcError(cause, fallbackMessage)));
    const projectAgentService = yield* ProjectAgentService;
    const projectAgentRepository = yield* ProjectAgentRepository;
    const mateService = Option.getOrUndefined(yield* Effect.serviceOption(MateService));
    const withMates = <A>(use: (mates: MateServiceShape) => Effect.Effect<A, unknown>) =>
      mateService
        ? use(mateService)
        : Effect.fail(
            new MateServiceError({ message: MATES_UNAVAILABLE_MESSAGE, code: "unavailable" }),
          );
    const chatRecapService = Option.getOrUndefined(yield* Effect.serviceOption(ChatRecapService));
    const chatRecapsUnavailable = () =>
      new ChatRecapServiceError({
        message: CHAT_RECAPS_UNAVAILABLE_MESSAGE,
        code: "unavailable",
      });
    const withChatRecaps = <A>(use: (recaps: ChatRecapServiceShape) => Effect.Effect<A, unknown>) =>
      chatRecapService ? use(chatRecapService) : Effect.fail(chatRecapsUnavailable());
    const resolveGroupLibrary = (projectId: ProjectId) =>
      Effect.gen(function* () {
        if (!isServerGroupsEnabled()) {
          return yield* new WsRpcError({ message: GROUPS_BETA_ONLY_MESSAGE });
        }
        const shell = yield* projectionReadModelQuery
          .getProjectShellById(projectId)
          .pipe(Effect.mapError(() => new WsRpcError({ message: "Failed to load project." })));
        const allowed =
          Option.isSome(shell) &&
          isGroupCoordinatorHostProject({
            kind: shell.value.kind,
            workspaceRoot: shell.value.workspaceRoot,
            groupsWorkspaceRoot: config.groupsWorkspaceRoot,
            studioWorkspaceRoot: config.studioWorkspaceRoot,
          });
        if (!allowed) {
          return yield* new WsRpcError({
            message: "The hub library is only available on hub containers.",
          });
        }
        const agentConfig = yield* projectAgentRepository
          .getConfig(projectId)
          .pipe(
            Effect.mapError(
              () => new WsRpcError({ message: "Failed to load project coordinator." }),
            ),
          )
          .pipe(Effect.map(Option.getOrNull));
        const root = yield* resolveLibraryRoot({
          stateDir: config.stateDir,
          projectId,
          libraryPath: agentConfig?.libraryPath,
        });
        yield* assertLibraryRootLocation({
          root,
          stateDir: config.stateDir,
          groupsWorkspaceRoot: config.groupsWorkspaceRoot,
          studioWorkspaceRoot: config.studioWorkspaceRoot,
          isCustomPath: agentConfig?.libraryPath !== undefined,
          projectId,
        });
        return {
          root,
          agentConfig,
          libraryIsManaged: agentConfig?.libraryPath === undefined,
        };
      });

    // Push is detached from the request so a dead or credential-prompting remote cannot stall writes.
    const pushGroupLibraryInBackground = (
      root: string,
      agentConfig: {
        libraryRemoteUrl?: string | undefined;
        libraryPushOnChange?: boolean | undefined;
      } | null,
    ) =>
      Effect.forkDetach(
        withLibraryQueue(
          root,
          pushLibraryIfConfigured({
            git,
            root,
            libraryRemoteUrl: agentConfig?.libraryRemoteUrl,
            libraryPushOnChange: agentConfig?.libraryPushOnChange,
          }),
        ),
      );

    return AdmittedProjectMatesRpcGroup.of({
      [WS_METHODS.projectAgentGetOverview]: (input) =>
        rpcEffect(
          projectAgentService
            .getOverview(input, { kind: "user" })
            .pipe(Effect.flatMap(withHubPausePermission)),
          "Failed to load project overview",
        ),
      [WS_METHODS.projectAgentListSummaries]: (input) =>
        rpcEffect(
          projectAgentService.listSummaries(input, { kind: "user" }),
          "Failed to list project agents",
        ),
      [WS_METHODS.projectAgentConfigure]: (input) =>
        (input.libraryPath !== undefined ||
        input.libraryRemoteUrl !== undefined ||
        input.libraryPushOnChange !== undefined
          ? requireWsOwnerSession
          : Effect.void
        ).pipe(
          Effect.andThen(
            rpcEffect(
              projectAgentService.configure(input, { kind: "user" }),
              "Failed to configure project coordinator",
            ),
          ),
        ),
      [WS_METHODS.projectAgentLinkProject]: (input) =>
        rpcEffect(
          projectAgentService.linkProject(input, { kind: "user" }),
          "Failed to link repository",
        ),
      [WS_METHODS.projectAgentUnlinkProject]: (input) =>
        rpcEffect(
          projectAgentService.unlinkProject(input, { kind: "user" }),
          "Failed to unlink repository",
        ),
      [WS_METHODS.projectAgentPauseGroup]: (input) =>
        requireWsOwnerSession.pipe(
          Effect.andThen(
            rpcEffect(
              projectAgentService
                .pauseGroup(input, { kind: "user" })
                .pipe(Effect.flatMap(withHubPausePermission)),
              "Failed to pause hub",
            ),
          ),
        ),
      [WS_METHODS.projectAgentResumeGroup]: (input) =>
        requireWsOwnerSession.pipe(
          Effect.andThen(
            rpcEffect(
              projectAgentService
                .resumeGroup(input, { kind: "user" })
                .pipe(Effect.flatMap(withHubPausePermission)),
              "Failed to resume hub",
            ),
          ),
        ),
      [WS_METHODS.projectAgentArchiveGroup]: (input) =>
        requireWsOwnerSession.pipe(
          Effect.andThen(
            rpcEffect(
              projectAgentService.archiveGroup(input, { kind: "user" }),
              "Failed to archive hub",
            ),
          ),
        ),
      [WS_METHODS.projectAgentUnarchiveGroup]: (input) =>
        requireWsOwnerSession.pipe(
          Effect.andThen(
            rpcEffect(
              projectAgentService.unarchiveGroup(input, { kind: "user" }),
              "Failed to unarchive hub",
            ),
          ),
        ),
      [WS_METHODS.projectAgentRestartCoordinator]: (input) =>
        requireWsOwnerSession.pipe(
          Effect.andThen(
            rpcEffect(
              projectAgentService.restartCoordinator(input, { kind: "user" }),
              "Failed to restart coordinator",
            ),
          ),
        ),
      [WS_METHODS.projectAgentDeleteGroup]: (input) =>
        requireWsOwnerSession.pipe(
          Effect.andThen(
            rpcEffect(
              projectAgentService.deleteGroup(input, { kind: "user" }),
              "Failed to delete hub",
            ),
          ),
        ),
      [WS_METHODS.projectAgentStartGoal]: (input) =>
        rpcEffect(
          projectAgentService.startGoal(input, { kind: "user" }),
          "Failed to start project goal",
        ),
      [WS_METHODS.projectAgentUpdateGoal]: (input) =>
        rpcEffect(
          projectAgentService.updateGoal(input, { kind: "user" }),
          "Failed to update project goal",
        ),
      [WS_METHODS.projectAgentPauseGoal]: (input) =>
        rpcEffect(
          projectAgentService.pauseGoal(input, { kind: "user" }),
          "Failed to pause project goal",
        ),
      [WS_METHODS.projectAgentResumeGoal]: (input) =>
        rpcEffect(
          projectAgentService.resumeGoal(input, { kind: "user" }),
          "Failed to resume project goal",
        ),
      [WS_METHODS.projectAgentStopGoal]: (input) =>
        rpcEffect(
          projectAgentService.stopGoal(input, { kind: "user" }),
          "Failed to stop project goal",
        ),
      [WS_METHODS.projectAgentListTasks]: (input) =>
        rpcEffect(
          projectAgentService.listTasks(input, { kind: "user" }),
          "Failed to list project tasks",
        ),
      [WS_METHODS.projectAgentCreateTask]: (input) =>
        rpcEffect(
          projectAgentService.createTask(input, { kind: "user" }),
          "Failed to create project task",
        ),
      [WS_METHODS.projectAgentUpdateTask]: (input) =>
        rpcEffect(
          projectAgentService.updateTask(input, { kind: "user" }),
          "Failed to update project task",
        ),
      [WS_METHODS.projectAgentListEvidence]: (input) =>
        rpcEffect(
          projectAgentService.listEvidence(input, { kind: "user" }),
          "Failed to list task evidence",
        ),
      [WS_METHODS.projectAgentListThreadIndex]: (input) =>
        rpcEffect(
          projectAgentService.listThreadIndex(input, { kind: "user" }),
          "Failed to list project threads",
        ),
      [WS_METHODS.projectAgentExcludeThread]: (input) =>
        rpcEffect(
          projectAgentService.excludeThread(input, { kind: "user" }),
          "Failed to update thread coverage",
        ),
      [WS_METHODS.projectAgentBackfillSummaries]: (input) =>
        rpcEffect(
          projectAgentService.backfillSummaries(input, { kind: "user" }),
          "Failed to backfill project summaries",
        ),
      [WS_METHODS.projectAgentListActivity]: (input) =>
        rpcEffect(
          projectAgentService.listActivity(input, { kind: "user" }),
          "Failed to list project activity",
        ),
      [WS_METHODS.projectAgentListDocuments]: (input) =>
        rpcEffect(
          projectAgentService.listDocuments(input, { kind: "user" }),
          "Failed to list project documents",
        ),
      [WS_METHODS.projectAgentReadDocument]: (input) =>
        rpcEffect(
          projectAgentService.readDocument(input, { kind: "user" }),
          "Failed to read project document",
        ),
      [WS_METHODS.projectAgentWriteDocument]: (input) =>
        rpcEffect(
          projectAgentService.writeDocument(input, { kind: "user" }),
          "Failed to write project document",
        ),
      [WS_METHODS.projectAgentExportDocuments]: (input) =>
        rpcEffect(
          projectAgentService.exportDocuments(input, { kind: "user" }),
          "Failed to export project documents",
        ),
      [WS_METHODS.projectAgentRefreshDigest]: (input) =>
        rpcEffect(
          projectAgentService.refreshDigest(input, { kind: "user" }),
          "Failed to refresh project digest",
        ),
      [WS_METHODS.projectAgentLibraryList]: (input) =>
        rpcEffect(
          withLibraryRootLock(
            input.projectId,
            Effect.gen(function* () {
              const { root, libraryIsManaged } = yield* resolveGroupLibrary(input.projectId);
              const page = yield* withLibraryQueue(
                root,
                Effect.gen(function* () {
                  yield* ensureLibraryRepo(git, root, input.projectId, {
                    isManaged: libraryIsManaged,
                  });
                  if (input.query)
                    return yield* searchLibraryEntries(root, { ...input, query: input.query });
                  return { entries: yield* listLibraryEntries(root, input.relativePath) };
                }),
              );
              return { root, ...page };
            }),
          ),
          "Failed to list the hub library",
        ),
      [WS_METHODS.projectAgentLibraryMkdir]: (input) =>
        requireWsOwnerSession.pipe(
          Effect.andThen(
            rpcEffect(
              withLibraryRootLock(
                input.projectId,
                Effect.gen(function* () {
                  const { root, agentConfig, libraryIsManaged } = yield* resolveGroupLibrary(
                    input.projectId,
                  );
                  return yield* withLibraryQueue(
                    root,
                    Effect.gen(function* () {
                      yield* ensureLibraryRepo(git, root, input.projectId, {
                        isManaged: libraryIsManaged,
                      });
                      yield* createLibraryDirectory(root, input.relativePath);
                      const { commitSha } = yield* commitLibraryChange(
                        git,
                        root,
                        `Create ${input.relativePath}`,
                      );
                      yield* pushGroupLibraryInBackground(root, agentConfig);
                      return { commitSha };
                    }),
                  );
                }),
              ),
              "Failed to create the library folder",
            ),
          ),
        ),
      [WS_METHODS.projectAgentLibraryRename]: (input) =>
        requireWsOwnerSession.pipe(
          Effect.andThen(
            rpcEffect(
              withLibraryRootLock(
                input.projectId,
                Effect.gen(function* () {
                  const { root, agentConfig, libraryIsManaged } = yield* resolveGroupLibrary(
                    input.projectId,
                  );
                  return yield* withLibraryQueue(
                    root,
                    Effect.gen(function* () {
                      yield* ensureLibraryRepo(git, root, input.projectId, {
                        isManaged: libraryIsManaged,
                      });
                      yield* renameLibraryEntry(root, input.from, input.to);
                      const { commitSha } = yield* commitLibraryChange(
                        git,
                        root,
                        `Rename ${input.from} to ${input.to}`,
                      );
                      yield* pushGroupLibraryInBackground(root, agentConfig);
                      return { commitSha };
                    }),
                  );
                }),
              ),
              "Failed to rename the library entry",
            ),
          ),
        ),
      [WS_METHODS.projectAgentLibraryDelete]: (input) =>
        requireWsOwnerSession.pipe(
          Effect.andThen(
            rpcEffect(
              withLibraryRootLock(
                input.projectId,
                Effect.gen(function* () {
                  const { root, agentConfig, libraryIsManaged } = yield* resolveGroupLibrary(
                    input.projectId,
                  );
                  return yield* withLibraryQueue(
                    root,
                    Effect.gen(function* () {
                      yield* ensureLibraryRepo(git, root, input.projectId, {
                        isManaged: libraryIsManaged,
                      });
                      yield* deleteLibraryEntry(root, input.relativePath);
                      const { commitSha } = yield* commitLibraryChange(
                        git,
                        root,
                        `Delete ${input.relativePath}`,
                      );
                      yield* pushGroupLibraryInBackground(root, agentConfig);
                      return { commitSha };
                    }),
                  );
                }),
              ),
              "Failed to delete the library entry",
            ),
          ),
        ),
      [WS_METHODS.projectAgentLibraryHistory]: (input) =>
        rpcEffect(
          withLibraryRootLock(
            input.projectId,
            Effect.gen(function* () {
              const { root, libraryIsManaged } = yield* resolveGroupLibrary(input.projectId);
              const commits = yield* withLibraryQueue(
                root,
                Effect.gen(function* () {
                  yield* ensureLibraryRepo(git, root, input.projectId, {
                    isManaged: libraryIsManaged,
                  });
                  const relativePath =
                    input.relativePath === undefined
                      ? undefined
                      : yield* normalizeLibraryRelativePath(input.relativePath);
                  return yield* libraryHistory(git, root, relativePath);
                }),
              );
              return { root, commits };
            }),
          ),
          "Failed to load library history",
        ),
      [WS_METHODS.projectAgentLibraryRestore]: (input) =>
        requireWsOwnerSession.pipe(
          Effect.andThen(
            rpcEffect(
              withLibraryRootLock(
                input.projectId,
                Effect.gen(function* () {
                  const { root, agentConfig, libraryIsManaged } = yield* resolveGroupLibrary(
                    input.projectId,
                  );
                  return yield* withLibraryQueue(
                    root,
                    Effect.gen(function* () {
                      yield* ensureLibraryRepo(git, root, input.projectId, {
                        isManaged: libraryIsManaged,
                      });
                      const relativePath = yield* normalizeLibraryRelativePath(input.relativePath);
                      const result = yield* restoreLibraryEntry(git, root, relativePath, input.sha);
                      yield* pushGroupLibraryInBackground(root, agentConfig);
                      return result;
                    }),
                  );
                }),
              ),
              "Failed to restore the library entry",
            ),
          ),
        ),
      [WS_METHODS.projectAgentLibraryStatus]: (input) =>
        rpcEffect(
          withLibraryRootLock(
            input.projectId,
            Effect.gen(function* () {
              const { root, agentConfig } = yield* resolveGroupLibrary(input.projectId);
              const pushStatus = yield* readLibraryPushStatus(root);
              return {
                root,
                remoteConfigured: typeof agentConfig?.libraryRemoteUrl === "string",
                lastPushAt: pushStatus.lastPushAt,
                lastPushError: pushStatus.lastPushError,
              };
            }),
          ),
          "Failed to load library status",
        ),
      [WS_METHODS.projectAgentResolveWorker]: (input) =>
        rpcEffect(
          projectAgentService.resolveWorkerAlert(input, { kind: "user" }),
          "Failed to resolve worker alert",
        ),
      [WS_METHODS.subscribeProjectAgentEvents]: (input, { clientId }) =>
        streamAdmission.guard(
          clientId,
          { key: `projectAgent.events:${input.projectId}` },
          snapshotEventStream(
            "projectAgent.events",
            projectAgentService
              .streamEvents(input)
              .pipe(Stream.mapError((cause) => toWsRpcError(cause, "Project event stream failed"))),
          ),
        ),
      [WS_METHODS.matesList]: () =>
        rpcEffect(
          withMates((mates) => mates.snapshot()),
          "Failed to load mates",
        ),
      [WS_METHODS.matesEnsureMain]: (input) =>
        rpcEffect(
          withMates((mates) => mates.ensureMain(input)),
          "Failed to set up Mates",
        ),
      [WS_METHODS.matesCreate]: (input) =>
        rpcEffect(
          withMates((mates) => mates.create(input)),
          "Failed to create the mate",
        ),
      [WS_METHODS.matesUpdate]: (input) =>
        rpcEffect(
          withMates((mates) => mates.update(input)),
          "Failed to update the mate",
        ),
      [WS_METHODS.matesRemove]: (input) =>
        requireWsOwnerSession.pipe(
          Effect.andThen(
            rpcEffect(
              withMates((mates) => mates.remove(input)),
              "Failed to remove the mate",
            ),
          ),
        ),
      [WS_METHODS.matesUpdateSettings]: (input) =>
        rpcEffect(
          withMates((mates) => mates.updateSettings(input)),
          "Failed to save Mates settings",
        ),
      [WS_METHODS.matesCardAction]: (input) =>
        rpcEffect(
          withMates((mates) => mates.cardAction(input)),
          "Failed to answer the card",
        ),
      [WS_METHODS.matesSuggest]: (input) =>
        rpcEffect(
          withMates((mates) => mates.suggest(input)),
          "Failed to suggest mates",
        ),
      [WS_METHODS.matesCancelDelegation]: (input) =>
        rpcEffect(
          withMates((mates) => mates.cancelDelegation(input)),
          "Failed to stop the delegation",
        ),
      [WS_METHODS.matesMergeProof]: (input) =>
        rpcEffect(
          withMates((mates) => mates.mergeProof(input)),
          "Failed to check the merge proof",
        ),
      [WS_METHODS.matesMerge]: (input) =>
        requireWsOwnerSession.pipe(
          Effect.andThen(
            rpcEffect(
              withMates((mates) => mates.merge(input)),
              "Failed to merge",
            ),
          ),
        ),
      [WS_METHODS.matesUpdateBranch]: (input) =>
        rpcEffect(
          withMates((mates) => mates.updateBranch(input)),
          "Failed to update the branch",
        ),
      [WS_METHODS.matesApplyLocal]: (input) =>
        rpcEffect(
          withMates((mates) => mates.applyLocal(input)),
          "Failed to apply the task locally",
        ),
      [WS_METHODS.matesStopAll]: (input) =>
        rpcEffect(
          withMates((mates) => mates.stopAll(input)),
          "Failed to stop the mates",
        ),
      [WS_METHODS.matesReact]: (input) =>
        rpcEffect(
          withMates((mates) => mates.react(input)),
          "Failed to save the reaction",
        ),
      [WS_METHODS.matesMarkRead]: (input) =>
        rpcEffect(
          withMates((mates) => mates.markRead(input)),
          "Failed to update the read mark",
        ),
      [WS_METHODS.matesAddRule]: (input) =>
        requireWsOwnerSession.pipe(
          Effect.andThen(
            rpcEffect(
              withMates((mates) => mates.addRule(input)),
              "Failed to add the rule",
            ),
          ),
        ),
      [WS_METHODS.matesRemoveRule]: (input) =>
        rpcEffect(
          withMates((mates) => mates.removeRule(input)),
          "Failed to remove the rule",
        ),
      [WS_METHODS.subscribeMatesEvents]: (_, { clientId }) =>
        mateService
          ? streamAdmission.guard(
              clientId,
              { key: "mates.events" },
              snapshotEventStream(
                "mates.events",
                mateService
                  .streamEvents()
                  .pipe(
                    Stream.mapError((cause) => toWsRpcError(cause, "Mates event stream failed")),
                  ),
              ),
            )
          : Stream.fail(
              toWsRpcError(
                new MateServiceError({ message: MATES_UNAVAILABLE_MESSAGE, code: "unavailable" }),
                MATES_UNAVAILABLE_MESSAGE,
              ),
            ),
      [WS_METHODS.inboxRecapsList]: (input) =>
        rpcEffect(
          withChatRecaps((recaps) => recaps.list(input)),
          "Failed to list the chat recaps",
        ),
      [WS_METHODS.inboxRecapsMarkRead]: (input) =>
        rpcEffect(
          withChatRecaps((recaps) => recaps.markRead(input)),
          "Failed to mark the recaps read",
        ),
      [WS_METHODS.inboxRecapsMarkAllRead]: () =>
        rpcEffect(
          withChatRecaps((recaps) => recaps.markAllRead()),
          "Failed to mark the recaps read",
        ),
      [WS_METHODS.subscribeInboxRecapsEvents]: (_, { clientId }) =>
        chatRecapService
          ? streamAdmission.guard(
              clientId,
              { key: "inbox.recaps.events" },
              chatRecapService
                .streamEvents()
                .pipe(Stream.mapError((cause) => toWsRpcError(cause, "Chat recap stream failed"))),
            )
          : Stream.fail(toWsRpcError(chatRecapsUnavailable(), CHAT_RECAPS_UNAVAILABLE_MESSAGE)),
    });
  });
