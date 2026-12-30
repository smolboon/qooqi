import { ThreadId } from "@qooqi/contracts";
import { Suspense, lazy, memo, type CSSProperties, type ReactNode } from "react";
import { type WorkLogEntry } from "../../session-logic";
import { type WorktreeSetupResolutionAction, type WorktreeSetupStep } from "../../types";
import { type WorkLogUserInputExchangeItem } from "../../workLog";
import { useTranslation } from "~/i18n";
import { syncAnimationsToTimelineOrigin } from "~/lib/animationTimelineSync";
import { disclosureContentClassName } from "~/lib/disclosureMotion";
import { CircleAlertIcon, CircleCheckIcon } from "~/lib/icons";
import { WorktreeIcon } from "~/lib/icons";
import { cn } from "~/lib/utils";
import { MUTED_LABEL_TEXT_CLASS_NAME, MUTED_LABEL_TEXT_COLOR } from "~/surfaceStyles";
import ChatMarkdown from "../ChatMarkdown";
import { Button } from "../ui/button";
import { Collapsible, CollapsiblePanel, CollapsibleTrigger } from "../ui/collapsible";
import { DisclosureRegion } from "../ui/DisclosureRegion";
import { LiveStatusSpinner } from "../ui/spinner";
import {
  USER_INPUT_EXCHANGE_BUBBLE_CLASS_NAME,
  WORK_ROW_DISCLOSED_CLASS_NAME,
  WORK_ROW_STACK_CLASS_NAME,
} from "./chatTypography";
import { ClaudeLoginExpiredDivider } from "./ClaudeLoginExpiredDivider";
import {
  collapsedTurnLines,
  foldedTurnItems,
  qooqiThreadCreationsOf,
  standaloneWorkGroupListEntries,
  standaloneWorkLines,
  turnHeaderShowsWithoutWork,
  withoutLiveToolCallRun,
  type CollapsedTurnItem,
  type CollapsedTurnLine,
  type MessagesTimelineRow,
  type WorkLine,
} from "./MessagesTimeline.logic";
import {
  knownAbsoluteFilePathsForRow,
  type MessagesTimelineRowRenderContext,
  type MessageTimelineRow,
} from "./MessagesTimeline.shared";
import { ProviderHandoffDivider } from "./ProviderHandoffDivider";
import { QooqiThreadCreationCard } from "./QooqiThreadCreationCard";
import { threadFindMarkdownProps } from "./threadFind.logic";
import { ThreadErrorBanner } from "./ThreadErrorBanner";
import { TimelineWorkEntryRow } from "./TimelineWorkEntryRow";
import { ToolCallGroupSummaryRow } from "./ToolCallGroupSummaryRow";
import { TurnHeaderLine } from "./TurnHeaderLine";
import { UsageLimitPauseDivider } from "./UsageLimitPauseDivider";
import { WorkerMonitorNoticePill } from "./WorkerMonitorNoticePill";

const LazyMatesNoticeRow = lazy(() =>
  import("../mates/MatesNoticeRow").then((mod) => ({ default: mod.MatesNoticeRow })),
);

function WorktreeSetupStepGlyph({ status }: { status: WorktreeSetupStep["status"] }) {
  if (status === "done") {
    return <CircleCheckIcon className="size-2.5 text-[var(--color-text-foreground)]" />;
  }
  if (status === "active") {
    return <LiveStatusSpinner className="size-2.5 text-[var(--color-text-foreground)]" />;
  }
  if (status === "error") {
    return <CircleAlertIcon className="size-2.5 text-destructive" />;
  }
  // Lucide circles render at ~83% of their box, so an 8px ring matches the
  // visible diameter of the size-2.5 spinner/check glyphs.
  return <span className="block size-2 rounded-full border border-[color:var(--color-border)]" />;
}

export function WorktreeSetupCard({
  steps,
  pendingAction,
  onResolve,
}: {
  steps: ReadonlyArray<WorktreeSetupStep>;
  pendingAction?: WorktreeSetupResolutionAction | null | undefined;
  onResolve?: ((action: WorktreeSetupResolutionAction) => void) | undefined;
}) {
  const { t } = useTranslation();

  const canResolve =
    onResolve !== undefined &&
    steps.every((step) => step.status !== "error") &&
    !steps.some((step) => step.id === "start-session" && step.status !== "pending");
  return (
    <div className="w-fit max-w-full rounded-xl border border-[color:var(--color-border-light)] bg-[var(--color-background-elevated-primary)] px-3.5 py-3 font-system-ui shadow-xs">
      <div className="flex items-center gap-2">
        <WorktreeIcon className="size-3.5 shrink-0 text-[var(--color-text-foreground-tertiary)]" />
        <span
          ref={syncAnimationsToTimelineOrigin}
          className="shimmer text-ui-lg font-medium text-muted-foreground"
        >
          {t("git:timeline_preparingWorktree")}
        </span>
      </div>
      <ol className="mt-2 flex flex-col">
        {steps.map((step, index) => {
          const isLast = index === steps.length - 1;
          return (
            <li key={step.id} className="relative flex items-center gap-2.5 py-[3px]">
              {isLast ? null : (
                <span
                  aria-hidden="true"
                  className={cn(
                    "absolute left-[6.5px] top-1/2 h-full w-px",
                    step.status === "done"
                      ? "bg-[var(--color-text-foreground)]"
                      : "bg-[color:var(--color-border)]",
                  )}
                />
              )}
              <span className="relative z-10 flex size-3.5 shrink-0 items-center justify-center rounded-full bg-[var(--color-background-elevated-primary)]">
                <WorktreeSetupStepGlyph status={step.status} />
              </span>
              <span
                className={cn(
                  "text-ui-lg leading-5",
                  step.status === "active" || step.status === "done"
                    ? "text-[var(--color-text-foreground)]"
                    : step.status === "error"
                      ? "text-destructive"
                      : "text-[var(--color-text-foreground-tertiary)] opacity-70",
                )}
              >
                {step.label}
                {step.status === "error" ? t("chat:timeline_failed") : ""}
              </span>
            </li>
          );
        })}
      </ol>
      {canResolve ? (
        <div className="mt-2.5 flex items-center gap-1.5">
          <Button
            size="xs"
            variant="outline"
            disabled={pendingAction != null}
            onClick={() => onResolve("work-locally")}
          >
            {pendingAction === "work-locally" ? t("chat:switchingToLocal") : t("chat:workLocally")}
          </Button>
          <Button
            size="xs"
            variant="ghost"
            disabled={pendingAction != null}
            onClick={() => onResolve("cancel")}
          >
            {pendingAction === "cancel" ? t("chat:cancelling") : t("common:form_cancel")}
          </Button>
        </div>
      ) : null}
    </div>
  );
}

export function UserInputExchange(props: {
  items: ReadonlyArray<WorkLogUserInputExchangeItem>;
  chatTypographyStyle: CSSProperties;
  answerTypographyStyle: CSSProperties;
  labelStyle: CSSProperties;
}) {
  const { t } = useTranslation();

  return (
    <div className="flex min-w-0 flex-col gap-2 py-0.5">
      {props.items.map((item) => {
        const compact =
          item.answer !== null &&
          item.options.length > 0 &&
          item.header.trim() === item.question.trim();
        const answer = (
          <p className="whitespace-pre-wrap break-words" style={props.answerTypographyStyle}>
            {item.answer ?? t("chat:noAnswer")}
          </p>
        );
        return (
          <div key={item.id} className="flex min-w-0 flex-col gap-2">
            <div className={cn(USER_INPUT_EXCHANGE_BUBBLE_CLASS_NAME, "self-start")}>
              {!compact && (
                <p className={MUTED_LABEL_TEXT_CLASS_NAME} style={props.labelStyle}>
                  {item.header}
                </p>
              )}
              <p className="whitespace-pre-wrap break-words" style={props.chatTypographyStyle}>
                {item.question}
              </p>
              {compact
                ? answer
                : item.options.length > 0 && (
                    <p className="text-muted-foreground" style={props.labelStyle}>
                      {item.options.join(" · ")}
                    </p>
                  )}
            </div>
            {!compact && (
              <div className={cn(USER_INPUT_EXCHANGE_BUBBLE_CLASS_NAME, "self-end")}>
                <p className={MUTED_LABEL_TEXT_CLASS_NAME} style={props.labelStyle}>
                  {t("chat:answer")}
                </p>
                {answer}
              </div>
            )}
          </div>
        );
      })}
    </div>
  );
}

export function TimelineQooqiThreadCreation({
  creation,
  conversationOnly,
  onOpenThread,
}: {
  creation: NonNullable<WorkLogEntry["qooqiThreadCreation"]>;
  conversationOnly: boolean;
  onOpenThread: ((threadId: ThreadId) => void) | undefined;
}) {
  return conversationOnly ? (
    <p className="mt-2 flex flex-wrap gap-x-2 gap-y-1 text-ui">
      {creation.threads.map((thread) => (
        <button
          key={thread.threadId}
          type="button"
          className="text-foreground underline decoration-foreground/30 underline-offset-2 hover:decoration-foreground/70"
          onClick={() => onOpenThread?.(ThreadId.makeUnsafe(thread.threadId))}
        >
          {thread.title}
        </button>
      ))}
    </p>
  ) : (
    <div className="mt-2 mb-4">
      <QooqiThreadCreationCard
        creation={creation}
        {...(onOpenThread
          ? {
              onOpenThread: (createdThreadId) => onOpenThread(ThreadId.makeUnsafe(createdThreadId)),
            }
          : {})}
      />
    </div>
  );
}

export function TimelineWorkLines({
  lines,
  summaryKeyPrefix,
  renderEntry,
  groupId,
  expanded,
  overflowLabel,
  toolGroupSummaryOverrides,
  setToolGroupSummaryOpen,
  normalizedChatFontSizePx,
  handleToggleWorkGroup,
}: {
  lines: ReadonlyArray<WorkLine>;
  summaryKeyPrefix: string;
  renderEntry: (entry: WorkLogEntry, grouped: boolean) => ReactNode;
  groupId: string | null;
  expanded: boolean;
  overflowLabel: (hiddenCount: number) => string;
  toolGroupSummaryOverrides: Record<string, boolean>;
  setToolGroupSummaryOpen: (groupKey: string, open: boolean) => void;
  normalizedChatFontSizePx: number;
  handleToggleWorkGroup: (groupId: string) => void;
}) {
  const { t } = useTranslation();

  return lines.map((line) => {
    if (line.kind === "entry") return renderEntry(line.entry, false);
    if (line.kind === "group") {
      const summaryKey = `${summaryKeyPrefix}:${line.id}`;
      return (
        <ToolCallGroupSummaryRow
          key={`tool-summary:${summaryKey}`}
          summary={line.summary}
          open={toolGroupSummaryOverrides[summaryKey] ?? false}
          onToggle={(open) => setToolGroupSummaryOpen(summaryKey, open)}
          fontSizePx={normalizedChatFontSizePx}
          renderChildren={() => (
            <div className={WORK_ROW_DISCLOSED_CLASS_NAME}>
              {line.entries.map((entry) => renderEntry(entry, true))}
            </div>
          )}
        />
      );
    }
    if (groupId === null) return null;
    return (
      <div key={`work-overflow:${groupId}`} className="py-0.5">
        <button
          type="button"
          className={cn(
            "leading-5 transition-colors duration-150 hover:text-foreground",
            MUTED_LABEL_TEXT_CLASS_NAME,
          )}
          style={{ fontSize: `${normalizedChatFontSizePx}px` }}
          onClick={() => handleToggleWorkGroup(groupId)}
        >
          {expanded ? t("workspace:timeline_showLess") : overflowLabel(line.hiddenCount)}
        </button>
      </div>
    );
  });
}

export const TimelineSettledTurnHeader = memo(function TimelineSettledTurnHeader({
  row,
  context,
}: {
  row: MessageTimelineRow;
  context: MessagesTimelineRowRenderContext;
}) {
  const { t } = useTranslation();
  const {
    appTypographyScale,
    chatTypographyStyle,
    computerControlEnabled,
    conversationOnly,
    expandedCollapsedWork,
    findHighlight,
    liveSubagentRunEntryIds,
    markdownCwd,
    normalizedChatFontSizePx,
    onEnableComputerControl,
    onImageExpand,
    onOpenAgentActivity,
    onOpenAutomation,
    setCollapsedWorkExpanded,
    setToolGroupSummaryOpen,
    settledTurnCollapseTransitions,
    threadId,
    timestampFormat,
    toolGroupSummaryOverrides,
  } = context;
  const knownAbsoluteFilePaths = knownAbsoluteFilePathsForRow(row);
  const collapsedTurnItems = foldedTurnItems(row.collapsedTurnItems, liveSubagentRunEntryIds);
  const hasCollapsedWork = collapsedTurnItems.length > 0;
  const showsHeaderWithoutWork = turnHeaderShowsWithoutWork(row.turnHeader);
  const isCollapsedWorkExpanded = hasCollapsedWork
    ? (expandedCollapsedWork[row.message.id] ?? false)
    : false;
  const settledCollapseTransition = isCollapsedWorkExpanded
    ? undefined
    : settledTurnCollapseTransitions[row.message.id];

  const renderCollapsedTurnItem = (item: CollapsedTurnItem, keyPrefix: string) => {
    if (item.kind === "work") {
      const workRowKey = `${keyPrefix}:work:${row.message.id}:${item.id}`;
      return (
        <TimelineWorkEntryRow
          key={workRowKey}
          workEntry={item.entry}
          chatMetaFontSizePx={appTypographyScale.chatMetaPx}
          textFontSizePx={normalizedChatFontSizePx}
          density="compact"
          mutedProse
          markdownCwd={markdownCwd}
          threadId={threadId}
          onImageExpand={onImageExpand}
          timestampFormat={timestampFormat}
          {...(onOpenAgentActivity ? { onOpenAgentActivity } : {})}
          {...(onOpenAutomation ? { onOpenAutomation } : {})}
          {...(computerControlEnabled !== undefined ? { computerControlEnabled } : {})}
          {...(onEnableComputerControl ? { onEnableComputerControl } : {})}
        />
      );
    }
    return (
      <div
        key={`${keyPrefix}:narration:${row.message.id}:${item.id}`}
        className={cn("first:pt-0.5", MUTED_LABEL_TEXT_CLASS_NAME)}
        data-chat-find-narration-id={item.message.id}
        data-chat-find-document-id={item.message.id}
      >
        <ChatMarkdown
          text={item.message.text}
          cwd={markdownCwd}
          threadId={threadId}
          imageAttachments={item.message.attachments}
          previewVideoLinks
          directionMode="auto-blocks"
          isStreaming={false}
          style={{ ...chatTypographyStyle, color: MUTED_LABEL_TEXT_COLOR }}
          shareParse
          onImageExpand={onImageExpand}
          knownAbsoluteFilePaths={knownAbsoluteFilePaths}
          {...threadFindMarkdownProps(findHighlight, item.message.id)}
        />
      </div>
    );
  };

  const renderCollapsedTurnLine = (line: CollapsedTurnLine, keyPrefix: string) => {
    if (line.kind === "item") return renderCollapsedTurnItem(line.item, keyPrefix);
    const summaryOverrideKey = `turn:${row.message.id}:${line.id}`;
    return (
      <ToolCallGroupSummaryRow
        key={`${keyPrefix}:tool-group:${row.message.id}:${line.id}`}
        summary={line.summary}
        open={toolGroupSummaryOverrides[summaryOverrideKey] ?? false}
        onToggle={(open) => setToolGroupSummaryOpen(summaryOverrideKey, open)}
        fontSizePx={normalizedChatFontSizePx}
        renderChildren={() => (
          <div className={WORK_ROW_DISCLOSED_CLASS_NAME}>
            {line.entries.map((entry) =>
              renderCollapsedTurnItem({ kind: "work", id: entry.id, entry }, keyPrefix),
            )}
          </div>
        )}
      />
    );
  };

  return (
    <>
      {settledCollapseTransition && (
        <div
          aria-hidden="true"
          inert
          className="pointer-events-none mb-3 select-none"
          data-settled-turn-collapse-transition="true"
        >
          <DisclosureRegion
            open={settledCollapseTransition.open}
            contentClassName={cn(WORK_ROW_STACK_CLASS_NAME, "pb-2.5")}
          >
            {collapsedTurnLines(settledCollapseTransition.items, t).map((line) =>
              renderCollapsedTurnLine(line, "settling-turn-close"),
            )}
          </DisclosureRegion>
        </div>
      )}
      {row.turnHeader && (hasCollapsedWork || showsHeaderWithoutWork) && !conversationOnly && (
        <div className="mb-3">
          {hasCollapsedWork ? (
            <Collapsible
              className="group/collapsed-work"
              open={isCollapsedWorkExpanded}
              onOpenChange={(open) => {
                setCollapsedWorkExpanded(row.message.id, open);
              }}
            >
              <TurnHeaderLine
                kind="settled"
                header={row.turnHeader}
                fontSize={chatTypographyStyle.fontSize}
                disclosure={{
                  open: isCollapsedWorkExpanded,
                  renderTrigger: (content) => (
                    <CollapsibleTrigger
                      // ChatView's click anchor keeps this trigger's screen position while the height animates, so opening must not tail-scroll.
                      className="inline-flex min-w-0 items-center text-left transition-colors duration-200 hover:text-foreground"
                    >
                      {content}
                    </CollapsibleTrigger>
                  ),
                }}
              />
              <CollapsiblePanel>
                <div
                  className={disclosureContentClassName(
                    isCollapsedWorkExpanded,
                    cn(WORK_ROW_STACK_CLASS_NAME, "mb-2.5"),
                  )}
                >
                  {collapsedTurnLines(collapsedTurnItems, t).map((line) =>
                    renderCollapsedTurnLine(line, "collapsed-panel"),
                  )}
                </div>
              </CollapsiblePanel>
              {row.turnHeader.resumedBy?.length ? null : <div className="h-px w-full bg-border" />}
            </Collapsible>
          ) : showsHeaderWithoutWork ? (
            <TurnHeaderLine
              kind="settled"
              header={row.turnHeader}
              fontSize={chatTypographyStyle.fontSize}
            />
          ) : null}
        </div>
      )}
    </>
  );
});

export const MessagesTimelineWorkRow = memo(function MessagesTimelineWorkRow({
  row,
  context,
}: {
  row: Extract<MessagesTimelineRow, { kind: "work" }>;
  context: MessagesTimelineRowRenderContext;
}) {
  const { t } = useTranslation();
  const {
    appTypographyScale,
    computerControlEnabled,
    conversationOnly,
    expandedWorkGroupsState,
    handleToggleWorkGroup,
    liveToolCallClaim,
    markdownCwd,
    normalizedChatFontSizePx,
    onChangeRecoveryModel,
    onContinueFailedTurn,
    onEnableComputerControl,
    onImageExpand,
    onOpenAgentActivity,
    onOpenAutomation,
    onOpenThread,
    recoverableTurnId,
    setToolGroupSummaryOpen,
    threadId,
    timestampFormat,
    toolGroupSummaryOverrides,
    turnRecoveryDisabled,
  } = context;
  const liveToolCallGroupId = liveToolCallClaim?.groupId ?? null;
  const liveToolCallChunkId = liveToolCallClaim?.chunkId ?? null;
  const liveToolCallEntryOnly = liveToolCallClaim?.entryOnly;
  const groupId = row.id;
  const groupedEntries = conversationOnly
    ? []
    : withoutLiveToolCallRun(
        standaloneWorkGroupListEntries(row.groupedEntries),
        groupId === liveToolCallGroupId ? liveToolCallChunkId : null,
        liveToolCallEntryOnly,
      );
  const isExpanded = expandedWorkGroupsState[groupId] ?? false;
  const matesNotices = conversationOnly
    ? row.groupedEntries.flatMap((workEntry) =>
        workEntry.matesNotice ? [{ entry: workEntry, notice: workEntry.matesNotice }] : [],
      )
    : [];
  const workerNotices = conversationOnly
    ? row.groupedEntries.flatMap((workEntry) =>
        workEntry.qooqiWorkerNotice
          ? [{ entry: workEntry, notice: workEntry.qooqiWorkerNotice }]
          : [],
      )
    : [];

  return (
    <>
      {row.groupedEntries.map((entry) =>
        entry.turnFailure?.usageLimit ? (
          <div key={entry.id} data-turn-failure={entry.turnId ?? entry.id}>
            <UsageLimitPauseDivider
              provider={entry.turnFailure.provider}
              createdAt={entry.createdAt}
              cause={entry.turnFailure.cause}
              timestampFormat={timestampFormat}
              onContinue={
                entry.turnId && entry.turnId === recoverableTurnId && onContinueFailedTurn
                  ? () => {
                      void onContinueFailedTurn(entry.turnId!);
                    }
                  : undefined
              }
              continueDisabled={turnRecoveryDisabled ?? false}
            />
          </div>
        ) : entry.turnFailure?.loginExpired ? (
          <div key={entry.id} data-turn-failure={entry.turnId ?? entry.id}>
            <ClaudeLoginExpiredDivider
              threadId={threadId ? ThreadId.makeUnsafe(threadId) : null}
              onContinue={
                entry.turnId && entry.turnId === recoverableTurnId && onContinueFailedTurn
                  ? () => {
                      void onContinueFailedTurn(entry.turnId!);
                    }
                  : undefined
              }
              continueDisabled={turnRecoveryDisabled ?? false}
            />
          </div>
        ) : entry.turnFailure ? (
          <div key={entry.id} data-turn-failure={entry.turnId ?? entry.id}>
            <ThreadErrorBanner
              title={entry.label}
              error={entry.turnFailure.message}
              {...(entry.turnId && entry.turnId === recoverableTurnId && onContinueFailedTurn
                ? {
                    onContinue: () => {
                      void onContinueFailedTurn(entry.turnId!);
                    },
                    ...(onChangeRecoveryModel ? { onChangeModel: onChangeRecoveryModel } : {}),
                  }
                : {})}
              recoveryDisabled={turnRecoveryDisabled ?? false}
            />
          </div>
        ) : null,
      )}
      {row.groupedEntries.map((workEntry) =>
        workEntry.providerHandoff ? (
          <ProviderHandoffDivider
            key={`provider-handoff:${workEntry.id}`}
            info={workEntry.providerHandoff}
          />
        ) : null,
      )}
      {!conversationOnly && groupedEntries.length > 0 && (
        <div className={WORK_ROW_STACK_CLASS_NAME}>
          <TimelineWorkLines
            lines={standaloneWorkLines(groupedEntries, isExpanded)}
            summaryKeyPrefix={groupId}
            renderEntry={(workEntry) => (
              <TimelineWorkEntryRow
                key={`work-row:${workEntry.id}`}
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
              />
            )}
            groupId={groupId}
            expanded={isExpanded}
            overflowLabel={(hiddenCount) => t("chat:showMore", { value0: hiddenCount })}
            toolGroupSummaryOverrides={toolGroupSummaryOverrides}
            setToolGroupSummaryOpen={setToolGroupSummaryOpen}
            normalizedChatFontSizePx={normalizedChatFontSizePx}
            handleToggleWorkGroup={handleToggleWorkGroup}
          />
        </div>
      )}
      {qooqiThreadCreationsOf(row.groupedEntries).map((creation) => (
        <TimelineQooqiThreadCreation
          key={creation.operationId}
          creation={creation}
          conversationOnly={conversationOnly}
          onOpenThread={onOpenThread}
        />
      ))}
      {matesNotices.length > 0 && (
        <div className="chat-message-segment flex w-full flex-col items-start gap-1.5 pl-[2px] pr-[2px]">
          <Suspense fallback={null}>
            {matesNotices.map(({ entry, notice }) => (
              <LazyMatesNoticeRow
                key={`mates:${entry.id}`}
                entryId={entry.id}
                notice={notice}
                threadId={threadId ? ThreadId.makeUnsafe(threadId) : null}
              />
            ))}
          </Suspense>
        </div>
      )}
      {workerNotices.length > 0 && (
        <div className="chat-message-segment flex w-full flex-col items-start gap-1.5">
          {workerNotices.map(({ entry, notice }) => (
            <WorkerMonitorNoticePill
              key={`worker-monitor:${entry.id}`}
              entry={entry}
              notice={notice}
              {...(onOpenThread ? { onOpenThread } : {})}
            />
          ))}
        </div>
      )}
    </>
  );
});
