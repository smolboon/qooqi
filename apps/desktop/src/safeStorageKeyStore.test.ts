// FILE: safeStorageKeyStore.test.ts
// Purpose: Guards Electron safeStorage adapter behavior during transient Windows DPAPI
//          boot failures and Linux basic_text degradation.

import { describe, expect, it, vi } from "vitest";

import {
  TransientOsKeyStoreError,
  createElectronSafeStorageKeyStore,
  isTransientOsKeyStoreError,
  type ElectronSafeStorageLike,
} from "./safeStorageKeyStore";

function createMockSafeStorage(
  overrides: Partial<ElectronSafeStorageLike> = {},
): ElectronSafeStorageLike {
  return {
    isEncryptionAvailable: vi.fn(() => true),
    getSelectedStorageBackend: vi.fn(() => "gnome_libsecret"),
    encryptString: vi.fn((value: string) => Buffer.from(`enc:${value}`, "utf8")),
    decryptString: vi.fn((value: Buffer) => value.toString("utf8").replace(/^enc:/, "")),
    ...overrides,
  };
}

describe("createElectronSafeStorageKeyStore", () => {
  it("reports unavailable cleanly when safeStorage.isEncryptionAvailable is false or throws", async () => {
    const unavailable = createElectronSafeStorageKeyStore({
      whenReady: async () => {},
      safeStorage: createMockSafeStorage({ isEncryptionAvailable: () => false }),
      platform: "win32",
    });
    expect(await unavailable.available()).toBe(false);
    expect(() => unavailable.encrypt("secret")).toThrow(TransientOsKeyStoreError);
    expect(() => unavailable.decrypt(Buffer.from("blob"))).toThrow(TransientOsKeyStoreError);

    const throwing = createElectronSafeStorageKeyStore({
      whenReady: async () => {},
      safeStorage: createMockSafeStorage({
        isEncryptionAvailable: () => {
          throw new Error("DPAPI service starting");
        },
      }),
      platform: "win32",
    });
    expect(await throwing.available()).toBe(false);
  });

  it("rejects plaintext basic_text backend on Linux while allowing encrypted backends", async () => {
    const basicText = createElectronSafeStorageKeyStore({
      whenReady: async () => {},
      safeStorage: createMockSafeStorage({ getSelectedStorageBackend: () => "basic_text" }),
      platform: "linux",
    });
    expect(await basicText.available()).toBe(false);
    expect(() => basicText.encrypt("secret")).toThrow(TransientOsKeyStoreError);

    const libsecret = createElectronSafeStorageKeyStore({
      whenReady: async () => {},
      safeStorage: createMockSafeStorage({ getSelectedStorageBackend: () => "gnome_libsecret" }),
      platform: "linux",
    });
    expect(await libsecret.available()).toBe(true);
    const cipher = libsecret.encrypt("payload");
    expect(libsecret.decrypt(cipher)).toBe("payload");
  });

  it("classifies transient DPAPI decryptString and encryptString failures as TransientOsKeyStoreError", async () => {
    let dpapiReady = false;
    const safeStorage = createMockSafeStorage({
      isEncryptionAvailable: () => true,
      decryptString: (value) => {
        if (!dpapiReady) {
          throw new Error(
            "Error while decrypting the ciphertext provided to safeStorage.decryptString.",
          );
        }
        return value.toString("utf8").replace(/^enc:/, "");
      },
      encryptString: (value) => {
        if (!dpapiReady) {
          throw new Error("DPAPI master key not yet unlocked");
        }
        return Buffer.from(`enc:${value}`, "utf8");
      },
    });
    const store = createElectronSafeStorageKeyStore({
      whenReady: async () => {},
      safeStorage,
      platform: "win32",
    });

    expect(await store.available()).toBe(true);
    let decryptError: unknown;
    try {
      store.decrypt(Buffer.from("enc:secret"));
    } catch (error) {
      decryptError = error;
    }
    expect(isTransientOsKeyStoreError(decryptError)).toBe(true);

    let encryptError: unknown;
    try {
      store.encrypt("secret");
    } catch (error) {
      encryptError = error;
    }
    expect(isTransientOsKeyStoreError(encryptError)).toBe(true);

    // Once DPAPI unlocks, the same store succeeds seamlessly.
    dpapiReady = true;
    const encrypted = store.encrypt("secret");
    expect(store.decrypt(encrypted)).toBe("secret");
  });
});
