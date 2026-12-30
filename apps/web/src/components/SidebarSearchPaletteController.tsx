import { type ProjectId, type ThreadId } from "@qooqi/contracts";
import { useQueries } from "@tanstack/react-query";
import { useMemo } from "react";
import { useStableValue } from "~/hooks/useStableValue";
import { useProjectImportDialogStore } from "~/projectImport/projectImportDialogStore";
import { type ProviderInstanceOption } from "../appSettings";
import { isBetaFeatureOn } from "../betaFeatures";
import {
  readAvailableWorkspaceNavigation,
  useWorkspaceSessions,
  type WorkspaceSession,
} from "../lib/hosts/workspaceSessions";
import { providerComposerCapabilitiesQueryOptions } from "../lib/providerDiscoveryReactQuery";
import {
  buildThreadImportCandidates,
  filterThreadImportTargetsByCapabilities,
  type ThreadImportTarget,
} from "../lib/threadImport";
import { type SettingsSectionId } from "../settingsNavigation";
import { useStore } from "../store";
import { createAllThreadsSelector, createSidebarDisplayThreadsSelector } from "../storeSelectors";
import { type Thread } from "../types";
import { SidebarSearchPalette, type SidebarSearchPaletteMode } from "./SidebarSearchPalette";
import {
  areSidebarSearchThreadListsEqual,
  workspaceSidebarSearch,
  type SidebarSearchAction,
  type SidebarSearchHost,
  type SidebarSearchProject,
  type SidebarSearchThread,
} from "./SidebarSearchPalette.logic";

// Keyed by the thread's message array, which the store keeps reference-stable while that thread's messages are unchanged.
const searchPaletteMessagesByThreadMessages = new WeakMap<
  Thread["messages"],
  SidebarSearchThread["messages"]
>();

function searchPaletteMessagesFor(thread: Thread): SidebarSearchThread["messages"] {
  const cached = searchPaletteMessagesByThreadMessages.get(thread.messages);
  if (cached) {
    return cached;
  }
  const projected = thread.messages.map((message) => ({ text: message.text }));
  searchPaletteMessagesByThreadMessages.set(thread.messages, projected);
  return projected;
}

export interface SidebarSearchPaletteControllerProps {
  open: boolean;
  mode: SidebarSearchPaletteMode;
  onModeChange: (mode: SidebarSearchPaletteMode) => void;
  onOpenChange: (open: boolean) => void;
  actions: readonly SidebarSearchAction[];
  projects: readonly SidebarSearchProject[];
  projectById: ReadonlyMap<ProjectId, { name: string; remoteName: string }>;
  onCreateChat: () => void;
  onCreateThread: () => void;
  onAddProjectPath: (path: string, options?: { createIfMissing?: boolean }) => Promise<void>;
  homeDir: string | null;
  onOpenSettings: (section?: SettingsSectionId, options?: { target?: string }) => void;
  onOpenFeedback: () => void;
  onOpenUsageSettings: () => void;
  onOpenProject: (projectId: string, host?: SidebarSearchHost, session?: WorkspaceSession) => void;
  providerInstances: readonly ProviderInstanceOption[];
  onImportThread: (target: ThreadImportTarget, externalId: string) => Promise<void>;
  onOpenImportedThread: (threadId: ThreadId) => void;
  onOpenThread: (threadId: string, host?: SidebarSearchHost, session?: WorkspaceSession) => void;
}

export function SidebarSearchPaletteController(props: SidebarSearchPaletteControllerProps) {
  const sessions = useWorkspaceSessions();
  const remoteSearch = useMemo(() => {
    const search = workspaceSidebarSearch(sessions);
    const sessionBySearchHost = new Map<SidebarSearchHost, WorkspaceSession>();
    const sessionByEnvironmentId = new Map<string, WorkspaceSession>();
    for (const entry of sessions) {
      const environmentId = entry.host.executionScope.environmentId;
      if (!sessionByEnvironmentId.has(environmentId))
        sessionByEnvironmentId.set(environmentId, entry);
    }
    for (const result of [...search.projects, ...search.threads]) {
      if (!result.host) continue;
      const session = sessionByEnvironmentId.get(result.host.environmentId);
      if (session) sessionBySearchHost.set(result.host, session);
    }
    return { ...search, sessionBySearchHost };
  }, [sessions]);
  const searchProjects = useMemo(
    () => [...props.projects, ...remoteSearch.projects],
    [props.projects, remoteSearch.projects],
  );
  const selectAllThreads = useMemo(() => createAllThreadsSelector(), []);
  const selectSidebarDisplayThreads = useMemo(
    () => createSidebarDisplayThreadsSelector({ includeSnoozed: true }),
    [],
  );
  const importCandidates = useMemo(
    () => buildThreadImportCandidates(props.providerInstances),
    [props.providerInstances],
  );
  const importProviderCapabilityQueries = useQueries({
    queries: importCandidates.map((target) =>
      providerComposerCapabilitiesQueryOptions(target.provider, target.instanceId),
    ),
  });
  const threads = useStore(selectAllThreads);
  const sidebarDisplayThreads = useStore(selectSidebarDisplayThreads);
  const importTargets = filterThreadImportTargetsByCapabilities(
    importCandidates,
    importProviderCapabilityQueries.map((query) => query.data),
  ).filter((target) => isBetaFeatureOn(target.provider));
  // Threads rebuild on every streamed flush; the result keeps its identity while nothing shown changes, sparing a palette rescore per token.
  const rebuiltSearchPaletteThreads = useMemo<SidebarSearchThread[]>(() => {
    const threadById = new Map(threads.map((thread) => [thread.id, thread] as const));
    const searchProjectById = new Map(
      props.projects.map((project) => [project.id, project] as const),
    );
    return sidebarDisplayThreads.flatMap((threadSummary) => {
      const thread = threadById.get(threadSummary.id);
      if (!thread) {
        return [];
      }

      return [
        {
          id: thread.id,
          title: thread.title,
          projectId: thread.projectId,
          projectName: props.projectById.get(thread.projectId)?.name ?? "Unknown project",
          projectRemoteName:
            props.projectById.get(thread.projectId)?.remoteName ?? "Unknown project",
          spaceName: searchProjectById.get(thread.projectId)?.spaceName ?? "Global",
          provider: thread.modelSelection.provider,
          createdAt: thread.createdAt,
          updatedAt: thread.updatedAt,
          messages: searchPaletteMessagesFor(thread),
        },
      ];
    });
  }, [props.projectById, props.projects, sidebarDisplayThreads, threads]);
  const searchPaletteThreadData = useStableValue(
    {
      threads: [...rebuiltSearchPaletteThreads, ...remoteSearch.threads],
      sessionBySearchHost: remoteSearch.sessionBySearchHost,
    },
    (previous, next) =>
      areSidebarSearchThreadListsEqual(previous.threads, next.threads) &&
      previous.threads.every((thread, index) => {
        const previousSession = thread.host
          ? previous.sessionBySearchHost.get(thread.host)
          : undefined;
        const nextHost = next.threads[index]?.host;
        const nextSession = nextHost ? next.sessionBySearchHost.get(nextHost) : undefined;
        if (!previousSession || !nextSession) return previousSession === nextSession;
        return (
          previousSession.host === nextSession.host &&
          previousSession.navigation === nextSession.navigation
        );
      }),
  );

  return (
    <SidebarSearchPalette
      open={props.open}
      mode={props.mode}
      onModeChange={props.onModeChange}
      onOpenChange={props.onOpenChange}
      actions={props.actions}
      projects={searchProjects}
      threads={searchPaletteThreadData.threads}
      onCreateChat={props.onCreateChat}
      onCreateThread={props.onCreateThread}
      onAddProjectPath={props.onAddProjectPath}
      homeDir={props.homeDir}
      onOpenSettings={props.onOpenSettings}
      onOpenFeedback={props.onOpenFeedback}
      onOpenUsageSettings={props.onOpenUsageSettings}
      onOpenProject={(id, host) => {
        if (!host) {
          props.onOpenProject(id);
          return;
        }
        const session = remoteSearch.sessionBySearchHost.get(host);
        if (session && readAvailableWorkspaceNavigation(session))
          props.onOpenProject(id, host, session);
      }}
      importTargets={importTargets}
      onImportThread={props.onImportThread}
      onOpenImportedThread={props.onOpenImportedThread}
      onImportProjects={(providers) => useProjectImportDialogStore.getState().openDialog(providers)}
      onOpenThread={(id, host) => {
        if (!host) {
          props.onOpenThread(id);
          return;
        }
        const session = searchPaletteThreadData.sessionBySearchHost.get(host);
        if (session && readAvailableWorkspaceNavigation(session))
          props.onOpenThread(id, host, session);
      }}
    />
  );
}
