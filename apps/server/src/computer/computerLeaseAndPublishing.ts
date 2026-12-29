import { randomUUID } from "node:crypto";
import {
  ThreadId,
  type ComputerActionResult,
  type ComputerApp,
  type ComputerAvailability,
  type ComputerCapabilities,
  type ComputerControlMode,
  type ComputerEvent,
  type ComputerGetAuditHistoryInput,
  type ComputerGetAuditHistoryResult,
  type ComputerHealth,
  type ComputerId,
  type ComputerLaunchAppResult,
  type ComputerPoint,
  type ComputerScreenSize,
  type ComputerWindow,
  type ThreadComputerState,
} from "@qooqi/contracts";
import { computerApprovalGate } from "./ComputerApprovalGate.ts";
import {
  clampComputerMessage,
  computerBackendActionResult,
  ComputerBackendError,
  type ComputerAgentDialect,
  type ComputerBackend,
  type ComputerBackendActionResult,
} from "./ComputerBackend.ts";
import type { ComputerControlState } from "./ComputerControlState.ts";
import type { ComputerSpaceBroker } from "./ComputerSpaceBroker.ts";
import { CuaActionError } from "./CuaComputerBackend.ts";
import {
  assertDesktopOperationActive,
  assertDesktopOperationAdmission,
  desktopDeliveryMode,
  withDesktopOperationSignal,
  withoutDesktopCancellation,
  type DesktopOperationQueue,
} from "./DesktopOperationQueue.ts";
import type { ComputerAuditEntry, ComputerAuditLog } from "./computerAuditLog.ts";
import { currentComputerCall, markComputerCall, timedComputerLeg } from "./computerCallContext.ts";
import {
  cuaMaskedActivationEnabled,
  cuaMaskedActivationOptIn,
  maskedActivationOptedIn,
} from "./computerShield.ts";
import { currentComputerTask } from "./computerTaskContext.ts";
import {
  COMPUTER_FOREGROUND_NOT_REQUESTED_CODE,
  COMPUTER_FOREGROUND_USER_INTERACTION_CODE,
  COMPUTER_USER_INTERACTION_QUIET_MS,
  type ComputerForegroundAuthorization,
} from "./computerVisibleUse.ts";
import type { CursorActivity } from "./cursorActivity.ts";
import {
  activationUnsupportedError,
  agentThreadId,
  COMPUTER_ERROR_REPUBLISH_DEBOUNCE_MS,
  ComputerLeaseError,
  errorMessage,
  healthUnavailableMessage,
  windowNotFoundError,
  withComputerCall,
  withControlEnableTimeout,
  withControlTeardownTimeout,
  type BackgroundControlTarget,
  type BackgroundLease,
  type ComputerEventListener,
  type DesktopLease,
  type ForegroundRestoreInfo,
  type ThreadComputerRuntimeState,
} from "./computerManagerHelpers.ts";

export interface ComputerLeaseAndPublishingDeps {
  readonly computerId: ComputerId;
  readonly backend: ComputerBackend;
  readonly spaceBroker: ComputerSpaceBroker;
  readonly operations: DesktopOperationQueue;
  readonly cursorActivity: CursorActivity;
  readonly controlState: ComputerControlState;
  readonly auditLog: ComputerAuditLog;
  readonly threads: Map<string, ThreadComputerRuntimeState>;
  readonly now: () => number;
  readonly leaseIdleMs: number;
  readonly windowsPublishDebounceMs: number;
  readonly initialBackendHealth: ComputerHealth;
  readonly getAgentDialect: () => ComputerAgentDialect;
  readonly getBackendCapabilities: () => ComputerCapabilities;
  readonly isDisposed: () => boolean;
  readonly readWindows: (options?: {
    readonly fresh?: boolean;
    readonly requireComplete?: boolean;
  }) => Promise<readonly ComputerWindow[]>;
  readonly capturePreActionWindowIds: () => Promise<void>;
  readonly runningAppsForDenylist: () => Promise<readonly ComputerApp[]>;
  readonly assertDrivenAppAllowed: (app: string) => void;
  readonly assertWindowInputAllowedWindow: (
    threadId: string | undefined,
    window: ComputerWindow,
  ) => Promise<void>;
  readonly assertSpaceAppMutationAllowed: (
    threadId: string | undefined,
    pid: number,
  ) => Promise<void>;
  readonly resolveWindowTarget: (
    threadId: string | undefined,
    windowId: string,
  ) => Promise<ComputerWindow>;
}

export function createComputerLeaseAndPublishing(deps: ComputerLeaseAndPublishingDeps) {
  const listeners = new Set<ComputerEventListener>();
  const publishChains = new Map<string, Promise<unknown>>();
  let errorRepublishTimer: ReturnType<typeof setTimeout> | undefined;
  let nextStateVersion = -1;
  /** Not on the thread record because a thread can drive the desktop before any record exists, and a late call must not resurrect it. */
  const agentCallsInFlight = new Map<string, number>();
  const backgroundLeases = new Map<string, BackgroundLease>();
  const threadLabels = new Map<string, string>();
  /** Depth rather than a flag: a lease publish can nest inside a window one. */
  let publishAllDepth = 0;
  let windowsPublishPending = false;
  let windowsPublishTimer: ReturnType<typeof setTimeout> | undefined;
  let backendHealth: ComputerHealth = deps.initialBackendHealth;
  let lease: DesktopLease | null = null;
  /** Until something really uses the backend, publishes use the passive probe because the first KWin call installs, and may build, the plugin. */
  let backendEngaged = false;
  let lastUserDesktopInputAt: number | undefined;
  let activity: string | null = null;
  const disabledThreads = new Set<string>();
  const pendingControlWrites = new Map<string, Promise<void>>();
  const suspendedThreads = new Set<string>();
  const authorityRevocations = new Map<string, AbortController>();
  const controlRequests = new Map<string, symbol>();
  const pendingStops = new Map<string, Promise<void>>();
  let physicalState:
    | {
        availability: ComputerAvailability;
        windows?: readonly ComputerWindow[];
        screenSize?: ComputerScreenSize;
      }
    | undefined;
  let physicalRead: Promise<void> | undefined;
  let physicalFailure: string | undefined;
  const activeAuthorities = new Map<string, Set<AbortController>>();
  const authorityTurns = new Map<string, string>();

  function refreshPhysicalState(): Promise<void> {
    if (physicalRead) return physicalRead;
    physicalRead = (async () => {
      physicalFailure = undefined;
      if (backendEngaged) {
        const [availability, windows, screenSize] = await Promise.all([
          deps.backend.availability(),
          deps.readWindows(),
          deps.backend.getScreenSize(),
        ]);
        physicalState = { availability, windows, screenSize };
      } else {
        physicalState = {
          availability: await deps.backend.probeAvailability(),
        };
      }
    })()
      .catch((error) => {
        physicalFailure = clampComputerMessage(
          errorMessage(error),
          "Computer state is unavailable.",
        );
      })
      .finally(() => {
        physicalRead = undefined;
      });
    return physicalRead;
  }

  function controlDisabled(threadId: string): boolean {
    return disabledThreads.has(threadId) || deps.controlState.get(threadId).disabled;
  }

  function canActivateControl(threadId: string, generation = 0): boolean {
    return (
      !controlDisabled(threadId) &&
      !suspendedThreads.has(threadId) &&
      deps.controlState.allows(threadId, generation)
    );
  }

  /** A thread whose control is off records nothing, not even the refusal that stopped it, enforced here rather than trusted to callers. */
  function recordComputerAudit(entry: Omit<ComputerAuditEntry, "ts">): void {
    if (entry.threadId !== undefined && controlDisabled(entry.threadId)) return;
    deps.auditLog.record(entry);
  }

  function getAuditHistory(
    input: ComputerGetAuditHistoryInput,
  ): Promise<ComputerGetAuditHistoryResult> {
    return deps.auditLog.readHistory(input);
  }

  async function admitControl(
    threadId: string,
    mode: ComputerControlMode,
    generation = 0,
    explicitInvocation = false,
  ): Promise<boolean> {
    // Wait for the in-flight control write because a pending disable will bump the generation and a stale invocation could slip through the gap.
    if (explicitInvocation && mode === "request" && controlDisabled(threadId)) {
      await pendingControlWrites.get(threadId)?.catch(() => undefined);
    }
    if (
      explicitInvocation &&
      mode === "request" &&
      deps.controlState.get(threadId).generation === generation &&
      !suspendedThreads.has(threadId) &&
      controlDisabled(threadId)
    ) {
      await setControlEnabled(threadId, true);
    }
    const enabled = mode !== "off" && canActivateControl(threadId, generation);
    try {
      await deps.controlState.recordChatIntent(threadId, enabled && mode === "chat", generation);
    } catch (error) {
      // Fail closed and warn loudly, otherwise the next turn's silent canContinue=false looks like a stickiness bug.
      console.warn("[computer] admitControl persist failed, disabling thread", {
        threadId,
        mode,
        generation,
      });
      disabledThreads.add(threadId);
      throw error;
    }
    return enabled && canActivateControl(threadId, generation);
  }

  function canContinueChatControl(threadId: string): boolean {
    const state = deps.controlState.get(threadId);
    return (
      state.chatGeneration === state.generation && canActivateControl(threadId, state.generation)
    );
  }

  async function setControlEnabled(
    threadId: string,
    enabled: boolean,
  ): Promise<{ enabled: boolean; generation: number }> {
    const request = Symbol();
    controlRequests.set(threadId, request);
    if (enabled) {
      // An earlier write that failed says nothing about this one, which persists the state again.
      await withControlEnableTimeout(pendingControlWrites.get(threadId)?.catch(() => undefined));
      await withControlEnableTimeout(pendingStops.get(threadId));
      if (controlRequests.get(threadId) === request) {
        disabledThreads.add(threadId);
        const write = deps.controlState.set(threadId, false);
        pendingControlWrites.set(threadId, write);
        await withControlEnableTimeout(write);
        if (controlRequests.get(threadId) === request) {
          disabledThreads.delete(threadId);
          if (authorityRevocations.get(threadId)?.signal.aborted)
            authorityRevocations.delete(threadId);
        }
      }
    } else {
      disabledThreads.add(threadId);
      const runtime = deps.threads.get(threadId);
      if (runtime) runtime.paneSurfaced = false;
      const write = deps.controlState.set(threadId, true);
      pendingControlWrites.set(threadId, write);
      const outcomes = await withControlTeardownTimeout(
        Promise.allSettled([write, revokeControl(threadId)]),
      );
      const failed = outcomes.find((outcome) => outcome.status === "rejected");
      if (failed?.status === "rejected") throw failed.reason;
    }
    if (controlRequests.get(threadId) === request) {
      controlRequests.delete(threadId);
      pendingControlWrites.delete(threadId);
    }
    // A thread mid-removal has no pane; publishing here would resurrect the runtime record the removal is deleting.
    if (!suspendedThreads.has(threadId)) {
      threadRuntime(threadId);
      publishCached(threadId);
    }
    return {
      enabled: !controlDisabled(threadId) && !suspendedThreads.has(threadId),
      generation: deps.controlState.get(threadId).generation,
    };
  }

  function revokeControl(threadId: string): Promise<void> {
    // Settle approval prompts synchronously so a mid-turn Off does not leave one hanging until the gate's five-minute timeout.
    computerApprovalGate.cancelThread(threadId);
    const revokeReason = new ComputerBackendError(
      "Computer control was revoked for this conversation; no new input may be dispatched.",
      { controlRevoked: true },
    );
    authorityRevocations.get(threadId)?.abort(revokeReason);
    for (const controller of activeAuthorities.get(threadId) ?? []) controller.abort(revokeReason);
    const pending = pendingStops.get(threadId);
    if (pending) return pending;
    const stop = (async () => {
      if (
        lease?.threadId === threadId ||
        [...backgroundLeases.values()].some((entry) => entry.threadId === threadId) ||
        (activeAuthorities.get(threadId)?.size ?? 0) > 0
      )
        await deps.backend.stopInput?.({
          threadId,
          ...(authorityTurns.get(threadId) ? { turnId: authorityTurns.get(threadId)! } : {}),
        });
      await releaseDesktopControl(threadId);
    })().finally(() => {
      pendingStops.delete(threadId);
    });
    pendingStops.set(threadId, stop);
    return stop;
  }

  function assertControlAuthority(owner: string | undefined): void {
    if (owner === undefined) return;
    if (!controlDisabled(owner) && !suspendedThreads.has(owner)) return;
    throw new ComputerBackendError(
      "Computer control was revoked for this conversation; no input was dispatched.",
      { controlRevoked: true },
    );
  }

  function assertInputNotPaused(owner: string | undefined): void {
    const pausedState = owner ? deps.threads.get(owner) : undefined;
    if (pausedState?.inputPause) {
      throw new ComputerBackendError(pausedState.inputPause.message, {
        inputPause: pausedState.inputPause,
      });
    }
  }

  /** Absent authorization is a refusal, not a default, so no layer can infer consent to raise from the approval mode; pane input is exempt. */
  function assertForegroundAllowed(
    threadId: string | undefined,
    authorization: ComputerForegroundAuthorization | undefined,
  ): void {
    if (agentThreadId(threadId) === undefined) return;
    if (authorization?.userRequestedVisibleUse !== true) {
      throw new CuaActionError(
        "The user did not ask or allow this app or window to be shown for this task. Stay in " +
          "the background: keep observing and acting through background input. Do not ask " +
          "again in this turn.",
        "not-dispatched",
        COMPUTER_FOREGROUND_NOT_REQUESTED_CODE,
      );
    }
    const lastInput = lastUserDesktopInputAt;
    if (lastInput !== undefined && deps.now() - lastInput < COMPUTER_USER_INTERACTION_QUIET_MS) {
      throw new CuaActionError(
        "The user was interacting with the desktop moments ago; bringing a window forward " +
          "now would take their focus. Wait for the desktop to be quiet, then retry if the " +
          "task still needs foreground delivery.",
        "not-dispatched",
        COMPUTER_FOREGROUND_USER_INTERACTION_CODE,
      );
    }
  }

  function recordInputPause(owner: string | undefined, error: unknown): void {
    if (
      owner &&
      !deps.isDisposed() &&
      !suspendedThreads.has(owner) &&
      !controlDisabled(owner) &&
      error instanceof ComputerBackendError &&
      error.inputPause
    ) {
      threadRuntime(owner).inputPause = error.inputPause;
      publishCached(owner);
    }
  }

  async function emergencyStopInput(): Promise<void> {
    if (deps.isDisposed()) return;
    emit({ type: "computer.input-stopped", stopped: true });
    const stopReason = new ComputerBackendError(
      "Computer input was stopped with the Escape key; no new input may be dispatched.",
      { controlRevoked: true },
    );
    for (const authority of authorityRevocations.values()) {
      authority.abort(stopReason);
    }
    for (const live of activeAuthorities.values()) {
      for (const controller of live) controller.abort(stopReason);
    }
    try {
      await deps.backend.stopInput?.();
    } finally {
      emit({ type: "computer.input-stopped", stopped: false });
    }
  }

  function onEvent(listener: ComputerEventListener): () => void {
    listeners.add(listener);
    return () => listeners.delete(listener);
  }

  function isBackendEngaged(): boolean {
    return backendEngaged;
  }

  function engageBackend(): void {
    if (backendEngaged || deps.isDisposed()) return;
    backendEngaged = true;
    void publishAllThreads().catch(() => undefined);
  }

  function getBackendHealth(): ComputerHealth {
    return backendHealth;
  }

  function handleWindowsChanged(windows: readonly ComputerWindow[]): void {
    for (const state of deps.threads.values()) state.windows = windows;
    emit({
      type: "computer.windows-changed",
      windows,
    });
    scheduleWindowsPublish();
  }

  function handleHealthChanged(health: ComputerHealth): void {
    backendHealth = health;
    republishAllThreads();
  }

  async function activateWindow(
    threadId: string | undefined,
    windowId: string,
    authorization?: ComputerForegroundAuthorization,
  ): Promise<ComputerActionResult> {
    return withDesktopControl(
      threadId,
      async () => {
        markComputerCall("computer_activate_window");
        const raise = deps.backend.raiseWindow?.bind(deps.backend);
        if (!raise || !deps.getBackendCapabilities().raise) {
          throw activationUnsupportedError();
        }
        const target = await deps.resolveWindowTarget(threadId, windowId);
        if (target.pid !== undefined)
          await deps.assertSpaceAppMutationAllowed(threadId, target.pid);
        await timedComputerLeg("dispatch", async () => {
          await raise(windowId);
          // Aiming after the raise, never before: a raise that refuses must not leave
          // the keyboard pointed at a window this call just declined to move.
          assertDesktopOperationActive();
          await deps.backend.focusWindow?.(windowId);
        });
        return actionResult(threadId, "computer_activate_window", undefined, undefined, windowId);
      },
      () => assertForegroundAllowed(threadId, authorization),
    );
  }

  async function foregroundWithRestore(
    threadId: string | undefined,
    windowId: string,
    input?: () => Promise<unknown>,
    authorization?: ComputerForegroundAuthorization,
  ): Promise<ComputerActionResult & { readonly note?: string }> {
    currentComputerCall()?.timing?.count("foreground_excursion");
    return withDesktopControl(
      threadId,
      async () => {
        markComputerCall("computer_activate_window");
        const raise = deps.backend.raiseWindow?.bind(deps.backend);
        if (!raise || !deps.getBackendCapabilities().raise) {
          throw activationUnsupportedError();
        }
        const windows = await timedComputerLeg("resolve", () => deps.readWindows());
        const target = windows.find((candidate) => candidate.id === windowId);
        if (!target) {
          throw windowNotFoundError(windowId);
        }
        const previousId =
          windows.find((candidate) => candidate.visible && !candidate.minimized)?.id ?? null;
        deps.assertDrivenAppAllowed(target.appName ?? windowId);
        await deps.assertWindowInputAllowedWindow(threadId, target);
        if (target.pid !== undefined)
          await deps.assertSpaceAppMutationAllowed(threadId, target.pid);
        const shieldId = await engageActivationShield(threadId, target);
        try {
          await timedComputerLeg("dispatch", async () => {
            await raise(windowId);
            // Aiming after the raise, never before: a raise that refuses must not leave
            // the keyboard pointed at a window this call just declined to move.
            assertDesktopOperationActive();
            await deps.backend.focusWindow?.(windowId);
          });
          if (input) {
            try {
              assertDesktopOperationActive();
              await input();
            } catch (error) {
              if (previousId !== null && previousId !== windowId) {
                await raise(previousId).catch(() => undefined);
                await deps.backend.focusWindow?.(previousId)?.catch(() => undefined);
              }
              throw error;
            }
          }
          let restore: ForegroundRestoreInfo;
          let note: string | undefined;
          if (previousId === null) {
            restore = {
              restoredWindowId: null,
              restoreStatus: "frontmost-unobservable",
            };
            note = "No frontmost window was observable before activation, so nothing was restored.";
          } else if (previousId === windowId) {
            restore = {
              restoredWindowId: null,
              restoreStatus: "already-frontmost",
            };
          } else {
            try {
              assertDesktopOperationActive();
              await raise(previousId);
              await deps.backend.focusWindow?.(previousId);
              restore = {
                restoredWindowId: previousId,
                restoreStatus: "restored",
              };
            } catch {
              restore = {
                restoredWindowId: previousId,
                restoreStatus: "restore-missed",
              };
              note =
                `Activated window ${JSON.stringify(windowId)} but could not restore the previously ` +
                `frontmost window ${JSON.stringify(previousId)} to the foreground; the desktop was ` +
                `left with ${JSON.stringify(windowId)} raised.`;
            }
          }
          try {
            await deps.readWindows();
          } catch {}
          const merged = computerBackendActionResult(deps.computerId, "computer_activate_window", {
            windowId,
          });
          emitForegroundRestoreAction(threadId, merged, restore, note, shieldId !== undefined);
          return note !== undefined ? { ...merged, note } : merged;
        } finally {
          if (shieldId !== undefined) await releaseActivationShield(shieldId);
        }
      },
      () => assertForegroundAllowed(threadId, authorization),
    );
  }

  async function withForegroundRestore<T>(
    threadId: string | undefined,
    action: (previousWindowId: string | null) => Promise<T>,
    authorization?: ComputerForegroundAuthorization,
    nativeOwnsRestore?: () => boolean,
  ): Promise<T> {
    currentComputerCall()?.timing?.count("foreground_excursion");
    return withDesktopControl(
      threadId,
      async () => {
        const before = await timedComputerLeg("resolve", () => deps.readWindows());
        const previousId =
          before.find((candidate) => candidate.visible && !candidate.minimized)?.id ?? null;
        let outcome:
          | { readonly ok: true; readonly value: T }
          | { readonly ok: false; readonly error: unknown };
        try {
          outcome = { ok: true, value: await action(previousId) };
        } catch (error) {
          outcome = { ok: false, error };
        }
        if (previousId !== null && !nativeOwnsRestore?.()) {
          const raise = deps.backend.raiseWindow?.bind(deps.backend);
          if (raise && deps.getBackendCapabilities().raise) {
            let frontmost: string | null | undefined;
            try {
              const after = await timedComputerLeg("resolve", () => deps.readWindows());
              frontmost =
                after.find((candidate) => candidate.visible && !candidate.minimized)?.id ?? null;
            } catch {
              frontmost = undefined;
            }
            if (frontmost === undefined) {
              // The post-call read failed, so the restore cannot run blind; warn so a possibly stolen frontmost leaves a trace.
              console.warn("[computer] foreground call left focus unverified", {
                previousWindowId: previousId,
              });
            } else if (frontmost !== null && frontmost !== previousId) {
              try {
                assertDesktopOperationActive();
                await raise(previousId);
                await deps.backend.focusWindow?.(previousId);
              } catch (error) {
                console.warn("[computer] foreground call left focus unrestored", {
                  restoredWindowId: previousId,
                  error: error instanceof Error ? error.message : String(error),
                });
              }
            }
          }
        }
        if (!outcome.ok) throw outcome.error;
        return outcome.value;
      },
      () => {
        assertForegroundAllowed(threadId, authorization);
        deps.spaceBroker.assertForegroundAllowed(agentThreadId(threadId));
      },
    );
  }

  function emitForegroundRestoreAction(
    threadId: string | undefined,
    result: ComputerActionResult,
    restore: ForegroundRestoreInfo,
    note: string | undefined,
    masked: boolean,
  ): void {
    const attributed = agentThreadId(threadId);
    if (attributed) surfacePaneForAgent(attributed);
    emit({
      type: "computer.action",
      ...(result.windowId ? { windowId: result.windowId } : {}),
      ...(result.delivery ? { delivery: result.delivery } : {}),
      action: "computer_activate_window",
      ok: true,
      ...(attributed ? { threadId: ThreadId.makeUnsafe(attributed) } : {}),
      ...(restore.restoredWindowId !== null ? { restoredWindowId: restore.restoredWindowId } : {}),
      restoreStatus: restore.restoreStatus,
      ...(masked ? { masked: true } : {}),
      ...(note !== undefined
        ? {
            message: clampComputerMessage(note, "The foreground window could not be restored."),
          }
        : {}),
    } as ComputerEvent);
  }

  /** The shield id is minted here so a lost engage reply still leaves this side holding the release handle. */
  async function engageActivationShield(
    _threadId: string | undefined,
    target: ComputerWindow,
  ): Promise<string | undefined> {
    if (!cuaMaskedActivationEnabled()) return undefined;
    if (deps.getAgentDialect() !== "macos") return undefined;
    const optIn = cuaMaskedActivationOptIn();
    if (optIn.size === 0) return undefined;
    const owner =
      target.pid !== undefined
        ? (await deps.runningAppsForDenylist()).find((candidate) => candidate.pid === target.pid)
        : undefined;
    if (!maskedActivationOptedIn(optIn, owner?.bundleId)) return undefined;
    const engage = deps.backend.engageShield?.bind(deps.backend);
    if (!engage || !target.bounds) {
      throw new ComputerBackendError(
        "Masked activation is armed for this app but the activation shield is unavailable; the window was not raised.",
      );
    }
    const appName = target.title?.trim() || target.appName || "this window";
    const label = `Qooqi is activating ${appName}`;
    const shieldId = `shield-${randomUUID().slice(0, 8)}`;
    try {
      return await timedComputerLeg("shield", () =>
        engage({ shieldId, windowId: target.id, frame: target.bounds!, label }),
      );
    } catch (error) {
      // The reply may be the only thing lost and the shield could still be up, so release the minted id before refusing.
      await releaseActivationShield(shieldId);
      if (error instanceof ComputerBackendError) throw error;
      throw new ComputerBackendError(
        `The activation shield could not be shown, so the window was not raised: ${
          error instanceof Error ? error.message : String(error)
        }`,
      );
    }
  }

  /** Release is cancellation-immune because it must still land while the operation that engaged the shield is torn down. */
  async function releaseActivationShield(shieldId: string): Promise<void> {
    const release = deps.backend.releaseShield?.bind(deps.backend);
    if (!release) return;
    try {
      await withoutDesktopCancellation(() => release(shieldId));
    } catch (error) {
      console.warn("[computer] activation shield release failed", {
        shieldId,
        error: error instanceof Error ? error.message : String(error),
      });
    }
  }

  /** Counted without a thread record because the lease's in-flight guard reads it; otherwise the desktop could be taken mid-drag. */
  async function withAgentActivity<A>(
    threadId: string,
    action: () => Promise<A>,
    signal?: AbortSignal,
    turnId?: string,
    operationKey?: string,
  ): Promise<A> {
    assertDesktopOperationAdmission();
    let authority = authorityRevocations.get(threadId);
    if (authority?.signal.aborted) {
      // A revoked broadcast must not poison later calls, so mint a fresh one for a re-armed thread.
      authority = undefined;
      authorityRevocations.delete(threadId);
    }
    if (!authority) {
      authority = new AbortController();
      authorityRevocations.set(threadId, authority);
    }
    const admissionSignal = signal ? AbortSignal.any([signal, authority.signal]) : authority.signal;
    const execute = async (): Promise<A> => {
      assertControlAuthority(threadId);
      const controller = new AbortController();
      let live = activeAuthorities.get(threadId);
      if (!live) {
        live = new Set();
        activeAuthorities.set(threadId, live);
      }
      live.add(controller);
      const owner = agentThreadId(threadId);
      if (owner === undefined) {
        try {
          return await withDesktopOperationSignal(controller.signal, action);
        } finally {
          live.delete(controller);
          if (live.size === 0) activeAuthorities.delete(threadId);
        }
      }
      if (turnId) authorityTurns.set(owner, turnId);
      const depth = (agentCallsInFlight.get(owner) ?? 0) + 1;
      agentCallsInFlight.set(owner, depth);
      if (depth === 1) publishCached(owner);
      try {
        return await withDesktopOperationSignal(controller.signal, action);
      } finally {
        live.delete(controller);
        if (live.size === 0) activeAuthorities.delete(threadId);
        const remaining = Math.max(0, (agentCallsInFlight.get(owner) ?? 1) - 1);
        if (remaining === 0) {
          agentCallsInFlight.delete(owner);
          releaseBackgroundControl(owner, undefined, true);
          if (
            lease?.threadId !== owner &&
            ![...backgroundLeases.values()].some((entry) => entry.threadId === owner)
          ) {
            authorityTurns.delete(owner);
          }
          if (lease?.threadId === owner && lease.releaseRequested) {
            const requestedTurnId = lease.releaseRequestedTurnId;
            const stillMatches =
              requestedTurnId === undefined
                ? lease.turnId === undefined
                : lease.turnId === requestedTurnId;
            if (stillMatches) {
              await withoutDesktopCancellation(() => releaseDesktopControl(owner, requestedTurnId));
            } else {
              delete lease.releaseRequested;
              delete lease.releaseRequestedTurnId;
              publishCached(owner);
            }
          } else {
            publishCached(owner);
          }
        } else {
          agentCallsInFlight.set(owner, remaining);
        }
      }
    };
    return withComputerCall(() =>
      operationKey
        ? deps.operations.runScoped(operationKey, execute, admissionSignal)
        : deps.operations.run(execute, admissionSignal),
    );
  }

  function canUseBackgroundTarget(): boolean {
    return (
      deps.backend.exactTargetBackgroundInput === true && desktopDeliveryMode() !== "foreground"
    );
  }

  function withSemanticControl<A>(
    threadId: string | undefined,
    windowId: string | undefined,
    action: () => Promise<A>,
  ): Promise<A> {
    return windowId && canUseBackgroundTarget()
      ? withBackgroundWindowControl(threadId, windowId, action)
      : withDesktopControl(threadId, action);
  }

  function withBackgroundProcessControl<A>(
    threadId: string | undefined,
    windowId: string | undefined,
    action: () => Promise<A>,
  ): Promise<A> {
    if (!windowId || !canUseBackgroundTarget()) return withDesktopControl(threadId, action);
    return withBackgroundResourceControl(
      threadId,
      async () => {
        const window = await deps.resolveWindowTarget(threadId, windowId);
        if (window.pid === undefined || window.pid <= 0) {
          throw new ComputerBackendError(
            "Background input needs a verified application process for the exact window.",
          );
        }
        return { key: `process:${window.pid}`, pid: window.pid };
      },
      action,
    );
  }

  function withBackgroundAppControl(
    threadId: string | undefined,
    app: string,
    action: () => Promise<ComputerLaunchAppResult>,
  ): Promise<ComputerLaunchAppResult> {
    if (!canUseBackgroundTarget()) return withDesktopControl(threadId, action);
    return withBackgroundResourceControl(
      threadId,
      async () => {
        deps.assertDrivenAppAllowed(app);
        const apps = await deps.backend.listApps?.();
        const spelling = app.trim().toLowerCase();
        const matches =
          apps?.filter((candidate) =>
            [candidate.name, candidate.bundleId, candidate.launchPath].some(
              (name) => name?.toLowerCase() === spelling,
            ),
          ) ?? [];
        // Never guess which process LaunchServices will choose among several running instances of the same app.
        const running = matches.filter((candidate) => candidate.running && candidate.pid > 0);
        if (running.length > 1) {
          throw new ComputerBackendError(
            "Several running applications match this launch. Use an exact existing window instead.",
          );
        }
        const target = running[0] ?? matches[0];
        return target?.running
          ? { key: `process:${target.pid}`, pid: target.pid }
          : {
              key: `application:${(target?.bundleId ?? target?.launchPath ?? target?.name ?? spelling).toLowerCase()}`,
            };
      },
      async (target) => {
        const result = await action();
        const held = backgroundLeases.get(target.key);
        const pid = result.pid ?? result.window?.pid;
        if (held && held.threadId === agentThreadId(threadId) && pid !== undefined && pid > 0) {
          backgroundLeases.set(target.key, { ...held, target: { ...target, pid } });
        }
        return result;
      },
    );
  }

  function withBackgroundResourceControl<A>(
    threadId: string | undefined,
    resolve: () => Promise<BackgroundControlTarget>,
    action: (target: BackgroundControlTarget) => Promise<A>,
  ): Promise<A> {
    assertDesktopOperationAdmission();
    const owner = agentThreadId(threadId);
    if (owner === undefined) lastUserDesktopInputAt = deps.now();
    return deps.operations.run(async () => {
      assertControlAuthority(owner);
      assertInputNotPaused(owner);
      const target = await resolve();
      assertDesktopOperationActive();
      claimBackgroundControl(owner, target);
      engageBackend();
      try {
        return await withComputerCall(() => action(target));
      } catch (error) {
        recordInputPause(owner, error);
        throw error;
      }
    });
  }

  function claimBackgroundControl(
    owner: string | undefined,
    target: BackgroundControlTarget,
  ): void {
    if (owner === undefined) return;
    const now = deps.now();
    if (lease && lease.threadId !== owner && !isLeaseStale(lease, now)) {
      throw new ComputerLeaseError();
    }
    if (lease && isLeaseStale(lease, now)) {
      authorityTurns.delete(lease.threadId);
      lease = null;
    }
    for (const [key, entry] of backgroundLeases) {
      if (isLeaseStale(entry, now)) {
        backgroundLeases.delete(key);
        clearEvictedBackgroundOwner(entry.threadId);
        continue;
      }
      const sameProcess = target.pid !== undefined && target.pid === entry.target.pid;
      const conflict =
        target.key === key || (sameProcess && (!target.windowId || !entry.target.windowId));
      if (conflict && entry.threadId !== owner) throw new ComputerLeaseError(true);
    }
    const claiming = currentComputerTask();
    const turnId =
      (claiming?.threadId === owner ? claiming.turnId : undefined) ?? authorityTurns.get(owner);
    const held = backgroundLeases.get(target.key);
    backgroundLeases.set(target.key, {
      threadId: owner,
      target,
      ...(turnId ? { turnId } : {}),
      lastActivityMs: now,
      ...(held?.threadId === owner && held.turnId === turnId && held.releaseRequested
        ? { releaseRequested: true, releaseRequestedTurnId: held.releaseRequestedTurnId }
        : {}),
    });
    if (held?.threadId !== owner) publishOwnershipCached();
  }

  function publishOwnershipCached(): void {
    for (const threadId of deps.threads.keys()) publishCached(threadId);
  }

  function clearEvictedBackgroundOwner(owner: string): void {
    if (
      lease?.threadId === owner ||
      [...backgroundLeases.values()].some((entry) => entry.threadId === owner)
    )
      return;
    authorityTurns.delete(owner);
    const state = deps.threads.get(owner);
    if (state) state.paneSurfaced = false;
    publishOwnershipCached();
  }

  function releaseBackgroundControl(owner: string, turnId?: string, onlyRequested = false): void {
    let changed = false;
    for (const [key, entry] of backgroundLeases) {
      if (entry.threadId !== owner || (turnId && entry.turnId && entry.turnId !== turnId)) continue;
      if (
        onlyRequested &&
        (!entry.releaseRequested || entry.releaseRequestedTurnId !== entry.turnId)
      )
        continue;
      if ((agentCallsInFlight.get(owner) ?? 0) > 0) {
        entry.releaseRequested = true;
        entry.releaseRequestedTurnId = turnId ?? entry.turnId;
      } else {
        backgroundLeases.delete(key);
        changed = true;
      }
    }
    if (
      lease?.threadId !== owner &&
      ![...backgroundLeases.values()].some((entry) => entry.threadId === owner)
    ) {
      const state = deps.threads.get(owner);
      if (state) state.paneSurfaced = false;
    }
    if (changed) publishOwnershipCached();
  }

  function withBackgroundWindowControl<A>(
    threadId: string | undefined,
    windowId: string,
    action: () => Promise<A>,
  ): Promise<A> {
    if (desktopDeliveryMode() === "foreground") return withDesktopControl(threadId, action);
    assertDesktopOperationAdmission();
    const owner = agentThreadId(threadId);
    if (owner === undefined) lastUserDesktopInputAt = deps.now();
    return deps.operations.runScoped(windowId, async () => {
      assertControlAuthority(owner);
      assertInputNotPaused(owner);
      const target = await deps.resolveWindowTarget(threadId, windowId);
      assertDesktopOperationActive();
      claimBackgroundControl(owner, {
        key: `window:${windowId}`,
        windowId,
        ...(target.pid !== undefined ? { pid: target.pid } : {}),
      });
      engageBackend();
      try {
        return await withComputerCall(action);
      } catch (error) {
        recordInputPause(owner, error);
        throw error;
      }
    });
  }

  function withDesktopControl<A>(
    threadId: string | undefined,
    action: () => Promise<A>,
    beforeClaim?: () => void,
  ): Promise<A> {
    assertDesktopOperationAdmission();
    const owner = agentThreadId(threadId);
    if (owner === undefined) lastUserDesktopInputAt = deps.now();
    if (owner && lease && lease.threadId !== owner && !isLeaseStale(lease, deps.now())) {
      return Promise.reject(new ComputerLeaseError());
    }
    return deps.operations.run(async () => {
      assertControlAuthority(owner);
      // A paused thread is refused before it can take the lease, clear focus, or announce itself.
      assertInputNotPaused(owner);
      // Admission precedes the lease claim because even clearFocusWindow and cursor setup may cold-start a native process.
      beforeClaim?.();
      await claimDesktopControl(threadId);
      assertDesktopOperationActive();
      try {
        return await withComputerCall(action);
      } catch (error) {
        recordInputPause(owner, error);
        throw error;
      }
    });
  }

  async function refreshInputPause(
    windowId: string,
    windows: readonly ComputerWindow[],
  ): Promise<void> {
    if (!deps.backend.checkInputReady) return;
    const observingThread = currentComputerTask()?.threadId;
    const observedWindow = windows.find((window) => window.id === windowId);
    const paused = [...deps.threads.entries()].filter(
      ([threadId, state]) =>
        (observingThread === undefined || observingThread === threadId) &&
        state.inputPause &&
        (!state.inputPause.windowId ||
          state.inputPause.windowId === windowId ||
          (state.inputPause.pid !== undefined &&
            observedWindow?.pid === state.inputPause.pid &&
            observedWindow.visible &&
            !observedWindow.minimized &&
            observedWindow.onCurrentSpace !== false) ||
          (state.inputPause.pid === undefined &&
            !windows.some((window) => window.id === state.inputPause?.windowId))),
    );
    if (paused.length === 0) return;
    const snapshots = paused.map(([threadId, state]) => ({
      threadId,
      state,
      pause: state.inputPause,
      generation: deps.controlState.get(threadId).generation,
    }));
    try {
      await deps.backend.checkInputReady(windowId);
    } catch {
      return;
    }
    assertDesktopOperationActive();
    for (const { threadId, state, pause, generation } of snapshots) {
      if (deps.threads.get(threadId) !== state || state.inputPause !== pause) continue;
      // Only a still-authorized thread may resume; one revoked or re-armed while the readiness probe ran keeps its pause.
      if (!canActivateControl(threadId, generation)) continue;
      delete state.inputPause;
      state.lastError = null;
      publishCached(threadId);
    }
  }

  function getInputPause(
    windowId: string | undefined,
  ): ThreadComputerState["inputPause"] | undefined {
    return (
      (lease ? deps.threads.get(lease.threadId)?.inputPause : undefined) ??
      (windowId
        ? [...deps.threads.values()].find((thread) => thread.inputPause?.windowId === windowId)
            ?.inputPause
        : undefined)
    );
  }

  function recordLaunchFocusInputPause(owner: string, result: ComputerLaunchAppResult): void {
    const state = threadRuntime(owner);
    state.inputPause = {
      ...(result.window ? { windowId: result.window.id } : {}),
      ...(result.pid !== undefined ? { pid: result.pid } : {}),
      message:
        "The app changed desktop focus while launching. The launch already happened; do not replay it. Observe the app's exact window before continuing background input.",
    };
    publishCached(owner);
  }

  async function claimDesktopControl(threadId: string | undefined): Promise<void> {
    engageBackend();
    const owner = agentThreadId(threadId);
    if (owner === undefined) return;
    await deps.capturePreActionWindowIds();
    const now = deps.now();
    for (const [key, entry] of backgroundLeases) {
      if (isLeaseStale(entry, now)) {
        backgroundLeases.delete(key);
        clearEvictedBackgroundOwner(entry.threadId);
      } else if (entry.threadId !== owner) throw new ComputerLeaseError();
    }
    const held = lease;
    const heldStale = held !== null && isLeaseStale(held, now);
    if (held && held.threadId !== owner && !heldStale) {
      throw new ComputerLeaseError();
    }
    if (heldStale) {
      authorityTurns.delete(held.threadId);
      // Clear paneSurfaced here because the evicted owner's release returns early and never reaches the reset.
      const evicted = deps.threads.get(held.threadId);
      if (evicted) evicted.paneSurfaced = false;
    }
    const changed = held?.threadId !== owner;
    assertDesktopOperationActive();
    if (changed) {
      await deps.backend.clearFocusWindow?.();
      assertDesktopOperationActive();
    }
    const claimingTask = currentComputerTask();
    const stampedTurnId =
      (claimingTask && agentThreadId(claimingTask.threadId) === owner
        ? claimingTask.turnId
        : undefined) ?? authorityTurns.get(owner);
    lease = {
      threadId: owner,
      ...(stampedTurnId ? { turnId: stampedTurnId } : {}),
      lastActivityMs: now,
      ...(!changed && held?.releaseRequested
        ? {
            releaseRequested: true,
            releaseRequestedTurnId: held.releaseRequestedTurnId,
          }
        : {}),
    };
    if (heldStale) {
      recordLeaseLifecycle("stale-reclaimed", held, {
        idleMs: now - held.lastActivityMs,
        nextThreadId: owner,
      });
    }
    if (changed || heldStale || held?.turnId !== lease.turnId) {
      recordLeaseLifecycle("acquired", lease);
    }
    if (changed) {
      await announceDrivingAgent(owner);
      await publishAllThreads();
    }
  }

  function recordLeaseLifecycle(
    event: "acquired" | "release-requested" | "released" | "stale-reclaimed",
    entry: DesktopLease,
    detail?: { readonly idleMs: number; readonly nextThreadId: string },
  ): void {
    console.info("[computer] desktop lease", {
      ts: new Date(deps.now()).toISOString(),
      event,
      threadId: entry.threadId,
      ...(entry.turnId ? { turnId: entry.turnId } : {}),
      ...detail,
    });
  }

  async function announceDrivingAgent(threadId: string | null): Promise<void> {
    deps.cursorActivity.setOwner(threadId);
    if (!deps.backend.setDrivingAgent) return;
    const label = threadId === null ? null : (threadLabels.get(threadId) ?? null);
    await deps.backend.setDrivingAgent(label).catch(() => undefined);
  }

  function setThreadLabel(threadId: string, label: string | null): void {
    const owner = agentThreadId(threadId);
    if (owner === undefined) return;
    const trimmed = label?.trim();
    if (trimmed) {
      if (threadLabels.get(owner) === trimmed) return;
      threadLabels.delete(owner);
      threadLabels.set(owner, trimmed);
      for (const id of threadLabels.keys()) {
        if (threadLabels.size <= 256) break;
        if (id === owner || id === lease?.threadId || agentCallsInFlight.has(id)) continue;
        threadLabels.delete(id);
      }
    } else {
      if (!threadLabels.delete(owner)) return;
    }
    if (lease?.threadId === owner) void announceDrivingAgent(owner);
  }

  async function releaseDesktopControl(threadId: string, turnId?: string): Promise<void> {
    const owner = agentThreadId(threadId);
    if (owner === undefined) return;
    deps.spaceBroker.release(owner, turnId);
    releaseBackgroundControl(owner, turnId);
    const cleanupTurnId =
      turnId ??
      (!controlDisabled(owner) && !suspendedThreads.has(owner) && lease?.threadId === owner
        ? lease.turnId
        : authorityTurns.get(owner));
    // Preview teardown is not awaited because on the deferred path that would keep the operation from draining and leave the lease held.
    void Promise.resolve()
      .then(() => deps.backend.endTask?.(owner, cleanupTurnId))
      .catch((error: unknown) => {
        void recordThreadError(owner, `Preview cleanup failed: ${errorMessage(error)}`).catch(
          () => undefined,
        );
      });
    if (lease?.threadId !== owner) {
      if (
        (agentCallsInFlight.get(owner) ?? 0) === 0 &&
        ![...backgroundLeases.values()].some((entry) => entry.threadId === owner) &&
        (!turnId || authorityTurns.get(owner) === turnId)
      )
        authorityTurns.delete(owner);
      publishCached(owner);
      return;
    }
    if (turnId && lease.turnId && lease.turnId !== turnId) return;
    if ((agentCallsInFlight.get(owner) ?? 0) > 0) {
      if (!lease.releaseRequested) {
        recordLeaseLifecycle("release-requested", lease);
      }
      lease.releaseRequested = true;
      lease.releaseRequestedTurnId = turnId ?? lease.turnId;
      return;
    }
    const releasedTurnId = lease.turnId;
    await deps.operations.run(async () => {
      if (lease?.threadId !== owner) return;
      // The queue can admit a newer turn before this release runs, so even a thread-level teardown belongs to the turn observed above.
      if (lease.turnId !== releasedTurnId) return;
      await deps.backend.clearFocusWindow?.();
      recordLeaseLifecycle("released", lease);
      lease = null;
      authorityTurns.delete(owner);
      const runtime = deps.threads.get(owner);
      if (runtime) runtime.paneSurfaced = false;
      await announceDrivingAgent(null);
    });
    await publishAllThreads();
  }

  /** A call still running holds the pointer or keyboard, and elapsed time says nothing about whether it has finished. */
  function isLeaseStale(entry: DesktopLease, now: number): boolean {
    if (now - entry.lastActivityMs < deps.leaseIdleMs) return false;
    return (agentCallsInFlight.get(entry.threadId) ?? 0) === 0;
  }

  async function recordThreadError(threadId: string, message: string): Promise<void> {
    const state = deps.threads.get(threadId);
    if (!state) return;
    state.reportedError = clampComputerMessage(
      message,
      "The computer backend reported an error without a message.",
    );
    await publish(threadId).catch(() => undefined);
  }

  async function handleThreadRemoved(threadId: string): Promise<void> {
    deps.spaceBroker.release(threadId);
    // Cancel synchronously before the suspend can yield, so a prompt admitted just before settles now rather than at the gate's timeout.
    computerApprovalGate.cancelThread(threadId);
    suspendedThreads.add(threadId);
    // A rejected or wedged stop must not skip removal, or the thread could reappear as lease owner until the idle backstop.
    await withControlTeardownTimeout(revokeControl(threadId)).catch(() => undefined);
    publishChains.delete(threadId);
    deps.threads.delete(threadId);
    threadLabels.delete(threadId);
    authorityTurns.delete(threadId);
    authorityRevocations.delete(threadId);
    activeAuthorities.delete(threadId);
    await withControlTeardownTimeout(releaseDesktopControl(threadId)).catch(() => undefined);
    // Browser sessions are thread-scoped, so teardown cannot ride the lease release; the driver's transport-EOF reaper backs up a failed end.
    await withControlTeardownTimeout(
      deps.backend.browser?.endThread?.(threadId) ?? Promise.resolve(),
    ).catch(() => undefined);
  }

  async function handleThreadRestored(threadId: string): Promise<void> {
    await pendingStops.get(threadId)?.catch(() => undefined);
    suspendedThreads.delete(threadId);
    authorityRevocations.delete(threadId);
  }

  async function getThreadState(threadId: string): Promise<ThreadComputerState> {
    // A suspended thread is mid-removal, and recreating its record would resurrect it.
    const state = suspendedThreads.has(threadId)
      ? (deps.threads.get(threadId) ?? newThreadRuntime())
      : threadRuntime(threadId);
    await refreshPhysicalState();
    return (await publish(threadId)) ?? threadSnapshot(threadId, state);
  }

  function setActivity(text: string | null): void {
    activity = text;
    for (const threadId of deps.threads.keys()) publishCached(threadId);
  }

  function actionResult(
    threadId: string | undefined,
    action: string,
    point: ComputerPoint | undefined,
    result: ComputerBackendActionResult | void,
    windowId?: string,
  ): ComputerActionResult {
    const merged = computerBackendActionResult(deps.computerId, action, {
      ...(point ? { point } : {}),
      ...(windowId !== undefined ? { windowId } : {}),
      ...(result === undefined ? {} : result),
    });
    const call = currentComputerCall();
    call?.timing?.setOperation(action);
    call?.recordActionProof(result);
    emitAction(threadId, action, merged);
    const attributed = agentThreadId(threadId);
    const state = attributed ? deps.threads.get(attributed) : undefined;
    if (attributed && state && merged.point) {
      state.cursor = merged.point;
      publishCached(attributed);
    }
    return merged;
  }

  function emitAction(
    threadId: string | undefined,
    action: string,
    result?: ComputerActionResult,
  ): void {
    const attributed = agentThreadId(threadId);
    if (attributed) surfacePaneForAgent(attributed);
    emit({
      type: "computer.action",
      ...(result?.windowId ? { windowId: result.windowId } : {}),
      ...(result?.delivery ? { delivery: result.delivery } : {}),
      action,
      ok: true,
      ...(attributed ? { threadId: ThreadId.makeUnsafe(attributed) } : {}),
    });
  }

  function surfacePaneForAgent(threadId: string): void {
    // A removed thread must not resurrect: a late action would recreate its runtime record and emit pane requests.
    if (suspendedThreads.has(threadId)) return;
    const state = threadRuntime(threadId);
    if (state.paneSurfaced) return;
    state.paneSurfaced = true;
    emit({
      type: "computer.open-pane-requested",
      threadId: ThreadId.makeUnsafe(threadId),
    });
  }

  /** Overlapping publishes each bump version and the second overwrites the first, which leaked duplicate versions to the pane. */
  function publishCached(threadId: string): ThreadComputerState | undefined {
    const state = deps.threads.get(threadId);
    if (!state || deps.isDisposed()) return undefined;
    state.version = ++nextStateVersion;
    const snapshot = threadSnapshot(threadId, state);
    state.reportedError = null;
    emit({ type: "computer.thread-state", state: snapshot });
    return snapshot;
  }

  async function publish(threadId: string): Promise<ThreadComputerState | undefined> {
    const previous = publishChains.get(threadId) ?? Promise.resolve();
    const next = previous.then(() => publishNow(threadId));
    const settled = next.catch(() => undefined);
    publishChains.set(threadId, settled);
    try {
      return await next;
    } finally {
      if (publishChains.get(threadId) === settled) publishChains.delete(threadId);
    }
  }

  async function publishNow(threadId: string): Promise<ThreadComputerState | undefined> {
    const state = deps.threads.get(threadId);
    if (!state) return undefined;
    try {
      if (!physicalState && !physicalFailure) await refreshPhysicalState();
      if (physicalFailure) throw new Error(physicalFailure);
      const physical = physicalState;
      if (physical) {
        state.availability = physical.availability;
        if (physical.windows) state.windows = physical.windows;
        if (physical.screenSize) state.screenSize = physical.screenSize;
      }
      state.lastError = null;
    } catch (error) {
      state.lastError = clampComputerMessage(
        errorMessage(error),
        "The computer backend reported an error without a message.",
      );
    }
    if (deps.isDisposed() || deps.threads.get(threadId) !== state) return undefined;
    state.version = ++nextStateVersion;
    const snapshot = threadSnapshot(threadId, state);
    state.reportedError = null;
    emit({ type: "computer.thread-state", state: snapshot });
    return snapshot;
  }

  async function publishAllThreads(): Promise<void> {
    await refreshPhysicalState();
    publishAllDepth += 1;
    try {
      for (const threadId of deps.threads.keys()) await publish(threadId);
    } finally {
      publishAllDepth -= 1;
      if (publishAllDepth === 0 && windowsPublishPending) {
        windowsPublishPending = false;
        scheduleWindowsPublish();
      }
    }
  }

  /** Coalesce republishes because a pass's own window reads report changes, which looped; a running pass re-arms the timer on exit. */
  function scheduleWindowsPublish(): void {
    if (deps.isDisposed()) return;
    if (publishAllDepth > 0) {
      windowsPublishPending = true;
      return;
    }
    if (windowsPublishTimer !== undefined) return;
    windowsPublishTimer = setTimeout(() => {
      windowsPublishTimer = undefined;
      if (deps.isDisposed()) return;
      void publishAllThreads().catch(() => undefined);
    }, deps.windowsPublishDebounceMs);
    windowsPublishTimer.unref?.();
  }

  /** Republish from cached state: asking the backend from its own supervision event would add a D-Bus round trip per failure, a reconnect storm. */
  function republishAllThreads(): void {
    if (deps.isDisposed()) return;
    for (const [threadId, state] of deps.threads) {
      state.version = ++nextStateVersion;
      emit({
        type: "computer.thread-state",
        state: threadSnapshot(threadId, state),
      });
    }
  }

  function newThreadRuntime(): ThreadComputerRuntimeState {
    return {
      version: ++nextStateVersion,
      lastError: null,
      reportedError: null,
      windows: [],
      screenSize: { width: 1, height: 1 },
      availability: {
        kind: "backend-unavailable",
        message: "Computer state has not been queried yet",
      },
      paneSurfaced: false,
    };
  }

  function threadRuntime(threadId: string): ThreadComputerRuntimeState {
    let state = deps.threads.get(threadId);
    if (!state) {
      state = newThreadRuntime();
      deps.threads.set(threadId, state);
    } else {
      deps.threads.delete(threadId);
      deps.threads.set(threadId, state);
    }
    for (const [id, candidate] of deps.threads) {
      if (deps.threads.size <= 256) break;
      if (
        id === threadId ||
        id === lease?.threadId ||
        agentCallsInFlight.has(id) ||
        publishChains.has(id) ||
        candidate.paneSurfaced ||
        candidate.inputPause
      )
        continue;
      deps.threads.delete(id);
      threadLabels.delete(id);
    }
    return state;
  }

  function threadSnapshot(
    threadId: string,
    state: ThreadComputerRuntimeState,
  ): ThreadComputerState {
    const backgroundOwners = new Set([...backgroundLeases.values()].map((entry) => entry.threadId));
    const controlOwner = lease?.threadId ?? (backgroundOwners.has(threadId) ? threadId : undefined);
    return {
      threadId: ThreadId.makeUnsafe(threadId),
      controlGeneration: deps.controlState.get(threadId).generation,
      version: state.version,
      computerId: deps.computerId,
      windows: state.windows,
      screenSize: state.screenSize,
      ...(state.cursor ? { cursor: state.cursor } : {}),
      agentActive: (agentCallsInFlight.get(threadId) ?? 0) > 0,
      ...(activity && lease?.threadId === threadId ? { activity } : {}),
      ...(state.inputPause ? { inputPause: state.inputPause } : {}),
      controlledByOtherThread: lease !== null && lease.threadId !== threadId,
      ...(backgroundOwners.size > 1 ? { sharedPreviewUnavailable: true } : {}),
      ...(controlOwner
        ? {
            controlOwnerThreadId: ThreadId.makeUnsafe(controlOwner),
            controlOwnerLabel: (threadLabels.get(controlOwner) ?? "Agent").slice(0, 512),
          }
        : {}),
      availability: correctedAvailability(state.availability),
      health: backendHealth,
      capabilities: deps.getBackendCapabilities(),
      lastError: state.reportedError ?? state.lastError,
    };
  }

  function correctedAvailability(availability: ComputerAvailability): ComputerAvailability {
    // A backend nobody asked to connect is idle, not disconnected; correcting before first use would report every KDE desktop as broken.
    if (!backendEngaged) return availability;
    if (backendHealth.status === "connected" || availability.kind !== "available") {
      return availability;
    }
    return {
      kind: "backend-unavailable",
      message: healthUnavailableMessage(backendHealth),
    };
  }

  function recordError(error: unknown): void {
    const message = clampComputerMessage(
      errorMessage(error),
      "The computer backend reported an error without a message.",
    );
    for (const state of deps.threads.values()) state.reportedError = message;
    if (deps.threads.size === 0) return;
    errorRepublishTimer ??= setTimeout(() => {
      errorRepublishTimer = undefined;
      for (const threadId of deps.threads.keys()) {
        void publish(threadId).catch(() => undefined);
      }
    }, COMPUTER_ERROR_REPUBLISH_DEBOUNCE_MS);
    errorRepublishTimer.unref?.();
  }

  function emit(event: ComputerEvent): void {
    for (const listener of listeners) {
      try {
        listener(event);
      } catch {}
    }
  }

  function clearTimers(): void {
    if (windowsPublishTimer !== undefined) clearTimeout(windowsPublishTimer);
    windowsPublishTimer = undefined;
    windowsPublishPending = false;
    if (errorRepublishTimer !== undefined) clearTimeout(errorRepublishTimer);
    errorRepublishTimer = undefined;
  }

  function clearListeners(): void {
    listeners.clear();
  }

  function flushAuditLog(): Promise<void> {
    return deps.auditLog.flush();
  }

  return {
    isBackendEngaged,
    engageBackend,
    getBackendHealth,
    handleWindowsChanged,
    handleHealthChanged,
    republishAllThreads,
    onEvent,
    canActivateControl,
    recordComputerAudit,
    getAuditHistory,
    admitControl,
    canContinueChatControl,
    setControlEnabled,
    emergencyStopInput,
    activateWindow,
    foregroundWithRestore,
    withForegroundRestore,
    withAgentActivity,
    canUseBackgroundTarget,
    withSemanticControl,
    withBackgroundProcessControl,
    withBackgroundAppControl,
    withDesktopControl,
    withBackgroundWindowControl,
    refreshInputPause,
    getInputPause,
    recordLaunchFocusInputPause,
    setThreadLabel,
    releaseDesktopControl,
    recordThreadError,
    handleThreadRemoved,
    handleThreadRestored,
    getThreadState,
    setActivity,
    actionResult,
    emitAction,
    correctedAvailability,
    recordError,
    clearTimers,
    clearListeners,
    flushAuditLog,
  };
}
