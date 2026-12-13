// FILE: SkillsInstallerService.ts
// Purpose: Effect ServiceMap tag and shape for safe skill archive installation, verification, and lockfile management.
// Layer: Server skills installer service contract

import { ServiceMap, type Effect } from "effect";

import type {
  InstallSkillFromArchiveInput,
  InstalledSkillResult,
  SkillVerificationResult,
  SkillsInstallerError,
  SkillsLockEntry,
  UninstallSkillResult,
} from "../skillsInstallerSchema.ts";

export interface SkillsInstallerServiceShape {
  readonly qooqiHome: string;
  readonly skillsDir: string;
  readonly lockfilePath: string;
  readonly installSkillFromArchive: (
    input: InstallSkillFromArchiveInput,
  ) => Effect.Effect<InstalledSkillResult, SkillsInstallerError>;
  readonly verifyInstalledSkill: (
    skillId: string,
  ) => Effect.Effect<SkillVerificationResult, SkillsInstallerError>;
  readonly setSkillEnabled: (
    skillId: string,
    enabled: boolean,
  ) => Effect.Effect<SkillsLockEntry, SkillsInstallerError>;
  readonly uninstallSkill: (
    skillId: string,
  ) => Effect.Effect<UninstallSkillResult, SkillsInstallerError>;
  readonly listInstalledSkills: () => Effect.Effect<
    readonly SkillsLockEntry[],
    SkillsInstallerError
  >;
}

export class SkillsInstallerService extends ServiceMap.Service<
  SkillsInstallerService,
  SkillsInstallerServiceShape
>()("qooqi/skillsInstaller/Services/SkillsInstallerService") {}
