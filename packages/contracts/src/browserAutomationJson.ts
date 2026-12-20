import { Schema } from "effect";

import { utf8ByteLength } from "./browserAutomationBounds";

export const browserJsonDepth = (value: unknown, depth = 0): number => {
  if (value === null || typeof value !== "object") return depth;
  if (depth > 20) return depth;
  let maximum = depth;
  if (Array.isArray(value)) {
    for (let index = 0; index < value.length; index += 1) {
      const childDepth = browserJsonDepth(value[index], depth + 1);
      if (childDepth > maximum) {
        maximum = childDepth;
        if (maximum > 20) return maximum;
      }
    }
    return maximum;
  }
  const record = value as Record<string, unknown>;
  for (const key in record) {
    if (!Object.hasOwn(record, key)) continue;
    const childDepth = browserJsonDepth(record[key], depth + 1);
    if (childDepth > maximum) {
      maximum = childDepth;
      if (maximum > 20) return maximum;
    }
  }
  return maximum;
};

export const browserJsonBytes = (value: unknown): number => {
  try {
    return utf8ByteLength(JSON.stringify(value));
  } catch {
    return Number.POSITIVE_INFINITY;
  }
};

export const BrowserBoundedJson = Schema.Json.check(
  Schema.makeFilter(
    (value: Schema.Json) => browserJsonDepth(value) <= 20 && browserJsonBytes(value) <= 262_144,
  ),
);

export const BrowserBoundedJsonObject = BrowserBoundedJson.check(
  Schema.makeFilter(
    (value: Schema.Json) => value !== null && typeof value === "object" && !Array.isArray(value),
  ),
);

export type BrowserBoundedJson = typeof BrowserBoundedJson.Type;
export type BrowserBoundedJsonObject = typeof BrowserBoundedJsonObject.Type;
