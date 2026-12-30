import {
  PROVIDER_DISPLAY_NAMES,
  type ServerProviderStatus,
  type WsCompatibilityError,
} from "@qooqi/contracts";
import { type ErrorComponentProps, useNavigate } from "@tanstack/react-router";
import {
  Suspense,
  lazy,
  useCallback,
  useEffect,
  useEffectEvent,
  useRef,
  useState,
  type ReactNode,
} from "react";
import { QueryClient, useQuery, useQueryClient } from "@tanstack/react-query";

import { useAppSettings } from "../appSettings";
import { isBetaFeatureOn } from "../betaFeatures";
import { APP_DISPLAY_NAME, APP_VERSION } from "../branding";
import { shouldRenderTerminalWorkspace } from "../components/ChatView.logic";
import { Button, dialogActionButtonClassName } from "../components/ui/button";
import { ToastPageThreadIdsProvider, toastManager } from "../components/ui/toast";
import { useGitProgressToastPreview } from "../components/useGitProgressToastPreview";
import { useFeatureFlags } from "../featureFlags";
import { useFeatureTourStore } from "../featureTour/store";
import { useFeedbackDialogStore } from "../feedbackDialogStore";
import { useFocusedChatContext } from "../focusedChatContext";
import { useDesktopMenuShortcuts } from "../hooks/useDesktopMenuShortcuts";
import { useDesktopQuickChatShortcuts } from "../hooks/useDesktopQuickChatShortcuts";
import {
  PROVIDER_AUTH_REFRESH_MIN_INTERVAL_MS,
  useProviderAuthRefreshOnFocus,
} from "../hooks/useProviderAuthRefreshOnFocus";
import { useProviderStatusRefresh } from "../hooks/useProviderStatusRefresh";
import { providerModelsQueryOptions } from "../lib/providerDiscoveryReactQuery";
import {
  serverConfigQueryOptions,
  serverQueryKeys,
  serverSettingsQueryOptions,
} from "../lib/serverReactQuery";
import { isTerminalFocused } from "../lib/terminalFocus";
import { getNavigatorPlatform } from "../lib/utils";
import { useMatesPageThreadIds } from "../mates/useMatesPageThreadIds";
import { ensureNativeApi } from "../nativeApi";
import { useOnboarding } from "../onboarding/useOnboarding";
import { useProjectImportDialogStore } from "../projectImport/projectImportDialogStore";
import { isProviderKind } from "../providerOrdering";
import {
  PROVIDER_UPDATE_INITIAL_REFRESH_DELAY_MS,
  PROVIDER_UPDATE_REFRESH_INTERVAL_MS,
  getNotifiableProviderUpdateStatuses,
  isProviderUpdateActive,
  providerUpdateNotificationKey,
  withProviderUpdateTimeout,
} from "../providerUpdates";
import { SETTINGS_TARGETS } from "../settingsNavigation";
import { useStore } from "../store";
import { selectThreadTerminalState, useTerminalStateStore } from "../terminalStateStore";
import { useWhatsNew } from "../whatsNew/useWhatsNew";
import { addWsTransportStateListener } from "../wsTransportEvents";
import { t, useTranslation } from "~/i18n";

const FeedbackDialog = lazy(() =>
  import("../components/FeedbackDialog").then((module) => ({
    default: module.FeedbackDialog,
  })),
);
const ShortcutsDialog = lazy(() => import("../components/ShortcutsDialog"));
const WhatsNewDialog = lazy(() => import("../components/WhatsNewDialog"));
const WhatsNewPopoutCard = lazy(() =>
  import("../whatsNew/WhatsNewPopoutCard").then((module) => ({
    default: module.WhatsNewPopoutCard,
  })),
);
// The dialog pulls in the provider sign-in terminal (xterm), so it loads lazily on first open.
const OnboardingDialog = lazy(() =>
  import("../onboarding/OnboardingDialog").then((module) => ({
    default: module.OnboardingDialog,
  })),
);
const FeatureTourDialog = lazy(() =>
  import("../components/FeatureTourDialog").then((module) => ({
    default: module.FeatureTourDialog,
  })),
);
const ProjectImportDialog = lazy(() =>
  import("../projectImport/ProjectImportDialog").then((module) => ({
    default: module.ProjectImportDialog,
  })),
);

const seenProviderUpdateNotificationKeys = new Set<string>();

function providerStatusDisplayName(provider: ServerProviderStatus): string {
  if (provider.displayName?.trim()) {
    return provider.displayName;
  }
  const driver = provider.driver ?? provider.provider;
  return isProviderKind(driver) ? PROVIDER_DISPLAY_NAMES[driver] : driver;
}

type ProviderUpdateToastId = ReturnType<typeof toastManager.add>;
type ActiveProviderUpdateToast =
  | {
      readonly kind: "prompt";
      readonly key: string;
      readonly toastId: ProviderUpdateToastId;
    }
  | {
      readonly kind: "update";
      readonly key: string;
      readonly toastId: ProviderUpdateToastId;
    };

export function TransportCompatibilityView({ issue }: { issue: WsCompatibilityError }) {
  const { t } = useTranslation();

  const title =
    issue.action === "update-client"
      ? t("common:thisQooqiClientNeedsAnUpdate")
      : issue.action === "update-server"
        ? t("common:theQooqiServerNeedsAnUpdate")
        : t("common:qooqiNeedsToReconnectWithAMatchingBuild");
  const guidance =
    issue.action === "update-client"
      ? "Update or reload this client, then reconnect."
      : issue.action === "update-server"
        ? "Update or restart the server, then reload this client."
        : "Reload the app. If this repeats, restart Qooqi so the client and server use matching builds.";

  return (
    <div className="relative flex min-h-screen items-center justify-center overflow-hidden bg-background px-4 py-10 text-foreground sm:px-6">
      <div className="pointer-events-none absolute inset-0 opacity-80">
        <div className="absolute inset-x-0 top-0 h-44 bg-[radial-gradient(44rem_16rem_at_top,color-mix(in_srgb,var(--color-amber-500)_16%,transparent),transparent)]" />
        <div className="absolute inset-0 bg-[linear-gradient(145deg,color-mix(in_srgb,var(--background)_90%,var(--color-black))_0%,var(--background)_55%)]" />
      </div>
      <section className="relative w-full max-w-xl rounded-2xl border border-border bg-card/90 p-6 shadow-2xl shadow-black/20 backdrop-blur-md sm:p-8">
        <p className="text-ui-sm font-semibold text-muted-foreground">{APP_DISPLAY_NAME}</p>
        <h1 className="mt-3 text-2xl font-semibold sm:text-3xl">{title}</h1>
        <p className="mt-2 text-ui leading-relaxed text-muted-foreground">{issue.message}</p>
        <p className="mt-2 text-ui leading-relaxed text-muted-foreground">{guidance}</p>
        <p className="mt-4 text-ui leading-snug text-[var(--color-text-foreground-tertiary)]">
          {t("common:client")} {APP_VERSION} {t("common:server")} {issue.serverBuild}
        </p>
        <div className="mt-5">
          <Button
            size="sm"
            className={dialogActionButtonClassName}
            onClick={() => window.location.reload()}
          >
            {t("common:common_reloadApp")}
          </Button>
        </div>
      </section>
    </div>
  );
}

export function MatesPageToastThreads({ children }: { readonly children: ReactNode }) {
  const pageThreadIds = useMatesPageThreadIds();
  return <ToastPageThreadIdsProvider value={pageThreadIds}>{children}</ToastPageThreadIdsProvider>;
}

export function GitProgressToastPreviewDev() {
  const featureFlags = useFeatureFlags();
  const enabled = import.meta.env.DEV && featureFlags["pin-git-progress-toast-preview"];
  useGitProgressToastPreview(enabled);
  return null;
}

export function ProviderStatusRefreshCoordinator() {
  const { settings } = useAppSettings();
  const serverSettingsQuery = useQuery(serverSettingsQueryOptions());
  const [transportOpen, setTransportOpen] = useState(false);
  const [liveVersionCheckCompleted, setLiveVersionCheckCompleted] = useState(false);
  const providerUpdateChecksEnabled =
    serverSettingsQuery.data !== undefined && settings.enableProviderUpdateChecks;
  const providerUpdateRefreshEnabled = providerUpdateChecksEnabled && transportOpen;
  const markLiveVersionCheckCompleted = useCallback(() => {
    setLiveVersionCheckCompleted(true);
  }, []);

  // The update coordinator already refreshes on focus; run the auth-only loop only when update checks are off to avoid duplicate probes.
  useProviderAuthRefreshOnFocus({ enabled: !providerUpdateChecksEnabled });
  useEffect(
    () =>
      addWsTransportStateListener(
        (state) => {
          const open = state === "open";
          setTransportOpen(open);
          if (!open) {
            setLiveVersionCheckCompleted(false);
          }
        },
        { replayCurrent: true },
      ),
    [],
  );

  if (!providerUpdateChecksEnabled && liveVersionCheckCompleted) {
    setLiveVersionCheckCompleted(false);
  }

  useProviderStatusRefresh({
    enabled: providerUpdateRefreshEnabled,
    initialDelayMs: PROVIDER_UPDATE_INITIAL_REFRESH_DELAY_MS,
    intervalMs: PROVIDER_UPDATE_REFRESH_INTERVAL_MS,
    minIntervalMs: PROVIDER_AUTH_REFRESH_MIN_INTERVAL_MS,
    refreshOnFocus: true,
    onRefreshSuccess: markLiveVersionCheckCompleted,
  });

  // Keep the notifier mounted while the transport is interrupted; dropping the gate closes active prompts before reconnect reuses data.
  return (
    <ProviderUpdateNotifications
      liveVersionCheckCompleted={providerUpdateRefreshEnabled && liveVersionCheckCompleted}
    />
  );
}

export function ProviderModelDiscoveryWarmer() {
  // OMP has no static model fallback and its catalog takes about 3s to fetch (omp models --json cold start), so warm it at startup.
  const { settings } = useAppSettings();
  const queryClient = useQueryClient();
  const threadsHydrated = useStore((store) => store.threadsHydrated);
  const ompHidden = !isBetaFeatureOn("omp") || settings.hiddenProviders.includes("omp");
  const ompBinaryPath = settings.ompBinaryPath;
  const ompAgentDir = settings.ompAgentDir;
  useEffect(() => {
    if (ompHidden || !threadsHydrated) return;
    // Wait briefly after initial thread hydration so `omp models --json` does
    // not contend with startup snapshot queries on the server.
    const timeoutId = window.setTimeout(() => {
      // settings is rebuilt every render; depend on the two primitive fields or the query re-fires on every render.
      void queryClient.prefetchQuery(
        providerModelsQueryOptions({
          provider: "omp",
          binaryPath: ompBinaryPath || null,
          agentDir: ompAgentDir || null,
          priority: "background",
        }),
      );
    }, 1_500);
    return () => window.clearTimeout(timeoutId);
  }, [queryClient, ompHidden, ompBinaryPath, ompAgentDir, threadsHydrated]);
  return null;
}

// Module scope so the cleanup can stay a try/finally, which React Compiler cannot lower inside a component.
async function runProviderUpdateAll(params: {
  providers: ReadonlyArray<ServerProviderStatus>;
  queryClient: QueryClient;
  activeToastRef: { current: ActiveProviderUpdateToast | null };
  isUpdatingAllRef: { current: boolean };
  progressToastDismissedRef: { current: boolean };
  setIsUpdatingAll: (value: boolean) => void;
}): Promise<void> {
  const {
    providers,
    queryClient,
    activeToastRef,
    isUpdatingAllRef,
    progressToastDismissedRef,
    setIsUpdatingAll,
  } = params;
  const activeNotificationKey = providerUpdateNotificationKey(providers);
  if (isUpdatingAllRef.current || providers.length === 0 || !activeNotificationKey) {
    return;
  }

  isUpdatingAllRef.current = true;
  progressToastDismissedRef.current = false;
  setIsUpdatingAll(true);
  const trackedToast = activeToastRef.current;
  const toastId =
    trackedToast?.toastId ??
    toastManager.add({
      type: "loading",
      title: t("common:common_updatingProviders"),
      description:
        providers.length === 1
          ? t("common:updating", { value0: providerStatusDisplayName(providers[0]!) })
          : t("common:updatingProviders", { value0: providers.length }),
      timeout: 0,
    });
  activeToastRef.current = { kind: "update", key: activeNotificationKey, toastId };
  const dismissProgressToast = () => {
    progressToastDismissedRef.current = true;
    if (activeToastRef.current?.toastId === toastId) {
      activeToastRef.current = null;
    }
    toastManager.close(toastId);
  };

  toastManager.update(toastId, {
    type: "loading",
    title: t("common:common_updatingProviders"),
    description:
      providers.length === 1
        ? t("common:updating", { value0: providerStatusDisplayName(providers[0]!) })
        : t("common:updatingProviders", { value0: providers.length }),
    actionProps: undefined,
    data: { onClose: dismissProgressToast },
    timeout: 0,
  });

  const failures: Array<{ provider: ServerProviderStatus; reason: string }> = [];

  try {
    const api = ensureNativeApi();
    for (const provider of providers) {
      try {
        const driver = provider.driver ?? provider.provider;
        if (!isProviderKind(driver)) {
          failures.push({
            provider,
            reason: "This provider driver cannot be updated by this Qooqi build.",
          });
          continue;
        }
        const result = await withProviderUpdateTimeout({
          provider: driver,
          request: api.server.updateProvider({
            provider: driver,
            ...(provider.instanceId ? { instanceId: provider.instanceId } : {}),
          }),
        });
        const refreshed = result.providers.find(
          (entry) =>
            (entry.driver ?? entry.provider) === driver &&
            (entry.instanceId ?? entry.provider) === (provider.instanceId ?? provider.provider),
        );
        const updateState = refreshed?.updateState;
        if (updateState?.status === "failed" || updateState?.status === "unchanged") {
          failures.push({
            provider,
            reason: updateState.message ?? "The update command did not complete successfully.",
          });
        } else if (refreshed?.versionAdvisory?.status === "behind_latest") {
          failures.push({
            provider,
            reason: "The provider still appears outdated after updating.",
          });
        }
      } catch (error) {
        failures.push({
          provider,
          reason: error instanceof Error ? error.message : "The update request failed.",
        });
      }
    }
  } catch (error) {
    for (const provider of providers) {
      failures.push({
        provider,
        reason:
          error instanceof Error ? error.message : "The provider update request could not start.",
      });
    }
  } finally {
    await queryClient
      .invalidateQueries({ queryKey: serverQueryKeys.config() })
      .catch(() => undefined);
    isUpdatingAllRef.current = false;
    setIsUpdatingAll(false);
  }

  if (progressToastDismissedRef.current || activeToastRef.current?.toastId !== toastId) {
    return;
  }

  if (failures.length > 0) {
    activeToastRef.current = null;
    const manualCommands = Array.from(
      new Set(
        failures
          .map(({ provider }) => provider.versionAdvisory?.updateCommand)
          .filter(
            (command): command is string =>
              typeof command === "string" && command.trim().length > 0,
          ),
      ),
    );
    const failureLines = failures
      .map(({ provider, reason }) => `${providerStatusDisplayName(provider)}: ${reason}`)
      .join("\n");
    toastManager.update(toastId, {
      type: "error",
      title:
        failures.length === providers.length
          ? t("common:common_providerUpdatesFailed")
          : t("common:common_someProviderUpdatesFailed"),
      description:
        manualCommands.length > 0
          ? t("common:copyTheCommandsBelowToUpdateManuallyInA", {
              failures: failureLines,
              count: manualCommands.length,
            })
          : failureLines,
      data: {
        onClose: dismissProgressToast,
        ...(manualCommands.length > 0 ? { copyText: manualCommands.join("\n") } : {}),
      },
      timeout: 0,
    });
    return;
  }

  activeToastRef.current = null;
  toastManager.update(toastId, {
    type: "success",
    title:
      providers.length === 1
        ? t("common:updated2", { value0: providerStatusDisplayName(providers[0]!) })
        : t("common:providersUpdated", { value0: providers.length }),
    description: t("common:common_refreshedProviderTools"),
    data: { onClose: dismissProgressToast },
    timeout: 6000,
  });
}

function ProviderUpdateNotifications({
  liveVersionCheckCompleted,
}: {
  readonly liveVersionCheckCompleted: boolean;
}) {
  const { t } = useTranslation();

  const navigate = useNavigate();
  const queryClient = useQueryClient();
  const { settings } = useAppSettings();
  const serverConfigQuery = useQuery(serverConfigQueryOptions());
  const serverSettingsQuery = useQuery(serverSettingsQueryOptions());
  const providerUpdateServerSettings = serverSettingsQuery.data
    ? {
        ...serverSettingsQuery.data,
        enableProviderUpdateChecks: settings.enableProviderUpdateChecks,
      }
    : null;
  const [isUpdatingAll, setIsUpdatingAll] = useState(false);
  const activeToastRef = useRef<ActiveProviderUpdateToast | null>(null);
  const isUpdatingAllRef = useRef(false);
  const progressToastDismissedRef = useRef(false);
  const outdatedProviders = getNotifiableProviderUpdateStatuses({
    providers: serverConfigQuery.data?.providers ?? [],
    hiddenProviders: settings.hiddenProviders,
    serverSettings: providerUpdateServerSettings,
    liveVersionCheckCompleted,
  });
  const oneClickProviders = outdatedProviders.filter(
    (provider) => !isProviderUpdateActive(provider),
  );
  const notificationKey = providerUpdateNotificationKey(outdatedProviders);

  const updateAll = useEffectEvent((providers: ReadonlyArray<ServerProviderStatus>) =>
    runProviderUpdateAll({
      providers,
      queryClient,
      activeToastRef,
      isUpdatingAllRef,
      progressToastDismissedRef,
      setIsUpdatingAll,
    }),
  );

  useEffect(() => {
    const activeToast = activeToastRef.current;
    if (activeToast?.kind === "prompt" && activeToast.key !== notificationKey) {
      toastManager.close(activeToast.toastId);
      activeToastRef.current = null;
    }

    if (
      outdatedProviders.length === 0 ||
      oneClickProviders.length === 0 ||
      !notificationKey ||
      isUpdatingAll ||
      activeToastRef.current ||
      seenProviderUpdateNotificationKeys.has(notificationKey)
    ) {
      return;
    }

    seenProviderUpdateNotificationKeys.add(notificationKey);

    const firstProvider = outdatedProviders[0]!;
    const additionalCount = outdatedProviders.length - 1;
    const providerName = providerStatusDisplayName(firstProvider);
    const title =
      outdatedProviders.length === 1
        ? t("common:updateAvailable", { value0: providerName })
        : t("common:providerUpdatesAvailable", { value0: outdatedProviders.length });
    const description =
      outdatedProviders.length === 1
        ? t("common:hasANewerVersionAvailable", { value0: providerName })
        : t("common:updatesAvailableForAndMoreProviders", {
            provider: providerName,
            count: additionalCount,
          });

    let toastId!: ProviderUpdateToastId;
    const closeTrackedPrompt = () => {
      if (activeToastRef.current?.toastId === toastId) {
        activeToastRef.current = null;
      }
      toastManager.close(toastId);
    };
    toastId = toastManager.add({
      type: "warning",
      title,
      description,
      timeout: 0,
      actionProps: {
        children: t("common:providerReviewUpdates"),
        onClick: () => {
          if (activeToastRef.current?.toastId === toastId) {
            toastManager.close(toastId);
            activeToastRef.current = null;
          }
          void navigate({
            to: "/settings",
            search: { section: "providers", target: SETTINGS_TARGETS.providerUpdates },
          });
        },
      },
      data: {
        onClose: closeTrackedPrompt,
        secondaryActionProps: {
          children: t("common:providerUpdateAll"),
          onClick: () => {
            void updateAll(oneClickProviders);
          },
        },
      },
    });
    activeToastRef.current = { kind: "prompt", key: notificationKey, toastId };
  }, [isUpdatingAll, navigate, notificationKey, oneClickProviders, outdatedProviders, t]);

  return null;
}

export function GlobalShortcutsDialog() {
  const [open, setOpen] = useState(false);
  const { focusedThreadId, activeProject } = useFocusedChatContext();
  const serverConfigQuery = useQuery(serverConfigQueryOptions());
  useDesktopMenuShortcuts(serverConfigQuery.data?.keybindings);
  useDesktopQuickChatShortcuts(serverConfigQuery.data?.keybindings);
  const keybindings = serverConfigQuery.data?.keybindings ?? [];
  const platform = getNavigatorPlatform();
  const activeThreadTerminalState = useTerminalStateStore((state) =>
    focusedThreadId
      ? selectThreadTerminalState(state.terminalStateByThreadId, focusedThreadId)
      : null,
  );
  const terminalOpen = activeThreadTerminalState?.terminalOpen ?? false;
  const terminalWorkspaceOpen = shouldRenderTerminalWorkspace({
    presentationMode: activeThreadTerminalState?.presentationMode ?? "drawer",
    terminalOpen,
  });

  useEffect(() => {
    const onMenuAction = window.desktopBridge?.onMenuAction;
    if (typeof onMenuAction !== "function") {
      return;
    }

    const unsubscribe = onMenuAction((action) => {
      if (action === "show-shortcuts") {
        setOpen(true);
      }
    });

    return () => {
      unsubscribe?.();
    };
  }, []);

  const [hasOpened, setHasOpened] = useState(false);
  if (open && !hasOpened) setHasOpened(true);

  if (!hasOpened) return null;

  return (
    <Suspense fallback={null}>
      <ShortcutsDialog
        open={open}
        onOpenChange={setOpen}
        keybindings={keybindings}
        projectScripts={activeProject?.kind === "project" ? activeProject.scripts : []}
        platform={platform}
        context={{
          terminalFocus: isTerminalFocused(),
          terminalOpen,
          terminalWorkspaceOpen,
        }}
      />
    </Suspense>
  );
}

export function GlobalFeedbackDialog() {
  const isOpen = useFeedbackDialogStore((state) => state.isOpen);
  const initialCategory = useFeedbackDialogStore((state) => state.initialCategory);
  const setOpen = useFeedbackDialogStore((state) => state.setOpen);

  const [hasOpened, setHasOpened] = useState(false);
  if (isOpen && !hasOpened) setHasOpened(true);

  if (!hasOpened) return null;

  return (
    <Suspense fallback={null}>
      <FeedbackDialog open={isOpen} initialCategory={initialCategory} onOpenChange={setOpen} />
    </Suspense>
  );
}

export function GlobalOnboardingDialog() {
  const onboarding = useOnboarding();
  const [hasOpened, setHasOpened] = useState(false);
  if (onboarding.isOpen && !hasOpened) setHasOpened(true);
  if (!hasOpened) return null;
  return (
    <Suspense fallback={null}>
      <OnboardingDialog
        open={onboarding.isOpen}
        onOpenChange={onboarding.onOpenChange}
        onComplete={onboarding.complete}
      />
    </Suspense>
  );
}

export function GlobalFeatureTourDialog() {
  const requested = useFeatureTourStore((state) => state.tour !== null);
  const [hasOpened, setHasOpened] = useState(false);
  if (requested && !hasOpened) setHasOpened(true);
  if (!hasOpened) return null;
  return (
    <Suspense fallback={null}>
      <FeatureTourDialog />
    </Suspense>
  );
}

export function GlobalProjectImportDialog() {
  const isOpen = useProjectImportDialogStore((store) => store.isOpen);
  const [hasOpened, setHasOpened] = useState(false);
  if (isOpen && !hasOpened) setHasOpened(true);
  if (!isOpen && !hasOpened) return null;
  return (
    <Suspense fallback={null}>
      <ProjectImportDialog />
    </Suspense>
  );
}

export function GlobalWhatsNewSurface() {
  const {
    currentEntry,
    allEntries,
    currentVersion,
    isPopoutVisible,
    isDialogOpen,
    openDialog,
    dismissPopout,
    onDialogOpenChange,
  } = useWhatsNew();

  if (!currentEntry) {
    return null;
  }

  return (
    <Suspense fallback={null}>
      {isPopoutVisible && (
        <WhatsNewPopoutCard
          entry={currentEntry}
          currentVersion={currentVersion}
          onOpen={openDialog}
          onDismiss={dismissPopout}
        />
      )}
      {isDialogOpen ? (
        <WhatsNewDialog
          open={isDialogOpen}
          onOpenChange={onDialogOpenChange}
          currentEntry={currentEntry}
          allEntries={allEntries}
          currentVersion={currentVersion}
        />
      ) : null}
    </Suspense>
  );
}

export function RootRouteErrorView({ error, reset }: ErrorComponentProps) {
  const { t } = useTranslation();

  const message = errorMessage(error);
  const details = errorDetails(error);

  return (
    <div className="relative flex min-h-screen items-center justify-center overflow-hidden bg-background px-4 py-10 text-foreground sm:px-6">
      <div className="pointer-events-none absolute inset-0 opacity-80">
        <div className="absolute inset-x-0 top-0 h-44 bg-[radial-gradient(44rem_16rem_at_top,color-mix(in_srgb,var(--color-red-500)_16%,transparent),transparent)]" />
        <div className="absolute inset-0 bg-[linear-gradient(145deg,color-mix(in_srgb,var(--background)_90%,var(--color-black))_0%,var(--background)_55%)]" />
      </div>

      <section className="relative w-full max-w-xl rounded-2xl border border-border bg-card/90 p-6 shadow-2xl shadow-black/20 backdrop-blur-md sm:p-8">
        <p className="text-ui-sm font-semibold text-muted-foreground">{APP_DISPLAY_NAME}</p>
        <h1 className="mt-3 text-2xl font-semibold sm:text-3xl">
          {t("common:somethingWentWrong")}
        </h1>
        <p className="mt-2 text-ui leading-relaxed text-muted-foreground">{message}</p>

        <div className="mt-5 flex flex-wrap gap-2">
          <Button size="sm" className={dialogActionButtonClassName} onClick={() => reset()}>
            {t("chat:profile_tryAgain")}
          </Button>
          <Button
            size="sm"
            variant="outline"
            className={dialogActionButtonClassName}
            onClick={() => window.location.reload()}
          >
            {t("common:common_reloadApp")}
          </Button>
        </div>

        <details className="group mt-5 overflow-hidden rounded-lg border border-border bg-background/55">
          <summary className="cursor-pointer list-none px-3 py-2 text-ui leading-snug font-medium text-muted-foreground">
            <span className="group-open:hidden">{t("common:common_showErrorDetails")}</span>
            <span className="hidden group-open:inline">{t("common:common_hideErrorDetails")}</span>
          </summary>
          <pre className="max-h-56 overflow-auto border-t border-border bg-background/80 px-3 py-2 text-xs text-foreground">
            {details}
          </pre>
        </details>
      </section>
    </div>
  );
}

function errorMessage(error: unknown): string {
  if (error instanceof Error && error.message.trim().length > 0) {
    return error.message;
  }

  if (typeof error === "string" && error.trim().length > 0) {
    return error;
  }

  return t("common:common_unexpectedRouterError");
}

function errorDetails(error: unknown): string {
  if (error instanceof Error) {
    return error.stack ?? error.message;
  }

  if (typeof error === "string") {
    return error;
  }

  try {
    return JSON.stringify(error, null, 2);
  } catch {
    return "No additional error details are available.";
  }
}
