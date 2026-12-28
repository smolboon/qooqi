import { MateServiceError } from "./mates/Services/MateService";
import { ChatRecapServiceError } from "./chatRecaps/Services/ChatRecapService";
import { ALTO_ACCESS_ERROR_CODES } from "@qooqi/contracts";
import { execFile } from "node:child_process";

import {
  WsRpcError,
  type ModelSelection,
  type ProviderStartOptions,
  type ServerSettings,
} from "@qooqi/contracts";
import { Effect, Schema } from "effect";
import { LOCAL_PREVIEW_PATH_IS_DIRECTORY_CODE } from "@qooqi/shared/workspacePathErrors";
import {
  mergeProviderStartOptions,
  providerStartOptionsFromInstance,
  resolveModelSelectionInstanceId,
  resolveProviderInstance,
} from "@qooqi/shared/providerInstances";
import { LocalPreviewPathIsDirectoryError } from "./localImageFiles";
import {
  OrchestrationCommandInvariantError,
  OrchestrationCommandPreviouslyRejectedError,
  ProviderDeliveryRecoveryError,
} from "./orchestration/Errors";
import { ProjectionStateIncompleteError } from "./persistence/Errors";
import { redactSensitiveProcessArgs } from "./processArgumentRedaction";
import { isOwnerRole } from "./wsOwnerOnly";
import { type LiveUiStreamDropReport } from "./wsStreamBackpressure";
import { makeResnapshotEscalationTracker } from "./wsSnapshotLiveStream";

export function canManageExternalMcp(role: "owner" | "client"): boolean {
  return isOwnerRole(role);
}

export const MAX_DIAGNOSTIC_CHILD_PROCESSES = 80;
const MAX_DIAGNOSTIC_ARGS_CHARS = 500;

// Bounded wait for the projector to commit a fresh thread's detail model before failing with THREAD_SNAPSHOT_NOT_FOUND.
export const THREAD_DETAIL_SNAPSHOT_BOOTSTRAP_TIMEOUT_MS = 5_000;
export const THREAD_DETAIL_SNAPSHOT_BOOTSTRAP_INITIAL_POLL_MS = 100;
export const THREAD_DETAIL_SNAPSHOT_BOOTSTRAP_MAX_POLL_MS = 1_000;

export const CHAT_WORKSPACE_SUBDIRECTORIES = ["work", "outputs"] as const;

interface ProcessTableRow {
  readonly pid: number;
  readonly ppid: number;
  readonly rssBytes: number;
  readonly virtualSizeBytes: number;
  readonly command: string;
  readonly args: string;
}

function redactAndTruncateProcessArgs(args: string): string {
  const redacted = redactSensitiveProcessArgs(args, {
    truncateSensitiveEnvironmentRemainder: true,
  });
  return redacted.length > MAX_DIAGNOSTIC_ARGS_CHARS
    ? `${redacted.slice(0, Math.max(0, MAX_DIAGNOSTIC_ARGS_CHARS - 15))}... [truncated]`
    : redacted;
}

function parseProcessTable(output: string): ProcessTableRow[] {
  const rows: ProcessTableRow[] = [];
  for (const line of output.split(/\r?\n/)) {
    const match = line.trim().match(/^(\d+)\s+(\d+)\s+(\d+)\s+(\d+)\s+(\S+)(?:\s+(.*))?$/);
    if (!match) {
      continue;
    }
    rows.push({
      pid: Number(match[1]),
      ppid: Number(match[2]),
      rssBytes: Number(match[3]) * 1024,
      virtualSizeBytes: Number(match[4]) * 1024,
      command: match[5] ?? "",
      args: redactAndTruncateProcessArgs(match[6] ?? ""),
    });
  }
  return rows;
}

function collectDescendantProcesses(
  rows: readonly ProcessTableRow[],
  rootPid: number,
): ProcessTableRow[] {
  const childrenByParent = new Map<number, ProcessTableRow[]>();
  for (const row of rows) {
    const children = childrenByParent.get(row.ppid) ?? [];
    children.push(row);
    childrenByParent.set(row.ppid, children);
  }

  const descendants: ProcessTableRow[] = [];
  const stack = [...(childrenByParent.get(rootPid) ?? [])];
  while (stack.length > 0) {
    const row = stack.pop()!;
    descendants.push(row);
    stack.push(...(childrenByParent.get(row.pid) ?? []));
  }
  return descendants.toSorted((left, right) => right.rssBytes - left.rssBytes);
}

export function readDescendantProcesses(rootPid: number): Promise<ProcessTableRow[]> {
  if (process.platform === "win32") {
    return Promise.resolve([]);
  }
  return new Promise((resolve) => {
    execFile(
      "ps",
      ["-axo", "pid=,ppid=,rss=,vsz=,comm=,args="],
      { maxBuffer: 2 * 1024 * 1024 },
      (_error, stdout) => {
        resolve(collectDescendantProcesses(parseProcessTable(stdout), rootPid));
      },
    );
  });
}

export function toWsRpcError(cause: unknown, fallbackMessage: string) {
  if (Schema.is(WsRpcError)(cause)) {
    return cause;
  }
  if (cause instanceof ProviderDeliveryRecoveryError) {
    return new WsRpcError({
      message: cause.message,
      code:
        cause.reason === "stop-required"
          ? "PROVIDER_DELIVERY_STOP_REQUIRED"
          : "PROVIDER_DELIVERY_STOP_UNCONFIRMED",
      retryable: false,
      cause,
    });
  }
  if (
    cause instanceof OrchestrationCommandInvariantError ||
    cause instanceof OrchestrationCommandPreviouslyRejectedError
  ) {
    return new WsRpcError({
      message: cause.message,
      code: "ORCHESTRATION_COMMAND_REJECTED",
      retryable: false,
      cause,
    });
  }
  if (cause instanceof MateServiceError && cause.code === "unavailable") {
    return new WsRpcError({
      message: cause.message,
      code: "FEATURE_UNAVAILABLE",
      retryable: false,
      cause,
    });
  }
  if (cause instanceof ChatRecapServiceError && cause.code === "unavailable") {
    return new WsRpcError({
      message: cause.message,
      code: "FEATURE_UNAVAILABLE",
      retryable: false,
      cause,
    });
  }
  if (cause instanceof MateServiceError || cause instanceof ChatRecapServiceError) {
    const { code, message } = cause;
    if (
      code === "subscription-required" ||
      code === "sign-in-required" ||
      code === "billing-pending" ||
      code === "billing-unavailable"
    ) {
      return new WsRpcError({
        message,
        code: ALTO_ACCESS_ERROR_CODES[code],
        retryable: code === "billing-pending" || code === "billing-unavailable",
        cause,
      });
    }
  }
  // Missing projector cursors make the fence underivable; a non-retryable code stops clients restarting into the same fault forever.
  if (Schema.is(ProjectionStateIncompleteError)(cause)) {
    return new WsRpcError({
      message: cause.message,
      code: "ORCHESTRATION_PROJECTION_STATE_INCOMPLETE",
      retryable: false,
      cause,
    });
  }
  return new WsRpcError({
    message: cause instanceof Error && cause.message.length > 0 ? cause.message : fallbackMessage,
    cause,
  });
}

// A bare Effect.tryPromise would replace this message with Effect's generic one; carry the directory signal across the RPC boundary.
export function toLocalPreviewGrantError(cause: unknown) {
  if (cause instanceof LocalPreviewPathIsDirectoryError) {
    return new WsRpcError({
      message: cause.message,
      code: LOCAL_PREVIEW_PATH_IS_DIRECTORY_CODE,
      retryable: false,
    });
  }
  return cause instanceof Error ? cause : new Error("Failed to create local file preview grant");
}

export const resnapshotEscalationTracker = makeResnapshotEscalationTracker();

// Inject the global text-generation selection only when the caller supplied neither model field, or it overrides an explicit model.
export function resolveTextGenerationRouting(
  settings: ServerSettings,
  input: {
    readonly textGenerationModel?: string | undefined;
    readonly textGenerationModelSelection?: ModelSelection | undefined;
    readonly providerOptions?: ProviderStartOptions | undefined;
  },
): {
  readonly model: string;
  readonly modelSelection: ModelSelection | undefined;
  readonly providerOptions: ProviderStartOptions | undefined;
} {
  const explicitModel = input.textGenerationModel?.trim();
  if (!input.textGenerationModelSelection && explicitModel) {
    return {
      model: explicitModel,
      modelSelection: undefined,
      providerOptions: input.providerOptions,
    };
  }
  const modelSelection =
    input.textGenerationModelSelection ?? settings.textGenerationModelSelection;
  const instance = resolveProviderInstance(settings, {
    provider: modelSelection.provider,
    instanceId: resolveModelSelectionInstanceId(modelSelection),
  });
  return {
    model: explicitModel || modelSelection.model,
    modelSelection,
    providerOptions: mergeProviderStartOptions(
      input.providerOptions,
      instance ? providerStartOptionsFromInstance(instance) : undefined,
    ),
  };
}

export const failLiveUiStreamForSnapshotResync = (report: LiveUiStreamDropReport) =>
  Effect.fail(
    new WsRpcError({
      message: `${report.message}; restarting stream to refresh snapshot.`,
    }),
  );

// The journal read is synchronous, so a batched resume that skips past rows it does not send stays bounded.
export const SHELL_RESUME_MAX_GAP = 4_096;

// Just under the client's 60-second request deadline: deleting a large node_modules outlasts Git's default limit.
export const MANUAL_WORKTREE_REMOVAL_TIMEOUT_MS = 55_000;
