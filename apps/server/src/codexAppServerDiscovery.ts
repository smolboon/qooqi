import { randomUUID } from "node:crypto";

import {
  ThreadId,
  type ProviderComposerCapabilities,
  type ProviderListModelsResult,
  type ProviderListPluginsResult,
  type ProviderReadPluginResult,
  type ProviderListSkillsResult,
  type ProviderSession,
  type ServerVoiceTranscriptionInput,
  type ServerVoiceTranscriptionResult,
} from "@qooqi/contracts";
import { prewarmChatGptVoiceTranscriptionConnection } from "@qooqi/shared/chatGptVoiceTranscription";

import {
  buildCodexInitializeParams,
  CODEX_DEFAULT_MODEL,
  CODEX_VOICE_AUTH_CACHE_TTL_MS,
  codexAuthFingerprintForOptions,
  codexDiscoveryOptionsCacheKey,
  getRecentCacheEntry,
  normalizeCodexDiscoveryOptions,
  readCodexAccountSnapshot,
  readString,
  setRecentCacheEntry,
  shouldRetrySkillsListWithCwdFallback,
  type CodexDiscoveryOptions,
  type CodexPluginListInput,
  type CodexPluginReadInput,
  type CodexSessionContext,
  type CodexSkillListInput,
  type CodexVoiceTranscriptionAuthContext,
  type spawnCodexAppServer,
} from "./codexAppServerHelpers.ts";
import {
  CODEX_APP_SERVER_MAX_DISCOVERY_FRAME_BYTES,
  CodexJsonlFramer,
  CodexJsonlWriter,
} from "./codexAppServerTransport.ts";
import type { PreparedCodexAuthTracking } from "./codexProcessEnv.ts";
import { createLogger } from "./logger.ts";
import {
  parseCodexModelListResponse,
  parseCodexPluginListResponse,
  parseCodexPluginReadResponse,
  parseCodexSkillsListResponse,
} from "./provider/codexDiscoveryCatalog.ts";
import { transcribeVoiceWithChatGptSession } from "./voiceTranscription.ts";

const log = createLogger("codex");

function getComposerCapabilities(): ProviderComposerCapabilities {
  return {
    provider: "codex",
    supportsSkillMentions: true,
    supportsSkillDiscovery: true,
    supportsNativeSlashCommandDiscovery: false,
    supportsPluginMentions: true,
    supportsPluginDiscovery: true,
    supportsRuntimeModelList: true,
    supportsThreadCompaction: true,
    supportsThreadImport: true,
  };
}

export interface CodexAppServerDiscoveryDeps {
  readonly sessions: Map<ThreadId, CodexSessionContext>;
  readonly discoverySessions: Map<string, CodexSessionContext>;
  readonly discoverySessionStartups: Map<string, Promise<CodexSessionContext>>;
  readonly discoverySessionIdleMs: number;
  readonly getDiscoveryShutdownSignal: () => AbortSignal;
  readonly spawnAppServer: typeof spawnCodexAppServer;
  readonly assertSupportedCodexCliVersion: (input: {
    readonly binaryPath: string;
    readonly cwd: string;
    readonly homePath?: string;
    readonly shadowHomePath?: string;
    readonly accountId?: string;
    readonly environment?: Readonly<Record<string, string>>;
    readonly minimumVersion?: string;
    readonly minimumVersionRequirement?: string;
    readonly expectedSharedContinuationGeneration?: string;
    readonly codexImportHome?: string;
  }) => Promise<string>;
  readonly buildSessionProcessEnv: (
    codexOptions: CodexDiscoveryOptions | undefined,
    expectedCodexContinuationGeneration?: string,
  ) => Promise<{
    env: NodeJS.ProcessEnv;
    authTracking: PreparedCodexAuthTracking;
    authFingerprint: string;
  }>;
  readonly registerQooqiSkillsRoot: (context: CodexSessionContext) => Promise<void>;
  readonly teardownContextProcess: (context: CodexSessionContext) => Promise<void>;
  readonly rejectPendingRequests: (context: CodexSessionContext, error: Error) => void;
  readonly attachProcessListeners: (context: CodexSessionContext) => void;
  readonly sendRequest: <TResponse>(
    context: CodexSessionContext,
    method: string,
    params: unknown,
    timeoutMs?: number,
  ) => Promise<TResponse>;
  readonly writeMessage: (context: CodexSessionContext, message: unknown) => Promise<void>;
  readonly updateSession: (context: CodexSessionContext, updates: Partial<ProviderSession>) => void;
  readonly requireSession: (threadId: ThreadId) => CodexSessionContext;
  readonly isContextAuthCurrent: (context: CodexSessionContext) => boolean;
  readonly assertContextAuthCurrent: (context: CodexSessionContext) => void;
  readonly assertDiscoveryAuthMatchesRequest: (
    context: CodexSessionContext,
    codexOptions: CodexDiscoveryOptions | undefined,
    expectedFingerprint: string,
  ) => void;
  readonly assertDiscoveryRequestAuthCurrent: (
    codexOptions: CodexDiscoveryOptions | undefined,
    expectedFingerprint: string,
  ) => void;
  readonly isContextInitializedAndRoutable: (context: CodexSessionContext) => boolean;
  readonly resolveContextForDiscovery: (
    threadId?: string,
    cwd?: string,
    codexOptions?: CodexDiscoveryOptions,
    expectedAuthFingerprint?: string,
    dedicated?: boolean,
  ) => Promise<CodexSessionContext>;
  readonly resolveVoiceTranscriptionAuth: (input: {
    readonly cwd?: string;
    readonly threadId?: string;
    readonly codexOptions?: CodexDiscoveryOptions;
    readonly refreshToken: boolean;
  }) => Promise<CodexVoiceTranscriptionAuthContext>;
  readonly loadVoiceTranscriptionAuth: (input: {
    readonly cwd?: string;
    readonly threadId?: string;
    readonly codexOptions?: CodexDiscoveryOptions;
    readonly refreshToken: boolean;
  }) => Promise<CodexVoiceTranscriptionAuthContext>;
  readonly getOrCreateDiscoverySession: (
    cwd: string,
    codexOptions?: CodexDiscoveryOptions,
    expectedAuthFingerprint?: string,
  ) => Promise<CodexSessionContext>;
  readonly createDiscoverySession: (
    discoveryKey: string,
    normalizedCwd: string,
    normalizedCodexOptions: CodexDiscoveryOptions | undefined,
    expectedAuthFingerprint: string,
  ) => Promise<CodexSessionContext>;
  readonly scheduleDiscoverySessionIdleStop: (discoveryKey: string) => void;
  readonly stopDiscoverySession: (discoveryKey: string) => Promise<void>;
  readonly stopDiscoverySessionContext: (context: CodexSessionContext) => Promise<void>;
}

export function createCodexAppServerDiscovery(deps: CodexAppServerDiscoveryDeps) {
  const discoverySessionIdleTimers = new Map<string, ReturnType<typeof setTimeout>>();
  let voiceAuthCache:
    | {
        readonly optionsKey: string;
        readonly loadedAt: number;
        readonly promise: Promise<CodexVoiceTranscriptionAuthContext>;
      }
    | undefined;
  const skillsCache = new Map<string, ProviderListSkillsResult>();
  const pluginsCache = new Map<string, ProviderListPluginsResult>();
  const pluginDetailCache = new Map<string, ProviderReadPluginResult>();

  async function listSkills(input: CodexSkillListInput): Promise<ProviderListSkillsResult> {
    const cwd = input.cwd.trim();
    const codexOptions = normalizeCodexDiscoveryOptions(input.codexOptions);
    const authFingerprint = codexAuthFingerprintForOptions(codexOptions);
    const cacheKey = JSON.stringify({
      cwd,
      threadId: input.threadId?.trim() || null,
      account: codexDiscoveryOptionsCacheKey(codexOptions),
      auth: authFingerprint,
    });
    if (!input.forceReload) {
      const cached = getRecentCacheEntry(skillsCache, cacheKey);
      if (cached) {
        deps.assertDiscoveryRequestAuthCurrent(codexOptions, authFingerprint);
        return {
          ...cached,
          cached: true,
        };
      }
    }

    const context = await deps.resolveContextForDiscovery(
      input.threadId,
      cwd,
      codexOptions,
      authFingerprint,
    );
    deps.assertDiscoveryAuthMatchesRequest(context, codexOptions, authFingerprint);
    let response: Record<string, unknown>;
    try {
      response = await deps.sendRequest<Record<string, unknown>>(context, "skills/list", {
        cwds: [cwd],
        ...(input.forceReload ? { forceReload: true } : {}),
      });
    } catch (error) {
      if (!shouldRetrySkillsListWithCwdFallback(error)) {
        throw error;
      }
      response = await deps.sendRequest<Record<string, unknown>>(context, "skills/list", {
        cwd,
        ...(input.forceReload ? { forceReload: true } : {}),
      });
    }
    const skills = parseCodexSkillsListResponse(response, cwd);
    const result: ProviderListSkillsResult = {
      skills,
      source: "codex-app-server",
      cached: false,
    };
    deps.assertDiscoveryAuthMatchesRequest(context, codexOptions, authFingerprint);
    setRecentCacheEntry(skillsCache, cacheKey, result);
    return result;
  }

  async function listPlugins(input: CodexPluginListInput): Promise<ProviderListPluginsResult> {
    const cwd = input.cwd?.trim() || null;
    const codexOptions = normalizeCodexDiscoveryOptions(input.codexOptions);
    const authFingerprint = codexAuthFingerprintForOptions(codexOptions);
    const cacheKey = JSON.stringify({
      cwd,
      threadId: input.threadId?.trim() || null,
      forceRemoteSync: input.forceRemoteSync === true,
      account: codexDiscoveryOptionsCacheKey(codexOptions),
      auth: authFingerprint,
    });
    if (!input.forceReload) {
      const cached = getRecentCacheEntry(pluginsCache, cacheKey);
      if (cached) {
        deps.assertDiscoveryRequestAuthCurrent(codexOptions, authFingerprint);
        return {
          ...cached,
          cached: true,
        };
      }
    }

    const context = await deps.resolveContextForDiscovery(
      input.threadId,
      cwd ?? undefined,
      codexOptions,
      authFingerprint,
      true,
    );
    deps.assertDiscoveryAuthMatchesRequest(context, codexOptions, authFingerprint);
    const response = await deps.sendRequest<Record<string, unknown>>(context, "plugin/list", {
      ...(cwd ? { cwds: [cwd] } : {}),
      ...(input.forceRemoteSync ? { forceRemoteSync: true } : {}),
    });
    const result: ProviderListPluginsResult = {
      ...parseCodexPluginListResponse(response),
      source: "codex-app-server",
      cached: false,
    };
    deps.assertDiscoveryAuthMatchesRequest(context, codexOptions, authFingerprint);
    setRecentCacheEntry(pluginsCache, cacheKey, result);
    return result;
  }

  async function readPlugin(input: CodexPluginReadInput): Promise<ProviderReadPluginResult> {
    const marketplacePath = input.marketplacePath.trim();
    const pluginName = input.pluginName.trim();
    const codexOptions = normalizeCodexDiscoveryOptions(input.codexOptions);
    const authFingerprint = codexAuthFingerprintForOptions(codexOptions);
    const cacheKey = JSON.stringify({
      marketplacePath,
      pluginName,
      account: codexDiscoveryOptionsCacheKey(codexOptions),
      auth: authFingerprint,
    });
    const cached = getRecentCacheEntry(pluginDetailCache, cacheKey);
    if (cached) {
      deps.assertDiscoveryRequestAuthCurrent(codexOptions, authFingerprint);
      return {
        ...cached,
        cached: true,
      };
    }

    const context = await deps.resolveContextForDiscovery(
      input.threadId,
      input.cwd,
      codexOptions,
      authFingerprint,
    );
    deps.assertDiscoveryAuthMatchesRequest(context, codexOptions, authFingerprint);
    const response = await deps.sendRequest<Record<string, unknown>>(context, "plugin/read", {
      marketplacePath,
      pluginName,
    });
    const result: ProviderReadPluginResult = {
      plugin: parseCodexPluginReadResponse(response),
      source: "codex-app-server",
      cached: false,
    };
    deps.assertDiscoveryAuthMatchesRequest(context, codexOptions, authFingerprint);
    setRecentCacheEntry(pluginDetailCache, cacheKey, result);
    return result;
  }

  async function listModels(
    input?:
      | string
      | {
          readonly threadId?: string;
          readonly cwd?: string;
          readonly codexOptions?: CodexDiscoveryOptions;
        },
  ): Promise<ProviderListModelsResult> {
    const threadId = typeof input === "string" ? input : input?.threadId;
    const cwd = typeof input === "string" ? undefined : input?.cwd;
    const codexOptions = normalizeCodexDiscoveryOptions(
      typeof input === "string" ? undefined : input?.codexOptions,
    );
    const authFingerprint = codexAuthFingerprintForOptions(codexOptions);
    const context = await deps.resolveContextForDiscovery(
      threadId,
      cwd,
      codexOptions,
      authFingerprint,
    );
    deps.assertDiscoveryAuthMatchesRequest(context, codexOptions, authFingerprint);
    const response = await deps.sendRequest<Record<string, unknown>>(context, "model/list", {
      cursor: null,
      limit: 50,
      includeHidden: false,
    });
    const models = parseCodexModelListResponse(response);
    // A login that changed while model/list ran must not publish the old account's catalog under the new identity.
    deps.assertDiscoveryAuthMatchesRequest(context, codexOptions, authFingerprint);
    return {
      models,
      source: "codex-app-server",
      cached: false,
    };
  }

  async function transcribeVoice(
    input: ServerVoiceTranscriptionInput & { codexOptions?: CodexDiscoveryOptions },
  ): Promise<ServerVoiceTranscriptionResult> {
    return transcribeVoiceWithChatGptSession({
      request: input,
      resolveAuth: (refreshToken) =>
        deps.resolveVoiceTranscriptionAuth({
          cwd: input.cwd,
          ...(input.threadId ? { threadId: input.threadId } : {}),
          ...(input.codexOptions ? { codexOptions: input.codexOptions } : {}),
          refreshToken,
        }),
    });
  }

  async function prewarmVoice(input: {
    readonly cwd?: string;
    readonly threadId?: string;
    readonly codexOptions?: CodexDiscoveryOptions;
  }): Promise<{ readonly ready: true }> {
    void prewarmChatGptVoiceTranscriptionConnection().catch(() => undefined);
    await deps.resolveVoiceTranscriptionAuth({
      ...(input.cwd !== undefined ? { cwd: input.cwd } : {}),
      ...(input.threadId !== undefined ? { threadId: input.threadId } : {}),
      ...(input.codexOptions !== undefined ? { codexOptions: input.codexOptions } : {}),
      refreshToken: false,
    });
    return { ready: true };
  }

  async function resolveContextForDiscovery(
    threadId?: string,
    cwd?: string,
    codexOptions?: CodexDiscoveryOptions,
    expectedAuthFingerprint?: string,
    dedicated = false,
  ): Promise<CodexSessionContext> {
    const normalizedThreadId = threadId?.trim();
    const normalizedCwd = cwd?.trim() || undefined;
    const optionsKey = codexDiscoveryOptionsCacheKey(codexOptions);
    const isCompatibleContext = (context: CodexSessionContext): boolean =>
      codexDiscoveryOptionsCacheKey(context.codexOptions) === optionsKey &&
      (expectedAuthFingerprint === undefined ||
        context.authFingerprint === expectedAuthFingerprint);
    const selectContext = (context: CodexSessionContext) =>
      dedicated
        ? deps.getOrCreateDiscoverySession(
            context.session.cwd ?? process.cwd(),
            codexOptions,
            expectedAuthFingerprint,
          )
        : context;
    if (normalizedThreadId) {
      try {
        const session = deps.requireSession(ThreadId.makeUnsafe(normalizedThreadId));
        if (
          deps.isContextInitializedAndRoutable(session) &&
          (!normalizedCwd || session.session.cwd === normalizedCwd) &&
          isCompatibleContext(session)
        ) {
          return selectContext(session);
        }
      } catch {}
    }
    if (normalizedCwd) {
      for (const activeSession of deps.sessions.values()) {
        if (
          deps.isContextInitializedAndRoutable(activeSession) &&
          activeSession.session.cwd === normalizedCwd &&
          isCompatibleContext(activeSession)
        ) {
          return selectContext(activeSession);
        }
      }
      return deps.getOrCreateDiscoverySession(normalizedCwd, codexOptions, expectedAuthFingerprint);
    }
    const firstActive = Array.from(deps.sessions.values()).find(
      (context) => deps.isContextInitializedAndRoutable(context) && isCompatibleContext(context),
    );
    if (firstActive) {
      return selectContext(firstActive);
    }
    return deps.getOrCreateDiscoverySession(process.cwd(), codexOptions, expectedAuthFingerprint);
  }

  async function resolveVoiceTranscriptionAuth(input: {
    readonly cwd?: string;
    readonly threadId?: string;
    readonly codexOptions?: CodexDiscoveryOptions;
    readonly refreshToken: boolean;
  }): Promise<CodexVoiceTranscriptionAuthContext> {
    const optionsKey = codexDiscoveryOptionsCacheKey(input.codexOptions);
    const cached = voiceAuthCache;
    if (
      !input.refreshToken &&
      cached &&
      cached.optionsKey === optionsKey &&
      Date.now() - cached.loadedAt < CODEX_VOICE_AUTH_CACHE_TTL_MS
    ) {
      return cached.promise;
    }

    const promise = deps.loadVoiceTranscriptionAuth(input);
    voiceAuthCache = { optionsKey, loadedAt: Date.now(), promise };
    try {
      return await promise;
    } catch (error) {
      if (voiceAuthCache?.promise === promise) {
        voiceAuthCache = undefined;
      }
      throw error;
    }
  }

  async function loadVoiceTranscriptionAuth(input: {
    readonly cwd?: string;
    readonly threadId?: string;
    readonly codexOptions?: CodexDiscoveryOptions;
    readonly refreshToken: boolean;
  }): Promise<CodexVoiceTranscriptionAuthContext> {
    let context: CodexSessionContext | undefined;
    const normalizedThreadId = input.threadId?.trim();
    if (normalizedThreadId) {
      try {
        const candidate = deps.requireSession(ThreadId.makeUnsafe(normalizedThreadId));
        if (
          deps.isContextInitializedAndRoutable(candidate) &&
          codexDiscoveryOptionsCacheKey(candidate.codexOptions) ===
            codexDiscoveryOptionsCacheKey(input.codexOptions)
        ) {
          context = candidate;
        }
      } catch {}
    }
    const authContext =
      context ?? (await deps.resolveContextForDiscovery(undefined, input.cwd, input.codexOptions));
    const readAuthStatus = async (refreshToken: boolean) => {
      const response = await deps.sendRequest<Record<string, unknown>>(
        authContext,
        "getAuthStatus",
        {
          includeToken: true,
          refreshToken,
        },
      );
      const authMethod = readString(response, "authMethod");
      return {
        authMethod,
        token: readString(response, "authToken"),
      };
    };

    let { authMethod, token } = await readAuthStatus(input.refreshToken);
    if (!token && !input.refreshToken) {
      ({ authMethod, token } = await readAuthStatus(true));
    }

    if (!token) {
      throw new Error("No ChatGPT session token is available. Sign in to ChatGPT in Codex.");
    }
    if (authMethod !== "chatgpt" && authMethod !== "chatgptAuthTokens") {
      throw new Error("Voice transcription requires a ChatGPT-authenticated Codex session.");
    }

    return {
      authMethod,
      token,
    };
  }

  async function getOrCreateDiscoverySession(
    cwd: string,
    codexOptions?: CodexDiscoveryOptions,
    expectedAuthFingerprint?: string,
  ): Promise<CodexSessionContext> {
    const signal = deps.getDiscoveryShutdownSignal();
    const normalizedCwd = cwd.trim() || process.cwd();
    const normalizedCodexOptions = normalizeCodexDiscoveryOptions(codexOptions);
    const authFingerprint =
      expectedAuthFingerprint ?? codexAuthFingerprintForOptions(normalizedCodexOptions);
    const discoveryKey = JSON.stringify({
      cwd: normalizedCwd,
      account: codexDiscoveryOptionsCacheKey(normalizedCodexOptions),
      auth: authFingerprint,
    });
    for (const [existingKey, context] of deps.discoverySessions) {
      if (!deps.isContextAuthCurrent(context)) {
        await deps.stopDiscoverySession(existingKey);
      }
    }
    signal.throwIfAborted();
    const startup = deps.discoverySessionStartups.get(discoveryKey);
    if (startup) {
      return startup;
    }
    const existing = deps.discoverySessions.get(discoveryKey);
    if (
      existing &&
      existing.session.status === "ready" &&
      !existing.stopping &&
      !existing.child.killed &&
      deps.isContextAuthCurrent(existing)
    ) {
      deps.scheduleDiscoverySessionIdleStop(discoveryKey);
      return existing;
    }

    const nextStartup = deps.createDiscoverySession(
      discoveryKey,
      normalizedCwd,
      normalizedCodexOptions,
      authFingerprint,
    );
    deps.discoverySessionStartups.set(discoveryKey, nextStartup);
    try {
      return await nextStartup;
    } finally {
      if (deps.discoverySessionStartups.get(discoveryKey) === nextStartup) {
        deps.discoverySessionStartups.delete(discoveryKey);
      }
    }
  }

  async function createDiscoverySession(
    discoveryKey: string,
    normalizedCwd: string,
    normalizedCodexOptions: CodexDiscoveryOptions | undefined,
    expectedAuthFingerprint: string,
  ): Promise<CodexSessionContext> {
    const signal = deps.getDiscoveryShutdownSignal();
    const existing = deps.discoverySessions.get(discoveryKey);
    if (existing) {
      await deps.stopDiscoverySession(discoveryKey);
    }

    const now = new Date().toISOString();
    const codexBinaryPath = normalizedCodexOptions?.binaryPath ?? "codex";
    await deps.assertSupportedCodexCliVersion({
      binaryPath: codexBinaryPath,
      cwd: normalizedCwd,
      ...(normalizedCodexOptions?.codexImportHome
        ? { codexImportHome: normalizedCodexOptions.codexImportHome }
        : {}),
      ...(normalizedCodexOptions?.expectedCodexContinuationGeneration
        ? {
            expectedSharedContinuationGeneration:
              normalizedCodexOptions.expectedCodexContinuationGeneration,
          }
        : {}),
      ...(normalizedCodexOptions?.homePath ? { homePath: normalizedCodexOptions.homePath } : {}),
      ...(normalizedCodexOptions?.shadowHomePath
        ? { shadowHomePath: normalizedCodexOptions.shadowHomePath }
        : {}),
      ...(normalizedCodexOptions?.accountId ? { accountId: normalizedCodexOptions.accountId } : {}),
      ...(normalizedCodexOptions?.environment
        ? { environment: normalizedCodexOptions.environment }
        : {}),
    });
    signal.throwIfAborted();
    const processLaunch = await deps.buildSessionProcessEnv(normalizedCodexOptions, undefined);
    signal.throwIfAborted();
    const launchAuthFingerprint = processLaunch.authFingerprint;
    if (launchAuthFingerprint !== expectedAuthFingerprint) {
      throw new Error("Codex authentication changed before discovery launch; retry the request.");
    }
    const child = deps.spawnAppServer({
      lowerPriority: false,
      binaryPath: codexBinaryPath,
      cwd: normalizedCwd,
      env: processLaunch.env,
    });
    const context: CodexSessionContext = {
      session: {
        provider: "codex",
        status: "connecting",
        runtimeMode: "full-access",
        model: CODEX_DEFAULT_MODEL,
        cwd: normalizedCwd,
        threadId: ThreadId.makeUnsafe(`__codex_discovery__:${discoveryKey}`),
        createdAt: now,
        updatedAt: now,
      },
      account: {
        type: "unknown",
        planType: null,
        sparkEnabled: true,
      },
      child,
      stdoutFramer: new CodexJsonlFramer(CODEX_APP_SERVER_MAX_DISCOVERY_FRAME_BYTES),
      stdinWriter: new CodexJsonlWriter(child.stdin),
      pending: new Map(),
      pendingApprovals: new Map(),
      pendingUserInputs: new Map(),
      collabReceiverTurns: new Map(),
      collabReceiverParents: new Map(),
      reviewTurnIds: new Set(),
      nextRequestId: 1,
      stopping: false,
      sessionAttemptId: randomUUID(),
      authTracking: processLaunch.authTracking,
      authFingerprint: launchAuthFingerprint,
      ...(normalizedCodexOptions ? { codexOptions: normalizedCodexOptions } : {}),
      discovery: true,
      discoveryKey,
    };

    deps.discoverySessions.set(discoveryKey, context);
    deps.attachProcessListeners(context);
    try {
      await deps.sendRequest(context, "initialize", buildCodexInitializeParams());
      deps.assertContextAuthCurrent(context);
      await deps.writeMessage(context, { method: "initialized" });
      await deps.registerQooqiSkillsRoot(context);
      try {
        const accountReadResponse = await deps.sendRequest(context, "account/read", {});
        context.account = readCodexAccountSnapshot(accountReadResponse);
      } catch {}
      deps.assertContextAuthCurrent(context);
      deps.updateSession(context, { status: "ready" });
      deps.scheduleDiscoverySessionIdleStop(discoveryKey);
      return context;
    } catch (error) {
      await deps.stopDiscoverySession(discoveryKey);
      throw error;
    }
  }

  function scheduleDiscoverySessionIdleStop(discoveryKey: string): void {
    const existingTimer = discoverySessionIdleTimers.get(discoveryKey);
    if (existingTimer) {
      clearTimeout(existingTimer);
    }

    const timer = setTimeout(() => {
      const context = deps.discoverySessions.get(discoveryKey);
      if (!context || context.stopping) {
        discoverySessionIdleTimers.delete(discoveryKey);
        return;
      }
      if (
        context.pending.size > 0 ||
        context.pendingApprovals.size > 0 ||
        context.pendingUserInputs.size > 0
      ) {
        deps.scheduleDiscoverySessionIdleStop(discoveryKey);
        return;
      }

      void deps.stopDiscoverySession(discoveryKey).catch((error) => {
        log.warn("Failed to stop idle Codex discovery session", { discoveryKey, error });
      });
    }, deps.discoverySessionIdleMs);
    timer.unref();
    discoverySessionIdleTimers.set(discoveryKey, timer);
  }

  function restartDiscoverySessionIdleTimer(context: CodexSessionContext): void {
    if (!context.discovery || context.stopping) {
      return;
    }
    const discoveryKey = context.discoveryKey ?? context.session.cwd?.trim();
    if (!discoveryKey || deps.discoverySessions.get(discoveryKey) !== context) {
      return;
    }
    deps.scheduleDiscoverySessionIdleStop(discoveryKey);
  }

  async function stopDiscoverySession(discoveryKey: string): Promise<void> {
    const idleTimer = discoverySessionIdleTimers.get(discoveryKey);
    if (idleTimer) {
      clearTimeout(idleTimer);
      discoverySessionIdleTimers.delete(discoveryKey);
    }

    const context = deps.discoverySessions.get(discoveryKey);
    if (!context) {
      return;
    }
    return deps.stopDiscoverySessionContext(context);
  }

  async function stopDiscoverySessionContext(context: CodexSessionContext): Promise<void> {
    const discoveryKey = context.discoveryKey ?? context.session.cwd ?? "";
    if (deps.discoverySessions.get(discoveryKey) === context) {
      const idleTimer = discoverySessionIdleTimers.get(discoveryKey);
      if (idleTimer) {
        clearTimeout(idleTimer);
        discoverySessionIdleTimers.delete(discoveryKey);
      }
    }
    if (context.stopPromise) {
      return context.stopPromise;
    }

    context.stopping = true;
    const stopError = new Error("Discovery session stopped before request completed.");
    deps.rejectPendingRequests(context, stopError);
    context.detachStdout?.();
    context.stdinWriter?.close(stopError);
    let stopPromise: Promise<void>;
    stopPromise = deps.teardownContextProcess(context).then(
      () => {
        if (deps.discoverySessions.get(discoveryKey) === context) {
          deps.discoverySessions.delete(discoveryKey);
        }
      },
      (error: unknown) => {
        log.error("codex discovery teardown did not prove process-tree exit", {
          discoveryKey,
          error,
        });
        if (context.stopPromise === stopPromise) {
          delete context.stopPromise;
        }
        throw error;
      },
    );
    context.stopPromise = stopPromise;
    return stopPromise;
  }

  return {
    listSkills,
    listPlugins,
    readPlugin,
    listModels,
    transcribeVoice,
    prewarmVoice,
    getComposerCapabilities,
    resolveContextForDiscovery,
    resolveVoiceTranscriptionAuth,
    loadVoiceTranscriptionAuth,
    getOrCreateDiscoverySession,
    createDiscoverySession,
    scheduleDiscoverySessionIdleStop,
    restartDiscoverySessionIdleTimer,
    stopDiscoverySession,
    stopDiscoverySessionContext,
  };
}
