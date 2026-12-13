// FILE: skillArchiveValidator.test.ts
// Purpose: Adversarial security and functional tests for pure-TS ZIP & directory skill validation.
// Layer: Server skills installer tests

import * as fs from "node:fs/promises";
import * as os from "node:os";
import * as path from "node:path";
import * as zlib from "node:zlib";
import { afterEach, describe, expect, it } from "vitest";

import {
  computeSkillTreeSha256,
  validateSkillDirectory,
  validateSkillZipArchive,
} from "./skillArchiveValidator.ts";
import { buildTestZip } from "./skillsInstaller.testUtils.ts";
import { SkillsInstallerError } from "./skillsInstallerSchema.ts";

const VALID_SKILL_MD = `---
name: safe-review
description: "Reviews pull requests for security regressions."
---

# Safe Review

Follow the checklist in references/checklist.md.
`;

async function expectValidatorErrorCode(
  promise: Promise<unknown>,
  expectedCode: SkillsInstallerError["code"],
): Promise<void> {
  try {
    await promise;
    expect.unreachable(`Expected SkillsInstallerError(${expectedCode}) but resolved.`);
  } catch (error) {
    expect(error).toBeInstanceOf(SkillsInstallerError);
    expect((error as SkillsInstallerError).code).toBe(expectedCode);
  }
}

const tempDirs: string[] = [];

async function makeTempDir(): Promise<string> {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), "qooqi-skill-val-"));
  tempDirs.push(dir);
  return dir;
}

afterEach(async () => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop()!;
    await fs.rm(dir, { recursive: true, force: true });
  }
});

describe("validateSkillZipArchive & validateSkillDirectory", () => {
  it("validates a clean skill archive and computes order-independent deterministic tree SHA-256", async () => {
    const zipA = buildTestZip([
      { name: "SKILL.md", data: VALID_SKILL_MD, method: 8 },
      { name: "references/checklist.md", data: "# Checklist\n- Check inputs\n", method: 0 },
      { name: "notes/mz-text.txt", data: "MZ initials in plain ASCII prose.\n", method: 8 },
    ]);
    const zipB = buildTestZip([
      { name: "notes/mz-text.txt", data: "MZ initials in plain ASCII prose.\n", method: 0 },
      { name: "references/checklist.md", data: "# Checklist\n- Check inputs\n", method: 8 },
      { name: "SKILL.md", data: VALID_SKILL_MD, method: 0 },
    ]);

    const resultA = await validateSkillZipArchive(zipA);
    const resultB = await validateSkillZipArchive(zipB);

    expect(resultA.manifest.name).toBe("safe-review");
    expect(resultA.manifest.description).toBe("Reviews pull requests for security regressions.");
    expect(resultA.fileCount).toBe(3);
    expect(resultA.sha256).toBe(resultB.sha256);
    expect(resultA.sha256).toMatch(/^[0-9a-f]{64}$/);
    expect(resultA.sha256).toBe(computeSkillTreeSha256(resultA.files));

    // Confirm on-disk directory validation computes the exact same tree SHA-256.
    const dir = await makeTempDir();
    for (const file of resultA.files) {
      const target = path.join(dir, ...file.path.split("/"));
      await fs.mkdir(path.dirname(target), { recursive: true });
      await fs.writeFile(target, file.bytes);
    }
    const dirResult = await validateSkillDirectory(dir);
    expect(dirResult.sha256).toBe(resultA.sha256);
    expect(dirResult.fileCount).toBe(resultA.fileCount);
    expect(dirResult.totalBytes).toBe(resultA.totalBytes);
  });

  it("strips a single common top-level wrapper folder when SKILL.md lives inside it", async () => {
    const flatZip = buildTestZip([
      { name: "SKILL.md", data: VALID_SKILL_MD },
      { name: "docs/guide.md", data: "Hello guide" },
    ]);
    const wrappedZip = buildTestZip([
      { name: "safe-review/", data: "" },
      { name: "safe-review/SKILL.md", data: VALID_SKILL_MD },
      { name: "safe-review/docs/", data: "" },
      { name: "safe-review/docs/guide.md", data: "Hello guide" },
    ]);

    const flat = await validateSkillZipArchive(flatZip);
    const wrapped = await validateSkillZipArchive(wrappedZip);
    expect(wrapped.sha256).toBe(flat.sha256);
    expect(wrapped.files.map((f) => f.path)).toEqual(["SKILL.md", "docs/guide.md"]);
  });

  it("defends against declared AND actual streamed zip bombs (> 10 MiB and high ratio)", async () => {
    // 1. Declared size exceeds 10 MiB.
    const declaredHuge = buildTestZip([
      { name: "SKILL.md", data: VALID_SKILL_MD },
      {
        name: "huge.txt",
        data: "small",
        overrideDeclaredUncompressedSize: 10 * 1024 * 1024 + 1,
      },
    ]);
    await expectValidatorErrorCode(validateSkillZipArchive(declaredHuge), "ARCHIVE_TOO_LARGE");

    // 2. Forged header claiming tiny 64-byte uncompressed size, but actual deflate stream
    //    inflates beyond the hard byte budget (low ratio so byte cap — not ratio — triggers!).
    const randomishChunk = Buffer.alloc(128 * 1024);
    for (let i = 0; i < randomishChunk.length; i += 1) {
      randomishChunk[i] = (i * 131 + (i >> 3) * 17) & 0xff;
    }
    const deflatedLowRatio = zlib.deflateRawSync(randomishChunk);
    const forgedByteBomb = buildTestZip([
      { name: "SKILL.md", data: VALID_SKILL_MD },
      {
        name: "forged.txt",
        data: randomishChunk,
        precompressedDeflate: deflatedLowRatio,
        overrideDeclaredUncompressedSize: 64,
      },
    ]);
    await expectValidatorErrorCode(
      validateSkillZipArchive(forgedByteBomb, { maxTotalBytes: 64 * 1024 }),
      "ARCHIVE_TOO_LARGE",
    );

    // 2b. Default 10 MiB cap enforced on streamed inflation even when header claims 128 bytes.
    const over10MiB = Buffer.alloc(10 * 1024 * 1024 + 4096);
    for (let i = 0; i < over10MiB.length; i += 1) {
      over10MiB[i] = (i * 73 + (i >> 5) * 29 + (i >> 11) * 13) & 0xff;
    }
    const deflatedOver10MiB = zlib.deflateRawSync(over10MiB, { level: 1 });
    const default10MiBForge = buildTestZip([
      { name: "SKILL.md", data: VALID_SKILL_MD },
      {
        name: "forged-10mib.txt",
        data: over10MiB,
        precompressedDeflate: deflatedOver10MiB,
        overrideDeclaredUncompressedSize: 128,
      },
    ]);
    await expectValidatorErrorCode(validateSkillZipArchive(default10MiBForge), "ARCHIVE_TOO_LARGE");

    // 3. Forged header claiming tiny 32-byte uncompressed size, but actual stream is a
    //    high-ratio 256 KiB zero bomb -> killed mid-stream by compression ratio guard.
    const zeroBomb = Buffer.alloc(256 * 1024, 0x41);
    const deflatedZeroBomb = zlib.deflateRawSync(zeroBomb);
    const forgedRatioBomb = buildTestZip([
      { name: "SKILL.md", data: VALID_SKILL_MD },
      {
        name: "bomb.txt",
        data: zeroBomb,
        precompressedDeflate: deflatedZeroBomb,
        overrideDeclaredUncompressedSize: 32,
      },
    ]);
    await expectValidatorErrorCode(
      validateSkillZipArchive(forgedRatioBomb),
      "COMPRESSION_RATIO_EXCEEDED",
    );

    // 4. Declared compression ratio > 100:1.
    const honestRatioBomb = buildTestZip([
      { name: "SKILL.md", data: VALID_SKILL_MD },
      { name: "zeros.txt", data: Buffer.alloc(512 * 1024, 0x61), method: 8 },
    ]);
    await expectValidatorErrorCode(
      validateSkillZipArchive(honestRatioBomb),
      "COMPRESSION_RATIO_EXCEEDED",
    );
  });

  it("rejects archives exceeding 200 entries or max path depth", async () => {
    const tooManyEntries = [
      { name: "SKILL.md", data: VALID_SKILL_MD },
      ...Array.from({ length: 200 }, (_, i) => ({ name: `f${i}.txt`, data: "ok" })),
    ];
    await expectValidatorErrorCode(
      validateSkillZipArchive(buildTestZip(tooManyEntries)),
      "TOO_MANY_ENTRIES",
    );

    const tooDeep = buildTestZip([
      { name: "SKILL.md", data: VALID_SKILL_MD },
      { name: "a/b/c/d/e/f/g/h/i/j/k.txt", data: "deep" },
    ]);
    await expectValidatorErrorCode(validateSkillZipArchive(tooDeep), "PATH_DEPTH_EXCEEDED");
  });

  it("rejects symlinks in both ZIP external attributes and on-disk directories", async () => {
    const symlinkZip = buildTestZip([
      { name: "SKILL.md", data: VALID_SKILL_MD },
      {
        name: "escape-link",
        data: "/etc/passwd",
        externalAttrs: 0o120777 << 16,
      },
    ]);
    await expectValidatorErrorCode(validateSkillZipArchive(symlinkZip), "SYMLINK_REJECTED");

    if (process.platform !== "win32") {
      const dir = await makeTempDir();
      await fs.writeFile(path.join(dir, "SKILL.md"), VALID_SKILL_MD);
      await fs.symlink("/etc/hosts", path.join(dir, "linked-file"));
      await expectValidatorErrorCode(validateSkillDirectory(dir), "SYMLINK_REJECTED");

      const rootLinkParent = await makeTempDir();
      const linkedRoot = path.join(rootLinkParent, "linked-root");
      await fs.symlink(dir, linkedRoot);
      await expectValidatorErrorCode(validateSkillDirectory(linkedRoot), "SYMLINK_REJECTED");
    }
  });

  it.each([
    ["parent traversal", "../escape.txt"],
    ["nested traversal", "refs/../../escape.txt"],
    ["backslash traversal", "..\\escape.txt"],
    ["absolute unix path", "/etc/passwd"],
    ["UNC path", "\\\\server\\share\\file.txt"],
    ["Windows drive path", "C:\\Windows\\system.ini"],
    ["NTFS alternate stream", "notes.txt:hidden"],
    ["null byte in path", "notes\0.txt"],
    ["Windows reserved device name", "refs/CON.txt"],
  ])("rejects unsafe path: %s", async (_label, badPath) => {
    const zip = buildTestZip([
      { name: "SKILL.md", data: VALID_SKILL_MD },
      { name: badPath, data: "bad" },
    ]);
    await expectValidatorErrorCode(validateSkillZipArchive(zip), "UNSAFE_PATH");
  });

  it("rejects local/central filename differentials, case collisions, encryption, and bad CRC", async () => {
    const differentialZip = buildTestZip([
      { name: "SKILL.md", data: VALID_SKILL_MD },
      { name: "safe.txt", localName: "evil.txt", data: "mismatch" },
    ]);
    await expectValidatorErrorCode(validateSkillZipArchive(differentialZip), "INVALID_ARCHIVE");

    const caseCollisionZip = buildTestZip([
      { name: "SKILL.md", data: VALID_SKILL_MD },
      { name: "Guide.md", data: "one" },
      { name: "guide.md", data: "two" },
    ]);
    await expectValidatorErrorCode(validateSkillZipArchive(caseCollisionZip), "UNSAFE_PATH");

    const encryptedZip = buildTestZip([{ name: "SKILL.md", data: VALID_SKILL_MD, flags: 0x0001 }]);
    await expectValidatorErrorCode(validateSkillZipArchive(encryptedZip), "INVALID_ARCHIVE");

    const badCrcZip = buildTestZip([
      { name: "SKILL.md", data: VALID_SKILL_MD, overrideCrc32: 0xdeadbeef },
    ]);
    await expectValidatorErrorCode(validateSkillZipArchive(badCrcZip), "INVALID_ARCHIVE");
  });

  it.each([
    ".env",
    ".env.local",
    "config/.env.production",
    "tls/server.pem",
    "tls/private.key",
    "id_rsa",
    "id_ed25519",
    ".npmrc",
    ".netrc",
    ".ssh/config",
  ])("rejects secret/credential file %s", async (secretPath) => {
    const zip = buildTestZip([
      { name: "SKILL.md", data: VALID_SKILL_MD },
      { name: secretPath, data: "TOP_SECRET=1" },
    ]);
    await expectValidatorErrorCode(validateSkillZipArchive(zip), "SECRET_FILE_REJECTED");
  });

  it.each([
    ["Windows .exe extension", "bin/helper.exe", Buffer.from("not even pe")],
    ["Windows .dll extension", "bin/hook.dll", Buffer.from("stub")],
    ["Linux .so extension", "lib/native.so", Buffer.from("stub")],
    ["Versioned .so extension", "lib/libfoo.so.1.2", Buffer.from("stub")],
    ["macOS .dylib extension", "lib/native.dylib", Buffer.from("stub")],
    ["ELF magic in .txt", "docs/disguised.txt", Buffer.from([0x7f, 0x45, 0x4c, 0x46, 2, 1, 1, 0])],
    ["Mach-O 64 LE magic", "docs/macho.dat", Buffer.from([0xcf, 0xfa, 0xed, 0xfe, 0, 0, 0, 0])],
    ["Mach-O Universal magic", "docs/fat.dat", Buffer.from([0xca, 0xfe, 0xba, 0xbe, 0, 0, 0, 2])],
    ["PE/MZ magic header", "docs/pe.dat", Buffer.from([0x4d, 0x5a, 0x90, 0x00, 0x03, 0x00])],
  ])("rejects native executable binary: %s", async (_label, entryPath, bytes) => {
    const zip = buildTestZip([
      { name: "SKILL.md", data: VALID_SKILL_MD },
      { name: entryPath, data: bytes },
    ]);
    await expectValidatorErrorCode(validateSkillZipArchive(zip), "NATIVE_BINARY_REJECTED");
  });

  it("rejects missing or invalid SKILL.md frontmatter", async () => {
    await expectValidatorErrorCode(
      validateSkillZipArchive(buildTestZip([{ name: "README.md", data: "no manifest" }])),
      "INVALID_SKILL_MANIFEST",
    );
    await expectValidatorErrorCode(
      validateSkillZipArchive(buildTestZip([{ name: "SKILL.md", data: "# No frontmatter" }])),
      "INVALID_SKILL_MANIFEST",
    );
    await expectValidatorErrorCode(
      validateSkillZipArchive(
        buildTestZip([{ name: "SKILL.md", data: "---\nname: [broken\n---\n" }]),
      ),
      "INVALID_SKILL_MANIFEST",
    );
    await expectValidatorErrorCode(
      validateSkillZipArchive(
        buildTestZip([{ name: "SKILL.md", data: "---\nname: ../escape\ndescription: bad\n---\n" }]),
      ),
      "INVALID_SKILL_MANIFEST",
    );
    await expectValidatorErrorCode(
      validateSkillZipArchive(
        buildTestZip([{ name: "SKILL.md", data: "---\nname: valid-name\n---\n" }]),
      ),
      "INVALID_SKILL_MANIFEST",
    );
  });
});
