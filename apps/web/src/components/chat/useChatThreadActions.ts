import type { ProjectId, ThreadId } from "@qooqi/contracts";
import type { useNavigate } from "@tanstack/react-router";
import { useCallback } from "react";
import { useHandleNewChat } from "../../hooks/useHandleNewChat";
import { useHandleNewThread } from "../../hooks/useHandleNewThread";
import type { useTranslation } from "~/i18n";
import { reconcileDeletedThreadFromClient } from "../../lib/deletedThreadClientReconciliation";
import { newCommandId } from "~/lib/utils";
import { readNativeApi } from "~/nativeApi";
import { useComposerDraftStore } from "../../composerDraftStore";
import {
  resolveSplitViewFocusedThreadId,
  useSplitViewStore,
  type SplitView,
} from "../../splitViewStore";
import { useStore } from "../../store";
import { useTerminalStateStore } from "../../terminalStateStore";
import { toastManager } from "../ui/toast";

// V8 shares a render's closure context, so memoized command handlers in ChatView can pin prior transcripts across switches.
export function useChatThreadActions(
  activeSplitView: SplitView | null,
  projectId: ProjectId | null,
  navigate: ReturnType<typeof useNavigate>,
  t: ReturnType<typeof useTranslation>["t"],
) {
  const { handleNewThread } = useHandleNewThread();
  const { handleNewChat } = useHandleNewChat();
  const removeThreadFromSplitViews = useSplitViewStore((store) => store.removeThreadFromSplitViews);
  const deletePlaceholderTerminalThread = useCallback(
    async (terminalThreadId: ThreadId) => {
      const api = readNativeApi();
      if (!api) return;
      // Body in a nested function: React Compiler's BuildHIR cannot lower value blocks (?., ??, ternary) directly inside a `try` and bails out.
      const deleteEmptyTerminalThread = async () => {
        await api.orchestration.dispatchCommand({
          type: "thread.delete",
          commandId: newCommandId(),
          threadId: terminalThreadId,
        });
        void reconcileDeletedThreadFromClient({
          threadId: terminalThreadId,
          removeDeletedThreadFromClientState:
            useStore.getState().removeDeletedThreadFromClientState,
        });
        useComposerDraftStore.getState().clearDraftThread(terminalThreadId);
        useTerminalStateStore.getState().clearTerminalState(terminalThreadId);
        removeThreadFromSplitViews(terminalThreadId);
        if (activeSplitView) {
          const nextSplitView = useSplitViewStore.getState().splitViewsById[activeSplitView.id];
          const nextThreadId = nextSplitView
            ? resolveSplitViewFocusedThreadId(nextSplitView)
            : null;
          if (nextSplitView && nextThreadId) {
            await navigate({
              to: "/$threadId",
              params: { threadId: nextThreadId },
              replace: true,
              search: () => ({ splitViewId: nextSplitView.id }),
            });
            return;
          }
        }
        await handleNewChat();
      };

      try {
        await deleteEmptyTerminalThread();
      } catch (error) {
        console.error("Failed to delete empty terminal thread after closing its last terminal", {
          threadId: terminalThreadId,
          error,
        });
      }
    },
    [activeSplitView, handleNewChat, navigate, removeThreadFromSplitViews],
  );
  const handleClearConversation = useCallback(async () => {
    if (!projectId) {
      toastManager.add({
        type: "warning",
        title: t("chat:clearIsUnavailable"),
        description: t("chat:openAProjectBeforeStartingAFreshThread"),
      });
      return;
    }
    await handleNewThread(projectId, { entryPoint: "chat" });
  }, [projectId, handleNewThread, t]);
  return { deletePlaceholderTerminalThread, handleClearConversation, handleNewThread };
}
