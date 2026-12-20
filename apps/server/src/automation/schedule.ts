import { createHash } from "node:crypto";

import type { AutomationId, AutomationSchedule } from "@qooqi/contracts";

const MINUTE_MS = 60 * 1000;
const DAY_MS = 24 * 60 * MINUTE_MS;
const MAX_CRON_SEARCH_DAYS = 366;
const TIMEZONE_FORMATTER_CACHE_LIMIT = 64;
const CRON_EXPRESSION_CACHE_LIMIT = 256;

const timezoneFormatterCache = new Map<string, Intl.DateTimeFormat>();

function isUtcTimezone(timezone: string): boolean {
  return (
    timezone === "UTC" || timezone === "Etc/UTC" || timezone === "GMT" || timezone === "Etc/GMT"
  );
}

export interface AutomationScheduleJitterContext {
  readonly installSalt: string;
  readonly automationId: AutomationId;
}

function scheduleUsesJitter(schedule: AutomationSchedule): boolean {
  return (
    schedule.type === "daily" ||
    schedule.type === "weekdays" ||
    schedule.type === "weekly" ||
    schedule.type === "cron"
  );
}

export function deterministicAutomationJitterSeconds(input: {
  readonly installSalt: string;
  readonly automationId: AutomationId;
}): number {
  const digest = createHash("sha256")
    .update(`${input.installSalt}:${input.automationId}`, "utf8")
    .digest();
  let remainder = 0;
  for (const byte of digest) {
    remainder = (remainder * 256 + byte) % 120;
  }
  return remainder;
}

function scheduleJitterMilliseconds(
  schedule: AutomationSchedule,
  context: AutomationScheduleJitterContext | undefined,
): number {
  if (!context || !scheduleUsesJitter(schedule)) {
    return 0;
  }
  return deterministicAutomationJitterSeconds(context) * 1_000;
}

function applyScheduleJitter(occurrence: string | null, jitterMilliseconds: number): string | null {
  return occurrence === null
    ? null
    : new Date(Date.parse(occurrence) + jitterMilliseconds).toISOString();
}

function parseTimeOfDay(value: string) {
  const [hoursRaw = "0", minutesRaw = "0"] = value.split(":");
  return {
    hours: Number.parseInt(hoursRaw, 10),
    minutes: Number.parseInt(minutesRaw, 10),
  };
}

function requireValidDate(value: string, label: string): Date {
  const date = new Date(value);
  if (Number.isNaN(date.getTime())) {
    throw new Error(`Invalid automation schedule ${label}: ${value}`);
  }
  return date;
}

function timezoneFormatter(timezone: string): Intl.DateTimeFormat {
  const cached = timezoneFormatterCache.get(timezone);
  if (cached) {
    return cached;
  }
  let formatter: Intl.DateTimeFormat;
  try {
    formatter = new Intl.DateTimeFormat("en-US", {
      timeZone: timezone,
      year: "numeric",
      month: "2-digit",
      day: "2-digit",
      hour: "2-digit",
      minute: "2-digit",
      second: "2-digit",
      hourCycle: "h23",
    });
    formatter.format(new Date());
  } catch {
    throw new Error(`Invalid automation schedule timezone: ${timezone}`);
  }
  if (timezoneFormatterCache.size >= TIMEZONE_FORMATTER_CACHE_LIMIT) {
    const oldestKey = timezoneFormatterCache.keys().next().value;
    if (oldestKey) {
      timezoneFormatterCache.delete(oldestKey);
    }
  }
  timezoneFormatterCache.set(timezone, formatter);
  return formatter;
}

function assertValidTimezone(timezone: string): void {
  if (isUtcTimezone(timezone)) {
    return;
  }
  timezoneFormatter(timezone);
}

function localPartsFor(date: Date, timezone: string) {
  if (isUtcTimezone(timezone)) {
    return {
      year: date.getUTCFullYear(),
      month: date.getUTCMonth() + 1,
      day: date.getUTCDate(),
      hour: date.getUTCHours(),
      minute: date.getUTCMinutes(),
      second: date.getUTCSeconds(),
    };
  }
  const parts = timezoneFormatter(timezone).formatToParts(date);
  let year = 0;
  let month = 0;
  let day = 0;
  let hour = 0;
  let minute = 0;
  let second = 0;
  for (let i = 0; i < parts.length; i += 1) {
    const part = parts[i]!;
    switch (part.type) {
      case "year":
        year = Number.parseInt(part.value, 10);
        break;
      case "month":
        month = Number.parseInt(part.value, 10);
        break;
      case "day":
        day = Number.parseInt(part.value, 10);
        break;
      case "hour":
        hour = Number.parseInt(part.value, 10);
        break;
      case "minute":
        minute = Number.parseInt(part.value, 10);
        break;
      case "second":
        second = Number.parseInt(part.value, 10);
        break;
    }
  }
  return { year, month, day, hour, minute, second };
}

function timezoneOffsetMs(date: Date, timezone: string): number {
  const parts = localPartsFor(date, timezone);
  const asUtc = Date.UTC(
    parts.year,
    parts.month - 1,
    parts.day,
    parts.hour,
    parts.minute,
    parts.second,
  );
  return asUtc - date.getTime();
}

// Resolve a local wall-clock slot in an IANA timezone to UTC. We verify the round-trip
// so DST gaps are skipped instead of scheduling at a surprising nearby instant.
function zonedWallClockToUtcParts(input: {
  readonly timezone: string;
  readonly year: number;
  readonly month: number;
  readonly day: number;
  readonly hours: number;
  readonly minutes: number;
}): Date | null {
  const naiveUtcMs = Date.UTC(
    input.year,
    input.month - 1,
    input.day,
    input.hours,
    input.minutes,
    0,
    0,
  );
  if (isUtcTimezone(input.timezone)) {
    return new Date(naiveUtcMs);
  }
  const firstPass = new Date(naiveUtcMs - timezoneOffsetMs(new Date(naiveUtcMs), input.timezone));
  const secondPass = new Date(naiveUtcMs - timezoneOffsetMs(firstPass, input.timezone));
  const roundTrip = localPartsFor(secondPass, input.timezone);
  return roundTrip.year === input.year &&
    roundTrip.month === input.month &&
    roundTrip.day === input.day &&
    roundTrip.hour === input.hours &&
    roundTrip.minute === input.minutes
    ? secondPass
    : null;
}

function zonedWallClockToUtc(input: {
  readonly timezone: string;
  readonly year: number;
  readonly month: number;
  readonly day: number;
  readonly timeOfDay: string;
}): Date | null {
  const { hours, minutes } = parseTimeOfDay(input.timeOfDay);
  return zonedWallClockToUtcParts({
    timezone: input.timezone,
    year: input.year,
    month: input.month,
    day: input.day,
    hours,
    minutes,
  });
}

function addLocalDays(
  parts: { readonly year: number; readonly month: number; readonly day: number },
  days: number,
) {
  const utc = new Date(Date.UTC(parts.year, parts.month - 1, parts.day + days, 12, 0, 0, 0));
  return {
    year: utc.getUTCFullYear(),
    month: utc.getUTCMonth() + 1,
    day: utc.getUTCDate(),
  };
}

function dayOfWeekForLocalDate(input: {
  readonly year: number;
  readonly month: number;
  readonly day: number;
}) {
  return new Date(Date.UTC(input.year, input.month - 1, input.day, 12, 0, 0, 0)).getUTCDay();
}

function computeNextZonedWallClockRunAt(
  schedule: Extract<AutomationSchedule, { type: "daily" | "weekdays" | "weekly" }>,
  from: Date,
): string | null {
  const timezone = schedule.timezone;
  if (!timezone) {
    const { hours, minutes } = parseTimeOfDay(schedule.timeOfDay);
    const candidate = new Date(from);
    candidate.setUTCSeconds(0, 0);
    candidate.setUTCHours(hours, minutes, 0, 0);

    if (schedule.type === "daily") {
      if (candidate.getTime() <= from.getTime()) {
        candidate.setTime(candidate.getTime() + DAY_MS);
      }
      return candidate.toISOString();
    }

    if (schedule.type === "weekdays") {
      // Advance day-by-day until the slot is in the future and lands on a weekday (Mon-Fri).
      while (
        candidate.getTime() <= from.getTime() ||
        candidate.getUTCDay() === 0 ||
        candidate.getUTCDay() === 6
      ) {
        candidate.setTime(candidate.getTime() + DAY_MS);
      }
      return candidate.toISOString();
    }

    const daysUntilTarget = (schedule.dayOfWeek - candidate.getUTCDay() + 7) % 7;
    candidate.setTime(candidate.getTime() + daysUntilTarget * DAY_MS);
    if (candidate.getTime() <= from.getTime()) {
      candidate.setTime(candidate.getTime() + 7 * DAY_MS);
    }
    return candidate.toISOString();
  }

  const localStart = localPartsFor(from, timezone);
  for (let offset = 0; offset <= 370; offset += 1) {
    const localDate = addLocalDays(localStart, offset);
    const localDow = dayOfWeekForLocalDate(localDate);
    if (schedule.type === "weekdays" && (localDow === 0 || localDow === 6)) {
      continue;
    }
    if (schedule.type === "weekly" && localDow !== schedule.dayOfWeek) {
      continue;
    }
    const candidate = zonedWallClockToUtc({
      timezone,
      ...localDate,
      timeOfDay: schedule.timeOfDay,
    });
    if (candidate && candidate.getTime() > from.getTime()) {
      return candidate.toISOString();
    }
  }
  return null;
}

interface CronField {
  readonly values: ReadonlySet<number>;
  readonly isWildcard: boolean;
}

function sortedCronValues(field: CronField): readonly number[] {
  return Array.from(field.values).toSorted((left, right) => left - right);
}

function parseCronInteger(
  raw: string | undefined,
  name: string,
  errorReason: "bad step" | "out of range",
): number {
  if (!raw || !/^\d+$/.test(raw)) {
    throw new Error(`Invalid cron ${name}: ${errorReason}`);
  }
  return Number(raw);
}

const CRON_DAY_OF_WEEK_NAMES = new Map([
  ["sun", 0],
  ["mon", 1],
  ["tue", 2],
  ["wed", 3],
  ["thu", 4],
  ["fri", 5],
  ["sat", 6],
]);

function parseCronDayOfWeekValue(
  raw: string | undefined,
  name: string,
  errorReason: "bad step" | "out of range",
): number {
  const namedValue = raw ? CRON_DAY_OF_WEEK_NAMES.get(raw.toLowerCase()) : undefined;
  if (namedValue !== undefined) {
    return namedValue;
  }
  return parseCronInteger(raw, name, errorReason);
}

function normalizeCronDayOfWeekValue(value: number): number {
  return value === 7 ? 0 : value;
}

function parseCronField(
  raw: string,
  min: number,
  max: number,
  name: string,
  parseValue = parseCronInteger,
  normalizeValue = (value: number) => value,
): CronField {
  const values = new Set<number>();
  let isWildcard = false;
  for (const token of raw.split(",")) {
    const part = token.trim();
    if (!part) {
      throw new Error(`Invalid cron ${name}: empty token`);
    }
    const stepParts = part.split("/");
    if (stepParts.length > 2) {
      throw new Error(`Invalid cron ${name}: bad step`);
    }
    const [rangePart = "", stepPart] = stepParts;
    const step = stepPart === undefined ? 1 : parseCronInteger(stepPart, name, "bad step");
    if (!Number.isInteger(step) || step <= 0) {
      throw new Error(`Invalid cron ${name}: bad step`);
    }
    // Only a literal `*` is unrestricted for DOM/DOW cron semantics; `*/2` is still a filter.
    if (rangePart === "*" && stepPart === undefined) {
      isWildcard = true;
    }
    const rangeParts = rangePart === "*" ? [String(min), String(max)] : rangePart.split("-");
    if (rangeParts.length > 2) {
      throw new Error(`Invalid cron ${name}: out of range`);
    }
    const [startRaw, endRaw] = rangeParts;
    const start = parseValue(startRaw, name, "out of range");
    const end = parseValue(endRaw ?? startRaw, name, "out of range");
    if (
      !Number.isInteger(start) ||
      !Number.isInteger(end) ||
      start < min ||
      end > max ||
      start > end
    ) {
      throw new Error(`Invalid cron ${name}: out of range`);
    }
    for (let value = start; value <= end; value += step) {
      values.add(normalizeValue(value));
    }
  }
  return { values, isWildcard };
}

interface ParsedCronExpression {
  readonly minute: CronField;
  readonly hour: CronField;
  readonly dayOfMonth: CronField;
  readonly month: CronField;
  readonly dayOfWeek: CronField;
  readonly sortedHours: readonly number[];
  readonly sortedMinutes: readonly number[];
}

const cronExpressionCache = new Map<string, ParsedCronExpression>();

function parseCronExpression(expression: string): ParsedCronExpression {
  const normalized = expression.trim();
  const cached = cronExpressionCache.get(normalized);
  if (cached) {
    return cached;
  }
  const fields = normalized.split(/\s+/);
  if (fields.length !== 5) {
    throw new Error("Cron schedules must use a constrained 5-field expression.");
  }
  const minute = parseCronField(fields[0] ?? "", 0, 59, "minute");
  const hour = parseCronField(fields[1] ?? "", 0, 23, "hour");
  const dayOfMonth = parseCronField(fields[2] ?? "", 1, 31, "day-of-month");
  const month = parseCronField(fields[3] ?? "", 1, 12, "month");
  const dayOfWeek = parseCronField(
    fields[4] ?? "",
    0,
    7,
    "day-of-week",
    parseCronDayOfWeekValue,
    normalizeCronDayOfWeekValue,
  );
  const parsed: ParsedCronExpression = {
    minute,
    hour,
    dayOfMonth,
    month,
    dayOfWeek,
    sortedHours: sortedCronValues(hour),
    sortedMinutes: sortedCronValues(minute),
  };
  if (cronExpressionCache.size >= CRON_EXPRESSION_CACHE_LIMIT) {
    const oldestKey = cronExpressionCache.keys().next().value;
    if (oldestKey !== undefined) {
      cronExpressionCache.delete(oldestKey);
    }
  }
  cronExpressionCache.set(normalized, parsed);
  return parsed;
}

function cronDayMatches(cron: ParsedCronExpression, day: number, dayOfWeek: number): boolean {
  const dayOfMonthMatches = cron.dayOfMonth.values.has(day);
  const dayOfWeekMatches = cron.dayOfWeek.values.has(dayOfWeek);
  if (cron.dayOfMonth.isWildcard || cron.dayOfWeek.isWildcard) {
    return dayOfMonthMatches && dayOfWeekMatches;
  }
  return dayOfMonthMatches || dayOfWeekMatches;
}

function computeNextCronRunAt(
  schedule: Extract<AutomationSchedule, { type: "cron" }>,
  from: Date,
): string | null {
  assertValidTimezone(schedule.timezone);
  const cron = parseCronExpression(schedule.expression);
  const localStart = localPartsFor(from, schedule.timezone);
  const hours = cron.sortedHours;
  const minutes = cron.sortedMinutes;
  const fromMs = from.getTime();
  const baseMiddayUtcMs = Date.UTC(
    localStart.year,
    localStart.month - 1,
    localStart.day,
    12,
    0,
    0,
    0,
  );
  const cursorDate = new Date(baseMiddayUtcMs);
  const startDow = cursorDate.getUTCDay();

  // Search by local calendar slots instead of UTC minutes. Sparse cron expressions can be
  // months away, so minute-by-minute timezone formatting would block validation for seconds.
  for (let dayOffset = 0; dayOffset <= MAX_CRON_SEARCH_DAYS; dayOffset += 1) {
    cursorDate.setTime(baseMiddayUtcMs + dayOffset * DAY_MS);
    const year = cursorDate.getUTCFullYear();
    const month = cursorDate.getUTCMonth() + 1;
    if (!cron.month.values.has(month)) {
      // Jump directly to the 1st of the next calendar month instead of scanning every day.
      const nextMonthUtcMs = Date.UTC(year, month, 1, 12, 0, 0, 0);
      dayOffset = Math.round((nextMonthUtcMs - baseMiddayUtcMs) / DAY_MS) - 1;
      continue;
    }
    const day = cursorDate.getUTCDate();
    const dayOfWeek = (startDow + dayOffset) % 7;
    if (!cronDayMatches(cron, day, dayOfWeek)) {
      continue;
    }

    for (let h = 0; h < hours.length; h += 1) {
      const hour = hours[h]!;
      if (dayOffset === 0 && hour < localStart.hour) {
        continue;
      }
      for (let m = 0; m < minutes.length; m += 1) {
        const minute = minutes[m]!;
        if (dayOffset === 0 && hour === localStart.hour && minute <= localStart.minute) {
          continue;
        }
        const candidate = zonedWallClockToUtcParts({
          timezone: schedule.timezone,
          year,
          month,
          day,
          hours: hour,
          minutes: minute,
        });
        if (candidate && candidate.getTime() > fromMs) {
          return candidate.toISOString();
        }
      }
    }
  }
  return null;
}

export function computeNextAutomationRunAt(
  schedule: AutomationSchedule,
  fromIso: string,
  jitterContext?: AutomationScheduleJitterContext,
): string | null {
  if (schedule.type === "manual" || schedule.type === "project-event") {
    return null;
  }

  const from = requireValidDate(fromIso, "timestamp");

  if (schedule.type === "once") {
    const runAt = requireValidDate(schedule.runAt, "runAt");
    return runAt.getTime() > from.getTime() ? runAt.toISOString() : null;
  }

  if (schedule.type === "interval") {
    return new Date(from.getTime() + schedule.everySeconds * 1000).toISOString();
  }

  // Search on the original schedule phase, not from the previously jittered
  // occurrence. Otherwise an offset longer than a dense cron cadence advances
  // the base cursor into the following slot and silently skips executions.
  const jitterMilliseconds = scheduleJitterMilliseconds(schedule, jitterContext);
  const baseFrom = new Date(from.getTime() - jitterMilliseconds);
  if (schedule.type === "cron") {
    return applyScheduleJitter(computeNextCronRunAt(schedule, baseFrom), jitterMilliseconds);
  }

  return applyScheduleJitter(
    computeNextZonedWallClockRunAt(schedule, baseFrom),
    jitterMilliseconds,
  );
}

/**
 * Compute the next run that is strictly after `notBeforeIso`, coalescing any missed
 * occurrences after downtime into a single future slot instead of replaying every one.
 * For interval schedules this fast-forwards past all elapsed intervals; daily/weekly
 * schedules are naturally coalesced because they resolve to the next wall-clock slot.
 */
export function computeNextAutomationRunAtAfter(
  schedule: AutomationSchedule,
  fromIso: string,
  notBeforeIso: string,
  jitterContext?: AutomationScheduleJitterContext,
): string | null {
  if (schedule.type === "manual" || schedule.type === "project-event") {
    return null;
  }

  if (schedule.type === "once") {
    return null;
  }

  if (schedule.type === "interval") {
    const from = requireValidDate(fromIso, "timestamp");
    const notBefore = Date.parse(notBeforeIso);
    const floor = Number.isFinite(notBefore) ? notBefore : from.getTime();
    const stepMs = schedule.everySeconds * 1000;
    let next = from.getTime() + stepMs;
    if (next <= floor) {
      // Jump straight to the first slot after the floor rather than looping per interval.
      const missed = Math.ceil((floor - next + 1) / stepMs);
      next += missed * stepMs;
    }
    return new Date(next).toISOString();
  }

  return computeNextAutomationRunAt(schedule, notBeforeIso, jitterContext);
}

/**
 * Estimate the spacing between the next two occurrences from a fixed point. This is used
 * for policy validation, not for dispatch, so one-shot/manual schedules return null.
 */
export function computeAutomationScheduleSpacingSeconds(
  schedule: AutomationSchedule,
  fromIso: string,
): number | null {
  if (schedule.type === "manual" || schedule.type === "once" || schedule.type === "project-event") {
    return null;
  }
  const first = computeNextAutomationRunAt(schedule, fromIso);
  if (first === null) {
    return null;
  }
  const second = computeNextAutomationRunAtAfter(schedule, first, first);
  if (second === null) {
    return null;
  }
  const spacingMs = Date.parse(second) - Date.parse(first);
  return Number.isFinite(spacingMs) && spacingMs > 0 ? spacingMs / 1000 : null;
}
