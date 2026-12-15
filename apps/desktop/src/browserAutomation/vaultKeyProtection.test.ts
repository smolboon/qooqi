import { createCipheriv, createDecipheriv, randomBytes } from "node:crypto";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { TransientOsKeyStoreError, isTransientOsKeyStoreError } from "../safeStorageKeyStore";
import { VaultKeyProtection, type VaultKeyStore } from "./vaultKeyProtection";

const homes: string[] = [];
const password = "synthetic-master-test-password";
// Keep the production KDF parameters under test without tying the suite to the
// default five-second budget on a contended workspace runner.
const VAULT_TEST_TIMEOUT_MS = 30_000;
afterEach(async () => {
  for (const home of homes.splice(0)) await rm(home, { recursive: true, force: true });
});
async function directory() {
  const home = await mkdtemp(join(tmpdir(), "qooqi-vault-key-"));
  homes.push(home);
  return home;
}

function keyStore(): VaultKeyStore {
  const key = randomBytes(32);
  return {
    available: async () => true,
    encrypt: (value) => {
      const iv = randomBytes(12);
      const cipher = createCipheriv("aes-256-gcm", key, iv);
      const data = Buffer.concat([cipher.update(value, "utf8"), cipher.final()]);
      return Buffer.concat([iv, cipher.getAuthTag(), data]);
    },
    decrypt: (value) => {
      const cipher = createDecipheriv("aes-256-gcm", key, value.subarray(0, 12));
      cipher.setAuthTag(value.subarray(12, 28));
      return Buffer.concat([cipher.update(value.subarray(28)), cipher.final()]).toString("utf8");
    },
  };
}

describe("vault key protection", { timeout: VAULT_TEST_TIMEOUT_MS }, () => {
  it("requires setup without OS storage, persists only a wrapped key, and locks on restart", async () => {
    const home = await directory();
    const keys = new VaultKeyProtection(home);
    await expect(keys.provide()).rejects.toThrow("Unlock");
    await expect(keys.setup("short")).rejects.toThrow("12 characters");
    await keys.setup(password);
    const original = await keys.provide();
    const file = await readFile(join(home, "key-protection.json"), "utf8");
    expect(file).not.toContain(original.toString("base64"));
    expect(file).not.toContain(password);
    const restarted = new VaultKeyProtection(home);
    expect(await restarted.status()).toEqual({
      configured: true,
      locked: true,
      osProtected: false,
    });
    await restarted.authenticate(password);
    expect(await restarted.provide()).toEqual(original);
    const copy = await restarted.provide();
    copy.fill(0);
    expect(await restarted.provide()).toEqual(original);
    await expect(restarted.setup(password)).rejects.toThrow();
    await restarted.lock();
    await expect(restarted.provide()).rejects.toThrow();
    keys.dispose();
    restarted.dispose();
  });

  it("migrates the existing key without changing it and supports OS-backed agent access", async () => {
    const home = await directory();
    const original = randomBytes(32);
    await writeFile(join(home, "vault.key"), original);
    const store = keyStore();
    const keys = new VaultKeyProtection(home, store);
    expect(await keys.provide()).toEqual(original);
    await expect(readFile(join(home, "vault.key"))).rejects.toThrow();
    await keys.setup(password);
    const restarted = new VaultKeyProtection(home, store);
    expect(await restarted.provide()).toEqual(original);
    await expect(restarted.authenticate("wrong-password")).rejects.toThrow("verification failed");
    keys.dispose();
    restarted.dispose();
  });

  it("can recover with the master password if the OS-backed copy becomes unavailable", async () => {
    const home = await directory();
    const keys = new VaultKeyProtection(home, keyStore());
    await keys.setup(password);
    const original = await keys.provide();
    const restarted = new VaultKeyProtection(home, keyStore());
    expect((await restarted.status()).locked).toBe(true);
    await restarted.authenticate(password);
    expect(await restarted.provide()).toEqual(original);
    keys.dispose();
    restarted.dispose();
  });

  it("refuses to generate a replacement key when encrypted credentials already exist", async () => {
    const home = await directory();
    await writeFile(join(home, "vault.enc"), "existing-encrypted-data");
    const keys = new VaultKeyProtection(home, keyStore());
    await expect(keys.provide()).rejects.toThrow("refusing to replace");
    await expect(readFile(join(home, "key-protection.json"))).rejects.toThrow();
    keys.dispose();
  });

  it("resumes an interrupted migration only when the remaining legacy key matches", async () => {
    const home = await directory();
    const store = keyStore();
    const keys = new VaultKeyProtection(home, store);
    const original = await keys.provide();
    await writeFile(join(home, "vault.key"), original);
    const resumed = new VaultKeyProtection(home, store);
    expect(await resumed.provide()).toEqual(original);
    await expect(readFile(join(home, "vault.key"))).rejects.toThrow();
    const mismatched = randomBytes(32);
    await writeFile(join(home, "vault.key"), mismatched);
    const refused = new VaultKeyProtection(home, store);
    await expect(refused.provide()).rejects.toThrow("could not be verified");
    expect(await readFile(join(home, "vault.key"))).toEqual(mismatched);
    keys.dispose();
    resumed.dispose();
    refused.dispose();
  });

  it("refuses corrupt wrapping data without overwriting it or accepting a master password", async () => {
    const home = await directory();
    const keys = new VaultKeyProtection(home);
    await keys.setup(password);
    const path = join(home, "key-protection.json");
    const envelope = JSON.parse(await readFile(path, "utf8"));
    envelope.master.tag = randomBytes(16).toString("base64");
    const corrupted = JSON.stringify(envelope);
    await writeFile(path, corrupted);
    const restarted = new VaultKeyProtection(home);
    await expect(restarted.authenticate(password)).rejects.toThrow("verification failed");
    await expect(restarted.provide()).rejects.toThrow("Unlock");
    await expect(restarted.setup(password)).rejects.toThrow();
    expect(await readFile(path, "utf8")).toBe(corrupted);
    keys.dispose();
    restarted.dispose();
  });

  it("preserves persisted key envelope on transient OS unavailability and recovers once unlocked", async () => {
    const home = await directory();
    const baseStore = keyStore();
    let unlocked = true;
    const coldBootStore: VaultKeyStore = {
      available: async () => unlocked,
      encrypt: (value) => baseStore.encrypt(value),
      decrypt: (value) => baseStore.decrypt(value),
    };
    const keys = new VaultKeyProtection(home, coldBootStore);
    const original = await keys.provide();
    const envelopePath = join(home, "key-protection.json");
    const persistedBefore = await readFile(envelopePath, "utf8");
    await writeFile(join(home, "vault.enc"), "persisted-encrypted-credentials");
    keys.dispose();

    // Cold boot: safeStorage.isEncryptionAvailable() transiently returns false.
    unlocked = false;
    const coldBooted = new VaultKeyProtection(home, coldBootStore);
    expect(await coldBooted.status()).toEqual({
      configured: false,
      locked: true,
      osProtected: true,
    });
    let provideError: unknown;
    try {
      await coldBooted.provide();
    } catch (error) {
      provideError = error;
    }
    expect(isTransientOsKeyStoreError(provideError)).toBe(true);
    expect(await readFile(envelopePath, "utf8")).toBe(persistedBefore);
    expect(await readFile(join(home, "vault.enc"), "utf8")).toBe("persisted-encrypted-credentials");

    // Credential vault finishes unlocking: the same instance recovers without restart.
    unlocked = true;
    expect(await coldBooted.status()).toEqual({
      configured: false,
      locked: false,
      osProtected: true,
    });
    expect(await coldBooted.provide()).toEqual(original);
    expect(await readFile(envelopePath, "utf8")).toBe(persistedBefore);
    coldBooted.dispose();
  });

  it("preserves persisted key envelope on transient DPAPI decrypt throws and recovers on retry", async () => {
    const home = await directory();
    const baseStore = keyStore();
    let failDecrypt = false;
    const flakyDpapiStore: VaultKeyStore = {
      available: async () => true,
      encrypt: (value) => baseStore.encrypt(value),
      decrypt: (value) => {
        if (failDecrypt) {
          throw new TransientOsKeyStoreError("DPAPI temporarily locked during cold boot");
        }
        return baseStore.decrypt(value);
      },
    };
    const keys = new VaultKeyProtection(home, flakyDpapiStore);
    const original = await keys.provide();
    const envelopePath = join(home, "key-protection.json");
    const persistedBefore = await readFile(envelopePath, "utf8");
    keys.dispose();

    failDecrypt = true;
    const restarted = new VaultKeyProtection(home, flakyDpapiStore);
    expect(await restarted.status()).toEqual({
      configured: false,
      locked: true,
      osProtected: true,
    });
    await expect(restarted.provide()).rejects.toThrow(TransientOsKeyStoreError);
    expect(await readFile(envelopePath, "utf8")).toBe(persistedBefore);

    failDecrypt = false;
    expect(await restarted.provide()).toEqual(original);
    expect(await readFile(envelopePath, "utf8")).toBe(persistedBefore);
    restarted.dispose();
  });

  it("keeps legacy vault.key intact when OS encryption fails transiently during migration", async () => {
    const home = await directory();
    const original = randomBytes(32);
    await writeFile(join(home, "vault.key"), original);
    const baseStore = keyStore();
    let failEncrypt = true;
    const store: VaultKeyStore = {
      available: async () => true,
      encrypt: (value) => {
        if (failEncrypt) throw new TransientOsKeyStoreError("DPAPI not ready");
        return baseStore.encrypt(value);
      },
      decrypt: (value) => baseStore.decrypt(value),
    };

    const keys = new VaultKeyProtection(home, store);
    expect(await keys.status()).toEqual({
      configured: false,
      locked: true,
      osProtected: false,
    });
    expect(await readFile(join(home, "vault.key"))).toEqual(original);
    await expect(readFile(join(home, "key-protection.json"))).rejects.toThrow();

    failEncrypt = false;
    expect(await keys.provide()).toEqual(original);
    await expect(readFile(join(home, "vault.key"))).rejects.toThrow();
    keys.dispose();
  });

  it("refuses to replace a missing key when sessions.enc already exists and honors explicit lock", async () => {
    const missingKeyHome = await directory();
    await writeFile(join(missingKeyHome, "sessions.enc"), "existing-session-ciphertext");
    const missingKey = new VaultKeyProtection(missingKeyHome, keyStore());
    await expect(missingKey.provide()).rejects.toThrow("refusing to replace");
    expect(await readFile(join(missingKeyHome, "sessions.enc"), "utf8")).toBe(
      "existing-session-ciphertext",
    );
    missingKey.dispose();

    const lockHome = await directory();
    const store = keyStore();
    const keys = new VaultKeyProtection(lockHome, store);
    const original = await keys.provide();
    await keys.setup(password);
    await keys.lock();
    // Explicit lock must not silently auto-unlock via OS storage.
    expect((await keys.status()).locked).toBe(true);
    await expect(keys.provide()).rejects.toThrow("Unlock");
    await keys.authenticate(password);
    expect(await keys.provide()).toEqual(original);
    keys.dispose();
  });
});
