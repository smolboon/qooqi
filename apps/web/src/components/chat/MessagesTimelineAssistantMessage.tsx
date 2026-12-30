import { ThreadId } from "@qooqi/contracts";
import { memo, useMemo } from "react";
import { pluralize } from "~/i18n/pluralize";
import { formatClockDuration, type WorkLogEntry } from "../../session-logic";
import { formatDayAwareTimestamp } from "../../timestampFormat";
import { MCP_CONNECTORS_ON, SWARMS_ON } from "~/betaFeatures";
import { useTranslation } from "~/i18n";
import { ChangesIcon, GitForkIcon, GoalIcon, PinIcon, Undo2Icon } from "~/lib/icons";
import { pinActionLabel } from "~/lib/pin";
import { cn } from "~/lib/utils";
import { MUTED_LABEL_TEXT_CLASS_NAME } from "~/surfaceStyles";
import { CanvasTurnCard } from "../canvas/CanvasTurnCard";
import ChatMarkdown from "../ChatMarkdown";
import { McpConnectorProposalCard } from "../settings/McpConnectorProposalCard";
import { DisclosureChevron } from "../ui/DisclosureChevron";
import { DisclosureRegion } from "../ui/DisclosureRegion";
import { AsyncUserInputCard } from "./AsyncUserInputCard";
import { WORK_ROW_STACK_CLASS_NAME } from "./chatTypography";
import { DiffStatLabel } from "./DiffStatLabel";
import { EditedFileRow } from "./EditedFileRow";
import { InlineVisualEmbedContext } from "./inlineVisualEmbedContext";
import { MessageActionButton, MESSAGE_ACTION_ICON_CLASS_NAME } from "./MessageActionButton";
import { MessageCopyButton } from "./MessageCopyButton";
import {
  foldedTurnItems,
  hasGenericFileChangeEntry,
  inlineWorkLines,
  isPinnedSubagentRunEntry,
  qooqiThreadCreationsOf,
  resolveAssistantMessageCopyState,
  resolveAssistantMessageDisplayText,
  withoutLiveToolCallRun,
  type MessagesTimelineRow,
} from "./MessagesTimeline.logic";
import {
  fileDiffStatByPathForTurnSummary,
  knownAbsoluteFilePathsForRow,
  MAX_VISIBLE_CHANGED_FILES,
  MESSAGE_HOVER_REVEAL_CLASS_NAME,
  type MessagesTimelineRowRenderContext,
  type MessageTimelineRow,
} from "./MessagesTimeline.shared";
import {
  TimelineQooqiThreadCreation,
  TimelineSettledTurnHeader,
  TimelineWorkLines,
} from "./MessagesTimelineWorkRows";
import { rewriteThreadIdsAsMarkdownLinks } from "./project/projectPanel.logic";
import { ReviewChangesButton } from "./ReviewChangesButton";
import { SubagentDeliveredNote } from "./SubagentThreadIntro";
import { SwarmCard } from "./SwarmCard";
import { threadFindMarkdownProps } from "./threadFind.logic";
import { EditedFileRowContent, TimelineWorkEntryRow } from "./TimelineWorkEntryRow";

export const MessagesTimelineMessageSegmentRow = memo(function MessagesTimelineMessageSegmentRow({
  row,
  context,
}: {
  row: Extract<MessagesTimelineRow, { kind: "message-segment" }>;
  context: MessagesTimelineRowRenderContext;
}) {
  const {
    chatTypographyStyle,
    findHighlight,
    markdownCwd,
    onImageExpand,
    resolveInlineVisualEmbed,
    threadId,
  } = context;
  const inlineVisualEmbed = useMemo(
    () => resolveInlineVisualEmbed(row.message.id),
    [resolveInlineVisualEmbed, row.message.id],
  );
  const segmentText = row.message.textSegments?.[row.segmentIndex]?.text ?? row.message.text;
  if (segmentText.trim().length === 0) {
    return null;
  }
  return (
    <div
      className="chat-message-segment flex flex-col gap-1.5"
      data-chat-find-document-id={row.message.id}
      data-chat-find-segment-index={row.segmentIndex}
    >
      <InlineVisualEmbedContext.Provider value={inlineVisualEmbed}>
        <ChatMarkdown
          text={segmentText}
          cwd={markdownCwd}
          threadId={threadId}
          imageAttachments={row.message.attachments}
          previewVideoLinks
          directionMode="auto-blocks"
          isStreaming={false}
          style={chatTypographyStyle}
          shareParse
          onImageExpand={onImageExpand}
          {...threadFindMarkdownProps(findHighlight, row.message.id, row.segmentIndex)}
        />
      </InlineVisualEmbedContext.Provider>
    </div>
  );
});

export const MessagesTimelineAssistantMessageRow = memo(
  function MessagesTimelineAssistantMessageRow({
    row,
    context,
  }: {
    row: MessageTimelineRow;
    context: MessagesTimelineRowRenderContext;
  }) {
    const { t, formatLocale } = useTranslation();
    const {
      activeTurnInProgress,
      appTypographyScale,
      canPinMessage,
      chatMessageFooterStyle,
      chatTypographyStyle,
      computerControlEnabled,
      conversationOnly,
      editorKeybindings,
      expandedFileListByTurnId,
      expandedWorkGroupsState,
      findHighlight,
      goalAchievementByTurnId,
      handleToggleWorkGroup,
      installedEditors,
      liveSubagentRunEntryIds,
      liveToolCallClaim,
      markdownCwd,
      normalizedChatFontSizePx,
      onEnableComputerControl,
      onForkFromMessage,
      onImageExpand,
      onOpenAgentActivity,
      onOpenAutomation,
      onOpenThread,
      onOpenTurnDiff,
      onRespondToAsyncUserInput,
      onTogglePinMessage,
      onUndoTurnFiles,
      pinnedMessageIds,
      resolveInlineVisualEmbed,
      setToolGroupSummaryOpen,
      subagentDeliveredMessageIds,
      subagentThread,
      threadId,
      timestampFormat,
      toggleFileListExpanded,
      toolGroupSummaryOverrides,
      workspaceRoot,
    } = context;
    const inlineVisualEmbed = useMemo(
      () => resolveInlineVisualEmbed(row.message.id),
      [resolveInlineVisualEmbed, row.message.id],
    );
    const liveToolCallGroupId = liveToolCallClaim?.groupId ?? null;
    const liveToolCallChunkId = liveToolCallClaim?.chunkId ?? null;
    const liveToolCallEntryOnly = liveToolCallClaim?.entryOnly;
    const messageText = resolveAssistantMessageDisplayText(row);
    const withoutLiveCall = (entries: WorkLogEntry[], workGroupId: string | null) =>
      withoutLiveToolCallRun(
        entries,
        workGroupId !== null && workGroupId === liveToolCallGroupId ? liveToolCallChunkId : null,
        liveToolCallEntryOnly,
      );
    const leadingWorkGroupId = row.leadingWorkGroupId ?? null;
    const inlineWorkGroupId = row.inlineWorkGroupId ?? null;
    const leadingWorkEntries = withoutLiveCall(row.leadingWorkEntries ?? [], leadingWorkGroupId);
    const inlineWorkEntries = withoutLiveCall(row.inlineWorkEntries ?? [], inlineWorkGroupId);
    const responseContinues = row.assistantResponseContinues === true;
    const responseActionClassName = responseContinues ? MESSAGE_HOVER_REVEAL_CLASS_NAME : undefined;
    const assistantCopyState = resolveAssistantMessageCopyState({
      text: row.assistantReplyCopyText ?? row.message.text ?? null,
      showCopyButton: row.showAssistantCopyButton,
      streaming: row.assistantCopyStreaming,
    });
    const messagePinned = pinnedMessageIds?.has(row.message.id) ?? false;
    const messageCanPin = canPinMessage?.(row.message.id) ?? true;
    const showPinToggle =
      messageCanPin && Boolean(onTogglePinMessage) && (assistantCopyState.visible || messagePinned);
    const showForkAction =
      messageCanPin && Boolean(onForkFromMessage) && assistantCopyState.visible;
    const turnSummary = row.assistantTurnDiffSummary;
    const fileDiffStatByPath = fileDiffStatByPathForTurnSummary(turnSummary);
    const inlineEditedFilesFromTurnSummary =
      (hasGenericFileChangeEntry(leadingWorkEntries) ||
        hasGenericFileChangeEntry(inlineWorkEntries)) &&
      (turnSummary?.files.length ?? 0) > 0
        ? turnSummary!.files
        : [];
    const isTerminalAssistantMessage = row.showAssistantCopyButton && !row.assistantTurnInProgress;
    const goalAchievement =
      isTerminalAssistantMessage && row.message.turnId
        ? (goalAchievementByTurnId.get(row.message.turnId) ?? null)
        : null;
    const showDeliveredNote =
      isTerminalAssistantMessage && subagentDeliveredMessageIds.has(row.message.id);
    const assistantMeta = [
      isTerminalAssistantMessage && !responseContinues
        ? formatDayAwareTimestamp(row.message.createdAt, timestampFormat, undefined, formatLocale)
        : null,
    ]
      .filter((value): value is string => Boolean(value))
      .join(" • ");
    const allTurnWorkEntries = [
      ...(row.leadingWorkEntries ?? []),
      ...(row.inlineWorkEntries ?? []),
      ...(row.collapsedTurnItems ?? []).flatMap((item) =>
        item.kind === "work" ? [item.entry] : [],
      ),
    ];
    const knownAbsoluteFilePaths = knownAbsoluteFilePathsForRow(row);
    const qooqiThreadCreationRecaps = qooqiThreadCreationsOf(allTurnWorkEntries);
    const canvasTurnRecaps = [
      ...new Map(
        allTurnWorkEntries.flatMap((entry) =>
          entry.canvasTurn ? [[entry.canvasTurn.workId, entry.canvasTurn] as const] : [],
        ),
      ).values(),
    ];
    const pinnedSubagentEntries = (row.collapsedTurnItems ?? []).flatMap((item) =>
      item.kind === "work" && isPinnedSubagentRunEntry(item.entry, liveSubagentRunEntryIds)
        ? [item.entry]
        : [],
    );
    const collapsedComputerActionEntries = [
      ...new Map(
        (row.collapsedTurnItems ?? []).flatMap((item) =>
          item.kind === "work" &&
          (item.entry.computerSetupRequired || item.entry.computerControlDenied)
            ? [[item.entry.computerSetupRequired ? "setup" : "denied", item.entry] as const]
            : [],
        ),
      ).values(),
    ];
    const hasCollapsedWork =
      foldedTurnItems(row.collapsedTurnItems, liveSubagentRunEntryIds).length > 0;

    const renderInlineWork = (
      entries: WorkLogEntry[],
      workGroupId: string | null,
      placement: "leading" | "inline",
    ) => {
      const renderInlineToolRow = (workEntry: WorkLogEntry, grouped: boolean) => (
        <TimelineWorkEntryRow
          key={`${placement}-tool-row:${row.message.id}:${workEntry.id}`}
          workEntry={workEntry}
          chatMetaFontSizePx={appTypographyScale.chatMetaPx}
          textFontSizePx={normalizedChatFontSizePx}
          density="compact"
          markdownCwd={markdownCwd}
          threadId={threadId}
          onImageExpand={onImageExpand}
          timestampFormat={timestampFormat}
          {...(onOpenAgentActivity ? { onOpenAgentActivity } : {})}
          {...(onOpenAutomation ? { onOpenAutomation } : {})}
          {...(computerControlEnabled !== undefined ? { computerControlEnabled } : {})}
          {...(onEnableComputerControl ? { onEnableComputerControl } : {})}
          {...(grouped || workEntry.tone === "tool"
            ? {
                fileDiffStatByPath,
                onOpenTurnDiff,
                ...(turnSummary?.turnId ? { turnId: turnSummary.turnId } : {}),
              }
            : {})}
        />
      );
      const expanded =
        workGroupId !== null ? (expandedWorkGroupsState[workGroupId] ?? false) : false;
      const lines = hasCollapsedWork
        ? []
        : inlineWorkLines(entries, {
            expanded,
            keep: activeTurnInProgress ? "last" : "first",
          });
      if (lines.length === 0) return null;
      return (
        <div
          className={cn(WORK_ROW_STACK_CLASS_NAME, placement === "leading" ? "mb-3.5" : "mt-3.5")}
        >
          <TimelineWorkLines
            lines={lines}
            summaryKeyPrefix={`${placement}:${row.message.id}`}
            renderEntry={renderInlineToolRow}
            groupId={workGroupId}
            expanded={expanded}
            overflowLabel={(hiddenCount) => t("chat:moreToolCalls", { value0: hiddenCount })}
            toolGroupSummaryOverrides={toolGroupSummaryOverrides}
            setToolGroupSummaryOpen={setToolGroupSummaryOpen}
            normalizedChatFontSizePx={normalizedChatFontSizePx}
            handleToggleWorkGroup={handleToggleWorkGroup}
          />
        </div>
      );
    };

    const checkpointFiles =
      !conversationOnly && turnSummary && !row.assistantTurnInProgress ? turnSummary.files : [];
    const fileListExpanded = turnSummary
      ? (expandedFileListByTurnId[turnSummary.turnId] ?? false)
      : false;
    const fileListHasMounted = turnSummary
      ? Object.hasOwn(expandedFileListByTurnId, turnSummary.turnId)
      : false;
    const checkpointTurnCount = turnSummary?.checkpointTurnCount;
    const checkpointTurnCounts =
      turnSummary?.checkpointTurnCounts ??
      (checkpointTurnCount === undefined ? [] : [checkpointTurnCount]);
    const canUndoCheckpoint =
      turnSummary !== undefined &&
      turnSummary.status !== "missing" &&
      turnSummary.status !== "error" &&
      turnSummary.checkpointRef !== undefined &&
      !turnSummary.checkpointRef.startsWith("provider-diff:") &&
      checkpointTurnCounts.length > 0 &&
      onUndoTurnFiles !== undefined;
    const totalAdditions = checkpointFiles.reduce((sum, file) => sum + (file.additions ?? 0), 0);
    const totalDeletions = checkpointFiles.reduce((sum, file) => sum + (file.deletions ?? 0), 0);
    const editedFilesLabel = t("chat:edited2", {
      value0: checkpointFiles.length,
      value1: pluralize(checkpointFiles.length, "file"),
    });
    const firstCheckpointFiles = checkpointFiles.slice(0, MAX_VISIBLE_CHANGED_FILES);
    const overflowCheckpointFiles = checkpointFiles.slice(MAX_VISIBLE_CHANGED_FILES);
    const renderCheckpointFileRow = (file: (typeof checkpointFiles)[number]) => {
      // Hoisted out of JSX: a `??` inside an `&&` test makes React Compiler bail out ("Unexpected terminal kind `logical`").
      const additions = file.additions ?? 0;
      const deletions = file.deletions ?? 0;
      const fileKind = file.kind ?? "modified";
      return (
        <EditedFileRow
          key={file.path}
          filePath={file.path}
          fileKind={fileKind}
          additions={additions}
          deletions={deletions}
          workspaceRoot={workspaceRoot}
          keybindings={editorKeybindings}
          availableEditors={installedEditors}
          fontSize={chatTypographyStyle.fontSize}
          onReview={() => onOpenTurnDiff(turnSummary!.turnId, file.path)}
        />
      );
    };

    return (
      <>
        {row.turnHeaderRowId === undefined ? (
          <TimelineSettledTurnHeader row={row} context={context} />
        ) : null}
        <div className="group min-w-0 py-0.5">
          {conversationOnly
            ? null
            : renderInlineWork(leadingWorkEntries, leadingWorkGroupId, "leading")}
          {row.message.asyncUserInput ? (
            <AsyncUserInputCard
              key={row.message.id}
              messageId={row.message.id}
              input={row.message.asyncUserInput}
              onRespond={onRespondToAsyncUserInput}
            />
          ) : messageText !== null ? (
            <div
              data-assistant-message-id={row.message.id}
              data-chat-find-document-id={row.message.id}
            >
              <InlineVisualEmbedContext.Provider value={inlineVisualEmbed}>
                <ChatMarkdown
                  text={
                    conversationOnly
                      ? rewriteThreadIdsAsMarkdownLinks(
                          messageText,
                          qooqiThreadCreationRecaps.flatMap((creation) =>
                            creation.threads.map((thread) => ({
                              id: thread.threadId,
                              title: thread.title,
                            })),
                          ),
                        )
                      : messageText
                  }
                  cwd={markdownCwd}
                  threadId={threadId}
                  imageAttachments={row.message.attachments}
                  previewVideoLinks
                  directionMode="auto-blocks"
                  isStreaming={Boolean(row.message.streaming)}
                  shareParse
                  style={chatTypographyStyle}
                  onImageExpand={onImageExpand}
                  knownAbsoluteFilePaths={knownAbsoluteFilePaths}
                  {...(conversationOnly && onOpenThread ? { onOpenThread } : {})}
                  {...threadFindMarkdownProps(findHighlight, row.message.id)}
                />
              </InlineVisualEmbedContext.Provider>
            </div>
          ) : null}
          {conversationOnly
            ? null
            : renderInlineWork(inlineWorkEntries, inlineWorkGroupId, "inline")}
          {!conversationOnly && inlineEditedFilesFromTurnSummary.length > 0 && (
            <div className="mt-2.5 space-y-0.5">
              {inlineEditedFilesFromTurnSummary.map((file) => (
                <button
                  key={`inline-summary-edit:${row.message.id}:${file.path}`}
                  type="button"
                  className="group/file-row flex w-full max-w-full items-center gap-2 px-0 py-1.5 text-left transition-colors duration-150 focus-visible:outline-none"
                  title={file.path}
                  onClick={() => onOpenTurnDiff(turnSummary!.turnId, file.path)}
                >
                  <EditedFileRowContent
                    filePath={file.path}
                    additions={file.additions}
                    deletions={file.deletions}
                    fontSizePx={normalizedChatFontSizePx}
                    compact={false}
                  />
                </button>
              ))}
            </div>
          )}
          {collapsedComputerActionEntries.map((workEntry) => (
            <div key={`computer-action:${row.message.id}:${workEntry.id}`} className="mt-2">
              <TimelineWorkEntryRow
                workEntry={workEntry}
                chatMetaFontSizePx={appTypographyScale.chatMetaPx}
                textFontSizePx={normalizedChatFontSizePx}
                density="compact"
                markdownCwd={markdownCwd}
                threadId={threadId}
                onImageExpand={onImageExpand}
                timestampFormat={timestampFormat}
                {...(computerControlEnabled !== undefined ? { computerControlEnabled } : {})}
                {...(onEnableComputerControl ? { onEnableComputerControl } : {})}
              />
            </div>
          ))}
          {qooqiThreadCreationRecaps.map((creation) => (
            <TimelineQooqiThreadCreation
              key={creation.operationId}
              creation={creation}
              conversationOnly={conversationOnly}
              onOpenThread={onOpenThread}
            />
          ))}
          {threadId &&
            canvasTurnRecaps.map((canvas) => (
              <div key={`canvas:${canvas.workId}`} className="mt-2 mb-4">
                <CanvasTurnCard
                  threadId={ThreadId.makeUnsafe(threadId)}
                  turnId={canvas.turnId}
                  workId={canvas.workId}
                  workTitle={canvas.workTitle}
                  pageId={canvas.pageId}
                />
              </div>
            ))}
          {MCP_CONNECTORS_ON &&
            row.connectorProposalIds?.map((proposalId) => (
              <div key={proposalId} className="mt-2">
                <McpConnectorProposalCard proposalId={proposalId} />
              </div>
            ))}
          {SWARMS_ON &&
            row.swarmIds?.map((swarmId) => (
              <div key={swarmId} className="mt-2">
                <SwarmCard swarmId={swarmId} />
              </div>
            ))}
          {checkpointFiles.length > 0 && turnSummary ? (
            <div className="my-3 overflow-hidden rounded-xl border border-[color:var(--color-border-light)] dark:border-[color:color-mix(in_srgb,var(--color-border-light)_55%,transparent)]">
              <div className="flex items-center justify-between gap-3 border-b border-[color:var(--color-border-light)] px-2.5 py-2">
                <div className="flex min-w-0 items-center gap-2.5">
                  <span className="flex size-8 shrink-0 items-center justify-center rounded-md bg-muted">
                    <ChangesIcon className="size-4 text-muted-foreground" />
                  </span>
                  <div className="min-w-0">
                    <div
                      className="truncate font-medium text-foreground"
                      style={{ fontSize: chatTypographyStyle.fontSize }}
                    >
                      {editedFilesLabel}
                    </div>
                    {totalAdditions + totalDeletions > 0 ? (
                      <div
                        className="font-system-ui tabular-nums"
                        style={{ fontSize: chatTypographyStyle.fontSize }}
                      >
                        <DiffStatLabel additions={totalAdditions} deletions={totalDeletions} />
                      </div>
                    ) : null}
                  </div>
                </div>
                <div className="flex shrink-0 items-center gap-3">
                  {canUndoCheckpoint && (
                    <button
                      type="button"
                      className="flex items-center gap-1 text-foreground transition-colors hover:text-muted-foreground"
                      style={{ fontSize: chatTypographyStyle.fontSize }}
                      onClick={() => onUndoTurnFiles(checkpointTurnCounts)}
                    >
                      {t("workspace:toast_undo")}
                      <Undo2Icon className="size-3.5" />
                    </button>
                  )}
                  <ReviewChangesButton
                    label={t("chat:viewChanges")}
                    className="py-1"
                    style={{ fontSize: chatTypographyStyle.fontSize }}
                    onClick={() => onOpenTurnDiff(turnSummary.turnId)}
                  />
                </div>
              </div>
              {firstCheckpointFiles.map(renderCheckpointFileRow)}
              {overflowCheckpointFiles.length > 0 && fileListHasMounted ? (
                <DisclosureRegion open={fileListExpanded}>
                  {overflowCheckpointFiles.map(renderCheckpointFileRow)}
                </DisclosureRegion>
              ) : null}
              {overflowCheckpointFiles.length > 0 ? (
                <button
                  type="button"
                  className="flex w-full items-center justify-start gap-1.5 bg-transparent px-2.5 py-1.5 font-system-ui font-normal text-foreground transition-colors hover:bg-[var(--color-background-button-secondary-hover)]"
                  style={{ fontSize: chatTypographyStyle.fontSize }}
                  aria-expanded={fileListExpanded}
                  onClick={() => toggleFileListExpanded(turnSummary.turnId)}
                >
                  <span>
                    {fileListExpanded
                      ? t("workspace:timeline_showLess")
                      : t("chat:showMore2", {
                          value0: overflowCheckpointFiles.length,
                          value1: pluralize(overflowCheckpointFiles.length, "file"),
                        })}
                  </span>
                  <DisclosureChevron
                    direction="down"
                    open={fileListExpanded}
                    className="text-foreground"
                  />
                </button>
              ) : null}
            </div>
          ) : null}
          {pinnedSubagentEntries.length > 0 && !conversationOnly ? (
            <div
              className={cn(WORK_ROW_STACK_CLASS_NAME, "mt-3.5")}
              data-pinned-subagent-runs="true"
            >
              {pinnedSubagentEntries.map((workEntry) => (
                <TimelineWorkEntryRow
                  key={`pinned-subagent:${row.message.id}:${workEntry.id}`}
                  workEntry={workEntry}
                  chatMetaFontSizePx={appTypographyScale.chatMetaPx}
                  textFontSizePx={normalizedChatFontSizePx}
                  density="compact"
                  markdownCwd={markdownCwd}
                  threadId={threadId}
                  onImageExpand={onImageExpand}
                  timestampFormat={timestampFormat}
                />
              ))}
            </div>
          ) : null}
          {(showPinToggle ||
            showForkAction ||
            assistantCopyState.visible ||
            assistantMeta.length > 0 ||
            goalAchievement !== null ||
            showDeliveredNote) && (
            <div
              className="mt-2 flex items-center gap-2 font-system-ui font-normal text-muted-foreground [&>button:first-child]:-ml-[0.4375em]"
              style={chatMessageFooterStyle}
            >
              {assistantCopyState.visible ? (
                <MessageCopyButton
                  text={assistantCopyState.text ?? ""}
                  {...(responseActionClassName ? { className: responseActionClassName } : {})}
                />
              ) : null}
              {showForkAction ? (
                <MessageActionButton
                  label={t("chat:forkThreadFromThisTurn")}
                  tooltip={t("chat:forkFromHere")}
                  className={responseActionClassName}
                  onClick={() => onForkFromMessage?.(row.message.id)}
                >
                  <GitForkIcon className={MESSAGE_ACTION_ICON_CLASS_NAME} />
                </MessageActionButton>
              ) : null}
              {showPinToggle ? (
                <MessageActionButton
                  label={pinActionLabel("message", messagePinned)}
                  tooltip={
                    messagePinned
                      ? t("chat:timeline_unpinFromPanel")
                      : t("chat:timeline_pinToPanel")
                  }
                  aria-pressed={messagePinned}
                  className={messagePinned ? "text-foreground" : responseActionClassName}
                  onClick={() => onTogglePinMessage?.(row.message.id)}
                >
                  <PinIcon className={MESSAGE_ACTION_ICON_CLASS_NAME} />
                </MessageActionButton>
              ) : null}
              {assistantMeta.length > 0 ? (
                <p className={cn("tabular-nums", MUTED_LABEL_TEXT_CLASS_NAME)}>{assistantMeta}</p>
              ) : null}
              {goalAchievement !== null ? (
                <>
                  <div aria-hidden className="h-3 w-px shrink-0 bg-border" />
                  <p
                    className="flex min-w-0 items-center gap-1.5 tabular-nums"
                    title={goalAchievement.goal}
                  >
                    <GoalIcon className={MESSAGE_ACTION_ICON_CLASS_NAME} />
                    <span className="truncate">
                      {goalAchievement.elapsedMs !== null
                        ? t("chat:goalAchievedIn", {
                            value0: formatClockDuration(goalAchievement.elapsedMs),
                          })
                        : t("chat:goalAchieved")}
                    </span>
                  </p>
                </>
              ) : null}
              {showDeliveredNote && subagentThread ? (
                <SubagentDeliveredNote parentTitle={subagentThread.parentTitle} />
              ) : null}
            </div>
          )}
        </div>
      </>
    );
  },
);
