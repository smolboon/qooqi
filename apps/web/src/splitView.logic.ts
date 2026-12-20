// FILE: splitView.logic.ts
// Purpose: Pure helpers for the split-view pane tree (find/replace/collapse leaves, depth caps, panel resets).
// Layer: UI state helpers
// Exports: tree traversal/mutation utilities and migration helpers consumed by the store and route surfaces

import type { ProjectId, ThreadId } from "@qooqi/contracts";
import type {
  LeafPane,
  Pane,
  PaneId,
  SplitDirection,
  SplitNode,
  SplitViewPanePanelState,
} from "./splitViewStore";

// --- pane lookup ---

export function findPaneById(root: Pane, paneId: PaneId): Pane | null {
  if (root.id === paneId) {
    return root;
  }
  if (root.kind === "leaf") {
    return null;
  }
  return findPaneById(root.first, paneId) ?? findPaneById(root.second, paneId);
}

export function findLeafPaneById(root: Pane, paneId: PaneId): LeafPane | null {
  const found = findPaneById(root, paneId);
  return found?.kind === "leaf" ? found : null;
}

export function findSplitNodeById(root: Pane, paneId: PaneId): SplitNode | null {
  const found = findPaneById(root, paneId);
  return found?.kind === "split" ? found : null;
}

// Returns the SplitNode that directly contains the pane with paneId, or null if paneId is the root.
export function findParentSplitNode(root: Pane, paneId: PaneId): SplitNode | null {
  if (root.kind === "leaf") {
    return null;
  }
  if (root.first.id === paneId || root.second.id === paneId) {
    return root;
  }
  return findParentSplitNode(root.first, paneId) ?? findParentSplitNode(root.second, paneId);
}

export function findPaneDepth(root: Pane, paneId: PaneId): number | null {
  if (root.id === paneId) {
    return 0;
  }
  if (root.kind === "leaf") {
    return null;
  }
  const firstDepth = findPaneDepth(root.first, paneId);
  if (firstDepth !== null) {
    return firstDepth + 1;
  }
  const secondDepth = findPaneDepth(root.second, paneId);
  return secondDepth === null ? null : secondDepth + 1;
}

function collectLeavesInto(pane: Pane, out: LeafPane[]): void {
  if (pane.kind === "leaf") {
    out.push(pane);
    return;
  }
  collectLeavesInto(pane.first, out);
  collectLeavesInto(pane.second, out);
}

export function collectLeaves(root: Pane): LeafPane[] {
  const leaves: LeafPane[] = [];
  collectLeavesInto(root, leaves);
  return leaves;
}

export function hasAnyLeafThread(pane: Pane): boolean {
  if (pane.kind === "leaf") {
    return pane.threadId !== null;
  }
  return hasAnyLeafThread(pane.first) || hasAnyLeafThread(pane.second);
}

export function findFirstLeafThreadId(pane: Pane): ThreadId | null {
  if (pane.kind === "leaf") {
    return pane.threadId;
  }
  return findFirstLeafThreadId(pane.first) ?? findFirstLeafThreadId(pane.second);
}

export function findLeafPaneIdByThreadId(pane: Pane, threadId: ThreadId): PaneId | null {
  if (pane.kind === "leaf") {
    return pane.threadId === threadId ? pane.id : null;
  }
  return (
    findLeafPaneIdByThreadId(pane.first, threadId) ??
    findLeafPaneIdByThreadId(pane.second, threadId)
  );
}

// --- flat layout ---

/** A pane's box as fractions (0..1) of the whole split surface. */
export interface PaneRect {
  left: number;
  top: number;
  width: number;
  height: number;
}

export interface SplitPaneLayout {
  leaves: { leaf: LeafPane; rect: PaneRect }[];
  splits: { node: SplitNode; rect: PaneRect }[];
}

// Resolves the tree into absolute boxes so the surface can render every leaf as a sibling
// keyed by its id. Rendering the tree as nested elements instead changes a leaf's parent
// whenever a pane is added, moved, or closed, which remounts the chat inside it. Leaves come
// back in tree order (the same as collectLeaves), so DOM and tab order follow the panes on
// screen and the first leaf is the leading one.
export function layoutSplitPanes(root: Pane): SplitPaneLayout {
  const layout: SplitPaneLayout = { leaves: [], splits: [] };
  const visit = (pane: Pane, rect: PaneRect) => {
    if (pane.kind === "leaf") {
      layout.leaves.push({ leaf: pane, rect });
      return;
    }
    layout.splits.push({ node: pane, rect });
    if (pane.direction === "horizontal") {
      const firstWidth = rect.width * pane.ratio;
      visit(pane.first, { ...rect, width: firstWidth });
      visit(pane.second, {
        ...rect,
        left: rect.left + firstWidth,
        width: rect.width - firstWidth,
      });
      return;
    }
    const firstHeight = rect.height * pane.ratio;
    visit(pane.first, { ...rect, height: firstHeight });
    visit(pane.second, {
      ...rect,
      top: rect.top + firstHeight,
      height: rect.height - firstHeight,
    });
  };
  visit(root, { left: 0, top: 0, width: 1, height: 1 });
  return layout;
}

// --- pane mutation (immutable) ---

// Returns a new tree where the pane with paneId is replaced. Preserves identity when nothing changes.
export function replacePaneInTree(root: Pane, paneId: PaneId, replacement: Pane): Pane {
  if (root.id === paneId) {
    return replacement;
  }
  if (root.kind === "leaf") {
    return root;
  }
  const first = replacePaneInTree(root.first, paneId, replacement);
  const second = replacePaneInTree(root.second, paneId, replacement);
  if (first === root.first && second === root.second) {
    return root;
  }
  return { ...root, first, second };
}

export interface RemoveLeafResult {
  nextRoot: Pane | null;
  removedLeafIds: PaneId[];
}

function removeLeafByThreadIdInto(
  root: Pane,
  threadId: ThreadId,
  removedLeafIds: PaneId[],
): Pane | null {
  if (root.kind === "leaf") {
    if (root.threadId === threadId) {
      removedLeafIds.push(root.id);
      return null;
    }
    return root;
  }

  const beforeCount = removedLeafIds.length;
  const firstNext = removeLeafByThreadIdInto(root.first, threadId, removedLeafIds);
  const secondNext = removeLeafByThreadIdInto(root.second, threadId, removedLeafIds);
  if (removedLeafIds.length === beforeCount) {
    return root;
  }
  if (firstNext && secondNext) {
    return { ...root, first: firstNext, second: secondNext };
  }
  return firstNext ?? secondNext ?? null;
}

// Walks the tree, removing every leaf whose threadId matches. SplitNodes whose subtree
// loses every leaf collapse to null; nodes with one surviving subtree collapse to that subtree.
export function removeLeafByThreadId(root: Pane, threadId: ThreadId): RemoveLeafResult {
  const removedLeafIds: PaneId[] = [];
  const nextRoot = removeLeafByThreadIdInto(root, threadId, removedLeafIds);
  return { nextRoot, removedLeafIds };
}

function removeLeafByPaneIdInto(root: Pane, paneId: PaneId, removedLeafIds: PaneId[]): Pane | null {
  if (root.kind === "leaf") {
    if (root.id === paneId) {
      removedLeafIds.push(root.id);
      return null;
    }
    return root;
  }

  const beforeCount = removedLeafIds.length;
  const firstNext = removeLeafByPaneIdInto(root.first, paneId, removedLeafIds);
  const secondNext =
    removedLeafIds.length === beforeCount
      ? removeLeafByPaneIdInto(root.second, paneId, removedLeafIds)
      : root.second;
  if (removedLeafIds.length === beforeCount) {
    return root;
  }
  if (firstNext && secondNext) {
    return { ...root, first: firstNext, second: secondNext };
  }
  return firstNext ?? secondNext ?? null;
}

// Removes exactly one leaf by pane id. SplitNodes whose subtree loses every leaf collapse to null;
// nodes with one surviving subtree collapse to that subtree so the remaining panes resize naturally.
export function removeLeafByPaneId(root: Pane, paneId: PaneId): RemoveLeafResult {
  const removedLeafIds: PaneId[] = [];
  const nextRoot = removeLeafByPaneIdInto(root, paneId, removedLeafIds);
  return { nextRoot, removedLeafIds };
}

// --- structural rules ---

// Returns true if a target leaf can be subdivided in the requested direction without exceeding
// the depth-cap of 2 (root SplitNode + at most one perpendicular SplitNode under each side).
// When parentDirection is null (root-level leaf), any direction is allowed.
export function canSubdivide(
  parentDirection: SplitDirection | null,
  requestedDirection: SplitDirection,
): boolean {
  if (parentDirection === null) {
    return true;
  }
  return parentDirection !== requestedDirection;
}

function findLeafSubdivideState(
  pane: Pane,
  targetPaneId: PaneId,
  depth: number,
  parentDirection: SplitDirection | null,
): { readonly depth: number; readonly parentDirection: SplitDirection | null } | null {
  if (pane.id === targetPaneId) {
    return pane.kind === "leaf" ? { depth, parentDirection } : null;
  }
  if (pane.kind === "leaf") {
    return null;
  }
  return (
    findLeafSubdivideState(pane.first, targetPaneId, depth + 1, pane.direction) ??
    findLeafSubdivideState(pane.second, targetPaneId, depth + 1, pane.direction)
  );
}

export function canSubdividePane(
  root: Pane,
  targetPaneId: PaneId,
  requestedDirection: SplitDirection,
): boolean {
  const state = findLeafSubdivideState(root, targetPaneId, 0, null);
  if (!state || state.depth >= 2) {
    return false;
  }
  return canSubdivide(state.parentDirection, requestedDirection);
}

// Returns the first leaf id encountered in DFS order; falls back to root id when there are no leaves.
export function resolveDefaultFocusLeafId(root: Pane): PaneId {
  let current: Pane = root;
  while (current.kind === "split") {
    current = current.first;
  }
  return current.id;
}

// --- legacy split-view migration ---

export interface LegacySplitViewLike {
  id: string;
  sourceThreadId: ThreadId;
  ownerProjectId: ProjectId;
  leftThreadId: ThreadId | null;
  rightThreadId: ThreadId | null;
  focusedPane: "left" | "right";
  ratio: number;
  leftPanel: SplitViewPanePanelState;
  rightPanel: SplitViewPanePanelState;
  createdAt: string;
  updatedAt: string;
}

export function isLegacySplitViewLike(value: unknown): value is LegacySplitViewLike {
  if (!value || typeof value !== "object") {
    return false;
  }
  const candidate = value as Record<string, unknown>;
  return (
    typeof candidate.id === "string" &&
    typeof candidate.sourceThreadId === "string" &&
    "leftThreadId" in candidate &&
    "rightThreadId" in candidate &&
    typeof candidate.focusedPane === "string"
  );
}
