import { type ProjectAgentSummary, type ProjectId, type SpaceId, ThreadId } from "@qooqi/contracts";
import { type useNavigate } from "@tanstack/react-router";
import { Suspense } from "react";
import { useTranslation } from "~/i18n";
import { isImeComposingKeyEvent } from "~/lib/keyboardEvents";
import { pinActionLabel } from "~/lib/pin";
import {
  AddPlusIcon,
  ArchiveIcon,
  BotIcon,
  CopyIcon,
  CustomizeIcon,
  ExternalLinkIcon,
  FolderOpenIcon,
  KanbanIcon,
  PencilIcon,
  PinIcon,
  PlayIcon,
  StopFilledIcon,
  Trash2,
  XIcon,
} from "~/lib/icons";
import { type ProviderInstanceOption } from "../appSettings";
import { isGroupContainerProject } from "../lib/groupProjects";
import { openWorkspacePath } from "../lib/hosts/workspaceCommands";
import {
  readAvailableWorkspaceNavigation,
  type WorkspaceSession,
} from "../lib/hosts/workspaceSessions";
import { type VoidSpacePresentation } from "../lib/spaceGrouping";
import { type ThreadImportTarget } from "../lib/threadImport";
import { type SnoozeDuration } from "../lib/threadSnooze";
import { settingsPageSearch, type SettingsSectionId } from "../settingsNavigation";
import type { Project, SidebarThreadSummary, Space } from "../types";
import {
  CreateProjectDialog,
  type CreateProjectSubmitOptions,
  type CreateProjectSubmitValue,
} from "./CreateProjectDialog";
import { type EditProjectValue } from "./EditProjectDialog";
import { MoveProjectToSpaceMenu } from "./MoveProjectToSpaceMenu";
import { RenameThreadDialog } from "./RenameThreadDialog";
import { type SidebarSearchPaletteMode } from "./SidebarSearchPalette";
import {
  type SidebarSearchAction,
  type SidebarSearchHost,
  type SidebarSearchProject,
} from "./SidebarSearchPalette.logic";
import { SidebarSearchPaletteController } from "./SidebarSearchPaletteController";
import {
  PROJECT_CONTEXT_MENU_ICON_CLASS_NAME,
  PROJECT_CONTEXT_MENU_ITEM_CLASS_NAME,
  PROJECT_CONTEXT_MENU_PANEL_CLASS_NAME,
  ProjectContextMenuIcon,
  type ProjectContextMenuId,
  type ProjectContextMenuState,
} from "./SidebarThreadMeta";
import {
  SpaceEditorDialog,
  type SpaceEditorMode,
  type SpaceEditorValue,
} from "./SpaceEditorDialog";
import { SpaceProjectPickerDialog } from "./SpaceProjectPickerDialog";
import { ComposerPickerMenuPopup } from "./chat/ComposerPickerMenuPopup";
import {
  SIDEBAR_CONTEXT_MENU_ITEM_CLASS_NAME,
  SIDEBAR_CONTEXT_MENU_PANEL_CLASS_NAME,
  SidebarContextMenuIcon,
} from "./sidebarContextMenuStyles";
import {
  LazyEditProjectDialog,
  LazyGroupSettingsDialog,
  LazyRelocateProjectDialog,
  LazySnoozeUntilDialog,
} from "./sidebarLazy";
import { Button } from "./ui/button";
import {
  Dialog,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogPanel,
  DialogPopup,
  DialogTitle,
} from "./ui/dialog";
import { Input } from "./ui/input";
import { Menu, MenuGroup, MenuItem, MenuSeparator } from "./ui/menu";
import { toastManager } from "./ui/toast";

export interface SidebarDialogsProps {
  readonly navigate: ReturnType<typeof useNavigate>;
  readonly homeDir: string | null;
  readonly chatWorkspaceRoot: string | null;
  readonly studioWorkspaceRoot: string | null;
  readonly groupsWorkspaceRoot: string | null;
  readonly projectById: ReadonlyMap<ProjectId, Project>;
  readonly allStandardProjectsBase: readonly Project[];
  readonly spaces: readonly Space[];
  readonly activeSpaceId: SpaceId | null;
  readonly voidSpace: VoidSpacePresentation;
  readonly githubProvisioningAvailable: boolean;
  readonly createProjectDialogOpen: boolean;
  readonly setCreateProjectDialogOpen: (open: boolean) => void;
  readonly createProjectSpaceId: SpaceId | null | undefined;
  readonly setCreateProjectSpaceId: React.Dispatch<
    React.SetStateAction<SpaceId | null | undefined>
  >;
  readonly handleCreateProjectSubmit: (
    value: CreateProjectSubmitValue,
    options: CreateProjectSubmitOptions,
  ) => Promise<void>;
  readonly spaceEditorOpen: boolean;
  readonly spaceEditorMode: SpaceEditorMode;
  readonly spaceEditorInitialValue: SpaceEditorValue | null;
  readonly spaceEditorExistingNames: readonly string[];
  readonly closeSpaceEditor: () => void;
  readonly handleSpaceEditorSubmit: (value: SpaceEditorValue) => void | Promise<void>;
  readonly spaceProjectPickerTarget: Space | null;
  readonly closeSpaceProjectPicker: () => void;
  readonly handleBulkMoveProjects: (
    projectIds: ReadonlyArray<ProjectId>,
    spaceId: SpaceId,
  ) => Promise<ReadonlyArray<ProjectId>>;
  readonly projectContextMenuState: ProjectContextMenuState | null;
  readonly setProjectContextMenuState: React.Dispatch<
    React.SetStateAction<ProjectContextMenuState | null>
  >;
  readonly projectContextMenuProject: Project | null;
  readonly projectContextMenuAnchor: ReturnType<
    typeof import("~/lib/clientPointMenuAnchor").createClientPointMenuAnchor
  > | null;
  readonly projectContextMenuIsRunning: boolean;
  readonly projectContextMenuHasOpenServer: boolean;
  readonly projectContextMenuIsPinned: boolean;
  readonly projectContextMenuHasArchivableThreads: boolean;
  readonly projectContextMenuHasAnyThreads: boolean;
  readonly pinnedProjectAgentIdSet: ReadonlySet<ProjectId>;
  readonly summaryFor: (projectId: ProjectId) => ProjectAgentSummary | null;
  readonly handleProjectContextMenuAction: (
    projectId: ProjectId,
    clicked: ProjectContextMenuId,
  ) => Promise<void>;
  readonly handleCloseProjectContextMenu: () => void;
  readonly handleMoveProjectToSpace: (
    projectId: ProjectId,
    spaceId: SpaceId | null,
  ) => Promise<void>;
  readonly openSpaceCreator: (initialProjectId?: ProjectId) => void;
  readonly navCustomizeMenuPosition: { x: number; y: number } | null;
  readonly setNavCustomizeMenuPosition: React.Dispatch<
    React.SetStateAction<{ x: number; y: number } | null>
  >;
  readonly navCustomizeMenuAnchor: ReturnType<
    typeof import("~/lib/clientPointMenuAnchor").createClientPointMenuAnchor
  > | null;
  readonly setIsCustomizingNav: React.Dispatch<React.SetStateAction<boolean>>;
  readonly projectRunDialogProjectId: ProjectId | null;
  readonly projectRunDialogProject: Project | null;
  readonly projectRunDialogExistingRun: unknown;
  readonly projectRunDialogCommandDraft: string;
  readonly setProjectRunDialogCommandDraft: (command: string) => void;
  readonly projectRunDialogCommandIsValid: boolean;
  readonly closeProjectRunDialog: () => void;
  readonly handleConfirmProjectRun: () => void;
  readonly snoozeDialogThreadId: ThreadId | null;
  readonly snoozeDialogMounted: boolean;
  readonly setSnoozeDialogThreadId: React.Dispatch<React.SetStateAction<ThreadId | null>>;
  readonly snoozeThread: (threadId: ThreadId, duration: SnoozeDuration) => void;
  readonly sidebarThreadSummaryById: Record<string, SidebarThreadSummary>;
  readonly renameDialogThreadId: ThreadId | null;
  readonly setRenameDialogThreadId: React.Dispatch<React.SetStateAction<ThreadId | null>>;
  readonly commitRename: (
    threadId: ThreadId,
    newTitle: string,
    originalTitle: string,
  ) => Promise<void>;
  readonly relocateProjectDialogProject: Project | null;
  readonly setRelocateProjectDialogId: React.Dispatch<React.SetStateAction<ProjectId | null>>;
  readonly editProjectDialog: { projectId: ProjectId; open: boolean } | null;
  readonly setEditProjectDialog: React.Dispatch<
    React.SetStateAction<{ projectId: ProjectId; open: boolean } | null>
  >;
  readonly editProjectDialogProject: Project | null;
  readonly handleEditProjectSave: (
    projectId: ProjectId,
    next: EditProjectValue,
    previous: {
      readonly localName: string | null;
      readonly additionalFolders: ReadonlyArray<string>;
    },
  ) => Promise<void>;
  readonly projectAgentDialogState: {
    projectId: ProjectId;
    mode: "onboarding" | "edit";
    firstMessage?: string;
    discardable?: boolean;
  } | null;
  readonly setProjectAgentDialogState: React.Dispatch<
    React.SetStateAction<{
      projectId: ProjectId;
      mode: "onboarding" | "edit";
      firstMessage?: string;
      discardable?: boolean;
    } | null>
  >;
  readonly projectAgentDialogProject: Project | null;
  readonly postGroupPickupMessage: (
    coordinatorThreadId: ThreadId,
    text: string,
  ) => Promise<boolean>;
  readonly openNewCoordinator: (coordinatorThreadId: ThreadId) => void;
  readonly searchPaletteOpen: boolean;
  readonly setSearchPaletteOpen: React.Dispatch<React.SetStateAction<boolean>>;
  readonly searchPaletteMode: SidebarSearchPaletteMode;
  readonly setSearchPaletteMode: React.Dispatch<React.SetStateAction<SidebarSearchPaletteMode>>;
  readonly searchPaletteAllActions: readonly SidebarSearchAction[];
  readonly searchPaletteProjects: readonly SidebarSearchProject[];
  readonly handleCreatePaletteChat: () => Promise<void>;
  readonly handlePrimaryNewThread: () => void;
  readonly addProjectFromPath: (
    rawCwd: string,
    options?: {
      name?: string;
      createIfMissing?: boolean;
      spaceId?: SpaceId | null;
      additionalFolders?: ReadonlyArray<string>;
    },
  ) => Promise<void>;
  readonly openFeedbackDialog: () => void;
  readonly handleOpenProjectFromSearch: (projectId: string) => void;
  readonly sidebarProviderInstances: readonly ProviderInstanceOption[];
  readonly handleImportThread: (target: ThreadImportTarget, externalId: string) => Promise<void>;
  readonly activateThreadFromSidebarIntent: (threadId: ThreadId) => void;
}

export function SidebarDialogs(props: SidebarDialogsProps) {
  const { t } = useTranslation();
  const {
    navigate,
    homeDir,
    chatWorkspaceRoot,
    studioWorkspaceRoot,
    groupsWorkspaceRoot,
    projectById,
    allStandardProjectsBase,
    spaces,
    activeSpaceId,
    voidSpace,
    githubProvisioningAvailable,
    createProjectDialogOpen,
    setCreateProjectDialogOpen,
    createProjectSpaceId,
    setCreateProjectSpaceId,
    handleCreateProjectSubmit,
    spaceEditorOpen,
    spaceEditorMode,
    spaceEditorInitialValue,
    spaceEditorExistingNames,
    closeSpaceEditor,
    handleSpaceEditorSubmit,
    spaceProjectPickerTarget,
    closeSpaceProjectPicker,
    handleBulkMoveProjects,
    projectContextMenuState,
    setProjectContextMenuState,
    projectContextMenuProject,
    projectContextMenuAnchor,
    projectContextMenuIsRunning,
    projectContextMenuHasOpenServer,
    projectContextMenuIsPinned,
    projectContextMenuHasArchivableThreads,
    projectContextMenuHasAnyThreads,
    pinnedProjectAgentIdSet,
    summaryFor,
    handleProjectContextMenuAction,
    handleCloseProjectContextMenu,
    handleMoveProjectToSpace,
    openSpaceCreator,
    navCustomizeMenuPosition,
    setNavCustomizeMenuPosition,
    navCustomizeMenuAnchor,
    setIsCustomizingNav,
    projectRunDialogProjectId,
    projectRunDialogProject,
    projectRunDialogExistingRun,
    projectRunDialogCommandDraft,
    setProjectRunDialogCommandDraft,
    projectRunDialogCommandIsValid,
    closeProjectRunDialog,
    handleConfirmProjectRun,
    snoozeDialogThreadId,
    snoozeDialogMounted,
    setSnoozeDialogThreadId,
    snoozeThread,
    sidebarThreadSummaryById,
    renameDialogThreadId,
    setRenameDialogThreadId,
    commitRename,
    relocateProjectDialogProject,
    setRelocateProjectDialogId,
    editProjectDialog,
    setEditProjectDialog,
    editProjectDialogProject,
    handleEditProjectSave,
    projectAgentDialogState,
    setProjectAgentDialogState,
    projectAgentDialogProject,
    postGroupPickupMessage,
    openNewCoordinator,
    searchPaletteOpen,
    setSearchPaletteOpen,
    searchPaletteMode,
    setSearchPaletteMode,
    searchPaletteAllActions,
    searchPaletteProjects,
    handleCreatePaletteChat,
    handlePrimaryNewThread,
    addProjectFromPath,
    openFeedbackDialog,
    handleOpenProjectFromSearch,
    sidebarProviderInstances,
    handleImportThread,
    activateThreadFromSidebarIntent,
  } = props;

  return (
    <>
      <CreateProjectDialog
        open={createProjectDialogOpen}
        githubProvisioningAvailable={githubProvisioningAvailable}
        spaces={spaces}
        activeSpaceId={createProjectSpaceId === undefined ? activeSpaceId : createProjectSpaceId}
        defaultCloneParent={homeDir ?? "~"}
        onOpenChange={(open) => {
          setCreateProjectDialogOpen(open);
          if (!open) setCreateProjectSpaceId(undefined);
        }}
        onSubmit={handleCreateProjectSubmit}
      />

      <SpaceEditorDialog
        open={spaceEditorOpen}
        mode={spaceEditorMode}
        {...(spaceEditorInitialValue ? { initialValue: spaceEditorInitialValue } : {})}
        existingNames={spaceEditorExistingNames}
        onOpenChange={(open) => {
          if (!open) closeSpaceEditor();
        }}
        onSubmit={handleSpaceEditorSubmit}
      />

      <SpaceProjectPickerDialog
        open={spaceProjectPickerTarget !== null}
        targetSpace={spaceProjectPickerTarget}
        projects={allStandardProjectsBase}
        spaces={spaces}
        onOpenChange={(open) => {
          if (!open) closeSpaceProjectPicker();
        }}
        onSubmit={(projectIds) => {
          if (!spaceProjectPickerTarget) return;
          return handleBulkMoveProjects(projectIds, spaceProjectPickerTarget.id);
        }}
      />

      {projectContextMenuState && projectContextMenuProject && projectContextMenuAnchor ? (
        <Menu
          keepOpenOnSubmenuInteraction
          open
          onOpenChange={(open) => {
            if (!open) {
              setProjectContextMenuState(null);
            }
          }}
        >
          <ComposerPickerMenuPopup
            anchor={projectContextMenuAnchor}
            align="start"
            side="bottom"
            sideOffset={0}
            className={PROJECT_CONTEXT_MENU_PANEL_CLASS_NAME}
          >
            <MenuGroup>
              <MenuItem
                className={PROJECT_CONTEXT_MENU_ITEM_CLASS_NAME}
                onClick={() =>
                  void handleProjectContextMenuAction(
                    projectContextMenuState.projectId,
                    "open-in-finder",
                  )
                }
              >
                <ProjectContextMenuIcon icon={FolderOpenIcon} />
                <span>{t("workspace:project_openInFinder")}</span>
              </MenuItem>
              <MenuItem
                className={PROJECT_CONTEXT_MENU_ITEM_CLASS_NAME}
                onClick={() =>
                  void handleProjectContextMenuAction(
                    projectContextMenuState.projectId,
                    "open-in-kanban",
                  )
                }
              >
                <ProjectContextMenuIcon icon={KanbanIcon} />
                <span>{t("workspace:project_openInKanban")}</span>
              </MenuItem>
              <MenuItem
                className={PROJECT_CONTEXT_MENU_ITEM_CLASS_NAME}
                onClick={() =>
                  void handleProjectContextMenuAction(
                    projectContextMenuState.projectId,
                    "copy-path",
                  )
                }
              >
                <ProjectContextMenuIcon icon={CopyIcon} />
                <span>{t("workspace:copyPath")}</span>
              </MenuItem>
              <MenuSeparator />
              {projectContextMenuIsRunning ? (
                <MenuItem
                  className={PROJECT_CONTEXT_MENU_ITEM_CLASS_NAME}
                  onClick={() =>
                    void handleProjectContextMenuAction(
                      projectContextMenuState.projectId,
                      "stop-dev",
                    )
                  }
                >
                  <ProjectContextMenuIcon icon={StopFilledIcon} />
                  <span>{t("workspace:project_stopDev")}</span>
                </MenuItem>
              ) : (
                <MenuItem
                  className={PROJECT_CONTEXT_MENU_ITEM_CLASS_NAME}
                  onClick={() =>
                    void handleProjectContextMenuAction(
                      projectContextMenuState.projectId,
                      "start-dev",
                    )
                  }
                >
                  <ProjectContextMenuIcon icon={PlayIcon} />
                  <span>{t("workspace:runDialog_startDev")}</span>
                </MenuItem>
              )}
              {projectContextMenuHasOpenServer ? (
                <MenuItem
                  className={PROJECT_CONTEXT_MENU_ITEM_CLASS_NAME}
                  onClick={() =>
                    void handleProjectContextMenuAction(
                      projectContextMenuState.projectId,
                      "open-dev-server",
                    )
                  }
                >
                  <ProjectContextMenuIcon icon={ExternalLinkIcon} />
                  <span>{t("workspace:project_openDevServer")}</span>
                </MenuItem>
              ) : null}
              <MoveProjectToSpaceMenu
                spaceId={projectContextMenuProject.spaceId ?? null}
                spaces={spaces}
                voidSpace={voidSpace}
                onMove={(spaceId) =>
                  void handleMoveProjectToSpace(projectContextMenuProject.id, spaceId)
                }
              >
                <MenuSeparator />
                <MenuItem
                  className={PROJECT_CONTEXT_MENU_ITEM_CLASS_NAME}
                  onClick={() => {
                    const projectId = projectContextMenuProject.id;
                    handleCloseProjectContextMenu();
                    openSpaceCreator(projectId);
                  }}
                >
                  <span className={PROJECT_CONTEXT_MENU_ICON_CLASS_NAME}>
                    <AddPlusIcon />
                  </span>
                  <span>{t("workspace:newSpace2")}</span>
                </MenuItem>
              </MoveProjectToSpaceMenu>
              <MenuSeparator />
              <MenuItem
                className={PROJECT_CONTEXT_MENU_ITEM_CLASS_NAME}
                onClick={() =>
                  void handleProjectContextMenuAction(projectContextMenuState.projectId, "rename")
                }
              >
                <ProjectContextMenuIcon icon={PencilIcon} />
                <span>{t("workspace:editProject")}</span>
              </MenuItem>
              {isGroupContainerProject(projectContextMenuProject, {
                homeDir,
                chatWorkspaceRoot,
                studioWorkspaceRoot,
                groupsWorkspaceRoot,
              }) && summaryFor(projectContextMenuState.projectId)?.configured ? (
                <>
                  <MenuItem
                    className={PROJECT_CONTEXT_MENU_ITEM_CLASS_NAME}
                    onClick={() =>
                      void handleProjectContextMenuAction(
                        projectContextMenuState.projectId,
                        "edit-project-agent",
                      )
                    }
                  >
                    <ProjectContextMenuIcon icon={BotIcon} />
                    <span>{t("workspace:editCoordinator")}</span>
                  </MenuItem>
                  <MenuItem
                    className={PROJECT_CONTEXT_MENU_ITEM_CLASS_NAME}
                    onClick={() =>
                      void handleProjectContextMenuAction(
                        projectContextMenuState.projectId,
                        "toggle-pin-project-agent",
                      )
                    }
                  >
                    <ProjectContextMenuIcon icon={PinIcon} />
                    <span>
                      {pinActionLabel(
                        "coordinator",
                        pinnedProjectAgentIdSet.has(projectContextMenuState.projectId),
                      )}
                    </span>
                  </MenuItem>
                </>
              ) : null}
              <MenuItem
                className={PROJECT_CONTEXT_MENU_ITEM_CLASS_NAME}
                onClick={() =>
                  void handleProjectContextMenuAction(projectContextMenuState.projectId, "relocate")
                }
              >
                <ProjectContextMenuIcon icon={FolderOpenIcon} />
                <span>{t("workspace:changeProjectPath2")}</span>
              </MenuItem>
              <MenuItem
                className={PROJECT_CONTEXT_MENU_ITEM_CLASS_NAME}
                onClick={() =>
                  void handleProjectContextMenuAction(
                    projectContextMenuState.projectId,
                    "toggle-pin",
                  )
                }
              >
                <ProjectContextMenuIcon icon={PinIcon} />
                <span>{pinActionLabel("project", projectContextMenuIsPinned)}</span>
              </MenuItem>
              {projectContextMenuHasArchivableThreads || projectContextMenuHasAnyThreads ? (
                <MenuSeparator />
              ) : null}
              {projectContextMenuHasArchivableThreads ? (
                <MenuItem
                  className={PROJECT_CONTEXT_MENU_ITEM_CLASS_NAME}
                  onClick={() =>
                    void handleProjectContextMenuAction(
                      projectContextMenuState.projectId,
                      "archive-threads",
                    )
                  }
                >
                  <ProjectContextMenuIcon icon={ArchiveIcon} />
                  <span>{t("workspace:project_archiveThreads")}</span>
                </MenuItem>
              ) : null}
              {projectContextMenuHasAnyThreads ? (
                <MenuItem
                  className={PROJECT_CONTEXT_MENU_ITEM_CLASS_NAME}
                  onClick={() =>
                    void handleProjectContextMenuAction(
                      projectContextMenuState.projectId,
                      "delete-threads",
                    )
                  }
                >
                  <ProjectContextMenuIcon icon={Trash2} />
                  <span>{t("workspace:project_deleteThreads")}</span>
                </MenuItem>
              ) : null}
              <MenuSeparator />
              <MenuItem
                className={PROJECT_CONTEXT_MENU_ITEM_CLASS_NAME}
                onClick={() =>
                  void handleProjectContextMenuAction(projectContextMenuState.projectId, "delete")
                }
              >
                <ProjectContextMenuIcon icon={XIcon} />
                <span>{t("workspace:edit_remove")}</span>
              </MenuItem>
            </MenuGroup>
          </ComposerPickerMenuPopup>
        </Menu>
      ) : null}

      {navCustomizeMenuPosition && navCustomizeMenuAnchor ? (
        <Menu
          open
          onOpenChange={(open) => {
            if (!open) {
              setNavCustomizeMenuPosition(null);
            }
          }}
        >
          <ComposerPickerMenuPopup
            anchor={navCustomizeMenuAnchor}
            align="start"
            side="bottom"
            sideOffset={0}
            className={SIDEBAR_CONTEXT_MENU_PANEL_CLASS_NAME}
          >
            <MenuGroup>
              <MenuItem
                className={SIDEBAR_CONTEXT_MENU_ITEM_CLASS_NAME}
                onClick={() => {
                  setNavCustomizeMenuPosition(null);
                  setIsCustomizingNav(true);
                }}
              >
                <SidebarContextMenuIcon icon={CustomizeIcon} />
                <span>{t("workspace:customize")}</span>
              </MenuItem>
            </MenuGroup>
          </ComposerPickerMenuPopup>
        </Menu>
      ) : null}

      <Dialog
        open={projectRunDialogProjectId !== null}
        onOpenChange={(open) => {
          if (!open) {
            closeProjectRunDialog();
          }
        }}
      >
        <DialogPopup className="max-w-md">
          <DialogHeader>
            <DialogTitle className="flex items-center gap-2 text-base">
              <PlayIcon className="size-4 text-emerald-500" />
              {t("workspace:runDialog_startDev")}
            </DialogTitle>
            <DialogDescription>
              {projectRunDialogProject ? projectRunDialogProject.name : t("chat:detail_project")}
            </DialogDescription>
          </DialogHeader>
          <DialogPanel className="space-y-2">
            <label
              htmlFor="project-run-command-input"
              className="block text-ui-xs font-medium text-muted-foreground"
            >
              {t("workspace:scripts_command")}
            </label>
            <Input
              id="project-run-command-input"
              autoFocus
              spellCheck={false}
              autoComplete="off"
              autoCapitalize="off"
              autoCorrect="off"
              placeholder={t("workspace:runDialog_commandPlaceholder")}
              value={projectRunDialogCommandDraft}
              aria-invalid={projectRunDialogCommandIsValid ? undefined : true}
              onChange={(event) => setProjectRunDialogCommandDraft(event.target.value)}
              onKeyDown={(event) => {
                if (event.key === "Enter" && !isImeComposingKeyEvent(event.nativeEvent)) {
                  event.preventDefault();
                  handleConfirmProjectRun();
                }
              }}
            />
            {projectRunDialogCommandIsValid ? null : (
              <p className="text-ui-sm text-destructive">{t("workspace:runDialog_enterCommand")}</p>
            )}
          </DialogPanel>
          <DialogFooter>
            <Button variant="outline" onClick={closeProjectRunDialog}>
              {t("common:form_cancel")}
            </Button>
            <Button
              onClick={handleConfirmProjectRun}
              disabled={!projectRunDialogCommandIsValid || Boolean(projectRunDialogExistingRun)}
            >
              <PlayIcon className="size-4" />
              {t("workspace:runDialog_run")}
            </Button>
          </DialogFooter>
        </DialogPopup>
      </Dialog>

      {snoozeDialogThreadId !== null || snoozeDialogMounted ? (
        <Suspense fallback={null}>
          <LazySnoozeUntilDialog
            open={snoozeDialogThreadId !== null}
            currentSnoozedUntil={
              snoozeDialogThreadId
                ? (sidebarThreadSummaryById[snoozeDialogThreadId]?.snoozedUntil ?? null)
                : null
            }
            onOpenChange={(nextOpen) => {
              if (!nextOpen) setSnoozeDialogThreadId(null);
            }}
            onSnooze={(deadline) => {
              if (snoozeDialogThreadId !== null) snoozeThread(snoozeDialogThreadId, deadline);
            }}
          />
        </Suspense>
      ) : null}
      <RenameThreadDialog
        open={renameDialogThreadId !== null}
        currentTitle={
          renameDialogThreadId ? (sidebarThreadSummaryById[renameDialogThreadId]?.title ?? "") : ""
        }
        onOpenChange={(nextOpen) => {
          if (!nextOpen) setRenameDialogThreadId(null);
        }}
        onSave={(newTitle) => {
          if (renameDialogThreadId === null) return;
          const target = sidebarThreadSummaryById[renameDialogThreadId];
          if (!target) return;
          void commitRename(target.id, newTitle, target.title);
        }}
      />

      {relocateProjectDialogProject ? (
        <Suspense fallback={null}>
          <LazyRelocateProjectDialog
            projectId={relocateProjectDialogProject.id}
            workspaceRoot={relocateProjectDialogProject.cwd}
            onOpenChange={(open) => {
              if (!open) setRelocateProjectDialogId(null);
            }}
          />
        </Suspense>
      ) : null}

      {editProjectDialogProject ? (
        <Suspense fallback={null}>
          <LazyEditProjectDialog
            open={editProjectDialog?.open ?? false}
            cwd={editProjectDialogProject.cwd}
            folderName={editProjectDialogProject.folderName}
            initialValue={{
              name: editProjectDialogProject.localName ?? "",
              appearance: editProjectDialogProject.appearance ?? null,
              additionalFolders: editProjectDialogProject.additionalFolders ?? [],
            }}
            editFolders={editProjectDialogProject.kind === "project"}
            onOpenChange={(nextOpen) => {
              if (!nextOpen)
                setEditProjectDialog((current) => current && { ...current, open: false });
            }}
            onSave={(next) =>
              handleEditProjectSave(editProjectDialogProject.id, next, {
                localName: editProjectDialogProject.localName,
                additionalFolders: editProjectDialogProject.additionalFolders ?? [],
              })
            }
          />
        </Suspense>
      ) : null}

      {projectAgentDialogProject ? (
        <Suspense fallback={null}>
          <LazyGroupSettingsDialog
            key={projectAgentDialogProject.id}
            open={projectAgentDialogState !== null}
            mode={projectAgentDialogState?.mode ?? "onboarding"}
            projectId={projectAgentDialogProject.id}
            projectName={projectAgentDialogProject.name}
            workspacePath={projectAgentDialogProject.cwd}
            defaultModelSelection={projectAgentDialogProject.defaultModelSelection ?? null}
            allowDiscard={projectAgentDialogState?.discardable === true}
            onOpenChange={(open) => {
              if (!open) {
                setProjectAgentDialogState(null);
              }
            }}
            onSaved={(overview) => {
              if (projectAgentDialogState?.mode !== "onboarding") return;
              const coordinatorThreadId = overview.config?.coordinatorThreadId;
              const firstMessage = projectAgentDialogState.firstMessage;
              if (coordinatorThreadId && firstMessage) {
                void postGroupPickupMessage(coordinatorThreadId, firstMessage);
              }
              if (coordinatorThreadId) {
                openNewCoordinator(coordinatorThreadId);
              }
            }}
          />
        </Suspense>
      ) : null}

      {searchPaletteOpen ? (
        <SidebarSearchPaletteController
          open={searchPaletteOpen}
          mode={searchPaletteMode}
          onModeChange={setSearchPaletteMode}
          onOpenChange={(open) => {
            setSearchPaletteOpen(open);
            if (!open) {
              setSearchPaletteMode("search");
            }
          }}
          actions={searchPaletteAllActions}
          projects={searchPaletteProjects}
          projectById={projectById}
          onCreateChat={() => void handleCreatePaletteChat()}
          onCreateThread={handlePrimaryNewThread}
          onAddProjectPath={addProjectFromPath}
          homeDir={homeDir}
          onOpenSettings={(
            section: SettingsSectionId | undefined,
            options?: { target?: string },
          ) => {
            void navigate({
              to: "/settings",
              search: (previous) => ({
                ...previous,
                ...(section === "usage" ? { computer: "local" } : {}),
                ...settingsPageSearch(section, options?.target),
              }),
            });
          }}
          onOpenFeedback={() => openFeedbackDialog()}
          onOpenUsageSettings={() => {
            void navigate({
              to: "/settings",
              search: { section: "usage", computer: "local" },
            });
          }}
          onOpenProject={(
            projectId: string,
            host?: SidebarSearchHost,
            session?: WorkspaceSession,
          ) => {
            if (!host) {
              handleOpenProjectFromSearch(projectId);
              return;
            }
            const navigation = session && readAvailableWorkspaceNavigation(session);
            if (
              !session ||
              !navigation ||
              !session.summary?.projects.some((project) => project.id === projectId)
            )
              return;
            void navigation
              .openProject(projectId)
              .then((path) => openWorkspacePath(session, path))
              .catch((error: unknown) => {
                toastManager.add({
                  type: "error",
                  title: "Could not open project",
                  description:
                    error instanceof Error ? error.message : "Try again after reconnecting.",
                });
              });
          }}
          providerInstances={sidebarProviderInstances}
          onImportThread={handleImportThread}
          onOpenImportedThread={(threadId) => {
            void navigate({ to: "/$threadId", params: { threadId } });
          }}
          onOpenThread={(
            threadId: string,
            host?: SidebarSearchHost,
            session?: WorkspaceSession,
          ) => {
            if (!host) {
              activateThreadFromSidebarIntent(ThreadId.makeUnsafe(threadId));
              return;
            }
            if (
              session?.summary?.threads.some(
                (thread) => thread.id === threadId && !thread.archivedAt,
              )
            )
              openWorkspacePath(session, `/${threadId}`);
          }}
        />
      ) : null}
    </>
  );
}
