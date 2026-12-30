import { Suspense, useState } from "react";
import {
  BookIcon,
  CircleQuestionIcon,
  CustomizeIcon,
  FeedbackIcon,
  GiftIcon,
  KeyboardIcon,
} from "~/lib/icons";
import { openExternalLink } from "~/lib/linkChips";
import { useTranslation } from "~/i18n";
import { type SidebarProjectSortOrder } from "../appSettings";
import { sortEntriesByVersionDesc, type WhatsNewEntry } from "../whatsNew/logic";
import { APP_RAIL_GLYPH_CLASS_NAME, appRailButtonClassName } from "./AppRail";
import { SidebarIconButton } from "./SidebarIconButton";
import { ThreadSortMenuItems, type ThreadSortMenuProps } from "./SidebarSortMenu";
import { SortFilterIcon } from "./SidebarThreadMeta";
import { ComposerPickerMenuPopup } from "./chat/ComposerPickerMenuPopup";
import {
  SIDEBAR_CONTEXT_MENU_ITEM_CLASS_NAME,
  SidebarContextMenuIcon,
} from "./sidebarContextMenuStyles";
import { LazyReleaseHistoryDialog } from "./sidebarLazy";
import {
  Menu,
  MenuGroup,
  MenuItem,
  MenuRadioGroup,
  MenuRadioItem,
  MenuSeparator,
  MenuTrigger,
} from "./ui/menu";

const SIDEBAR_SORT_LABELS: Record<SidebarProjectSortOrder, string> = {
  updated_at: "Last user message",
  created_at: "Created at",
  manual: "Manual",
};

export function ProjectSortMenu({
  projectSortOrder,
  onProjectSortOrderChange,
  ...threadSortMenuProps
}: ThreadSortMenuProps & {
  projectSortOrder: SidebarProjectSortOrder;
  onProjectSortOrderChange: (sortOrder: SidebarProjectSortOrder) => void;
}) {
  const { t } = useTranslation();

  return (
    <Menu>
      <SidebarIconButton
        render={<MenuTrigger />}
        icon={SortFilterIcon}
        label={t("workspace:sort_sortProjects")}
        tooltip={t("workspace:sort_sortProjects")}
        tooltipSide="right"
      />
      <ComposerPickerMenuPopup align="end" side="bottom" className="min-w-44">
        <MenuGroup>
          <div className="px-2 py-1 sm:text-ui leading-snug font-medium text-muted-foreground">
            {t("workspace:sort_sortProjects")}
          </div>
          <MenuRadioGroup
            value={projectSortOrder}
            onValueChange={(value) => {
              onProjectSortOrderChange(value as SidebarProjectSortOrder);
            }}
          >
            {(Object.entries(SIDEBAR_SORT_LABELS) as Array<[SidebarProjectSortOrder, string]>).map(
              ([value, label]) => (
                <MenuRadioItem
                  key={value}
                  value={value}
                  className="min-h-7 py-1 sm:text-ui leading-snug"
                >
                  {label}
                </MenuRadioItem>
              ),
            )}
          </MenuRadioGroup>
        </MenuGroup>
        <MenuGroup>
          <div className="px-2 pt-2 pb-1 sm:text-ui leading-snug font-medium text-muted-foreground">
            {t("workspace:sort_sortThreads")}
          </div>
          <ThreadSortMenuItems {...threadSortMenuProps} />
        </MenuGroup>
      </ComposerPickerMenuPopup>
    </Menu>
  );
}

const QOOQI_DOCS_URL = "https://qooqi.si/docs";

let cachedHelpMenuReleaseEntries: readonly WhatsNewEntry[] | null = null;
function loadHelpMenuReleaseEntries(): Promise<readonly WhatsNewEntry[]> {
  if (cachedHelpMenuReleaseEntries) return Promise.resolve(cachedHelpMenuReleaseEntries);
  return import("../whatsNew/entries").then(({ WHATS_NEW_ENTRIES }) => {
    cachedHelpMenuReleaseEntries = sortEntriesByVersionDesc(WHATS_NEW_ENTRIES).slice(0, 3);
    return cachedHelpMenuReleaseEntries;
  });
}

export interface SidebarHelpMenuProps {
  onOpenShortcuts: () => void;
  onOpenFeedback: () => void;
  onCustomizeSidebar: (() => void) | null;
  inRail?: boolean;
}

export function SidebarHelpMenu({
  onOpenShortcuts,
  onOpenFeedback,
  onCustomizeSidebar,
  inRail: inRailProp,
}: SidebarHelpMenuProps) {
  const { t } = useTranslation();

  const inRail = inRailProp ?? false;
  const [releaseEntries, setReleaseEntries] = useState<readonly WhatsNewEntry[]>(
    () => cachedHelpMenuReleaseEntries ?? [],
  );
  // openCount keys the dialog so each open remounts the accordion, whose rows capture defaultOpen at mount.
  const [releaseHistory, setReleaseHistory] = useState<{
    readonly open: boolean;
    readonly version: string | null;
    readonly openCount: number;
  }>({ open: false, version: null, openCount: 0 });

  const openReleaseHistory = (version: string | null) => {
    setReleaseHistory((prev) => ({ open: true, version, openCount: prev.openCount + 1 }));
  };

  return (
    <>
      <Menu
        onOpenChange={(open) => {
          if (open && releaseEntries.length === 0) {
            void loadHelpMenuReleaseEntries().then(setReleaseEntries);
          }
        }}
      >
        <SidebarIconButton
          render={<MenuTrigger />}
          icon={CircleQuestionIcon}
          label={t("workspace:help")}
          tooltip={t("workspace:help")}
          {...(inRail
            ? {
                tooltipSide: "right" as const,
                iconClassName: APP_RAIL_GLYPH_CLASS_NAME,
                className: appRailButtonClassName(false),
              }
            : {})}
        />
        <ComposerPickerMenuPopup
          align="end"
          side={inRail ? "right" : "top"}
          className="w-64 min-w-64"
        >
          <MenuGroup>
            <div className="px-2 py-1 sm:text-ui leading-snug font-medium text-muted-foreground">
              {t("workspace:whatSNew")}
            </div>
            {releaseEntries.map((entry) => (
              <MenuItem
                key={entry.version}
                className={SIDEBAR_CONTEXT_MENU_ITEM_CLASS_NAME}
                onClick={() => openReleaseHistory(entry.version)}
              >
                <span className="min-w-0 flex-1 truncate">
                  {entry.features[0]?.title ?? t("workspace:version", { value0: entry.version })}
                </span>
                <span className="shrink-0 text-muted-foreground tabular-nums">{entry.date}</span>
              </MenuItem>
            ))}
            <MenuItem
              className={SIDEBAR_CONTEXT_MENU_ITEM_CLASS_NAME}
              onClick={() => openReleaseHistory(null)}
            >
              <SidebarContextMenuIcon icon={GiftIcon} />
              <span>{t("workspace:fullChangelog")}</span>
            </MenuItem>
          </MenuGroup>
          <MenuSeparator />
          <MenuGroup>
            {onCustomizeSidebar ? (
              <MenuItem
                className={SIDEBAR_CONTEXT_MENU_ITEM_CLASS_NAME}
                onClick={onCustomizeSidebar}
              >
                <SidebarContextMenuIcon icon={CustomizeIcon} />
                <span>{t("workspace:customizeSidebar")}</span>
              </MenuItem>
            ) : null}
            <MenuItem className={SIDEBAR_CONTEXT_MENU_ITEM_CLASS_NAME} onClick={onOpenShortcuts}>
              <SidebarContextMenuIcon icon={KeyboardIcon} />
              <span>{t("common:advanced_keybindings")}</span>
            </MenuItem>
            <MenuItem className={SIDEBAR_CONTEXT_MENU_ITEM_CLASS_NAME} onClick={onOpenFeedback}>
              <SidebarContextMenuIcon icon={FeedbackIcon} />
              <span>{t("workspace:sendFeedback")}</span>
            </MenuItem>
            <MenuItem
              className={SIDEBAR_CONTEXT_MENU_ITEM_CLASS_NAME}
              onClick={() => openExternalLink(QOOQI_DOCS_URL)}
            >
              <SidebarContextMenuIcon icon={BookIcon} />
              <span>{t("workspace:docs")}</span>
            </MenuItem>
          </MenuGroup>
        </ComposerPickerMenuPopup>
      </Menu>
      {releaseHistory.open ? (
        <Suspense fallback={null}>
          <LazyReleaseHistoryDialog
            key={releaseHistory.openCount}
            open={releaseHistory.open}
            onOpenChange={(open) => {
              setReleaseHistory((prev) => ({ ...prev, open }));
            }}
            defaultExpandedVersion={releaseHistory.version}
          />
        </Suspense>
      ) : null}
    </>
  );
}
