import { hashBytesHex, sliceTightUint8Array, type BrowserPreviewWireResult } from "./ipcWireCodec";

import {
  BrowserWindow,
  clipboard,
  nativeImage,
  nativeTheme,
  session as electronSession,
  webContents as electronWebContents,
  WebContentsView,
} from "electron";
import type { WebContents } from "electron";
import type {
  BrowserAnnotationCancelInput,
  BrowserAnnotationEvent,
  BrowserAnnotationSession,
  BrowserAnnotationStartInput,
  BrowserAnnotationSyncMarkersInput,
  BrowserAttachWebviewInput,
  BrowserCaptureScreenshotResult,
  BrowserCopyLinkEvent,
  BrowserDetachWebviewInput,
  BrowserNavigateInput,
  BrowserNewTabInput,
  BrowserOpenInput,
  BrowserPanelBounds,
  BrowserSetPanelBoundsInput,
  BrowserTabInput,
  BrowserTabState,
  BrowserThreadInput,
  ThreadBrowserState,
  ThreadId,
} from "@qooqi/contracts";
import {
  BROWSER_BLANK_URL as ABOUT_BLANK_URL,
  isBlankBrowserTabUrl,
  normalizeBrowserPageZoomFactor,
  normalizeBrowserUrlInput as normalizeUrlInput,
  resolveCopyableBrowserTabUrl,
} from "@qooqi/shared/browserSession";
import {
  BROWSER_SESSION_PARTITION,
  BrowserSessionPolicy,
  type BrowserSessionDownloadEvent,
} from "./browserSessionPolicy";
import {
  BrowserAnnotationCoordinator,
  type BrowserAnnotationRuntime,
} from "./browserAnnotations/coordinator";
import { isLocalFileUrl } from "./localHtmlPreviewProtocol";
import {
  BACKGROUND_AUTOMATION_BOUNDS,
  BROWSER_AUTOMATION_INPUT_RELEASE_GRACE_MS,
  BROWSER_AUTOMATION_RUNTIME_USE_GRACE_MS,
  BROWSER_AUTOMATION_WINDOW_OPEN_FALLBACK_MS,
  BROWSER_DEFERRED_PUBLICATION_DELAY_MS,
  BROWSER_INACTIVE_TAB_SUSPEND_DELAY_MS,
  BROWSER_INACTIVE_TAB_SUSPEND_DELAY_PRESSURED_MS,
  BROWSER_MAX_LIVE_TAB_RUNTIMES,
  BROWSER_MAX_WARM_INACTIVE_RUNTIMES_PER_THREAD,
  BROWSER_THREAD_SUSPEND_DELAY_MS,
  LIVE_TAB_STATUS,
  SUSPENDED_TAB_STATUS,
  browserAutomationInputMatches,
  browserPresentationSignature,
  buildRuntimeKey,
  canWebContentsGoBack,
  canWebContentsGoForward,
  cloneThreadState,
  createBrowserTab,
  defaultThreadBrowserState,
  defaultTitleForUrl,
  isAbortedNavigationError,
  normalizeBounds,
  screenshotFileNameForUrl,
  suspendTabState,
  syncTabStateFromRuntime,
  syncThreadLastError,
  type BrowserAutomationDownloadEvent,
  type BrowserAutomationDownloadLease,
  type BrowserAutomationDownloadListener,
  type BrowserAutomationExpectedInput,
  type BrowserAutomationPrepareNavigationInput,
  type BrowserAutomationPrepareTabInput,
  type BrowserAutomationSideEffectProvenance,
  type BrowserAutomationVisibleRuntime,
  type BrowserAutomationWindowOpenEvent,
  type BrowserAutomationWindowOpenListener,
  type BrowserCopyLinkListener,
  type BrowserHumanControlListener,
  type BrowserPerformanceSnapshot,
  type BrowserStateListener,
  type DesktopBrowserManagerOptions,
  type EmbeddedPopupOptions,
  type LiveTabRuntime,
  type NativeBrowserViewVisibility,
  type OAuthPopupContext,
  type OAuthPopupRuntime,
  type PendingAutomationWindowOpenCommit,
  type PendingBrowserAutomationInput,
  type PendingRuntimeSync,
  type PendingStatePublication,
  type PendingWindowOpenTask,
} from "./browserManagerHelpers";
import {
  centerBrowserPopupWindow,
  configureBrowserOAuthPopupRuntime,
  configureBrowserRuntimeWebContents,
  configureBrowserWindowOpenHandling,
  evictBackgroundAutomationRuntimeBudget,
  evictLiveTabRuntimeBudget,
  suspendInactiveThreadTabs,
  type BrowserRuntimeBudgetDeps,
} from "./browserManagerRuntimeWiring";

export { BROWSER_SESSION_PARTITION } from "./browserSessionPolicy";
export type {
  BrowserAutomationDownloadEvent,
  BrowserAutomationExpectedInput,
  BrowserAutomationPrepareNavigationInput,
  BrowserAutomationPrepareTabInput,
  BrowserAutomationVisibleRuntime,
  BrowserAutomationWindowOpenEvent,
  DesktopBrowserManagerOptions,
} from "./browserManagerHelpers";

export class DesktopBrowserManager {
  private window: BrowserWindow | null = null;
  private activeThreadId: ThreadId | null = null;
  private activeBounds: BrowserPanelBounds | null = null;
  private activeBoundsThreadId: ThreadId | null = null;
  private activePageZoomFactor = 1;
  private activePageZoomThreadId: ThreadId | null = null;
  private attachedRuntimeKey: string | null = null;
  private attachedBoundsSignature: string | null = null;
  private readonly states = new Map<ThreadId, ThreadBrowserState>();
  private readonly threadVersionById = new Map<ThreadId, number>();
  private readonly snapshotCacheByThreadId = new Map<
    ThreadId,
    { version: number; snapshot: ThreadBrowserState }
  >();
  private readonly lastEmittedVersionByThreadId = new Map<ThreadId, number>();
  private readonly humanControlEpochByThreadId = new Map<ThreadId, number>();
  private readonly humanControlListenersByThreadId = new Map<
    ThreadId,
    Set<BrowserHumanControlListener>
  >();
  private readonly expectedAutomationInputsByRuntimeKey = new Map<
    string,
    ReadonlyArray<PendingBrowserAutomationInput>
  >();
  private readonly automationGestureDepthByRuntimeKey = new Map<string, number>();
  private readonly automationWindowOpenListenersByRuntimeKey = new Map<
    string,
    Set<BrowserAutomationWindowOpenListener>
  >();
  private readonly automationDownloadListenersByRuntimeKey = new Map<
    string,
    Set<BrowserAutomationDownloadLease>
  >();
  private readonly automationSideEffectProvenanceByRuntimeKey = new Map<
    string,
    BrowserAutomationSideEffectProvenance
  >();
  private readonly pendingWindowOpenTasksByRuntimeKey = new Map<string, PendingWindowOpenTask>();
  private readonly pendingAutomationWindowOpenCommitsByRuntimeKey = new Map<
    string,
    PendingAutomationWindowOpenCommit
  >();
  private readonly pendingStatePublicationsByKey = new Map<string, PendingStatePublication>();
  private readonly runtimes = new Map<string, LiveTabRuntime>();
  private readonly runtimePageZoomFactors = new Map<string, number>();
  private readonly rendererOnlyRuntimeKeys = new Set<string>();
  private readonly automationRuntimeKeys = new Set<string>();
  private readonly automationRuntimeProtectedUntilByKey = new Map<string, number>();
  private readonly runtimeLastActiveAtByKey = new Map<string, number>();
  private readonly pendingRuntimeSyncs = new Map<string, PendingRuntimeSync>();
  private readonly listeners = new Set<BrowserStateListener>();
  private readonly copyLinkListeners = new Set<BrowserCopyLinkListener>();
  private readonly annotations: BrowserAnnotationCoordinator;
  private readonly popupRuntimes = new Map<BrowserWindow, OAuthPopupRuntime>();
  private readonly previewThreadIds = new Set<ThreadId>();
  private readonly occludedThreadIds = new Set<ThreadId>();
  private readonly sessionPolicy: BrowserSessionPolicy;
  private readonly tabSuspendTimers = new Map<string, ReturnType<typeof setTimeout>>();
  private readonly suspendTimers = new Map<ThreadId, ReturnType<typeof setTimeout>>();
  private backgroundAutomationEvictionTimer: ReturnType<typeof setTimeout> | null = null;
  private runtimeSyncFlushScheduled = false;
  private disposed = false;
  private readonly perfCounters = {
    setPanelBoundsCalls: 0,
    setPanelBoundsNoopSkips: 0,
    setPanelBoundsViewportUpdates: 0,
    stateEmitCalls: 0,
    stateEmitSkips: 0,
    stateCloneCount: 0,
    runtimeSyncQueueFlushes: 0,
    syncRuntimeStateCalls: 0,
    inactiveTabSuspendScheduled: 0,
    inactiveTabSuspendCancelled: 0,
    inactiveTabBudgetEvictions: 0,
    warmInactiveRuntimeCount: 0,
  };

  private readonly updateNativeViewBackgrounds = () => {
    const color = nativeTheme.shouldUseDarkColors ? "#181818" : "#ffffff";
    for (const runtime of this.runtimes.values()) {
      if (!runtime.webContents.isDestroyed()) runtime.view?.setBackgroundColor(color);
    }
  };

  constructor(private readonly options: DesktopBrowserManagerOptions = {}) {
    nativeTheme.on("updated", this.updateNativeViewBackgrounds);
    this.sessionPolicy = new BrowserSessionPolicy((event) => {
      this.handleSessionDownload(event);
    });
    this.annotations = new BrowserAnnotationCoordinator({
      resolveVisibleRuntime: (input) => {
        const runtime = this.getVisibleAutomationRuntime(input);
        return {
          threadId: runtime.threadId,
          tabId: runtime.tabId,
          webContents: runtime.webContents,
        };
      },
      resolveRuntimeByWebContentsId: (webContentsId) =>
        this.toAnnotationRuntime(this.findRuntimeByWebContentsId(webContentsId)),
      markHumanControl: (threadId) => this.markHumanControl(threadId),
    });
  }

  setWindow(window: BrowserWindow | null): void {
    const previousWindow = this.window;
    if (previousWindow && previousWindow !== window) {
      // Detach while the old BrowserWindow is still addressable; clearing the
      // field first leaves native child views orphaned over the next renderer.
      this.detachAttachedRuntime();
      this.destroyAllRuntimes();
      this.closeAllPopupWindows();
    }
    this.window = window;
    if (window) {
      const bounds = this.activeThreadId
        ? this.getVisibleBoundsForThread(this.activeThreadId)
        : null;
      if (this.activeThreadId && bounds) {
        this.attachActiveTab(this.activeThreadId, bounds);
      }
      return;
    }
  }

  isWebMcpCompatibilityAllowed(webContentsId: number): boolean {
    return this.sessionPolicy.isWebMcpCompatibilityAllowed(webContentsId);
  }

  subscribe(listener: BrowserStateListener): () => void {
    this.listeners.add(listener);
    return () => {
      this.listeners.delete(listener);
    };
  }

  subscribeCopyLink(listener: BrowserCopyLinkListener): () => void {
    this.copyLinkListeners.add(listener);
    return () => {
      this.copyLinkListeners.delete(listener);
    };
  }

  subscribeAnnotationEvents(listener: (event: BrowserAnnotationEvent) => void): () => void {
    return this.annotations.subscribe(listener);
  }

  startAnnotation(input: BrowserAnnotationStartInput): BrowserAnnotationSession {
    return this.annotations.start(input);
  }

  cancelAnnotation(input: BrowserAnnotationCancelInput): void {
    this.annotations.cancel(input);
  }

  syncAnnotationMarkers(input: BrowserAnnotationSyncMarkersInput): void {
    const state = this.states.get(input.threadId);
    if (!state?.tabs.some((tab) => tab.id === input.tabId)) {
      throw new Error("The requested browser tab is not available in this thread.");
    }
    this.annotations.syncMarkers(input);
  }

  resolveAnnotationNavigationTarget(input: {
    threadId: ThreadId;
    tabId?: string;
    annotationId: string;
  }): { readonly tabId: string; readonly url: string } | null {
    const state = this.states.get(input.threadId);
    if (!state) {
      return null;
    }
    const target = this.annotations.resolveNavigationTarget(
      input.threadId,
      input.annotationId,
      input.tabId,
    );
    if (!target || !state.tabs.some((tab) => tab.id === target.tabId)) {
      return null;
    }
    return { tabId: target.tabId, url: target.liveUrl };
  }

  handleAnnotationGuestMessage(sender: WebContents, payload: unknown): void {
    this.annotations.handleGuestMessage(sender, payload);
  }

  isAnnotationInteractive(threadId: ThreadId): boolean {
    return this.annotations.isInteractive(threadId);
  }

  isTrustedRenderer(webContentsId: number): boolean {
    return Boolean(
      this.window && !this.window.isDestroyed() && this.window.webContents.id === webContentsId,
    );
  }

  trackAutomationWindowOpen(
    input: BrowserTabInput,
    listener: BrowserAutomationWindowOpenListener,
  ): () => void {
    const key = buildRuntimeKey(input.threadId, input.tabId);
    const listeners = this.automationWindowOpenListenersByRuntimeKey.get(key) ?? new Set();
    listeners.add(listener);
    this.automationWindowOpenListenersByRuntimeKey.set(key, listeners);
    this.beginAutomationGesture(key);
    let released = false;
    return () => {
      if (released) return;
      released = true;
      listeners.delete(listener);
      if (listeners.size === 0) this.automationWindowOpenListenersByRuntimeKey.delete(key);
      this.endAutomationGesture(key);
      if (listeners.size === 0) this.commitPendingAutomationWindowOpen(key);
    };
  }

  trackAutomationDownload(
    input: BrowserTabInput,
    listener: BrowserAutomationDownloadListener,
  ): () => void {
    const key = buildRuntimeKey(input.threadId, input.tabId);
    const listeners = this.automationDownloadListenersByRuntimeKey.get(key) ?? new Set();
    const humanControlEpoch = this.getAutomationHumanControlEpoch(input.threadId);
    const lease: BrowserAutomationDownloadLease = {
      listener,
      humanControlEpoch,
    };
    listeners.add(lease);
    this.automationDownloadListenersByRuntimeKey.set(key, listeners);
    this.automationSideEffectProvenanceByRuntimeKey.set(key, {
      threadId: input.threadId,
      humanControlEpoch,
    });
    this.beginAutomationGesture(key);
    let released = false;
    return () => {
      if (released) return;
      released = true;
      listeners.delete(lease);
      if (listeners.size === 0) this.automationDownloadListenersByRuntimeKey.delete(key);
      this.endAutomationGesture(key);
    };
  }

  private beginAutomationGesture(key: string): void {
    this.automationGestureDepthByRuntimeKey.set(
      key,
      (this.automationGestureDepthByRuntimeKey.get(key) ?? 0) + 1,
    );
  }

  private endAutomationGesture(key: string): void {
    const nextDepth = Math.max(0, (this.automationGestureDepthByRuntimeKey.get(key) ?? 1) - 1);
    if (nextDepth === 0) {
      this.automationGestureDepthByRuntimeKey.delete(key);
      return;
    }
    this.automationGestureDepthByRuntimeKey.set(key, nextDepth);
  }

  private configureWindowOpenHandling(
    webContents: WebContents,
    context: OAuthPopupContext,
    listenerDisposers: Array<() => void>,
  ): void {
    configureBrowserWindowOpenHandling(webContents, context, listenerDisposers, {
      sessionPolicy: this.sessionPolicy,
      getWindow: () => this.window,
      isAutomationGestureActive: (threadId, tabId) =>
        this.isAutomationGestureActive(threadId, tabId),
      emitAutomationWindowOpen: (event) => this.emitAutomationWindowOpen(event),
      createEmbeddedPopup: (opener, options, url) => this.createEmbeddedPopup(opener, options, url),
      scheduleWindowOpenTab: (input) => this.scheduleWindowOpenTab(input),
      registerOAuthPopupWindow: (popup, popupContext) =>
        this.registerOAuthPopupWindow(popup, popupContext),
    });
  }

  private createEmbeddedPopup(
    opener: OAuthPopupContext,
    options: EmbeddedPopupOptions,
    url: string,
  ): WebContents {
    const state = this.ensureWorkspace(opener.threadId);
    const tab = createBrowserTab(url);
    tab.openerTabId = opener.tabId;
    tab.status = "live";
    tab.isLoading = true;
    const runtime = this.createLiveRuntime(opener.threadId, tab.id, options);
    state.tabs.push(tab);
    runtime.popupOpenerTabId = opener.tabId;
    this.runtimes.set(runtime.key, runtime);
    this.inheritAutomationDownloadProvenance(opener, runtime.key);
    this.clearTabSuspendTimer(opener.threadId, opener.tabId);
    const close = (event: Electron.Event) => {
      event.preventDefault();
      this.closeEmbeddedPopup(runtime);
    };
    const popupEvents: NodeJS.EventEmitter = runtime.webContents;
    popupEvents.on("close", close);
    runtime.listenerDisposers.push(() => popupEvents.removeListener("close", close));

    setImmediate(() => {
      if (this.disposed || this.runtimes.get(runtime.key) !== runtime) return;
      state.activeTabId = tab.id;
      this.markThreadStateChanged(opener.threadId);
      const bounds = this.getVisibleBoundsForThread(opener.threadId);
      if (this.activeThreadId === opener.threadId && bounds) this.attachRuntime(runtime, bounds);
      this.emitState(opener.threadId);
      if (!options.webContents) {
        void runtime.webContents.loadURL(url).catch(() => {});
      }
    });
    return runtime.webContents;
  }

  private closeEmbeddedPopup(runtime: LiveTabRuntime): void {
    if (this.runtimes.get(runtime.key) !== runtime) return;
    const state = this.states.get(runtime.threadId);
    if (!state?.tabs.some((tab) => tab.id === runtime.tabId)) return;
    if (
      state.activeTabId === runtime.tabId &&
      state.tabs.some((tab) => tab.id === runtime.popupOpenerTabId)
    ) {
      state.activeTabId = runtime.popupOpenerTabId!;
    }
    this.closeAutomationTab({ threadId: runtime.threadId, tabId: runtime.tabId });
  }

  private hasEmbeddedPopup(threadId: ThreadId, tabId: string): boolean {
    return [...this.runtimes.values()].some(
      (runtime) => runtime.threadId === threadId && runtime.popupOpenerTabId === tabId,
    );
  }

  private isEmbeddedPopupFamily(threadId: ThreadId, tabId: string): boolean {
    return (
      Boolean(this.runtimes.get(buildRuntimeKey(threadId, tabId))?.popupOpenerTabId) ||
      this.hasEmbeddedPopup(threadId, tabId)
    );
  }

  private findRuntimeContext(webContents: WebContents): OAuthPopupContext | null {
    for (const runtime of this.runtimes.values()) {
      if (runtime.webContents === webContents) {
        return { threadId: runtime.threadId, tabId: runtime.tabId };
      }
    }
    for (const popup of this.popupRuntimes.values()) {
      if (!popup.window.isDestroyed() && popup.window.webContents === webContents) {
        return { threadId: popup.threadId, tabId: popup.tabId };
      }
    }
    return null;
  }

  private handleSessionDownload(input: BrowserSessionDownloadEvent): void {
    if (this.disposed) return;
    const context = this.findRuntimeContext(input.webContents);
    if (!context) {
      return;
    }
    const runtimeKey = buildRuntimeKey(context.threadId, context.tabId);
    const currentHumanEpoch = this.getAutomationHumanControlEpoch(context.threadId);
    const provenance = this.automationSideEffectProvenanceByRuntimeKey.get(runtimeKey);
    if (!provenance || provenance.humanControlEpoch !== currentHumanEpoch) {
      return;
    }

    input.event.preventDefault();
    this.emitAutomationDownload({
      threadId: context.threadId,
      sourceTabId: context.tabId,
    });
  }

  private inheritAutomationDownloadProvenance(opener: OAuthPopupContext, childKey: string): void {
    const provenance = this.automationSideEffectProvenanceByRuntimeKey.get(
      buildRuntimeKey(opener.threadId, opener.tabId),
    );
    if (provenance?.humanControlEpoch === this.getAutomationHumanControlEpoch(opener.threadId)) {
      this.automationSideEffectProvenanceByRuntimeKey.set(childKey, { ...provenance });
    }
  }

  private scheduleWindowOpenTab(input: {
    readonly threadId: ThreadId;
    readonly sourceTabId: string;
    readonly sourceWebContents: WebContents;
    readonly url: string;
    readonly automationGestureActive: boolean;
  }): void {
    if (this.disposed) return;
    const key = buildRuntimeKey(input.threadId, input.sourceTabId);
    if (
      this.pendingWindowOpenTasksByRuntimeKey.has(key) ||
      this.pendingAutomationWindowOpenCommitsByRuntimeKey.has(key)
    )
      return;

    const handle = setImmediate(() => {
      const pending = this.pendingWindowOpenTasksByRuntimeKey.get(key);
      if (!pending || pending.handle !== handle) return;
      this.pendingWindowOpenTasksByRuntimeKey.delete(key);
      if (
        this.disposed ||
        input.sourceWebContents.isDestroyed() ||
        !this.isCurrentWindowOpenSource(input.threadId, input.sourceTabId, input.sourceWebContents)
      ) {
        return;
      }
      const sourceState = this.states.get(input.threadId);
      if (!sourceState?.open || !sourceState.tabs.some((tab) => tab.id === input.sourceTabId)) {
        return;
      }

      if (input.automationGestureActive) {
        const tab = createBrowserTab(normalizeUrlInput(input.url));
        const fallbackTimer = setTimeout(() => {
          this.commitPendingAutomationWindowOpen(key);
        }, BROWSER_AUTOMATION_WINDOW_OPEN_FALLBACK_MS);
        fallbackTimer.unref?.();
        this.pendingAutomationWindowOpenCommitsByRuntimeKey.set(key, {
          threadId: input.threadId,
          sourceTabId: input.sourceTabId,
          sourceWebContents: input.sourceWebContents,
          tab,
          fallbackTimer,
        });
        this.emitAutomationWindowOpen({
          threadId: input.threadId,
          sourceTabId: input.sourceTabId,
          kind: "tab",
          openedTabId: tab.id,
        });
      } else {
        this.newTab({
          threadId: input.threadId,
          url: input.url,
          activate: true,
        });
      }
      if (!input.automationGestureActive) {
        const bounds = this.getVisibleBoundsForThread(input.threadId);
        if (this.activeThreadId === input.threadId && bounds) {
          this.attachActiveTab(input.threadId, bounds);
        }
      }
    });
    handle.unref?.();
    this.pendingWindowOpenTasksByRuntimeKey.set(key, {
      handle,
      sourceWebContents: input.sourceWebContents,
    });
  }

  private isCurrentWindowOpenSource(
    threadId: ThreadId,
    tabId: string,
    webContents: WebContents,
  ): boolean {
    const runtime = this.runtimes.get(buildRuntimeKey(threadId, tabId));
    if (runtime?.webContents === webContents) return true;
    for (const popup of this.popupRuntimes.values()) {
      if (
        popup.threadId === threadId &&
        popup.tabId === tabId &&
        popup.window.webContents === webContents
      ) {
        return true;
      }
    }
    return false;
  }

  private commitPendingAutomationWindowOpen(key: string): void {
    const pending = this.pendingAutomationWindowOpenCommitsByRuntimeKey.get(key);
    if (!pending) return;
    this.pendingAutomationWindowOpenCommitsByRuntimeKey.delete(key);
    clearTimeout(pending.fallbackTimer);
    if (
      this.disposed ||
      pending.sourceWebContents.isDestroyed() ||
      !this.isCurrentWindowOpenSource(
        pending.threadId,
        pending.sourceTabId,
        pending.sourceWebContents,
      )
    ) {
      return;
    }
    const state = this.states.get(pending.threadId);
    if (
      !state?.open ||
      !state.tabs.some((tab) => tab.id === pending.sourceTabId) ||
      state.tabs.some((tab) => tab.id === pending.tab.id)
    ) {
      return;
    }

    state.tabs = [...state.tabs, pending.tab];
    state.activeTabId = pending.tab.id;
    pending.tab.runtimeSurface = "native";
    const openedRuntimeKey = buildRuntimeKey(pending.threadId, pending.tab.id);
    this.automationRuntimeKeys.add(openedRuntimeKey);
    this.inheritAutomationDownloadProvenance(
      { threadId: pending.threadId, tabId: pending.sourceTabId },
      openedRuntimeKey,
    );
    syncThreadLastError(state);
    this.markThreadStateChanged(pending.threadId);
    this.scheduleDeferredStatePublication(key, pending.threadId, true, undefined, pending.tab.id);
  }

  private scheduleDeferredStatePublication(
    key: string,
    threadId: ThreadId,
    reattachActiveTab: boolean,
    rendererGuestToReset?: WebContents,
    initialNavigationTabId?: string,
  ): void {
    if (this.disposed || this.pendingStatePublicationsByKey.has(key)) return;
    const handle = setTimeout(() => {
      const pending = this.pendingStatePublicationsByKey.get(key);
      if (!pending || pending.handle !== handle) return;
      this.pendingStatePublicationsByKey.delete(key);
      if (this.disposed || !this.states.has(threadId)) return;
      if (pending.rendererGuestToReset && !pending.rendererGuestToReset.isDestroyed()) {
        void pending.rendererGuestToReset.loadURL(ABOUT_BLANK_URL).catch(() => {});
      }
      this.emitState(threadId);
      const bounds = pending.reattachActiveTab ? this.getVisibleBoundsForThread(threadId) : null;
      if (pending.reattachActiveTab && this.activeThreadId === threadId && bounds) {
        const initialTabId = pending.initialNavigationTabId;
        const needsInitialNavigation =
          initialTabId !== undefined &&
          this.states.get(threadId)?.activeTabId === initialTabId &&
          !this.runtimes.get(buildRuntimeKey(threadId, initialTabId))?.webContents.getURL();
        this.attachActiveTab(threadId, bounds, { forceLoad: needsInitialNavigation });
      }
    }, BROWSER_DEFERRED_PUBLICATION_DELAY_MS);
    // Keep this timer referenced: an unref'ed Node timer does not reliably wake Electron's main loop after the IPC request drains.
    this.pendingStatePublicationsByKey.set(key, {
      handle,
      threadId,
      reattachActiveTab,
      ...(initialNavigationTabId ? { initialNavigationTabId } : {}),
      ...(rendererGuestToReset ? { rendererGuestToReset } : {}),
    });
  }

  private discardPendingAutomationWindowOpen(key: string): void {
    const pending = this.pendingAutomationWindowOpenCommitsByRuntimeKey.get(key);
    if (!pending) return;
    clearTimeout(pending.fallbackTimer);
    this.pendingAutomationWindowOpenCommitsByRuntimeKey.delete(key);
  }

  private clearPendingWindowOpenTask(threadId: ThreadId, tabId: string): void {
    const key = buildRuntimeKey(threadId, tabId);
    const pending = this.pendingWindowOpenTasksByRuntimeKey.get(key);
    if (pending) {
      clearImmediate(pending.handle);
      this.pendingWindowOpenTasksByRuntimeKey.delete(key);
    }
    this.discardPendingAutomationWindowOpen(key);
    const publication = this.pendingStatePublicationsByKey.get(key);
    if (publication) {
      clearTimeout(publication.handle);
      this.pendingStatePublicationsByKey.delete(key);
    }
  }

  private clearAllPendingWindowOpenTasks(): void {
    for (const pending of this.pendingWindowOpenTasksByRuntimeKey.values()) {
      clearImmediate(pending.handle);
    }
    this.pendingWindowOpenTasksByRuntimeKey.clear();
    for (const pending of this.pendingAutomationWindowOpenCommitsByRuntimeKey.values()) {
      clearTimeout(pending.fallbackTimer);
    }
    this.pendingAutomationWindowOpenCommitsByRuntimeKey.clear();
    for (const pending of this.pendingStatePublicationsByKey.values()) {
      clearTimeout(pending.handle);
    }
    this.pendingStatePublicationsByKey.clear();
  }

  private registerOAuthPopupWindow(popup: BrowserWindow, context: OAuthPopupContext): void {
    if (this.popupRuntimes.has(popup)) {
      return;
    }
    const runtime: OAuthPopupRuntime = {
      ...context,
      window: popup,
      listenerDisposers: [],
    };
    this.popupRuntimes.set(popup, runtime);
    popup.setMenuBarVisibility(false);
    this.configureOAuthPopupRuntime(runtime);
    this.centerPopupWindow(runtime);
  }

  private configureOAuthPopupRuntime(runtime: OAuthPopupRuntime): void {
    configureBrowserOAuthPopupRuntime(runtime, {
      sessionPolicy: this.sessionPolicy,
      markHumanControl: (threadId) => this.markHumanControl(threadId),
      closePopupRuntime: (target) => this.closePopupRuntime(target),
      removePopupRuntime: (target) => this.removePopupRuntime(target),
      configureWindowOpenHandling: (webContents, context, listenerDisposers) =>
        this.configureWindowOpenHandling(webContents, context, listenerDisposers),
    });
  }

  private removePopupRuntime(runtime: OAuthPopupRuntime): void {
    if (this.popupRuntimes.get(runtime.window) !== runtime) {
      return;
    }
    for (const dispose of runtime.listenerDisposers.splice(0)) {
      dispose();
    }
    this.popupRuntimes.delete(runtime.window);
  }

  private closePopupRuntime(runtime: OAuthPopupRuntime): void {
    this.removePopupRuntime(runtime);
    if (!runtime.window.isDestroyed()) {
      runtime.window.destroy();
    }
  }

  private centerPopupWindow(runtime: OAuthPopupRuntime): void {
    centerBrowserPopupWindow(this.window, runtime.window);
  }

  private updatePopupWindowsForThread(threadId: ThreadId): void {
    for (const runtime of this.popupRuntimes.values()) {
      if (runtime.threadId === threadId) {
        this.centerPopupWindow(runtime);
      }
    }
  }

  private closePopupWindowsWhere(shouldClose: (runtime: OAuthPopupRuntime) => boolean): void {
    for (const runtime of Array.from(this.popupRuntimes.values())) {
      if (shouldClose(runtime)) {
        this.closePopupRuntime(runtime);
      }
    }
  }

  private closePopupWindowsForThread(threadId: ThreadId): void {
    this.closePopupWindowsWhere((runtime) => runtime.threadId === threadId);
  }

  private closePopupWindowsForTab(threadId: ThreadId, tabId: string): void {
    this.closePopupWindowsWhere(
      (runtime) => runtime.threadId === threadId && runtime.tabId === tabId,
    );
  }

  private closeAllPopupWindows(): void {
    this.closePopupWindowsWhere(() => true);
  }

  dispose(): void {
    nativeTheme.removeListener("updated", this.updateNativeViewBackgrounds);
    this.disposed = true;
    this.annotations.dispose();
    this.sessionPolicy.dispose();
    this.clearAllPendingWindowOpenTasks();
    for (const timer of this.suspendTimers.values()) {
      clearTimeout(timer);
    }
    this.suspendTimers.clear();
    for (const timer of this.tabSuspendTimers.values()) {
      clearTimeout(timer);
    }
    this.tabSuspendTimers.clear();
    if (this.backgroundAutomationEvictionTimer !== null) {
      clearTimeout(this.backgroundAutomationEvictionTimer);
      this.backgroundAutomationEvictionTimer = null;
    }
    this.detachAttachedRuntime();
    this.destroyAllRuntimes();
    this.closeAllPopupWindows();
    this.pendingRuntimeSyncs.clear();
    this.runtimeLastActiveAtByKey.clear();
    this.rendererOnlyRuntimeKeys.clear();
    this.automationRuntimeKeys.clear();
    this.automationRuntimeProtectedUntilByKey.clear();
    this.listeners.clear();
    this.copyLinkListeners.clear();
    this.states.clear();
    this.previewThreadIds.clear();
    this.occludedThreadIds.clear();
    this.threadVersionById.clear();
    this.snapshotCacheByThreadId.clear();
    this.lastEmittedVersionByThreadId.clear();
    this.humanControlEpochByThreadId.clear();
    this.humanControlListenersByThreadId.clear();
    this.expectedAutomationInputsByRuntimeKey.clear();
    this.automationGestureDepthByRuntimeKey.clear();
    this.automationWindowOpenListenersByRuntimeKey.clear();
    this.automationDownloadListenersByRuntimeKey.clear();
    this.automationSideEffectProvenanceByRuntimeKey.clear();
    this.runtimePageZoomFactors.clear();
    this.window = null;
    this.activeThreadId = null;
    this.activeBounds = null;
    this.activeBoundsThreadId = null;
    this.activePageZoomFactor = 1;
    this.activePageZoomThreadId = null;
    this.attachedBoundsSignature = null;
    this.runtimeSyncFlushScheduled = false;
  }

  getPerformanceSnapshot(): BrowserPerformanceSnapshot {
    this.perfCounters.warmInactiveRuntimeCount = this.countWarmInactiveRuntimes();
    return {
      counters: { ...this.perfCounters },
      trackedProcessIds: this.getTrackedProcessIds(),
    };
  }

  getAutomationHumanControlEpoch(threadId: ThreadId): number {
    return this.humanControlEpochByThreadId.get(threadId) ?? 0;
  }

  private humanBrowserOperations = 0;

  isHumanBrowserOperationActive(): boolean {
    return this.humanBrowserOperations > 0;
  }

  beginHumanBrowserOperation(): () => void {
    this.humanBrowserOperations += 1;
    for (const threadId of this.states.keys()) this.markHumanControl(threadId);
    let released = false;
    return () => {
      if (released) return;
      released = true;
      this.humanBrowserOperations -= 1;
    };
  }

  subscribeAutomationHumanControl(
    threadId: ThreadId,
    listener: BrowserHumanControlListener,
  ): () => void {
    let listeners = this.humanControlListenersByThreadId.get(threadId);
    if (!listeners) {
      listeners = new Set();
      this.humanControlListenersByThreadId.set(threadId, listeners);
    }
    listeners.add(listener);
    return () => {
      listeners?.delete(listener);
      if (listeners?.size === 0) this.humanControlListenersByThreadId.delete(threadId);
    };
  }

  prepareAutomationTab(input: BrowserAutomationPrepareTabInput): ThreadBrowserState {
    const hadExistingTab = (this.states.get(input.threadId)?.tabs.length ?? 0) > 0;
    const state = this.ensureWorkspace(input.threadId, input.url);
    let tab = input.reuse || !hadExistingTab ? this.getActiveTab(state) : null;
    if (!tab) {
      tab = createBrowserTab(normalizeUrlInput(input.url));
      state.tabs = [...state.tabs, tab];
    }

    this.claimAutomationTab(input.threadId, tab);

    if (input.url !== undefined) {
      const nextUrl = normalizeUrlInput(input.url);
      tab.url = nextUrl;
      tab.title = defaultTitleForUrl(nextUrl);
      tab.lastCommittedUrl = null;
      tab.lastError = null;
    }
    state.open = true;
    state.activeTabId = tab.id;
    syncThreadLastError(state);
    this.markThreadStateChanged(input.threadId);
    this.emitState(input.threadId);
    return this.snapshotThreadState(input.threadId, state);
  }

  selectAutomationTab(input: BrowserTabInput): ThreadBrowserState {
    const state = this.states.get(input.threadId);
    const tab = state ? this.getTab(state, input.tabId) : null;
    if (!state?.open || !tab) {
      throw new Error("The requested browser tab is not available in this thread.");
    }

    let didChange = false;
    didChange = this.claimAutomationTab(input.threadId, tab) || didChange;
    if (state.activeTabId !== tab.id) {
      state.activeTabId = tab.id;
      didChange = true;
    }
    didChange = syncThreadLastError(state) || didChange;
    if (didChange) {
      this.markThreadStateChanged(input.threadId);
      this.emitState(input.threadId);
    }
    return this.snapshotThreadState(input.threadId, state);
  }

  prepareAutomationNavigation(input: BrowserAutomationPrepareNavigationInput): ThreadBrowserState {
    const state = this.states.get(input.threadId);
    const tab = state ? this.getTab(state, input.tabId) : null;
    if (!state?.open || !tab) {
      throw new Error("The requested browser tab is not available in this thread.");
    }
    this.claimAutomationTab(input.threadId, tab);
    const nextUrl = normalizeUrlInput(input.url);
    tab.url = nextUrl;
    tab.title = defaultTitleForUrl(nextUrl);
    tab.lastCommittedUrl = null;
    tab.lastError = null;
    state.activeTabId = tab.id;
    syncThreadLastError(state);
    this.markThreadStateChanged(input.threadId);
    this.emitState(input.threadId);
    return this.snapshotThreadState(input.threadId, state);
  }

  getVisibleAutomationRuntime(input: BrowserTabInput): BrowserAutomationVisibleRuntime {
    const state = this.states.get(input.threadId);
    const tab = state ? this.getTab(state, input.tabId) : null;
    if (!state?.open || !tab) {
      throw new Error("The requested browser tab is not available in this thread.");
    }
    if (state.activeTabId !== tab.id) {
      throw new Error("The requested browser tab is not the visible tab for this thread.");
    }

    const runtime = this.runtimes.get(buildRuntimeKey(input.threadId, tab.id));
    if (!runtime || runtime.webContents.isDestroyed()) {
      throw new Error("The visible browser page is not ready yet.");
    }
    if (runtime.ownsWebContents) {
      if (
        !runtime.view ||
        !this.window ||
        this.activeThreadId !== input.threadId ||
        this.attachedRuntimeKey !== runtime.key ||
        this.getVisibleBoundsForThread(input.threadId) === null
      ) {
        throw new Error("The requested native browser page is not currently visible.");
      }
      return {
        threadId: input.threadId,
        tabId: tab.id,
        webContents: runtime.webContents,
        expectAgentInput: (signal) => this.expectAutomationInput(input.threadId, tab.id, signal),
      };
    }
    if (
      this.window &&
      (this.activeThreadId !== input.threadId ||
        this.attachedRuntimeKey !== runtime.key ||
        this.getVisibleBoundsForThread(input.threadId) === null ||
        runtime.webContents.hostWebContents?.id !== this.window.webContents.id)
    ) {
      throw new Error("The requested browser webview is not currently visible.");
    }
    return {
      threadId: input.threadId,
      tabId: tab.id,
      webContents: runtime.webContents,
      expectAgentInput: (signal) => this.expectAutomationInput(input.threadId, tab.id, signal),
    };
  }

  async getCookieImportRuntime(input: BrowserTabInput): Promise<BrowserAutomationVisibleRuntime> {
    const state = this.states.get(input.threadId);
    const tab = state ? this.getTab(state, input.tabId) : null;
    if (!state?.open || !tab || state.activeTabId !== tab.id) {
      throw new Error("The cookie import tab is no longer selected.");
    }
    this.clearSuspendTimer(input.threadId);
    const runtime = this.ensureLiveRuntime(input.threadId, tab.id);
    if (!runtime.webContents.getURL()) await this.loadTab(input.threadId, tab.id, { runtime });
    return {
      threadId: input.threadId,
      tabId: tab.id,
      webContents: runtime.webContents,
      expectAgentInput: (signal) => this.expectAutomationInput(input.threadId, tab.id, signal),
    };
  }

  async getAutomationRuntime(
    input: BrowserTabInput,
    options: { readonly restore?: boolean } = {},
  ): Promise<BrowserAutomationVisibleRuntime> {
    const state = this.states.get(input.threadId);
    const tab = state ? this.getTab(state, input.tabId) : null;
    if (!state?.open || !tab) {
      throw new Error("The requested browser tab is not available in this thread.");
    }
    if (state.activeTabId !== tab.id) {
      throw new Error("The requested browser tab is not the active tab for this thread.");
    }

    const didChange = this.claimAutomationTab(input.threadId, tab);
    const runtime = this.ensureLiveRuntime(input.threadId, tab.id);
    this.noteAutomationRuntimeUse(runtime.key);
    const expectedUrl = normalizeUrlInput(tab.lastCommittedUrl ?? tab.url);
    const currentUrl = this.sessionPolicy.resolveDisplayUrl(runtime.webContents.getURL());
    if ((options.restore ?? true) && (currentUrl.length === 0 || currentUrl !== expectedUrl)) {
      await this.loadTab(input.threadId, tab.id, { force: true, runtime });
    } else if (!(options.restore ?? true) && currentUrl.length === 0) {
      // A fresh WebContentsView has no main frame until its first load; bootstrap an inert document so CDP Page.navigate sees lifecycle events.
      await runtime.webContents.loadURL(ABOUT_BLANK_URL);
      tab.url = expectedUrl;
      tab.title = defaultTitleForUrl(expectedUrl);
      tab.lastCommittedUrl = null;
      tab.lastError = null;
    } else {
      this.queueRuntimeStateSync(input.threadId, tab.id);
    }
    if (didChange) {
      this.markThreadStateChanged(input.threadId);
      this.emitState(input.threadId);
    }
    return {
      threadId: input.threadId,
      tabId: tab.id,
      webContents: runtime.webContents,
      expectAgentInput: (signal) => this.expectAutomationInput(input.threadId, tab.id, signal),
    };
  }

  closeAutomationTab(input: BrowserTabInput): ThreadBrowserState {
    const state = this.states.get(input.threadId);
    const tab = state ? this.getTab(state, input.tabId) : null;
    if (!state?.open || !tab) {
      throw new Error("The requested browser tab is not available in this thread.");
    }

    this.closePopupWindowsForTab(input.threadId, input.tabId);
    const runtime = this.runtimes.get(buildRuntimeKey(input.threadId, input.tabId));
    const preservesRendererGuest = Boolean(
      runtime &&
      !runtime.ownsWebContents &&
      state.tabs.some((candidate) => candidate.id !== input.tabId),
    );
    const defersFinalRendererRemoval = Boolean(
      runtime && !runtime.ownsWebContents && !preservesRendererGuest,
    );
    this.destroyRuntime(input.threadId, input.tabId, {
      preserveRendererDebugger: preservesRendererGuest,
    });
    this.annotations.clearProjection(input.threadId, input.tabId);
    this.rendererOnlyRuntimeKeys.delete(buildRuntimeKey(input.threadId, input.tabId));
    this.automationRuntimeKeys.delete(buildRuntimeKey(input.threadId, input.tabId));
    state.tabs = state.tabs.filter((candidate) => candidate.id !== input.tabId);
    if (state.activeTabId === input.tabId) {
      state.activeTabId = state.tabs.at(-1)?.id ?? null;
    }
    syncThreadLastError(state);
    this.markThreadStateChanged(input.threadId);
    if (defersFinalRendererRemoval) {
      // Removing a live <webview> from an IPC state callback while a close unwinds can deadlock Electron; publish on the next frame.
      this.scheduleDeferredStatePublication(
        buildRuntimeKey(input.threadId, input.tabId),
        input.threadId,
        false,
        runtime?.webContents,
      );
    } else {
      const bounds = this.getVisibleBoundsForThread(input.threadId);
      if (this.activeThreadId === input.threadId && state.activeTabId && bounds) {
        this.attachActiveTab(input.threadId, bounds);
      }
      this.emitState(input.threadId);
    }
    return this.snapshotThreadState(input.threadId, state);
  }

  open(input: BrowserOpenInput): ThreadBrowserState {
    const previousState = this.states.get(input.threadId);
    const nextInitialUrl = input.initialUrl ? normalizeUrlInput(input.initialUrl) : null;
    const previousActiveTab = previousState ? this.getActiveTab(previousState) : null;
    const willNavigateExistingTab =
      nextInitialUrl !== null &&
      previousActiveTab !== null &&
      previousActiveTab.url !== nextInitialUrl;
    if (previousState?.open !== true && !willNavigateExistingTab) {
      this.markHumanControl(input.threadId);
    }
    const state = this.ensureWorkspace(input.threadId, input.initialUrl);
    const didChange = !state.open;
    state.open = true;
    const activeTab = nextInitialUrl ? this.getActiveTab(state) : null;
    if (nextInitialUrl && activeTab && activeTab.url !== nextInitialUrl) {
      return this.navigate({
        threadId: input.threadId,
        tabId: activeTab.id,
        url: nextInitialUrl,
      });
    }

    const nextDidChange = syncThreadLastError(state) || didChange;

    if (
      this.activeBounds &&
      this.activeBoundsThreadId === input.threadId &&
      (this.activeThreadId === null || this.activeThreadId === input.threadId)
    ) {
      const visibleTab = this.getActiveTab(state);
      if (!isBlankBrowserTabUrl(visibleTab)) {
        this.activateThread(input.threadId, this.activeBounds);
      }
    }

    if (nextDidChange) {
      this.markThreadStateChanged(input.threadId);
    }
    this.emitState(input.threadId);
    return this.snapshotThreadState(input.threadId, state);
  }

  close(input: BrowserThreadInput): ThreadBrowserState {
    this.tearDownThread(input);

    const state = this.getOrCreateState(input.threadId);
    state.open = false;
    state.activeTabId = null;
    state.tabs = [];
    state.lastError = null;
    this.markThreadStateChanged(input.threadId);
    this.lastEmittedVersionByThreadId.delete(input.threadId);
    this.emitState(input.threadId);
    return this.snapshotThreadState(input.threadId, state);
  }

  forgetThread(input: BrowserThreadInput): void {
    this.tearDownThread(input);
    this.states.delete(input.threadId);
    this.threadVersionById.delete(input.threadId);
    this.snapshotCacheByThreadId.delete(input.threadId);
    this.lastEmittedVersionByThreadId.delete(input.threadId);
    this.humanControlEpochByThreadId.delete(input.threadId);
    this.previewThreadIds.delete(input.threadId);
  }

  private tearDownThread(input: BrowserThreadInput): void {
    this.occludedThreadIds.delete(input.threadId);
    this.markHumanControl(input.threadId);
    this.clearSuspendTimer(input.threadId);
    this.resetRuntimePageZoomForThread(input.threadId);

    if (this.activeThreadId === input.threadId) {
      this.detachAttachedRuntime();
      this.activeThreadId = null;
    }
    this.clearActiveBoundsForThread(input.threadId);
    this.closePopupWindowsForThread(input.threadId);

    const existingState = this.states.get(input.threadId);
    this.destroyThreadRuntimes(input.threadId);
    for (const tab of existingState?.tabs ?? []) {
      this.annotations.clearProjection(input.threadId, tab.id);
      this.rendererOnlyRuntimeKeys.delete(buildRuntimeKey(input.threadId, tab.id));
      this.automationRuntimeKeys.delete(buildRuntimeKey(input.threadId, tab.id));
    }
  }

  hide(input: BrowserThreadInput): void {
    const wasOccluded = this.occludedThreadIds.delete(input.threadId);
    const state = this.states.get(input.threadId);
    if (!state) {
      this.previewThreadIds.delete(input.threadId);
      this.clearActiveBoundsForThread(input.threadId);
      return;
    }
    const activeTab = this.getActiveTab(state);
    const keepsAgentRuntimeAlive = Boolean(
      activeTab && this.automationRuntimeKeys.has(buildRuntimeKey(input.threadId, activeTab.id)),
    );
    if (!keepsAgentRuntimeAlive) {
      this.markHumanControl(input.threadId);
    }
    this.resetRuntimePageZoomForThread(input.threadId);
    this.clearActiveBoundsForThread(input.threadId);
    if (this.activeThreadId === input.threadId) {
      this.detachAttachedRuntime();
      this.activeThreadId = null;
    } else if (wasOccluded && activeTab) {
      const runtime = this.runtimes.get(buildRuntimeKey(input.threadId, activeTab.id));
      if (runtime) this.setRuntimeViewHidden(runtime, true);
    }

    if (!state.open) {
      return;
    }

    this.scheduleThreadSuspend(input.threadId);
    this.enforceBackgroundAutomationRuntimeBudget();
  }

  getState(input: BrowserThreadInput): ThreadBrowserState {
    const state = this.states.get(input.threadId);
    return state
      ? this.snapshotThreadState(input.threadId, state)
      : defaultThreadBrowserState(input.threadId);
  }

  setPanelBounds(input: BrowserSetPanelBoundsInput): void {
    this.perfCounters.setPanelBoundsCalls += 1;
    if (input.occluded) this.occludedThreadIds.add(input.threadId);
    else this.occludedThreadIds.delete(input.threadId);
    const previewChanged = this.previewThreadIds.has(input.threadId) !== (input.preview === true);
    if (input.preview) this.previewThreadIds.add(input.threadId);
    else this.previewThreadIds.delete(input.threadId);
    if (previewChanged) this.attachedBoundsSignature = null;
    const state = this.states.get(input.threadId) ?? defaultThreadBrowserState(input.threadId);
    const nextBounds = normalizeBounds(input.bounds);
    const nextPageZoomFactor = nextBounds
      ? normalizeBrowserPageZoomFactor(input.pageZoomFactor)
      : 1;
    const nextBoundsSignature = browserPresentationSignature(nextBounds, nextPageZoomFactor);
    const activeTabId = this.getActiveTab(state)?.id ?? null;
    const activeRuntimeKey = activeTabId ? buildRuntimeKey(input.threadId, activeTabId) : null;
    const activeRuntime = activeRuntimeKey ? this.runtimes.get(activeRuntimeKey) : null;
    const surface =
      activeTabId && this.isNativeAutomationTab(input.threadId, activeTabId)
        ? "native"
        : input.surface;
    if (surface === "native" && activeRuntimeKey) {
      this.rendererOnlyRuntimeKeys.delete(activeRuntimeKey);
    }
    const requiresRenderer = activeRuntimeKey
      ? this.rendererOnlyRuntimeKeys.has(activeRuntimeKey)
      : false;
    if (
      state.open &&
      nextBounds === null &&
      (surface === "renderer" || requiresRenderer) &&
      activeRuntime &&
      !activeRuntime.ownsWebContents
    ) {
      this.perfCounters.setPanelBoundsNoopSkips += 1;
      return;
    }
    const previousBounds = this.getVisibleBoundsForThread(input.threadId);
    if (
      state.open &&
      nextBounds &&
      activeRuntime &&
      (previousBounds?.width !== nextBounds.width ||
        previousBounds?.height !== nextBounds.height ||
        this.getVisiblePageZoomFactor(input.threadId) !== nextPageZoomFactor ||
        previewChanged)
    ) {
      this.clearRuntimeViewportOverride(activeRuntime);
    }
    this.setActivePageZoomFactor(input.threadId, nextPageZoomFactor);
    this.setActiveBounds(input.threadId, nextBounds);

    if (!state.open || nextBounds === null) {
      this.resetRuntimePageZoomForThread(input.threadId);
      if (this.activeThreadId === input.threadId) {
        this.detachAttachedRuntime(input.occluded ? (previousBounds ?? undefined) : undefined);
        this.activeThreadId = null;
        if (state.open && input.occluded === true) {
          this.clearSuspendTimer(input.threadId);
        } else {
          this.scheduleThreadSuspend(input.threadId);
        }
      }
      return;
    }

    if (
      surface === "renderer" &&
      activeTabId &&
      activeRuntimeKey &&
      activeRuntime?.ownsWebContents
    ) {
      // Destroying the WebContents here drops CDP and makes in-flight agent tools miss the host.
      this.promoteTabToRendererSurface(input.threadId, activeTabId);
      this.activateThreadForPendingRenderer(input.threadId, nextBounds, 1);
      return;
    }

    if (
      surface === "native" &&
      !requiresRenderer &&
      activeTabId &&
      activeRuntime &&
      !activeRuntime.ownsWebContents
    ) {
      this.destroyRuntime(input.threadId, activeTabId);
      const activeTab = this.getTab(state, activeTabId);
      if (activeTab) {
        activeTab.runtimeSurface = "native";
        suspendTabState(activeTab);
        this.markThreadStateChanged(input.threadId);
      }
      this.attachedRuntimeKey = null;
      this.attachedBoundsSignature = null;
    }

    if ((surface === "renderer" || requiresRenderer) && activeTabId && !activeRuntime) {
      if (activeRuntimeKey) this.rendererOnlyRuntimeKeys.add(activeRuntimeKey);
      this.activateThreadForPendingRenderer(input.threadId, nextBounds, nextPageZoomFactor);
      return;
    }

    if (
      this.activeThreadId === input.threadId &&
      this.attachedRuntimeKey === activeRuntimeKey &&
      this.attachedBoundsSignature === nextBoundsSignature
    ) {
      this.perfCounters.setPanelBoundsNoopSkips += 1;
      return;
    }

    this.updatePopupWindowsForThread(input.threadId);

    if (this.activeThreadId === input.threadId) {
      if (activeRuntimeKey && this.attachedRuntimeKey === activeRuntimeKey) {
        const runtime = this.runtimes.get(activeRuntimeKey);
        if (runtime) {
          this.perfCounters.setPanelBoundsViewportUpdates += 1;
          this.attachRuntime(runtime, nextBounds, nextPageZoomFactor);
          return;
        }
      }
      this.attachActiveTab(input.threadId, nextBounds, { pageZoomFactor: nextPageZoomFactor });
      return;
    }

    this.activateThread(input.threadId, nextBounds, nextPageZoomFactor);
  }

  attachWebview(input: BrowserAttachWebviewInput, hostWebContentsId: number): ThreadBrowserState {
    const state = this.states.get(input.threadId);
    const tab = state ? this.getTab(state, input.tabId) : null;
    if (!state?.open || !tab) {
      throw new Error("The requested browser tab is not available in this thread.");
    }
    if (state.activeTabId !== tab.id) {
      throw new Error("A visible browser webview can only attach to the active tab.");
    }
    const webContents = electronWebContents.fromId(input.webContentsId);
    if (!webContents || webContents.isDestroyed()) {
      throw new Error("The visible browser webview is not available.");
    }
    if (
      webContents.getType() !== "webview" ||
      webContents.hostWebContents?.id !== hostWebContentsId ||
      (this.window !== null && hostWebContentsId !== this.window.webContents.id) ||
      webContents.session !== electronSession.fromPartition(BROWSER_SESSION_PARTITION)
    ) {
      throw new Error("The browser webview does not belong to this Qooqi window and partition.");
    }

    if (this.isNativeAutomationTab(input.threadId, tab.id)) {
      return this.snapshotThreadState(input.threadId, state);
    }

    this.promoteTabToRendererSurface(input.threadId, tab.id);

    const key = buildRuntimeKey(input.threadId, tab.id);
    const existingRendererRuntime = this.findRendererRuntimeByWebContentsId(webContents.id);
    if (existingRendererRuntime && existingRendererRuntime.key !== key) {
      this.destroyRuntime(existingRendererRuntime.threadId, existingRendererRuntime.tabId, {
        preserveRendererDebugger: true,
        annotationReason: "replaced",
      });
    }

    const existing = this.runtimes.get(key);
    if (existing?.webContents.id !== webContents.id) {
      if (existing) {
        if (!existing.ownsWebContents && !existing.webContents.isDestroyed()) {
          throw new Error("This browser tab is already attached to another visible webview.");
        }
        this.destroyRuntime(input.threadId, tab.id, {
          preserveAutomationDownloadTracking: true,
          annotationReason: "replaced",
        });
      }
      const runtime: LiveTabRuntime = {
        key,
        threadId: input.threadId,
        tabId: tab.id,
        webContents,
        view: null,
        ownsWebContents: false,
        listenerDisposers: [],
      };
      this.configureRuntimeWebContents(runtime);
      this.runtimes.set(key, runtime);
    }
    this.rendererOnlyRuntimeKeys.add(key);

    const bounds = this.getVisibleBoundsForThread(input.threadId);
    const runtime = this.runtimes.get(key);
    if (runtime && bounds) {
      this.attachRuntime(runtime, bounds);
    }

    const expectedUrl = normalizeUrlInput(tab.lastCommittedUrl ?? tab.url);
    const requiresLocalPreviewBootstrap =
      isLocalFileUrl(expectedUrl) &&
      this.sessionPolicy.resolveDisplayUrl(webContents.getURL()) !== expectedUrl;
    if (requiresLocalPreviewBootstrap) {
      void this.loadTab(input.threadId, tab.id, {
        force: true,
        ...(runtime ? { runtime } : {}),
      });
      return this.snapshotThreadState(input.threadId, state);
    }

    const didChange =
      tab.status !== LIVE_TAB_STATUS || tab.lastError !== null || tab.runtimeSurface !== "renderer";
    tab.status = LIVE_TAB_STATUS;
    tab.lastError = null;
    tab.runtimeSurface = "renderer";
    const nextDidChange = syncThreadLastError(state) || didChange;
    if (nextDidChange) {
      this.markThreadStateChanged(input.threadId);
    }
    this.queueRuntimeStateSync(input.threadId, tab.id);
    if (nextDidChange) {
      this.emitState(input.threadId);
    }
    return this.snapshotThreadState(input.threadId, state);
  }

  detachWebview(input: BrowserDetachWebviewInput): void {
    const state = this.states.get(input.threadId);
    const tab = state ? this.getTab(state, input.tabId) : null;
    if (!state || !tab) {
      return;
    }

    const runtime = this.runtimes.get(buildRuntimeKey(input.threadId, input.tabId));
    if (!runtime || runtime.ownsWebContents || runtime.webContents.id !== input.webContentsId) {
      return;
    }

    this.destroyRuntime(input.threadId, input.tabId);
    this.rendererOnlyRuntimeKeys.delete(buildRuntimeKey(input.threadId, input.tabId));
    const didChange = suspendTabState(tab) || syncThreadLastError(state);
    if (didChange) {
      this.markThreadStateChanged(input.threadId);
      this.emitState(input.threadId);
    }
  }

  navigate(input: BrowserNavigateInput): ThreadBrowserState {
    this.markHumanControl(input.threadId);
    const state = this.ensureWorkspace(input.threadId);
    const tab = this.resolveTab(state, input.tabId);
    const nextUrl = normalizeUrlInput(input.url);
    tab.url = nextUrl;
    tab.title = defaultTitleForUrl(nextUrl);
    tab.lastCommittedUrl = null;
    tab.lastError = null;
    syncThreadLastError(state);
    this.markThreadStateChanged(input.threadId);

    const runtime = this.runtimes.get(buildRuntimeKey(input.threadId, tab.id));
    if (runtime) {
      const bounds = this.getVisibleBoundsForThread(input.threadId);
      if (state.activeTabId === tab.id && bounds) {
        this.attachRuntime(runtime, bounds);
      }
      void this.loadTab(input.threadId, tab.id, { force: true, runtime });
    } else if (
      this.activeThreadId === input.threadId &&
      !this.rendererOnlyRuntimeKeys.has(buildRuntimeKey(input.threadId, tab.id))
    ) {
      const nextRuntime = this.ensureLiveRuntime(input.threadId, tab.id);
      this.clearSuspendTimer(input.threadId);
      const bounds = this.getVisibleBoundsForThread(input.threadId);
      if (state.activeTabId === tab.id && bounds) {
        this.attachRuntime(nextRuntime, bounds);
      }
      void this.loadTab(input.threadId, tab.id, { force: true, runtime: nextRuntime });
    }

    this.emitState(input.threadId);
    return this.snapshotThreadState(input.threadId, state);
  }

  reload(input: BrowserTabInput): ThreadBrowserState {
    this.markHumanControl(input.threadId);
    const state = this.ensureWorkspace(input.threadId);
    const tab = this.resolveTab(state, input.tabId);
    const runtime = this.runtimes.get(buildRuntimeKey(input.threadId, tab.id));
    if (runtime) {
      runtime.webContents.reload();
    } else if (this.activeThreadId === input.threadId) {
      this.resumeThread(input.threadId);
      void this.loadTab(input.threadId, tab.id, { force: true });
    }
    return this.snapshotThreadState(input.threadId, state);
  }

  goBack(input: BrowserTabInput): ThreadBrowserState {
    this.markHumanControl(input.threadId);
    const runtime = this.runtimes.get(buildRuntimeKey(input.threadId, input.tabId));
    if (runtime && canWebContentsGoBack(runtime.webContents)) {
      runtime.webContents.goBack();
    }
    return this.getState({ threadId: input.threadId });
  }

  goForward(input: BrowserTabInput): ThreadBrowserState {
    this.markHumanControl(input.threadId);
    const runtime = this.runtimes.get(buildRuntimeKey(input.threadId, input.tabId));
    if (runtime && canWebContentsGoForward(runtime.webContents)) {
      runtime.webContents.goForward();
    }
    return this.getState({ threadId: input.threadId });
  }

  newTab(input: BrowserNewTabInput): ThreadBrowserState {
    this.markHumanControl(input.threadId);
    const state = this.ensureWorkspace(input.threadId);
    const tab = createBrowserTab(normalizeUrlInput(input.url));
    state.tabs = [...state.tabs, tab];
    if (input.activate !== false || !state.activeTabId) {
      state.activeTabId = tab.id;
    }

    if (this.activeThreadId === input.threadId) {
      this.resumeThread(input.threadId);
      const bounds = this.getVisibleBoundsForThread(input.threadId);
      if (state.activeTabId === tab.id && bounds) {
        this.attachActiveTab(input.threadId, bounds, { forceLoad: true });
      }
    } else {
      tab.status = "suspended";
    }

    syncThreadLastError(state);
    this.markThreadStateChanged(input.threadId);
    this.emitState(input.threadId);
    return this.snapshotThreadState(input.threadId, state);
  }

  closeTab(input: BrowserTabInput): ThreadBrowserState {
    this.markHumanControl(input.threadId);
    const state = this.ensureWorkspace(input.threadId);
    let nextTabs = state.tabs.filter((tab) => tab.id !== input.tabId);
    if (nextTabs.length === state.tabs.length) {
      return this.snapshotThreadState(input.threadId, state);
    }

    this.closePopupWindowsForTab(input.threadId, input.tabId);
    this.destroyRuntime(input.threadId, input.tabId);
    this.annotations.clearProjection(input.threadId, input.tabId);
    this.rendererOnlyRuntimeKeys.delete(buildRuntimeKey(input.threadId, input.tabId));
    this.automationRuntimeKeys.delete(buildRuntimeKey(input.threadId, input.tabId));
    state.tabs = state.tabs.filter((tab) => tab.id !== input.tabId);
    nextTabs = state.tabs;

    if (nextTabs.length === 0) {
      const replacementTab = createBrowserTab();
      state.tabs = [replacementTab];
      state.activeTabId = replacementTab.id;
      state.lastError = null;

      this.markThreadStateChanged(input.threadId);
      this.emitState(input.threadId);
      return this.snapshotThreadState(input.threadId, state);
    }

    if (!state.activeTabId || state.activeTabId === input.tabId) {
      state.activeTabId = nextTabs[Math.max(0, nextTabs.length - 1)]?.id ?? null;
    }

    const bounds = this.getVisibleBoundsForThread(input.threadId);
    if (this.activeThreadId === input.threadId && bounds) {
      this.attachActiveTab(input.threadId, bounds);
    }

    syncThreadLastError(state);
    this.markThreadStateChanged(input.threadId);
    this.emitState(input.threadId);
    return this.snapshotThreadState(input.threadId, state);
  }

  selectTab(input: BrowserTabInput): ThreadBrowserState {
    this.markHumanControl(input.threadId);
    const state = this.ensureWorkspace(input.threadId);
    const tab = this.resolveTab(state, input.tabId);
    this.activateTab(input.threadId, state, tab);

    if (this.activeThreadId === input.threadId) {
      this.resumeThread(input.threadId);
      const bounds = this.getVisibleBoundsForThread(input.threadId);
      if (bounds) {
        this.attachActiveTab(input.threadId, bounds);
      }
    }

    return this.snapshotThreadState(input.threadId, state);
  }

  openDevTools(input: BrowserTabInput): void {
    this.markHumanControl(input.threadId);
    const state = this.ensureWorkspace(input.threadId);
    const tab = this.resolveTab(state, input.tabId);
    this.activateTab(input.threadId, state, tab);

    this.resumeThread(input.threadId);
    const runtime = this.ensureLiveRuntime(input.threadId, tab.id);
    const bounds = this.getVisibleBoundsForThread(input.threadId);
    if (bounds) {
      this.attachActiveTab(input.threadId, bounds);
    }
    runtime.webContents.openDevTools({ mode: "detach" });
  }

  private async captureScreenshotPng(input: BrowserTabInput): Promise<{
    name: string;
    pngBytes: Buffer;
  }> {
    const state = this.ensureWorkspace(input.threadId);
    const tab = this.resolveTab(state, input.tabId);
    this.activateTab(input.threadId, state, tab);

    this.resumeThread(input.threadId);
    const wasSuspended = tab.status === SUSPENDED_TAB_STATUS;
    const runtime = this.ensureLiveRuntime(input.threadId, tab.id);
    const webContents = runtime.webContents;
    const expectedUrl = normalizeUrlInput(tab.lastCommittedUrl ?? tab.url);
    const currentUrl = this.sessionPolicy.resolveDisplayUrl(webContents.getURL());
    const bounds = this.getVisibleBoundsForThread(input.threadId);
    if (bounds) {
      this.attachActiveTab(input.threadId, bounds);
    }

    if (wasSuspended || currentUrl.length === 0 || currentUrl !== expectedUrl) {
      await this.loadTab(input.threadId, tab.id, { runtime });
    } else {
      this.queueRuntimeStateSync(input.threadId, tab.id);
    }

    const pngBytes = (await webContents.capturePage()).toPNG();
    if (pngBytes.byteLength === 0) {
      throw new Error("Couldn't capture a browser screenshot.");
    }

    return {
      name: screenshotFileNameForUrl(tab.lastCommittedUrl ?? tab.url),
      pngBytes,
    };
  }

  async captureScreenshot(input: BrowserTabInput): Promise<BrowserCaptureScreenshotResult> {
    const { name, pngBytes } = await this.captureScreenshotPng(input);
    const bytes = sliceTightUint8Array(pngBytes);

    return {
      name,
      mimeType: "image/png",
      sizeBytes: bytes.byteLength,
      bytes,
    };
  }

  private async capturePreviewJpegBuffer(input: BrowserTabInput): Promise<Buffer | null> {
    const state = this.states.get(input.threadId);
    const runtime = this.runtimes.get(buildRuntimeKey(input.threadId, input.tabId));
    if (
      (!this.previewThreadIds.has(input.threadId) && !this.occludedThreadIds.has(input.threadId)) ||
      !state?.open ||
      state.activeTabId !== input.tabId ||
      !runtime ||
      runtime.webContents.isDestroyed()
    )
      return null;
    const image = await runtime.webContents
      .capturePage(undefined, { stayHidden: true, stayAwake: true })
      .catch(() => null);
    if (
      this.runtimes.get(runtime.key) !== runtime ||
      (!this.previewThreadIds.has(input.threadId) && !this.occludedThreadIds.has(input.threadId)) ||
      state.activeTabId !== input.tabId ||
      !image ||
      image.isEmpty()
    )
      return null;
    const thumbnail =
      this.previewThreadIds.has(input.threadId) && image.getSize().width > 640
        ? image.resize({ width: 640 })
        : image;
    return thumbnail.toJPEG(70);
  }

  async capturePreview(input: BrowserTabInput): Promise<string | null> {
    const jpeg = await this.capturePreviewJpegBuffer(input);
    if (!jpeg) return null;
    return `data:image/jpeg;base64,${jpeg.toString("base64")}`;
  }

  async capturePreviewWire(
    input: BrowserTabInput & { readonly lastHash?: string },
  ): Promise<BrowserPreviewWireResult> {
    const jpeg = await this.capturePreviewJpegBuffer(input);
    if (!jpeg) return null;
    const hash = hashBytesHex(jpeg);
    if (typeof input.lastHash === "string" && input.lastHash === hash) {
      return { kind: "unchanged" };
    }
    return {
      kind: "frame",
      hash,
      jpeg: sliceTightUint8Array(jpeg),
    };
  }

  // navigator.clipboard can reject with "Document is not focused" while the native page holds focus, so copy goes through main.
  copyLink(input: BrowserTabInput): void {
    this.copyTabLink(input.threadId, input.tabId);
  }

  async copyScreenshotToClipboard(input: BrowserTabInput): Promise<void> {
    const { pngBytes } = await this.captureScreenshotPng(input);
    const image = nativeImage.createFromBuffer(pngBytes);
    if (image.isEmpty()) {
      throw new Error("Couldn't copy a browser screenshot to the clipboard.");
    }
    clipboard.writeImage(image);
  }

  private activateThread(
    threadId: ThreadId,
    bounds: BrowserPanelBounds,
    pageZoomFactor = this.getVisiblePageZoomFactor(threadId),
  ): void {
    const previousThreadId = this.activeThreadId;
    if (this.activeThreadId && this.activeThreadId !== threadId) {
      this.resetRuntimePageZoomForThread(this.activeThreadId);
      this.scheduleThreadSuspend(this.activeThreadId);
    }

    this.activeThreadId = threadId;
    this.activeBounds = bounds;
    this.activeBoundsThreadId = threadId;
    this.setActivePageZoomFactor(threadId, pageZoomFactor);
    if (previousThreadId && previousThreadId !== threadId) {
      this.updatePopupWindowsForThread(previousThreadId);
    }
    this.resumeThread(threadId);
    this.attachActiveTab(threadId, bounds, { pageZoomFactor });
    this.updatePopupWindowsForThread(threadId);
  }

  private isNativeAutomationTab(threadId: ThreadId, tabId: string): boolean {
    const state = this.states.get(threadId);
    return (
      this.automationRuntimeKeys.has(buildRuntimeKey(threadId, tabId)) &&
      state !== undefined &&
      this.getTab(state, tabId)?.runtimeSurface === "native"
    );
  }

  private promoteTabToRendererSurface(threadId: ThreadId, tabId: string): void {
    const key = buildRuntimeKey(threadId, tabId);
    const runtime = this.runtimes.get(key);
    if (runtime?.ownsWebContents && runtime.view) {
      this.setRuntimeViewHidden(runtime, true);
    }
    if (this.attachedRuntimeKey === key) {
      this.attachedRuntimeKey = null;
      this.attachedBoundsSignature = null;
    }
    this.rendererOnlyRuntimeKeys.add(key);
    const state = this.states.get(threadId);
    const tab = state ? this.getTab(state, tabId) : null;
    if (tab && tab.runtimeSurface !== "renderer") {
      tab.runtimeSurface = "renderer";
      this.markThreadStateChanged(threadId);
      this.emitState(threadId);
    }
  }

  private activateThreadForPendingRenderer(
    threadId: ThreadId,
    bounds: BrowserPanelBounds,
    pageZoomFactor = this.getVisiblePageZoomFactor(threadId),
  ): void {
    const previousThreadId = this.activeThreadId;
    if (previousThreadId && previousThreadId !== threadId) {
      this.resetRuntimePageZoomForThread(previousThreadId);
      this.scheduleThreadSuspend(previousThreadId);
      this.updatePopupWindowsForThread(previousThreadId);
    }
    this.activeThreadId = threadId;
    this.activeBounds = bounds;
    this.activeBoundsThreadId = threadId;
    this.setActivePageZoomFactor(threadId, pageZoomFactor);
    this.clearSuspendTimer(threadId);
    this.updatePopupWindowsForThread(threadId);
  }

  private setActiveBounds(threadId: ThreadId, bounds: BrowserPanelBounds | null): void {
    if (!bounds) {
      this.clearActiveBoundsForThread(threadId);
      return;
    }
    this.activeBounds = bounds;
    this.activeBoundsThreadId = threadId;
  }

  private clearActiveBoundsForThread(threadId: ThreadId): void {
    if (this.activeBoundsThreadId !== threadId) {
      return;
    }
    this.activeBounds = null;
    this.activeBoundsThreadId = null;
    this.clearActivePageZoomForThread(threadId);
  }

  private getVisibleBoundsForThread(threadId: ThreadId): BrowserPanelBounds | null {
    return this.activeBoundsThreadId === threadId ? this.activeBounds : null;
  }

  private setActivePageZoomFactor(threadId: ThreadId, pageZoomFactor: number): void {
    this.activePageZoomThreadId = threadId;
    this.activePageZoomFactor = normalizeBrowserPageZoomFactor(pageZoomFactor);
  }

  private clearActivePageZoomForThread(threadId: ThreadId): void {
    if (this.activePageZoomThreadId !== threadId) {
      return;
    }
    this.activePageZoomThreadId = null;
    this.activePageZoomFactor = 1;
  }

  private getVisiblePageZoomFactor(threadId: ThreadId): number {
    return this.activePageZoomThreadId === threadId ? this.activePageZoomFactor : 1;
  }

  private setRuntimePageZoomFactor(runtime: LiveTabRuntime, pageZoomFactor: number): void {
    const nextPageZoomFactor = normalizeBrowserPageZoomFactor(pageZoomFactor);
    if (this.runtimePageZoomFactors.get(runtime.key) === nextPageZoomFactor) {
      return;
    }

    try {
      runtime.webContents.setZoomFactor(nextPageZoomFactor);
    } catch {}
    this.runtimePageZoomFactors.set(runtime.key, nextPageZoomFactor);
  }

  private clearRuntimeViewportOverride(runtime: LiveTabRuntime): void {
    if (runtime.webContents.isDestroyed() || !runtime.webContents.debugger.isAttached()) return;
    // browser_resize can temporarily reset guest zoom to 100%. Reapply the
    // requested panel zoom even when it matches the last cached presentation.
    this.runtimePageZoomFactors.delete(runtime.key);
    void runtime.webContents.debugger
      .sendCommand("Emulation.clearDeviceMetricsOverride")
      .catch(() => {});
  }

  private resetRuntimePageZoomForThread(threadId: ThreadId): void {
    for (const runtime of this.runtimes.values()) {
      if (runtime.threadId === threadId) {
        this.setRuntimePageZoomFactor(runtime, 1);
      }
    }
    if (this.activePageZoomThreadId === threadId) {
      this.activePageZoomFactor = 1;
    }
  }

  private resumeThread(threadId: ThreadId): void {
    const state = this.ensureWorkspace(threadId);
    if (!state.open) {
      return;
    }

    this.clearSuspendTimer(threadId);
    const activeTab = this.getActiveTab(state);
    let didChange = this.suspendInactiveTabs(threadId, activeTab?.id ?? null);

    // Only resume the visible tab. Waking every tab can fan out into several
    // Chromium renderer processes and background page activity at once.
    for (const tab of state.tabs) {
      if (tab.id !== activeTab?.id) {
        continue;
      }
      const runtimeKey = buildRuntimeKey(threadId, tab.id);
      if (this.rendererOnlyRuntimeKeys.has(runtimeKey)) {
        const rendererRuntime = this.runtimes.get(runtimeKey);
        if (!rendererRuntime || rendererRuntime.ownsWebContents) {
          if (rendererRuntime?.ownsWebContents) this.destroyRuntime(threadId, tab.id);
          continue;
        }
      }
      const wasSuspended = tab.status === SUSPENDED_TAB_STATUS;
      const runtime = this.ensureLiveRuntime(threadId, tab.id);
      if (wasSuspended && this.shouldRestoreSuspendedTab(runtime)) {
        void this.loadTab(threadId, tab.id, { force: true, runtime });
      } else {
        didChange =
          syncTabStateFromRuntime(state, tab, runtime.webContents, (url) =>
            this.sessionPolicy.resolveDisplayUrl(url),
          ) || didChange;
      }
    }

    didChange = syncThreadLastError(state) || didChange;
    if (didChange) {
      this.markThreadStateChanged(threadId);
      this.emitState(threadId);
    }
    this.enforceBackgroundAutomationRuntimeBudget();
  }

  private noteAutomationRuntimeUse(key: string): void {
    const now = Date.now();
    this.runtimeLastActiveAtByKey.set(key, now);
    this.automationRuntimeProtectedUntilByKey.set(
      key,
      now + BROWSER_AUTOMATION_RUNTIME_USE_GRACE_MS,
    );
    this.enforceBackgroundAutomationRuntimeBudget();
  }

  private getRuntimeBudgetDeps(): BrowserRuntimeBudgetDeps {
    return {
      runtimes: this.runtimes,
      popupRuntimes: this.popupRuntimes,
      states: this.states,
      automationRuntimeKeys: this.automationRuntimeKeys,
      automationRuntimeProtectedUntilByKey: this.automationRuntimeProtectedUntilByKey,
      runtimeLastActiveAtByKey: this.runtimeLastActiveAtByKey,
      getAttachedRuntimeKey: () => this.attachedRuntimeKey,
      getActiveThreadId: () => this.activeThreadId,
      isEmbeddedPopupFamily: (threadId, tabId) => this.isEmbeddedPopupFamily(threadId, tabId),
      getTab: (state, tabId) => this.getTab(state, tabId),
      destroyRuntime: (threadId, tabId) => this.destroyRuntime(threadId, tabId),
      markThreadStateChanged: (threadId) => this.markThreadStateChanged(threadId),
      emitState: (threadId) => this.emitState(threadId),
      recordBudgetEviction: () => {
        this.perfCounters.inactiveTabBudgetEvictions += 1;
      },
    };
  }

  private enforceLiveTabRuntimeBudget(): void {
    evictLiveTabRuntimeBudget(this.getRuntimeBudgetDeps());
  }

  private enforceBackgroundAutomationRuntimeBudget(): void {
    if (this.disposed) return;
    this.enforceLiveTabRuntimeBudget();
    if (this.backgroundAutomationEvictionTimer !== null) {
      clearTimeout(this.backgroundAutomationEvictionTimer);
      this.backgroundAutomationEvictionTimer = null;
    }

    const nextRetryMs = evictBackgroundAutomationRuntimeBudget(this.getRuntimeBudgetDeps());
    if (nextRetryMs === null) return;

    this.backgroundAutomationEvictionTimer = setTimeout(() => {
      this.backgroundAutomationEvictionTimer = null;
      this.enforceBackgroundAutomationRuntimeBudget();
    }, nextRetryMs);
    this.backgroundAutomationEvictionTimer.unref();
  }

  private suspendInactiveTabs(threadId: ThreadId, activeTabId: string | null): boolean {
    return suspendInactiveThreadTabs(threadId, activeTabId, {
      states: this.states,
      runtimes: this.runtimes,
      runtimeLastActiveAtByKey: this.runtimeLastActiveAtByKey,
      isEmbeddedPopupFamily: (targetThreadId, tabId) =>
        this.isEmbeddedPopupFamily(targetThreadId, tabId),
      clearTabSuspendTimer: (targetThreadId, tabId) =>
        this.clearTabSuspendTimer(targetThreadId, tabId),
      scheduleInactiveTabSuspend: (targetThreadId, tabId) =>
        this.scheduleInactiveTabSuspend(targetThreadId, tabId),
      destroyRuntime: (targetThreadId, tabId) => this.destroyRuntime(targetThreadId, tabId),
      recordBudgetEviction: () => {
        this.perfCounters.inactiveTabBudgetEvictions += 1;
      },
    });
  }

  private scheduleThreadSuspend(threadId: ThreadId): void {
    const state = this.states.get(threadId);
    if (!state?.open || this.activeThreadId === threadId) {
      return;
    }

    this.clearSuspendTimer(threadId);
    const timer = setTimeout(() => {
      this.suspendThread(threadId);
      this.suspendTimers.delete(threadId);
    }, BROWSER_THREAD_SUSPEND_DELAY_MS);
    timer.unref();
    this.suspendTimers.set(threadId, timer);
  }

  private suspendThread(threadId: ThreadId): void {
    const state = this.states.get(threadId);
    if (!state || this.activeThreadId === threadId) {
      return;
    }

    let didChange = false;
    for (const tab of state.tabs) {
      if (this.isEmbeddedPopupFamily(threadId, tab.id)) continue;
      if (
        tab.id === state.activeTabId &&
        this.automationRuntimeKeys.has(buildRuntimeKey(threadId, tab.id))
      ) {
        continue;
      }
      this.destroyRuntime(threadId, tab.id);
      didChange = suspendTabState(tab) || didChange;
    }

    didChange = syncThreadLastError(state) || didChange;
    if (didChange) {
      this.markThreadStateChanged(threadId);
      this.emitState(threadId);
    }
    this.enforceBackgroundAutomationRuntimeBudget();
  }

  private clearSuspendTimer(threadId: ThreadId): void {
    const existing = this.suspendTimers.get(threadId);
    if (!existing) {
      return;
    }
    clearTimeout(existing);
    this.suspendTimers.delete(threadId);
  }

  private scheduleInactiveTabSuspend(threadId: ThreadId, tabId: string): void {
    if (this.isEmbeddedPopupFamily(threadId, tabId)) return;
    const key = buildRuntimeKey(threadId, tabId);
    if (this.tabSuspendTimers.has(key)) {
      return;
    }

    this.perfCounters.inactiveTabSuspendScheduled += 1;
    const delayMs = this.resolveInactiveTabSuspendDelay(threadId);
    const timer = setTimeout(() => {
      this.tabSuspendTimers.delete(key);
      const state = this.states.get(threadId);
      const tab = state ? this.getTab(state, tabId) : null;
      if (!state || !tab) {
        return;
      }

      this.destroyRuntime(threadId, tabId);
      const didChange = suspendTabState(tab) || syncThreadLastError(state);
      if (didChange) {
        this.markThreadStateChanged(threadId);
        this.emitState(threadId);
      }
    }, delayMs);
    timer.unref();
    this.tabSuspendTimers.set(key, timer);
  }

  private clearTabSuspendTimer(threadId: ThreadId, tabId: string): void {
    const key = buildRuntimeKey(threadId, tabId);
    const existing = this.tabSuspendTimers.get(key);
    if (!existing) {
      return;
    }

    clearTimeout(existing);
    this.tabSuspendTimers.delete(key);
    this.perfCounters.inactiveTabSuspendCancelled += 1;
  }

  private attachActiveTab(
    threadId: ThreadId,
    bounds: BrowserPanelBounds,
    options: { forceLoad?: boolean; pageZoomFactor?: number } = {},
  ): void {
    const state = this.ensureWorkspace(threadId);
    const activeTab = this.getActiveTab(state);
    if (!activeTab) {
      return;
    }

    this.suspendInactiveTabs(threadId, activeTab.id);
    const runtimeKey = buildRuntimeKey(threadId, activeTab.id);
    if (this.rendererOnlyRuntimeKeys.has(runtimeKey)) {
      const rendererRuntime = this.runtimes.get(runtimeKey);
      if (!rendererRuntime || rendererRuntime.ownsWebContents) {
        if (rendererRuntime?.ownsWebContents) this.destroyRuntime(threadId, activeTab.id);
        this.activateThreadForPendingRenderer(
          threadId,
          bounds,
          options.pageZoomFactor ?? this.getVisiblePageZoomFactor(threadId),
        );
        return;
      }
    }
    const wasSuspended = activeTab.status === SUSPENDED_TAB_STATUS;
    const runtime = this.ensureLiveRuntime(threadId, activeTab.id);
    this.attachRuntime(
      runtime,
      bounds,
      options.pageZoomFactor ?? this.getVisiblePageZoomFactor(threadId),
    );
    const shouldLoadProjectedUrl =
      options.forceLoad || (wasSuspended && this.shouldRestoreSuspendedTab(runtime));
    if (shouldLoadProjectedUrl) {
      void this.loadTab(threadId, activeTab.id, {
        force: true,
        runtime,
      });
    } else {
      this.syncRuntimeState(threadId, activeTab.id);
    }
  }

  private shouldRestoreSuspendedTab(runtime: LiveTabRuntime): boolean {
    if (!this.automationRuntimeKeys.has(runtime.key)) return true;
    const toolIsActing =
      (this.automationRuntimeProtectedUntilByKey.get(runtime.key) ?? 0) > Date.now();
    return !toolIsActing && runtime.webContents.getURL().length === 0;
  }

  private attachRuntime(
    runtime: LiveTabRuntime,
    bounds: BrowserPanelBounds,
    pageZoomFactor = this.getVisiblePageZoomFactor(runtime.threadId),
  ): void {
    const window = this.window;
    this.setRuntimePageZoomFactor(runtime, pageZoomFactor);
    if (!window) {
      return;
    }

    if (this.previewThreadIds.has(runtime.threadId) && runtime.view) {
      if (this.attachedRuntimeKey !== runtime.key) this.detachAttachedRuntime();
      this.parkHiddenRuntime(runtime, bounds);
      this.attachedRuntimeKey = runtime.key;
      this.attachedBoundsSignature = browserPresentationSignature(bounds, pageZoomFactor);
      return;
    }

    const nextBoundsSignature = browserPresentationSignature(bounds, pageZoomFactor);
    this.runtimeLastActiveAtByKey.set(runtime.key, Date.now());
    if (!runtime.ownsWebContents) {
      if (this.attachedRuntimeKey && this.attachedRuntimeKey !== runtime.key) {
        this.detachAttachedRuntime();
      }
      this.attachedRuntimeKey = runtime.key;
      this.attachedBoundsSignature = nextBoundsSignature;
      this.updatePopupWindowsForThread(runtime.threadId);
      this.enforceBackgroundAutomationRuntimeBudget();
      return;
    }
    if (!runtime.view) {
      this.attachedRuntimeKey = runtime.key;
      this.attachedBoundsSignature = nextBoundsSignature;
      this.updatePopupWindowsForThread(runtime.threadId);
      this.enforceBackgroundAutomationRuntimeBudget();
      return;
    }
    runtime.view.setBorderRadius(0);
    if (this.attachedRuntimeKey === runtime.key) {
      this.setRuntimeViewHidden(runtime, false);
      this.bringRuntimeViewToFront(runtime);
      if (this.attachedBoundsSignature === nextBoundsSignature) {
        return;
      }
      runtime.view.setBounds(bounds);
      this.attachedBoundsSignature = nextBoundsSignature;
      this.updatePopupWindowsForThread(runtime.threadId);
      return;
    }

    // Hiding the outgoing page first left a frame with neither page, flashing the dark backdrop on tab switch.
    runtime.view.setBounds(bounds);
    this.bringRuntimeViewToFront(runtime);
    this.setRuntimeViewHidden(runtime, false);
    this.detachAttachedRuntime();
    this.attachedRuntimeKey = runtime.key;
    this.attachedBoundsSignature = nextBoundsSignature;
    this.updatePopupWindowsForThread(runtime.threadId);
    this.enforceBackgroundAutomationRuntimeBudget();
  }

  private bringRuntimeViewToFront(runtime: LiveTabRuntime): void {
    const window = this.window;
    if (!window || !runtime.view) {
      return;
    }

    // Electron reorders an existing child in place. Removing it first drops
    // native focus even when the user is already interacting with this page.
    window.contentView.addChildView(runtime.view);
  }

  private detachAttachedRuntime(occludedBounds?: BrowserPanelBounds): void {
    if (!this.window || this.window.isDestroyed() || !this.attachedRuntimeKey) {
      this.attachedRuntimeKey = null;
      this.attachedBoundsSignature = null;
      return;
    }

    const runtime = this.runtimes.get(this.attachedRuntimeKey);
    if (runtime?.view) {
      this.setRuntimeViewHidden(runtime, true, occludedBounds);
      if (!this.automationRuntimeKeys.has(runtime.key)) {
        this.window.contentView.removeChildView(runtime.view);
      }
    }
    this.attachedRuntimeKey = null;
    this.attachedBoundsSignature = null;
  }

  private setRuntimeViewHidden(
    runtime: LiveTabRuntime,
    hidden: boolean,
    occludedBounds?: BrowserPanelBounds,
  ): void {
    if (!runtime.view || runtime.webContents.isDestroyed()) {
      return;
    }
    const keepRenderingInBackground = hidden && this.automationRuntimeKeys.has(runtime.key);
    if (keepRenderingInBackground) {
      this.parkHiddenRuntime(runtime, occludedBounds ?? BACKGROUND_AUTOMATION_BOUNDS);
      return;
    }
    const nativeView = runtime.view as typeof runtime.view & NativeBrowserViewVisibility;
    nativeView.setVisible?.(!hidden);
    if (hidden) {
      runtime.view.setBounds({ x: 0, y: 0, width: 0, height: 0 });
    }
  }

  private parkHiddenRuntime(runtime: LiveTabRuntime, bounds: BrowserPanelBounds): void {
    const window = this.window;
    if (!window || window.isDestroyed() || !runtime.view || runtime.webContents.isDestroyed())
      return;
    // A hidden in-bounds view can produce its first capture; an off-window view
    // may never paint. Hide before attaching or moving to prevent a visible flash.
    runtime.view.setVisible(false);
    window.contentView.removeChildView(runtime.view);
    window.contentView.addChildView(runtime.view, 0);
    runtime.view.setBounds({ ...bounds, x: 0, y: 0 });
  }

  private ensureLiveRuntime(threadId: ThreadId, tabId: string): LiveTabRuntime {
    const key = buildRuntimeKey(threadId, tabId);
    this.clearTabSuspendTimer(threadId, tabId);
    const existing = this.runtimes.get(key);
    if (existing) {
      if (existing.webContents.isDestroyed()) {
        this.destroyRuntime(threadId, tabId);
      } else {
        return existing;
      }
    }

    if (this.rendererOnlyRuntimeKeys.has(key)) {
      throw new Error("This tab requires its renderer-owned browser webview.");
    }

    const runtime = this.createLiveRuntime(threadId, tabId);
    this.runtimes.set(key, runtime);
    const state = this.ensureWorkspace(threadId);
    const tab = this.getTab(state, tabId);
    if (tab) {
      const didChange = tab.status !== "live" || tab.lastError !== null;
      tab.status = "live";
      tab.lastError = null;
      syncThreadLastError(state);
      if (didChange) {
        this.markThreadStateChanged(threadId);
      }
    }
    return runtime;
  }

  private claimAutomationTab(threadId: ThreadId, tab: BrowserTabState): boolean {
    const key = buildRuntimeKey(threadId, tab.id);
    this.automationRuntimeKeys.add(key);
    this.automationRuntimeProtectedUntilByKey.set(
      key,
      Date.now() + BROWSER_AUTOMATION_RUNTIME_USE_GRACE_MS,
    );

    const runtime = this.runtimes.get(key);
    const rendererGuestAlive = Boolean(
      runtime && !runtime.ownsWebContents && !runtime.webContents.isDestroyed(),
    );
    if (rendererGuestAlive) {
      if (tab.runtimeSurface !== "renderer") {
        tab.runtimeSurface = "renderer";
        return true;
      }
      return false;
    }
    if (runtime?.ownsWebContents && !runtime.webContents.isDestroyed()) {
      return false;
    }

    this.rendererOnlyRuntimeKeys.delete(key);
    let didChange = false;
    if (tab.runtimeSurface !== "native") {
      tab.runtimeSurface = "native";
      didChange = true;
    }

    if (runtime && !runtime.ownsWebContents) {
      this.destroyRuntime(threadId, tab.id, {
        preserveAutomationDownloadTracking: true,
        annotationReason: "replaced",
      });
      didChange = suspendTabState(tab) || didChange;
    }
    return didChange;
  }

  private createLiveRuntime(
    threadId: ThreadId,
    tabId: string,
    popupOptions?: EmbeddedPopupOptions,
  ): LiveTabRuntime {
    const view = new WebContentsView({
      ...(popupOptions?.webContents ? { webContents: popupOptions.webContents } : {}),
      webPreferences: {
        ...popupOptions?.webPreferences,
        focusOnNavigation: false,
        partition: BROWSER_SESSION_PARTITION,
        contextIsolation: true,
        nodeIntegration: false,
        sandbox: true,
        ...(this.options.annotationPreloadPath
          ? { preload: this.options.annotationPreloadPath }
          : {}),
      },
    });
    view.setBackgroundColor(nativeTheme.shouldUseDarkColors ? "#181818" : "#ffffff");
    const runtime: LiveTabRuntime = {
      key: buildRuntimeKey(threadId, tabId),
      threadId,
      tabId,
      webContents: view.webContents,
      view,
      ownsWebContents: true,
      listenerDisposers: [],
    };
    if (this.window && !popupOptions?.webContents) {
      // Size the new blank view before hiding it; initially hidden Electron
      // views otherwise keep a zero-sized renderer. No site has loaded yet.
      this.window.contentView.addChildView(view);
      view.setBounds({ ...BACKGROUND_AUTOMATION_BOUNDS });
    }
    if (this.window) {
      this.parkHiddenRuntime(runtime, BACKGROUND_AUTOMATION_BOUNDS);
    }
    this.configureRuntimeWebContents(runtime);
    return runtime;
  }

  private configureRuntimeWebContents(runtime: LiveTabRuntime): void {
    configureBrowserRuntimeWebContents(runtime, {
      options: this.options,
      sessionPolicy: this.sessionPolicy,
      annotations: this.annotations,
      states: this.states,
      runtimes: this.runtimes,
      getActiveThreadId: () => this.activeThreadId,
      getTab: (state, tabId) => this.getTab(state, tabId),
      configureWindowOpenHandling: (webContents, context, listenerDisposers) =>
        this.configureWindowOpenHandling(webContents, context, listenerDisposers),
      consumeExpectedAutomationInput: (threadId, tabId, actual) =>
        this.consumeExpectedAutomationInput(threadId, tabId, actual),
      markHumanControl: (threadId) => this.markHumanControl(threadId),
      copyTabLink: (threadId, tabId) => this.copyTabLink(threadId, tabId),
      queueRuntimeStateSync: (threadId, tabId, faviconUrls) =>
        this.queueRuntimeStateSync(threadId, tabId, faviconUrls),
      markThreadStateChanged: (threadId) => this.markThreadStateChanged(threadId),
      emitState: (threadId) => this.emitState(threadId),
      closeEmbeddedPopup: (target) => this.closeEmbeddedPopup(target),
      destroyRuntime: (threadId, tabId) => this.destroyRuntime(threadId, tabId),
      getVisibleBoundsForThread: (threadId) => this.getVisibleBoundsForThread(threadId),
      attachActiveTab: (threadId, bounds) => this.attachActiveTab(threadId, bounds),
    });
  }

  private async loadTab(
    threadId: ThreadId,
    tabId: string,
    options: { force?: boolean; runtime?: LiveTabRuntime } = {},
  ): Promise<void> {
    const state = this.ensureWorkspace(threadId);
    const tab = this.getTab(state, tabId);
    if (!tab) {
      return;
    }

    const runtime = options.runtime ?? this.ensureLiveRuntime(threadId, tabId);
    const webContents = runtime.webContents;
    const nextUrl = normalizeUrlInput(
      options.force === true ? tab.url : (tab.lastCommittedUrl ?? tab.url),
    );
    const currentUrl = this.sessionPolicy.resolveDisplayUrl(webContents.getURL());
    const shouldLoad = options.force === true || currentUrl !== nextUrl || currentUrl.length === 0;

    if (!shouldLoad) {
      this.queueRuntimeStateSync(threadId, tabId);
      return;
    }

    tab.url = nextUrl;
    tab.status = "live";
    tab.isLoading = true;
    tab.lastError = null;
    syncThreadLastError(state);
    this.markThreadStateChanged(threadId);
    this.emitState(threadId);

    try {
      await webContents.loadURL(this.sessionPolicy.resolveRuntimeUrl(nextUrl));
      this.queueRuntimeStateSync(threadId, tabId);
    } catch (error) {
      if (isAbortedNavigationError(error)) {
        this.queueRuntimeStateSync(threadId, tabId);
        return;
      }

      tab.isLoading = false;
      tab.lastError = "Couldn't open this page.";
      syncThreadLastError(state);
      this.markThreadStateChanged(threadId);
      this.emitState(threadId);
    }
  }

  private syncRuntimeState(threadId: ThreadId, tabId: string, faviconUrls?: string[]): void {
    this.perfCounters.syncRuntimeStateCalls += 1;
    const state = this.states.get(threadId);
    const tab = state ? this.getTab(state, tabId) : null;
    const runtime = this.runtimes.get(buildRuntimeKey(threadId, tabId));
    if (!state || !tab || !runtime) {
      return;
    }

    const didChange = syncTabStateFromRuntime(
      state,
      tab,
      runtime.webContents,
      (url) => this.sessionPolicy.resolveDisplayUrl(url),
      faviconUrls,
    );
    const nextDidChange = syncThreadLastError(state) || didChange;
    if (nextDidChange) {
      this.markThreadStateChanged(threadId);
      this.emitState(threadId);
    }
  }

  private queueRuntimeStateSync(threadId: ThreadId, tabId: string, faviconUrls?: string[]): void {
    const key = buildRuntimeKey(threadId, tabId);
    const existing = this.pendingRuntimeSyncs.get(key);
    const nextPendingSync: PendingRuntimeSync = {
      threadId,
      tabId,
    };
    const nextFaviconUrls = faviconUrls ?? existing?.faviconUrls;
    if (nextFaviconUrls !== undefined) {
      nextPendingSync.faviconUrls = nextFaviconUrls;
    }
    this.pendingRuntimeSyncs.set(key, nextPendingSync);

    if (this.runtimeSyncFlushScheduled) {
      return;
    }

    this.runtimeSyncFlushScheduled = true;
    queueMicrotask(() => {
      this.runtimeSyncFlushScheduled = false;
      if (this.pendingRuntimeSyncs.size === 0) {
        return;
      }

      this.perfCounters.runtimeSyncQueueFlushes += 1;
      const pendingSyncs = [...this.pendingRuntimeSyncs.values()];
      this.pendingRuntimeSyncs.clear();
      for (const pendingSync of pendingSyncs) {
        this.syncRuntimeState(pendingSync.threadId, pendingSync.tabId, pendingSync.faviconUrls);
      }
    });
  }

  private destroyThreadRuntimes(threadId: ThreadId): void {
    const state = this.states.get(threadId);
    if (!state) {
      return;
    }

    for (const tab of state.tabs) {
      this.destroyRuntime(threadId, tab.id);
    }
  }

  private destroyAllRuntimes(): void {
    for (const runtime of Array.from(this.runtimes.values())) {
      this.destroyRuntime(runtime.threadId, runtime.tabId);
      const state = this.states.get(runtime.threadId);
      const tab = state ? this.getTab(state, runtime.tabId) : null;
      if (tab && suspendTabState(tab)) this.markThreadStateChanged(runtime.threadId);
    }
  }

  private destroyRuntime(
    threadId: ThreadId,
    tabId: string,
    options: {
      readonly preserveRendererDebugger?: boolean;
      readonly preserveAutomationDownloadTracking?: boolean;
      readonly annotationReason?: "detached" | "destroyed" | "replaced";
    } = {},
  ): void {
    const key = buildRuntimeKey(threadId, tabId);
    for (const child of Array.from(this.runtimes.values())) {
      if (child.threadId === threadId && child.popupOpenerTabId === tabId) {
        this.closeEmbeddedPopup(child);
      }
    }
    const preserveAutomationDownloadTracking =
      options.preserveAutomationDownloadTracking === true &&
      (this.automationDownloadListenersByRuntimeKey.has(key) ||
        this.automationSideEffectProvenanceByRuntimeKey.has(key));
    this.clearPendingWindowOpenTask(threadId, tabId);
    this.clearTabSuspendTimer(threadId, tabId);
    this.pendingRuntimeSyncs.delete(key);
    this.runtimeLastActiveAtByKey.delete(key);
    this.automationRuntimeProtectedUntilByKey.delete(key);
    this.expectedAutomationInputsByRuntimeKey.delete(key);
    this.automationWindowOpenListenersByRuntimeKey.delete(key);
    if (!preserveAutomationDownloadTracking) {
      this.automationGestureDepthByRuntimeKey.delete(key);
      this.automationDownloadListenersByRuntimeKey.delete(key);
      this.automationSideEffectProvenanceByRuntimeKey.delete(key);
    }
    const runtime = this.runtimes.get(key);
    if (!runtime) {
      return;
    }
    this.setRuntimePageZoomFactor(runtime, 1);
    this.annotations.handleRuntimeDetached(
      threadId,
      tabId,
      runtime.webContents.id,
      options.annotationReason ?? (runtime.webContents.isDestroyed() ? "destroyed" : "detached"),
    );

    if (this.attachedRuntimeKey === key) {
      this.detachAttachedRuntime();
    }

    if (runtime.view && this.window && !this.window.isDestroyed()) {
      try {
        this.window.contentView.removeChildView(runtime.view);
      } catch {}
    }

    this.runtimes.delete(key);
    this.runtimePageZoomFactors.delete(key);
    const webContents = runtime.webContents;
    for (const disposeListener of runtime.listenerDisposers.splice(0)) {
      disposeListener();
    }
    if (!webContents.isDestroyed()) {
      if (
        webContents.debugger.isAttached() &&
        (runtime.ownsWebContents || !options.preserveRendererDebugger)
      ) {
        try {
          webContents.debugger.detach();
        } catch {}
      }
      if (runtime.ownsWebContents) {
        webContents.close({ waitForBeforeUnload: false });
      }
      // Forcing physical destruction on final close can wedge Electron while the tool IPC unwinds; detach CDP and reset the guest instead.
    }
  }

  private findRendererRuntimeByWebContentsId(webContentsId: number): LiveTabRuntime | null {
    for (const runtime of this.runtimes.values()) {
      if (!runtime.ownsWebContents && runtime.webContents.id === webContentsId) {
        return runtime;
      }
    }
    return null;
  }

  private findRuntimeByWebContentsId(webContentsId: number): LiveTabRuntime | null {
    for (const runtime of this.runtimes.values()) {
      if (runtime.webContents.id === webContentsId) return runtime;
    }
    return null;
  }

  private toAnnotationRuntime(runtime: LiveTabRuntime | null): BrowserAnnotationRuntime | null {
    if (!runtime || runtime.webContents.isDestroyed()) return null;
    return {
      threadId: runtime.threadId,
      tabId: runtime.tabId,
      webContents: runtime.webContents,
    };
  }

  private getOrCreateState(threadId: ThreadId): ThreadBrowserState {
    const existing = this.states.get(threadId);
    if (existing) {
      return existing;
    }

    const initial = defaultThreadBrowserState(threadId);
    this.states.set(threadId, initial);
    this.threadVersionById.set(threadId, 0);
    return initial;
  }

  private markThreadStateChanged(threadId: ThreadId): void {
    const state = this.states.get(threadId);
    if (!state) return;
    const nextVersion = (this.threadVersionById.get(threadId) ?? 0) + 1;
    this.threadVersionById.set(threadId, nextVersion);
    state.version = nextVersion;
  }

  private markHumanControl(threadId: ThreadId): void {
    this.options.onHumanControl?.(threadId);
    const state = this.states.get(threadId);
    const activeTab = state ? this.getActiveTab(state) : null;
    if (activeTab) {
      this.runtimeLastActiveAtByKey.set(buildRuntimeKey(threadId, activeTab.id), Date.now());
    }
    this.humanControlEpochByThreadId.set(
      threadId,
      (this.humanControlEpochByThreadId.get(threadId) ?? 0) + 1,
    );
    for (const [key, provenance] of this.automationSideEffectProvenanceByRuntimeKey) {
      if (provenance.threadId === threadId) {
        this.automationSideEffectProvenanceByRuntimeKey.delete(key);
      }
    }
    for (const listener of Array.from(this.humanControlListenersByThreadId.get(threadId) ?? [])) {
      try {
        listener();
      } catch {}
    }
  }

  private expectAutomationInput(
    threadId: ThreadId,
    tabId: string,
    signal: BrowserAutomationExpectedInput,
  ): () => void {
    const key = buildRuntimeKey(threadId, tabId);
    const now = Date.now();
    // CDP dispatches CSS pixels; Electron reports zoomed widget coordinates.
    const zoom = this.runtimes.get(key)?.webContents.getZoomFactor() ?? 1;
    const pending: PendingBrowserAutomationInput = {
      signal:
        signal.kind === "mouse" ? { ...signal, x: signal.x * zoom, y: signal.y * zoom } : signal,
      expiresAt: now + 1_000,
    };
    const current = (this.expectedAutomationInputsByRuntimeKey.get(key) ?? [])
      .filter((entry) => entry.expiresAt > now)
      .slice(-63);
    this.expectedAutomationInputsByRuntimeKey.set(key, [...current, pending]);
    this.beginAutomationGesture(key);
    let released = false;
    return () => {
      if (released) return;
      released = true;
      const releaseTime = Date.now();
      const remaining = (this.expectedAutomationInputsByRuntimeKey.get(key) ?? []).filter(
        (entry) => entry.expiresAt > releaseTime,
      );
      if (remaining.includes(pending)) {
        // sendCommand resolves when CDP accepts, but Electron may emit before-mouse-event a turn later; keep this one-shot signal briefly.
        pending.expiresAt = Math.min(
          pending.expiresAt,
          releaseTime + BROWSER_AUTOMATION_INPUT_RELEASE_GRACE_MS,
        );
      }
      if (remaining.length === 0) this.expectedAutomationInputsByRuntimeKey.delete(key);
      else this.expectedAutomationInputsByRuntimeKey.set(key, remaining);
      this.endAutomationGesture(key);
    };
  }

  private isAutomationGestureActive(threadId: ThreadId, tabId: string): boolean {
    return (this.automationGestureDepthByRuntimeKey.get(buildRuntimeKey(threadId, tabId)) ?? 0) > 0;
  }

  private emitAutomationWindowOpen(event: BrowserAutomationWindowOpenEvent): void {
    const key = buildRuntimeKey(event.threadId, event.sourceTabId);
    for (const listener of Array.from(
      this.automationWindowOpenListenersByRuntimeKey.get(key) ?? [],
    )) {
      try {
        listener(event);
      } catch {}
    }
  }

  private emitAutomationDownload(event: BrowserAutomationDownloadEvent): void {
    const key = buildRuntimeKey(event.threadId, event.sourceTabId);
    const humanControlEpoch = this.getAutomationHumanControlEpoch(event.threadId);
    for (const lease of Array.from(this.automationDownloadListenersByRuntimeKey.get(key) ?? [])) {
      if (lease.humanControlEpoch !== humanControlEpoch) continue;
      try {
        lease.listener(event);
      } catch {}
    }
  }

  private consumeExpectedAutomationInput(
    threadId: ThreadId,
    tabId: string,
    signal: BrowserAutomationExpectedInput,
  ): boolean {
    const key = buildRuntimeKey(threadId, tabId);
    const now = Date.now();
    const pending = (this.expectedAutomationInputsByRuntimeKey.get(key) ?? []).filter(
      (entry) => entry.expiresAt > now,
    );
    const matchedIndex = pending.findIndex((entry) =>
      browserAutomationInputMatches(entry.signal, signal),
    );
    if (matchedIndex < 0) {
      if (pending.length === 0) this.expectedAutomationInputsByRuntimeKey.delete(key);
      else this.expectedAutomationInputsByRuntimeKey.set(key, pending);
      return false;
    }
    pending.splice(matchedIndex, 1);
    if (pending.length === 0) this.expectedAutomationInputsByRuntimeKey.delete(key);
    else this.expectedAutomationInputsByRuntimeKey.set(key, pending);
    return true;
  }

  private snapshotThreadState(threadId: ThreadId, state: ThreadBrowserState): ThreadBrowserState {
    const version = state.version;
    const cached = this.snapshotCacheByThreadId.get(threadId);
    if (cached && cached.version === version) {
      return cached.snapshot;
    }

    const snapshot = cloneThreadState(state);
    this.perfCounters.stateCloneCount += 1;
    this.snapshotCacheByThreadId.set(threadId, {
      version,
      snapshot,
    });
    return snapshot;
  }

  private getTrackedProcessIds(): number[] {
    const processIds = new Set<number>();
    for (const runtime of this.runtimes.values()) {
      const webContents = runtime.webContents;
      if (webContents.isDestroyed()) {
        continue;
      }
      processIds.add(webContents.getProcessId());
    }
    return [...processIds];
  }

  private countWarmInactiveRuntimes(): number {
    let count = 0;
    for (const [key] of this.tabSuspendTimers) {
      if (this.runtimes.has(key)) {
        count += 1;
      }
    }
    return count;
  }

  private resolveInactiveTabSuspendDelay(threadId: ThreadId): number {
    const threadRuntimeCount = [...this.runtimes.values()].filter(
      (runtime) => runtime.threadId === threadId,
    ).length;
    if (
      threadRuntimeCount > BROWSER_MAX_WARM_INACTIVE_RUNTIMES_PER_THREAD + 1 ||
      this.runtimes.size > BROWSER_MAX_LIVE_TAB_RUNTIMES
    ) {
      return BROWSER_INACTIVE_TAB_SUSPEND_DELAY_PRESSURED_MS;
    }

    return BROWSER_INACTIVE_TAB_SUSPEND_DELAY_MS;
  }

  private ensureWorkspace(threadId: ThreadId, initialUrl?: string): ThreadBrowserState {
    this.sessionPolicy.ensureConfigured();
    const state = this.getOrCreateState(threadId);
    if (state.tabs.length === 0) {
      const initialTab = createBrowserTab(normalizeUrlInput(initialUrl));
      state.tabs = [initialTab];
      state.activeTabId = initialTab.id;
    }

    if (!state.activeTabId || !state.tabs.some((tab) => tab.id === state.activeTabId)) {
      state.activeTabId = state.tabs[0]?.id ?? null;
    }

    return state;
  }

  private resolveTab(state: ThreadBrowserState, tabId?: string): BrowserTabState {
    const resolvedTabId = tabId ?? state.activeTabId;
    const existing =
      (resolvedTabId ? state.tabs.find((tab) => tab.id === resolvedTabId) : undefined) ??
      state.tabs[0];
    if (existing) {
      return existing;
    }

    const fallback = createBrowserTab();
    state.tabs = [fallback];
    state.activeTabId = fallback.id;
    return fallback;
  }

  private activateTab(threadId: ThreadId, state: ThreadBrowserState, tab: BrowserTabState): void {
    if (state.activeTabId === tab.id) {
      return;
    }

    state.activeTabId = tab.id;
    syncThreadLastError(state);
    this.markThreadStateChanged(threadId);
    this.emitState(threadId);
  }

  private getActiveTab(state: ThreadBrowserState): BrowserTabState | null {
    if (!state.activeTabId) {
      return state.tabs[0] ?? null;
    }
    return state.tabs.find((tab) => tab.id === state.activeTabId) ?? state.tabs[0] ?? null;
  }

  private getTab(state: ThreadBrowserState, tabId: string): BrowserTabState | null {
    return state.tabs.find((tab) => tab.id === tabId) ?? null;
  }

  private resolveCopyableTabUrl(
    threadId: ThreadId,
    tabId: string,
    runtime: LiveTabRuntime | undefined,
  ): string | null {
    const state = this.states.get(threadId);
    const tab = state ? this.getTab(state, tabId) : null;
    const liveUrl =
      runtime && !runtime.webContents.isDestroyed() ? runtime.webContents.getURL() : null;
    return resolveCopyableBrowserTabUrl(tab, liveUrl);
  }

  private copyTabLink(threadId: ThreadId, tabId: string): void {
    const runtime = this.runtimes.get(buildRuntimeKey(threadId, tabId));
    const url = this.resolveCopyableTabUrl(threadId, tabId, runtime);
    if (!url) {
      return;
    }
    clipboard.writeText(url);
    const event: BrowserCopyLinkEvent = { threadId, url };
    for (const listener of this.copyLinkListeners) {
      listener(event);
    }
  }

  private emitState(threadId: ThreadId): void {
    const state = this.states.get(threadId);
    if (!state) return;
    this.perfCounters.stateEmitCalls += 1;
    const nextVersion = state.version;
    if (this.lastEmittedVersionByThreadId.get(threadId) === nextVersion) {
      this.perfCounters.stateEmitSkips += 1;
      return;
    }
    this.lastEmittedVersionByThreadId.set(threadId, nextVersion);
    const snapshot = this.snapshotThreadState(threadId, state);
    for (const listener of this.listeners) {
      listener(snapshot);
    }
  }
}
