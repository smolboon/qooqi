import { describe, expect, it } from "vitest";

import {
  immediateLineageParentIds,
  isCoordinatorReadPrincipal,
  isThreadWithinCallerReadScope,
  type ThreadReadScopeNode,
} from "./threadReadScope.ts";
import { ProjectId, ThreadId } from "@qooqi/contracts";

function node(
  id: string,
  projectId: string,
  overrides: Partial<ThreadReadScopeNode> = {},
): ThreadReadScopeNode {
  return {
    id,
    projectId,
    parentThreadId: null,
    sourceThreadId: null,
    forkSourceThreadId: null,
    sidechatSourceThreadId: null,
    ...overrides,
  };
}

describe("threadReadScope", () => {
  it("allows self, same-project, ancestor, descendant, and direct sibling threads", () => {
    const root = node("t-root", "proj-hub");
    const childA = node("t-child-a", "proj-a", { sourceThreadId: "t-root" });
    const childB = node("t-child-b", "proj-b", { sourceThreadId: "t-root" });
    const grandchildA = node("t-grandchild-a", "proj-c", { parentThreadId: "t-child-a" });
    const sameProjectPeer = node("t-peer-a", "proj-a");
    const unrelatedOther = node("t-unrelated", "proj-secret");
    const cousin = node("t-cousin", "proj-d", { sourceThreadId: "t-child-b" });

    const byId = new Map(
      [root, childA, childB, grandchildA, sameProjectPeer, unrelatedOther, cousin].map((t) => [
        t.id,
        t,
      ]),
    );

    expect(isThreadWithinCallerReadScope(childA, childA, byId)).toBe(true);
    expect(isThreadWithinCallerReadScope(childA, sameProjectPeer, byId)).toBe(true);
    expect(isThreadWithinCallerReadScope(childA, root, byId)).toBe(true);
    expect(isThreadWithinCallerReadScope(childA, grandchildA, byId)).toBe(true);
    expect(isThreadWithinCallerReadScope(grandchildA, root, byId)).toBe(true);
    expect(isThreadWithinCallerReadScope(root, grandchildA, byId)).toBe(true);
    expect(isThreadWithinCallerReadScope(childA, childB, byId)).toBe(true);

    // Unrelated cross-project threads and non-direct cousins are denied.
    expect(isThreadWithinCallerReadScope(childA, unrelatedOther, byId)).toBe(false);
    expect(isThreadWithinCallerReadScope(childA, cousin, byId)).toBe(false);
    expect(isThreadWithinCallerReadScope(sameProjectPeer, childB, byId)).toBe(false);
  });

  it("handles cyclic parent links safely without infinite loops", () => {
    const a = node("t-a", "proj-1", { parentThreadId: "t-b" });
    const b = node("t-b", "proj-2", { parentThreadId: "t-a" });
    const c = node("t-c", "proj-3");
    const byId = new Map([a, b, c].map((t) => [t.id, t]));

    expect(isThreadWithinCallerReadScope(a, b, byId)).toBe(true);
    expect(isThreadWithinCallerReadScope(a, c, byId)).toBe(false);
    expect(immediateLineageParentIds(node("self", "p", { parentThreadId: "self" }))).toEqual([]);
  });

  it("grants cross-project visibility only to coordinator principals", () => {
    const projectId = ProjectId.makeUnsafe("proj-1");
    const threadId = ThreadId.makeUnsafe("thread-1");
    expect(isCoordinatorReadPrincipal({ kind: "coordinator", projectId, threadId })).toBe(true);
    expect(isCoordinatorReadPrincipal({ kind: "worker", projectId, threadId, taskId: null })).toBe(
      false,
    );
    expect(isCoordinatorReadPrincipal({ kind: "group-member", projectId, threadId })).toBe(false);
    expect(isCoordinatorReadPrincipal({ kind: "unmanaged", projectId, threadId })).toBe(false);
    expect(isCoordinatorReadPrincipal({ kind: "user" })).toBe(false);
  });
});
