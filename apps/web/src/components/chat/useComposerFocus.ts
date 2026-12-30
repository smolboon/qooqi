import { useCallback, useRef } from "react";
import { canApplyComposerFocus } from "../ChatView.logic";
import type { ChatComposerDraftController } from "./useChatComposerDraft";

// V8 shares a render scope across callbacks. Keeping focus callbacks here prevents them from chaining old ChatView transcripts.
export function useComposerFocus(
  composerEditorRef: ChatComposerDraftController["composerEditorRef"],
  isComposerEditorDisabled: boolean,
) {
  const pendingComposerFocusRef = useRef(false);
  const resolveComposerFocusTarget = useCallback(() => {
    const focused = document.activeElement;
    if (
      focused instanceof HTMLElement &&
      focused.closest('[role="menu"], [role="listbox"], [role="dialog"], [aria-expanded="true"]')
    ) {
      return "owned-elsewhere" as const;
    }
    // Never ask the renderer to focus while another app owns the desktop; on macOS that can activate Qooqi and switch Spaces.
    const editor = composerEditorRef.current;
    if (
      !editor ||
      !canApplyComposerFocus({
        windowHasFocus: document.hasFocus(),
        editorAvailable: true,
        editorDisabled: isComposerEditorDisabled,
      })
    ) {
      return null;
    }
    return editor;
  }, [composerEditorRef, isComposerEditorDisabled]);
  const focusComposer = useCallback(() => {
    const target = resolveComposerFocusTarget();
    if (target === "owned-elsewhere") {
      pendingComposerFocusRef.current = false;
      return;
    }
    if (!target) {
      pendingComposerFocusRef.current = true;
      return;
    }
    pendingComposerFocusRef.current = false;
    target.focusAtEnd();
  }, [pendingComposerFocusRef, resolveComposerFocusTarget]);
  const toggleComposerFocus = useCallback(() => {
    const editor = composerEditorRef.current;
    if (editor?.isFocused()) {
      pendingComposerFocusRef.current = false;
      editor.blur();
      return;
    }
    focusComposer();
  }, [composerEditorRef, pendingComposerFocusRef, focusComposer]);
  const scheduleComposerFocus = useCallback(() => {
    pendingComposerFocusRef.current = true;
    window.requestAnimationFrame(() => {
      focusComposer();
    });
  }, [pendingComposerFocusRef, focusComposer]);
  return {
    pendingComposerFocusRef,
    resolveComposerFocusTarget,
    focusComposer,
    toggleComposerFocus,
    scheduleComposerFocus,
  };
}
