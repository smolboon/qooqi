// FILE: SkillsInstallerService.test.ts
// Purpose: End-to-end lifecycle, permissions (0600), concurrency, and post-install tamper tests for SkillsInstallerService.
// Layer: Server skills installer tests

import * as fs from "node:fs/promises";
import * as os from "node:os";
import * as path from "node:path";
import { Effect } from "effect";
import { afterEach, describe, expect, it } from "vitest";

import { PRIVATE_FILE_MODE, supportsPosixPermissions } from "../privatePathPermissions.ts";
import { makeSkillsInstallerServiceLayer } from "./Layers/SkillsInstallerService.ts";
import { SkillsInstallerService } from "./Services/SkillsInstallerService.ts";
import { buildTestZip } from "./skillsInstaller.testUtils.ts";
import { SkillsInstallerError } from "./skillsInstallerSchema.ts";

const tempHomes: string[] = [];

async function createTempHome(): Promise<string> {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), "qooqi-skills-home-"));
  tempHomes.push(dir);
  return dir;
}

function makeSkillZip(name: string, extraFiles: Record<string, string | Buffer> = {}): Buffer {
  return buildTestZip([
    {
      name: "SKILL.md",
      data: `---\nname: ${name}\ndescription: "Test skill ${name}"\n---\n\n# ${name}\n`,
    },
    ...Object.entries(extraFiles).map(([entryPath, data]) => ({ name: entryPath, data })),
  ]);
}

afterEach(async () => {
  while (tempHomes.length > 0) {
    const dir = tempHomes.pop()!;
    await fs.rm(dir, { recursive: true, force: true });
  }
});

describe("SkillsInstallerService", () => {
  it("installs a validated skill archive, writes 0600 skills-lock.json, lists, toggles, verifies, and uninstalls", async () => {
    const qooqiHome = await createTempHome();
    const fixedDate = new Date("2026-10-01T12:00:00.000Z");
    const layer = makeSkillsInstallerServiceLayer({
      qooqiHome,
      now: () => fixedDate,
    });

    const result = await Effect.runPromise(
      Effect.gen(function* () {
        const installer = yield* SkillsInstallerService;
        expect(yield* installer.listInstalledSkills()).toEqual([]);

        const installed = yield* installer.installSkillFromArchive({
          archiveBytes: makeSkillZip("code-audit", {
            "references/rules.md": "# Rules\n- Be thorough\n",
          }),
          source: "https://registry.qooqi.si/skills/code-audit@1.0.0",
        });

        const listed = yield* installer.listInstalledSkills();
        const verified = yield* installer.verifyInstalledSkill("code-audit");
        const disabled = yield* installer.setSkillEnabled("code-audit", false);
        const reenabled = yield* installer.setSkillEnabled("code-audit", true);
        const uninstalled = yield* installer.uninstallSkill("code-audit");
        const secondUninstall = yield* installer.uninstallSkill("code-audit");
        const listedAfter = yield* installer.listInstalledSkills();

        return {
          lockfilePath: installer.lockfilePath,
          installed,
          listed,
          verified,
          disabled,
          reenabled,
          uninstalled,
          secondUninstall,
          listedAfter,
        };
      }).pipe(Effect.provide(layer)),
    );

    expect(result.installed.entry).toEqual({
      skillId: "code-audit",
      source: "https://registry.qooqi.si/skills/code-audit@1.0.0",
      sha256: expect.stringMatching(/^[0-9a-f]{64}$/),
      enabled: true,
      installedAt: "2026-10-01T12:00:00.000Z",
      fileCount: 2,
      totalBytes: expect.any(Number),
    });
    expect(result.listed).toEqual([result.installed.entry]);
    expect(result.verified).toEqual({
      valid: true,
      skillId: "code-audit",
      entry: result.installed.entry,
      computedSha256: result.installed.entry.sha256,
      fileCount: 2,
      totalBytes: result.installed.entry.totalBytes,
    });
    expect(result.disabled.enabled).toBe(false);
    expect(result.reenabled.enabled).toBe(true);
    expect(result.uninstalled).toEqual({ skillId: "code-audit", removed: true });
    expect(result.secondUninstall).toEqual({ skillId: "code-audit", removed: false });
    expect(result.listedAfter).toEqual([]);

    if (supportsPosixPermissions()) {
      const lockStat = await fs.stat(result.lockfilePath);
      expect(lockStat.mode & 0o777).toBe(PRIVATE_FILE_MODE);
    }
  });

  it("detects post-install tampering (modified file, injected file, symlink, secret, binary, missing dir)", async () => {
    const qooqiHome = await createTempHome();
    const layer = makeSkillsInstallerServiceLayer({ qooqiHome });

    const { installDir, originalSha } = await Effect.runPromise(
      Effect.gen(function* () {
        const installer = yield* SkillsInstallerService;
        const installed = yield* installer.installSkillFromArchive({
          archiveBytes: makeSkillZip("tamper-target", { "notes.md": "clean" }),
          source: "local:tamper-target.zip",
        });
        return { installDir: installed.installDir, originalSha: installed.entry.sha256 };
      }).pipe(Effect.provide(layer)),
    );

    const runVerify = () =>
      Effect.runPromise(
        Effect.gen(function* () {
          const installer = yield* SkillsInstallerService;
          return yield* installer.verifyInstalledSkill("tamper-target");
        }).pipe(Effect.provide(layer)),
      );

    // 1. Modify an installed file in place.
    await fs.writeFile(path.join(installDir, "notes.md"), "tampered!");
    const modified = await runVerify();
    expect(modified.valid).toBe(false);
    if (!modified.valid) {
      expect(modified.reason).toBe("HASH_MISMATCH");
      expect(modified.code).toBe("TAMPER_DETECTED");
      expect(modified.expectedSha256).toBe(originalSha);
      expect(modified.actualSha256).not.toBe(originalSha);
    }

    // Restore clean content and verify valid again.
    await fs.writeFile(path.join(installDir, "notes.md"), "clean");
    expect((await runVerify()).valid).toBe(true);

    // 2. Inject an untracked extra file.
    await fs.writeFile(path.join(installDir, "injected.md"), "sneaky");
    const extraFile = await runVerify();
    expect(extraFile.valid).toBe(false);
    if (!extraFile.valid) {
      expect(extraFile.reason).toBe("HASH_MISMATCH");
      expect(extraFile.code).toBe("TAMPER_DETECTED");
    }
    await fs.rm(path.join(installDir, "injected.md"));

    // 3. Inject a secret `.env` file.
    await fs.writeFile(path.join(installDir, ".env"), "API_KEY=leaked");
    const secretInjected = await runVerify();
    expect(secretInjected.valid).toBe(false);
    if (!secretInjected.valid) {
      expect(secretInjected.reason).toBe("VALIDATION_FAILED");
      expect(secretInjected.code).toBe("SECRET_FILE_REJECTED");
    }
    await fs.rm(path.join(installDir, ".env"));

    // 4. Inject a native ELF binary disguised as a text file.
    await fs.writeFile(
      path.join(installDir, "payload.txt"),
      Buffer.from([0x7f, 0x45, 0x4c, 0x46, 2, 1, 1, 0]),
    );
    const binaryInjected = await runVerify();
    expect(binaryInjected.valid).toBe(false);
    if (!binaryInjected.valid) {
      expect(binaryInjected.reason).toBe("VALIDATION_FAILED");
      expect(binaryInjected.code).toBe("NATIVE_BINARY_REJECTED");
    }
    await fs.rm(path.join(installDir, "payload.txt"));

    // 5. Inject a symlink (POSIX).
    if (process.platform !== "win32") {
      await fs.symlink("/etc/hosts", path.join(installDir, "evil-link"));
      const symlinkInjected = await runVerify();
      expect(symlinkInjected.valid).toBe(false);
      if (!symlinkInjected.valid) {
        expect(symlinkInjected.reason).toBe("VALIDATION_FAILED");
        expect(symlinkInjected.code).toBe("SYMLINK_REJECTED");
      }
      await fs.rm(path.join(installDir, "evil-link"));
    }

    // 6. Delete the entire installed directory.
    await fs.rm(installDir, { recursive: true, force: true });
    const missingDir = await runVerify();
    expect(missingDir.valid).toBe(false);
    if (!missingDir.valid) {
      expect(missingDir.reason).toBe("DIRECTORY_MISSING");
      expect(missingDir.code).toBe("TAMPER_DETECTED");
    }
  });

  it("enforces overwrite semantics, preserves existing install on invalid overwrite, and serializes concurrent installs", async () => {
    const qooqiHome = await createTempHome();
    const layer = makeSkillsInstallerServiceLayer({ qooqiHome });

    await Effect.runPromise(
      Effect.gen(function* () {
        const installer = yield* SkillsInstallerService;
        const first = yield* installer.installSkillFromArchive({
          archiveBytes: makeSkillZip("alpha", { "v.txt": "v1" }),
          source: "v1",
        });

        // Duplicate install without overwrite fails cleanly.
        const dup = yield* installer
          .installSkillFromArchive({
            archiveBytes: makeSkillZip("alpha", { "v.txt": "v2" }),
            source: "v2",
          })
          .pipe(Effect.result);
        expect(dup._tag).toBe("Failure");
        if (dup._tag === "Failure") {
          expect(dup.failure).toBeInstanceOf(SkillsInstallerError);
          expect(dup.failure.code).toBe("ALREADY_INSTALLED");
        }

        // Overwrite with invalid archive leaves v1 intact!
        const badOverwrite = yield* installer
          .installSkillFromArchive({
            archiveBytes: makeSkillZip("alpha", { ".env": "SECRET=1" }),
            source: "bad",
            overwrite: true,
          })
          .pipe(Effect.result);
        expect(badOverwrite._tag).toBe("Failure");
        expect((yield* installer.verifyInstalledSkill("alpha")).valid).toBe(true);

        // Overwrite with valid v2 updates files and lockfile atomically.
        const second = yield* installer.installSkillFromArchive({
          archiveBytes: makeSkillZip("alpha", { "v.txt": "v2" }),
          source: "v2",
          overwrite: true,
        });
        expect(second.entry.sha256).not.toBe(first.entry.sha256);
        expect(second.entry.source).toBe("v2");
        expect((yield* installer.verifyInstalledSkill("alpha")).valid).toBe(true);

        // Concurrent installs of distinct skills serialize cleanly with zero lost lockfile entries.
        yield* Effect.all(
          ["beta", "gamma", "delta"].map((id) =>
            installer.installSkillFromArchive({
              archiveBytes: makeSkillZip(id, { "info.txt": id }),
              source: `src:${id}`,
            }),
          ),
          { concurrency: "unbounded" },
        );

        const all = yield* installer.listInstalledSkills();
        expect(all.map((entry) => entry.skillId)).toEqual(["alpha", "beta", "delta", "gamma"]);
      }).pipe(Effect.provide(layer)),
    );
  });

  it("rejects toggling unknown skills and refuses to read a symlinked skills-lock.json", async () => {
    const qooqiHome = await createTempHome();
    const layer = makeSkillsInstallerServiceLayer({ qooqiHome });

    const toggleMissing = await Effect.runPromise(
      Effect.gen(function* () {
        const installer = yield* SkillsInstallerService;
        return yield* installer.setSkillEnabled("nonexistent", false).pipe(Effect.result);
      }).pipe(Effect.provide(layer)),
    );
    expect(toggleMissing._tag).toBe("Failure");
    if (toggleMissing._tag === "Failure") {
      expect(toggleMissing.failure.code).toBe("SKILL_NOT_FOUND");
    }

    const badSkillId = await Effect.runPromise(
      Effect.gen(function* () {
        const installer = yield* SkillsInstallerService;
        return yield* installer
          .installSkillFromArchive({
            archiveBytes: makeSkillZip("safe-name"),
            source: "local",
            skillId: "../escape",
          })
          .pipe(Effect.result);
      }).pipe(Effect.provide(layer)),
    );
    expect(badSkillId._tag).toBe("Failure");
    if (badSkillId._tag === "Failure") {
      expect(badSkillId.failure.code).toBe("INVALID_SKILL_ID");
    }

    // Corrupt lockfile JSON is rejected with LOCKFILE_CORRUPT.
    await fs.writeFile(path.join(qooqiHome, "skills-lock.json"), "{not-valid-json");
    const corruptRead = await Effect.runPromise(
      Effect.gen(function* () {
        const installer = yield* SkillsInstallerService;
        return yield* installer.listInstalledSkills().pipe(Effect.result);
      }).pipe(Effect.provide(layer)),
    );
    expect(corruptRead._tag).toBe("Failure");
    if (corruptRead._tag === "Failure") {
      expect(corruptRead.failure.code).toBe("LOCKFILE_CORRUPT");
    }
    await fs.rm(path.join(qooqiHome, "skills-lock.json"));

    if (process.platform !== "win32") {
      const outside = path.join(qooqiHome, "outside.json");
      await fs.writeFile(outside, JSON.stringify({ version: 1, skills: {} }));
      await fs.symlink(outside, path.join(qooqiHome, "skills-lock.json"));

      const symlinkRead = await Effect.runPromise(
        Effect.gen(function* () {
          const installer = yield* SkillsInstallerService;
          return yield* installer.listInstalledSkills().pipe(Effect.result);
        }).pipe(Effect.provide(layer)),
      );
      expect(symlinkRead._tag).toBe("Failure");
      if (symlinkRead._tag === "Failure") {
        expect(symlinkRead.failure.code).toBe("SYMLINK_REJECTED");
      }
    }
  });
});
