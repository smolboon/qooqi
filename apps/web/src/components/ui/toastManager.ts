// FILE: toastManager.ts
// Purpose: Toast manager singletons, kept out of the toast view so clipboard
//          helpers can report a toast without importing that view.
// Exports: toastManager, anchoredToastManager, ThreadToastData, ThreadUndoToastDetails

import { Toast } from "@base-ui/react/toast";
import type { ThreadId } from "@qooqi/contracts";
import type { ComponentProps } from "react";

import { Button } from "./button";
import type { ToastCopyItem } from "./toast.logic";

export type ThreadToastData = {
  allowCrossThreadVisibility?: boolean;
  compactContextual?: boolean;
  copyItems?: ReadonlyArray<ToastCopyItem>;
  copyText?: string;
  diagnosticId?: string;
  onClose?: () => void;
  secondaryActionProps?: ComponentProps<typeof Button>;
  threadId?: ThreadId | null;
  tooltipStyle?: boolean;
  dismissAfterVisibleMs?: number;
  /** Compact Undo toast for chat actions. Archive links to Settings; Done and snooze pass a message. */
  archiveUndo?: {
    onUndo: () => boolean | Promise<boolean>;
    onViewArchived?: () => void | Promise<void>;
    onNoUndo?: () => void;
    message?: string;
  };
};

export type ThreadUndoToastDetails = NonNullable<ThreadToastData["archiveUndo"]>;

export const toastManager = Toast.createToastManager<ThreadToastData>();
export const anchoredToastManager = Toast.createToastManager<ThreadToastData>();
