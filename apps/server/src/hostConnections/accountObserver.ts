import fs from "node:fs";
import path from "node:path";
import { accountApiIssuer, accountCredentialsPath, readAccountCredentials } from "../accountAuth";
import type { HostConnectionRegistry } from "./registry";

const ACCOUNT_SAFETY_NET_POLL_MS = 5_000;

/** A local account change immediately invalidates every stream in the old
 * account scope, including idle HTTP transports owned by that relationship. */
export function observeControllerAccount(
  registry: HostConnectionRegistry,
  baseDir: string,
): () => void {
  let stopped = false;
  let reading = false;
  let pending = false;
  const check = async () => {
    if (stopped) return;
    if (reading) {
      pending = true;
      return;
    }
    reading = true;
    try {
      do {
        pending = false;
        const credentials = await readAccountCredentials(baseDir).catch(() => undefined);
        if (stopped) return;
        try {
          registry.invalidateAccount(
            credentials?.userId
              ? {
                  accountAuthority: accountApiIssuer(credentials.accountUrl),
                  userId: credentials.userId,
                  organizationId: credentials.organizationId,
                }
              : undefined,
          );
        } catch {
          /* Never leak a synchronous listener failure from background observers. */
        }
      } while (pending);
    } finally {
      reading = false;
    }
  };
  let watcher: fs.FSWatcher | undefined;
  try {
    const file = path.basename(accountCredentialsPath(baseDir));
    watcher = fs.watch(baseDir, { persistent: false }, (_event, name) => {
      if (!stopped && (!name || name.toString() === file)) {
        void check().catch(() => undefined);
      }
    });
    watcher.on("error", () => {
      watcher?.close();
      watcher = undefined;
    });
  } catch {
    /* Atomic writes are still observed by the bounded poll. */
  }
  // A live watcher can still miss a credential change. Bound stale authorization
  // even when it reports no errors.
  let poll: ReturnType<typeof setInterval> | undefined = setInterval(() => {
    if (stopped) return;
    void check().catch(() => undefined);
  }, ACCOUNT_SAFETY_NET_POLL_MS);
  poll.unref?.();
  void check().catch(() => undefined);
  return () => {
    stopped = true;
    watcher?.close();
    watcher = undefined;
    if (poll !== undefined) {
      clearInterval(poll);
      poll = undefined;
    }
  };
}
