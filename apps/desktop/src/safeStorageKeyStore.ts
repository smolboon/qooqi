// FILE: safeStorageKeyStore.ts
// Purpose: Wraps Electron's safeStorage API with explicit transient OS keyring error
//          classification so cold-boot DPAPI / keyring unavailability never corrupts
//          or wipes persisted encrypted blobs on disk.
// Layer: Desktop OS credential boundary
// Exports: TransientOsKeyStoreError, isTransientOsKeyStoreError,
//          createElectronSafeStorageKeyStore

import type { VaultKeyStore } from "./browserAutomation/vaultKeyProtection";

export const OS_KEYSTORE_UNAVAILABLE_CODE = "OS_KEYSTORE_UNAVAILABLE";

/**
 * Signals that the OS credential store (Windows DPAPI, macOS Keychain, or Linux
 * Secret Service) is temporarily unavailable or failed to unlock/decrypt. Callers
 * must treat this as transient and MUST NOT delete, wipe, or overwrite persisted
 * encrypted key envelopes or credential blobs on disk.
 */
export class TransientOsKeyStoreError extends Error {
  readonly code = OS_KEYSTORE_UNAVAILABLE_CODE;

  constructor(message: string, options?: { readonly cause?: unknown }) {
    super(message, options);
    this.name = "TransientOsKeyStoreError";
  }
}

export function isTransientOsKeyStoreError(error: unknown): error is TransientOsKeyStoreError {
  return (
    error instanceof TransientOsKeyStoreError ||
    (error instanceof Error &&
      "code" in error &&
      (error as { readonly code?: unknown }).code === OS_KEYSTORE_UNAVAILABLE_CODE)
  );
}

export interface ElectronSafeStorageLike {
  isEncryptionAvailable(): boolean;
  getSelectedStorageBackend(): string;
  encryptString(plainText: string): Buffer;
  decryptString(encrypted: Buffer): string;
}

export interface CreateElectronSafeStorageKeyStoreInput {
  readonly whenReady: () => Promise<void>;
  readonly safeStorage: ElectronSafeStorageLike;
  readonly platform?: NodeJS.Platform;
}

/**
 * Adapts Electron's `safeStorage` into a `VaultKeyStore` that cleanly separates
 * transient OS keyring / DPAPI failures from missing or corrupt on-disk data.
 */
export function createElectronSafeStorageKeyStore(
  input: CreateElectronSafeStorageKeyStoreInput,
): VaultKeyStore {
  const platform = input.platform ?? process.platform;

  const isAvailableSync = (): boolean => {
    try {
      if (!input.safeStorage.isEncryptionAvailable()) {
        return false;
      }
      if (platform === "linux" && input.safeStorage.getSelectedStorageBackend() === "basic_text") {
        return false;
      }
      return true;
    } catch {
      return false;
    }
  };

  return {
    available: async () => {
      await input.whenReady();
      return isAvailableSync();
    },
    encrypt: (value: string) => {
      if (!isAvailableSync()) {
        throw new TransientOsKeyStoreError("OS encryption storage is temporarily unavailable.");
      }
      try {
        return input.safeStorage.encryptString(value);
      } catch (error) {
        throw new TransientOsKeyStoreError("OS encryption storage failed to encrypt.", {
          cause: error,
        });
      }
    },
    decrypt: (value: Buffer) => {
      if (!isAvailableSync()) {
        throw new TransientOsKeyStoreError("OS encryption storage is temporarily unavailable.");
      }
      try {
        return input.safeStorage.decryptString(value);
      } catch (error) {
        throw new TransientOsKeyStoreError("OS encryption storage failed to decrypt.", {
          cause: error,
        });
      }
    },
  };
}
