import type { BrowserWindow, WebContents } from "electron";
import type {
  BrowserPanelBounds,
  BrowserTabState,
  ThreadBrowserState,
  ThreadId,
} from "@qooqi/contracts";
import { isBrowserCopyLinkChord } from "@qooqi/shared/browserShortcuts";
import {
  BROWSER_BLANK_URL as ABOUT_BLANK_URL,
  classifyBrowserWindowOpen,
} from "@qooqi/shared/browserSession";
import type { BrowserSessionPolicy } from "./browserSessionPolicy";
import type { BrowserAnnotationCoordinator } from "./browserAnnotations/coordinator";
import {
  BROWSER_ERROR_ABORTED,
  BROWSER_MAX_BACKGROUND_AUTOMATION_RUNTIMES,
  BROWSER_MAX_LIVE_TAB_RUNTIMES,
  BROWSER_MAX_WARM_INACTIVE_RUNTIMES_PER_THREAD,
  buildRuntimeKey,
  defaultTitleForUrl,
  isAllowedBrowserRuntimeNavigation,
  mapBrowserLoadError,
  suspendTabState,
  syncThreadLastError,
  type BrowserAutomationExpectedInput,
  type BrowserAutomationWindowOpenEvent,
  type DesktopBrowserManagerOptions,
  type EmbeddedPopupOptions,
  type LiveTabRuntime,
  type OAuthPopupContext,
  type OAuthPopupRuntime,
} from "./browserManagerHelpers";

export interface BrowserWindowOpenWiringDeps {
  readonly sessionPolicy: BrowserSessionPolicy;
  readonly getWindow: () => BrowserWindow | null;
  readonly isAutomationGestureActive: (threadId: ThreadId, tabId: string) => boolean;
  readonly emitAutomationWindowOpen: (event: BrowserAutomationWindowOpenEvent) => void;
  readonly createEmbeddedPopup: (
    opener: OAuthPopupContext,
    options: EmbeddedPopupOptions,
    url: string,
  ) => WebContents;
  readonly scheduleWindowOpenTab: (input: {
    threadId: ThreadId;
    sourceTabId: string;
    sourceWebContents: WebContents;
    url: string;
    automationGestureActive: boolean;
  }) => void;
  readonly registerOAuthPopupWindow: (popup: BrowserWindow, context: OAuthPopupContext) => void;
}

export function configureBrowserWindowOpenHandling(
  webContents: WebContents,
  context: OAuthPopupContext,
  listenerDisposers: Array<() => void>,
  deps: BrowserWindowOpenWiringDeps,
): void {
  const { threadId, tabId } = context;

  const blockUnsafeMainFrameNavigation = (
    details: Electron.Event<
      Electron.WebContentsWillNavigateEventParams | Electron.WebContentsWillRedirectEventParams
    >,
    legacyUrl?: string,
    _legacyIsSameDocument?: boolean,
    legacyIsMainFrame?: boolean,
  ) => {
    const url = typeof details.url === "string" ? details.url : (legacyUrl ?? "");
    const isMainFrame =
      typeof details.isMainFrame === "boolean" ? details.isMainFrame : legacyIsMainFrame !== false;
    if (isMainFrame && !isAllowedBrowserRuntimeNavigation(url, webContents.getURL())) {
      details.preventDefault();
    }
  };
  webContents.on("will-navigate", blockUnsafeMainFrameNavigation);
  webContents.on("will-redirect", blockUnsafeMainFrameNavigation);
  listenerDisposers.push(() => {
    webContents.removeListener("will-navigate", blockUnsafeMainFrameNavigation);
    webContents.removeListener("will-redirect", blockUnsafeMainFrameNavigation);
  });

  webContents.setWindowOpenHandler((details) => {
    const { url } = details;
    const automationGestureActive = deps.isAutomationGestureActive(threadId, tabId);
    const isWebUrl =
      url.startsWith("http://") || url.startsWith("https://") || url === ABOUT_BLANK_URL;
    if (!isWebUrl) {
      if (automationGestureActive) {
        deps.emitAutomationWindowOpen({
          threadId,
          sourceTabId: tabId,
          kind: "blocked",
          openedTabId: null,
        });
      }
      return { action: "deny" };
    }

    const kind = classifyBrowserWindowOpen({
      url,
      frameName: details.frameName,
      features: details.features,
      disposition: details.disposition,
    });
    if (kind === "popup") {
      if (automationGestureActive) {
        deps.emitAutomationWindowOpen({
          threadId,
          sourceTabId: tabId,
          kind: "popup",
          openedTabId: null,
        });
      }
      // Adopt Electron's child contents instead of reopening its URL: OAuth
      // needs the original opener, POST body and window.close semantics.
      return {
        action: "allow",
        overrideBrowserWindowOptions: deps.sessionPolicy.buildOAuthPopupWindowOptions(
          deps.getWindow(),
        ),
        createWindow: (options) => deps.createEmbeddedPopup({ threadId, tabId }, options, url),
      };
    }

    // Electron waits synchronously for this decision; updating state here can make the renderer remove the source <webview> re-entrantly.
    deps.scheduleWindowOpenTab({
      threadId,
      sourceTabId: tabId,
      sourceWebContents: webContents,
      url,
      automationGestureActive,
    });
    return { action: "deny" };
  });

  const didCreateWindow = (childWindow: BrowserWindow) => {
    deps.registerOAuthPopupWindow(childWindow, { threadId, tabId });
  };
  webContents.on("did-create-window", didCreateWindow);
  listenerDisposers.push(() => {
    webContents.removeListener("did-create-window", didCreateWindow);
  });
}

export interface BrowserOAuthPopupWiringDeps {
  readonly sessionPolicy: BrowserSessionPolicy;
  readonly markHumanControl: (threadId: ThreadId) => void;
  readonly closePopupRuntime: (runtime: OAuthPopupRuntime) => void;
  readonly removePopupRuntime: (runtime: OAuthPopupRuntime) => void;
  readonly configureWindowOpenHandling: (
    webContents: WebContents,
    context: OAuthPopupContext,
    listenerDisposers: Array<() => void>,
  ) => void;
}

export function configureBrowserOAuthPopupRuntime(
  runtime: OAuthPopupRuntime,
  deps: BrowserOAuthPopupWiringDeps,
): void {
  const { window: popup } = runtime;
  const { webContents } = popup;
  deps.sessionPolicy.applyUserAgent(webContents);
  const closeOnInput = (event: Electron.Event, input: Electron.Input) => {
    if (input.type !== "keyDown") {
      return;
    }
    deps.markHumanControl(runtime.threadId);
    const key = input.key.toLowerCase();
    const isCloseChord =
      key === "escape" ||
      (key === "w" && !input.shift && !input.alt && (input.meta || input.control));
    if (!isCloseChord) {
      return;
    }
    event.preventDefault();
    deps.closePopupRuntime(runtime);
  };
  webContents.on("before-input-event", closeOnInput);
  runtime.listenerDisposers.push(() => {
    webContents.removeListener("before-input-event", closeOnInput);
  });

  const markPopupPointerControl = (_event: Electron.Event, input: Electron.MouseInputEvent) => {
    if (input.type === "mouseDown" || input.type === "mouseWheel" || input.type === "contextMenu") {
      deps.markHumanControl(runtime.threadId);
    }
  };
  webContents.on("before-mouse-event", markPopupPointerControl);
  runtime.listenerDisposers.push(() => {
    webContents.removeListener("before-mouse-event", markPopupPointerControl);
  });

  deps.configureWindowOpenHandling(webContents, runtime, runtime.listenerDisposers);

  popup.once("closed", () => {
    deps.removePopupRuntime(runtime);
  });
}

export function centerBrowserPopupWindow(parent: BrowserWindow | null, popup: BrowserWindow): void {
  if (!parent || parent.isDestroyed() || popup.isDestroyed()) {
    return;
  }
  const parentBounds = parent.getBounds();
  const popupBounds = popup.getBounds();
  const nextBounds = {
    x: Math.round(parentBounds.x + (parentBounds.width - popupBounds.width) / 2),
    y: Math.round(parentBounds.y + (parentBounds.height - popupBounds.height) / 2),
    width: popupBounds.width,
    height: popupBounds.height,
  };
  if (
    popupBounds.x === nextBounds.x &&
    popupBounds.y === nextBounds.y &&
    popupBounds.width === nextBounds.width &&
    popupBounds.height === nextBounds.height
  ) {
    return;
  }
  popup.setBounds(nextBounds);
}

export interface BrowserRuntimeWebContentsWiringDeps {
  readonly options: DesktopBrowserManagerOptions;
  readonly sessionPolicy: BrowserSessionPolicy;
  readonly annotations: BrowserAnnotationCoordinator;
  readonly states: ReadonlyMap<ThreadId, ThreadBrowserState>;
  readonly runtimes: ReadonlyMap<string, LiveTabRuntime>;
  readonly getActiveThreadId: () => ThreadId | null;
  readonly getTab: (state: ThreadBrowserState, tabId: string) => BrowserTabState | null;
  readonly configureWindowOpenHandling: (
    webContents: WebContents,
    context: OAuthPopupContext,
    listenerDisposers: Array<() => void>,
  ) => void;
  readonly consumeExpectedAutomationInput: (
    threadId: ThreadId,
    tabId: string,
    actual: BrowserAutomationExpectedInput,
  ) => boolean;
  readonly markHumanControl: (threadId: ThreadId) => void;
  readonly copyTabLink: (threadId: ThreadId, tabId: string) => void;
  readonly queueRuntimeStateSync: (
    threadId: ThreadId,
    tabId: string,
    faviconUrls?: string[],
  ) => void;
  readonly markThreadStateChanged: (threadId: ThreadId) => void;
  readonly emitState: (threadId: ThreadId) => void;
  readonly closeEmbeddedPopup: (runtime: LiveTabRuntime) => void;
  readonly destroyRuntime: (threadId: ThreadId, tabId: string) => void;
  readonly getVisibleBoundsForThread: (threadId: ThreadId) => BrowserPanelBounds | null;
  readonly attachActiveTab: (threadId: ThreadId, bounds: BrowserPanelBounds) => void;
}

export function configureBrowserRuntimeWebContents(
  runtime: LiveTabRuntime,
  deps: BrowserRuntimeWebContentsWiringDeps,
): void {
  const { threadId, tabId, webContents } = runtime;
  const releaseObserver = deps.options.onRuntimeReady?.({ threadId, tabId, webContents });
  if (releaseObserver) runtime.listenerDisposers.push(releaseObserver);

  deps.sessionPolicy.applyUserAgent(webContents);

  deps.configureWindowOpenHandling(webContents, runtime, runtime.listenerDisposers);

  // The native page owns keyboard focus, so the renderer never sees the shell's zoom fallback or copy-link chord.
  const beforeInputEvent = (event: Electron.Event, input: Electron.Input) => {
    if (deps.options.beforeInputEvent?.(event, input)) {
      return;
    }
    if (input.type !== "keyDown") {
      return;
    }
    if (
      deps.consumeExpectedAutomationInput(threadId, tabId, {
        kind: "key",
        key: input.key,
        alt: input.alt === true,
        control: input.control === true,
        meta: input.meta === true,
        shift: input.shift === true,
      })
    ) {
      return;
    }
    deps.markHumanControl(threadId);
    const matches = isBrowserCopyLinkChord(
      {
        meta: input.meta,
        ctrl: input.control,
        shift: input.shift,
        alt: input.alt,
        key: input.key,
      },
      process.platform === "darwin",
    );
    if (!matches) {
      return;
    }
    event.preventDefault();
    deps.copyTabLink(threadId, tabId);
  };
  webContents.on("before-input-event", beforeInputEvent);
  runtime.listenerDisposers.push(() => {
    webContents.removeListener("before-input-event", beforeInputEvent);
  });

  const beforeMouseEvent = (_event: Electron.Event, input: Electron.MouseInputEvent) => {
    if (input.type === "mouseDown" || input.type === "mouseWheel" || input.type === "contextMenu") {
      if (
        deps.consumeExpectedAutomationInput(threadId, tabId, {
          kind: "mouse",
          type: input.type,
          x: input.x,
          y: input.y,
          ...(input.button === undefined ? {} : { button: input.button }),
        })
      ) {
        return;
      }
      deps.markHumanControl(threadId);
    }
  };
  webContents.on("before-mouse-event", beforeMouseEvent);
  runtime.listenerDisposers.push(() => {
    webContents.removeListener("before-mouse-event", beforeMouseEvent);
  });

  const pageTitleUpdated = (event: Electron.Event) => {
    event.preventDefault();
    deps.queueRuntimeStateSync(threadId, tabId);
  };
  webContents.on("page-title-updated", pageTitleUpdated);
  runtime.listenerDisposers.push(() => {
    webContents.removeListener("page-title-updated", pageTitleUpdated);
  });

  const pageFaviconUpdated = (_event: Electron.Event, faviconUrls: string[]) => {
    deps.queueRuntimeStateSync(threadId, tabId, faviconUrls);
  };
  webContents.on("page-favicon-updated", pageFaviconUpdated);
  runtime.listenerDisposers.push(() => {
    webContents.removeListener("page-favicon-updated", pageFaviconUpdated);
  });

  const didStartLoading = () => {
    deps.queueRuntimeStateSync(threadId, tabId);
  };
  webContents.on("did-start-loading", didStartLoading);
  runtime.listenerDisposers.push(() => {
    webContents.removeListener("did-start-loading", didStartLoading);
  });

  const didStopLoading = () => {
    deps.queueRuntimeStateSync(threadId, tabId);
    deps.annotations.recoverNavigation(threadId, tabId, webContents.id);
  };
  webContents.on("did-stop-loading", didStopLoading);
  runtime.listenerDisposers.push(() => {
    webContents.removeListener("did-stop-loading", didStopLoading);
  });

  const didNavigate = () => {
    const state = deps.states.get(threadId);
    const tab = state ? deps.getTab(state, tabId) : null;
    if (state && tab && tab.lastError !== null) {
      tab.lastError = null;
      syncThreadLastError(state);
      deps.markThreadStateChanged(threadId);
      deps.emitState(threadId);
    }
    deps.queueRuntimeStateSync(threadId, tabId);
  };
  webContents.on("did-navigate", didNavigate);
  runtime.listenerDisposers.push(() => {
    webContents.removeListener("did-navigate", didNavigate);
  });

  const didStartNavigation = (
    _event: Electron.Event,
    _url: string,
    _isInPlace: boolean,
    isMainFrame: boolean,
  ) => {
    if (isMainFrame && !_isInPlace) {
      deps.annotations.handleNavigation(threadId, tabId, webContents.id);
    }
  };
  webContents.on("did-start-navigation", didStartNavigation);
  runtime.listenerDisposers.push(() => {
    webContents.removeListener("did-start-navigation", didStartNavigation);
  });

  const didNavigateInPage = () => {
    deps.queueRuntimeStateSync(threadId, tabId);
    deps.annotations.handleInPageNavigation(threadId, tabId, webContents.id);
  };
  webContents.on("did-navigate-in-page", didNavigateInPage);
  runtime.listenerDisposers.push(() => {
    webContents.removeListener("did-navigate-in-page", didNavigateInPage);
  });

  const didFailLoad = (
    _event: Electron.Event,
    errorCode: number,
    _errorDescription: string,
    validatedURL: string,
    isMainFrame: boolean,
  ) => {
    if (!isMainFrame) {
      return;
    }
    deps.annotations.recoverNavigation(threadId, tabId, webContents.id);
    if (errorCode === BROWSER_ERROR_ABORTED) return;

    const state = deps.states.get(threadId);
    const tab = state ? deps.getTab(state, tabId) : null;
    if (!state || !tab) {
      return;
    }

    tab.url = validatedURL ? deps.sessionPolicy.resolveDisplayUrl(validatedURL) : tab.url;
    tab.title = defaultTitleForUrl(tab.url);
    tab.isLoading = false;
    tab.lastError = mapBrowserLoadError(errorCode);
    syncThreadLastError(state);
    deps.markThreadStateChanged(threadId);
    deps.emitState(threadId);
  };
  webContents.on("did-fail-load", didFailLoad);
  runtime.listenerDisposers.push(() => {
    webContents.removeListener("did-fail-load", didFailLoad);
  });

  let runtimeLossHandled = false;
  const handleRuntimeLoss = () => {
    // Electron can report both a crash and destruction; only the runtime that installed this may invalidate the tab.
    if (runtimeLossHandled || deps.runtimes.get(runtime.key) !== runtime) {
      return;
    }
    runtimeLossHandled = true;
    if (runtime.popupOpenerTabId) {
      deps.closeEmbeddedPopup(runtime);
      return;
    }
    const state = deps.states.get(threadId);
    const tab = state ? deps.getTab(state, tabId) : null;
    deps.destroyRuntime(threadId, tabId);
    if (state && tab) {
      tab.status = "suspended";
      tab.isLoading = false;
      tab.lastError = "This tab stopped unexpectedly.";
      syncThreadLastError(state);
      deps.markThreadStateChanged(threadId);
      deps.emitState(threadId);
    }
    const bounds = deps.getVisibleBoundsForThread(threadId);
    if (deps.getActiveThreadId() === threadId && bounds) {
      deps.attachActiveTab(threadId, bounds);
    }
  };
  webContents.on("render-process-gone", handleRuntimeLoss);
  webContents.on("destroyed", handleRuntimeLoss);
  runtime.listenerDisposers.push(() => {
    webContents.removeListener("render-process-gone", handleRuntimeLoss);
    webContents.removeListener("destroyed", handleRuntimeLoss);
  });
}

export interface BrowserRuntimeBudgetDeps {
  readonly runtimes: ReadonlyMap<string, LiveTabRuntime>;
  readonly popupRuntimes: ReadonlyMap<BrowserWindow, OAuthPopupRuntime>;
  readonly states: ReadonlyMap<ThreadId, ThreadBrowserState>;
  readonly automationRuntimeKeys: ReadonlySet<string>;
  readonly automationRuntimeProtectedUntilByKey: ReadonlyMap<string, number>;
  readonly runtimeLastActiveAtByKey: ReadonlyMap<string, number>;
  readonly getAttachedRuntimeKey: () => string | null;
  readonly getActiveThreadId: () => ThreadId | null;
  readonly isEmbeddedPopupFamily: (threadId: ThreadId, tabId: string) => boolean;
  readonly getTab: (state: ThreadBrowserState, tabId: string) => BrowserTabState | null;
  readonly destroyRuntime: (threadId: ThreadId, tabId: string) => void;
  readonly markThreadStateChanged: (threadId: ThreadId) => void;
  readonly emitState: (threadId: ThreadId) => void;
  readonly recordBudgetEviction: () => void;
}

export function evictLiveTabRuntimeBudget(deps: BrowserRuntimeBudgetDeps): void {
  const ownedRuntimes = [...deps.runtimes.values()].filter((runtime) => runtime.ownsWebContents);
  let excess = ownedRuntimes.length - BROWSER_MAX_LIVE_TAB_RUNTIMES;
  if (excess <= 0) return;

  const now = Date.now();
  const attachedRuntimeKey = deps.getAttachedRuntimeKey();
  const activeThreadId = deps.getActiveThreadId();
  const popupOwnerRuntimeKeys = new Set(
    [...deps.popupRuntimes.values()].map((popup) => buildRuntimeKey(popup.threadId, popup.tabId)),
  );
  const evictionCandidates = ownedRuntimes
    .filter(
      (runtime) =>
        runtime.key !== attachedRuntimeKey &&
        !(
          runtime.threadId === activeThreadId &&
          deps.states.get(runtime.threadId)?.activeTabId === runtime.tabId
        ) &&
        !deps.isEmbeddedPopupFamily(runtime.threadId, runtime.tabId) &&
        !popupOwnerRuntimeKeys.has(runtime.key) &&
        (deps.automationRuntimeProtectedUntilByKey.get(runtime.key) ?? 0) <= now,
    )
    .toSorted(
      (left, right) =>
        (deps.runtimeLastActiveAtByKey.get(left.key) ?? 0) -
        (deps.runtimeLastActiveAtByKey.get(right.key) ?? 0),
    );
  const changedThreadIds = new Set<ThreadId>();
  for (const runtime of evictionCandidates) {
    if (excess <= 0) break;
    const state = deps.states.get(runtime.threadId);
    const tab = state ? deps.getTab(state, runtime.tabId) : null;
    deps.destroyRuntime(runtime.threadId, runtime.tabId);
    if (state && tab && (suspendTabState(tab) || syncThreadLastError(state))) {
      changedThreadIds.add(runtime.threadId);
    }
    excess -= 1;
    deps.recordBudgetEviction();
  }
  for (const threadId of changedThreadIds) {
    deps.markThreadStateChanged(threadId);
    deps.emitState(threadId);
  }
}

export function evictBackgroundAutomationRuntimeBudget(
  deps: BrowserRuntimeBudgetDeps,
): number | null {
  // An OAuth popup is a live user interaction even when its opener's panel is
  // hidden. Evicting that opener would sever window.opener and break sign-in.
  const attachedRuntimeKey = deps.getAttachedRuntimeKey();
  const popupOwnerRuntimeKeys = new Set(
    [...deps.popupRuntimes.values()].map((popup) => buildRuntimeKey(popup.threadId, popup.tabId)),
  );
  const backgroundRuntimes = [...deps.runtimes.values()].filter(
    (runtime) =>
      runtime.ownsWebContents &&
      runtime.key !== attachedRuntimeKey &&
      !deps.isEmbeddedPopupFamily(runtime.threadId, runtime.tabId) &&
      !popupOwnerRuntimeKeys.has(runtime.key) &&
      deps.automationRuntimeKeys.has(runtime.key),
  );
  let excess = backgroundRuntimes.length - BROWSER_MAX_BACKGROUND_AUTOMATION_RUNTIMES;
  if (excess <= 0) return null;

  const now = Date.now();
  const evictionCandidates = backgroundRuntimes
    .filter((runtime) => (deps.automationRuntimeProtectedUntilByKey.get(runtime.key) ?? 0) <= now)
    .toSorted(
      (left, right) =>
        (deps.runtimeLastActiveAtByKey.get(left.key) ?? 0) -
        (deps.runtimeLastActiveAtByKey.get(right.key) ?? 0),
    );
  const changedThreadIds = new Set<ThreadId>();

  for (const runtime of evictionCandidates) {
    if (excess <= 0) break;
    const state = deps.states.get(runtime.threadId);
    const tab = state ? deps.getTab(state, runtime.tabId) : null;
    deps.destroyRuntime(runtime.threadId, runtime.tabId);
    if (state && tab) {
      const didChange = suspendTabState(tab);
      if (syncThreadLastError(state) || didChange) {
        changedThreadIds.add(runtime.threadId);
      }
    }
    excess -= 1;
    deps.recordBudgetEviction();
  }

  for (const threadId of changedThreadIds) {
    deps.markThreadStateChanged(threadId);
    deps.emitState(threadId);
  }

  if (excess <= 0) return null;
  const nextProtectionExpiry = backgroundRuntimes
    .map((runtime) => deps.automationRuntimeProtectedUntilByKey.get(runtime.key) ?? 0)
    .filter((protectedUntil) => protectedUntil > now)
    .toSorted((left, right) => left - right)[0];
  if (nextProtectionExpiry === undefined) return null;

  return Math.max(1, nextProtectionExpiry - now + 1);
}

export function suspendInactiveThreadTabs(
  threadId: ThreadId,
  activeTabId: string | null,
  deps: {
    readonly states: ReadonlyMap<ThreadId, ThreadBrowserState>;
    readonly runtimes: ReadonlyMap<string, LiveTabRuntime>;
    readonly runtimeLastActiveAtByKey: ReadonlyMap<string, number>;
    readonly isEmbeddedPopupFamily: (threadId: ThreadId, tabId: string) => boolean;
    readonly clearTabSuspendTimer: (threadId: ThreadId, tabId: string) => void;
    readonly scheduleInactiveTabSuspend: (threadId: ThreadId, tabId: string) => void;
    readonly destroyRuntime: (threadId: ThreadId, tabId: string) => void;
    readonly recordBudgetEviction: () => void;
  },
): boolean {
  const state = deps.states.get(threadId);
  if (!state) {
    return false;
  }

  let didChange = false;
  const inactiveRuntimeTabIds = state.tabs
    .filter((tab) => tab.id !== activeTabId)
    .filter((tab) => deps.runtimes.has(buildRuntimeKey(threadId, tab.id)))
    .toSorted((left, right) => {
      const leftKey = buildRuntimeKey(threadId, left.id);
      const rightKey = buildRuntimeKey(threadId, right.id);
      return (
        (deps.runtimeLastActiveAtByKey.get(rightKey) ?? 0) -
        (deps.runtimeLastActiveAtByKey.get(leftKey) ?? 0)
      );
    });
  const warmRuntimeTabIds = new Set(
    inactiveRuntimeTabIds
      .slice(0, BROWSER_MAX_WARM_INACTIVE_RUNTIMES_PER_THREAD)
      .map((tab) => tab.id),
  );

  for (const tab of state.tabs) {
    if (tab.id === activeTabId || deps.isEmbeddedPopupFamily(threadId, tab.id)) {
      deps.clearTabSuspendTimer(threadId, tab.id);
      continue;
    }

    const runtime = deps.runtimes.get(buildRuntimeKey(threadId, tab.id));
    if (runtime) {
      if (warmRuntimeTabIds.has(tab.id)) {
        deps.scheduleInactiveTabSuspend(threadId, tab.id);
        continue;
      }

      deps.recordBudgetEviction();
      deps.destroyRuntime(threadId, tab.id);
      didChange = suspendTabState(tab) || didChange;
      continue;
    }

    didChange = suspendTabState(tab) || didChange;
  }

  return didChange;
}
