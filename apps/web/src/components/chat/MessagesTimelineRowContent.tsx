import { ThreadId } from "@qooqi/contracts";
import { memo } from "react";
import { formatClockElapsed } from "../../session-logic";
import { useTranslation } from "~/i18n";
import { syncAnimationsToTimelineOrigin } from "~/lib/animationTimelineSync";
import { cn } from "~/lib/utils";
import { MUTED_LABEL_TEXT_CLASS_NAME } from "~/surfaceStyles";
import { DisclosureRegion } from "../ui/DisclosureRegion";
import { CHAT_COLUMN_FRAME_CLASS_NAME } from "./composerPickerStyles";
import { InlineVisual } from "./InlineVisual";
import { MESSAGE_ACTION_ICON_CLASS_NAME } from "./MessageActionButton";
import {
  MessagesTimelineAssistantMessageRow,
  MessagesTimelineMessageSegmentRow,
} from "./MessagesTimelineAssistantMessage";
import {
  formatTurnHeaderLabel,
  isWorkRowYieldedToLiveToolCall,
  type MessagesTimelineRow,
} from "./MessagesTimeline.logic";
import { type MessagesTimelineRowRenderContext } from "./MessagesTimeline.shared";
import { MessagesTimelineUserMessageRow } from "./MessagesTimelineUserMessage";
import {
  MessagesTimelineWorkRow,
  TimelineSettledTurnHeader,
  UserInputExchange,
  WorktreeSetupCard,
} from "./MessagesTimelineWorkRows";
import { ProposedPlanCard } from "./ProposedPlanCard";
import { renderWorkEntryIcon } from "./TimelineWorkEntryRow";
import { LiveToolCallLine } from "./ToolCallGroupSummaryRow";
import { TurnHeaderLine } from "./TurnHeaderLine";

export const MessagesTimelineRowContent = memo(function MessagesTimelineRowContent({
  row,
  context,
}: {
  row: MessagesTimelineRow;
  context: MessagesTimelineRowRenderContext;
}) {
  const { t } = useTranslation();
  const {
    appTypographyScale,
    chatMessageFooterStyle,
    chatTypographyStyle,
    conversationOnly,
    enteringMessageRowIds,
    forkDividerBeforeRowId,
    forkSourceDivider,
    handleEmbeddedScrollIntent,
    highlightedMessageId,
    inlineVisualActions,
    liveToolCallClaim,
    markdownCwd,
    nowIso,
    observeTimelineRow,
    onResolveWorktreeSetup,
    tailContentRowId,
    threadId,
    userMessageTypographyStyle,
    workingIcon,
    workingIsThinking,
    workingIsWaitingOnUser,
    workingLabel,
    workspaceRoot,
    worktreeSetupPendingAction,
  } = context;

  const liveToolCallDisplay =
    row.kind === "working" && liveToolCallClaim ? (row.liveToolCall?.display ?? null) : null;
  const workingState = liveToolCallDisplay
    ? liveToolCallDisplay.tone === "failed"
      ? "tool-call-failed"
      : "tool-call"
    : workingIsWaitingOnUser
      ? "waiting"
      : workingIsThinking
        ? "thinking"
        : "label";
  const shimmers = workingState !== "tool-call-failed" && workingState !== "waiting";

  return (
    <div
      ref={observeTimelineRow}
      className={cn(
        CHAT_COLUMN_FRAME_CLASS_NAME,
        "px-1 transition-colors duration-500",
        row.kind === "working"
          ? "pb-1"
          : isWorkRowYieldedToLiveToolCall(row, liveToolCallClaim)
            ? null
            : row.kind === "message" &&
                row.message.role === "assistant" &&
                row.assistantTurnInProgress &&
                row.id === tailContentRowId
              ? "pb-3"
              : row.kind === "work" || row.kind === "message-segment"
                ? "pb-3.5"
                : row.kind === "working-header" ||
                    (row.kind === "message" && row.message.role === "assistant") ||
                    row.kind === "inline-visual"
                  ? "pb-2"
                  : "pb-4",
        row.kind === "message" && row.message.role === "assistant" ? "group/assistant" : null,
        (row.kind === "message" || row.kind === "message-segment") &&
          row.message.id === highlightedMessageId
          ? "rounded-xl bg-[var(--color-background-elevated-secondary)]"
          : null,
        enteringMessageRowIds.has(row.id) ? "chat-message-send-enter" : null,
      )}
      data-timeline-row-kind={row.kind}
      data-message-id={
        row.kind === "message" || row.kind === "message-segment" ? row.message.id : undefined
      }
      data-message-role={
        row.kind === "message" || row.kind === "message-segment" ? row.message.role : undefined
      }
    >
      {forkDividerBeforeRowId === row.id ? forkSourceDivider : null}
      {row.kind === "work" && <MessagesTimelineWorkRow row={row} context={context} />}
      {row.kind === "message-segment" && (
        <MessagesTimelineMessageSegmentRow row={row} context={context} />
      )}
      {row.kind === "message" && row.message.role === "user" && (
        <MessagesTimelineUserMessageRow row={row} context={context} />
      )}
      {row.kind === "message" && row.message.role === "assistant" && (
        <MessagesTimelineAssistantMessageRow row={row} context={context} />
      )}
      {row.kind === "proposed-plan" && (
        <div className="min-w-0 py-0.5">
          <ProposedPlanCard
            planMarkdown={row.proposedPlan.planMarkdown}
            cwd={markdownCwd}
            workspaceRoot={workspaceRoot}
            chatTypographyStyle={chatTypographyStyle}
          />
        </div>
      )}
      {row.kind === "inline-visual" && threadId ? (
        <>
          {row.turnHeaderSource ? (
            <TimelineSettledTurnHeader row={row.turnHeaderSource} context={context} />
          ) : null}
          <div className="min-w-0">
            <InlineVisual
              threadId={ThreadId.makeUnsafe(threadId)}
              visual={row.visual}
              actions={inlineVisualActions}
              onScrollIntent={handleEmbeddedScrollIntent}
            />
          </div>
        </>
      ) : null}
      {row.kind === "user-input" && (
        <UserInputExchange
          items={row.entry.userInputExchange}
          chatTypographyStyle={chatTypographyStyle}
          answerTypographyStyle={userMessageTypographyStyle}
          labelStyle={chatMessageFooterStyle}
        />
      )}
      {(row.kind === "work" || row.kind === "message" || row.kind === "inline-visual") &&
        row.turnEndMarker !== undefined &&
        !conversationOnly && (
          <div
            className={cn("-ml-0.5 pt-1", MUTED_LABEL_TEXT_CLASS_NAME)}
            style={{ fontSize: chatTypographyStyle.fontSize }}
            data-stopped-turn={row.turnEndMarker.outcome === "stopped" ? "true" : undefined}
            data-interrupted-turn={row.turnEndMarker.outcome === "interrupted" ? "true" : undefined}
          >
            {formatTurnHeaderLabel({ ...row.turnEndMarker, resumedBy: null }, t)}
          </div>
        )}
      {row.kind === "working-header" && !conversationOnly && (
        <TurnHeaderLine
          kind="live"
          startedAt={row.createdAt}
          nowLabel={nowIso ? (formatClockElapsed(row.createdAt, nowIso) ?? "0s") : null}
          resumedBy={row.resumedBy ?? null}
          fontSize={chatTypographyStyle.fontSize}
        />
      )}
      {row.kind === "working" && (
        <div
          ref={syncAnimationsToTimelineOrigin}
          className={cn(
            "flex w-fit max-w-full items-center gap-1.5 py-0.5 leading-5 font-system-ui",
            shimmers ? "shimmer-group" : null,
            MUTED_LABEL_TEXT_CLASS_NAME,
          )}
          style={{ fontSize: `${appTypographyScale.chatPx}px` }}
          data-working-indicator="true"
          data-working-state={workingState}
        >
          {liveToolCallDisplay ? (
            <LiveToolCallLine
              entry={liveToolCallDisplay.entry}
              failed={liveToolCallDisplay.tone === "failed"}
              threadId={threadId}
            />
          ) : (
            <>
              {workingIcon ? (
                <span aria-hidden="true" className="flex shrink-0">
                  {renderWorkEntryIcon(workingIcon, MESSAGE_ACTION_ICON_CLASS_NAME)}
                </span>
              ) : null}
              <span>{workingLabel}</span>
            </>
          )}
        </div>
      )}
      {row.kind === "worktree-setup" && (
        <DisclosureRegion open={row.open}>
          <div className="pt-0.5 pb-1">
            <WorktreeSetupCard
              steps={row.steps}
              pendingAction={worktreeSetupPendingAction}
              onResolve={onResolveWorktreeSetup}
            />
          </div>
        </DisclosureRegion>
      )}
    </div>
  );
});
