// FILE: threadReadScope.ts
// Purpose: Enforces project and direct thread-lineage read/diagnose scoping for non-coordinator AgentGateway callers.
// Layer: Agent Gateway authorization
// Exports: immediateLineageParentIds, isCoordinatorReadPrincipal, isThreadWithinCallerReadScope, makeThreadReadAuthorizer

import { ThreadId, type OrchestrationThreadShell } from "@qooqi/contracts";
import { Effect, Option } from "effect";

import type { ProjectionSnapshotQueryShape } from "../orchestration/Services/ProjectionSnapshotQuery.ts";
import type { ProjectAgentPrincipal } from "../projectAgent/principal.ts";
import type { ProjectAgentServiceShape } from "../projectAgent/Services/ProjectAgentService.ts";
import { errorText, ToolInputError } from "./toolInput.ts";
import { GatewayToolError, type ToolContext } from "./toolRuntime.ts";

const MAX_LINEAGE_DEPTH = 32;

export interface ThreadReadScopeNode {
  readonly id: string;
  readonly projectId: string;
  readonly parentThreadId?: string | null | undefined;
  readonly sourceThreadId?: string | null | undefined;
  readonly forkSourceThreadId?: string | null | undefined;
  readonly sidechatSourceThreadId?: string | null | undefined;
}

/**
 * Direct parent/origin links of a thread (parent, MCP creator, fork source, or
 * sidechat source), deduplicated and never self-referential.
 */
export function immediateLineageParentIds(node: ThreadReadScopeNode): ReadonlyArray<string> {
  const result: string[] = [];
  const add = (rawId: string | null | undefined) => {
    if (
      typeof rawId === "string" &&
      rawId.length > 0 &&
      rawId !== node.id &&
      !result.includes(rawId)
    ) {
      result.push(rawId);
    }
  };
  add(node.parentThreadId);
  add(node.sourceThreadId);
  add(node.forkSourceThreadId);
  add(node.sidechatSourceThreadId);
  return result;
}

/**
 * Only threads authenticated by the server's ProjectAgentService as Hub
 * coordinators retain cross-project thread visibility. Ordinary threads,
 * group members, and Hub workers stay scoped to their project and lineage.
 */
export function isCoordinatorReadPrincipal(principal: ProjectAgentPrincipal): boolean {
  return principal.kind === "coordinator";
}

function hasIntersection(left: ReadonlyArray<string>, right: ReadonlyArray<string>): boolean {
  if (left.length === 0 || right.length === 0) return false;
  const rightSet = new Set(right);
  return left.some((id) => rightSet.has(id));
}

function collectAncestorIdsSync(
  startNode: ThreadReadScopeNode,
  threadsById: ReadonlyMap<string, ThreadReadScopeNode>,
): ReadonlySet<string> {
  const ancestors = new Set<string>();
  const frontier: Array<{ readonly node: ThreadReadScopeNode; readonly depth: number }> = [
    { node: startNode, depth: 0 },
  ];
  for (let head = 0; head < frontier.length; head += 1) {
    const current = frontier[head]!;
    if (current.depth >= MAX_LINEAGE_DEPTH) continue;
    for (const parentId of immediateLineageParentIds(current.node)) {
      if (parentId === startNode.id || ancestors.has(parentId)) continue;
      ancestors.add(parentId);
      const parentNode = threadsById.get(parentId);
      if (parentNode !== undefined) {
        frontier.push({ node: parentNode, depth: current.depth + 1 });
      }
    }
  }
  return ancestors;
}

function collectDescendantIdsSync(
  rootId: string,
  threadsById: ReadonlyMap<string, ThreadReadScopeNode>,
): ReadonlySet<string> {
  const childrenByParentId = new Map<string, string[]>();
  for (const node of threadsById.values()) {
    const parents = immediateLineageParentIds(node);
    for (let index = 0; index < parents.length; index += 1) {
      const parentId = parents[index]!;
      let children = childrenByParentId.get(parentId);
      if (!children) {
        children = [];
        childrenByParentId.set(parentId, children);
      }
      children.push(node.id);
    }
  }
  const descendants = new Set<string>();
  const frontier: Array<{ readonly id: string; readonly depth: number }> = [
    { id: rootId, depth: 0 },
  ];
  for (let head = 0; head < frontier.length; head += 1) {
    const current = frontier[head]!;
    if (current.depth >= MAX_LINEAGE_DEPTH) continue;
    const children = childrenByParentId.get(current.id);
    if (!children) continue;
    for (let index = 0; index < children.length; index += 1) {
      const childId = children[index]!;
      if (childId === rootId || descendants.has(childId)) continue;
      descendants.add(childId);
      frontier.push({ id: childId, depth: current.depth + 1 });
    }
  }
  return descendants;
}

function hasAncestorEffect(
  startNode: ThreadReadScopeNode,
  needleId: string,
  loadNode: (threadId: string) => Effect.Effect<ThreadReadScopeNode | undefined, never>,
): Effect.Effect<boolean, never> {
  return Effect.gen(function* () {
    const visited = new Set<string>([startNode.id]);
    const frontier: Array<{ readonly node: ThreadReadScopeNode; readonly depth: number }> = [
      { node: startNode, depth: 0 },
    ];
    for (let head = 0; head < frontier.length; head += 1) {
      const current = frontier[head]!;
      if (current.depth >= MAX_LINEAGE_DEPTH) continue;
      for (const parentId of immediateLineageParentIds(current.node)) {
        if (parentId === needleId) return true;
        if (visited.has(parentId)) continue;
        visited.add(parentId);
        const parentNode = yield* loadNode(parentId);
        if (parentNode !== undefined) {
          frontier.push({ node: parentNode, depth: current.depth + 1 });
        }
      }
    }
    return false;
  });
}

/**
 * Pure check for whether `target` is readable by non-coordinator `caller`:
 * - same thread (self)
 * - same project
 * - direct ancestor/descendant lineage (parent, child, grandparent, grandchild, ...)
 * - sibling sharing an immediate parent/creator thread
 */
export function isThreadWithinCallerReadScope(
  caller: ThreadReadScopeNode,
  target: ThreadReadScopeNode,
  threadsById: ReadonlyMap<string, ThreadReadScopeNode>,
): boolean {
  if (caller.id === target.id) return true;
  if (caller.projectId === target.projectId) return true;

  const callerParents = immediateLineageParentIds(caller);
  const targetParents = immediateLineageParentIds(target);
  if (hasIntersection(callerParents, targetParents)) return true;

  const callerAncestors = collectAncestorIdsSync(caller, threadsById);
  if (callerAncestors.has(target.id)) return true;

  const targetAncestors = collectAncestorIdsSync(target, threadsById);
  return targetAncestors.has(caller.id);
}

export interface ThreadReadAuthorizerDependencies {
  readonly snapshotQuery: Pick<ProjectionSnapshotQueryShape, "getThreadShellById">;
  readonly projectAgentService: Pick<ProjectAgentServiceShape, "resolvePrincipalForThread">;
  readonly requireThreadShell: (
    threadId: string,
  ) => Effect.Effect<OrchestrationThreadShell, unknown, never>;
}

export interface ThreadReadAuthorizer {
  readonly assertCallerMayReadThread: (
    context: ToolContext,
    targetThreadId: string,
  ) => Effect.Effect<void, GatewayToolError | ToolInputError, never>;
  readonly filterVisibleThreadsForCaller: (
    context: ToolContext,
    threads: ReadonlyArray<OrchestrationThreadShell>,
  ) => Effect.Effect<ReadonlyArray<OrchestrationThreadShell>, ToolInputError, never>;
}

export function makeThreadReadAuthorizer(
  dependencies: ThreadReadAuthorizerDependencies,
): ThreadReadAuthorizer {
  const { snapshotQuery, projectAgentService, requireThreadShell } = dependencies;

  const resolveCoordinatorRole = (callerThreadId: ThreadId): Effect.Effect<boolean, never> =>
    projectAgentService.resolvePrincipalForThread(callerThreadId).pipe(
      Effect.map(isCoordinatorReadPrincipal),
      // Fail closed if principal resolution errors; do not elevate ordinary callers.
      Effect.orElseSucceed(() => false),
    );

  const loadOptionalNode = (
    threadId: string,
  ): Effect.Effect<ThreadReadScopeNode | undefined, never> =>
    snapshotQuery.getThreadShellById(ThreadId.makeUnsafe(threadId)).pipe(
      Effect.map(Option.getOrUndefined),
      Effect.orElseSucceed(() => undefined),
    );

  const loadTargetShell = (
    targetThreadId: string,
  ): Effect.Effect<OrchestrationThreadShell, GatewayToolError | ToolInputError, never> =>
    snapshotQuery.getThreadShellById(ThreadId.makeUnsafe(targetThreadId)).pipe(
      Effect.mapError((error) => new ToolInputError(errorText(error))),
      Effect.flatMap(
        Option.match({
          onNone: () =>
            Effect.fail(
              new GatewayToolError("thread_not_found", `Thread "${targetThreadId}" was not found.`),
            ),
          onSome: Effect.succeed,
        }),
      ),
    );

  const assertCallerMayReadThread: ThreadReadAuthorizer["assertCallerMayReadThread"] = (
    context,
    targetThreadId,
  ) =>
    Effect.gen(function* () {
      // Paired remote callers have no local thread identity on this host.
      if (context.remoteCaller) return;
      if (context.callerThreadId === targetThreadId) return;

      const caller = yield* requireThreadShell(context.callerThreadId).pipe(
        Effect.mapError((error) =>
          error instanceof ToolInputError || error instanceof GatewayToolError
            ? error
            : new ToolInputError(errorText(error)),
        ),
      );
      const target = yield* loadTargetShell(targetThreadId);

      if (caller.projectId === target.projectId) return;

      if (yield* resolveCoordinatorRole(caller.id)) return;

      const callerParents = immediateLineageParentIds(caller);
      const targetParents = immediateLineageParentIds(target);
      if (
        callerParents.includes(target.id) ||
        targetParents.includes(caller.id) ||
        hasIntersection(callerParents, targetParents)
      ) {
        return;
      }

      if (yield* hasAncestorEffect(caller, target.id, loadOptionalNode)) return;
      if (yield* hasAncestorEffect(target, caller.id, loadOptionalNode)) return;

      return yield* Effect.fail(
        new GatewayToolError(
          "capability_denied",
          `Thread "${target.id}" belongs to another project outside your thread lineage and cannot be accessed by this thread.`,
        ),
      );
    });

  const filterVisibleThreadsForCaller: ThreadReadAuthorizer["filterVisibleThreadsForCaller"] = (
    context,
    threads,
  ) =>
    Effect.gen(function* () {
      if (context.remoteCaller) return threads;
      const callerFromList = threads.find((thread) => thread.id === context.callerThreadId);
      const caller =
        callerFromList ??
        (yield* requireThreadShell(context.callerThreadId).pipe(
          Effect.mapError((error) =>
            error instanceof ToolInputError ? error : new ToolInputError(errorText(error)),
          ),
        ));
      if (yield* resolveCoordinatorRole(caller.id)) {
        return threads;
      }
      let threadsById: Map<string, ThreadReadScopeNode> | undefined;
      const getThreadsById = () => {
        if (!threadsById) {
          threadsById = new Map<string, ThreadReadScopeNode>();
          for (const thread of threads) {
            threadsById.set(thread.id as string, thread);
          }
          threadsById.set(caller.id as string, caller);
        }
        return threadsById;
      };
      let callerParentSet: ReadonlySet<string> | undefined;
      let callerAncestors: ReadonlySet<string> | undefined;
      let callerDescendants: ReadonlySet<string> | undefined;
      return threads.filter((thread) => {
        if (caller.id === thread.id || caller.projectId === thread.projectId) return true;
        callerParentSet ??= new Set(immediateLineageParentIds(caller));
        if (callerParentSet.size > 0) {
          for (const parentId of immediateLineageParentIds(thread)) {
            if (callerParentSet.has(parentId)) return true;
          }
        }
        const index = getThreadsById();
        callerAncestors ??= collectAncestorIdsSync(caller, index);
        if (callerAncestors.has(thread.id)) return true;
        callerDescendants ??= collectDescendantIdsSync(caller.id, index);
        return callerDescendants.has(thread.id);
      });
    });

  return {
    assertCallerMayReadThread,
    filterVisibleThreadsForCaller,
  };
}
