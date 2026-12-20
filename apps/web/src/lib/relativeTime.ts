// FILE: relativeTime.ts
// Purpose: Compact relative-time labels ("now", "5m", "3h", "2d", "1w", "5mo") for thread and
//          pull request lists, plus the snooze countdown label.
// Layer: Web UI utility
import { getFormatLocale, i18n, t } from "~/i18n";

// Reuse Intl formatters per locale: constructing Intl.NumberFormat / Intl.RelativeTimeFormat
// repeatedly for every sidebar thread row is measurably expensive during initial render.
// Bounded LRU cap avoids unbounded ICU object retention across dynamic locale strings.
export const MAX_RELATIVE_TIME_FORMAT_CACHE_ENTRIES = 32;
const numberFormatCache = new Map<string, Intl.NumberFormat>();
const relativeTimeFormatCache = new Map<string, Intl.RelativeTimeFormat>();

function getNumberFormat(locale: string | undefined): Intl.NumberFormat {
  const key = locale ?? "";
  const cached = numberFormatCache.get(key);
  if (cached) {
    numberFormatCache.delete(key);
    numberFormatCache.set(key, cached);
    return cached;
  }
  const formatter = new Intl.NumberFormat(locale);
  if (numberFormatCache.size >= MAX_RELATIVE_TIME_FORMAT_CACHE_ENTRIES) {
    const oldest = numberFormatCache.keys().next().value;
    if (oldest !== undefined) {
      numberFormatCache.delete(oldest);
    }
  }
  numberFormatCache.set(key, formatter);
  return formatter;
}

function getRelativeTimeFormat(locale: string): Intl.RelativeTimeFormat {
  const cached = relativeTimeFormatCache.get(locale);
  if (cached) {
    relativeTimeFormatCache.delete(locale);
    relativeTimeFormatCache.set(locale, cached);
    return cached;
  }
  const formatter = new Intl.RelativeTimeFormat(locale, {
    style: "short",
    numeric: "auto",
  });
  if (relativeTimeFormatCache.size >= MAX_RELATIVE_TIME_FORMAT_CACHE_ENTRIES) {
    const oldest = relativeTimeFormatCache.keys().next().value;
    if (oldest !== undefined) {
      relativeTimeFormatCache.delete(oldest);
    }
  }
  relativeTimeFormatCache.set(locale, formatter);
  return formatter;
}

export function formatRelativeTime(
  iso: string,
  nowMs = Date.now(),
  locale = getFormatLocale(),
): string {
  const diff = Math.max(0, nowMs - Date.parse(iso));
  const minutes = Math.floor(diff / 60_000);
  if (minutes < 1) return t("chat:relativeTime_now");
  if (minutes < 60) return relativeAmount(minutes, "minute", "m", locale);
  const hours = Math.floor(minutes / 60);
  if (hours < 24) return relativeAmount(hours, "hour", "h", locale);
  const days = Math.floor(hours / 24);
  if (days < 7) return relativeAmount(days, "day", "d", locale);
  if (days < 30) return relativeAmount(Math.floor(days / 7), "week", "w", locale);
  if (days < 365) return relativeAmount(Math.floor(days / 30), "month", "mo", locale);
  return relativeAmount(Math.floor(days / 365), "year", "y", locale);
}

/** A complete phrase for surfaces that previously appended "ago" to compact English time. */
export function formatRelativeTimeAgo(
  iso: string,
  nowMs = Date.now(),
  locale = getFormatLocale(),
  translate: typeof t = t,
): string {
  if (Math.max(0, nowMs - Date.parse(iso)) < 60_000) return translate("git:justNow");
  const relative = formatRelativeTime(iso, nowMs, locale);
  return i18n.language === "en" ? translate("common:ago2", { value0: relative }) : relative;
}

function relativeAmount(
  amount: number,
  unit: Intl.RelativeTimeFormatUnit,
  englishSuffix: string,
  locale: string | undefined,
): string {
  // Keep the established compact English list labels; Spanish uses its native relative phrases.
  return i18n.language === "en"
    ? `${getNumberFormat(locale).format(amount)}${englishSuffix}`
    : getRelativeTimeFormat(locale ?? i18n.language).format(-amount, unit);
}

/** Countdown label for a snoozed thread ("28 min left", "1 hr 28 min left", "2 days 1 hr left"). */
export function formatSnoozeRemainingTime(
  snoozedUntil: string,
  nowMs: number,
  locale = getFormatLocale(),
): string {
  const remainingMs = Date.parse(snoozedUntil) - nowMs;
  if (!(remainingMs > 0)) return t("common:returning");
  const totalMinutes = Math.floor(remainingMs / 60_000);
  if (totalMinutes < 1) return t("common:lessThanAMinuteLeft");
  const days = Math.floor(totalMinutes / 1_440);
  const hours = Math.floor((totalMinutes % 1_440) / 60);
  const minutes = totalMinutes % 60;
  const numberFormat = getNumberFormat(locale);
  const parts =
    days > 0
      ? [
          t(days === 1 ? "common:day" : "common:days", {
            amount: numberFormat.format(days),
            count: days,
          }),
          hours > 0 ? t("common:hr", { amount: numberFormat.format(hours) }) : null,
        ]
      : [
          hours > 0 ? t("common:hr", { amount: numberFormat.format(hours) }) : null,
          minutes > 0 ? t("common:min", { amount: numberFormat.format(minutes) }) : null,
        ];
  return t("common:left2", { duration: parts.filter((part) => part !== null).join(" ") });
}
