import { randomUUID } from "node:crypto";
import * as fs from "node:fs/promises";
import * as path from "node:path";

import {
  AutomationId,
  CommandId,
  MessageId,
  ProjectActivityId,
  ProjectDocumentRevisionId,
  ProjectEvidenceId,
  ProjectGoalId,
  ProjectInboxEventId,
  ProjectManagedWorker,
  ProjectTaskAttemptId,
  ProjectTaskId,
  ThreadId,
  TurnId,
  type ProviderSession,
} from "@qooqi/contracts";
import { MEMORY_AUTO_DOCUMENT_PATH } from "@qooqi/shared/projectAgent";
import { Schema } from "effect";

import { ProjectAgentServiceError } from "./Errors.ts";
import { isGitDirName } from "./libraryStore.ts";
import { hashDocumentContent } from "./materializer.ts";
import { PROJECT_BOT_PLAYBOOK, PROJECT_BOT_PLAYBOOK_PATH } from "./projectBotPlaybook.ts";

export const fail = (message: string, code?: ProjectAgentServiceError["code"]) =>
  new ProjectAgentServiceError({ message, ...(code ? { code } : {}) });

export const isoNow = () => new Date().toISOString();

export const nonGitWorkerCompletionSourceId = (threadId: ThreadId, turnId: TurnId) =>
  `worker-non-git-completed:${threadId}:${turnId}`;

export const disconnectedWorkerEventId = (threadId: ThreadId, sessionUpdatedAt: string) =>
  `worker-health:${threadId}:disconnected:${sessionUpdatedAt}`;

export const isLiveWorkerSession = (session: ProviderSession) =>
  session.status !== "error" && session.status !== "closed";

export const WAKE_CLAIM_TTL_MS = 10 * 60_000;
// A busy marker younger than this while the coordinator is mid-turn is live work, not a crash; do not re-dispatch a second continuation.
export const COORDINATOR_BUSY_LIVE_MS = 15 * 60_000;

// Receipts are insert-only, so the claim goes on a sibling id before runNow; a crash after run start cannot queue a second run.
export const wakeClaimRequestId = (receiptId: string) => `${receiptId}:claim`;

export const GROUP_MEMORY_NOTE_PATTERN = /^memory\/\d{4}-\d{2}-\d{2}-[a-z0-9][a-z0-9-]*\.md$/;
export const MEMORY_INDEX_MAX_ENTRIES = 256;

export const slugifyMemoryTitle = (value: string) => {
  const slug = value
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-+|-+$/g, "")
    .slice(0, 48)
    .replace(/-+$/g, "");
  return slug.length > 0 ? slug : "note";
};

export const memoryNoteSummary = (note: string) =>
  note
    .split("\n")
    .find((line) => line.trim().length > 0)
    ?.trim()
    .slice(0, 140) ?? note.slice(0, 140);

// Strip control characters so a title cannot inject extra lines into MEMORY.md.
export const sanitizeMemoryTitle = (value: string) =>
  value
    // eslint-disable-next-line no-control-regex -- stripping control characters is the point
    .replace(/[\x00-\x1F\x7F-\x9F]+/g, " ")
    .replace(/\s{2,}/g, " ")
    .trim();

// lstat every step and never follow symlinks so a swapped link cannot redirect the copy; bounded so a runaway tree fails.
export const LIBRARY_ADD_MAX_FILES = 10_000;
export const LIBRARY_ADD_MAX_BYTES = 256 * 1024 * 1024;

export class LibraryAddTooLargeError extends Error {}

export const copyLibrarySourceTree = async (source: string, target: string) => {
  let fileCount = 0;
  let totalBytes = 0;
  const visit = async (src: string, dst: string, filterName: boolean): Promise<void> => {
    const stat = await fs.lstat(src);
    if (stat.isSymbolicLink()) return;
    if (stat.isDirectory()) {
      const name = path.basename(src);
      if (filterName && (isGitDirName(name) || name === "node_modules")) return;
      await fs.mkdir(dst, { recursive: true });
      for (const entry of await fs.readdir(src)) {
        await visit(path.join(src, entry), path.join(dst, entry), true);
      }
      return;
    }
    if (!stat.isFile()) return;
    fileCount += 1;
    totalBytes += stat.size;
    if (fileCount > LIBRARY_ADD_MAX_FILES) {
      throw new LibraryAddTooLargeError(
        `A library add is limited to ${LIBRARY_ADD_MAX_FILES} files.`,
      );
    }
    if (totalBytes > LIBRARY_ADD_MAX_BYTES) {
      throw new LibraryAddTooLargeError(
        `A library add is limited to ${Math.floor(LIBRARY_ADD_MAX_BYTES / (1024 * 1024))} MB total.`,
      );
    }
    await fs.mkdir(path.dirname(dst), { recursive: true });
    await fs.copyFile(src, dst);
  };
  await visit(source, target, false);
};

export const branded = {
  thread: (id = randomUUID()) => ThreadId.makeUnsafe(id),
  command: (id = randomUUID()) => CommandId.makeUnsafe(id),
  goal: (id = randomUUID()) => ProjectGoalId.makeUnsafe(id),
  task: (id = randomUUID()) => ProjectTaskId.makeUnsafe(id),
  attempt: (id = randomUUID()) => ProjectTaskAttemptId.makeUnsafe(id),
  evidence: (id = randomUUID()) => ProjectEvidenceId.makeUnsafe(id),
  document: (id = randomUUID()) => ProjectDocumentRevisionId.makeUnsafe(id),
  activity: (id = randomUUID()) => ProjectActivityId.makeUnsafe(id),
  inbox: (id = randomUUID()) => ProjectInboxEventId.makeUnsafe(id),
  automation: (id = randomUUID()) => AutomationId.makeUnsafe(id),
  message: (id = randomUUID()) => MessageId.makeUnsafe(id),
};

export const SEED_INSTRUCTIONS_CONTENT = "# Instructions\n\n";
export const SEED_INSTRUCTIONS_HASH = hashDocumentContent(SEED_INSTRUCTIONS_CONTENT);

export const SEED_DOCUMENTS: ReadonlyArray<{ path: string; content: string }> = [
  {
    path: "overview.md",
    content: "# Overview\n\nCoordinator is not configured.\n",
  },
  { path: "instructions.md", content: SEED_INSTRUCTIONS_CONTENT },
  { path: "notes.md", content: "# Notes\n\n" },
  { path: "decisions.md", content: "# Decisions\n\n" },
  { path: "archived.md", content: "# Archived\n\n" },
  { path: "artifacts/index.md", content: "# Artifacts\n\n" },
  { path: PROJECT_BOT_PLAYBOOK_PATH, content: PROJECT_BOT_PLAYBOOK },
  { path: "internal/manifest.json", content: "{}\n" },
  {
    path: MEMORY_AUTO_DOCUMENT_PATH,
    content: "# Memory\n\nCurated memory. Threads write their own notes under memory/threads/.\n",
  },
];

export const WorkerSettlementDelivery = Schema.Struct({
  turnId: Schema.optional(TurnId),
  interrupted: Schema.optional(Schema.Literal(true)),
  failed: Schema.optional(Schema.Literal(true)),
  completedAt: Schema.String,
  report: Schema.String,
  goalId: Schema.NullOr(ProjectGoalId),
  prUrl: Schema.NullOr(Schema.String),
  worker: Schema.Struct({
    threadId: ProjectManagedWorker.fields.threadId,
    projectId: ProjectManagedWorker.fields.projectId,
    batchId: ProjectManagedWorker.fields.batchId,
    title: ProjectManagedWorker.fields.title,
    taskId: ProjectManagedWorker.fields.taskId,
    resultSummary: ProjectManagedWorker.fields.resultSummary,
    activeTurnCommandId: ProjectManagedWorker.fields.activeTurnCommandId,
  }),
});

export const decodeWorkerSettlementDelivery = Schema.decodeUnknownSync(
  Schema.fromJsonString(WorkerSettlementDelivery),
);

export const isWorkerAlertRetry = (messageId: string | undefined) =>
  messageId?.startsWith("agent-resolve:") === true && messageId.endsWith(":retry:message");

export const toServiceError = (message: string) => (cause: unknown) =>
  new ProjectAgentServiceError({
    message:
      cause instanceof Error && cause.message.includes("revision mismatch")
        ? "This project record changed. Reload and retry with the latest revision."
        : message,
    code:
      cause instanceof Error && cause.message.includes("revision mismatch")
        ? "conflict"
        : "invalid",
    cause,
  });

export interface WakeReceiptResult {
  readonly runId?: string;
  readonly claimedAt?: string;
}
