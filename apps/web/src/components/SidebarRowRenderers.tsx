import {
  type AutomationDefinition,
  type OrchestrationThreadPullRequest,
  type ProjectId,
  type ServerLocalServerProcess,
  type SpaceId,
  type ThreadId,
} from "@qooqi/contracts";
import { type useNavigate } from "@tanstack/react-router";
import {
  type DragEvent as ReactDragEvent,
  type MouseEvent,
  type PointerEvent as ReactPointerEvent,
  type ReactNode,
} from "react";
import { useTranslation } from "~/i18n";
import { pinActionLabel, PinStatusIcon } from "~/lib/pin";
import { cn } from "~/lib/utils";
import {
  disclosureContentClassName,
  disclosureShellClassName,
  DISCLOSURE_INNER_CLASS,
} from "~/lib/disclosureMotion";
import { type AppSettings } from "../appSettings";
import { modelQueryOptionsForProviderInstance } from "../hooks/useProviderModelCatalog";
import {
  resolveThreadPullRequestFallback,
  type ThreadPullRequest,
} from "../hooks/useThreadPullRequests";
import { resolveProviderDiscoveryCwd } from "../lib/providerDiscovery";
import { beginThreadDrag, endThreadDrag } from "../lib/threadDrag";
import {
  workspaceThreadKey,
  type WorkspaceProjectEntry,
  type WorkspaceThreadEntry,
} from "../lib/hosts/workspaceSidebar";
import { useRemoteProjectSpacesStore } from "../remoteProjectSpacesStore";
import { type ProjectRunState } from "../projectRunStore";
import {
  SIDEBAR_CHILD_CHIP_GAP_PX,
  SIDEBAR_CHILD_CHIP_WIDTH_PX,
  SIDEBAR_CHILD_INDENT_PX,
  SIDEBAR_EMPTY_STATE_CLASS_NAME,
  SIDEBAR_HEADER_LEADING_ACTION_CLASS_NAME,
  SIDEBAR_HEADER_LEADING_ACTION_REVEAL_CLASS_NAME,
  SIDEBAR_HEADER_ROW_CLASS_NAME,
  SIDEBAR_NESTED_LIST_GAP_CLASS_NAME,
  SIDEBAR_NESTED_LIST_OFFSET_CLASS_NAME,
  SIDEBAR_PROJECT_NAME_CLASS_NAME,
  SIDEBAR_ROW_ACTIVE_CLASS_NAME,
  SIDEBAR_ROW_HOVER_CLASS_NAME,
  SIDEBAR_ROW_IDLE_TEXT_CLASS_NAME,
  SIDEBAR_ROW_LABEL_TEXT_CLASS_NAME,
  SIDEBAR_ROW_SNOOZE_REMINDER_CLASS_NAME,
  SIDEBAR_SECTION_LABEL_CLASS_NAME,
  SIDEBAR_THREAD_GLYPH_CENTER_PX,
  SIDEBAR_THREAD_ROW_FIRST_LINE_CENTER_CLASS_NAME,
  SIDEBAR_THREAD_ROW_PADDING_PX,
  sidebarHoverRevealHideClassName,
} from "../sidebarRowStyles";
import { formatRelativeTime } from "../lib/relativeTime";
import { type VoidSpacePresentation } from "../lib/spaceGrouping";
import { selectThreadTerminalState, type ThreadTerminalState } from "../terminalStateStore";
import type { Project, SidebarThreadSummary, Space } from "../types";
import {
  AddPlusIcon,
  CodeReviewIcon,
  NewThreadIcon,
  TemporaryThreadIcon,
  TerminalIcon,
} from "~/lib/icons";
import { MoveProjectToSpaceMenu } from "./MoveProjectToSpaceMenu";
import { ProjectHoverCardContent } from "./ProjectHoverCardContent";
import { ProjectDisclosureChevron, ProjectSidebarIcon } from "./ProjectSidebarIcon";
import {
  collectAgentCreatedDescendants,
  createSidebarThreadHoverAnchorId,
  resolveSidebarProjectRowLabel,
  resolveThreadHoverCardMetadata,
  resolveThreadProjectLabel,
  resolveThreadRowAriaLabel,
  resolveThreadRowClassName,
  resolveThreadStatusTrailingIndicator,
  THREAD_STATUS_LABEL_KEYS,
  type SidebarDerivedProjectData,
  type SidebarProjectEntry,
  type ThreadStatusPill,
} from "./Sidebar.logic";
import { ActivityThreadRow } from "./SidebarActivityView";
import {
  resolveActivityPriorityTier,
  resolveChildThreadsTier,
  resolveChildThreadsTone,
} from "./SidebarActivityView.logic";
import { SidebarChildThreadsChip } from "./SidebarChildThreadsChip";
import { SidebarIconButton } from "./SidebarIconButton";
import { SidebarLeadingIcon } from "./SidebarLeadingIcon";
import { SidebarMetaChipStack } from "./SidebarMetaChip";
import { type SortableProjectHandleProps } from "./SidebarProjectList";
import { SidebarProjectRowContent } from "./SidebarProjectRowContent";
import { SidebarRowHoverActions } from "./SidebarRowHoverActions";
import { SidebarSectionToolbar } from "./SidebarSectionToolbar";
import { SidebarStatusTrailingGlyph } from "./SidebarStatusTrailingGlyph";
import {
  BackArrowIcon,
  isHandoffShownInAvatar,
  PINNED_ROW_PADDING_PX,
  preventFocusOnMouseDown,
  PROJECT_ROW_CHEVRON_CLASS_NAME,
  ProjectRunIndicatorDot,
  renderChildThreadStems,
  resolveThreadRowMetaChips,
  resolveThreadRowPrChip,
  terminalStatusFromThreadState,
  THREAD_ROW_META_CHIP_HOVER_FADE_CLASS_NAME,
  threadRowStatusSlotClassName,
  type ProjectContextMenuId,
  type ThreadMetaChip,
} from "./SidebarThreadMeta";
import { SidebarThreadRowContent } from "./SidebarThreadRowContent";
import { SpaceEmptyState } from "./SpaceEmptyState";
import { PROJECT_SPACE_DRAG_MIME } from "./SpaceSwitcher";
import { ThreadArchiveActionButton } from "./ThreadArchiveActionButton";
import { ThreadHoverCardContent } from "./ThreadHoverCardContent";
import { ThreadPinToggleButton } from "./ThreadPinToggleButton";
import {
  SIDEBAR_HOVER_CARD_POPUP_PROPS,
  SIDEBAR_HOVER_CARD_SURFACE_CLASS_NAME,
  SIDEBAR_HOVER_CARD_TRIGGER_PROPS,
} from "./sidebarHoverCardStyles";
import {
  abbreviateHomePath,
  createProjectHoverCardAnchor,
  createThreadHoverCardAnchor,
} from "./sidebarHoverCardAnchors";
import { WorkspaceProjectItem, WorkspaceThreadRow } from "./hosts/WorkspaceProjects";
import { DisclosureChevron } from "./ui/DisclosureChevron";
import { ShortcutKbd } from "./ui/kbd";
import { PreviewCard, PreviewCardPopup, PreviewCardTrigger } from "./ui/preview-card";
import {
  SidebarGroup,
  SidebarMenu,
  SidebarMenuButton,
  SidebarMenuItem,
  SidebarMenuSub,
  SidebarMenuSubButton,
  SidebarMenuSubItem,
} from "./ui/sidebar";
import { Tooltip, TooltipPopup, TooltipTrigger } from "./ui/tooltip";
import type { DraftThreadState } from "../composerDraftStore";
import type { RailSpacesSection } from "../appRail.logic";

export type SidebarRailSpaceItem =
  | { readonly kind: "local"; readonly project: Project }
  | { readonly kind: "remote"; readonly entry: WorkspaceProjectEntry };

type ThreadNesting = Pick<
  SidebarProjectEntry,
  "depth" | "childCount" | "childrenCollapsed" | "isLastChild" | "guideContinues"
>;

function SidebarThreadHoverActions(input: {
  readonly threadId: ThreadId;
  readonly toneClassName: string;
  readonly isPinned: boolean;
  readonly includePinToggle?: boolean;
  readonly onTogglePinned: (threadId: ThreadId) => void;
  readonly onArchive: (threadId: ThreadId) => void;
}) {
  const includePinToggle = input.includePinToggle !== false;

  return (
    <SidebarRowHoverActions threadId={input.threadId}>
      <div className="pointer-events-auto inline-flex items-center gap-2">
        {includePinToggle ? (
          <ThreadPinToggleButton
            pinned={input.isPinned}
            presentation="inline"
            toneClassName={input.toneClassName}
            onToggle={(event) => {
              event.preventDefault();
              event.stopPropagation();
              input.onTogglePinned(input.threadId);
            }}
          />
        ) : null}
        <ThreadArchiveActionButton
          threadId={input.threadId}
          toneClassName={input.toneClassName}
          onArchive={() => input.onArchive(input.threadId)}
        />
      </div>
    </SidebarRowHoverActions>
  );
}

function SidebarThreadRowTrailingCluster(input: {
  readonly threadJumpLabel: string | null;
  readonly rightMetaChips: ThreadMetaChip[];
  readonly prChip: ThreadMetaChip | null;
  readonly threadStatus: ThreadStatusPill | null;
  readonly timestampToneClassName?: string;
  readonly hoverActions: ReactNode;
}) {
  const trailingStatus = resolveThreadStatusTrailingIndicator({
    status: input.threadStatus,
    slotOccupied: Boolean(input.threadJumpLabel),
  });
  return (
    <div className="relative flex min-w-0 items-center justify-end gap-2 group-hover/thread-row:min-w-12 group-focus-within/thread-row:min-w-12">
      {input.rightMetaChips.length > 0 ? (
        <div className={cn("shrink-0", THREAD_ROW_META_CHIP_HOVER_FADE_CLASS_NAME)}>
          <SidebarMetaChipStack chips={input.rightMetaChips} />
        </div>
      ) : null}
      {input.threadJumpLabel ? (
        <ShortcutKbd
          shortcutLabel={input.threadJumpLabel}
          title={input.threadJumpLabel}
          groupClassName={cn(THREAD_ROW_META_CHIP_HOVER_FADE_CLASS_NAME, "shrink")}
        />
      ) : null}
      {trailingStatus ? (
        <span
          title={trailingStatus.label}
          className={threadRowStatusSlotClassName(input.timestampToneClassName)}
        >
          <SidebarStatusTrailingGlyph status={trailingStatus} />
        </span>
      ) : null}
      {input.prChip ? (
        <div className={cn("shrink-0", THREAD_ROW_META_CHIP_HOVER_FADE_CLASS_NAME)}>
          <SidebarMetaChipStack chips={[input.prChip]} />
        </div>
      ) : null}
      {input.hoverActions}
    </div>
  );
}

function SidebarChildThreadsChipControl(input: {
  readonly threadId: ThreadId;
  readonly count: number;
  readonly collapsed: boolean;
  readonly glyphLeftPx: number;
  readonly overlaysGlyph: boolean;
  readonly agentChildrenByThreadId: ReadonlyMap<ThreadId, readonly SidebarThreadSummary[]> | null;
  readonly resolveThreadStatusForSidebar: (thread: SidebarThreadSummary) => ThreadStatusPill | null;
  readonly toggleChildParentCollapsed: (threadId: ThreadId) => void;
}) {
  const tone = input.collapsed
    ? resolveChildThreadsTone(
        resolveChildThreadsTier(
          collectAgentCreatedDescendants(input.threadId, input.agentChildrenByThreadId),
          (thread) => resolveActivityPriorityTier(input.resolveThreadStatusForSidebar(thread)),
        ),
      )
    : "quiet";
  const left = input.overlaysGlyph
    ? input.glyphLeftPx + SIDEBAR_THREAD_GLYPH_CENTER_PX - SIDEBAR_CHILD_CHIP_WIDTH_PX / 2
    : input.glyphLeftPx - SIDEBAR_CHILD_CHIP_GAP_PX - SIDEBAR_CHILD_CHIP_WIDTH_PX;
  return (
    <SidebarChildThreadsChip
      count={input.count}
      collapsed={input.collapsed}
      tone={tone}
      onToggle={() => input.toggleChildParentCollapsed(input.threadId)}
      className={cn("absolute -translate-y-1/2", SIDEBAR_THREAD_ROW_FIRST_LINE_CENTER_CLASS_NAME)}
      style={{ left }}
    />
  );
}

export interface SidebarThreadHoverCardPopupProps {
  readonly thread: SidebarThreadSummary;
  readonly hoverAnchorId: string;
  readonly isActive: boolean;
  readonly pullRequests: ReadonlyMap<ThreadId, ThreadPullRequest>;
  readonly externalActivityRows: ReadonlyMap<
    ThreadId,
    {
      entry: WorkspaceThreadEntry;
      hostName: string;
      status: ThreadStatusPill | null;
      onOpen: () => void;
    }
  >;
  readonly activityProjectById: ReadonlyMap<ProjectId, Project>;
  readonly resolveThreadStatusForSidebar: (thread: SidebarThreadSummary) => ThreadStatusPill | null;
  readonly formatLocale: string | undefined;
  readonly openPrLink: (event: MouseEvent<HTMLElement>, prUrl: string) => void;
  readonly appSettings: AppSettings;
  readonly serverCwd: string | null;
  readonly agentChildrenByThreadId: ReadonlyMap<ThreadId, readonly SidebarThreadSummary[]> | null;
}

function SidebarThreadHoverCardPopup(props: SidebarThreadHoverCardPopupProps) {
  const {
    thread,
    hoverAnchorId,
    isActive,
    pullRequests,
    externalActivityRows,
    activityProjectById,
    resolveThreadStatusForSidebar,
    formatLocale,
    openPrLink,
    appSettings,
    serverCwd,
    agentChildrenByThreadId,
  } = props;
  // Activity lists chats from connected computers too; they carry the host's project, status and name.
  const remote = externalActivityRows.get(thread.id);
  const hoverProject = activityProjectById.get(thread.projectId) ?? null;
  const hoverMetadata = resolveThreadHoverCardMetadata({
    thread,
    project: hoverProject,
  });
  const hoverStatus = resolveThreadStatusTrailingIndicator({
    status: remote ? remote.status : resolveThreadStatusForSidebar(thread),
    isActive,
  });
  return (
    <TooltipPopup
      {...SIDEBAR_HOVER_CARD_POPUP_PROPS}
      // Zero the viewport inset to match the project PreviewCard; the var also drives the viewport width calc.
      viewportClassName="[--viewport-inline-padding:0px] py-0"
      anchor={createThreadHoverCardAnchor(hoverAnchorId)}
      className={cn(SIDEBAR_HOVER_CARD_SURFACE_CLASS_NAME, "whitespace-normal leading-tight")}
    >
      <ThreadHoverCardContent
        threadId={thread.id}
        title={thread.title}
        timeLabel={formatRelativeTime(
          thread.updatedAt ?? thread.createdAt,
          undefined,
          formatLocale,
        )}
        projectName={hoverMetadata.projectName}
        projectCwd={remote ? null : hoverMetadata.projectCwd}
        projectAppearance={hoverProject?.appearance ?? null}
        sourceProjectName={hoverMetadata.sourceProjectName}
        branch={hoverMetadata.branch}
        worktreeName={hoverMetadata.worktreeName}
        pullRequest={pullRequests.get(thread.id) ?? null}
        onOpenPullRequest={openPrLink}
        model={thread.modelSelection}
        modelCatalogQueryOptions={modelQueryOptionsForProviderInstance({
          provider: thread.modelSelection.provider,
          instanceId: thread.modelSelection.instanceId ?? thread.modelSelection.provider,
          settings: appSettings,
          enabled: false,
          cwd: resolveProviderDiscoveryCwd({
            activeThreadWorktreePath: thread.worktreePath,
            activeProjectCwd: hoverProject?.cwd ?? null,
            serverCwd,
          }),
        })}
        status={hoverStatus}
        hostName={remote?.hostName ?? null}
        childThreadCount={agentChildrenByThreadId?.get(thread.id)?.length ?? 0}
      />
    </TooltipPopup>
  );
}

function SidebarProjectHoverCardPopup(props: {
  readonly project: Project;
  readonly chatCount: number;
  readonly isPinned: boolean;
  readonly homeDir: string | null;
  readonly onTogglePin: (projectId: ProjectId) => void;
  readonly onEditProject: (projectId: ProjectId) => void;
}) {
  const { project, chatCount, isPinned, homeDir, onTogglePin, onEditProject } = props;
  return (
    <PreviewCardPopup
      {...SIDEBAR_HOVER_CARD_POPUP_PROPS}
      anchor={createProjectHoverCardAnchor(project.id)}
      className={SIDEBAR_HOVER_CARD_SURFACE_CLASS_NAME}
    >
      <ProjectHoverCardContent
        name={project.name}
        cwd={project.cwd}
        appearance={project.appearance ?? null}
        isPinned={isPinned}
        chatCount={chatCount}
        path={abbreviateHomePath(project.cwd, homeDir)}
        onTogglePin={() => onTogglePin(project.id)}
        onEditProject={() => onEditProject(project.id)}
      />
    </PreviewCardPopup>
  );
}

interface SharedThreadRowCallbacks {
  readonly scheduleThreadHoverPrewarm: (threadId: ThreadId) => void;
  readonly cancelHoverPrewarm: () => void;
  readonly primeThreadActivation: (
    event: ReactPointerEvent<HTMLElement>,
    threadId: ThreadId,
  ) => void;
  readonly activateThreadRow: (threadId: ThreadId, row: HTMLElement) => void;
  readonly openRenameThreadDialog: (threadId: ThreadId) => void;
  readonly handleThreadRenamePointerUp: (
    event: ReactPointerEvent<HTMLElement>,
    threadId: ThreadId,
  ) => void;
  readonly handleThreadContextMenu: (
    threadId: ThreadId,
    position: { x: number; y: number },
  ) => Promise<void>;
  readonly toggleThreadPinned: (threadId: ThreadId) => void;
  readonly archiveThreadWithUndo: (threadId: ThreadId) => Promise<void>;
  readonly toggleChildParentCollapsed: (threadId: ThreadId) => void;
}

function SidebarPinnedThreadRow(props: {
  readonly thread: SidebarThreadSummary;
  readonly nesting: ThreadNesting | undefined;
  readonly terminalStateByThreadId: Record<ThreadId, ThreadTerminalState>;
  readonly visualActiveSidebarThreadId: ThreadId | null;
  readonly activeSidebarThreadId: ThreadId | null;
  readonly projectById: ReadonlyMap<ProjectId, Project>;
  readonly automationsByThreadId: ReadonlyMap<ThreadId, readonly AutomationDefinition[]>;
  readonly resolveThreadStatusForSidebar: (thread: SidebarThreadSummary) => ThreadStatusPill | null;
  readonly prByThreadId: ReadonlyMap<ThreadId, ThreadPullRequest>;
  readonly visibleThreadJumpLabelByThreadId: ReadonlyMap<ThreadId, string>;
  readonly agentChildrenByThreadId: ReadonlyMap<ThreadId, readonly SidebarThreadSummary[]> | null;
  readonly callbacks: SharedThreadRowCallbacks;
  readonly renderThreadHoverCardPopup: (
    thread: SidebarThreadSummary,
    hoverAnchorId: string,
    isActive: boolean,
    pullRequests?: ReadonlyMap<ThreadId, ThreadPullRequest>,
  ) => ReactNode;
}) {
  const {
    thread,
    nesting,
    terminalStateByThreadId,
    visualActiveSidebarThreadId,
    activeSidebarThreadId,
    projectById,
    automationsByThreadId,
    resolveThreadStatusForSidebar,
    prByThreadId,
    visibleThreadJumpLabelByThreadId,
    agentChildrenByThreadId,
    callbacks,
    renderThreadHoverCardPopup,
  } = props;

  const nestDepth = nesting?.depth ?? 0;
  const childCount = nesting?.childCount ?? 0;
  const childrenCollapsed = nesting?.childrenCollapsed === true;
  const threadTerminalState = selectThreadTerminalState(terminalStateByThreadId, thread.id);
  const threadEntryPoint = threadTerminalState.entryPoint;
  const terminalStatus = terminalStatusFromThreadState({
    runningTerminalIds: threadTerminalState.runningTerminalIds,
    terminalAttentionStatesById: threadTerminalState.terminalAttentionStatesById,
  });
  const terminalCount = threadTerminalState.terminalIds.length;
  const isActive = visualActiveSidebarThreadId === thread.id;
  const projectLabel = resolveThreadProjectLabel(projectById.get(thread.projectId));
  const rightMetaChips = resolveThreadRowMetaChips({
    thread,
    includeHandoffBadge: true,
    handoffShownInAvatar: isHandoffShownInAvatar(thread, threadEntryPoint),
    threadAutomations: automationsByThreadId.get(thread.id),
  });
  const threadStatus = resolveThreadStatusForSidebar(thread);
  const pr = prByThreadId.get(thread.id) ?? null;
  const prChip = !thread.forkSourceThreadId && pr ? resolveThreadRowPrChip(pr) : null;
  const threadJumpLabel = visibleThreadJumpLabelByThreadId.get(thread.id) ?? null;
  const hoverAnchorId = createSidebarThreadHoverAnchorId({
    scope: "pinned",
    threadId: thread.id,
  });
  return (
    <Tooltip>
      <TooltipTrigger
        {...SIDEBAR_HOVER_CARD_TRIGGER_PROPS}
        render={
          <div
            data-thread-hover-anchor={hoverAnchorId}
            className="group/thread-row relative w-full"
          />
        }
      >
        {renderChildThreadStems(nesting, PINNED_ROW_PADDING_PX)}
        {childCount > 0 ? (
          <SidebarChildThreadsChipControl
            threadId={thread.id}
            count={childCount}
            collapsed={childrenCollapsed}
            glyphLeftPx={PINNED_ROW_PADDING_PX + nestDepth * SIDEBAR_CHILD_INDENT_PX}
            overlaysGlyph
            agentChildrenByThreadId={agentChildrenByThreadId}
            resolveThreadStatusForSidebar={resolveThreadStatusForSidebar}
            toggleChildParentCollapsed={callbacks.toggleChildParentCollapsed}
          />
        ) : null}
        <div
          role="button"
          tabIndex={0}
          data-thread-item
          aria-label={resolveThreadRowAriaLabel(thread)}
          aria-description={prChip?.tooltip}
          className={cn(
            SIDEBAR_HEADER_ROW_CLASS_NAME,
            "relative gap-1.5 pr-2 transition-colors",
            isActive
              ? SIDEBAR_ROW_ACTIVE_CLASS_NAME
              : cn(
                  SIDEBAR_ROW_IDLE_TEXT_CLASS_NAME,
                  SIDEBAR_ROW_HOVER_CLASS_NAME,
                  threadStatus?.label === "Reminder" && SIDEBAR_ROW_SNOOZE_REMINDER_CLASS_NAME,
                ),
          )}
          style={
            nestDepth > 0
              ? { paddingLeft: PINNED_ROW_PADDING_PX + nestDepth * SIDEBAR_CHILD_INDENT_PX }
              : undefined
          }
          onMouseEnter={() => callbacks.scheduleThreadHoverPrewarm(thread.id)}
          onMouseLeave={callbacks.cancelHoverPrewarm}
          onPointerDown={(event) => callbacks.primeThreadActivation(event, thread.id)}
          onClick={(event) => callbacks.activateThreadRow(thread.id, event.currentTarget)}
          onDoubleClick={(event) => {
            event.preventDefault();
            event.stopPropagation();
            callbacks.openRenameThreadDialog(thread.id);
          }}
          onPointerUp={(event) => callbacks.handleThreadRenamePointerUp(event, thread.id)}
          onKeyDown={(event) => {
            if (event.key === "Enter" || event.key === " ") {
              event.preventDefault();
              callbacks.activateThreadRow(thread.id, event.currentTarget);
            }
          }}
          onContextMenu={(event) => {
            event.preventDefault();
            void callbacks.handleThreadContextMenu(thread.id, {
              x: event.clientX,
              y: event.clientY,
            });
          }}
        >
          <SidebarThreadRowContent
            thread={thread}
            terminalEntryPoint={threadEntryPoint === "terminal"}
            terminalStatus={terminalStatus}
            terminalCount={terminalCount}
            isActive={isActive}
            variant="pinned"
            hideLeadingGlyph={childCount > 0}
            pendingStatusColorClass={
              threadStatus?.label === "Pending Approval" ? threadStatus.colorClass : null
            }
            suffix={
              projectLabel ? (
                <span
                  className={cn(
                    "min-w-0 max-w-[40%] truncate text-right text-ui-meta text-[var(--color-text-foreground-tertiary)]",
                    threadJumpLabel ? "shrink-[2]" : "shrink-0",
                  )}
                >
                  {projectLabel}
                </span>
              ) : null
            }
          />
          <div className="flex min-w-0 items-center">
            <SidebarThreadRowTrailingCluster
              threadJumpLabel={threadJumpLabel}
              rightMetaChips={rightMetaChips}
              prChip={prChip}
              threadStatus={threadStatus}
              timestampToneClassName="text-[var(--color-text-foreground-tertiary)]"
              hoverActions={
                <SidebarThreadHoverActions
                  threadId={thread.id}
                  toneClassName="text-[var(--color-text-foreground-tertiary)]"
                  isPinned
                  onTogglePinned={callbacks.toggleThreadPinned}
                  onArchive={(threadId) => void callbacks.archiveThreadWithUndo(threadId)}
                />
              }
            />
          </div>
        </div>
      </TooltipTrigger>
      {renderThreadHoverCardPopup(thread, hoverAnchorId, activeSidebarThreadId === thread.id)}
    </Tooltip>
  );
}

function SidebarThreadRow(props: {
  readonly thread: SidebarThreadSummary;
  readonly orderedProjectThreadIds: readonly ThreadId[];
  readonly topLevel: boolean;
  readonly projectContextLabel: string | undefined;
  readonly nesting: ThreadNesting | undefined;
  readonly pullRequests: ReadonlyMap<ThreadId, ThreadPullRequest>;
  readonly terminalStateByThreadId: Record<ThreadId, ThreadTerminalState>;
  readonly visualActiveSidebarThreadId: ThreadId | null;
  readonly activeSidebarThreadId: ThreadId | null;
  readonly pinnedThreadIdSet: ReadonlySet<ThreadId>;
  readonly selectedThreadIds: ReadonlySet<ThreadId>;
  readonly resolveThreadStatusForSidebar: (thread: SidebarThreadSummary) => ThreadStatusPill | null;
  readonly temporaryThreadIds: Record<ThreadId, true | undefined>;
  readonly draftThreadsByThreadId: Record<string, DraftThreadState>;
  readonly automationsByThreadId: ReadonlyMap<ThreadId, readonly AutomationDefinition[]>;
  readonly visibleThreadJumpLabelByThreadId: ReadonlyMap<ThreadId, string>;
  readonly agentChildrenByThreadId: ReadonlyMap<ThreadId, readonly SidebarThreadSummary[]> | null;
  readonly handleThreadClick: (
    event: MouseEvent<HTMLElement>,
    threadId: ThreadId,
    orderedProjectThreadIds: readonly ThreadId[],
  ) => void;
  readonly handleMultiSelectContextMenu: (position: { x: number; y: number }) => Promise<void>;
  readonly clearSelection: () => void;
  readonly callbacks: SharedThreadRowCallbacks;
  readonly renderThreadHoverCardPopup: (
    thread: SidebarThreadSummary,
    hoverAnchorId: string,
    isActive: boolean,
    pullRequests?: ReadonlyMap<ThreadId, ThreadPullRequest>,
  ) => ReactNode;
}) {
  const { t } = useTranslation();
  const {
    thread,
    orderedProjectThreadIds,
    topLevel,
    projectContextLabel,
    nesting,
    pullRequests,
    terminalStateByThreadId,
    visualActiveSidebarThreadId,
    activeSidebarThreadId,
    pinnedThreadIdSet,
    selectedThreadIds,
    resolveThreadStatusForSidebar,
    temporaryThreadIds,
    draftThreadsByThreadId,
    automationsByThreadId,
    visibleThreadJumpLabelByThreadId,
    agentChildrenByThreadId,
    handleThreadClick,
    handleMultiSelectContextMenu,
    clearSelection,
    callbacks,
    renderThreadHoverCardPopup,
  } = props;

  const pr = pullRequests.get(thread.id) ?? null;
  const nestDepth = nesting?.depth ?? 0;
  const threadTerminalState = selectThreadTerminalState(terminalStateByThreadId, thread.id);
  const threadEntryPoint = threadTerminalState.entryPoint;
  const isActive = visualActiveSidebarThreadId === thread.id;
  const isPinned = pinnedThreadIdSet.has(thread.id);
  const isSelected = selectedThreadIds.has(thread.id);
  const isHighlighted = isActive || isSelected;
  const threadStatus = resolveThreadStatusForSidebar(thread);
  const terminalStatus = terminalStatusFromThreadState({
    runningTerminalIds: threadTerminalState.runningTerminalIds,
    terminalAttentionStatesById: threadTerminalState.terminalAttentionStatesById,
  });
  const terminalCount = threadTerminalState.terminalIds.length;
  const isTemporaryThread =
    temporaryThreadIds[thread.id] === true ||
    draftThreadsByThreadId[thread.id]?.isTemporary === true;
  const secondaryMetaClass = isHighlighted
    ? "text-muted-foreground dark:text-muted-foreground"
    : "text-[var(--color-text-foreground-tertiary)]";
  const rightMetaChips = resolveThreadRowMetaChips({
    thread,
    includeHandoffBadge: !isTemporaryThread,
    handoffShownInAvatar: isHandoffShownInAvatar(thread, threadEntryPoint),
    threadAutomations: automationsByThreadId.get(thread.id),
  });
  const prChip = !thread.forkSourceThreadId && pr ? resolveThreadRowPrChip(pr) : null;
  const threadJumpLabel = visibleThreadJumpLabelByThreadId.get(thread.id) ?? null;
  const hoverAnchorId = createSidebarThreadHoverAnchorId({
    scope: topLevel ? "chat" : "project",
    threadId: thread.id,
  });

  const childCount = nesting?.childCount ?? 0;
  const childrenCollapsed = nesting?.childrenCollapsed === true;
  return (
    <SidebarMenuSubItem
      data-thread-hover-anchor={hoverAnchorId}
      className="group/thread-row w-full"
      data-thread-item
    >
      {renderChildThreadStems(nesting, SIDEBAR_THREAD_ROW_PADDING_PX)}
      {childCount > 0 ? (
        <SidebarChildThreadsChipControl
          threadId={thread.id}
          count={childCount}
          collapsed={childrenCollapsed}
          glyphLeftPx={SIDEBAR_THREAD_ROW_PADDING_PX + nestDepth * SIDEBAR_CHILD_INDENT_PX}
          overlaysGlyph={false}
          agentChildrenByThreadId={agentChildrenByThreadId}
          resolveThreadStatusForSidebar={resolveThreadStatusForSidebar}
          toggleChildParentCollapsed={callbacks.toggleChildParentCollapsed}
        />
      ) : null}
      <Tooltip>
        <TooltipTrigger
          {...SIDEBAR_HOVER_CARD_TRIGGER_PROPS}
          render={
            <SidebarMenuSubButton
              render={<div role="button" tabIndex={0} />}
              data-thread-entry-point={threadEntryPoint}
              size="sm"
              isActive={isActive}
              aria-label={resolveThreadRowAriaLabel(thread)}
              aria-description={prChip?.tooltip}
              className={cn(
                resolveThreadRowClassName({
                  isActive,
                  isSelected,
                  isSnoozeReminder: threadStatus?.label === "Reminder",
                }),
                topLevel ? "pl-2" : null,
                "pr-2",
              )}
              style={
                nestDepth > 0
                  ? {
                      paddingLeft:
                        SIDEBAR_THREAD_ROW_PADDING_PX + nestDepth * SIDEBAR_CHILD_INDENT_PX,
                    }
                  : undefined
              }
              draggable
              onDragStart={(event) => beginThreadDrag(event, thread.id)}
              onDragEnd={endThreadDrag}
              onClick={(event) => {
                handleThreadClick(event, thread.id, orderedProjectThreadIds);
              }}
              onMouseEnter={() => callbacks.scheduleThreadHoverPrewarm(thread.id)}
              onMouseLeave={callbacks.cancelHoverPrewarm}
              onPointerDown={(event) => callbacks.primeThreadActivation(event, thread.id)}
              onDoubleClick={(event) => {
                event.preventDefault();
                event.stopPropagation();
                callbacks.openRenameThreadDialog(thread.id);
              }}
              onPointerUp={(event) => callbacks.handleThreadRenamePointerUp(event, thread.id)}
              onKeyDown={(event) => {
                if (event.key !== "Enter" && event.key !== " ") return;
                event.preventDefault();
                callbacks.activateThreadRow(thread.id, event.currentTarget);
              }}
              onContextMenu={(event) => {
                event.preventDefault();
                if (selectedThreadIds.size > 0 && selectedThreadIds.has(thread.id)) {
                  void handleMultiSelectContextMenu({
                    x: event.clientX,
                    y: event.clientY,
                  });
                  return;
                }
                if (selectedThreadIds.size > 0) {
                  clearSelection();
                }
                void callbacks.handleThreadContextMenu(thread.id, {
                  x: event.clientX,
                  y: event.clientY,
                });
              }}
            />
          }
        >
          <SidebarThreadRowContent
            thread={thread}
            terminalEntryPoint={threadEntryPoint === "terminal"}
            terminalStatus={terminalStatus}
            terminalCount={terminalCount}
            isActive={isActive}
            variant="standard"
            pendingStatusColorClass={
              threadStatus?.label === "Pending Approval" ? threadStatus.colorClass : null
            }
            suffix={
              isTemporaryThread ? (
                <div className="ml-auto flex shrink-0 items-center gap-1.5 pr-1">
                  <Tooltip>
                    <TooltipTrigger
                      render={
                        <span className="inline-flex shrink-0 items-center text-[var(--color-text-foreground-tertiary)]">
                          <TemporaryThreadIcon />
                        </span>
                      }
                    />
                    <TooltipPopup side="top">{t("chat:temporaryChat_ariaLabel")}</TooltipPopup>
                  </Tooltip>
                </div>
              ) : projectContextLabel ? (
                <span className="min-w-0 max-w-[40%] shrink truncate pl-1 pr-1 text-ui-meta text-[var(--color-text-foreground-tertiary)]">
                  {projectContextLabel}
                </span>
              ) : undefined
            }
          />
          <div className="flex min-w-0 items-center">
            <SidebarThreadRowTrailingCluster
              threadJumpLabel={threadJumpLabel}
              rightMetaChips={rightMetaChips}
              prChip={prChip}
              threadStatus={threadStatus}
              timestampToneClassName={secondaryMetaClass}
              hoverActions={
                <SidebarThreadHoverActions
                  threadId={thread.id}
                  toneClassName={secondaryMetaClass}
                  isPinned={isPinned}
                  onTogglePinned={callbacks.toggleThreadPinned}
                  onArchive={(threadId) => void callbacks.archiveThreadWithUndo(threadId)}
                />
              }
            />
          </div>
        </TooltipTrigger>
        {renderThreadHoverCardPopup(
          thread,
          hoverAnchorId,
          activeSidebarThreadId === thread.id,
          pullRequests,
        )}
      </Tooltip>
    </SidebarMenuSubItem>
  );
}

function SidebarProjectThreadActions(props: {
  readonly project: Project;
  readonly navigate: ReturnType<typeof useNavigate>;
  readonly newTerminalThreadShortcutLabel: string | null;
  readonly newThreadShortcutLabel: string | null;
  readonly handleNewThread: (
    projectId: ProjectId,
    options?: { entryPoint?: "chat" | "terminal" },
  ) => Promise<ThreadId | null>;
  readonly prefetchModelsForProjectNewThread: (
    projectId: ProjectId,
    options?: { includeDroid?: boolean; passive?: boolean },
  ) => void;
}) {
  const { t } = useTranslation();
  const {
    project,
    navigate,
    newTerminalThreadShortcutLabel,
    newThreadShortcutLabel,
    handleNewThread,
    prefetchModelsForProjectNewThread,
  } = props;
  return (
    <>
      <SidebarIconButton
        icon={CodeReviewIcon}
        label={t("workspace:openCodeReviewFor", { value0: project.name })}
        tooltip={t("workspace:codeReview")}
        tooltipSide="top"
        onClick={(event) => {
          event.preventDefault();
          event.stopPropagation();
          void navigate({ to: "/pull-requests", search: { projectId: project.id } });
        }}
      />
      <SidebarIconButton
        icon={TerminalIcon}
        label={t("workspace:createNewTerminalThreadIn", { value0: project.name })}
        tooltip={
          newTerminalThreadShortcutLabel
            ? t("workspace:newTerminalThread", { value0: newTerminalThreadShortcutLabel })
            : t("workspace:sections_newTerminalThread")
        }
        tooltipSide="top"
        onClick={(event) => {
          event.preventDefault();
          event.stopPropagation();
          void handleNewThread(project.id, { entryPoint: "terminal" });
        }}
      />
      <SidebarIconButton
        icon={NewThreadIcon}
        label={t("workspace:createNewThreadIn", { value0: project.name })}
        tooltip={
          newThreadShortcutLabel
            ? t("workspace:newThread", { value0: String(newThreadShortcutLabel) })
            : t("chat:sections_newThread")
        }
        tooltipSide="top"
        data-testid="new-thread-button"
        onMouseEnter={() => {
          prefetchModelsForProjectNewThread(project.id, { passive: true });
        }}
        onFocus={() => {
          prefetchModelsForProjectNewThread(project.id, { passive: true });
        }}
        onClick={(event) => {
          event.preventDefault();
          event.stopPropagation();
          prefetchModelsForProjectNewThread(project.id, { includeDroid: true });
          void handleNewThread(project.id);
        }}
      />
    </>
  );
}

function SidebarProjectThreadList(props: {
  readonly project: Project;
  readonly projectSidebarData: SidebarDerivedProjectData;
  readonly pullRequests: ReadonlyMap<ThreadId, ThreadPullRequest>;
  readonly renderThreadRow: (
    thread: SidebarThreadSummary,
    orderedProjectThreadIds: readonly ThreadId[],
    topLevel?: boolean,
    projectContextLabel?: string,
    nesting?: ThreadNesting,
    pullRequests?: ReadonlyMap<ThreadId, ThreadPullRequest>,
  ) => ReactNode;
  readonly showMoreThreadsForProject: (projectCwd: string, currentExtraPages: number) => void;
  readonly showLessThreadsForProject: (projectCwd: string, currentExtraPages: number) => void;
}) {
  const { t } = useTranslation();
  const {
    project,
    projectSidebarData,
    pullRequests,
    renderThreadRow,
    showMoreThreadsForProject,
    showLessThreadsForProject,
  } = props;
  const {
    orderedProjectThreadIds,
    visibleEntries,
    threadListExtraPages,
    canShowMoreThreads,
    canShowLessThreads,
  } = projectSidebarData;
  return (
    <>
      {visibleEntries.map((entry) =>
        renderThreadRow(
          entry.thread,
          orderedProjectThreadIds,
          false,
          undefined,
          entry,
          pullRequests,
        ),
      )}

      {(canShowMoreThreads || canShowLessThreads) && (
        <SidebarMenuSubItem className="w-full">
          <div className="flex w-full items-center gap-1">
            {canShowMoreThreads && (
              <SidebarMenuSubButton
                render={<button type="button" />}
                data-thread-selection-safe
                size="sm"
                className="h-7 flex-1 translate-x-0 justify-start rounded-lg pr-2 pl-8 text-left text-ui text-muted-foreground hover:bg-transparent hover:text-foreground active:bg-transparent active:text-foreground"
                onMouseDown={preventFocusOnMouseDown}
                onClick={() => {
                  showMoreThreadsForProject(project.cwd, threadListExtraPages);
                }}
              >
                <span>{t("workspace:timeline_showMore")}</span>
              </SidebarMenuSubButton>
            )}
            {canShowLessThreads && (
              <SidebarMenuSubButton
                render={<button type="button" />}
                data-thread-selection-safe
                size="sm"
                className={cn(
                  "h-7 translate-x-0 justify-start rounded-lg text-left text-ui text-muted-foreground hover:bg-transparent hover:text-foreground active:bg-transparent active:text-foreground",
                  canShowMoreThreads ? "w-auto flex-none px-2" : "flex-1 pr-2 pl-8",
                )}
                onMouseDown={preventFocusOnMouseDown}
                onClick={() => {
                  showLessThreadsForProject(project.cwd, threadListExtraPages);
                }}
              >
                <span>{t("workspace:timeline_showLess")}</span>
              </SidebarMenuSubButton>
            )}
          </div>
        </SidebarMenuSubItem>
      )}
    </>
  );
}

function SidebarProjectItem(props: {
  readonly project: Project;
  readonly dragHandleProps: SortableProjectHandleProps | null;
  readonly pullRequests: ReadonlyMap<ThreadId, ThreadPullRequest>;
  readonly projectSidebarData: SidebarDerivedProjectData;
  readonly isProjectPinned: boolean;
  readonly isProjectRunning: boolean;
  readonly isManualProjectSorting: boolean;
  readonly spaces: readonly Space[];
  readonly homeDir: string | null;
  readonly handleProjectTitlePointerDownCapture: () => void;
  readonly handleProjectTitleClick: (
    event: MouseEvent<HTMLButtonElement>,
    projectId: ProjectId,
  ) => void;
  readonly handleProjectTitleKeyDown: (
    event: React.KeyboardEvent<HTMLButtonElement>,
    projectId: ProjectId,
  ) => void;
  readonly handleProjectContextMenu: (
    projectId: ProjectId,
    position: { x: number; y: number },
  ) => void;
  readonly toggleProjectPinned: (projectId: ProjectId) => void;
  readonly handleProjectContextMenuAction: (
    projectId: ProjectId,
    clicked: ProjectContextMenuId,
  ) => Promise<void>;
  readonly renderProjectThreadActions: (project: Project) => ReactNode;
  readonly renderProjectThreadList: (
    project: Project,
    projectSidebarData: SidebarDerivedProjectData,
    pullRequests?: ReadonlyMap<ThreadId, ThreadPullRequest>,
  ) => ReactNode;
}) {
  const { t } = useTranslation();
  const {
    project,
    dragHandleProps,
    pullRequests,
    projectSidebarData,
    isProjectPinned,
    isProjectRunning,
    isManualProjectSorting,
    spaces,
    homeDir,
    handleProjectTitlePointerDownCapture,
    handleProjectTitleClick,
    handleProjectTitleKeyDown,
    handleProjectContextMenu,
    toggleProjectPinned,
    handleProjectContextMenuAction,
    renderProjectThreadActions,
    renderProjectThreadList,
  } = props;

  const { allProjectThreadCount, projectStatus } = projectSidebarData;
  const projectFolderIconClassName = isProjectPinned
    ? "opacity-0"
    : sidebarHoverRevealHideClassName("project-header");
  const collapsedProjectStatus = project.expanded ? null : projectStatus;
  // The reserve sits on the name container, not the button, so only the truncating name yields; focus is read from the group.
  const projectToolbarReserveClassName =
    "group-hover/project-header:pr-[4.75rem] project-header-focus:pr-[4.75rem]";
  const projectRowLabel = resolveSidebarProjectRowLabel(project);

  return (
    <div className="group/collapsible">
      <PreviewCard>
        <PreviewCardTrigger
          {...SIDEBAR_HOVER_CARD_TRIGGER_PROPS}
          render={
            <div className="group/project-header relative" data-project-hover-anchor={project.id} />
          }
        >
          <SidebarMenuButton
            ref={isManualProjectSorting ? dragHandleProps?.setActivatorNodeRef : undefined}
            size="sm"
            className={cn(
              SIDEBAR_HEADER_ROW_CLASS_NAME,
              "hover:bg-[var(--sidebar-accent)] group-hover/project-header:bg-[var(--sidebar-accent)] group-hover/project-header:text-[var(--sidebar-accent-foreground)]",
              isManualProjectSorting ? "cursor-grab active:cursor-grabbing" : "cursor-pointer",
            )}
            {...(isManualProjectSorting && dragHandleProps ? dragHandleProps.attributes : {})}
            {...(isManualProjectSorting && dragHandleProps ? dragHandleProps.listeners : {})}
            {...(!isManualProjectSorting && spaces.length > 0
              ? {
                  // Manual sort mode is excluded because dnd-kit owns the drag gesture there for reordering.
                  draggable: true,
                  onDragStart: (event: ReactDragEvent<HTMLButtonElement>) => {
                    event.dataTransfer.effectAllowed = "move";
                    event.dataTransfer.setData(
                      PROJECT_SPACE_DRAG_MIME,
                      JSON.stringify({ projectId: project.id }),
                    );
                  },
                }
              : {})}
            onPointerDownCapture={handleProjectTitlePointerDownCapture}
            onClick={(event) => handleProjectTitleClick(event, project.id)}
            onKeyDown={(event) => handleProjectTitleKeyDown(event, project.id)}
            onContextMenu={(event) => {
              event.preventDefault();
              void handleProjectContextMenu(project.id, {
                x: event.clientX,
                y: event.clientY,
              });
            }}
          >
            <SidebarProjectRowContent
              icon={
                <ProjectSidebarIcon
                  cwd={project.cwd}
                  expanded={project.expanded}
                  appearance={project.appearance}
                />
              }
              label={projectRowLabel}
              labelAccessory={
                isProjectPinned ? (
                  <DisclosureChevron
                    open={project.expanded}
                    className={PROJECT_ROW_CHEVRON_CLASS_NAME}
                  />
                ) : (
                  <ProjectDisclosureChevron
                    cwd={project.cwd}
                    expanded={project.expanded}
                    appearance={project.appearance}
                    className={PROJECT_ROW_CHEVRON_CLASS_NAME}
                  />
                )
              }
              iconClassName={projectFolderIconClassName}
              reserveClassName={projectToolbarReserveClassName}
              trailing={
                isProjectRunning || collapsedProjectStatus ? (
                  <span
                    aria-label={
                      collapsedProjectStatus
                        ? t("workspace:projectStatus", {
                            value0: t(THREAD_STATUS_LABEL_KEYS[collapsedProjectStatus.label]),
                          })
                        : undefined
                    }
                    title={
                      collapsedProjectStatus
                        ? t(THREAD_STATUS_LABEL_KEYS[collapsedProjectStatus.label])
                        : undefined
                    }
                    className={cn(
                      "ml-auto flex min-w-[1.625rem] shrink-0 items-center justify-end gap-2 self-center",
                      sidebarHoverRevealHideClassName("project-header"),
                    )}
                  >
                    {isProjectRunning ? <ProjectRunIndicatorDot /> : null}
                    {collapsedProjectStatus ? (
                      <SidebarStatusTrailingGlyph status={collapsedProjectStatus} />
                    ) : null}
                  </span>
                ) : null
              }
            />
          </SidebarMenuButton>
          <button
            type="button"
            aria-label={pinActionLabel(project.name, isProjectPinned)}
            aria-pressed={isProjectPinned}
            title={pinActionLabel(project.name, isProjectPinned)}
            className={cn(
              SIDEBAR_HEADER_LEADING_ACTION_CLASS_NAME,
              SIDEBAR_ROW_LABEL_TEXT_CLASS_NAME,
              isProjectPinned
                ? "pointer-events-auto opacity-100"
                : SIDEBAR_HEADER_LEADING_ACTION_REVEAL_CLASS_NAME,
            )}
            onMouseDown={(event) => {
              event.preventDefault();
              event.stopPropagation();
            }}
            onClick={(event) => {
              event.preventDefault();
              event.stopPropagation();
              toggleProjectPinned(project.id);
            }}
          >
            <PinStatusIcon pinned={isProjectPinned} className="size-3.5" />
          </button>
          <SidebarSectionToolbar placement="overlay" revealOnHover>
            {renderProjectThreadActions(project)}
          </SidebarSectionToolbar>
        </PreviewCardTrigger>
        <SidebarProjectHoverCardPopup
          project={project}
          chatCount={allProjectThreadCount}
          isPinned={isProjectPinned}
          homeDir={homeDir}
          onTogglePin={toggleProjectPinned}
          onEditProject={(projectId) => void handleProjectContextMenuAction(projectId, "rename")}
        />
      </PreviewCard>

      <div
        className={cn(
          disclosureShellClassName(project.expanded),
          SIDEBAR_NESTED_LIST_OFFSET_CLASS_NAME,
        )}
      >
        <div className={DISCLOSURE_INNER_CLASS}>
          <SidebarMenuSub
            className={cn(
              "mx-0 my-0 w-full translate-x-0 border-l-0 px-0 py-0",
              SIDEBAR_NESTED_LIST_GAP_CLASS_NAME,
              disclosureContentClassName(project.expanded),
            )}
          >
            {renderProjectThreadList(project, projectSidebarData, pullRequests)}
          </SidebarMenuSub>
        </div>
      </div>
    </div>
  );
}

export interface UseSidebarRowRenderersInput {
  readonly appSettings: AppSettings;
  readonly formatLocale: string | undefined;
  readonly homeDir: string | null;
  readonly serverCwd: string | null;
  readonly projects: readonly Project[];
  readonly projectById: ReadonlyMap<ProjectId, Project>;
  readonly allStandardProjectsBase: readonly Project[];
  readonly spaces: readonly Space[];
  readonly voidSpace: VoidSpacePresentation;
  readonly navigate: ReturnType<typeof useNavigate>;
  readonly threadsHydrated: boolean;
  readonly terminalStateByThreadId: Record<ThreadId, ThreadTerminalState>;
  readonly activeSidebarThreadId: ThreadId | null;
  readonly visualActiveSidebarThreadId: ThreadId | null;
  readonly pinnedThreadIdSet: ReadonlySet<ThreadId>;
  readonly pinnedProjectIdSet: ReadonlySet<ProjectId>;
  readonly selectedThreadIds: ReadonlySet<ThreadId>;
  readonly clearSelection: () => void;
  readonly temporaryThreadIds: Record<ThreadId, true | undefined>;
  readonly draftThreadsByThreadId: Record<string, DraftThreadState>;
  readonly draftThreadIdSet: ReadonlySet<ThreadId>;
  readonly automationsByThreadId: ReadonlyMap<ThreadId, readonly AutomationDefinition[]>;
  readonly agentChildrenByThreadId: ReadonlyMap<ThreadId, readonly SidebarThreadSummary[]> | null;
  readonly visiblePinnedEntries: readonly SidebarProjectEntry[];
  readonly remotePinnedThreads: readonly WorkspaceThreadEntry[];
  readonly remoteProjectSpaces: ReadonlyMap<string, SpaceId | null>;
  readonly collapsedWorkspaceProjectKeys: ReadonlySet<string>;
  readonly workspaceProjectThreadData: ReadonlyMap<
    string,
    ReturnType<typeof import("../lib/hosts/workspaceSidebar").deriveWorkspaceProjectThreadRows>
  >;
  readonly setWorkspaceProjectExtraPages: React.Dispatch<
    React.SetStateAction<ReadonlyMap<string, number>>
  >;
  readonly toggleWorkspaceProject: (key: string) => void;
  readonly surfaceProjectSidebarDataById: ReadonlyMap<ProjectId, SidebarDerivedProjectData>;
  readonly railSpacesProject: Project | null;
  readonly railSpacesProjectSidebarData: SidebarDerivedProjectData | null;
  readonly railSpacesSections: readonly RailSpacesSection<SidebarRailSpaceItem>[];
  readonly closeRailSpacesProject: () => void;
  readonly openRailSpacesProject: (projectId: ProjectId) => void;
  readonly openSpaceProjectPicker: (spaceId: SpaceId) => void;
  readonly setCreateProjectSpaceId: React.Dispatch<
    React.SetStateAction<SpaceId | null | undefined>
  >;
  readonly setCreateProjectDialogOpen: (open: boolean) => void;
  readonly externalActivityRows: ReadonlyMap<
    ThreadId,
    {
      entry: WorkspaceThreadEntry;
      hostName: string;
      status: ThreadStatusPill | null;
      onOpen: () => void;
    }
  >;
  readonly activityProjectById: ReadonlyMap<ProjectId, Project>;
  readonly workspaceActivityThreadById: Record<string, SidebarThreadSummary>;
  readonly prByThreadId: ReadonlyMap<ThreadId, ThreadPullRequest>;
  readonly visibleThreadJumpLabelByThreadId: ReadonlyMap<ThreadId, string>;
  readonly visibleThreadJumpLabelByKey: ReadonlyMap<string, string>;
  readonly projectRunsByProjectId: Record<string, ProjectRunState>;
  readonly projectRunServerByProjectId: ReadonlyMap<ProjectId, ServerLocalServerProcess>;
  readonly newTerminalThreadShortcutLabel: string | null;
  readonly newThreadShortcutLabel: string | null;
  readonly dragInProgressRef: React.RefObject<boolean>;
  readonly suppressProjectClickAfterDragRef: React.RefObject<boolean>;
  readonly resolveThreadStatusForSidebar: (thread: SidebarThreadSummary) => ThreadStatusPill | null;
  readonly toggleThreadPinned: (threadId: ThreadId) => void;
  readonly setThreadSettledWithToast: (threadId: ThreadId, settled: boolean) => void;
  readonly setThreadSnoozedUntil: (threadId: ThreadId, snoozedUntil: string | null) => void;
  readonly archiveThreadWithUndo: (threadId: ThreadId) => Promise<void>;
  readonly activateThreadFromSidebarIntent: (threadId: ThreadId) => void;
  readonly openThreadPullRequest: (
    event: MouseEvent<HTMLElement>,
    thread: SidebarThreadSummary,
    pr: OrchestrationThreadPullRequest,
  ) => void;
  readonly openPrLink: (event: MouseEvent<HTMLElement>, prUrl: string) => void;
  readonly scheduleThreadHoverPrewarm: (threadId: ThreadId) => void;
  readonly cancelHoverPrewarm: () => void;
  readonly primeThreadActivation: (
    event: ReactPointerEvent<HTMLElement>,
    threadId: ThreadId,
  ) => void;
  readonly activateThreadRow: (threadId: ThreadId, row: HTMLElement) => void;
  readonly openRenameThreadDialog: (threadId: ThreadId) => void;
  readonly handleThreadRenamePointerUp: (
    event: ReactPointerEvent<HTMLElement>,
    threadId: ThreadId,
  ) => void;
  readonly handleThreadClick: (
    event: MouseEvent<HTMLElement>,
    threadId: ThreadId,
    orderedProjectThreadIds: readonly ThreadId[],
  ) => void;
  readonly handleThreadContextMenu: (
    threadId: ThreadId,
    position: { x: number; y: number },
  ) => Promise<void>;
  readonly handleMultiSelectContextMenu: (position: { x: number; y: number }) => Promise<void>;
  readonly toggleChildParentCollapsed: (threadId: ThreadId) => void;
  readonly handleNewThread: (
    projectId: ProjectId,
    options?: { entryPoint?: "chat" | "terminal" },
  ) => Promise<ThreadId | null>;
  readonly prefetchModelsForProjectNewThread: (
    projectId: ProjectId,
    options?: { includeDroid?: boolean; passive?: boolean },
  ) => void;
  readonly showMoreThreadsForProject: (projectCwd: string, currentExtraPages: number) => void;
  readonly showLessThreadsForProject: (projectCwd: string, currentExtraPages: number) => void;
  readonly handleProjectTitlePointerDownCapture: () => void;
  readonly handleProjectTitleClick: (
    event: MouseEvent<HTMLButtonElement>,
    projectId: ProjectId,
  ) => void;
  readonly handleProjectTitleKeyDown: (
    event: React.KeyboardEvent<HTMLButtonElement>,
    projectId: ProjectId,
  ) => void;
  readonly handleProjectContextMenu: (
    projectId: ProjectId,
    position: { x: number; y: number },
  ) => void;
  readonly toggleProjectPinned: (projectId: ProjectId) => void;
  readonly handleProjectContextMenuAction: (
    projectId: ProjectId,
    clicked: ProjectContextMenuId,
  ) => Promise<void>;
  readonly renderListSectionHeader: (
    label: string,
    toolbar: ReactNode,
    options?: { revealOnHover?: boolean },
  ) => ReactNode;
}

export function useSidebarRowRenderers(input: UseSidebarRowRenderersInput) {
  const { t } = useTranslation();
  const {
    appSettings,
    formatLocale,
    homeDir,
    serverCwd,
    projectById,
    allStandardProjectsBase,
    spaces,
    voidSpace,
    navigate,
    threadsHydrated,
    terminalStateByThreadId,
    activeSidebarThreadId,
    visualActiveSidebarThreadId,
    pinnedThreadIdSet,
    pinnedProjectIdSet,
    selectedThreadIds,
    clearSelection,
    temporaryThreadIds,
    draftThreadsByThreadId,
    draftThreadIdSet,
    automationsByThreadId,
    agentChildrenByThreadId,
    visiblePinnedEntries,
    remotePinnedThreads,
    remoteProjectSpaces,
    collapsedWorkspaceProjectKeys,
    workspaceProjectThreadData,
    setWorkspaceProjectExtraPages,
    toggleWorkspaceProject,
    surfaceProjectSidebarDataById,
    railSpacesProject,
    railSpacesProjectSidebarData,
    railSpacesSections,
    closeRailSpacesProject,
    openRailSpacesProject,
    openSpaceProjectPicker,
    setCreateProjectSpaceId,
    setCreateProjectDialogOpen,
    externalActivityRows,
    activityProjectById,
    workspaceActivityThreadById,
    prByThreadId,
    visibleThreadJumpLabelByThreadId,
    visibleThreadJumpLabelByKey,
    projectRunsByProjectId,
    projectRunServerByProjectId,
    newTerminalThreadShortcutLabel,
    newThreadShortcutLabel,
    dragInProgressRef,
    suppressProjectClickAfterDragRef,
    resolveThreadStatusForSidebar,
    toggleThreadPinned,
    setThreadSettledWithToast,
    setThreadSnoozedUntil,
    archiveThreadWithUndo,
    activateThreadFromSidebarIntent,
    openThreadPullRequest,
    openPrLink,
    scheduleThreadHoverPrewarm,
    cancelHoverPrewarm,
    primeThreadActivation,
    activateThreadRow,
    openRenameThreadDialog,
    handleThreadRenamePointerUp,
    handleThreadClick,
    handleThreadContextMenu,
    handleMultiSelectContextMenu,
    toggleChildParentCollapsed,
    handleNewThread,
    prefetchModelsForProjectNewThread,
    showMoreThreadsForProject,
    showLessThreadsForProject,
    handleProjectTitlePointerDownCapture,
    handleProjectTitleClick,
    handleProjectTitleKeyDown,
    handleProjectContextMenu,
    toggleProjectPinned,
    handleProjectContextMenuAction,
    renderListSectionHeader,
  } = input;

  const isManualProjectSorting = appSettings.sidebarProjectSortOrder === "manual";

  const sharedCallbacks: SharedThreadRowCallbacks = {
    scheduleThreadHoverPrewarm,
    cancelHoverPrewarm,
    primeThreadActivation,
    activateThreadRow,
    openRenameThreadDialog,
    handleThreadRenamePointerUp,
    handleThreadContextMenu,
    toggleThreadPinned,
    archiveThreadWithUndo,
    toggleChildParentCollapsed,
  };

  function renderThreadHoverCardPopup(
    thread: SidebarThreadSummary,
    hoverAnchorId: string,
    isActive: boolean,
    pullRequests?: ReadonlyMap<ThreadId, ThreadPullRequest>,
  ) {
    return (
      <SidebarThreadHoverCardPopup
        thread={thread}
        hoverAnchorId={hoverAnchorId}
        isActive={isActive}
        pullRequests={pullRequests ?? prByThreadId}
        externalActivityRows={externalActivityRows}
        activityProjectById={activityProjectById}
        resolveThreadStatusForSidebar={resolveThreadStatusForSidebar}
        formatLocale={formatLocale}
        openPrLink={openPrLink}
        appSettings={appSettings}
        serverCwd={serverCwd}
        agentChildrenByThreadId={agentChildrenByThreadId}
      />
    );
  }

  function renderRemoteThreadHoverCard(entry: WorkspaceThreadEntry) {
    if (!entry.session) return undefined;
    const summary =
      workspaceActivityThreadById[
        `workspace:${workspaceThreadKey(entry.session.host.executionScope.environmentId, entry.thread.id)}`
      ];
    return summary
      ? (anchorId: string) => renderThreadHoverCardPopup(summary, anchorId, false)
      : undefined;
  }

  function renderPinnedThreadRow(thread: SidebarThreadSummary, nesting?: ThreadNesting) {
    return (
      <SidebarPinnedThreadRow
        key={thread.id}
        thread={thread}
        nesting={nesting}
        terminalStateByThreadId={terminalStateByThreadId}
        visualActiveSidebarThreadId={visualActiveSidebarThreadId}
        activeSidebarThreadId={activeSidebarThreadId}
        projectById={projectById}
        automationsByThreadId={automationsByThreadId}
        resolveThreadStatusForSidebar={resolveThreadStatusForSidebar}
        prByThreadId={prByThreadId}
        visibleThreadJumpLabelByThreadId={visibleThreadJumpLabelByThreadId}
        agentChildrenByThreadId={agentChildrenByThreadId}
        callbacks={sharedCallbacks}
        renderThreadHoverCardPopup={renderThreadHoverCardPopup}
      />
    );
  }

  function renderPinnedThreadsSection() {
    if (visiblePinnedEntries.length === 0 && remotePinnedThreads.length === 0) {
      return null;
    }
    return (
      <div className="mb-3">
        <div className="my-1 flex items-center justify-between px-2 py-1">
          <span className={SIDEBAR_SECTION_LABEL_CLASS_NAME}>{t("common:app_pinned")}</span>
        </div>
        <div className="flex flex-col gap-0.5">
          {visiblePinnedEntries.map((entry) => renderPinnedThreadRow(entry.thread, entry))}
          {remotePinnedThreads.map((entry) => (
            <WorkspaceThreadRow
              key={entry.key}
              entry={entry}
              topLevel
              threadJumpLabel={visibleThreadJumpLabelByKey.get(entry.key) ?? null}
              renderHoverCard={renderRemoteThreadHoverCard(entry)}
            />
          ))}
        </div>
      </div>
    );
  }

  function renderSnoozedThreadRow(thread: SidebarThreadSummary) {
    return (
      <ActivityThreadRow
        key={thread.id}
        thread={thread}
        project={projectById.get(thread.projectId)}
        isActive={visualActiveSidebarThreadId === thread.id}
        isOpen={activeSidebarThreadId === thread.id}
        isSettled={false}
        isPinned={pinnedThreadIdSet.has(thread.id)}
        threadJumpLabel={visibleThreadJumpLabelByThreadId.get(thread.id) ?? null}
        hasPendingDraft={draftThreadIdSet.has(thread.id)}
        pr={
          prByThreadId.has(thread.id)
            ? (prByThreadId.get(thread.id) ?? null)
            : resolveThreadPullRequestFallback({
                branch: thread.branch,
                hasDedicatedWorktree: thread.worktreePath !== null,
                lastKnownPr: thread.lastKnownPr ?? null,
                pullRequests: thread.pullRequests,
              })
        }
        status={resolveThreadStatusForSidebar(thread)}
        onOpen={() => activateThreadFromSidebarIntent(thread.id)}
        onOpenPullRequest={(event, pr) => openThreadPullRequest(event, thread, pr)}
        onSetSettled={(settled) => setThreadSettledWithToast(thread.id, settled)}
        onReturnSnoozed={() => setThreadSnoozedUntil(thread.id, null)}
        onTogglePinned={() => toggleThreadPinned(thread.id)}
        onArchive={() => void archiveThreadWithUndo(thread.id)}
        onRename={openRenameThreadDialog}
        onRenamePointerUp={handleThreadRenamePointerUp}
        onContextMenu={(threadId, position) => {
          void handleThreadContextMenu(threadId, position);
        }}
        renderHoverCard={(anchorId) =>
          renderThreadHoverCardPopup(thread, anchorId, activeSidebarThreadId === thread.id)
        }
      />
    );
  }

  function renderThreadRow(
    thread: SidebarThreadSummary,
    orderedProjectThreadIds: readonly ThreadId[],
    topLevel?: boolean,
    projectContextLabel?: string,
    nesting?: ThreadNesting,
    pullRequests?: ReadonlyMap<ThreadId, ThreadPullRequest>,
  ) {
    return (
      <SidebarThreadRow
        key={thread.id}
        thread={thread}
        orderedProjectThreadIds={orderedProjectThreadIds}
        topLevel={topLevel ?? false}
        projectContextLabel={projectContextLabel}
        nesting={nesting}
        pullRequests={pullRequests ?? prByThreadId}
        terminalStateByThreadId={terminalStateByThreadId}
        visualActiveSidebarThreadId={visualActiveSidebarThreadId}
        activeSidebarThreadId={activeSidebarThreadId}
        pinnedThreadIdSet={pinnedThreadIdSet}
        selectedThreadIds={selectedThreadIds}
        resolveThreadStatusForSidebar={resolveThreadStatusForSidebar}
        temporaryThreadIds={temporaryThreadIds}
        draftThreadsByThreadId={draftThreadsByThreadId}
        automationsByThreadId={automationsByThreadId}
        visibleThreadJumpLabelByThreadId={visibleThreadJumpLabelByThreadId}
        agentChildrenByThreadId={agentChildrenByThreadId}
        handleThreadClick={handleThreadClick}
        handleMultiSelectContextMenu={handleMultiSelectContextMenu}
        clearSelection={clearSelection}
        callbacks={sharedCallbacks}
        renderThreadHoverCardPopup={renderThreadHoverCardPopup}
      />
    );
  }

  function renderProjectThreadActions(project: Project) {
    return (
      <SidebarProjectThreadActions
        project={project}
        navigate={navigate}
        newTerminalThreadShortcutLabel={newTerminalThreadShortcutLabel}
        newThreadShortcutLabel={newThreadShortcutLabel}
        handleNewThread={handleNewThread}
        prefetchModelsForProjectNewThread={prefetchModelsForProjectNewThread}
      />
    );
  }

  function renderProjectThreadList(
    project: Project,
    projectSidebarData: SidebarDerivedProjectData,
    pullRequests?: ReadonlyMap<ThreadId, ThreadPullRequest>,
  ) {
    return (
      <SidebarProjectThreadList
        project={project}
        projectSidebarData={projectSidebarData}
        pullRequests={pullRequests ?? prByThreadId}
        renderThreadRow={renderThreadRow}
        showMoreThreadsForProject={showMoreThreadsForProject}
        showLessThreadsForProject={showLessThreadsForProject}
      />
    );
  }

  function isSidebarProjectRunning(projectId: ProjectId): boolean {
    return (
      (projectRunsByProjectId[projectId] ?? null) !== null ||
      (projectRunServerByProjectId.get(projectId) ?? null) !== null
    );
  }

  function renderProjectItem(
    project: Project,
    dragHandleProps: SortableProjectHandleProps | null,
    pullRequests?: ReadonlyMap<ThreadId, ThreadPullRequest>,
  ) {
    const projectSidebarData = surfaceProjectSidebarDataById.get(project.id);
    if (!projectSidebarData) {
      return null;
    }
    return (
      <SidebarProjectItem
        project={project}
        dragHandleProps={dragHandleProps}
        pullRequests={pullRequests ?? prByThreadId}
        projectSidebarData={projectSidebarData}
        isProjectPinned={pinnedProjectIdSet.has(project.id)}
        isProjectRunning={isSidebarProjectRunning(project.id)}
        isManualProjectSorting={isManualProjectSorting}
        spaces={spaces}
        homeDir={homeDir}
        handleProjectTitlePointerDownCapture={handleProjectTitlePointerDownCapture}
        handleProjectTitleClick={handleProjectTitleClick}
        handleProjectTitleKeyDown={handleProjectTitleKeyDown}
        handleProjectContextMenu={handleProjectContextMenu}
        toggleProjectPinned={toggleProjectPinned}
        handleProjectContextMenuAction={handleProjectContextMenuAction}
        renderProjectThreadActions={renderProjectThreadActions}
        renderProjectThreadList={renderProjectThreadList}
      />
    );
  }

  function renderWorkspaceProject(
    entry: WorkspaceProjectEntry,
    dragHandleProps: SortableProjectHandleProps | null,
    pullRequests?: ReadonlyMap<ThreadId, ThreadPullRequest>,
  ) {
    if (!entry.session) {
      const project = projectById.get(entry.project.id);
      return project
        ? renderProjectItem(project, dragHandleProps, pullRequests ?? prByThreadId)
        : null;
    }
    const threadRows = workspaceProjectThreadData.get(entry.key);
    if (!threadRows) return null;
    const environmentId = entry.session.host.executionScope.environmentId;
    return (
      <WorkspaceProjectItem
        entry={entry}
        threadRows={threadRows}
        spaceMenu={
          entry.project.section === "projects" ? (
            <MoveProjectToSpaceMenu
              spaceId={remoteProjectSpaces.get(entry.key) ?? null}
              spaces={spaces}
              voidSpace={voidSpace}
              onMove={(spaceId) => {
                useRemoteProjectSpacesStore
                  .getState()
                  .assignSpace({ environmentId, projectId: entry.project.id }, spaceId);
              }}
            />
          ) : null
        }
        renderThreadHoverCard={renderRemoteThreadHoverCard}
        expanded={!collapsedWorkspaceProjectKeys.has(entry.key)}
        onToggle={() => {
          if (dragInProgressRef.current) return;
          if (suppressProjectClickAfterDragRef.current) {
            suppressProjectClickAfterDragRef.current = false;
            return;
          }
          clearSelection();
          toggleWorkspaceProject(entry.key);
        }}
        onExtraPagesChange={(extraPages) =>
          setWorkspaceProjectExtraPages((current) => new Map(current).set(entry.key, extraPages))
        }
        threadJumpLabels={visibleThreadJumpLabelByKey}
        dragHandleProps={dragHandleProps}
        manualSorting={isManualProjectSorting}
      />
    );
  }

  function renderRailSpacesProjectRow(project: Project) {
    const isProjectRunning = isSidebarProjectRunning(project.id);
    return (
      <SidebarMenuItem key={project.id}>
        <SidebarMenuButton
          size="sm"
          className={cn(
            SIDEBAR_HEADER_ROW_CLASS_NAME,
            SIDEBAR_ROW_IDLE_TEXT_CLASS_NAME,
            SIDEBAR_ROW_HOVER_CLASS_NAME,
          )}
          onClick={() => openRailSpacesProject(project.id)}
          onContextMenu={(event) => {
            event.preventDefault();
            void handleProjectContextMenu(project.id, {
              x: event.clientX,
              y: event.clientY,
            });
          }}
        >
          <SidebarLeadingIcon size="sm" tone={SIDEBAR_ROW_LABEL_TEXT_CLASS_NAME}>
            <ProjectSidebarIcon
              cwd={project.cwd}
              expanded={false}
              appearance={project.appearance}
            />
          </SidebarLeadingIcon>
          <span className={SIDEBAR_PROJECT_NAME_CLASS_NAME}>
            {resolveSidebarProjectRowLabel(project)}
          </span>
          {isProjectRunning ? <ProjectRunIndicatorDot /> : null}
        </SidebarMenuButton>
      </SidebarMenuItem>
    );
  }

  function renderRailSpacesPanel() {
    if (railSpacesProject && railSpacesProjectSidebarData) {
      return (
        <SidebarGroup className="px-1.5 py-1.5">
          <div className="my-1 flex h-7 min-w-0 items-center gap-1.5 ps-1 pe-1.5">
            <SidebarIconButton
              icon={BackArrowIcon}
              label={t("workspace:backToSpaces")}
              tooltip={t("workspace:backToSpaces")}
              tooltipSide="bottom"
              onClick={closeRailSpacesProject}
            />
            <span className={SIDEBAR_PROJECT_NAME_CLASS_NAME}>
              {resolveSidebarProjectRowLabel(railSpacesProject)}
            </span>
            <SidebarSectionToolbar>
              {renderProjectThreadActions(railSpacesProject)}
            </SidebarSectionToolbar>
          </div>
          <SidebarMenu>
            <SidebarMenuItem>
              <SidebarMenuSub
                className={cn(
                  "mx-0 my-0 w-full translate-x-0 border-l-0 px-0 py-0",
                  SIDEBAR_NESTED_LIST_GAP_CLASS_NAME,
                )}
              >
                {renderProjectThreadList(railSpacesProject, railSpacesProjectSidebarData)}
              </SidebarMenuSub>
            </SidebarMenuItem>
          </SidebarMenu>
          {railSpacesProjectSidebarData.visibleEntries.length === 0 ? (
            <div className={SIDEBAR_EMPTY_STATE_CLASS_NAME}>{t("workspace:noThreadsYet")}</div>
          ) : null}
        </SidebarGroup>
      );
    }
    return (
      <SidebarGroup className="px-1.5 py-1.5">
        {threadsHydrated
          ? railSpacesSections.map((section) => (
              <div key={section.key}>
                {renderListSectionHeader(
                  section.name,
                  <SidebarIconButton
                    icon={AddPlusIcon}
                    label={t("workspace:sections_addProject")}
                    onClick={() => {
                      setCreateProjectSpaceId(section.spaceId);
                      setCreateProjectDialogOpen(true);
                    }}
                    tooltip={t("workspace:sections_addProject")}
                    tooltipSide="right"
                  />,
                )}
                {section.items.length > 0 ? (
                  <SidebarMenu className="gap-0.5">
                    {section.items.map((item) =>
                      item.kind === "local" ? (
                        renderRailSpacesProjectRow(item.project)
                      ) : (
                        <SidebarMenuItem key={item.entry.key}>
                          {renderWorkspaceProject(item.entry, null)}
                        </SidebarMenuItem>
                      ),
                    )}
                  </SidebarMenu>
                ) : (
                  <SpaceEmptyState
                    space={spaces.find((space) => space.id === section.spaceId) ?? null}
                    hasProjectsElsewhere={allStandardProjectsBase.length > 0}
                    onMoveProjects={() => {
                      if (section.spaceId !== null) openSpaceProjectPicker(section.spaceId);
                    }}
                  />
                )}
              </div>
            ))
          : null}
      </SidebarGroup>
    );
  }

  return {
    renderRemoteThreadHoverCard,
    renderThreadHoverCardPopup,
    renderPinnedThreadsSection,
    renderSnoozedThreadRow,
    renderThreadRow,
    renderWorkspaceProject,
    renderRailSpacesPanel,
  };
}
