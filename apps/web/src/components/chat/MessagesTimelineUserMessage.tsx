import {
  MATE_DELEGATION_MESSAGE_PREFIX,
  ThreadId,
  type ProviderMentionReference,
} from "@qooqi/contracts";
import {
  Suspense,
  lazy,
  memo,
  useEffect,
  useRef,
  useState,
  type CSSProperties,
  type KeyboardEvent,
  type ReactNode,
} from "react";
import { formatDayAwareTimestamp } from "../../timestampFormat";
import { useExecutionImageSource } from "~/hooks/useExecutionImageSource";
import { useTranslation } from "~/i18n";
import { splitPromptIntoDisplaySegments } from "~/composer-editor-mentions";
import { BotIcon, ClockIcon, PencilIcon, SteerIcon, Undo2Icon, type LucideIcon } from "~/lib/icons";
import {
  deriveDisplayedUserMessageState,
  type ParsedTerminalContextEntry,
} from "~/lib/terminalContext";
import { cn } from "~/lib/utils";
import { hubWorkBriefFromPrompt } from "~/mates/mateThread.logic";
import ChatMarkdown from "../ChatMarkdown";
import { InlineLinkChip } from "../InlineLinkChip";
import { Button } from "../ui/button";
import { AssistantSelectionsSummaryChip } from "./AssistantSelectionsSummaryChip";
import { BrowserAnnotationStrip } from "./BrowserAnnotationStrip";
import {
  getChatTranscriptUserMessageLineHeightPx,
  USER_MESSAGE_BUBBLE_BACKGROUND_CLASS_NAME,
  USER_MESSAGE_BUBBLE_MULTILINE_RADIUS_CLASS_NAME,
  USER_MESSAGE_BUBBLE_SHELL_CHROME_CLASS_NAME,
} from "./chatTypography";
import { CrossTaskOriginLabel } from "./CrossTaskOriginLabel";
import { buildExpandedImagePreview, type ExpandedImagePreview } from "./ExpandedImagePreview";
import { FileAttachmentChip } from "./FileAttachmentChip";
import { FileCommentsSummaryChip } from "./FileCommentsSummaryChip";
import { FileEntryIcon } from "./FileEntryIcon";
import { HubWorkItemCards } from "./group/HubWorkItemCard";
import { InlineAgentChip } from "./InlineAgentChip";
import { InlineMentionChip } from "./InlineMentionChip";
import { InlineSkillChip } from "./InlineSkillChip";
import { InlineSlashCommandChip } from "./InlineSlashCommandChip";
import { MessageActionButton, MESSAGE_ACTION_ICON_CLASS_NAME } from "./MessageActionButton";
import { MessageCopyButton } from "./MessageCopyButton";
import { canSubmitUserMessageEdit } from "./MessagesTimeline.logic";
import {
  MESSAGE_HOVER_REVEAL_CLASS_NAME,
  type MessagesTimelineRowRenderContext,
  type MessageTimelineRow,
  type TimelineMessage,
} from "./MessagesTimeline.shared";
import { UserMessagePastedTextCard } from "./PastedTextChip";
import { UserMessagePullRequestContextCard } from "./PullRequestContextCard";
import { SubagentBriefCard } from "./SubagentThreadIntro";
import {
  collectCaseInsensitiveSubstringRanges,
  splitTextWithFindMatches,
  threadFindMarkdownProps,
} from "./threadFind.logic";
import { TurnHeaderLine } from "./TurnHeaderLine";
import { UserMessageCollapsibleText } from "./UserMessageCollapsibleText";
import { resolveUserMessageMarkdownText } from "./userMessageTerminalContexts";
import {
  hasLeadingUserMedia,
  resolveUserTurnMarker,
  type UserTurnMarkerKind,
} from "./userTurnMarker";

const LazyMatesMessageFromRow = lazy(() =>
  import("../mates/MatesNoticeRow").then((mod) => ({ default: mod.MatesMessageFromRow })),
);
const LazyMatesHubBriefRow = lazy(() =>
  import("../mates/MatesNoticeRow").then((mod) => ({ default: mod.MatesHubBriefRow })),
);

const USER_TURN_MARKER_PRESENTATION: Record<
  UserTurnMarkerKind,
  { readonly Icon: LucideIcon; readonly label: string }
> = {
  automation: { Icon: ClockIcon, label: "Sent via Automation" },
  agent: { Icon: BotIcon, label: "Sent by agent" },
  steer: { Icon: SteerIcon, label: "Steering conversation" },
};

function UserDispatchModeChip({
  dispatchMode,
  dispatchOrigin,
  hasLeadingMedia,
}: {
  dispatchMode: TimelineMessage["dispatchMode"];
  dispatchOrigin: TimelineMessage["dispatchOrigin"];
  hasLeadingMedia: boolean;
}) {
  const markerKind = resolveUserTurnMarker({ dispatchMode, dispatchOrigin });
  if (!markerKind) {
    return null;
  }

  const { Icon, label } = USER_TURN_MARKER_PRESENTATION[markerKind];
  return (
    <div
      className={cn(
        "inline-flex items-center gap-1.5 self-end px-0 text-ui-sm font-normal tracking-[0.01em] text-[var(--color-text-foreground-tertiary)]",
        hasLeadingMedia ? "mb-3" : "mb-1.5",
      )}
    >
      <Icon className="size-3 shrink-0 text-[var(--color-text-foreground-tertiary)]" />
      <span>{label}</span>
    </div>
  );
}

const UserImageAttachmentThumbnail = memo(function UserImageAttachmentThumbnail(props: {
  image: Extract<NonNullable<TimelineMessage["attachments"]>[number], { type: "image" }>;
  userImages: Array<
    Extract<NonNullable<TimelineMessage["attachments"]>[number], { type: "image" }>
  >;
  onImageExpand: (preview: ExpandedImagePreview) => void;
  onTimelineImageLoad: () => void;
  resolvedTheme: "light" | "dark";
}) {
  const { t } = useTranslation();
  const tileUrl = props.image.thumbnailUrl ?? props.image.previewUrl;

  const {
    ref: imageRef,
    src: imageSrc,
    error: imageError,
    onLoad: onImageLoad,
    onError: onImageError,
  } = useExecutionImageSource(tileUrl);
  return (
    <button
      type="button"
      className="flex size-15 shrink-0 items-center justify-center overflow-hidden rounded-xl border border-border bg-background/82 text-left shadow-[0_1px_0_rgba(255,255,255,0.2)_inset] transition-colors hover:bg-background/94"
      aria-label={t("chat:preview", { value0: props.image.name })}
      title={props.image.name}
      onClick={() => {
        const preview = buildExpandedImagePreview(props.userImages, props.image.id);
        if (!preview) return;
        props.onImageExpand(preview);
      }}
    >
      {tileUrl && !imageError ? (
        <img
          ref={imageRef}
          src={imageSrc}
          alt={props.image.name}
          loading="lazy"
          decoding="async"
          className="size-full object-cover"
          onLoad={(event) => {
            if (onImageLoad(event)) props.onTimelineImageLoad();
          }}
          onError={(event) => {
            if (onImageError(event)) props.onTimelineImageLoad();
          }}
        />
      ) : (
        <div className="flex size-full items-center justify-center">
          <FileEntryIcon
            pathValue={props.image.name}
            kind="file"
            theme={props.resolvedTheme}
            className="size-4 opacity-70"
          />
        </div>
      )}
    </button>
  );
});

function renderFindWrappedText(
  text: string,
  keyPrefix: string,
  query: string | undefined,
  activeRange: { startOffset: number; endOffset: number } | null,
  sourceOffset = 0,
): ReactNode {
  if (!query) {
    return text;
  }
  const parts = splitTextWithFindMatches(text, query, activeRange, sourceOffset);
  if (parts.length === 1 && !parts[0]!.match) {
    return text;
  }
  return parts.map((part) =>
    part.match ? (
      <span
        key={`${keyPrefix}:${part.startOffset ?? part.text}`}
        className={part.active ? "chat-find-match chat-find-match-active" : "chat-find-match"}
        data-chat-find-match={part.active ? "active" : "true"}
        data-chat-find-start={part.startOffset}
      >
        {part.text}
      </span>
    ) : (
      part.text
    ),
  );
}

function renderUserMessageInlineText(
  text: string,
  keyPrefix: string,
  resolvedTheme: "light" | "dark",
  mentionReferences: ReadonlyArray<ProviderMentionReference> = [],
  findQuery?: string,
  findActiveRange: { startOffset: number; endOffset: number } | null = null,
): ReactNode[] {
  let sourceOffset = 0;
  return splitPromptIntoDisplaySegments(text, mentionReferences).flatMap((segment, index) => {
    const key = `${keyPrefix}:${index}`;
    if (segment.type === "text") {
      const content =
        segment.text.length > 0
          ? [
              <span key={`${key}:text`}>
                {renderFindWrappedText(
                  segment.text,
                  `${key}:find`,
                  findQuery,
                  findActiveRange,
                  sourceOffset,
                )}
              </span>,
            ]
          : [];
      sourceOffset += segment.text.length;
      return content;
    }
    if (segment.type === "skill") {
      const chip = <InlineSkillChip skillName={segment.name} />;
      const highlighted =
        findQuery && collectCaseInsensitiveSubstringRanges(segment.name, findQuery).length > 0 ? (
          <span
            key={`${key}:skill`}
            className="chat-find-match"
            data-chat-find-match="true"
            data-chat-find-start={sourceOffset}
          >
            {chip}
          </span>
        ) : (
          <span key={`${key}:skill`}>{chip}</span>
        );
      sourceOffset += segment.name.length;
      return [highlighted];
    }
    if (segment.type === "mention") {
      return [
        <InlineMentionChip
          key={`${key}:mention`}
          path={segment.path}
          theme={resolvedTheme}
          mentionReferences={mentionReferences}
          {...(segment.kind ? { kind: segment.kind } : {})}
        />,
      ];
    }
    if (segment.type === "agent-mention") {
      return [<InlineAgentChip key={`${key}:agent`} alias={segment.alias} color={segment.color} />];
    }
    if (segment.type === "link") {
      return [<InlineLinkChip key={`${key}:link`} url={segment.url} interactive />];
    }
    if (segment.type === "slash-command") {
      return [<InlineSlashCommandChip key={`${key}:command`} command={segment.command} />];
    }
    return [];
  });
}

function hasOnlyInlineSkillChips(
  text: string,
  mentionReferences: ReadonlyArray<ProviderMentionReference> = [],
): boolean {
  const segments = splitPromptIntoDisplaySegments(text, mentionReferences);
  let skillCount = 0;

  for (const segment of segments) {
    if (segment.type === "skill") {
      skillCount += 1;
      continue;
    }
    if (segment.type === "text" && segment.text.trim().length === 0) {
      continue;
    }
    return false;
  }

  return skillCount > 0;
}

const UserMessageEditForm = memo(function UserMessageEditForm(props: {
  initialValue: string;
  disabled: boolean;
  allowEmpty: boolean;
  chatTypographyStyle: CSSProperties;
  borderClassName: string;
  onCancel: () => void;
  onSubmit: (value: string) => void;
}) {
  const { t } = useTranslation();

  const textareaRef = useRef<HTMLTextAreaElement>(null);
  const [draft, setDraft] = useState(props.initialValue);
  const canSubmit = canSubmitUserMessageEdit({
    draft,
    allowEmpty: props.allowEmpty,
    disabled: props.disabled,
  });

  useEffect(() => {
    const textarea = textareaRef.current;
    if (!textarea) {
      return;
    }
    textarea.focus();
    textarea.setSelectionRange(textarea.value.length, textarea.value.length);
  }, []);

  useEffect(() => {
    const textarea = textareaRef.current;
    if (!textarea) {
      return;
    }
    textarea.style.height = "auto";
    textarea.style.height = `${textarea.scrollHeight}px`;
  }, [draft]);

  const handleKeyDown = (event: KeyboardEvent<HTMLTextAreaElement>) => {
    if (event.key === "Escape") {
      event.preventDefault();
      props.onCancel();
      return;
    }
    if (event.key === "Enter" && (event.metaKey || event.ctrlKey)) {
      event.preventDefault();
      if (canSubmit) {
        props.onSubmit(draft);
      }
    }
  };

  return (
    <form
      className={cn(
        "w-full",
        USER_MESSAGE_BUBBLE_BACKGROUND_CLASS_NAME,
        USER_MESSAGE_BUBBLE_MULTILINE_RADIUS_CLASS_NAME,
        props.borderClassName,
        USER_MESSAGE_BUBBLE_SHELL_CHROME_CLASS_NAME,
      )}
      onSubmit={(event) => {
        event.preventDefault();
        if (canSubmit) {
          props.onSubmit(draft);
        }
      }}
    >
      <textarea
        ref={textareaRef}
        value={draft}
        disabled={props.disabled}
        rows={1}
        aria-label={t("chat:timeline_editMessage")}
        className="max-h-60 min-h-0 w-full resize-none overflow-y-auto border-0 bg-transparent p-0 font-system-ui text-foreground outline-none placeholder:text-[var(--color-text-foreground-tertiary)] disabled:opacity-70"
        style={props.chatTypographyStyle}
        onChange={(event) => setDraft(event.target.value)}
        onKeyDown={handleKeyDown}
      />
      <div className="mt-2 flex justify-end gap-2">
        <Button
          type="button"
          size="xs"
          variant="outline"
          className="rounded-full px-2.5"
          style={props.chatTypographyStyle}
          disabled={props.disabled}
          onClick={props.onCancel}
        >
          {t("common:form_cancel")}
        </Button>
        <Button
          type="submit"
          size="xs"
          className="rounded-full px-2.5"
          style={props.chatTypographyStyle}
          disabled={!canSubmit}
        >
          {t("chat:send")}
        </Button>
      </div>
    </form>
  );
});

const UserMessageBody = memo(function UserMessageBody(props: {
  text: string;
  mentionReferences: ReadonlyArray<ProviderMentionReference>;
  terminalContexts: ParsedTerminalContextEntry[];
  chatTypographyStyle: CSSProperties;
  resolvedTheme: "light" | "dark";
  markdownCwd: string | undefined;
  findQuery?: string;
  findActiveRange?: { startOffset: number; endOffset: number } | null;
}) {
  if (props.terminalContexts.length > 0) {
    const markdownText = resolveUserMessageMarkdownText(props.text, props.terminalContexts);
    if (markdownText.length === 0) {
      return null;
    }
    return (
      <ChatMarkdown
        text={markdownText}
        cwd={props.markdownCwd}
        directionMode="auto-blocks"
        variant="user"
        mentionReferences={props.mentionReferences}
        terminalContexts={props.terminalContexts}
        className="font-system-ui wrap-break-word"
        style={props.chatTypographyStyle}
        findQuery={props.findQuery}
        findActiveRange={props.findActiveRange}
      />
    );
  }

  if (props.text.length === 0) {
    return null;
  }

  if (
    props.terminalContexts.length === 0 &&
    hasOnlyInlineSkillChips(props.text, props.mentionReferences)
  ) {
    return (
      <div
        className="flex max-w-full min-w-0 items-center leading-none text-foreground [&>span]:translate-y-0"
        style={props.chatTypographyStyle}
      >
        {renderUserMessageInlineText(
          props.text,
          "user-message-inline-chip-only",
          props.resolvedTheme,
          props.mentionReferences,
          props.findQuery,
          props.findActiveRange ?? null,
        )}
      </div>
    );
  }

  return (
    <ChatMarkdown
      variant="user"
      text={props.text}
      cwd={props.markdownCwd}
      directionMode="auto-blocks"
      isStreaming={false}
      mentionReferences={props.mentionReferences}
      className="font-system-ui"
      style={props.chatTypographyStyle}
      findQuery={props.findQuery}
      findActiveRange={props.findActiveRange}
    />
  );
});

export const MessagesTimelineUserMessageRow = memo(function MessagesTimelineUserMessageRow({
  row,
  context,
}: {
  row: MessageTimelineRow;
  context: MessagesTimelineRowRenderContext;
}) {
  const { t, formatLocale } = useTranslation();
  const {
    cancelUserMessageEdit,
    chatMessageFooterStyle,
    chatTypographyStyle,
    conversationOnly,
    crossTaskOrigin,
    editingUserMessageId,
    expandedUserMessagesById,
    findHighlight,
    firstUserMessageId,
    hubWorkItemsByMessageId,
    ignoreTimelineImageLoad,
    isRevertingCheckpoint,
    isWorking,
    latestEditableUserMessageId,
    markdownCwd,
    matesSourceMate,
    normalizedChatFontSizePx,
    onEditUserMessage,
    onImageExpand,
    onOpenThread,
    onRevertUserMessage,
    resolvedTheme,
    scrollTailExpansionToEnd,
    startUserMessageEdit,
    subagentThread,
    submitUserMessageEdit,
    submittingEditedUserMessageId,
    tailContentRowId,
    threadId,
    timestampFormat,
    toggleUserMessageExpanded,
    userMessageBubbleBorderClass,
    userMessageTypographyStyle,
  } = context;

  const nonCompletedTurnHeader =
    row.turnHeader && row.turnHeader.outcome !== "completed" && !conversationOnly ? (
      <div className="pt-2">
        <TurnHeaderLine
          kind="settled"
          header={row.turnHeader}
          fontSize={chatTypographyStyle.fontSize}
        />
      </div>
    ) : null;

  if (row.message.id.startsWith(MATE_DELEGATION_MESSAGE_PREFIX)) {
    return (
      <>
        <Suspense fallback={null}>
          <LazyMatesMessageFromRow messageId={row.message.id} />
        </Suspense>
        {nonCompletedTurnHeader}
      </>
    );
  }

  const userImages = (row.message.attachments ?? []).filter(
    (
      attachment,
    ): attachment is Extract<
      NonNullable<TimelineMessage["attachments"]>[number],
      { type: "image" }
    > => attachment.type === "image",
  );
  const assistantSelections = (row.message.attachments ?? []).filter(
    (
      attachment,
    ): attachment is Extract<
      NonNullable<TimelineMessage["attachments"]>[number],
      { type: "assistant-selection" }
    > => attachment.type === "assistant-selection",
  );
  const userFiles = (row.message.attachments ?? []).filter(
    (
      attachment,
    ): attachment is Extract<
      NonNullable<TimelineMessage["attachments"]>[number],
      { type: "file" }
    > => attachment.type === "file",
  );
  const displayedUserMessage = deriveDisplayedUserMessageState(row.message.text, {
    hideImageOnlyBootstrapPrompt:
      userImages.length > 0 || userFiles.length > 0 || assistantSelections.length > 0,
    messageId: row.message.id,
  });
  const renderedAssistantSelections =
    assistantSelections.length > 0
      ? assistantSelections
      : displayedUserMessage.assistantSelections.map((selection, index) => ({
          type: "assistant-selection" as const,
          id: `fallback-selection-${row.message.id}-${index}`,
          assistantMessageId: selection.assistantMessageId,
          text: selection.text,
        }));
  const terminalContexts = displayedUserMessage.contexts;
  const renderedFileComments = displayedUserMessage.fileComments;
  const renderedPastedTexts = displayedUserMessage.pastedTexts;
  const renderedPullRequestContexts = displayedUserMessage.pullRequestContexts;
  const renderedBrowserAnnotations = displayedUserMessage.browserAnnotations;
  const userMessageText = displayedUserMessage.visibleText;
  const messageWorkItems = hubWorkItemsByMessageId?.get(row.message.id);
  const userMessageExpanded = expandedUserMessagesById[row.message.id] ?? false;
  const showUserText = userMessageText.trim().length > 0 || terminalContexts.length > 0;
  const canRevertAgentWork = typeof row.revertTurnCount === "number";
  const isEditingThisMessage = editingUserMessageId === row.message.id;
  const isSubmittingThisEdit = submittingEditedUserMessageId === row.message.id;
  const showEditUserMessage =
    Boolean(onEditUserMessage) &&
    row.message.id === latestEditableUserMessageId &&
    (displayedUserMessage.copyText.trim().length > 0 || renderedBrowserAnnotations.length > 0);
  const hasLeadingMedia = hasLeadingUserMedia({
    imageCount: userImages.length,
    fileCount: userFiles.length,
    assistantSelectionCount: renderedAssistantSelections.length,
    browserAnnotationCount: renderedBrowserAnnotations.length,
    fileCommentCount: renderedFileComments.length,
    pastedTextCount: renderedPastedTexts.length,
    pullRequestContextCount: renderedPullRequestContexts.length,
  });
  const isTailContentRow = row.id === tailContentRowId;
  const showCrossTaskOrigin = crossTaskOrigin !== null && row.message.id === firstUserMessageId;
  const matesHubBrief =
    showCrossTaskOrigin && matesSourceMate ? hubWorkBriefFromPrompt(row.message.text) : null;

  if (matesSourceMate && matesHubBrief !== null) {
    return (
      <>
        <Suspense fallback={null}>
          <LazyMatesHubBriefRow
            mate={matesSourceMate}
            brief={matesHubBrief}
            sentAt={row.message.createdAt}
            threadId={threadId ? ThreadId.makeUnsafe(threadId) : null}
          />
        </Suspense>
        {nonCompletedTurnHeader}
      </>
    );
  }
  if (subagentThread && row.message.dispatchOrigin === "agent") {
    return (
      <>
        <SubagentBriefCard
          parentTitle={subagentThread.parentTitle}
          text={userMessageText}
          timestamp={formatDayAwareTimestamp(
            row.message.createdAt,
            timestampFormat,
            undefined,
            formatLocale,
          )}
          markdownCwd={markdownCwd}
          textStyle={chatTypographyStyle}
        />
        {nonCompletedTurnHeader}
      </>
    );
  }

  return (
    <>
      <div className="flex w-full flex-col gap-3">
        {showCrossTaskOrigin ? (
          <CrossTaskOriginLabel
            origin={crossTaskOrigin}
            {...(onOpenThread ? { onOpenSourceThread: onOpenThread } : {})}
          />
        ) : null}
        <div className="flex w-full justify-end">
          <div
            className={cn(
              "group flex flex-col items-end gap-px",
              isEditingThisMessage ? "w-full max-w-full" : "max-w-[80%]",
            )}
          >
            {showCrossTaskOrigin ? null : (
              <UserDispatchModeChip
                dispatchMode={row.message.dispatchMode}
                dispatchOrigin={row.message.dispatchOrigin}
                hasLeadingMedia={hasLeadingMedia}
              />
            )}
            {renderedAssistantSelections.length > 0 && (
              <div className="mb-1 flex max-w-[240px] flex-wrap justify-end gap-1.5 self-end">
                <AssistantSelectionsSummaryChip selections={renderedAssistantSelections} />
              </div>
            )}
            {renderedBrowserAnnotations.length > 0 && (
              <div className="mb-1 flex w-full max-w-[28rem] justify-end self-end">
                <BrowserAnnotationStrip
                  annotations={renderedBrowserAnnotations}
                  className="justify-end"
                />
              </div>
            )}
            {renderedFileComments.length > 0 && (
              <div className="mb-1 flex max-w-[240px] flex-wrap justify-end gap-1.5 self-end">
                <FileCommentsSummaryChip comments={renderedFileComments} />
              </div>
            )}
            {renderedPastedTexts.length > 0 && (
              <div className="mb-1 flex max-w-full flex-col items-end gap-1.5 self-end">
                {renderedPastedTexts.map((pasted) => (
                  <UserMessagePastedTextCard
                    key={pasted.index}
                    text={pasted.text}
                    metrics={{ lineCount: pasted.lineCount, charCount: pasted.charCount }}
                  />
                ))}
              </div>
            )}
            {renderedPullRequestContexts.length > 0 && (
              <div className="mb-1 flex max-w-full flex-col items-end gap-1.5 self-end">
                {renderedPullRequestContexts.map((pullRequestContext) => (
                  <UserMessagePullRequestContextCard
                    key={pullRequestContext.index}
                    scope={pullRequestContext.scope}
                    itemKind={pullRequestContext.itemKind}
                    title={pullRequestContext.title}
                    subtitle={pullRequestContext.subtitle}
                    text={pullRequestContext.text}
                  />
                ))}
              </div>
            )}
            {userFiles.length > 0 && (
              <div className="mb-1 flex max-w-[280px] flex-wrap justify-end gap-1.5 self-end">
                {userFiles.map((file) => (
                  <FileAttachmentChip key={file.id} file={file} />
                ))}
              </div>
            )}
            {userImages.length > 0 && (
              <div
                className={cn(
                  "flex max-w-[240px] flex-wrap justify-end gap-2 self-end",
                  showUserText && "mb-1",
                )}
              >
                {userImages.map((image) => (
                  <UserImageAttachmentThumbnail
                    key={image.id}
                    image={image}
                    userImages={userImages}
                    onImageExpand={onImageExpand}
                    onTimelineImageLoad={
                      isTailContentRow ? scrollTailExpansionToEnd : ignoreTimelineImageLoad
                    }
                    resolvedTheme={resolvedTheme}
                  />
                ))}
              </div>
            )}
            {isEditingThisMessage ? (
              <UserMessageEditForm
                key={row.message.id}
                initialValue={displayedUserMessage.copyText}
                disabled={isSubmittingThisEdit || isRevertingCheckpoint}
                allowEmpty={renderedBrowserAnnotations.length > 0}
                chatTypographyStyle={userMessageTypographyStyle}
                borderClassName={userMessageBubbleBorderClass}
                onCancel={cancelUserMessageEdit}
                onSubmit={(text) =>
                  void submitUserMessageEdit(
                    row.message.id,
                    text,
                    renderedBrowserAnnotations.length > 0,
                  )
                }
              />
            ) : showUserText ? (
              <UserMessageCollapsibleText
                bubble={{
                  className: cn(
                    "w-max max-w-full min-w-0 self-end",
                    USER_MESSAGE_BUBBLE_BACKGROUND_CLASS_NAME,
                    userMessageBubbleBorderClass,
                    USER_MESSAGE_BUBBLE_SHELL_CHROME_CLASS_NAME,
                  ),
                  findDocumentId: row.message.id,
                }}
                text={userMessageText}
                expanded={userMessageExpanded}
                lineHeightPx={getChatTranscriptUserMessageLineHeightPx(normalizedChatFontSizePx)}
                toggleStyle={{ fontSize: `${normalizedChatFontSizePx}px` }}
                onToggle={() => toggleUserMessageExpanded(row.message.id)}
              >
                <UserMessageBody
                  text={userMessageText}
                  mentionReferences={row.message.mentions ?? []}
                  terminalContexts={terminalContexts}
                  chatTypographyStyle={userMessageTypographyStyle}
                  resolvedTheme={resolvedTheme}
                  markdownCwd={markdownCwd}
                  {...threadFindMarkdownProps(findHighlight, row.message.id)}
                />
              </UserMessageCollapsibleText>
            ) : null}
            {!isEditingThisMessage && (
              <div
                className="flex items-center justify-end gap-2 pr-0.5 font-system-ui font-normal text-[var(--color-text-foreground-tertiary)]"
                style={chatMessageFooterStyle}
              >
                <p className={cn("tabular-nums", MESSAGE_HOVER_REVEAL_CLASS_NAME)}>
                  {formatDayAwareTimestamp(
                    row.message.createdAt,
                    timestampFormat,
                    undefined,
                    formatLocale,
                  )}
                </p>
                <div className="flex items-center gap-2">
                  {displayedUserMessage.copyText && (
                    <MessageCopyButton
                      text={displayedUserMessage.copyText}
                      className={MESSAGE_HOVER_REVEAL_CLASS_NAME}
                    />
                  )}
                  {showEditUserMessage && (
                    <MessageActionButton
                      label={t("chat:timeline_editMessage")}
                      tooltip={t("chat:timeline_editAndResend")}
                      disabled={isRevertingCheckpoint}
                      className={cn(
                        MESSAGE_HOVER_REVEAL_CLASS_NAME,
                        "disabled:text-[var(--color-text-foreground-tertiary)]",
                      )}
                      onClick={() => startUserMessageEdit(row.message.id)}
                    >
                      <PencilIcon className={MESSAGE_ACTION_ICON_CLASS_NAME} />
                    </MessageActionButton>
                  )}
                  {canRevertAgentWork ? (
                    <MessageActionButton
                      label={t("chat:timeline_revertToThisMessage")}
                      tooltip={t("chat:timeline_revertToThisMessage")}
                      disabled={isRevertingCheckpoint || isWorking}
                      className={cn(
                        MESSAGE_HOVER_REVEAL_CLASS_NAME,
                        "disabled:text-[var(--color-text-foreground-tertiary)]",
                      )}
                      onClick={() => onRevertUserMessage(row.message.id)}
                    >
                      <Undo2Icon className={MESSAGE_ACTION_ICON_CLASS_NAME} />
                    </MessageActionButton>
                  ) : null}
                </div>
              </div>
            )}
          </div>
        </div>
        {messageWorkItems?.length ? (
          <HubWorkItemCards items={messageWorkItems} onOpenThread={onOpenThread} />
        ) : null}
      </div>
      {nonCompletedTurnHeader}
    </>
  );
});
