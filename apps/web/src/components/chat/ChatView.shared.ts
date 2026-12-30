import type {
  EditorId,
  Mate,
  MessageId,
  OrchestrationThreadActivity,
  PinnedMessage,
  ResolvedKeybindingsConfig,
  ServerProviderStatus,
  ThreadGoalAchievement,
  ThreadId,
  TurnId,
} from "@qooqi/contracts";
import type { ReactNode } from "react";
import type { RateLimitStatus } from "~/lib/rateLimitStatus";
import type { SplitViewPanePanelState } from "../../splitViewStore";
import type { ChatMessage, Thread } from "../../types";
import type { ChatPaneChrome } from "./ChatHeader";
import type { ComposerReply } from "./ComposerReplyNote";
import type { ChatPendingApprovalSlotInput, ChatTranscriptSlotInput } from "./chatTranscriptSlot";
import type { HubPendingApprovalsProps } from "./group/HubPendingApprovals";

export const EMPTY_ACTIVITIES: OrchestrationThreadActivity[] = [];
export const EMPTY_MESSAGES: ChatMessage[] = [];
export const EMPTY_THREAD_SOURCES = [] as const;
export const selectNoThreadSources = () => EMPTY_THREAD_SOURCES;
export const EMPTY_PINNED_MESSAGES: readonly PinnedMessage[] = [];
export const EMPTY_GOAL_ACHIEVEMENTS: readonly ThreadGoalAchievement[] = [];
export const EMPTY_PINNED_TEXT: ReadonlyMap<MessageId, string> = new Map();
export const EMPTY_KEYBINDINGS: ResolvedKeybindingsConfig = [];

export const COMPOSER_EXTRAS_PANEL_ID = "composer-extras-panel";
/** The new-chat strip's secondary chip labels (computer, Temporary): their icon alone where
 *  the strip (a `@container`) is narrower than its full row of labels. */
export const EMPTY_LANDING_COMPACT_LABEL_CLASS_NAME = "@max-[34rem]:sr-only";

export const EMPTY_AVAILABLE_EDITORS: EditorId[] = [];

export const EMPTY_TERMINAL_RUNTIME_ENV: Record<string, string> = {};
export const MAX_DISMISSED_PROVIDER_HEALTH_BANNERS = 50;

export const EMPTY_DISMISSED_PROVIDER_HEALTH_BANNERS: ReadonlyArray<string> = [];

export function getProviderHealthBannerDismissalKey(
  status: ServerProviderStatus | null,
): string | null {
  if (!status || status.status === "ready") {
    return null;
  }
  return [
    status.provider,
    status.instanceId ?? status.provider,
    status.status,
    status.available ? "available" : "unavailable",
    status.authStatus,
    status.message?.trim() ?? "",
  ].join("\u001f");
}

export function getRateLimitBannerDismissalKey(
  status: RateLimitStatus | null,
  threadId: Thread["id"] | null,
): string | null {
  if (!status || !threadId) {
    return null;
  }
  return [
    threadId,
    status.status,
    status.resetsAt ?? "",
    typeof status.utilization === "number" ? String(Math.round(status.utilization * 100)) : "",
  ].join("\u001f");
}

export const VOICE_RECORDER_ACTION_ARM_DELAY_MS = 250;

export function warnVoiceGuard(event: string, details?: Record<string, unknown>) {
  if (!import.meta.env.DEV) {
    return;
  }
  if (details) {
    console.warn(`[voice] ${event}`, details);
    return;
  }
  console.warn(`[voice] ${event}`);
}

export function countTaskIdsOutside(
  taskIds: ReadonlyArray<string> | undefined,
  excluded: ReadonlyArray<string>,
): number {
  if (!taskIds) return 0;
  const excludedIds = new Set(excluded);
  return taskIds.filter((taskId) => !excludedIds.has(taskId)).length;
}

export interface ChatViewProps {
  threadId: ThreadId;
  hideHeader?: boolean;
  paneScopeId?: string;
  surfaceMode?: "single" | "split";
  presentationMode?: "default" | "editor";
  isFocusedPane?: boolean;
  panelState?: SplitViewPanePanelState;
  onToggleDiffPanel?: () => void;
  onToggleRightDock?: () => void;
  onToggleDockTerminal?: () => void;
  onToggleBrowserPanel?: () => void;
  onToggleDevicePanel?: () => void;
  onOpenBrowserUrl?: (url: string) => void;
  onOpenTurnDiffPanel?: (turnId: TurnId, filePath?: string) => void;
  onSplitSurface?: () => void;
  viewModeAction?: {
    label: string;
    active: boolean;
    onClick: () => void;
  } | null;
  onCloseThreadPane?: () => void;
  /**
   * A host that keeps chats on its own surface (a mate's chat, a Qooqi Infinity pane) opens
   * the threads this chat links to itself, in place of navigating: task cards and notices,
   * breadcrumbs, run cards, subagents, source threads and commands that move to a new thread.
   */
  onOpenLinkedThread?: (threadId: ThreadId) => void;
  openHubWorkerThreadId?: ThreadId | null;
  renderTranscript?: (input: ChatTranscriptSlotInput) => ReactNode;
  renderPendingApproval?: (input: ChatPendingApprovalSlotInput) => ReactNode;
  renderHubApprovals?: (input: HubPendingApprovalsProps) => ReactNode;
  composerPlaceholder?: string;
  mateEngine?: Pick<Mate, "id" | "modelSelection"> | null;
  composerStatusTarget?: HTMLElement | null;
  composerReply?: ComposerReply | null;
  /**
   * Controls a canvas host adds to this pane's header (Qooqi Infinity). The pane is not at
   * the window's edge, so its header drops the window-chrome gutters and drag region.
   */
  paneChrome?: ChatPaneChrome | null;
  /**
   * "auto" (the default) puts the caret in the composer when the chat opens or its pane takes
   * focus. "on-request" leaves it until something asks (requestComposerFocus) or the user
   * clicks the composer: Qooqi Infinity's panes, where keys drive the canvas until you type.
   */
  composerFocus?: "auto" | "on-request";
  /**
   * Whether this chat's side panel shows, when a host decides it rather than the thread's own
   * dock flag (Qooqi Infinity's inspector: open and this pane selected).
   */
  rightDockOpen?: boolean;
}
