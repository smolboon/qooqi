// FILE: ownTaskRecap.ts
// Purpose: Decides whether a mate still owes the user a word about tasks it started itself
//          (HoloBot's "task finished" message). Tasks are grouped by the user message that asked
//          for them: a group whose tasks ended and that the mate has not mentioned since must be
//          spoken about, and once the Hub's own wake had its chance and stayed silent, the server
//          starts a recap turn (at most twice per set of ended tasks). When both stayed silent,
//          Qooqi writes the message itself from what it observed. A task the user stopped is
//          never recapped, and a recap turn the user stopped ends the recap for its tasks. Pure,
//          so the reactor can re-run it on every sweep and after restarts without bookkeeping.
// Layer: Pure domain logic (no I/O)
// Exports: evaluateOwnTaskRecap, ownRecapMessageId, ownRecapSourceMessageId,
//          ownRecapFallbackMessageId, OWN_RECAP_MESSAGE_PREFIX, OWN_RECAP_FALLBACK_MESSAGE_PREFIX,
//          OWN_TASK_RECAP_MAX_ATTEMPTS, OWN_TASK_RECAP_MAX_AGE_MS

import { MATE_REPORT_MESSAGE_PREFIX, type HubWorkState } from "@qooqi/contracts";
import { isSilentCoordinatorCheckinReply } from "@qooqi/shared/coordinatorCheckin";

import { stableGatewayDigest } from "../agentGateway/creationUtils.ts";
import { DELEGATION_SETTLE_GRACE_MS } from "./delegationSettle.ts";

/** A recap turn's message id. Under the report prefix, so the web hides the prompt itself. */
export const OWN_RECAP_MESSAGE_PREFIX = `${MATE_REPORT_MESSAGE_PREFIX}own:`;
/** The message Qooqi writes itself when every recap turn stayed silent. Not under the report
 * prefix: the web hides those, and this one is for the user to read. */
export const OWN_RECAP_FALLBACK_MESSAGE_PREFIX = "mates:recap:";
/** Recap turns the server starts for one set of ended tasks before it writes the message. */
export const OWN_TASK_RECAP_MAX_ATTEMPTS = 2;
/** A task that ended longer ago than this and was never mentioned is history, not news. */
export const OWN_TASK_RECAP_MAX_AGE_MS = 60 * 60_000;

/** Ended tasks worth a word: finished (idle until the Hub accepts it), completed or failed. */
const REPORTABLE_STATES: ReadonlySet<HubWorkState> = new Set(["idle", "completed", "failed"]);
/** Tasks of the same request that are not over yet. */
const OPEN_STATES: ReadonlySet<HubWorkState> = new Set([
  "queued",
  "starting",
  "working",
  "waiting",
]);

export interface OwnRecapItem {
  readonly id: string;
  readonly title: string;
  readonly state: HubWorkState;
  /** The mate's turn that started the task. */
  readonly delegationTurnId: string | null;
  readonly updatedAt: string;
  /** The user's message in the mate's chat that asked for it; null when none is known. */
  readonly sourceMessageId: string | null;
  /** Previous recap IDs used the admission time when it was still available. */
  readonly admittedAt?: string | null;
  /** The worker's terminal turn survives the Hub clearing its admission fields. */
  readonly workerCompletion?: { readonly turnId: string; readonly at: string } | null;
  /** Durable links that can identify this work in an ordinary chat reply. */
  readonly outcomeLinks?: readonly string[];
  /** The user stopped the run this record describes (Stop or Stop all): it did not finish, so
   * it is never reported as an ended task. */
  readonly stopped?: boolean;
}

export interface OwnRecapTurn {
  readonly turnId: string | null;
  readonly pendingMessageId: string | null;
  readonly state: "pending" | "running" | "interrupted" | "completed" | "error";
  readonly requestedAt: string;
  /** The user pressed Stop on this turn. */
  readonly stoppedByUser?: boolean;
  /** This turn was dispatched by the mate's Hub wake. */
  readonly hubWake?: boolean;
}

export interface OwnRecapMessage {
  /** The message id; recognizes the messages Qooqi writes itself for one group. */
  readonly id?: string;
  readonly role: "user" | "assistant" | "system";
  readonly text: string;
  readonly turnId: string | null;
  readonly createdAt: string;
  readonly streaming?: boolean;
}

export interface OwnRecapGroup {
  /** The user message the tasks answer (the item's id in per-task recap mode, if none). */
  readonly sourceMessageId: string | null;
  readonly ended: readonly OwnRecapItem[];
  readonly open: readonly OwnRecapItem[];
  /** A visible reply acknowledged this completion, or Qooqi wrote its fallback. */
  readonly spoken: boolean;
  /** The mate must say something this turn: nothing else for the request is still running, or
   * a task failed. Otherwise it may stay silent until the rest ends. */
  readonly mustSpeak: boolean;
  /** Recap turns already started for this set of ended tasks. */
  readonly attempt: number;
  /** Request time of the latest attempt if it has no provider turn yet. */
  readonly pendingStartAt: string | null;
  /** The user stopped one of this set's recap turns: no further turn and no fallback message. */
  readonly declined: boolean;
  /** The server should start a recap turn now. */
  readonly due: boolean;
  /** Every recap turn ran and stayed silent: the server should write the message itself now. */
  readonly fallbackDue: boolean;
  /** The message id the next recap turn uses. */
  readonly nextMessageId: string;
  /** The id of the message the server writes when the recap turns stayed silent. */
  readonly fallbackMessageId: string;
}

const time = (iso: string | null | undefined) => (iso ? Date.parse(iso) || 0 : 0);

/** Whether a mate's reply is something the user sees: not streaming, and not empty or a silent
 * check-in (`SILENT`, `SILENT.`, ...), which the transcript hides. */
function isVisibleReply(message: OwnRecapMessage): boolean {
  if (message.role !== "assistant" || message.streaming === true) return false;
  return !isSilentCoordinatorCheckinReply(message.text);
}

/** A message Qooqi wrote itself for one group: it settles that group only. */
const isFallbackMessage = (message: OwnRecapMessage) =>
  message.id?.startsWith(OWN_RECAP_FALLBACK_MESSAGE_PREFIX) === true;

function setDigest(sourceMessageId: string | null, endedIds: readonly string[]): string {
  return stableGatewayDigest({ sourceMessageId, endedIds: endedIds.toSorted() }, 16);
}

/** `mates:report:own:<source message id or "-">:<digest of the ended tasks>:<attempt>`. */
export function ownRecapMessageId(input: {
  readonly sourceMessageId: string | null;
  readonly endedIds: readonly string[];
  readonly attempt: number;
}): string {
  return `${OWN_RECAP_MESSAGE_PREFIX}${input.sourceMessageId ?? "-"}:${setDigest(input.sourceMessageId, input.endedIds)}:${input.attempt}`;
}

/** `mates:recap:<source message id or "-">:<digest of the ended tasks>`: one per set. */
export function ownRecapFallbackMessageId(input: {
  readonly sourceMessageId: string | null;
  readonly endedIds: readonly string[];
}): string {
  return `${OWN_RECAP_FALLBACK_MESSAGE_PREFIX}${input.sourceMessageId ?? "-"}:${setDigest(input.sourceMessageId, input.endedIds)}`;
}

/** The user message a recap turn's message id names; null for other ids or when none. */
export function ownRecapSourceMessageId(messageId: string): string | null {
  if (!messageId.startsWith(OWN_RECAP_MESSAGE_PREFIX)) return null;
  const rest = messageId.slice(OWN_RECAP_MESSAGE_PREFIX.length);
  // The digest and attempt never contain ":"; a message id may.
  const parts = rest.split(":");
  if (parts.length < 3) return null;
  const source = parts.slice(0, -2).join(":");
  return source === "-" || source.length === 0 ? null : source;
}

const OUTCOME_LINK_PATTERN = /(?:https?:\/\/|thread:\/\/)[^\s<>()[\]"'`]+/gu;
const TRAILING_LINK_PUNCTUATION = /[,.;!?]+$/u;

function recapPrefixOf(pendingMessageId: string): string | null {
  if (!pendingMessageId.startsWith(OWN_RECAP_MESSAGE_PREFIX)) return null;
  const lastColon = pendingMessageId.lastIndexOf(":");
  if (lastColon < OWN_RECAP_MESSAGE_PREFIX.length) return null;
  return pendingMessageId.slice(0, lastColon + 1);
}

function extractOutcomeLinks(text: string): ReadonlySet<string> {
  const matches = text.match(OUTCOME_LINK_PATTERN);
  if (!matches) return EMPTY_LINK_SET;
  const links = new Set<string>();
  for (let i = 0; i < matches.length; i += 1) {
    links.add(matches[i]!.replace(TRAILING_LINK_PUNCTUATION, ""));
  }
  return links;
}

const EMPTY_LINK_SET: ReadonlySet<string> = new Set();

function recapIdsFor(sourceMessageId: string | null, digest: string) {
  const prefix = `${OWN_RECAP_MESSAGE_PREFIX}${sourceMessageId ?? "-"}:${digest}:`;
  const fallbackId = `${OWN_RECAP_FALLBACK_MESSAGE_PREFIX}${sourceMessageId ?? "-"}:${digest}`;
  return { prefix, fallbackId };
}

export function evaluateOwnTaskRecap(input: {
  /** Tasks the mate started from its own chat. */
  readonly items: readonly OwnRecapItem[];
  readonly turns: readonly OwnRecapTurn[];
  /** The mate chat's messages. */
  readonly messages: readonly OwnRecapMessage[];
  /** Turns that belong to a delegation from another mate: their tasks are reported to it. */
  readonly delegatedTurnIds: ReadonlySet<string>;
  readonly recapMode: "request" | "task";
  readonly sessionActiveTurnId: string | null;
  readonly nowMs: number;
  readonly graceMs?: number;
  readonly maxAgeMs?: number;
}): readonly OwnRecapGroup[] {
  const graceMs = input.graceMs ?? DELEGATION_SETTLE_GRACE_MS;
  const maxAgeMs = input.maxAgeMs ?? OWN_TASK_RECAP_MAX_AGE_MS;
  const groups = new Map<string, OwnRecapItem[]>();
  for (let i = 0; i < input.items.length; i += 1) {
    const item = input.items[i]!;
    if (item.stopped === true) continue;
    if (item.delegationTurnId !== null && input.delegatedTurnIds.has(item.delegationTurnId)) {
      continue;
    }
    const key =
      input.recapMode === "task" ? `task:${item.id}` : `source:${item.sourceMessageId ?? item.id}`;
    let groupItems = groups.get(key);
    if (!groupItems) {
      groupItems = [];
      groups.set(key, groupItems);
    }
    groupItems.push(item);
  }
  if (groups.size === 0) return [];

  const turnsById = new Map<
    string,
    { readonly turn: OwnRecapTurn; readonly requestedMs: number }
  >();
  const recapTurnsByPrefix = new Map<
    string,
    Array<{ readonly turn: OwnRecapTurn; readonly requestedMs: number }>
  >();
  let busy = input.sessionActiveTurnId !== null;
  for (let i = 0; i < input.turns.length; i += 1) {
    const turn = input.turns[i]!;
    const requestedMs = time(turn.requestedAt);
    if (turn.turnId !== null) {
      turnsById.set(turn.turnId, { turn, requestedMs });
    }
    if (!busy && (turn.state === "pending" || turn.state === "running")) {
      busy = true;
    }
    if (turn.pendingMessageId !== null) {
      const prefix = recapPrefixOf(turn.pendingMessageId);
      if (prefix !== null) {
        let list = recapTurnsByPrefix.get(prefix);
        if (!list) {
          list = [];
          recapTurnsByPrefix.set(prefix, list);
        }
        list.push({ turn, requestedMs });
      }
    }
  }

  // Separate fallback messages, dedicated recap replies, Hub wake replies, and ordinary replies
  // so group checks run in O(1) for recaps/wakes and lazily parse URLs at most once per reply.
  const fallbacks = new Map<string, number>();
  const maxRecapReplyAtByPrefix = new Map<string, number>();
  let latestHubWakeReplyAt = Number.NEGATIVE_INFINITY;
  const ordinaryReplies: Array<{
    readonly replyAt: number;
    readonly text: string;
  }> = [];
  let ordinaryIndexBuilt = false;
  const maxOrdinaryReplyAtByLink = new Map<string, number>();
  const ordinaryRepliesByLink = new Map<
    string,
    Array<{ readonly replyAt: number; readonly links: ReadonlySet<string> }>
  >();

  const ensureOrdinaryLinkIndex = () => {
    if (ordinaryIndexBuilt) return;
    ordinaryIndexBuilt = true;
    for (let i = 0; i < ordinaryReplies.length; i += 1) {
      const entry = ordinaryReplies[i]!;
      const links = extractOutcomeLinks(entry.text);
      if (links.size === 0) continue;
      const indexedReply = { replyAt: entry.replyAt, links };
      for (const link of links) {
        const previousMax = maxOrdinaryReplyAtByLink.get(link);
        if (previousMax === undefined || entry.replyAt > previousMax) {
          maxOrdinaryReplyAtByLink.set(link, entry.replyAt);
        }
        let list = ordinaryRepliesByLink.get(link);
        if (!list) {
          list = [];
          ordinaryRepliesByLink.set(link, list);
        }
        list.push(indexedReply);
      }
    }
  };

  for (let i = 0; i < input.messages.length; i += 1) {
    const message = input.messages[i]!;
    if (!isVisibleReply(message)) continue;
    const createdMs = time(message.createdAt);
    if (isFallbackMessage(message)) {
      if (message.id !== undefined) {
        fallbacks.set(message.id, createdMs);
      }
      continue;
    }
    const turnEntry = message.turnId === null ? undefined : turnsById.get(message.turnId);
    const replyAt =
      turnEntry !== undefined ? Math.min(createdMs, turnEntry.requestedMs) : createdMs;
    const pendingMessageId = turnEntry?.turn.pendingMessageId;
    if (pendingMessageId?.startsWith(OWN_RECAP_MESSAGE_PREFIX)) {
      const prefix = recapPrefixOf(pendingMessageId);
      if (prefix !== null) {
        const previous = maxRecapReplyAtByPrefix.get(prefix);
        if (previous === undefined || replyAt > previous) {
          maxRecapReplyAtByPrefix.set(prefix, replyAt);
        }
      }
      continue;
    }
    if (turnEntry?.turn.hubWake) {
      if (replyAt > latestHubWakeReplyAt) {
        latestHubWakeReplyAt = replyAt;
      }
      continue;
    }
    ordinaryReplies.push({ replyAt, text: message.text });
  }

  const latestTurn = input.turns.at(-1);
  const latestIsPendingUnbound =
    latestTurn !== undefined &&
    latestTurn.state === "pending" &&
    latestTurn.turnId === null &&
    input.sessionActiveTurnId === null;

  const result: OwnRecapGroup[] = [];
  for (const items of groups.values()) {
    const ended: OwnRecapItem[] = [];
    const open: OwnRecapItem[] = [];
    let lastEndedMs = Number.NEGATIVE_INFINITY;
    let completionMs = Number.NEGATIVE_INFINITY;
    let hasWorkerCompletion = false;
    let failed = false;
    let allEndedHaveOutcomeLinks = true;

    for (let i = 0; i < items.length; i += 1) {
      const item = items[i]!;
      if (REPORTABLE_STATES.has(item.state)) {
        ended.push(item);
        const updatedMs = time(item.updatedAt);
        if (updatedMs > lastEndedMs) lastEndedMs = updatedMs;
        const itemCompletionMs = item.workerCompletion ? time(item.workerCompletion.at) : updatedMs;
        if (itemCompletionMs > completionMs) completionMs = itemCompletionMs;
        if (item.workerCompletion) hasWorkerCompletion = true;
        if (item.state === "failed") failed = true;
        if (!item.outcomeLinks || item.outcomeLinks.length === 0) {
          allEndedHaveOutcomeLinks = false;
        }
      } else if (OPEN_STATES.has(item.state)) {
        open.push(item);
      }
    }
    if (ended.length === 0) continue;
    if (input.nowMs - lastEndedMs > maxAgeMs) continue;

    const sourceMessageId = ended[0]!.sourceMessageId;
    const identitySince = hasWorkerCompletion ? completionMs : Number.NEGATIVE_INFINITY;
    const hasFallback = (id: string) => {
      const writtenAt = fallbacks.get(id);
      return writtenAt !== undefined && writtenAt >= identitySince;
    };

    const legacyEndedIds = ended.map((item) =>
      item.admittedAt ? `${item.id}@${item.admittedAt}` : item.id,
    );
    const legacyDigest = setDigest(sourceMessageId, legacyEndedIds);
    const legacyIds = recapIdsFor(sourceMessageId, legacyDigest);

    // Continue an existing recap for this completion after an upgrade. History from an earlier
    // turn of the same worker cannot settle its new work or consume its recap attempts.
    const legacyTurns = recapTurnsByPrefix.get(legacyIds.prefix);
    let hasLegacyHistory = hasFallback(legacyIds.fallbackId);
    if (!hasLegacyHistory && legacyTurns) {
      for (let i = 0; i < legacyTurns.length; i += 1) {
        if (legacyTurns[i]!.requestedMs >= identitySince) {
          hasLegacyHistory = true;
          break;
        }
      }
    }

    let attemptPrefix: string;
    let fallbackMessageId: string;
    if (hasLegacyHistory || !hasWorkerCompletion) {
      attemptPrefix = legacyIds.prefix;
      fallbackMessageId = legacyIds.fallbackId;
    } else {
      const endedIds = ended.map((item, index) =>
        item.workerCompletion
          ? `${item.id}@turn:${item.workerCompletion.turnId}`
          : legacyEndedIds[index]!,
      );
      const currentIds = recapIdsFor(sourceMessageId, setDigest(sourceMessageId, endedIds));
      attemptPrefix = currentIds.prefix;
      fallbackMessageId = currentIds.fallbackId;
    }

    const candidateAttempts = recapTurnsByPrefix.get(attemptPrefix);
    let attempt = 0;
    let declined = false;
    let latestMatchesAttempt = false;
    if (candidateAttempts) {
      for (let i = 0; i < candidateAttempts.length; i += 1) {
        const entry = candidateAttempts[i]!;
        if (entry.requestedMs < identitySince) continue;
        attempt += 1;
        if (entry.turn.stoppedByUser === true) declined = true;
        if (latestIsPendingUnbound && entry.turn === latestTurn) {
          latestMatchesAttempt = true;
        }
      }
    }
    const pendingStartAt = latestMatchesAttempt ? latestTurn!.requestedAt : null;

    const maxRecapReplyAt = maxRecapReplyAtByPrefix.get(attemptPrefix);
    let recapReplied =
      (maxRecapReplyAt !== undefined && maxRecapReplyAt >= identitySince) ||
      latestHubWakeReplyAt >= completionMs;
    if (!recapReplied && allEndedHaveOutcomeLinks && ordinaryReplies.length > 0) {
      ensureOrdinaryLinkIndex();
      if (ended.length === 1) {
        const itemLinks = ended[0]!.outcomeLinks!;
        for (let k = 0; k < itemLinks.length; k += 1) {
          const maxAt = maxOrdinaryReplyAtByLink.get(itemLinks[k]!);
          if (maxAt !== undefined && maxAt >= completionMs) {
            recapReplied = true;
            break;
          }
        }
      } else {
        let allItemsHaveCandidate = true;
        let anchorIndex = 0;
        let anchorCandidateCount = Number.POSITIVE_INFINITY;
        for (let j = 0; j < ended.length; j += 1) {
          const itemLinks = ended[j]!.outcomeLinks!;
          let itemHasCandidate = false;
          let candidateCount = 0;
          for (let k = 0; k < itemLinks.length; k += 1) {
            const link = itemLinks[k]!;
            const maxAt = maxOrdinaryReplyAtByLink.get(link);
            if (maxAt !== undefined && maxAt >= completionMs) {
              itemHasCandidate = true;
              candidateCount += ordinaryRepliesByLink.get(link)?.length ?? 0;
            }
          }
          if (!itemHasCandidate) {
            allItemsHaveCandidate = false;
            break;
          }
          if (candidateCount < anchorCandidateCount) {
            anchorCandidateCount = candidateCount;
            anchorIndex = j;
          }
        }
        if (allItemsHaveCandidate) {
          const anchorLinks = ended[anchorIndex]!.outcomeLinks!;
          for (let k = 0; k < anchorLinks.length && !recapReplied; k += 1) {
            const link = anchorLinks[k]!;
            const maxAt = maxOrdinaryReplyAtByLink.get(link);
            if (maxAt === undefined || maxAt < completionMs) continue;
            const candidates = ordinaryRepliesByLink.get(link);
            if (!candidates) continue;
            for (let c = 0; c < candidates.length; c += 1) {
              const candidate = candidates[c]!;
              if (candidate.replyAt < completionMs) continue;
              let matchedAll = true;
              for (let j = 0; j < ended.length; j += 1) {
                if (j === anchorIndex) continue;
                const itemLinks = ended[j]!.outcomeLinks!;
                let matchedItem = false;
                for (let m = 0; m < itemLinks.length; m += 1) {
                  if (candidate.links.has(itemLinks[m]!)) {
                    matchedItem = true;
                    break;
                  }
                }
                if (!matchedItem) {
                  matchedAll = false;
                  break;
                }
              }
              if (matchedAll) {
                recapReplied = true;
                break;
              }
            }
          }
        }
      }
    }

    const spoken = recapReplied || hasFallback(fallbackMessageId);
    const mustSpeak = !spoken && !declined && (open.length === 0 || failed);
    const settled = mustSpeak && !busy && input.nowMs - lastEndedMs >= graceMs;
    const due = settled && attempt < OWN_TASK_RECAP_MAX_ATTEMPTS;
    // The last recap turn ended (nothing runs) and the mate still said nothing visible.
    const fallbackDue = settled && attempt >= OWN_TASK_RECAP_MAX_ATTEMPTS;
    result.push({
      sourceMessageId,
      ended,
      open,
      spoken,
      mustSpeak,
      attempt,
      pendingStartAt,
      declined,
      due,
      fallbackDue,
      nextMessageId: `${attemptPrefix}${attempt}`,
      fallbackMessageId,
    });
  }
  return result;
}
