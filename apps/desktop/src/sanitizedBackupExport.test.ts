// FILE: sanitizedBackupExport.test.ts
// Purpose: Unit, security, symlink, secret-scrubbing, limit, and round-trip ZIP
//          decompression tests for sanitizedBackupExport.ts.

import * as fs from "node:fs/promises";
import * as os from "node:os";
import * as path from "node:path";
import * as zlib from "node:zlib";
import { afterEach, describe, expect, it } from "vitest";

import {
  buildDeterministicZip,
  computeCrc32,
  exportSanitizedBackup,
  isBackupPathAllowed,
  isBackupPathDenied,
  MAX_BACKUP_FILE_COUNT,
  MAX_BACKUP_UNCOMPRESSED_BYTES,
  parseZipArchive,
  REDACTED_VALUE,
  SanitizedBackupLimitError,
  scrubSecretsFromText,
} from "./sanitizedBackupExport";

const tempDirs: string[] = [];

async function makeTempDir(prefix: string): Promise<string> {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

afterEach(async () => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop()!;
    await fs.rm(dir, { recursive: true, force: true });
  }
});

describe("computeCrc32 and deterministic ZIP round-trip", () => {
  it("matches Node zlib.crc32 across empty, UTF-8, and binary inputs", () => {
    const samples = [
      new Uint8Array(0),
      Buffer.from("qooqi-backup-test", "utf8"),
      Buffer.from("unicode-✓-日本語-🚀", "utf8"),
      Uint8Array.from({ length: 1024 }, (_, idx) => (idx * 37) & 0xff),
    ];

    for (const sample of samples) {
      expect(computeCrc32(sample)).toBe(zlib.crc32(sample) >>> 0);
    }
  });

  it("produces byte-for-byte deterministic ZIP archives independent of input order and round-trips via node:zlib", async () => {
    const entriesA = [
      { name: "themes/nord.json", data: Buffer.from('{"id":"nord"}\n', "utf8") },
      { name: "settings.json", data: Buffer.from('{"theme":"nord"}\n', "utf8") },
      { name: "keybindings.json", data: Buffer.from('[{"key":"Cmd+K"}]\n', "utf8") },
    ];
    const entriesB = [entriesA[1]!, entriesA[2]!, entriesA[0]!];

    const zipA = await buildDeterministicZip(entriesA);
    const zipB = await buildDeterministicZip(entriesB);

    expect(zipA.zipBytes.equals(zipB.zipBytes)).toBe(true);

    // Independently verify ZIP structure and raw deflate decompression via node:zlib.
    const parsed = await parseZipArchive(zipA.zipBytes);
    expect(parsed.map((entry) => entry.name)).toEqual([
      "keybindings.json",
      "settings.json",
      "themes/nord.json",
    ]);

    // Also verify first local file header directly with zlib.inflateRawSync.
    expect(zipA.zipBytes.readUInt32LE(0)).toBe(0x04034b50);
    const firstMethod = zipA.zipBytes.readUInt16LE(8);
    const firstCrc = zipA.zipBytes.readUInt32LE(14);
    const firstCompSize = zipA.zipBytes.readUInt32LE(18);
    const firstNameLen = zipA.zipBytes.readUInt16LE(26);
    const firstExtraLen = zipA.zipBytes.readUInt16LE(28);
    const firstDataStart = 30 + firstNameLen + firstExtraLen;
    const rawInflated = zlib.inflateRawSync(
      zipA.zipBytes.subarray(firstDataStart, firstDataStart + firstCompSize),
    );
    expect(firstMethod).toBe(8);
    expect(rawInflated.toString("utf8")).toBe('[{"key":"Cmd+K"}]\n');
    expect(computeCrc32(rawInflated)).toBe(firstCrc);
  });

  it("rejects traversal, absolute, duplicate, and over-limit ZIP entries", async () => {
    await expect(
      buildDeterministicZip([{ name: "../escape.json", data: Buffer.from("{}") }]),
    ).rejects.toThrow(RangeError);
    await expect(
      buildDeterministicZip([{ name: "/abs.json", data: Buffer.from("{}") }]),
    ).rejects.toThrow(RangeError);
    await expect(
      buildDeterministicZip([
        { name: "settings.json", data: Buffer.from("{}") },
        { name: "settings.json", data: Buffer.from("{}") },
      ]),
    ).rejects.toThrow(RangeError);
    await expect(
      buildDeterministicZip([], { maxUncompressedBytes: MAX_BACKUP_UNCOMPRESSED_BYTES + 1 }),
    ).rejects.toThrow(RangeError);
    await expect(
      buildDeterministicZip([], { maxFileCount: MAX_BACKUP_FILE_COUNT + 1 }),
    ).rejects.toThrow(RangeError);
  });
});

describe("isBackupPathDenied and isBackupPathAllowed", () => {
  it("enforces hard denylist over allowlist for vaults, credentials, keys, sqlite, and workspace code", () => {
    expect(isBackupPathAllowed("settings.json")).toBe(true);
    expect(isBackupPathAllowed("keybindings.json")).toBe(true);
    expect(isBackupPathAllowed("skills-lock.json")).toBe(true);
    expect(isBackupPathAllowed("themes/midnight.json")).toBe(true);
    expect(isBackupPathAllowed("diagnostics/summary.json")).toBe(true);

    const deniedPaths = [
      "vault.enc",
      "sessions.enc",
      "vault.key",
      "key-protection.json",
      "secrets/openai.json",
      ".env",
      ".env.production",
      "id_rsa",
      "id_ed25519",
      "server.pem",
      "signing.key",
      "cookies.json",
      "oauth-tokens.json",
      "auth-token.json",
      "credentials.json",
      "state.sqlite",
      "state.sqlite-wal",
      "state.sqlite-shm",
      "themes/secrets.json",
      "themes/vault.key",
      "themes/oauth-token.json",
      "workspaces/app/src/index.ts",
      "../settings.json",
    ];

    for (const relPath of deniedPaths) {
      expect(isBackupPathDenied(relPath), `expected denied: ${relPath}`).toBe(true);
      expect(isBackupPathAllowed(relPath), `expected disallowed: ${relPath}`).toBe(false);
    }
  });
});

describe("exportSanitizedBackup", () => {
  it("exports allowlisted config/metadata, excludes all vaults/secrets/symlinks/sqlite/workspace files, and scrubs embedded secrets", async () => {
    const qooqiHome = await makeTempDir("qooqi-backup-home-");
    const outsideDir = await makeTempDir("qooqi-backup-outside-");

    // Prepare realistic secrets outside and inside qooqiHome.
    const externalSecret = "EXTERNAL_SUPER_SECRET_DO_NOT_LEAK";
    const outsideSecretFile = path.join(outsideDir, "outside-secret.json");
    await fs.writeFile(outsideSecretFile, JSON.stringify({ secret: externalSecret }), "utf8");

    // Assemble synthetic token fixtures dynamically so secret scanning does not flag test literals.
    const openAiToken = ["sk", "proj", "TestSecretToken1234567890abcd"].join("-");
    const anthropicToken = ["sk", "ant", "api03", "TestAnthropicSecret9876543210"].join("-");
    const githubToken = ["ghp", "1234567890abcdefghijklmnopqrstuv"].join("_");
    const slackToken = ["xoxb", "123456789012", "123456789012", "SecretSlackToken"].join("-");
    const bearerToken = "eyJhbGciOiJIUzI1NiJ9.eyJzdWIiOiIxMjM0NTYifQ.SignaturePayloadSecret";
    const pemKey = [
      "-----BEGIN PRIVATE KEY-----",
      "MIIEvgIBADANBgkqhkiG9w0BAQEFAASCBKgwggSkAgEAAoIBAQCtestsecret",
      "-----END PRIVATE KEY-----",
    ].join("\n");

    // Allowlisted files (some containing embedded secret tokens, sensitive JSON keys,
    // and raw JSON prototype-pollution keys).
    const settingsBody = JSON.stringify({
      theme: "ocean-dark",
      fontSize: 14,
      maxTokens: 4096,
      apiKey: "plain-inline-api-key",
      token: "plain-inline-token",
      secret: "plain-inline-secret",
      password: "plain-inline-password",
      nested: {
        accessToken: "nested-oauth-access-token",
        noteWithOpenAi: `use ${openAiToken} and ${anthropicToken}`,
        noteWithGitHubAndSlack: `${githubToken} ${slackToken}`,
        authHeader: `Bearer ${bearerToken}`,
        certNote: pemKey,
        proxyUrl: "https://alice:hunter2@proxy.internal.example/api",
      },
    });
    const settingsWithProto = `${settingsBody.slice(0, -1)},"__proto__":{"polluted":true},"constructor":{"bad":1}}`;
    await fs.writeFile(path.join(qooqiHome, "settings.json"), `\uFEFF${settingsWithProto}`, "utf8");

    await fs.writeFile(
      path.join(qooqiHome, "keybindings.json"),
      JSON.stringify([{ key: "Cmd+K", command: "openCommandPalette" }]),
      "utf8",
    );
    await fs.writeFile(
      path.join(qooqiHome, "skills-lock.json"),
      JSON.stringify({ version: 1, skills: ["git-review"] }),
      "utf8",
    );

    await fs.mkdir(path.join(qooqiHome, "themes"), { recursive: true });
    await fs.writeFile(
      path.join(qooqiHome, "themes", "ocean.json"),
      JSON.stringify({
        id: "ocean",
        name: "Ocean",
        mode: "dark",
        tokens: { "--background": "#0f172a" },
      }),
      "utf8",
    );
    // Denylisted filename inside themes/ MUST still be excluded!
    await fs.writeFile(
      path.join(qooqiHome, "themes", "credentials.json"),
      JSON.stringify({ password: "MUST_NOT_EXPORT_THEME_CREDS" }),
      "utf8",
    );
    // Symlink inside themes/ MUST be excluded!
    await fs.symlink(outsideSecretFile, path.join(qooqiHome, "themes", "symlinked.json"));

    // Symlink at allowlisted root file MUST be excluded!
    await fs.symlink(outsideSecretFile, path.join(qooqiHome, "appearance.json"));

    await fs.mkdir(path.join(qooqiHome, "diagnostics"), { recursive: true });
    await fs.writeFile(
      path.join(qooqiHome, "diagnostics", "summary.json"),
      JSON.stringify({ schemaVersion: 1, turnsLast24h: 42 }),
      "utf8",
    );

    // Hard-denied sensitive files & directories under qooqiHome.
    const sensitiveSentinel = "SENSITIVE_FILE_CONTENT_NEVER_EXPORT";
    await fs.writeFile(path.join(qooqiHome, "vault.enc"), sensitiveSentinel);
    await fs.writeFile(path.join(qooqiHome, "sessions.enc"), sensitiveSentinel);
    await fs.writeFile(path.join(qooqiHome, "vault.key"), sensitiveSentinel);
    await fs.writeFile(path.join(qooqiHome, "key-protection.json"), sensitiveSentinel);
    await fs.writeFile(path.join(qooqiHome, ".env"), `OPENAI_API_KEY=${openAiToken}\n`);
    await fs.writeFile(path.join(qooqiHome, ".env.local"), sensitiveSentinel);
    await fs.writeFile(path.join(qooqiHome, "id_rsa"), pemKey);
    await fs.writeFile(path.join(qooqiHome, "server.pem"), pemKey);
    await fs.writeFile(path.join(qooqiHome, "oauth-tokens.json"), sensitiveSentinel);
    await fs.writeFile(path.join(qooqiHome, "cookies.json"), sensitiveSentinel);
    await fs.writeFile(path.join(qooqiHome, "state.sqlite"), "SQLITE_RAW_SENSITIVE_CHAT_BYTES");
    await fs.writeFile(path.join(qooqiHome, "state.sqlite-wal"), "SQLITE_WAL_SENSITIVE_BYTES");
    await fs.mkdir(path.join(qooqiHome, "secrets"), { recursive: true });
    await fs.writeFile(path.join(qooqiHome, "secrets", "master.json"), sensitiveSentinel);
    await fs.mkdir(path.join(qooqiHome, "workspaces", "private-repo"), { recursive: true });
    await fs.writeFile(
      path.join(qooqiHome, "workspaces", "private-repo", "app.ts"),
      `export const proprietary = "${sensitiveSentinel}";\n`,
    );

    const outputZipPath = path.join(outsideDir, "qooqi-backup.zip");
    const result = await exportSanitizedBackup(qooqiHome, { outputPath: outputZipPath });

    // Confirm written file matches returned buffer.
    const diskBytes = await fs.readFile(outputZipPath);
    expect(diskBytes.equals(result.zipBytes)).toBe(true);

    // Decompress archive via node:zlib and inspect every single entry.
    const entries = await parseZipArchive(result.zipBytes);
    const entryNames = entries.map((e) => e.name);
    expect(entryNames).toEqual([
      "backup-summary.json",
      "diagnostics/summary.json",
      "keybindings.json",
      "settings.json",
      "skills-lock.json",
      "themes/ocean.json",
    ]);

    // Ensure ZERO forbidden secrets or excluded filenames survive in ANY exported entry.
    const allDecompressedText = entries.map((e) => e.data.toString("utf8")).join("\n");
    for (const leakedNeedle of [
      externalSecret,
      sensitiveSentinel,
      "MUST_NOT_EXPORT_THEME_CREDS",
      "SQLITE_RAW_SENSITIVE_CHAT_BYTES",
      "SQLITE_WAL_SENSITIVE_BYTES",
      openAiToken,
      anthropicToken,
      githubToken,
      slackToken,
      bearerToken,
      "MIIEvgIBADANBgkqhkiG9w0BAQEFAASCBKgwggSkAgEAAoIBAQCtestsecret",
      "plain-inline-api-key",
      "plain-inline-token",
      "plain-inline-secret",
      "plain-inline-password",
      "nested-oauth-access-token",
      "hunter2",
      "vault.enc",
      "sessions.enc",
      "key-protection.json",
      "private-repo",
    ]) {
      expect(allDecompressedText).not.toContain(leakedNeedle);
    }

    // Verify prototype was not polluted and non-secret config survived intact.
    expect(({} as Record<string, unknown>).polluted).toBeUndefined();

    const settingsEntry = entries.find((e) => e.name === "settings.json")!;
    const exportedSettingsText = settingsEntry.data.toString("utf8");
    expect(exportedSettingsText).not.toContain("__proto__");
    expect(exportedSettingsText).not.toContain("constructor");
    const exportedSettings = JSON.parse(exportedSettingsText) as Record<string, unknown>;
    expect(exportedSettings.theme).toBe("ocean-dark");
    expect(exportedSettings.fontSize).toBe(14);
    expect(exportedSettings.maxTokens).toBe(4096);
    expect(exportedSettings.apiKey).toBe(REDACTED_VALUE);
    expect(exportedSettings.token).toBe(REDACTED_VALUE);
    expect(exportedSettings.secret).toBe(REDACTED_VALUE);
    expect(exportedSettings.password).toBe(REDACTED_VALUE);

    const keybindingsEntry = entries.find((e) => e.name === "keybindings.json")!;
    expect(JSON.parse(keybindingsEntry.data.toString("utf8"))).toEqual([
      { key: "Cmd+K", command: "openCommandPalette" },
    ]);

    expect(result.redactionCount).toBeGreaterThanOrEqual(10);
    expect(result.excluded.some((r) => r.relativePath === "vault.enc")).toBe(true);
    expect(result.excluded.some((r) => r.relativePath === "state.sqlite")).toBe(true);
    expect(
      result.excluded.some(
        (r) => r.relativePath === "themes/symlinked.json" && r.reason === "symlink",
      ),
    ).toBe(true);
    expect(
      result.excluded.some((r) => r.relativePath === "appearance.json" && r.reason === "symlink"),
    ).toBe(true);
  });

  it("supports opt-in metadata-only database summary without ever copying raw state.sqlite bytes", async () => {
    const qooqiHome = await makeTempDir("qooqi-backup-dbmeta-");
    const rawDbPayload = "RAW_SQLITE_PAGES_WITH_USER_MESSAGES_NEVER_COPY";
    await fs.writeFile(path.join(qooqiHome, "state.sqlite"), rawDbPayload, "utf8");
    await fs.writeFile(path.join(qooqiHome, "state.sqlite-wal"), "WAL_BYTES", "utf8");

    const result = await exportSanitizedBackup(qooqiHome, { includeDatabaseMetadata: true });
    const entries = await parseZipArchive(result.zipBytes);

    expect(entries.map((e) => e.name)).toEqual(["backup-summary.json", "database-metadata.json"]);
    const dbMeta = JSON.parse(
      entries.find((e) => e.name === "database-metadata.json")!.data.toString("utf8"),
    ) as Record<string, unknown>;
    expect(dbMeta).toEqual({
      schemaVersion: 1,
      present: true,
      sizeBytes: Buffer.byteLength(rawDbPayload),
      walPresent: true,
      contentsIncluded: false,
    });
    expect(entries.map((e) => e.data.toString("utf8")).join("\n")).not.toContain(rawDbPayload);
  });

  it("enforces total uncompressed byte cap and max file count cap", async () => {
    const qooqiHome = await makeTempDir("qooqi-backup-limits-");
    await fs.mkdir(path.join(qooqiHome, "themes"), { recursive: true });

    // Exceeds custom maxUncompressedBytes cap.
    await fs.writeFile(
      path.join(qooqiHome, "settings.json"),
      JSON.stringify({ padding: "a".repeat(2048) }),
      "utf8",
    );
    await expect(
      exportSanitizedBackup(qooqiHome, { maxUncompressedBytes: 1024 }),
    ).rejects.toMatchObject({
      name: "SanitizedBackupLimitError",
      code: "MAX_UNCOMPRESSED_BYTES_EXCEEDED",
    });

    // Exceeds custom maxFileCount cap.
    await fs.writeFile(path.join(qooqiHome, "settings.json"), "{}", "utf8");
    for (let i = 0; i < 4; i += 1) {
      await fs.writeFile(path.join(qooqiHome, "themes", `t${i}.json`), "{}", "utf8");
    }
    await expect(exportSanitizedBackup(qooqiHome, { maxFileCount: 3 })).rejects.toBeInstanceOf(
      SanitizedBackupLimitError,
    );
    await expect(exportSanitizedBackup(qooqiHome, { maxFileCount: 3 })).rejects.toMatchObject({
      code: "MAX_FILE_COUNT_EXCEEDED",
    });
  });

  it("refuses symlinked root directory and symlinked outputPath", async () => {
    const realHome = await makeTempDir("qooqi-backup-real-");
    const linkParent = await makeTempDir("qooqi-backup-link-");
    const homeLink = path.join(linkParent, "home-symlink");
    await fs.symlink(realHome, homeLink);

    await expect(exportSanitizedBackup(homeLink)).rejects.toThrow(/symbolic link/i);

    const targetFile = path.join(linkParent, "target.zip");
    const outLink = path.join(linkParent, "out-symlink.zip");
    await fs.writeFile(targetFile, "untouched", "utf8");
    await fs.symlink(targetFile, outLink);

    await expect(exportSanitizedBackup(realHome, { outputPath: outLink })).rejects.toThrow(
      /symbolic link/i,
    );
    expect(await fs.readFile(targetFile, "utf8")).toBe("untouched");
  });

  it("scrubs secrets even when an allowlisted JSON file is malformed", async () => {
    const qooqiHome = await makeTempDir("qooqi-backup-malformed-");
    await fs.writeFile(
      path.join(qooqiHome, "settings.json"),
      '{ "broken": true, apiKey: "sk-live-secret12345678", password="my-secret-password" ',
      "utf8",
    );

    const result = await exportSanitizedBackup(qooqiHome);
    const entries = await parseZipArchive(result.zipBytes);
    const content = entries.find((e) => e.name === "settings.json")!.data.toString("utf8");
    expect(content).not.toContain("sk-live-secret12345678");
    expect(content).not.toContain("my-secret-password");
    expect(content).toContain(REDACTED_VALUE);
  });

  it("scrubSecretsFromText handles multiple token formats in one string", () => {
    const input =
      "token=abc123 Bearer my-jwt-token-val sk-1234567890abcdef ghp_abcdef1234567890 xoxp-1234-5678-abcd";
    const { text, redactions } = scrubSecretsFromText(input);
    expect(redactions).toBeGreaterThanOrEqual(5);
    expect(text).not.toContain("abc123");
    expect(text).not.toContain("my-jwt-token-val");
    expect(text).not.toContain("sk-1234567890abcdef");
    expect(text).not.toContain("ghp_abcdef1234567890");
    expect(text).not.toContain("xoxp-1234-5678-abcd");
  });
});
