import { lazy } from "react";

export const LazyReleaseHistoryDialog = lazy(() => import("./ReleaseHistoryDialog"));

const loadRailAutomationsPanel = () => import("./RailAutomationsPanel");
const loadGroupSettingsDialog = () => import("./chat/group/GroupSettingsDialog");
const loadEditProjectDialog = () => import("./EditProjectDialog");
const loadRelocateProjectDialog = () => import("./RelocateProjectDialog");
const loadSnoozeUntilDialog = () => import("./SnoozeUntilDialog");

export const LazyRailAutomationsPanel = lazy(() =>
  loadRailAutomationsPanel().then((module) => ({ default: module.RailAutomationsPanel })),
);
export const LazyGroupSettingsDialog = lazy(() =>
  loadGroupSettingsDialog().then((module) => ({ default: module.GroupSettingsDialog })),
);
export const LazyEditProjectDialog = lazy(() =>
  loadEditProjectDialog().then((module) => ({ default: module.EditProjectDialog })),
);
export const LazyRelocateProjectDialog = lazy(() =>
  loadRelocateProjectDialog().then((module) => ({ default: module.RelocateProjectDialog })),
);
export const LazySnoozeUntilDialog = lazy(() =>
  loadSnoozeUntilDialog().then((module) => ({ default: module.SnoozeUntilDialog })),
);

export function warmSidebarChunks(): void {
  for (const load of [
    loadRailAutomationsPanel,
    loadGroupSettingsDialog,
    loadEditProjectDialog,
    loadRelocateProjectDialog,
    loadSnoozeUntilDialog,
  ]) {
    void load().catch(() => undefined);
  }
}

export const DebugFeatureFlagsMenu = import.meta.env.DEV
  ? lazy(() =>
      import("./DebugFeatureFlagsMenu").then((module) => ({
        default: module.DebugFeatureFlagsMenu,
      })),
    )
  : null;
