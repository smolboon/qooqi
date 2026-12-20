const DATA_IMAGE_URL_PREFIX = "data:image/";
const DATA_IMAGE_URL_PATTERN = /^data:image\/[a-zA-Z0-9.+-]+(?:;base64)?,/;

interface ActiveFrame {
  copy: Record<string, unknown> | unknown[] | undefined;
}

/**
 * Image bodies belong to model delivery, not retained diagnostics or snapshots.
 * This transforms unknown diagnostic JSON; image fields do not retain their
 * original types. The source object is never changed. Unchanged acyclic branches
 * are shared; cycles point to the diagnostic copy rather than back to the source.
 */
export function stripDiagnosticImages(value: unknown): unknown {
  if (value === null || typeof value !== "object") return value;
  const rootPrototype = Object.getPrototypeOf(value);
  if (!Array.isArray(value) && rootPrototype !== Object.prototype && rootPrototype !== null) {
    return value;
  }

  const completed = new Map<object, unknown>();
  const active = new Map<object, ActiveFrame>();

  const visit = (input: unknown): unknown => {
    if (input === null || typeof input !== "object") return input;
    const done = completed.get(input);
    if (done !== undefined) return done;

    const isArray = Array.isArray(input);
    const prototype = isArray ? null : Object.getPrototypeOf(input);
    if (!isArray && prototype !== Object.prototype && prototype !== null) return input;

    const activeFrame = active.get(input);
    if (activeFrame !== undefined) {
      if (activeFrame.copy === undefined) {
        if (isArray) {
          const sparseCopy: unknown[] = [];
          sparseCopy.length = input.length;
          activeFrame.copy = sparseCopy;
        } else {
          activeFrame.copy = Object.create(null) as Record<string, unknown>;
        }
      }
      return activeFrame.copy;
    }

    const frame: ActiveFrame = { copy: undefined };
    active.set(input, frame);

    if (isArray) {
      const length = input.length;
      let copy: unknown[] | undefined;
      for (let i = 0; i < length; i += 1) {
        if (!(i in input)) continue;
        const child = input[i];
        const next = visit(child);
        if (copy === undefined && (next !== child || frame.copy !== undefined)) {
          copy = frame.copy as unknown[] | undefined;
          if (copy === undefined) {
            copy = [];
            copy.length = length;
            frame.copy = copy;
          }
          for (let j = 0; j < i; j += 1) {
            if (j in input) {
              copy[j] = input[j];
            }
          }
        }
        if (copy !== undefined) {
          copy[i] = next;
        }
      }
      active.delete(input);
      const output = copy ?? input;
      completed.set(input, output);
      return output;
    }

    const source = input as Record<string, unknown>;
    const image =
      source.type === "image" ||
      (source.type === "base64" &&
        typeof source.media_type === "string" &&
        source.media_type.startsWith("image/"));
    let copy: Record<string, unknown> | undefined;

    const ensureObjectCopyBefore = (currentKey: string): Record<string, unknown> => {
      if (copy !== undefined) return copy;
      const target =
        (frame.copy as Record<string, unknown> | undefined) ??
        (Object.create(null) as Record<string, unknown>);
      frame.copy = target;
      copy = target;
      for (const prevKey in source) {
        if (prototype === null || Object.prototype.hasOwnProperty.call(source, prevKey)) {
          if (prevKey === currentKey) break;
          target[prevKey] = source[prevKey];
        }
      }
      return target;
    };

    for (const key in source) {
      if (prototype !== null && !Object.prototype.hasOwnProperty.call(source, key)) continue;
      const child = source[key];
      if (image && key === "data" && typeof child === "string") {
        const metadata = ensureObjectCopyBefore(key);
        metadata.qooqiImageOmitted = true;
        metadata.encodedLength = child.length;
        metadata.byteLength = Math.max(
          0,
          Math.floor((child.length * 3) / 4) -
            (child.endsWith("==") ? 2 : child.endsWith("=") ? 1 : 0),
        );
        continue;
      }
      const next =
        typeof child === "string" &&
        (key === "url" || key === "image_url" || key === "imageUrl") &&
        child.startsWith(DATA_IMAGE_URL_PREFIX) &&
        DATA_IMAGE_URL_PATTERN.test(child)
          ? {
              qooqiImageOmitted: true,
              encodedLength: child.length,
              mimeType: child.slice(
                5,
                child.indexOf(";") > 5 ? child.indexOf(";") : child.indexOf(","),
              ),
            }
          : visit(child);
      if (copy === undefined && (next !== child || frame.copy !== undefined)) {
        ensureObjectCopyBefore(key);
      }
      if (copy !== undefined) {
        copy[key] = next;
      }
    }

    active.delete(input);
    const output = copy ?? input;
    completed.set(input, output);
    return output;
  };

  return visit(value);
}
