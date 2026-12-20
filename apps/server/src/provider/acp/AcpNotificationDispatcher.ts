const MAX_ESTIMATE_DEPTH = 128;

function estimateJsonStringBytes(value: string, remainingBudget: number): number {
  const length = value.length;
  // Opening and closing quotes plus at least 1 UTF-8 byte per code unit.
  if (length + 2 > remainingBudget) {
    return remainingBudget + 1;
  }
  const checkBudget = length * 6 + 2 > remainingBudget;
  let bytes = length + 2;
  for (let index = 0; index < length; index += 1) {
    const code = value.charCodeAt(index);
    if (code >= 0x20 && code <= 0x7e) {
      if (code === 0x22 || code === 0x5c) {
        bytes += 1;
      } else {
        continue;
      }
    } else if (code < 0x20) {
      bytes +=
        code === 0x08 || code === 0x09 || code === 0x0a || code === 0x0c || code === 0x0d ? 1 : 5;
    } else if (code < 0x800) {
      bytes += 1;
    } else if (code >= 0xd800 && code <= 0xdbff) {
      if (index + 1 < length) {
        const next = value.charCodeAt(index + 1);
        if (next >= 0xdc00 && next <= 0xdfff) {
          bytes += 2;
          index += 1;
        } else {
          // Unpaired high surrogate serializes as \udxxx (6 ASCII bytes).
          bytes += 5;
        }
      } else {
        bytes += 5;
      }
    } else if (code >= 0xdc00 && code <= 0xdfff) {
      // Unpaired low surrogate serializes as \udxxx (6 ASCII bytes).
      bytes += 5;
    } else {
      bytes += 2;
    }
    if (checkBudget && bytes > remainingBudget) {
      return remainingBudget + 1;
    }
  }
  return bytes;
}

function estimateJsonNumberBytes(value: number): number {
  if (!Number.isFinite(value)) {
    return 4; // "null"
  }
  if (value === 0) {
    return 1;
  }
  if (Number.isInteger(value) && value > -1e15 && value < 1e15) {
    let abs = value < 0 ? -value : value;
    let digits = value < 0 ? 1 : 0;
    while (abs >= 1) {
      digits += 1;
      abs = Math.floor(abs / 10);
    }
    return digits;
  }
  return String(value).length;
}

/**
 * Estimates the UTF-8 byte size of a JSON-serializable notification payload
 * without allocating a serialized string, short-circuiting as soon as the
 * running total exceeds `maxBytes`.
 */
export function estimateAcpNotificationBytes(value: unknown, maxBytes: number): number {
  const limit = Math.max(0, maxBytes);
  let total = 0;

  const visit = (current: unknown, depth: number): boolean => {
    if (total > limit) {
      return false;
    }
    if (current === null) {
      total += 4;
      return total <= limit;
    }
    const kind = typeof current;
    if (kind === "string") {
      const remaining = limit - total;
      const stringBytes = estimateJsonStringBytes(current as string, remaining);
      total += stringBytes;
      return total <= limit;
    }
    if (kind === "number") {
      total += estimateJsonNumberBytes(current as number);
      return total <= limit;
    }
    if (kind === "boolean") {
      total += current ? 4 : 5;
      return total <= limit;
    }
    if (kind !== "object") {
      return total <= limit;
    }
    if (depth >= MAX_ESTIMATE_DEPTH) {
      total = limit + 1;
      return false;
    }
    const candidate = current as { readonly toJSON?: unknown };
    if (typeof candidate.toJSON === "function") {
      return visit((candidate.toJSON as () => unknown).call(current), depth + 1);
    }
    if (Array.isArray(current)) {
      total += 2; // []
      if (total > limit) {
        return false;
      }
      for (let index = 0; index < current.length; index += 1) {
        if (index > 0) {
          total += 1; // ,
          if (total > limit) {
            return false;
          }
        }
        const entry = current[index];
        if (entry === undefined || typeof entry === "function" || typeof entry === "symbol") {
          total += 4; // null
          if (total > limit) {
            return false;
          }
        } else if (!visit(entry, depth + 1)) {
          return false;
        }
      }
      return total <= limit;
    }
    total += 2; // {}
    if (total > limit) {
      return false;
    }
    const record = current as Record<string, unknown>;
    let wroteField = false;
    for (const key in record) {
      if (!Object.prototype.hasOwnProperty.call(record, key)) {
        continue;
      }
      const entry = record[key];
      if (entry === undefined || typeof entry === "function" || typeof entry === "symbol") {
        continue;
      }
      if (wroteField) {
        total += 1; // ,
        if (total > limit) {
          return false;
        }
      }
      wroteField = true;
      const keyBytes = estimateJsonStringBytes(key, limit - total);
      total += keyBytes + 1; // key + ":"
      if (total > limit) {
        return false;
      }
      if (!visit(entry, depth + 1)) {
        return false;
      }
    }
    return total <= limit;
  };

  if (!visit(value, 0)) {
    return limit + 1;
  }
  return total;
}

/** Bounds callbacks before the SDK's non-awaiting receive loop can retain a promise per event. */
export function makeAcpNotificationDispatcher<A>(options: {
  readonly maxCount: number;
  readonly maxBytes: number;
  readonly deliver: (value: A, signal: AbortSignal) => Promise<void>;
  readonly onOverflow: (error: Error) => void;
}) {
  const abortController = new AbortController();
  let tail = Promise.resolve();
  let count = 0;
  let bytes = 0;
  let closedError: Error | undefined;

  const close = (error = new Error("ACP notification dispatcher closed")) => {
    closedError ??= error;
    abortController.abort(closedError);
  };

  const dispatch = (value: A): Promise<void> => {
    if (closedError) return Promise.reject(closedError);
    if (count >= options.maxCount) {
      const error = new Error("ACP notification backlog exceeded its memory budget");
      close(error);
      options.onOverflow(error);
      return Promise.reject(error);
    }
    const remainingBudget = options.maxBytes - bytes;
    const size = estimateAcpNotificationBytes(value, remainingBudget);
    if (size > remainingBudget) {
      const error = new Error("ACP notification backlog exceeded its memory budget");
      close(error);
      options.onOverflow(error);
      return Promise.reject(error);
    }
    count += 1;
    bytes += size;
    const delivery = tail
      .then(() => {
        if (closedError) throw closedError;
        return options.deliver(value, abortController.signal);
      })
      .finally(() => {
        count -= 1;
        bytes -= size;
      });
    tail = delivery.catch(() => undefined);
    return delivery;
  };

  const drain = async () => {
    let observed: Promise<void>;
    do {
      observed = tail;
      await observed;
      if (closedError) throw closedError;
      await new Promise<void>((resolve) => setTimeout(resolve, 0));
    } while (observed !== tail);
  };

  return {
    dispatch,
    drain,
    close,
    status: () => ({ count, bytes, closed: closedError !== undefined }),
  };
}
