import {
  MATE_MESSAGE_REACTIONS_MAX,
  MateCard,
  ModelSelection,
  ThreadId,
  TurnId,
  type Mate,
  type MateDelegation,
  type MateMascot,
  type MateMessageReactions,
  type HubWorkRecord,
  type HubWorkSourceMessage,
  type OrchestrationThreadShell,
} from "@qooqi/contracts";
import { Schema } from "effect";
import {
  type MateDelegationRecord,
  type MateReactionRecord,
} from "../persistence/Services/MateRepository.ts";
import { MateServiceError } from "./Services/MateService.ts";

export const USER = { kind: "user" } as const;
export const MAIN_ROLE = "Routes work to the right mate";
export const LEGACY_MAIN_MATE_NAME = "SynMate";
export const MAIN_MASCOT: MateMascot = { shape: "qooqi", color: "#1a80fa" };
export const RECENT_DELEGATIONS = 60;
export const TASKS_PER_MATE = 40;
export const RECENT_TASK_MS = 7 * 24 * 60 * 60 * 1000;
export const PENDING_TURN_START_POLL_MS = 100;
export const OBSERVED_CHECKS_TIMEOUT_MS = 5_000;
/** Tighter timeout on the interactive turn-context hot path so GitHub never stalls prompt dispatch. */
export const TURN_CONTEXT_CHECKS_TIMEOUT_MS = 500;
export const PENDING_TURN_START_MAX_POLLS = 100;
export const STREAM_ALTO_RECHECK_MS = 5 * 60_000;
export const DISMISS_OPTION_IDS = new Set(["dismiss", "not-now"]);
export const INTERRUPTIBLE_ITEM_STATES = new Set(["starting", "working", "waiting"]);
export const isStoppedRun = (
  item: HubWorkRecord,
  latestTurn: OrchestrationThreadShell["latestTurn"] | null | undefined,
) =>
  item.recapSettledAt !== undefined &&
  (!latestTurn || !(Date.parse(latestTurn.requestedAt) > Date.parse(item.recapSettledAt)));
export const SETTLED_TURN_STOPS_MAX = 1_000;
export const relevantTo = (
  records: readonly MateDelegationRecord[],
  threadId: ThreadId | undefined,
) =>
  threadId
    ? records.filter((record) => record.toThreadId === threadId || record.fromThreadId === threadId)
    : records;
export const isUndelivered = (record: MateDelegationRecord) =>
  record.settledAt === null &&
  ((record.state === "sent" && record.startedAt === null) || record.state === "awaiting-start");
export const decodeModelSelection = Schema.decodeUnknownSync(ModelSelection);
export const decodeCard = Schema.decodeUnknownOption(MateCard);

export const isoNow = () => new Date().toISOString();
export const fail = (message: string, code: MateServiceError["code"], cause?: unknown) =>
  new MateServiceError({ message, code, ...(cause !== undefined ? { cause } : {}) });
export const toServiceError =
  (message: string, code: MateServiceError["code"] = "storage") =>
  (cause: unknown) =>
    cause instanceof MateServiceError
      ? cause
      : fail(
          cause &&
            typeof cause === "object" &&
            "message" in cause &&
            typeof cause.message === "string"
            ? `${message} ${cause.message}`
            : message,
          code,
          cause,
        );

export const repositoryFromPrUrl = (url: string): string | null => {
  const match = /github\.com\/([^/]+)\/([^/]+)\/pull\/\d+/i.exec(url);
  return match ? `${match[1]}/${match[2]}` : null;
};

export const toDelegation = (record: MateDelegationRecord): MateDelegation => ({
  id: record.id,
  requestId: record.requestId,
  rootId: record.rootId,
  depth: record.depth,
  fromMateId: record.fromMateId,
  fromThreadId: record.fromThreadId,
  fromTurnId: record.fromTurnId === null ? null : TurnId.makeUnsafe(record.fromTurnId),
  toMateId: record.toMateId,
  toThreadId: record.toThreadId,
  brief: record.brief,
  state: record.state,
  humanRooted: record.humanRooted,
  resultSummary: record.resultSummary,
  taskIds: record.taskIds,
  createdAt: record.createdAt,
  startedAt: record.startedAt,
  settledAt: record.settledAt,
});

export const mergeSourceMessages = (records: readonly MateDelegationRecord[]) => {
  const sources = new Map<string, HubWorkSourceMessage>();
  for (const record of records)
    for (const source of record.sourceMessages) sources.set(source.messageId, source);
  return [...sources.values()];
};

export const nonMainMascot = (mascot: MateMascot): MateMascot =>
  mascot.shape === "qooqi" ? { ...mascot, shape: "circle" } : mascot;

export const statusSignature = (mate: Mate) =>
  `${mate.status}:${mate.revision}:${mate.updatedAt}:${mate.lastSpokeAt ?? ""}`;

export const groupReactions = (records: readonly MateReactionRecord[]): MateMessageReactions[] => {
  const grouped = new Map<string, { threadId: ThreadId; messageId: string; emoji: string[] }>();
  for (const record of records) {
    const key = `${record.threadId}\u0000${record.messageId}`;
    const entry = grouped.get(key) ?? {
      threadId: record.threadId,
      messageId: record.messageId,
      emoji: [],
    };
    // Two adds racing past the cap can store one too many; the wire never carries more.
    if (entry.emoji.length < MATE_MESSAGE_REACTIONS_MAX) entry.emoji.push(record.emoji);
    grouped.set(key, entry);
  }
  return [...grouped.values()];
};

/** The user message in the mate's own chat that a task answers; null for delegated work. */
export function ownSourceOf(mate: Mate, item: HubWorkRecord) {
  return item.sourceMessages.find((source) => source.threadId === mate.threadId) ?? null;
}
