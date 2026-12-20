import { randomUUID } from "node:crypto";
import { constants as fsConstants } from "node:fs";
import { mkdir, open, readFile, rename, unlink, type FileHandle } from "node:fs/promises";
import { dirname } from "node:path";

/**
 * Writes a private local state file atomically via a unique exclusive temp file
 * (`O_EXCL | O_NOFOLLOW` on POSIX) so a pre-existing symlink at a predictable
 * `.tmp` path cannot be followed and failed writes never leak temp files.
 */
export async function writePrivateFileAtomically(
  filePath: string,
  content: string | Uint8Array,
): Promise<void> {
  await mkdir(dirname(filePath), { recursive: true, mode: 0o700 });
  const noFollow = process.platform === "win32" ? 0 : (fsConstants.O_NOFOLLOW ?? 0);
  const temporaryPath = `${filePath}.${process.pid}.${randomUUID()}.tmp`;
  let handle: FileHandle | undefined;
  try {
    handle = await open(
      temporaryPath,
      fsConstants.O_WRONLY | fsConstants.O_CREAT | fsConstants.O_EXCL | noFollow,
      0o600,
    );
    await handle.writeFile(content);
    await handle.close();
    handle = undefined;
    await rename(temporaryPath, filePath);
  } catch (error) {
    await handle?.close().catch(() => undefined);
    await unlink(temporaryPath).catch(() => undefined);
    throw error;
  }
}

function noop(): void {}

interface ThreadControlState {
  readonly disabled: boolean;
  readonly generation: number;
  readonly chatGeneration?: number;
}

/** One asynchronous read of a small local state file, captured before construction. */
export type PersistedFileRead =
  | { readonly status: "missing" }
  | { readonly status: "read"; readonly content: string }
  | { readonly status: "failed"; readonly error: unknown };

export interface PersistedFileSource {
  readonly filePath: string;
  readonly persisted: PersistedFileRead;
}

export async function readPersistedFile(filePath: string): Promise<PersistedFileRead> {
  try {
    return { status: "read", content: await readFile(filePath, "utf8") };
  } catch (error) {
    return (error as NodeJS.ErrnoException).code === "ENOENT"
      ? { status: "missing" }
      : { status: "failed", error };
  }
}

/** Frozen request generations prevent old queued consent from surviving a disable. */
export class ComputerControlState {
  private readonly threads = new Map<string, ThreadControlState>();
  private writes = Promise.resolve();
  /**
   * Per-thread operation chain. Queued-dispatch and edit-resend admissions for
   * the same thread race through admitControl concurrently; without
   * serialization their read-modify-write sequences interleave and the last
   * writer silently wins. Chaining keeps every mutation ordered per thread
   * while reads stay synchronous. Entries are removed once their tail settles
   * so threads do not accumulate here beyond the threads map itself.
   */
  private readonly threadChains = new Map<string, Promise<void>>();
  private loadError: Error | undefined;

  private readonly filePath: string | undefined;

  /** Reads the saved consent asynchronously; a missing path keeps state in memory. */
  static async load(filePath?: string): Promise<ComputerControlState> {
    if (!filePath) return new ComputerControlState();
    return new ComputerControlState({ filePath, persisted: await readPersistedFile(filePath) });
  }

  constructor(source?: PersistedFileSource) {
    this.filePath = source?.filePath;
    if (!source) return;
    try {
      if (source.persisted.status === "missing") return;
      if (source.persisted.status === "failed") throw source.persisted.error;
      const data: unknown = JSON.parse(source.persisted.content);
      if (typeof data !== "object" || data === null || Array.isArray(data))
        throw new Error("Invalid state structure.");
      for (const [threadId, value] of Object.entries(data)) {
        const state = value as Partial<ThreadControlState> | null;
        if (
          state === null ||
          typeof state !== "object" ||
          typeof state.disabled !== "boolean" ||
          !Number.isSafeInteger(state.generation) ||
          (state.generation ?? -1) < 0 ||
          (state.chatGeneration !== undefined &&
            (!Number.isSafeInteger(state.chatGeneration) || state.chatGeneration < 0))
        )
          throw new Error("Invalid thread authorization state.");
        this.threads.set(threadId, state as ThreadControlState);
      }
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === "ENOENT") return;
      // A broken consent file disables Computer, not ordinary coding or server boot.
      this.loadError = new Error(
        "Computer authorization state could not be loaded; control remains disabled.",
        { cause: error },
      );
    }
  }

  get(threadId: string): ThreadControlState {
    if (this.loadError) return { disabled: true, generation: 0 };
    return this.threads.get(threadId) ?? { disabled: false, generation: 0 };
  }

  allows(threadId: string, generation: number): boolean {
    const state = this.get(threadId);
    return !state.disabled && generation === state.generation;
  }

  set(threadId: string, disabled: boolean): Promise<void> {
    if (this.loadError) return Promise.reject(this.loadError);
    const previous = this.get(threadId);
    if (!disabled && !previous.disabled) return Promise.resolve();
    return this.serialize(threadId, () => {
      const current = this.get(threadId);
      if (!disabled && !current.disabled) return Promise.resolve();
      this.threads.set(threadId, {
        disabled,
        generation: current.generation + (disabled ? 1 : 0),
      });
      return this.persist();
    });
  }

  recordChatIntent(threadId: string, enabled: boolean, generation: number): Promise<void> {
    if (this.loadError) return enabled ? Promise.reject(this.loadError) : Promise.resolve();
    return this.serialize(threadId, () => {
      const previous = this.get(threadId);
      const chatGeneration = enabled && this.allows(threadId, generation) ? generation : undefined;
      if (previous.chatGeneration === chatGeneration) return Promise.resolve();
      const next = {
        disabled: previous.disabled,
        generation: previous.generation,
        ...(chatGeneration !== undefined ? { chatGeneration } : {}),
      };
      this.threads.set(threadId, next);
      return this.persist().catch((error) => {
        if (this.threads.get(threadId) === next) {
          this.threads.set(threadId, { disabled: next.disabled, generation: next.generation });
        }
        throw error;
      });
    });
  }

  /**
   * Runs the operation after every earlier operation for this thread settles,
   * successfully or not. The returned promise settles exactly like the
   * operation itself; the stored tail never rejects so a failure cannot stall
   * later work.
   */
  private serialize(threadId: string, operation: () => Promise<void>): Promise<void> {
    const previous = this.threadChains.get(threadId) ?? Promise.resolve();
    const next = previous.then(operation, operation);
    const tail = next.then(noop, noop);
    this.threadChains.set(threadId, tail);
    void tail.then(() => {
      if (this.threadChains.get(threadId) === tail) this.threadChains.delete(threadId);
    });
    return next;
  }

  private persist(): Promise<void> {
    if (!this.filePath) return Promise.resolve();
    const filePath = this.filePath;
    const content = JSON.stringify(Object.fromEntries(this.threads));
    const write = this.writes
      .catch(() => undefined)
      .then(() => writePrivateFileAtomically(filePath, content));
    this.writes = write;
    return write;
  }
}
