import {
  type AutomationDefinition,
  type ProjectId,
  type ResolvedKeybindingsConfig,
  WS_GITHUB_PROJECT_PROVISIONING_CAPABILITY,
} from "@qooqi/contracts";
import { isGenericChatThreadTitle } from "@qooqi/shared/chatThreads";
import { type CSSProperties, type ComponentType, type MouseEvent, type ReactNode } from "react";
import { createCentralIconComponent } from "~/lib/central-icons";
import { ClockIcon, GitBranchIcon, type LucideIcon, WorktreeIcon } from "~/lib/icons";
import { cn } from "~/lib/utils";
import { t, useTranslation } from "~/i18n";
import type { ThreadPullRequest } from "../hooks/useThreadPullRequests";
import { shortcutLabelForCommand, threadJumpCommandForIndex } from "../keybindings";
import { resolveThreadEnvironmentPresentation } from "../lib/threadEnvironment";
import { resolveThreadHandoffBadgeLabel } from "../lib/threadHandoff";
import { onNativeApiServerCapabilitiesChange, readNativeApiServerCapability } from "../nativeApi";
import { formatCadence } from "../routes/-automations.shared";
import {
  SIDEBAR_CHILD_INDENT_PX,
  SIDEBAR_CHILD_STEM_CLASS_NAME,
  SIDEBAR_ROW_FOCUS_CLASS_NAME,
  SIDEBAR_ROW_HOVER_CLASS_NAME,
  SIDEBAR_THREAD_GLYPH_CENTER_PX,
  sidebarHoverRevealHideClassName,
} from "../sidebarRowStyles";
import type { Thread } from "../types";
import {
  DEBUG_FEATURE_FLAGS_MENU_STORAGE_KEY,
  type SidebarActionBadge,
  type SidebarDerivedProjectData,
  type SidebarProjectEntry,
  type SidebarView,
  shouldShowDebugFeatureFlagsMenu,
} from "./Sidebar.logic";
import { SIDEBAR_PANEL_TITLE_CLASS_NAME } from "./SidebarPanelTitle";
import { sidebarGlyphClass, SidebarGlyph } from "./sidebarGlyphs";
import { sidebarIconButtonSlotClass } from "./SidebarIconButton";
import { type SidebarThreadTerminalStatus } from "./SidebarThreadRowContent";
import { ComposerPickerMenuPopup } from "./chat/ComposerPickerMenuPopup";
import {
  PR_STATE_LABEL_KEYS,
  PR_STATE_PRESENTATION_ICONS,
  resolvePrStatePresentation,
} from "./pullRequest/pullRequestStatePresentation";
import {
  SIDEBAR_CONTEXT_MENU_ICON_CLASS_NAME,
  SIDEBAR_CONTEXT_MENU_ITEM_CLASS_NAME,
  SIDEBAR_CONTEXT_MENU_PANEL_CLASS_NAME,
  SidebarContextMenuIcon,
} from "./sidebarContextMenuStyles";
import { DisclosureChevron } from "./ui/DisclosureChevron";
import { Menu, MenuRadioGroup, MenuRadioItem, MenuTrigger } from "./ui/menu";
import { StatusDot } from "./ui/status-chip";
import { Tooltip, TooltipPopup, TooltipTrigger } from "./ui/tooltip";
import { BellIcon } from "~/lib/icons";

export const ExpandAllIcon = createCentralIconComponent("expand-45");
export const CollapseAllIcon = createCentralIconComponent("minimize-45");
export const SortFilterIcon = createCentralIconComponent("filter-2");
export const BackArrowIcon = createCentralIconComponent("arrow-left");

export const EMPTY_KEYBINDINGS: ResolvedKeybindingsConfig = [];
export const subscribeGitHubProvisioningCapability = (listener: () => void) =>
  onNativeApiServerCapabilitiesChange(listener);
export const readGitHubProvisioningCapability = () =>
  readNativeApiServerCapability(WS_GITHUB_PROJECT_PROVISIONING_CAPABILITY);
export const readGitHubProvisioningServerCapability = () => false;
export const THREAD_PREVIEW_LIMIT = 5;
export const THREAD_PREVIEW_PAGE_SIZE = 5;
// Mouse clicks must not focus the paging buttons, or the focus ring lingers as a solid block
// after the click; they should only light up on hover/press. Keyboard focus is unaffected.
export const preventFocusOnMouseDown = (event: MouseEvent) => {
  event.preventDefault();
};
export const EMPTY_THREAD_JUMP_LABELS = new Map<string, string>();
export const ADD_PROJECT_SNAPSHOT_CATCH_UP_MAX_ATTEMPTS = 6;
export const ADD_PROJECT_SNAPSHOT_CATCH_UP_DELAY_MS = 50;
export const EMPTY_PROJECT_SIDEBAR_DATA: ReadonlyMap<ProjectId, SidebarDerivedProjectData> =
  new Map();

export type ProjectContextMenuId =
  | "open-in-finder"
  | "open-in-kanban"
  | "copy-path"
  | "relocate"
  | "start-dev"
  | "stop-dev"
  | "open-dev-server"
  | "rename"
  | "edit-project-agent"
  | "toggle-pin-project-agent"
  | "toggle-pin"
  | "archive-threads"
  | "delete-threads"
  | "delete";

export type ProjectContextMenuState = {
  projectId: ProjectId;
  position: { x: number; y: number };
};

export const PROJECT_CONTEXT_MENU_PANEL_CLASS_NAME = SIDEBAR_CONTEXT_MENU_PANEL_CLASS_NAME;
export const PROJECT_CONTEXT_MENU_ITEM_CLASS_NAME = SIDEBAR_CONTEXT_MENU_ITEM_CLASS_NAME;
export const PROJECT_CONTEXT_MENU_ICON_CLASS_NAME = SIDEBAR_CONTEXT_MENU_ICON_CLASS_NAME;

export const PROJECT_ROW_CHEVRON_CLASS_NAME = "-ml-1 text-[var(--color-text-foreground-tertiary)]";

export function ProjectContextMenuIcon({ icon }: { icon: LucideIcon }) {
  return <SidebarContextMenuIcon icon={icon} />;
}

export type DebugFeatureFlagsWindow = Window & {
  qooqiShowFeatureFlags?: () => void;
  qooqiHideFeatureFlags?: () => void;
};

export function readDebugFeatureFlagsMenuVisibility(): boolean {
  if (typeof window === "undefined") {
    return false;
  }

  try {
    return shouldShowDebugFeatureFlagsMenu({
      isDev: import.meta.env.DEV,
      hostname: window.location.hostname,
      storageValue: window.localStorage.getItem(DEBUG_FEATURE_FLAGS_MENU_STORAGE_KEY),
    });
  } catch {
    return false;
  }
}

export function threadJumpLabelMapsEqual(
  left: ReadonlyMap<string, string>,
  right: ReadonlyMap<string, string>,
): boolean {
  if (left === right) {
    return true;
  }
  if (left.size !== right.size) {
    return false;
  }
  for (const [threadId, label] of left) {
    if (right.get(threadId) !== label) {
      return false;
    }
  }
  return true;
}

export function buildThreadJumpLabelMap(input: {
  keybindings: ResolvedKeybindingsConfig;
  platform: string;
  terminalOpen: boolean;
  threadJumpCommandByThreadId: ReadonlyMap<
    string,
    NonNullable<ReturnType<typeof threadJumpCommandForIndex>>
  >;
}): ReadonlyMap<string, string> {
  if (input.threadJumpCommandByThreadId.size === 0) {
    return EMPTY_THREAD_JUMP_LABELS;
  }

  const shortcutLabelOptions = {
    platform: input.platform,
    context: {
      terminalFocus: false,
      terminalOpen: input.terminalOpen,
    },
  } as const;
  const mapping = new Map<string, string>();
  for (const [threadId, command] of input.threadJumpCommandByThreadId) {
    const label = shortcutLabelForCommand(input.keybindings, command, shortcutLabelOptions);
    if (label) {
      mapping.set(threadId, label);
    }
  }
  return mapping.size > 0 ? mapping : EMPTY_THREAD_JUMP_LABELS;
}

function WorktreeBadgeGlyph({ className }: { className?: string }) {
  return <WorktreeIcon aria-hidden="true" className={sidebarGlyphClass("meta", className)} />;
}

export function ProjectRunIndicatorDot({ className }: { className?: string }) {
  const { t } = useTranslation();

  return (
    <StatusDot
      aria-hidden="true"
      title={t("workspace:status_devServerRunning")}
      className={cn("bg-emerald-400 motion-safe:animate-pulse", className)}
    />
  );
}

export const THREAD_ROW_META_CHIP_HOVER_FADE_CLASS_NAME = cn(
  "flex shrink-0 items-center",
  sidebarHoverRevealHideClassName("thread-row"),
);

export function threadRowStatusSlotClassName(toneClassName?: string): string {
  return cn(
    "flex w-[15px] shrink-0 items-center justify-center leading-none tabular-nums",
    sidebarHoverRevealHideClassName("thread-row"),
    "text-[length:calc(var(--app-font-size-ui-meta,11px)+0.5px)]",
    toneClassName ?? "text-[var(--color-text-foreground-tertiary)]",
  );
}

function resolveWorktreeBadgeLabel(
  thread: Pick<Thread, "envMode" | "worktreePath">,
): string | null {
  return resolveThreadEnvironmentPresentation({
    envMode: thread.envMode,
    worktreePath: thread.worktreePath,
  }).worktreeBadgeLabel;
}

export function groupPickupMessageText(sourceThread: Pick<Thread, "id" | "title">): string {
  return `A thread was handed to this hub for you to pick up: "${sourceThread.title ?? "Untitled thread"}" (thread id ${sourceThread.id}). Use qooqi_read_thread to read it and continue the work it was doing.`;
}

export type ThreadMetaChip = {
  id: "automation" | "handoff" | "fork" | "worktree" | "pr";
  tooltip: string;
  icon: ReactNode;
};

export function resolveThreadRowMetaChips(input: {
  thread: Pick<Thread, "forkSourceThreadId" | "envMode" | "worktreePath" | "handoff">;
  includeHandoffBadge: boolean;
  handoffShownInAvatar?: boolean;
  threadAutomations?: readonly AutomationDefinition[] | undefined;
}): ThreadMetaChip[] {
  const chips: ThreadMetaChip[] = [];
  const threadAutomations = input.threadAutomations;
  if (threadAutomations && threadAutomations.length > 0) {
    const anyEnabled = threadAutomations.some((automation) => automation.enabled);
    const firstAutomation = threadAutomations[0]!;
    const tooltip =
      threadAutomations.length === 1
        ? t("common:symbol9", {
            value0: firstAutomation.name,
            value1: firstAutomation.enabled
              ? formatCadence(firstAutomation.schedule)
              : t("automation:detail_paused"),
          })
        : t("workspace:automations", { value0: threadAutomations.length });
    chips.push({
      id: "automation",
      tooltip,
      icon: (
        <SidebarGlyph
          icon={ClockIcon}
          variant="meta"
          className={
            anyEnabled
              ? "text-[var(--color-text-foreground-tertiary)]"
              : "text-[var(--color-text-foreground-tertiary)]"
          }
        />
      ),
    });
  }

  const handoffBadgeLabel = resolveThreadHandoffBadgeLabel(input.thread);
  if (input.includeHandoffBadge && !input.handoffShownInAvatar && handoffBadgeLabel) {
    chips.push({
      id: "handoff",
      tooltip: handoffBadgeLabel,
      icon: (
        <SidebarGlyph
          icon={GitBranchIcon}
          variant="meta"
          className="text-[var(--color-text-foreground-tertiary)]"
        />
      ),
    });
  }

  if (input.thread.forkSourceThreadId) {
    chips.push({
      id: "fork",
      tooltip: t("workspace:card_forkedThread"),
      icon: (
        <SidebarGlyph
          icon={GitBranchIcon}
          variant="meta"
          className="text-emerald-600 dark:text-emerald-300/90"
        />
      ),
    });
  }

  const worktreeBadgeLabel = resolveWorktreeBadgeLabel(input.thread);
  if (worktreeBadgeLabel) {
    chips.push({
      id: "worktree",
      tooltip: worktreeBadgeLabel,
      icon: <WorktreeBadgeGlyph className="text-[var(--color-text-foreground-tertiary)]" />,
    });
  }

  return chips;
}

export function resolveThreadRowPrChip(pr: NonNullable<ThreadPullRequest>): ThreadMetaChip {
  const presentation = resolvePrStatePresentation(pr);
  return {
    id: "pr",
    tooltip: t("workspace:symbol4", {
      value0: pr.number,
      value1: t(PR_STATE_LABEL_KEYS[presentation.label]),
      value2: pr.title,
    }),
    icon: (
      <SidebarGlyph
        icon={PR_STATE_PRESENTATION_ICONS[presentation.iconKind]}
        variant="meta"
        className={presentation.colorClass}
      />
    ),
  };
}

export function terminalStatusFromThreadState(input: {
  runningTerminalIds: string[];
  terminalAttentionStatesById: Record<string, "attention" | "review">;
}): SidebarThreadTerminalStatus | null {
  const terminalAttentionStates = Object.values(input.terminalAttentionStatesById ?? {});
  if (terminalAttentionStates.includes("attention")) {
    return {
      label: "Terminal input needed",
      colorClass: "text-amber-600 dark:text-amber-300/90",
      pulse: false,
    };
  }
  if ((input.runningTerminalIds?.length ?? 0) > 0) {
    return {
      label: "Terminal process running",
      colorClass: "text-teal-600 dark:text-teal-300/90",
      pulse: true,
    };
  }
  if (terminalAttentionStates.includes("review")) {
    return {
      label: "Terminal task completed",
      colorClass: "text-emerald-600 dark:text-emerald-300/90",
      pulse: false,
    };
  }
  return null;
}

export function isHandoffShownInAvatar(
  thread: Pick<Thread, "title" | "handoff">,
  threadEntryPoint: "chat" | "terminal" | undefined,
): boolean {
  return (
    threadEntryPoint !== "terminal" &&
    !isGenericChatThreadTitle(thread.title) &&
    Boolean(thread.handoff?.sourceProvider)
  );
}

export type SidebarNavItemDescriptor = {
  readonly icon: ComponentType<{ className?: string }>;
  readonly iconClassName?: string;
  readonly label: string;
  readonly active: boolean;
  readonly badge: SidebarActionBadge | null;
  readonly onClick: () => void;
  readonly onMouseEnter?: () => void;
  readonly onFocus?: () => void;
};

export function SidebarActivityBellButton({
  active,
  showUnreadDot,
  shortcutLabel,
  onClick,
}: {
  active: boolean;
  showUnreadDot: boolean;
  shortcutLabel: string | null;
  onClick: () => void;
}) {
  const { t } = useTranslation();

  return (
    <Tooltip>
      <TooltipTrigger
        render={
          <button
            type="button"
            data-app-tour="activity"
            aria-label={
              active ? t("workspace:switchToClassicView") : t("workspace:switchToActivityView")
            }
            aria-pressed={active}
            onClick={onClick}
            className={cn(
              "relative inline-flex shrink-0 cursor-pointer items-center justify-center transition-colors",
              sidebarIconButtonSlotClass("header"),
              SIDEBAR_ROW_FOCUS_CLASS_NAME,
              active
                ? "bg-[color-mix(in_srgb,var(--color-text-accent)_15%,transparent)] text-[var(--color-text-accent)]"
                : "sidebar-icon-button text-[var(--color-text-foreground-tertiary)] hover:text-foreground",
            )}
          >
            <BellIcon className={sidebarGlyphClass("leading")} />
            {showUnreadDot ? (
              <span
                aria-hidden
                className="absolute top-0.5 right-0.5 size-1.5 rounded-full bg-[var(--color-text-accent)] ring-2 ring-[var(--sidebar-background,var(--background))]"
              />
            ) : null}
          </button>
        }
      />
      <TooltipPopup side="bottom">
        {t("workspace:activityView", { value0: shortcutLabel ? ` (${shortcutLabel})` : "" })}
      </TooltipPopup>
    </Tooltip>
  );
}

const SIDEBAR_SURFACE_PICKER_COPY: Record<SidebarView, { title: string; description: string }> = {
  threads: { title: "Qooqi", description: "workspace:buildDebugShip" },
  groups: { title: "common:hubs", description: "workspace:coordinatedAcrossRepos" },
};

export function SidebarSurfacePicker({
  views,
  activeView,
  onSelectView,
  onPrewarmView,
}: {
  views: ReadonlyArray<SidebarView>;
  activeView: SidebarView;
  onSelectView: (view: SidebarView) => void;
  onPrewarmView?: (view: SidebarView) => void;
}) {
  const { t } = useTranslation();

  const activeCopy = SIDEBAR_SURFACE_PICKER_COPY[activeView];

  return (
    <Menu>
      <MenuTrigger
        render={
          <button
            type="button"
            aria-label={t("workspace:switchSidebarSurface")}
            className={cn(
              "flex h-8 min-w-0 cursor-pointer items-center gap-1.5 rounded-lg px-2.5",
              SIDEBAR_ROW_FOCUS_CLASS_NAME,
              SIDEBAR_ROW_HOVER_CLASS_NAME,
            )}
          />
        }
      >
        <span className={SIDEBAR_PANEL_TITLE_CLASS_NAME}>{t(activeCopy.title)}</span>
        <DisclosureChevron open className="text-[var(--color-text-foreground-tertiary)]" />
      </MenuTrigger>
      <ComposerPickerMenuPopup
        align="start"
        side="bottom"
        className="sidebar-surface-picker-menu min-w-64"
      >
        <MenuRadioGroup
          className="flex flex-col gap-0.5"
          value={activeView}
          onValueChange={(value) => {
            const view = value as SidebarView;
            onPrewarmView?.(view);
            onSelectView(view);
          }}
        >
          {views.map((view) => {
            const copy = SIDEBAR_SURFACE_PICKER_COPY[view];
            return (
              <MenuRadioItem
                key={view}
                value={view}
                // Base UI radio items keep the menu open by default; this picker is a
                // one-shot surface switch, so selecting an entry should dismiss it.
                closeOnClick
                className="items-center rounded-[10px] data-checked:bg-[var(--color-background-button-secondary-hover)]"
              >
                <span className="flex min-w-0 flex-1 flex-col gap-0.5">
                  <span className="text-ui-lg font-medium leading-none text-foreground">
                    {t(copy.title)}
                  </span>
                  <span className="text-ui-sm leading-snug text-muted-foreground">
                    {t(copy.description)}
                  </span>
                </span>
              </MenuRadioItem>
            );
          })}
        </MenuRadioGroup>
      </ComposerPickerMenuPopup>
    </Menu>
  );
}

export const PINNED_ROW_PADDING_PX = 8;

export function renderChildThreadStems(
  nesting:
    | Pick<
        SidebarProjectEntry,
        "depth" | "childCount" | "childrenCollapsed" | "isLastChild" | "guideContinues"
      >
    | undefined,
  rowPaddingPx: number,
) {
  const depth = nesting?.depth ?? 0;
  const stemX = (level: number) =>
    rowPaddingPx + level * SIDEBAR_CHILD_INDENT_PX + SIDEBAR_THREAD_GLYPH_CENTER_PX;
  const stems: ReactNode[] = [];
  for (let level = 0; level < depth - 1; level += 1) {
    if (nesting?.guideContinues?.[level] !== true) {
      continue;
    }
    stems.push(
      <span
        key={level}
        aria-hidden="true"
        className={cn(SIDEBAR_CHILD_STEM_CLASS_NAME, "-inset-y-px border-l")}
        style={{ left: stemX(level) }}
      />,
    );
  }
  if (depth > 0) {
    const parentX = stemX(depth - 1);
    const isLast = nesting?.isLastChild === true;
    const hookWidthPx = stemX(depth) - SIDEBAR_THREAD_GLYPH_CENTER_PX - 4 - parentX;
    const parentStemStyle: CSSProperties = isLast
      ? { left: parentX, width: hookWidthPx }
      : { left: parentX };
    stems.push(
      <span
        key="parent"
        aria-hidden="true"
        className={cn(
          SIDEBAR_CHILD_STEM_CLASS_NAME,
          isLast
            ? "-top-px h-[calc(var(--app-density-row-height,1.75rem)/2+1px)] rounded-bl-md border-b border-l"
            : "-inset-y-px border-l",
        )}
        style={parentStemStyle}
      />,
    );
  }
  if ((nesting?.childCount ?? 0) > 0 && !nesting?.childrenCollapsed) {
    stems.push(
      <span
        key="own"
        aria-hidden="true"
        className={cn(
          SIDEBAR_CHILD_STEM_CLASS_NAME,
          "top-[calc(var(--app-density-row-height,1.75rem)/2+9px)] -bottom-px border-l",
        )}
        style={{ left: stemX(depth) }}
      />,
    );
  }
  return stems;
}
