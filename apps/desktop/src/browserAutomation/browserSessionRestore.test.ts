import { mkdir, mkdtemp, readFile, rm, stat, unlink, writeFile } from "node:fs/promises";
import { existsSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { TransientOsKeyStoreError, isTransientOsKeyStoreError } from "../safeStorageKeyStore";
import {
  BrowserSessionRestore,
  sessionCookieParameters,
  type CookieSessionBackend,
} from "./browserSessionRestore";

const homes: string[] = [];
const store = {
  available: async () => true,
  encrypt: (value: string) => Buffer.from(value),
  decrypt: (value: Buffer) => value.toString(),
};
const cookie = {
  name: "fixture",
  value: "synthetic-session-secret",
  domain: "example.test",
  path: "/",
  secure: true,
  httpOnly: true,
  session: true,
  sameSite: "Strict" as const,
  priority: "High" as const,
  sourceScheme: "Secure" as const,
  sourcePort: 443,
};

const noop = (): void => {};

function backend(initial: unknown[] = [cookie]) {
  let cookies = initial;
  let change = noop;
  const api = {
    read: vi.fn(async () => cookies),
    restore: vi.fn(async (_cookies: Record<string, unknown>[]) => {}),
    onChange: (listener: () => void) => {
      change = listener;
    },
    dispose: vi.fn(() => {
      change = noop;
    }),
    change(next: unknown[]) {
      cookies = next;
      change();
    },
  } satisfies CookieSessionBackend & { change(next: unknown[]): void };
  return api;
}

async function home() {
  const path = await mkdtemp(join(tmpdir(), "qooqi-session-restore-test-"));
  homes.push(path);
  return path;
}
afterEach(async () => {
  await Promise.all(homes.splice(0).map((path) => rm(path, { recursive: true, force: true })));
});

describe("browser profile session restoration", () => {
  it("does not access OS keys on an empty startup or unused shutdown", async () => {
    const directory = await home();
    const osStore = { ...store, available: vi.fn(store.available), encrypt: vi.fn(store.encrypt) };
    const source = backend([]);
    const restore = new BrowserSessionRestore(directory, source, osStore);
    await restore.initialize();
    await restore.shutdown();
    await expect(restore.rememberImport(["example.test"])).rejects.toThrow(
      "Secure browser session storage is unavailable",
    );
    expect(osStore.available).not.toHaveBeenCalled();
    expect(osStore.encrypt).not.toHaveBeenCalled();
    expect(existsSync(join(directory, "key-protection.json"))).toBe(false);
    expect(existsSync(join(directory, "sessions.enc"))).toBe(false);
    expect(source.dispose).toHaveBeenCalledOnce();
  });

  it("creates one protected key on concurrent first imports", async () => {
    const directory = await home();
    const osStore = { ...store, encrypt: vi.fn(store.encrypt) };
    const restore = new BrowserSessionRestore(directory, backend(), osStore);
    await restore.initialize();
    await Promise.all([
      restore.rememberImport(["example.test"]),
      restore.rememberImport(["example.test"]),
    ]);
    expect(osStore.encrypt).toHaveBeenCalledOnce();
    expect(
      (await readFile(join(directory, "sessions.enc"))).includes(Buffer.from(cookie.value)),
    ).toBe(false);
    await restore.shutdown();
  });

  it("refuses corrupt key data when the first import initializes storage", async () => {
    const directory = await home();
    const path = join(directory, "key-protection.json");
    await writeFile(path, "corrupt-envelope");
    const restore = new BrowserSessionRestore(directory, backend(), store);
    await restore.initialize();
    await expect(restore.rememberImport(["example.test"])).rejects.toThrow(
      "Secure browser session storage is unavailable",
    );
    expect(await readFile(path, "utf8")).toBe("corrupt-envelope");
    expect(existsSync(join(directory, "sessions.enc"))).toBe(false);
    await restore.shutdown();
  });

  it("restores encrypted session cookies after clean shutdown without fabricating expiry", async () => {
    const directory = await home();
    const first = new BrowserSessionRestore(directory, backend(), store);
    await first.initialize();
    await first.rememberImport(["example.test"]);
    expect(
      (await readFile(join(directory, "sessions.enc"))).includes(Buffer.from(cookie.value)),
    ).toBe(false);
    expect((await stat(join(directory, "sessions.enc"))).mode & 0o777).toBe(0o600);
    await first.shutdown();
    const next = backend([]);
    const second = new BrowserSessionRestore(directory, next, store);
    await second.initialize();
    expect(next.restore).toHaveBeenCalledWith([
      expect.objectContaining({
        name: cookie.name,
        value: cookie.value,
        url: "https://example.test/",
        secure: true,
        httpOnly: true,
        sameSite: "Strict",
      }),
    ]);
    expect(next.restore.mock.calls[0]![0][0]).not.toHaveProperty("expires");
    expect(next.restore.mock.calls[0]![0][0]).not.toHaveProperty("domain");
    await second.shutdown();
  });

  it("does not revive logged-out cookies on the next launch", async () => {
    const directory = await home();
    const source = backend();
    const first = new BrowserSessionRestore(directory, source, store);
    await first.initialize();
    await first.rememberImport(["example.test"]);
    source.change([]);
    await first.shutdown();
    const next = backend([]);
    const second = new BrowserSessionRestore(directory, next, store);
    await second.initialize();
    expect(next.restore).toHaveBeenCalledWith([]);
    await second.shutdown();
  });

  it("discards stale snapshots after an unclean run, including a logout before persistence", async () => {
    const directory = await home();
    const source = backend();
    const first = new BrowserSessionRestore(directory, source, store);
    await first.initialize();
    await first.rememberImport(["example.test"]);
    source.change([]);
    const next = backend([]);
    const second = new BrowserSessionRestore(directory, next, store);
    await second.initialize();
    expect(next.restore).not.toHaveBeenCalled();
    expect(existsSync(join(directory, "sessions.enc"))).toBe(false);
    await second.shutdown();
  });

  it("restores direct sign-ins without an import and leaves persistent and opaque cookies to Chromium", async () => {
    const directory = await home();
    const source = backend([]);
    const first = new BrowserSessionRestore(directory, source, store);
    await first.initialize();
    source.change([
      cookie,
      { ...cookie, name: "persistent", session: false },
      { ...cookie, name: "opaque", partitionKeyOpaque: true },
      { ...cookie, name: "unknown", sourceScheme: "Unsupported" },
    ]);
    await first.shutdown();
    const next = backend([]);
    const second = new BrowserSessionRestore(directory, next, store);
    await second.initialize();
    expect(next.restore).toHaveBeenCalledExactlyOnceWith([
      expect.objectContaining({ name: cookie.name, value: cookie.value }),
    ]);
    await second.shutdown();
  });

  it("captures current rotated values rather than the original import", async () => {
    const directory = await home();
    const source = backend();
    const first = new BrowserSessionRestore(directory, source, store);
    await first.initialize();
    await first.rememberImport(["example.test"]);
    source.change([{ ...cookie, value: "rotated-synthetic" }]);
    await first.shutdown();
    const next = backend([]);
    const second = new BrowserSessionRestore(directory, next, store);
    await second.initialize();
    expect(next.restore.mock.calls[0]![0][0]).toMatchObject({ value: "rotated-synthetic" });
    await second.shutdown();
  });

  it("preserves partition keys and domain-cookie scope", () => {
    const partitionKey = { topLevelSite: "https://parent.test", hasCrossSiteAncestor: true };
    expect(
      sessionCookieParameters({ ...cookie, domain: ".example.test", partitionKey }),
    ).toMatchObject({ domain: ".example.test", partitionKey });
    expect(sessionCookieParameters({ ...cookie, partitionKeyOpaque: true })).toBeNull();
  });

  it("refuses a clean checkpoint when cookies mutate during the final read", async () => {
    const directory = await home();
    const source = backend();
    const first = new BrowserSessionRestore(directory, source, store);
    await first.initialize();
    await first.rememberImport(["example.test"]);
    source.read.mockImplementationOnce(async () => {
      source.change([]);
      return [cookie];
    });
    await expect(first.shutdown()).rejects.toThrow();
    expect(existsSync(join(directory, "active-run"))).toBe(true);
  });

  it("invalidates a clean checkpoint if a late cookie deletion arrives", async () => {
    const directory = await home();
    const source = backend();
    const first = new BrowserSessionRestore(directory, source, store);
    await first.initialize();
    await first.rememberImport(["example.test"]);
    await first.shutdown();
    source.change([]);
    expect(existsSync(join(directory, "active-run"))).toBe(true);
    first.dispose();
  });

  it("does not replay an old login after startup abandoned a delayed key-store read", async () => {
    const directory = await home();
    const source = backend([]);
    const first = new BrowserSessionRestore(directory, source, store);
    await first.initialize();
    source.change([cookie]);
    await first.shutdown();

    let release!: (value: boolean) => void;
    const available = vi.fn(
      () =>
        new Promise<boolean>((resolve) => {
          release = resolve;
        }),
    );
    const next = backend([]);
    const second = new BrowserSessionRestore(directory, next, { ...store, available });
    const started = second.initialize();
    await vi.waitFor(() => expect(available).toHaveBeenCalledOnce());
    second.dispose();
    release(true);
    await started.catch(() => {});
    await second.shutdown();
    expect(next.restore).not.toHaveBeenCalled();
    expect(existsSync(join(directory, "active-run"))).toBe(true);
  });

  it("keeps the profile dirty if desktop quit abandons the cookie read", async () => {
    const directory = await home();
    const source = backend([]);
    const first = new BrowserSessionRestore(directory, source, store);
    await first.initialize();
    source.change([cookie]);

    let completeRead!: (cookies: unknown[]) => void;
    source.read.mockImplementationOnce(
      () =>
        new Promise((resolve) => {
          completeRead = resolve;
        }),
    );
    const checkpoint = first.shutdown();
    await vi.waitFor(() => expect(source.read).toHaveBeenCalledOnce());
    first.dispose();
    completeRead([cookie]);
    await checkpoint.catch(() => {});

    expect(existsSync(join(directory, "active-run"))).toBe(true);
    expect(existsSync(join(directory, "sessions.enc"))).toBe(false);
  });

  it("fails closed on tampered encrypted data", async () => {
    const directory = await home();
    const first = new BrowserSessionRestore(directory, backend(), store);
    await first.initialize();
    await first.rememberImport(["example.test"]);
    await first.shutdown();
    const path = join(directory, "sessions.enc");
    const data = await readFile(path);
    data[data.length - 1] = data[data.length - 1]! ^ 1;
    await writeFile(path, data);
    const next = backend([]);
    const second = new BrowserSessionRestore(directory, next, store);
    await expect(second.initialize()).rejects.toThrow("restoration is unavailable");
    expect(next.restore).not.toHaveBeenCalled();
    expect(existsSync(join(directory, "active-run"))).toBe(true);
  });

  it("does not claim persistence when secure OS key storage is unavailable", async () => {
    const first = new BrowserSessionRestore(await home(), backend(), {
      ...store,
      available: async () => false,
    });
    await first.initialize();
    await expect(first.rememberImport(["example.test"])).rejects.toThrow(
      "Secure browser session storage is unavailable",
    );
    await first.shutdown();
  });

  it("keeps the dirty marker when a replacement snapshot cannot be written", async () => {
    const directory = await home();
    const first = new BrowserSessionRestore(directory, backend(), store);
    await first.initialize();
    await first.rememberImport(["example.test"]);
    await unlink(join(directory, "sessions.enc"));
    await mkdir(join(directory, "sessions.enc"));
    await expect(first.shutdown()).rejects.toThrow("Secure browser session persistence failed.");
    expect(existsSync(join(directory, "active-run"))).toBe(true);
  });

  it("preserves encrypted session files across transient DPAPI cold-boot unavailability", async () => {
    const directory = await home();
    let dpapiAvailable = true;
    let failDecrypt = false;
    const flakyStore = {
      available: async () => dpapiAvailable,
      encrypt: (value: string) => Buffer.from(value),
      decrypt: (value: Buffer) => {
        if (failDecrypt) {
          throw new TransientOsKeyStoreError("DPAPI vault not yet unlocked");
        }
        return value.toString();
      },
    };

    const first = new BrowserSessionRestore(directory, backend(), flakyStore);
    await first.initialize();
    await first.rememberImport(["example.test"]);
    await first.shutdown();

    const snapshotBefore = await readFile(join(directory, "sessions.enc"));
    const envelopeBefore = await readFile(join(directory, "key-protection.json"), "utf8");

    // Launch 2: cold boot with safeStorage.isEncryptionAvailable() === false.
    dpapiAvailable = false;
    const coldBootBackend = backend([]);
    const coldBoot = new BrowserSessionRestore(directory, coldBootBackend, flakyStore);
    let coldBootError: unknown;
    try {
      await coldBoot.initialize();
    } catch (error) {
      coldBootError = error;
    }
    expect(isTransientOsKeyStoreError(coldBootError)).toBe(true);
    expect(await readFile(join(directory, "sessions.enc"))).toEqual(snapshotBefore);
    expect(await readFile(join(directory, "key-protection.json"), "utf8")).toBe(envelopeBefore);
    // Clean shutdown with zero cookie mutations preserves the snapshot for the next launch.
    await coldBoot.shutdown();

    // Launch 3: transient decrypt throw while DPAPI finishes unlocking.
    dpapiAvailable = true;
    failDecrypt = true;
    const flakyDecrypt = new BrowserSessionRestore(directory, backend([]), flakyStore);
    await expect(flakyDecrypt.initialize()).rejects.toThrow(TransientOsKeyStoreError);
    expect(await readFile(join(directory, "sessions.enc"))).toEqual(snapshotBefore);
    expect(await readFile(join(directory, "key-protection.json"), "utf8")).toBe(envelopeBefore);
    await flakyDecrypt.shutdown();

    // Launch 4: DPAPI is ready and restores the preserved session cookies.
    failDecrypt = false;
    const recoveredBackend = backend([]);
    const recovered = new BrowserSessionRestore(directory, recoveredBackend, flakyStore);
    await recovered.initialize();
    expect(recoveredBackend.restore).toHaveBeenCalledWith([
      expect.objectContaining({ name: cookie.name, value: cookie.value }),
    ]);
    await recovered.shutdown();
  });

  it("keeps the dirty marker if cookies mutated during a degraded DPAPI run", async () => {
    const directory = await home();
    const first = new BrowserSessionRestore(directory, backend(), store);
    await first.initialize();
    await first.rememberImport(["example.test"]);
    await first.shutdown();

    const degradedBackend = backend([]);
    const degraded = new BrowserSessionRestore(directory, degradedBackend, {
      ...store,
      available: async () => false,
    });
    await expect(degraded.initialize()).rejects.toThrow(TransientOsKeyStoreError);
    expect(existsSync(join(directory, "sessions.enc"))).toBe(true);
    degradedBackend.change([]);
    await degraded.shutdown();
    expect(existsSync(join(directory, "active-run"))).toBe(true);
  });
});
