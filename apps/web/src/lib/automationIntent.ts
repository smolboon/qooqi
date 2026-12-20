// FILE: automationIntent.ts
// Purpose: Detects when a normal chat prompt is actually asking Qooqi to create an automation.
// Layer: Web composer helper
// Exports: automation intent parsers, resolver, and cadence/name formatters.
// Depends on: AutomationSchedule contract shared with the automation API.

import { getFormatLocale, t } from "~/i18n";
import type {
  AutomationCompletionPolicy,
  AutomationMode,
  AutomationSchedule,
  ServerGenerateAutomationIntentResult,
} from "@qooqi/contracts";

import { completionPolicyFromStopWhen } from "@qooqi/shared/automationCompletionPolicy";
import { automationRequiresTargetThread } from "@qooqi/shared/automationMode";

export interface ChatAutomationIntent {
  readonly name: string;
  readonly prompt: string;
  readonly schedule: AutomationSchedule;
  readonly cadenceLabel: string;
  readonly maxIterations: number | null;
  readonly completionPolicy: AutomationCompletionPolicy;
  readonly executionScope: ChatAutomationExecutionScope;
}

export type ChatAutomationExecutionScope = "thread" | "standalone" | "worktree";

export interface ResolvedChatAutomationIntent {
  readonly intent: ChatAutomationIntent;
  readonly mode: AutomationMode;
  readonly source: "deterministic" | "generated";
  readonly requiresReview: boolean;
  readonly generatedConfidence: number | null;
  readonly generatedNeedsConfirmation: boolean;
  readonly reason: string | null;
}

interface ParsedSchedule {
  readonly schedule: AutomationSchedule;
  readonly cadenceLabel: string;
}

interface ParsedIterationLimit {
  readonly maxIterations: number;
  readonly textWithoutIterationLimit: string;
}

interface ParsedExecutionScope {
  readonly executionScope: ChatAutomationExecutionScope;
  readonly textWithoutExecutionScope: string;
}

const DEFAULT_DAILY_TIME = "09:00";
const GENERATED_INTENT_CONFIDENCE_THRESHOLD = 0.75;
const PROMPT_ENRICHMENT_MAX_WORDS = 10;
const PROMPT_ENRICHMENT_MAX_LENGTH = 80;
const MAX_NAME_LENGTH = 120;
const CRON_FIELD_PATTERN = "[*/0-9,-]+";
const PLAIN_INVOCATION_QUESTION_PREFIX_PATTERN =
  /^(?:what|why|how|who|when|where|which|can|could|would|should|do|does|did|is|are|am|will|qual|quale|quali|cosa|come|perche|dove|quando|chi|posso|puoi|potresti|dovrei)\b/;
const PLAIN_INVOCATION_POLITE_REQUEST_PATTERN =
  /^(?:(?:can|could|would|will|should)\s+you(?:\s+please)?|(?:puoi|potresti)(?:\s+per favore)?)\s+/i;
const PLAIN_INVOCATION_ACTION_PREFIX_PATTERN =
  /^(?:check|verify|monitor|watch|remind(?:\s+me)?|notify(?:\s+me)?|alert(?:\s+me)?|tell\s+me|controlla|verifica|monitora|avvisami|ricordami)\b/i;
const PLAIN_INVOCATION_POLITE_ACTION_PREFIX_PATTERN =
  /^(?:check|verify|monitor|watch|say|remind(?:\s+me)?|notify(?:\s+me)?|alert(?:\s+me)?|tell\s+me|controlla|verifica|monitora|avvisami|ricordami)\b/i;
const PLAIN_INVOCATION_AUTOMATION_CREATION_PREFIX_PATTERN = new RegExp(
  [
    "^(?:please\\s+)?(?:",
    "(?:make|create|set up|setup|add|start|build)\\s+(?:an?\\s+)?automation\\b",
    "|schedule\\s+(?:an?\\s+)?(?:automation|task|job|check|monitor)\\b",
    "|(?:crea|creare|aggiungi|imposta|fai)\\s+(?:un[' ]?)?",
    "(?:automazione|task|controllo|monitoraggio)\\b",
    ")",
  ].join(""),
  "i",
);

const WEEKDAY_BY_TOKEN: Record<string, number> = {
  sunday: 0,
  sun: 0,
  domenica: 0,
  monday: 1,
  mon: 1,
  lunedi: 1,
  tuesday: 2,
  tue: 2,
  martedi: 2,
  wednesday: 3,
  wed: 3,
  mercoledi: 3,
  thursday: 4,
  thu: 4,
  giovedi: 4,
  friday: 5,
  fri: 5,
  venerdi: 5,
  saturday: 6,
  sat: 6,
  sabato: 6,
};

const WEEKDAY_TOKENS_PATTERN = Object.keys(WEEKDAY_BY_TOKEN).join("|");
const WEEKDAY_STRIP_PATTERN = [
  ...Object.keys(WEEKDAY_BY_TOKEN),
  "lunedì",
  "martedì",
  "mercoledì",
  "giovedì",
  "venerdì",
].join("|");

const TIME_PATTERN = "((?:[01]?\\d|2[0-3])(?::[0-5]\\d)?\\s*(?:am|pm)?)";
const INTERVAL_UNIT_PATTERN =
  "(?:seconds|second|secs|sec|secondi|secondo|minutes|minute|mins|minuti|minuto|min|hours|hour|hrs|hr|ore|ora|days|day|giorni|giorno|s|m|h|d|g)";
const BARE_INTERVAL_UNIT_PATTERN =
  "(?:seconds|second|secs|sec|secondi|secondo|minutes|minute|mins|minuti|minuto|min|hours|hour|hrs|hr|ore|ora|s|m|h)";
const INTERVAL_PATTERN = `(\\d{1,4})\\s*(${INTERVAL_UNIT_PATTERN})`;
const BARE_INTERVAL_LEADING_REMAINDER_PATTERN =
  "(?=$|\\s*(?:,|and\\b|to\\b|then\\b)|\\s+(?:check|verify|monitor|watch|remind|notify|alert|tell|controlla|verifica|monitora|avvisami|ricordami)\\b)";
const BARE_INTERVAL_LEADING_ACTION_PATTERN = new RegExp(
  `^(?:every|each|ogni)\\s+${BARE_INTERVAL_UNIT_PATTERN}\\b\\s+(?:check|verify|monitor|watch|remind|notify|alert|tell|controlla|verifica|monitora|avvisami|ricordami)\\b`,
  "i",
);

// Precompiled schedule & scaffold patterns (stateless, hoisted from hot parsing paths).
const EXECUTION_SCOPE_PATTERNS: ReadonlyArray<{
  readonly executionScope: ChatAutomationExecutionScope;
  readonly pattern: RegExp;
}> = [
  {
    executionScope: "worktree",
    pattern: /\b(?:in|on|with|using|su|con)\s+(?:a\s+|un\s+)?(?:new\s+|nuovo\s+)?worktree\b/i,
  },
  { executionScope: "worktree", pattern: /\b(?:new|nuovo)\s+worktree\b/i },
  {
    executionScope: "standalone",
    pattern:
      /\b(?:run|create|make|start|save|crea|fai|avvia)\s+(?:it\s+)?(?:as\s+)?(?:a\s+|un\s+)?standalone(?:\s+automation)?\b/i,
  },
  { executionScope: "standalone", pattern: /\bstandalone(?:\s+automation)?\b/i },
  { executionScope: "standalone", pattern: /\bseparate\s+(?:run|automation|task)\b/i },
  {
    executionScope: "standalone",
    pattern: /\b(?:as|in|into|inside|within)\s+(?:a\s+)?(?:new|separate)\s+run\b/i,
  },
  {
    executionScope: "standalone",
    pattern: /\bfor\s+(?:every|each|all)\s+(?:new\s+)?chats?\b/i,
  },
  {
    executionScope: "standalone",
    pattern: /\b(?:per|in)\s+ogni\s+(?:nuova\s+)?chat\b/i,
  },
];

const STOP_CLAUSE_PATTERNS: readonly RegExp[] = [
  /\bstop\s+when\s+(.+?)(?=(?:[.!?]\s+|$))/i,
  /\buntil\s+(.+?)(?=(?:[.!?]\s+|$))/i,
  /\bkeep\s+monitoring\s+until\s+(.+?)(?=(?:[.!?]\s+|$))/i,
  /\bif\s+(.+?),\s*stop\b/i,
  /\bquando\s+(.+?),\s*fermati\b/i,
  /\bfinch[eé]\s+(.+?)(?=(?:[.!?]\s+|$))/i,
  /\bfino\s+a\s+quando\s+(.+?)(?=(?:[.!?]\s+|$))/i,
];

const ITERATION_LIMIT_PATTERNS: readonly RegExp[] = [
  /\bfor\s+(\d{1,4})\s+(?:times?|runs?|iterations?|turns?)(?:\s+(?:in\s+)?total)?\b/i,
  /\b(?:a\s+)?total\s+of\s+(\d{1,4})\s+(?:times?|runs?|iterations?|turns?)\b/i,
  /\b(\d{1,4})\s+(?:times?|runs?|iterations?|turns?)\s+(?:(?:in\s+)?total|overall)\b/i,
  /\bper\s+(\d{1,4})\s+(?:volte|iterazioni|run|giri)(?:\s+in\s+totale)?\b/i,
  /\b(?:per\s+)?un\s+totale\s+di\s+(\d{1,4})\s+(?:volte|iterazioni|run|giri)\b/i,
  /\b(\d{1,4})\s+(?:volte|iterazioni|run|giri)\s+in\s+totale\b/i,
];

const INTERVAL_EN_PATTERN = new RegExp(`\\b(?:every|each)\\s+${INTERVAL_PATTERN}\\b`);
const INTERVAL_IT_PATTERN = new RegExp(`\\bogni\\s+${INTERVAL_PATTERN}\\b`);
const BARE_INTERVAL_LEADING_EN_PATTERN = new RegExp(
  `^(?:every|each)\\s+(${BARE_INTERVAL_UNIT_PATTERN})\\b${BARE_INTERVAL_LEADING_REMAINDER_PATTERN}`,
);
const BARE_INTERVAL_TRAILING_EN_PATTERN = new RegExp(
  `\\b(?:every|each)\\s+(${BARE_INTERVAL_UNIT_PATTERN})$`,
);
const BARE_INTERVAL_LEADING_IT_PATTERN = new RegExp(
  `^ogni\\s+(${BARE_INTERVAL_UNIT_PATTERN})\\b${BARE_INTERVAL_LEADING_REMAINDER_PATTERN}`,
);
const BARE_INTERVAL_TRAILING_IT_PATTERN = new RegExp(`\\bogni\\s+(${BARE_INTERVAL_UNIT_PATTERN})$`);

const ONCE_EN_PATTERN = new RegExp(`\\bin\\s+${INTERVAL_PATTERN}\\b`);
const ONCE_IT_PATTERN = new RegExp(`\\b(?:tra|fra)\\s+${INTERVAL_PATTERN}\\b`);

const CRON_SCHEDULE_PATTERN = new RegExp(
  `\\bcron\\s+(${CRON_FIELD_PATTERN}\\s+${CRON_FIELD_PATTERN}\\s+${CRON_FIELD_PATTERN}\\s+${CRON_FIELD_PATTERN}\\s+${CRON_FIELD_PATTERN})(?=\\s|$)`,
);

const TIMED_DAILY_EN_PATTERN = new RegExp(`\\b(?:daily|every day)\\s+at\\s+${TIME_PATTERN}\\b`);
const TIMED_DAILY_IT_PATTERN = new RegExp(
  `\\b(?:ogni giorno|tutti i giorni)\\s+(?:alle|a)\\s+${TIME_PATTERN}\\b`,
);

const TIMED_WEEKDAYS_EN_PATTERN = new RegExp(
  `\\b(?:weekdays|every weekday|workdays)\\s+at\\s+${TIME_PATTERN}\\b`,
);
const TIMED_WEEKDAYS_IT_PATTERN = new RegExp(
  `\\b(?:giorni lavorativi|ogni giorno lavorativo)\\s+(?:alle|a)\\s+${TIME_PATTERN}\\b`,
);

const TIMED_WEEKLY_EN_PATTERN = new RegExp(
  `\\bevery\\s+(${WEEKDAY_TOKENS_PATTERN})\\s+at\\s+${TIME_PATTERN}\\b`,
);
const TIMED_WEEKLY_IT_PATTERN = new RegExp(
  `\\bogni\\s+(${WEEKDAY_TOKENS_PATTERN})\\s+(?:alle|a)\\s+${TIME_PATTERN}\\b`,
);
const WEEKLY_AT_EN_PATTERN = new RegExp(`\\bevery\\s+(?:${WEEKDAY_TOKENS_PATTERN})\\s+at\\b`);
const WEEKLY_AT_IT_PATTERN = new RegExp(
  `\\bogni\\s+(?:${WEEKDAY_TOKENS_PATTERN})\\s+(?:alle|a)\\b`,
);
const WEEKLY_EN_PATTERN = new RegExp(`\\bevery\\s+(${WEEKDAY_TOKENS_PATTERN})\\b`);
const WEEKLY_IT_PATTERN = new RegExp(`\\bogni\\s+(${WEEKDAY_TOKENS_PATTERN})\\b`);

const STRIP_SCAFFOLD_SCHEDULE_ENTRIES: ReadonlyArray<{
  readonly pattern: RegExp;
  readonly hints: readonly string[];
}> = [
  {
    pattern: new RegExp(
      `\\b(?:you\\s+)?wake\\s+up\\s+(?:every|each)\\s+${INTERVAL_PATTERN}\\b\\s*(?:and|to|then|,)?\\s*`,
      "i",
    ),
    hints: ["wake"],
  },
  {
    pattern: new RegExp(
      `\\b(?:you\\s+)?run\\s+(?:it|this)?\\s*(?:every|each)\\s+${INTERVAL_PATTERN}\\b\\s*(?:and|to|then|,)?\\s*`,
      "i",
    ),
    hints: ["run"],
  },
  {
    pattern: new RegExp(
      `\\b(?:every|each)\\s+${INTERVAL_PATTERN}\\b\\s*(?:and|to|then|,)?\\s*`,
      "i",
    ),
    hints: ["every", "each"],
  },
  {
    pattern: new RegExp(
      `^(?:every|each)\\s+${BARE_INTERVAL_UNIT_PATTERN}\\b\\s*(?:and|to|then|,)?\\s*${BARE_INTERVAL_LEADING_REMAINDER_PATTERN}`,
      "i",
    ),
    hints: ["every", "each"],
  },
  {
    pattern: new RegExp(`\\b(?:every|each)\\s+${BARE_INTERVAL_UNIT_PATTERN}$`, "i"),
    hints: ["every", "each"],
  },
  {
    pattern: new RegExp(`\\bogni\\s+${INTERVAL_PATTERN}\\b\\s*(?:e|poi|per|,)?\\s*`, "i"),
    hints: ["ogni"],
  },
  {
    pattern: new RegExp(
      `^ogni\\s+${BARE_INTERVAL_UNIT_PATTERN}\\b\\s*(?:e|poi|per|,)?\\s*${BARE_INTERVAL_LEADING_REMAINDER_PATTERN}`,
      "i",
    ),
    hints: ["ogni"],
  },
  {
    pattern: new RegExp(`\\bogni\\s+${BARE_INTERVAL_UNIT_PATTERN}$`, "i"),
    hints: ["ogni"],
  },
  {
    pattern: new RegExp(`\\bin\\s+${INTERVAL_PATTERN}\\b\\s*(?:and|to|then|,)?\\s*`, "i"),
    hints: ["in "],
  },
  {
    pattern: new RegExp(`\\b(?:tra|fra)\\s+${INTERVAL_PATTERN}\\b\\s*(?:e|poi|per|,)?\\s*`, "i"),
    hints: ["tra ", "fra "],
  },
  {
    pattern: new RegExp(
      `\\bcron\\s+${CRON_FIELD_PATTERN}\\s+${CRON_FIELD_PATTERN}\\s+${CRON_FIELD_PATTERN}\\s+${CRON_FIELD_PATTERN}\\s+${CRON_FIELD_PATTERN}\\s*(?:and|to|then|,)?\\s*`,
      "i",
    ),
    hints: ["cron"],
  },
  {
    pattern: new RegExp(
      `\\b(?:daily|every day)(?:\\s+(?:at|around)\\s+${TIME_PATTERN})?\\s*(?:and|to|then|,)?\\s*`,
      "i",
    ),
    hints: ["daily", "every day"],
  },
  {
    pattern: new RegExp(
      `\\b(?:ogni giorno|tutti i giorni)(?:\\s+(?:alle|a)\\s+${TIME_PATTERN})?\\s*(?:e|poi|per|,)?\\s*`,
      "i",
    ),
    hints: ["ogni giorno", "tutti i giorni"],
  },
  {
    pattern: new RegExp(
      `\\b(?:weekdays|every weekday|workdays)(?:\\s+at\\s+${TIME_PATTERN})?\\s*(?:and|to|then|,)?\\s*`,
      "i",
    ),
    hints: ["weekday", "workday"],
  },
  {
    pattern: new RegExp(
      `\\b(?:giorni lavorativi|ogni giorno lavorativo)(?:\\s+(?:alle|a)\\s+${TIME_PATTERN})?\\s*(?:e|poi|per|,)?\\s*`,
      "i",
    ),
    hints: ["lavorativ"],
  },
  {
    pattern: new RegExp(
      `\\bevery\\s+(?:${WEEKDAY_STRIP_PATTERN})(?:\\s+at\\s+${TIME_PATTERN})?\\s*(?:and|to|then|,)?\\s*`,
      "i",
    ),
    hints: ["every"],
  },
  {
    pattern: new RegExp(
      `\\bogni\\s+(?:${WEEKDAY_STRIP_PATTERN})(?:\\s+(?:alle|a)\\s+${TIME_PATTERN})?\\s*(?:e|poi|per|,)?\\s*`,
      "i",
    ),
    hints: ["ogni"],
  },
];

const INTERVAL_UNIT_SECONDS: Readonly<Record<string, number>> = {
  s: 1,
  sec: 1,
  secs: 1,
  second: 1,
  seconds: 1,
  secondo: 1,
  secondi: 1,
  m: 60,
  min: 60,
  mins: 60,
  minute: 60,
  minutes: 60,
  minuto: 60,
  minuti: 60,
  h: 3600,
  hr: 3600,
  hrs: 3600,
  hour: 3600,
  hours: 3600,
  ora: 3600,
  ore: 3600,
};

const TELL_ME_QUESTION_PATTERN =
  /^tell me\s+(?:what|why|how|who|when|where|which|qual|quale|quali|cosa|come|perche|dove|quando|chi)\b/;
const TRAILING_QUESTION_MARK_PATTERN = /[?？]\s*$/;
const HAS_DIGIT_PATTERN = /\d/;
const SLASH_AUTOMATION_PATTERN = /^\/automation(?:\s+([\s\S]*))?$/i;
const INLINE_AUTOMATION_MARKER_PATTERN = /(^|\s)(?:@automation(?::)?|\/automation)(?=\s|$)/i;
const TIME_OF_DAY_PATTERN = /^([01]?\d|2[0-3])(?::([0-5]\d))?\s*(am|pm)?$/i;
const APPROXIMATE_SCHEDULE_PATTERN = /\b(?:between|around|circa|verso)\b/;
const DAILY_AT_EN_PATTERN = /\b(?:daily|every day)\s+at\b/;
const DAILY_AT_IT_PATTERN = /\b(?:ogni giorno|tutti i giorni)\s+(?:alle|a)\b/;
const DAILY_EN_PATTERN = /\b(?:daily|every day)\b/;
const DAILY_IT_PATTERN = /\b(?:ogni giorno|tutti i giorni)\b/;
const WEEKDAYS_AT_EN_PATTERN = /\b(?:weekdays|every weekday|workdays)\s+at\b/;
const WEEKDAYS_AT_IT_PATTERN = /\b(?:giorni lavorativi|ogni giorno lavorativo)\s+(?:alle|a)\b/;
const WEEKDAYS_EN_PATTERN = /\b(?:weekdays|every weekday|workdays)\b/;
const WEEKDAYS_IT_PATTERN = /\b(?:giorni lavorativi|ogni giorno lavorativo)\b/;
const SCAFFOLD_EN_CREATE_PATTERN =
  /^(?:please\s+)?(?:make|create|set up|setup|add|start|build)\s+(?:an?\s+)?automation\s*(?:for\s+(?:me|myself)\b\s*)?(?:where|that|to|which)?\s*/i;
const SCAFFOLD_IT_CREATE_PATTERN =
  /^(?:please\s+)?(?:crea|creare|aggiungi|imposta|fai)\s+(?:un[' ]?)?(?:automazione|task|controllo|monitoraggio)\s*(?:per\s+(?:me|noi)\b\s*)?(?:che|per|dove)?\s*/i;
const SCAFFOLD_SCHEDULE_PATTERN =
  /^(?:please\s+)?schedule\s+(?:an?\s+)?(?:automation|task|job|check|monitor|reminder)\s*(?:for\s+(?:me|myself)\b\s*)?(?:to|that)?\s*/i;
const SCAFFOLD_AUTOMATE_PATTERN = /^(?:please\s+)?automate\s+(?:this|that|it)?\s*/i;
const SCAFFOLD_CONNECTOR_PREFIX_PATTERN = /^(?:where|that|to|for|che|per|dove)\s+/i;
const SCAFFOLD_PLEASE_PREFIX_PATTERN = /^(?:please)\s+/i;
const SCAFFOLD_CONJUNCTION_PREFIX_PATTERN = /^(?:and|then|to|e|poi|che|di|per)\s+/i;
const URL_PATTERN = /https?:\/\/\S+/gi;
const AVAILABILITY_SUBJECT_PATTERN =
  /\b(?:check|verify|monitor|watch|controlla|verifica|monitora)\s+(?:if|whether|se)?\s*(.+?)\s+(?:is|are|e|available|disponibile|disponibili|in stock)\b/i;
const ACTION_SEED_PREFIX_PATTERN =
  /^(?:please\s+)?(?:check|verify|monitor|watch|notify|remind|tell me|controlla|verifica|monitora|avvisami|ricordami)\s+(?:me\s+)?/i;

function hasNonAsciiCharacter(value: string): boolean {
  for (let i = 0; i < value.length; i += 1) {
    if (value.charCodeAt(i) > 0x7f) {
      return true;
    }
  }
  return false;
}

function normalizeInlineText(value: string): string {
  const len = value.length;
  if (len === 0) return "";
  let prevSpace = true;
  for (let i = 0; i < len; i += 1) {
    const code = value.charCodeAt(i);
    if (code === 32) {
      if (prevSpace || i === len - 1) {
        return value.replace(/\s+/g, " ").trim();
      }
      prevSpace = true;
    } else if (code < 32 || code > 0x7f) {
      return value.replace(/\s+/g, " ").trim();
    } else {
      prevSpace = false;
    }
  }
  return value;
}

function normalizeSearchTextFromInline(inline: string): string {
  if (!hasNonAsciiCharacter(inline)) {
    return inline.toLowerCase();
  }
  return inline
    .normalize("NFD")
    .replace(/[\u0300-\u036f]/g, "")
    .toLowerCase();
}

// Plain composer text is intentionally conservative so questions keep reaching the model.
function isLikelyAutomationQuestionFromInline(inline: string): boolean {
  if (!inline) {
    return false;
  }
  if (TRAILING_QUESTION_MARK_PATTERN.test(inline)) {
    return true;
  }
  const searchText = normalizeSearchTextFromInline(inline);
  return (
    PLAIN_INVOCATION_QUESTION_PREFIX_PATTERN.test(searchText) ||
    TELL_ME_QUESTION_PATTERN.test(searchText)
  );
}

// Allows natural requests like "could you remind me every day" without reopening broad questions.
function stripPlainAutomationPoliteRequestFromInline(normalized: string): string | null {
  const match = PLAIN_INVOCATION_POLITE_REQUEST_PATTERN.exec(normalized);
  if (!match) {
    return null;
  }
  return normalizeInlineText(normalized.slice(match[0].length))
    .replace(/[?？]+$/g, "")
    .replace(/^(?:to|di|che)\s+/i, "");
}

function wordCount(value: string): number {
  let count = 0;
  let inWord = false;
  for (let i = 0; i < value.length; i += 1) {
    const code = value.charCodeAt(i);
    const isWs =
      code <= 32 ? code === 32 || (code >= 9 && code <= 13) : code > 0x7f && /\s/.test(value[i]!);
    if (isWs) {
      inWord = false;
    } else if (!inWord) {
      inWord = true;
      count += 1;
    }
  }
  return count;
}

// Bare composer text must start like an automation task, not just contain a schedule phrase.
function isLikelyPlainAutomationActionFromInline(
  normalized: string,
  politeRequest: boolean,
): boolean {
  const pattern = politeRequest
    ? PLAIN_INVOCATION_POLITE_ACTION_PREFIX_PATTERN
    : PLAIN_INVOCATION_ACTION_PREFIX_PATTERN;
  return (
    pattern.test(normalized) ||
    PLAIN_INVOCATION_AUTOMATION_CREATION_PREFIX_PATTERN.test(normalized) ||
    BARE_INTERVAL_LEADING_ACTION_PATTERN.test(normalized)
  );
}

// Clear creation phrasing may need AI fallback even when local schedule parsing is incomplete.
export function extractPlainChatAutomationCreationInvocation(value: string): string | null {
  const normalizedInvocation = normalizeInlineText(value);
  if (!normalizedInvocation) {
    return null;
  }
  const politeInvocation = stripPlainAutomationPoliteRequestFromInline(normalizedInvocation);
  const candidate = politeInvocation ?? normalizedInvocation;
  if (!PLAIN_INVOCATION_AUTOMATION_CREATION_PREFIX_PATTERN.test(candidate)) {
    return null;
  }
  const candidateIsQuestion =
    politeInvocation === null
      ? isLikelyAutomationQuestionFromInline(normalizedInvocation)
      : isLikelyAutomationQuestionFromInline(candidate);
  return candidateIsQuestion ? null : candidate;
}

// Keeps a clarification carry-forward parseable as an automation across turns. Explicit
// /automation markers and cadence-only remainders lose their trigger once stripped, so we
// re-seed a canonical creation scaffold when none survives; the parser strips it back out.
export function ensureAutomationConversationScaffold(message: string): string {
  const normalized = normalizeInlineText(message);
  if (!normalized) {
    return "create an automation";
  }
  if (PLAIN_INVOCATION_AUTOMATION_CREATION_PREFIX_PATTERN.test(normalized)) {
    return normalized;
  }
  return `create an automation ${normalized}`;
}

function removeMatchedText(value: string, match: RegExpExecArray): string {
  return normalizeInlineText(
    `${value.slice(0, match.index)} ${value.slice(match.index + match[0].length)}`,
  )
    .replace(/\s+([,.!?;:])/g, "$1")
    .replace(/^(?:and|then|to|e|poi|che|di|per)\s+/i, "");
}

// Composer automations are thread-bound by default; these phrases intentionally opt out.
function extractExecutionScope(value: string): ParsedExecutionScope | null {
  const lower = value.toLowerCase();
  if (
    !lower.includes("worktree") &&
    !lower.includes("standalone") &&
    !lower.includes("separate") &&
    !lower.includes("run") &&
    !lower.includes("chat")
  ) {
    return null;
  }
  for (let i = 0; i < EXECUTION_SCOPE_PATTERNS.length; i += 1) {
    const { executionScope, pattern } = EXECUTION_SCOPE_PATTERNS[i]!;
    const match = pattern.exec(value);
    if (!match) {
      continue;
    }
    return {
      executionScope,
      textWithoutExecutionScope: removeMatchedText(value, match),
    };
  }

  return null;
}

export function detectChatAutomationExecutionScope(value: string): ChatAutomationExecutionScope {
  return extractExecutionScope(value)?.executionScope ?? "thread";
}

interface ParsedStopClause {
  readonly stopWhen: string;
  readonly textWithoutStopClause: string;
}

function extractStopClause(value: string): ParsedStopClause | null {
  const lower = value.toLowerCase();
  if (
    !lower.includes("stop") &&
    !lower.includes("until") &&
    !lower.includes("fermati") &&
    !lower.includes("finch") &&
    !lower.includes("fino")
  ) {
    return null;
  }
  for (let i = 0; i < STOP_CLAUSE_PATTERNS.length; i += 1) {
    const match = STOP_CLAUSE_PATTERNS[i]!.exec(value);
    const stopWhen = match?.[1]
      ?.trim()
      .replace(/[.!?]+$/g, "")
      .trim();
    if (!match || !stopWhen) {
      continue;
    }
    const textWithoutStopClause = normalizeInlineText(
      `${value.slice(0, match.index)} ${value.slice(match.index + match[0].length)}`,
    )
      .replace(/([.!?])\s+[.!?]/g, "$1")
      .replace(/^(?:and|then|e|poi)\s+/i, "");
    return {
      stopWhen,
      textWithoutStopClause,
    };
  }
  return null;
}

// Pulls bounded-loop language out of the saved prompt so the scheduler can stop itself.
function extractIterationLimit(value: string): ParsedIterationLimit | null {
  if (!HAS_DIGIT_PATTERN.test(value)) {
    return null;
  }
  for (let i = 0; i < ITERATION_LIMIT_PATTERNS.length; i += 1) {
    const match = ITERATION_LIMIT_PATTERNS[i]!.exec(value);
    const amount = Number.parseInt(match?.[1] ?? "", 10);
    if (!match || !Number.isFinite(amount) || amount <= 0) {
      continue;
    }
    const textWithoutIterationLimit = removeMatchedText(value, match).replace(/(?:,\s*)$/g, "");
    return {
      maxIterations: amount,
      textWithoutIterationLimit,
    };
  }
  return null;
}

export function extractChatAutomationInvocation(value: string): string | null {
  if (
    !value.includes("automation") &&
    !value.includes("AUTOMATION") &&
    !/automation/i.test(value)
  ) {
    return null;
  }
  const text = normalizeInlineText(value);
  if (!text) {
    return null;
  }

  const slashMatch = SLASH_AUTOMATION_PATTERN.exec(text);
  if (slashMatch) {
    return normalizeInlineText(slashMatch[1] ?? "");
  }

  const withoutInlineMarker = text.replace(INLINE_AUTOMATION_MARKER_PATTERN, " ");
  if (withoutInlineMarker !== text) {
    return normalizeInlineText(withoutInlineMarker);
  }

  return null;
}

function parseTimeOfDay(value: string | undefined): string | null {
  const match = TIME_OF_DAY_PATTERN.exec(value?.trim() ?? "");
  if (!match) {
    return null;
  }
  const meridiem = match[3]?.toLowerCase();
  const hour = Number.parseInt(match[1] ?? "", 10);
  const minute = Number.parseInt(match[2] ?? "0", 10);
  if (Number.isNaN(hour) || (meridiem && hour > 12)) {
    return null;
  }
  const safeHour =
    meridiem === "pm" && hour < 12 ? hour + 12 : meridiem === "am" && hour === 12 ? 0 : hour;
  const safeMinute = Number.isNaN(minute) ? 0 : Math.min(59, Math.max(0, minute));
  return `${String(safeHour).padStart(2, "0")}:${String(safeMinute).padStart(2, "0")}`;
}

function intervalUnitToSeconds(unit: string): number {
  return INTERVAL_UNIT_SECONDS[unit] ?? 86_400;
}

function intervalDurationLabel(amount: number, unit: string): string {
  const seconds = intervalUnitToSeconds(unit);
  const key =
    seconds === 1
      ? "automation:intentSeconds"
      : seconds === 60
        ? "automation:intentMinutes"
        : seconds === 3600
          ? "automation:intentHours"
          : "automation:intentDays";
  return t(key, { count: amount });
}

function formatAutomationIntentCadence(schedule: AutomationSchedule): string {
  if (schedule.type === "interval") {
    const seconds = schedule.everySeconds;
    if (seconds % 86_400 === 0)
      return t("automation:intentEvery", {
        duration: intervalDurationLabel(seconds / 86_400, "day"),
      });
    if (seconds % 3_600 === 0)
      return t("automation:intentEvery", {
        duration: intervalDurationLabel(seconds / 3_600, "hour"),
      });
    if (seconds % 60 === 0)
      return t("automation:intentEvery", {
        duration: intervalDurationLabel(seconds / 60, "minute"),
      });
    return t("automation:intentEvery", { duration: intervalDurationLabel(seconds, "second") });
  }
  if (schedule.type === "once") {
    return t("automation:intentOnceAt", {
      time: new Date(schedule.runAt).toLocaleString(getFormatLocale()),
    });
  }
  if (schedule.type === "cron") {
    return `Cron ${schedule.expression}`;
  }
  if (schedule.type === "daily") {
    return t("automation:intentDailyAt", { time: schedule.timeOfDay });
  }
  if (schedule.type === "weekdays") {
    return t("automation:intentWeekdaysAt", { time: schedule.timeOfDay });
  }
  if (schedule.type === "weekly") {
    return t("automation:intentWeeklyAt", { time: schedule.timeOfDay });
  }
  return t("workspace:schedule_manual");
}

function parseIntervalSchedule(searchText: string): ParsedSchedule | null {
  const hasEn = searchText.includes("every ") || searchText.includes("each ");
  const hasIt = searchText.includes("ogni ");
  if (!hasEn && !hasIt) {
    return null;
  }
  const match =
    (hasEn ? searchText.match(INTERVAL_EN_PATTERN) : null) ??
    (hasIt ? searchText.match(INTERVAL_IT_PATTERN) : null);
  const bareMatch =
    match == null
      ? ((hasEn
          ? (searchText.match(BARE_INTERVAL_LEADING_EN_PATTERN) ??
            searchText.match(BARE_INTERVAL_TRAILING_EN_PATTERN))
          : null) ??
        (hasIt
          ? (searchText.match(BARE_INTERVAL_LEADING_IT_PATTERN) ??
            searchText.match(BARE_INTERVAL_TRAILING_IT_PATTERN))
          : null))
      : null;
  if (!match && !bareMatch) {
    return null;
  }

  const amount = match ? Number.parseInt(match[1] ?? "", 10) : 1;
  const unit = match?.[2] ?? bareMatch?.[1] ?? "m";
  if (!Number.isFinite(amount) || amount <= 0) {
    return null;
  }

  const everySeconds = amount * intervalUnitToSeconds(unit);

  const schedule = {
    type: "interval",
    everySeconds,
  } as const;
  return {
    schedule,
    cadenceLabel: t("automation:intentEvery", { duration: intervalDurationLabel(amount, unit) }),
  };
}

function parseOnceSchedule(searchText: string, nowIso: string): ParsedSchedule | null {
  const hasEn = searchText.includes("in ");
  const hasIt = searchText.includes("tra ") || searchText.includes("fra ");
  if (!hasEn && !hasIt) {
    return null;
  }
  const match =
    (hasEn ? searchText.match(ONCE_EN_PATTERN) : null) ??
    (hasIt ? searchText.match(ONCE_IT_PATTERN) : null);
  if (!match) {
    return null;
  }

  const amount = Number.parseInt(match[1] ?? "", 10);
  const unit = match[2] ?? "m";
  if (!Number.isFinite(amount) || amount <= 0) {
    return null;
  }
  const delaySeconds = amount * intervalUnitToSeconds(unit);
  if (delaySeconds < 5) {
    return null;
  }
  const now = new Date(nowIso);
  if (Number.isNaN(now.getTime())) {
    return null;
  }
  const runAt = new Date(now.getTime() + delaySeconds * 1000).toISOString();
  return {
    schedule: { type: "once", runAt },
    cadenceLabel: t("automation:intentIn", { duration: intervalDurationLabel(amount, unit) }),
  };
}

function parseCronSchedule(searchText: string): ParsedSchedule | null {
  if (!searchText.includes("cron ")) {
    return null;
  }
  const match = searchText.match(CRON_SCHEDULE_PATTERN);
  if (!match?.[1]) {
    return null;
  }
  const expression = match[1].trim();
  const timezone = Intl.DateTimeFormat().resolvedOptions().timeZone || "UTC";
  return {
    schedule: { type: "cron", expression, timezone },
    cadenceLabel: `Cron ${expression}`,
  };
}

function parseDailySchedule(searchText: string): ParsedSchedule | null {
  const hasEn = searchText.includes("daily") || searchText.includes("every day");
  const hasIt = searchText.includes("ogni giorno") || searchText.includes("tutti i giorni");
  if (!hasEn && !hasIt) {
    return null;
  }
  const timedDailyMatch =
    (hasEn ? searchText.match(TIMED_DAILY_EN_PATTERN) : null) ??
    (hasIt ? searchText.match(TIMED_DAILY_IT_PATTERN) : null);
  if (timedDailyMatch) {
    const timeOfDay = parseTimeOfDay(timedDailyMatch[1]);
    return timeOfDay
      ? {
          schedule: { type: "daily", timeOfDay },
          cadenceLabel: t("automation:intentDailyAt", { time: timeOfDay }),
        }
      : null;
  }

  if (
    (hasEn && DAILY_AT_EN_PATTERN.test(searchText)) ||
    (hasIt && DAILY_AT_IT_PATTERN.test(searchText))
  ) {
    return null;
  }

  const dailyMatch =
    (hasEn ? searchText.match(DAILY_EN_PATTERN) : null) ??
    (hasIt ? searchText.match(DAILY_IT_PATTERN) : null);
  if (!dailyMatch) {
    return null;
  }

  const timeOfDay = DEFAULT_DAILY_TIME;
  return {
    schedule: { type: "daily", timeOfDay },
    cadenceLabel: t("automation:intentDailyAt", { time: timeOfDay }),
  };
}

function parseWeekdaysSchedule(searchText: string): ParsedSchedule | null {
  const hasEn = searchText.includes("weekday") || searchText.includes("workday");
  const hasIt = searchText.includes("lavorativ");
  if (!hasEn && !hasIt) {
    return null;
  }
  const timedWeekdaysMatch =
    (hasEn ? searchText.match(TIMED_WEEKDAYS_EN_PATTERN) : null) ??
    (hasIt ? searchText.match(TIMED_WEEKDAYS_IT_PATTERN) : null);
  if (timedWeekdaysMatch) {
    const timeOfDay = parseTimeOfDay(timedWeekdaysMatch[1]);
    return timeOfDay
      ? {
          schedule: { type: "weekdays", timeOfDay },
          cadenceLabel: t("automation:intentWeekdaysAt", { time: timeOfDay }),
        }
      : null;
  }

  if (
    (hasEn && WEEKDAYS_AT_EN_PATTERN.test(searchText)) ||
    (hasIt && WEEKDAYS_AT_IT_PATTERN.test(searchText))
  ) {
    return null;
  }

  const weekdaysMatch =
    (hasEn ? searchText.match(WEEKDAYS_EN_PATTERN) : null) ??
    (hasIt ? searchText.match(WEEKDAYS_IT_PATTERN) : null);
  if (!weekdaysMatch) {
    return null;
  }

  const timeOfDay = DEFAULT_DAILY_TIME;
  return {
    schedule: { type: "weekdays", timeOfDay },
    cadenceLabel: t("automation:intentWeekdaysAt", { time: timeOfDay }),
  };
}

function parseWeeklySchedule(searchText: string): ParsedSchedule | null {
  const hasEn = searchText.includes("every ");
  const hasIt = searchText.includes("ogni ");
  if (!hasEn && !hasIt) {
    return null;
  }
  const timedWeeklyMatch =
    (hasEn ? searchText.match(TIMED_WEEKLY_EN_PATTERN) : null) ??
    (hasIt ? searchText.match(TIMED_WEEKLY_IT_PATTERN) : null);
  if (timedWeeklyMatch) {
    const dayOfWeek = WEEKDAY_BY_TOKEN[timedWeeklyMatch[1] ?? ""];
    const timeOfDay = parseTimeOfDay(timedWeeklyMatch[2]);
    return dayOfWeek !== undefined && timeOfDay
      ? {
          schedule: { type: "weekly", dayOfWeek, timeOfDay },
          cadenceLabel: t("automation:intentWeeklyAt", { time: timeOfDay }),
        }
      : null;
  }

  if (
    (hasEn && WEEKLY_AT_EN_PATTERN.test(searchText)) ||
    (hasIt && WEEKLY_AT_IT_PATTERN.test(searchText))
  ) {
    return null;
  }

  const weeklyMatch =
    (hasEn ? searchText.match(WEEKLY_EN_PATTERN) : null) ??
    (hasIt ? searchText.match(WEEKLY_IT_PATTERN) : null);
  if (!weeklyMatch) {
    return null;
  }

  const dayOfWeek = WEEKDAY_BY_TOKEN[weeklyMatch[1] ?? ""];
  if (dayOfWeek === undefined) {
    return null;
  }

  const timeOfDay = DEFAULT_DAILY_TIME;
  return {
    schedule: { type: "weekly", dayOfWeek, timeOfDay },
    cadenceLabel: t("automation:intentWeeklyAt", { time: timeOfDay }),
  };
}

function parseSchedule(searchText: string, nowIso: string): ParsedSchedule | null {
  if (
    (searchText.includes("between") ||
      searchText.includes("around") ||
      searchText.includes("circa") ||
      searchText.includes("verso")) &&
    APPROXIMATE_SCHEDULE_PATTERN.test(searchText)
  ) {
    return null;
  }
  return (
    parseCronSchedule(searchText) ??
    parseOnceSchedule(searchText, nowIso) ??
    parseIntervalSchedule(searchText) ??
    parseWeekdaysSchedule(searchText) ??
    parseWeeklySchedule(searchText) ??
    parseDailySchedule(searchText)
  );
}

function matchesAnyHint(lower: string, hints: readonly string[]): boolean {
  for (let i = 0; i < hints.length; i += 1) {
    if (lower.includes(hints[i]!)) {
      return true;
    }
  }
  return false;
}

function stripAutomationScaffold(value: string): string {
  let cleaned = normalizeInlineText(value);
  cleaned = cleaned
    .replace(SCAFFOLD_EN_CREATE_PATTERN, "")
    .replace(SCAFFOLD_IT_CREATE_PATTERN, "")
    .replace(SCAFFOLD_SCHEDULE_PATTERN, "")
    .replace(SCAFFOLD_AUTOMATE_PATTERN, "")
    .replace(SCAFFOLD_CONNECTOR_PREFIX_PATTERN, "");

  let lower = cleaned.toLowerCase();
  for (let i = 0; i < STRIP_SCAFFOLD_SCHEDULE_ENTRIES.length; i += 1) {
    const entry = STRIP_SCAFFOLD_SCHEDULE_ENTRIES[i]!;
    if (!matchesAnyHint(lower, entry.hints)) {
      continue;
    }
    const next = cleaned.replace(entry.pattern, "");
    if (next !== cleaned) {
      cleaned = next;
      lower = cleaned.toLowerCase();
    }
  }
  cleaned = cleaned
    .replace(SCAFFOLD_PLEASE_PREFIX_PATTERN, "")
    .replace(SCAFFOLD_CONJUNCTION_PREFIX_PATTERN, "");

  return normalizeInlineText(cleaned);
}

function stripUrls(value: string): string {
  return value.includes("://") ? value.replace(URL_PATTERN, " ") : value;
}

function truncateName(value: string): string {
  const normalized = normalizeInlineText(value);
  if (normalized.length <= MAX_NAME_LENGTH) {
    return normalized;
  }
  return `${normalized.slice(0, MAX_NAME_LENGTH - 1).trimEnd()}...`;
}

function sentenceCase(value: string): string {
  const trimmed = normalizeInlineText(value);
  if (!trimmed) {
    return "Chat automation";
  }
  return `${trimmed.charAt(0).toUpperCase()}${trimmed.slice(1)}`;
}

export function deriveAutomationIntentName(prompt: string): string {
  const withoutUrls = stripUrls(prompt);
  const availabilitySubject = withoutUrls.match(AVAILABILITY_SUBJECT_PATTERN);
  if (availabilitySubject?.[1]) {
    return truncateName(`Check ${sentenceCase(availabilitySubject[1])} availability`);
  }

  const actionSeed = withoutUrls.replace(ACTION_SEED_PREFIX_PATTERN, "");
  return truncateName(sentenceCase(actionSeed));
}

function parseChatAutomationInvocationFromInline(
  normalizedInvocation: string,
  options: { readonly nowIso?: string } = {},
): ChatAutomationIntent | null {
  if (!normalizedInvocation) {
    return null;
  }

  const executionScope = extractExecutionScope(normalizedInvocation);
  const scopedInvocation = executionScope?.textWithoutExecutionScope ?? normalizedInvocation;
  const searchText = normalizeSearchTextFromInline(scopedInvocation);
  const parsedSchedule = parseSchedule(searchText, options.nowIso ?? new Date().toISOString());
  if (!parsedSchedule) {
    return null;
  }

  const iterationLimit = extractIterationLimit(scopedInvocation);
  const prompt = stripAutomationScaffold(
    iterationLimit?.textWithoutIterationLimit ?? scopedInvocation,
  );
  if (!prompt) {
    return null;
  }
  const stopClause = extractStopClause(prompt);
  const taskPrompt = stopClause?.textWithoutStopClause
    ? stripAutomationScaffold(stopClause.textWithoutStopClause)
    : prompt;
  if (!taskPrompt) {
    return null;
  }
  return {
    name: deriveAutomationIntentName(taskPrompt),
    prompt: taskPrompt,
    schedule: parsedSchedule.schedule,
    cadenceLabel: parsedSchedule.cadenceLabel,
    maxIterations: iterationLimit?.maxIterations ?? null,
    completionPolicy: completionPolicyFromStopWhen(stopClause?.stopWhen ?? ""),
    executionScope: executionScope?.executionScope ?? "thread",
  };
}

export function parseChatAutomationInvocation(
  invocation: string,
  options: { readonly nowIso?: string } = {},
): ChatAutomationIntent | null {
  return parseChatAutomationInvocationFromInline(normalizeInlineText(invocation), options);
}

// Parses unmarked composer text only when it looks like an instruction, not a question.
export function parsePlainChatAutomationInvocation(
  invocation: string,
  options: { readonly nowIso?: string } = {},
): ChatAutomationIntent | null {
  const normalizedInvocation = normalizeInlineText(invocation);
  if (!normalizedInvocation) {
    return null;
  }
  const politeInvocation = stripPlainAutomationPoliteRequestFromInline(normalizedInvocation);
  const candidate = politeInvocation ?? normalizedInvocation;
  if (!isLikelyPlainAutomationActionFromInline(candidate, politeInvocation !== null)) {
    return null;
  }
  const candidateIsQuestion =
    politeInvocation === null
      ? isLikelyAutomationQuestionFromInline(normalizedInvocation)
      : isLikelyAutomationQuestionFromInline(candidate);
  if (candidateIsQuestion) {
    return null;
  }
  return parseChatAutomationInvocationFromInline(candidate, options);
}

// Parses only explicit scheduled intents so regular automation questions keep going to the model.
export function parseChatAutomationIntent(
  value: string,
  options: { readonly nowIso?: string } = {},
): ChatAutomationIntent | null {
  const invocation = extractChatAutomationInvocation(value);
  if (invocation === null) {
    return null;
  }
  return parseChatAutomationInvocation(invocation, options);
}

export function shouldGenerateAutomationIntent(input: {
  readonly deterministicIntent: ChatAutomationIntent | null;
  readonly automationMessage: string;
}): boolean {
  const message = normalizeInlineText(input.automationMessage);
  if (!message) {
    return false;
  }
  if (!input.deterministicIntent) {
    return true;
  }
  const prompt = normalizeInlineText(input.deterministicIntent.prompt);
  return (
    prompt.length > 0 &&
    (prompt.length <= PROMPT_ENRICHMENT_MAX_LENGTH ||
      wordCount(prompt) <= PROMPT_ENRICHMENT_MAX_WORDS)
  );
}

function stripGeneratedPromptScaffolding(value: string): string {
  const withoutExecutionScope = extractExecutionScope(value)?.textWithoutExecutionScope ?? value;
  const withoutIterationLimit =
    extractIterationLimit(withoutExecutionScope)?.textWithoutIterationLimit ??
    withoutExecutionScope;
  const withoutSchedule = stripAutomationScaffold(withoutIterationLimit);
  const stopClause = extractStopClause(withoutSchedule);
  return normalizeInlineText(
    stopClause?.textWithoutStopClause
      ? stripAutomationScaffold(stopClause.textWithoutStopClause)
      : withoutSchedule,
  );
}

// Prefer the model's structured run cap, but recover old/generated prompt scaffolding too.
function maxIterationsFromGeneratedIntent(
  generatedIntent: ServerGenerateAutomationIntentResult,
): number | null {
  return (
    generatedIntent.maxIterations ??
    (generatedIntent.taskPrompt
      ? (extractIterationLimit(generatedIntent.taskPrompt)?.maxIterations ?? null)
      : null)
  );
}

function generatedAutomationPromptEnrichment(
  generatedIntent: ServerGenerateAutomationIntentResult | null,
): Pick<ChatAutomationIntent, "name" | "prompt" | "maxIterations"> | null {
  if (
    generatedIntent?.isAutomation !== true ||
    generatedIntent.taskPrompt === null ||
    generatedIntent.confidence < GENERATED_INTENT_CONFIDENCE_THRESHOLD
  ) {
    return null;
  }
  const prompt = stripGeneratedPromptScaffolding(generatedIntent.taskPrompt);
  if (!prompt) {
    return null;
  }
  return {
    name: generatedIntent.name ?? deriveAutomationIntentName(prompt),
    prompt,
    maxIterations: maxIterationsFromGeneratedIntent(generatedIntent),
  };
}

function generatedAutomationIntentToChatIntent(
  generatedIntent: ServerGenerateAutomationIntentResult | null,
  executionScope: ChatAutomationExecutionScope,
): ChatAutomationIntent | null {
  if (generatedIntent?.isAutomation !== true || generatedIntent.taskPrompt === null) {
    return null;
  }

  if (
    generatedIntent.confidence < GENERATED_INTENT_CONFIDENCE_THRESHOLD &&
    !generatedIntent.needsConfirmation
  ) {
    return null;
  }

  const schedule = generatedIntent.schedule ?? { type: "manual" as const };
  const prompt = stripGeneratedPromptScaffolding(generatedIntent.taskPrompt);
  if (!prompt) {
    return null;
  }
  const resolvedExecutionScope = executionScopeForGeneratedMode(
    generatedIntent.mode,
    executionScope,
  );
  return {
    name: generatedIntent.name ?? deriveAutomationIntentName(prompt),
    prompt,
    schedule,
    cadenceLabel: formatAutomationIntentCadence(schedule),
    maxIterations: maxIterationsFromGeneratedIntent(generatedIntent),
    completionPolicy: generatedIntent.completionPolicy ?? { type: "none" },
    executionScope: resolvedExecutionScope,
  };
}

// Generated mode can recover out-of-thread phrasing the deterministic regexes do not know.
function executionScopeForGeneratedMode(
  mode: AutomationMode | null,
  fallback: ChatAutomationExecutionScope,
): ChatAutomationExecutionScope {
  if (mode === null) {
    return fallback;
  }
  // Only heartbeat runs inside the thread the user is looking at; the other modes open a
  // thread of their own, which is the same execution scope choice standalone always had.
  if (automationRequiresTargetThread(mode)) {
    return "thread";
  }
  return fallback === "worktree" ? "worktree" : "standalone";
}

// Outside the current thread, keep the generator's choice between one reused thread
// (dedicated) and a fresh thread per run (standalone) instead of flattening both.
function modeForExecutionScope(input: {
  readonly executionScope: ChatAutomationExecutionScope;
  readonly defaultMode: AutomationMode;
  readonly generatedMode: AutomationMode | null;
}): AutomationMode {
  if (input.executionScope === "thread") {
    return input.defaultMode;
  }
  return input.generatedMode === "dedicated" ? "dedicated" : "standalone";
}

export function resolveChatAutomationIntent(input: {
  readonly deterministicIntent: ChatAutomationIntent | null;
  readonly generatedIntent: ServerGenerateAutomationIntentResult | null;
  readonly defaultMode: AutomationMode;
  readonly executionScope: ChatAutomationExecutionScope;
}): ResolvedChatAutomationIntent | null {
  if (input.deterministicIntent) {
    const resolvedExecutionScope =
      input.deterministicIntent.executionScope === "thread"
        ? executionScopeForGeneratedMode(input.generatedIntent?.mode ?? null, input.executionScope)
        : input.deterministicIntent.executionScope;
    // A stop clause no longer forces heartbeat: completion policies apply to both modes,
    // so the requested execution scope is honoured as asked.
    const mode = modeForExecutionScope({
      executionScope: resolvedExecutionScope,
      defaultMode: input.defaultMode,
      generatedMode: input.generatedIntent?.mode ?? null,
    });
    const enrichment = generatedAutomationPromptEnrichment(input.generatedIntent);
    const enrichmentNeedsConfirmation =
      enrichment !== null && (input.generatedIntent?.needsConfirmation ?? false);
    const deterministicIntent =
      resolvedExecutionScope === input.deterministicIntent.executionScope
        ? input.deterministicIntent
        : { ...input.deterministicIntent, executionScope: resolvedExecutionScope };
    const intent = enrichment
      ? {
          ...deterministicIntent,
          name: enrichment.name,
          prompt: enrichment.prompt,
          maxIterations: enrichment.maxIterations ?? deterministicIntent.maxIterations,
        }
      : deterministicIntent;
    return {
      intent,
      mode,
      source: "deterministic",
      requiresReview:
        // Any LLM-influenced draft requires human review before creating: when the prompt
        // is terse the generator rewrites name/prompt/maxIterations even though the schedule
        // parsed deterministically (enrichment !== null), so the confirmation must not be
        // skipped. Purely local parses keep their finer gating, including the deliberate
        // bounded-fast-loop auto-submit (which skips generation, so enrichment stays null).
        enrichment !== null || resolvedExecutionScope !== "thread",
      generatedConfidence: enrichment ? (input.generatedIntent?.confidence ?? null) : null,
      generatedNeedsConfirmation: enrichmentNeedsConfirmation,
      reason: enrichmentNeedsConfirmation ? (input.generatedIntent?.reason ?? null) : null,
    };
  }

  const generatedIntent = generatedAutomationIntentToChatIntent(
    input.generatedIntent,
    input.executionScope,
  );
  if (!generatedIntent) {
    return null;
  }

  const generatedSchedule = input.generatedIntent?.schedule;
  const fastRecurringInterval =
    generatedSchedule?.type === "interval" && generatedSchedule.everySeconds < 60;

  const mode = modeForExecutionScope({
    executionScope: generatedIntent.executionScope,
    defaultMode: input.defaultMode,
    generatedMode: input.generatedIntent?.mode ?? null,
  });
  return {
    intent: generatedIntent,
    mode,
    source: "generated",
    // Generated (LLM-interpreted) intents always require a human confirmation step: a
    // misread message must never silently create a recurring background automation, no
    // matter how confident the model is. Deterministic explicit intents keep their
    // finer-grained gating above, including the intentional bounded-fast-loop
    // auto-submit, which never reaches this branch because generation is skipped for it
    // in resolveComposerAutomationRequest.
    requiresReview: true,
    generatedConfidence: input.generatedIntent?.confidence ?? null,
    generatedNeedsConfirmation:
      (input.generatedIntent?.needsConfirmation ?? false) || fastRecurringInterval,
    reason: input.generatedIntent?.reason ?? null,
  };
}
