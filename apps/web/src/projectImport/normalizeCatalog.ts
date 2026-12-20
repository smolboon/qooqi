// Normalizes the complete inline catalog returned by older hosts.
import {
  defaultInstanceIdForDriver,
  type ListProjectImportsResult,
  type ListProjectImportsWireResult,
  type ProjectImportAccountPending,
} from "@qooqi/contracts";
import { PROJECT_IMPORT_RECENT_WINDOW_MS } from "@qooqi/shared/projectImport";

export function normalizeProjectImportCatalog(
  result: ListProjectImportsWireResult,
): ListProjectImportsResult {
  const nowMs = Date.now();
  const projects = result.projects.map((project) => {
    if (project.threadCount !== undefined) return project;
    const threads = project.threads.map((thread) =>
      thread.providerInstanceId !== undefined
        ? { ...thread, providerInstanceId: thread.providerInstanceId }
        : { ...thread, providerInstanceId: defaultInstanceIdForDriver(thread.provider) },
    );
    const pending = new Map<
      string,
      {
        providerInstanceId: ProjectImportAccountPending["providerInstanceId"];
        active: number;
        archived: number;
      }
    >();
    let archivedCount = 0;
    let importedCount = 0;
    let lastActiveAt: string | null = null;
    for (let index = 0; index < threads.length; index += 1) {
      const thread = threads[index]!;
      if (lastActiveAt === null || thread.updatedAt > lastActiveAt) lastActiveAt = thread.updatedAt;
      if (thread.archived) archivedCount++;
      if (thread.alreadyImported) {
        importedCount++;
        continue;
      }
      const { providerInstanceId } = thread;
      let count = pending.get(providerInstanceId);
      if (!count) {
        count = { providerInstanceId, active: 0, archived: 0 };
        pending.set(providerInstanceId, count);
      }
      if (thread.archived) count.archived += 1;
      else count.active += 1;
    }
    return {
      ...project,
      threads,
      lastActiveAt,
      threadCount: threads.length,
      archivedCount,
      importedCount,
      pendingByAccount: [...pending.values()],
      worktreeCount: 0,
      recommended:
        importedCount < threads.length &&
        lastActiveAt !== null &&
        nowMs - Date.parse(lastActiveAt) < PROJECT_IMPORT_RECENT_WINDOW_MS,
      suggestedWorkspaceRoot: null,
    };
  });

  let needsSourceCounts = false;
  for (let index = 0; index < result.sources.length; index += 1) {
    if (result.sources[index]!.enabled === undefined) {
      needsSourceCounts = true;
      break;
    }
  }
  let projectCountByInstance: Map<string, number> | null = null;
  let sessionCountByInstance: Map<string, number> | null = null;
  if (needsSourceCounts) {
    projectCountByInstance = new Map();
    sessionCountByInstance = new Map();
    const seenInProject = new Set<string>();
    for (let projectIndex = 0; projectIndex < projects.length; projectIndex += 1) {
      seenInProject.clear();
      const threads = projects[projectIndex]!.threads;
      for (let threadIndex = 0; threadIndex < threads.length; threadIndex += 1) {
        const instanceId = threads[threadIndex]!.providerInstanceId;
        sessionCountByInstance.set(instanceId, (sessionCountByInstance.get(instanceId) ?? 0) + 1);
        if (!seenInProject.has(instanceId)) {
          seenInProject.add(instanceId);
          projectCountByInstance.set(instanceId, (projectCountByInstance.get(instanceId) ?? 0) + 1);
        }
      }
    }
  }

  const sources = result.sources.map((source) => {
    if (source.enabled !== undefined) return source;
    const providerInstanceId =
      source.providerInstanceId ?? defaultInstanceIdForDriver(source.provider);
    return {
      ...source,
      providerInstanceId,
      sourceHome: "",
      enabled: true,
      projectCount: projectCountByInstance?.get(providerInstanceId) ?? 0,
      sessionCount: sessionCountByInstance?.get(providerInstanceId) ?? 0,
      sharedWith: [],
      truncated: false,
      destinations: [],
    };
  });
  return { projects, sources };
}
