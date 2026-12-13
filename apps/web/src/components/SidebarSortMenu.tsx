// FILE: SidebarSortMenu.tsx
// Purpose: Chat sort menu shared by the thread list and the groups surface.
// Exports: ChatSortMenu, ThreadSortMenuItems, ThreadSortMenuProps

import type { SidebarThreadSortOrder } from "../appSettings";
import { createCentralIconComponent } from "~/lib/central-icons";
import { useTranslation } from "~/i18n";

import { ComposerPickerMenuPopup } from "./chat/ComposerPickerMenuPopup";
import { SidebarIconButton } from "./SidebarIconButton";
import {
  Menu,
  MenuCheckboxItem,
  MenuGroup,
  MenuRadioGroup,
  MenuRadioItem,
  MenuTrigger,
} from "./ui/menu";

const SortFilterIcon = createCentralIconComponent("filter-2");

const SIDEBAR_THREAD_SORT_LABELS: Record<SidebarThreadSortOrder, string> = {
  updated_at: "Last user message",
  created_at: "Created at",
};

export type ThreadSortMenuProps = {
  threadSortOrder: SidebarThreadSortOrder;
  onThreadSortOrderChange: (sortOrder: SidebarThreadSortOrder) => void;
  threadAttentionFirst: boolean;
  onThreadAttentionFirstChange: (attentionFirst: boolean) => void;
};

export function ThreadSortMenuItems({
  threadSortOrder,
  onThreadSortOrderChange,
  threadAttentionFirst,
  onThreadAttentionFirstChange,
}: ThreadSortMenuProps) {
  const { t } = useTranslation();

  return (
    <>
      <MenuRadioGroup
        value={threadSortOrder}
        onValueChange={(value) => {
          onThreadSortOrderChange(value as SidebarThreadSortOrder);
        }}
      >
        {(
          Object.entries(SIDEBAR_THREAD_SORT_LABELS) as Array<[SidebarThreadSortOrder, string]>
        ).map(([value, label]) => (
          <MenuRadioItem key={value} value={value} className="min-h-7 py-1 sm:text-ui leading-snug">
            {label}
          </MenuRadioItem>
        ))}
      </MenuRadioGroup>
      {/* "Created at" is a plain creation-time list, so the toggle only applies to activity order. */}
      <MenuCheckboxItem
        variant="switch"
        checked={threadAttentionFirst}
        disabled={threadSortOrder === "created_at"}
        onCheckedChange={(checked) => {
          onThreadAttentionFirstChange(checked === true);
        }}
        className="min-h-7 py-1 sm:text-ui leading-snug"
      >
        {t("workspace:workingAndUnreadOnTop")}
      </MenuCheckboxItem>
    </>
  );
}

export function ChatSortMenu(props: ThreadSortMenuProps) {
  const { t } = useTranslation();

  return (
    <Menu>
      <SidebarIconButton
        render={<MenuTrigger />}
        icon={SortFilterIcon}
        label={t("workspace:sort_sortChats")}
        tooltip={t("workspace:sort_sortChats")}
        tooltipSide="top"
      />
      <ComposerPickerMenuPopup align="end" side="bottom" className="min-w-44">
        <MenuGroup>
          <div className="px-2 py-1 sm:text-ui leading-snug font-medium text-muted-foreground">
            {t("workspace:sort_sortChats")}
          </div>
          <ThreadSortMenuItems {...props} />
        </MenuGroup>
      </ComposerPickerMenuPopup>
    </Menu>
  );
}
