import { access, readdir } from "node:fs/promises";
import { join, posix, win32 } from "node:path";

import {
  envPathKeyFor,
  executableCandidates,
  executableNameCandidates,
  isExecutableFileAsync,
} from "@qooqi/shared/executable";

import { buildProviderChildEnvironment } from "../providerChildEnvironment.ts";

export interface ProviderBinaryResolutionOptions {
  readonly env?: NodeJS.ProcessEnv;
  readonly platform?: NodeJS.Platform;
  readonly pathExists?: (path: string) => boolean | Promise<boolean>;
  readonly isExecutable?: (path: string) => boolean | Promise<boolean>;
}

interface ResolvedProviderBinaryResolutionOptions {
  readonly env: NodeJS.ProcessEnv;
  readonly platform: NodeJS.Platform;
  readonly pathExists: (path: string) => boolean | Promise<boolean>;
  readonly isExecutable: (path: string) => boolean | Promise<boolean>;
}

const defaultPathExists = (targetPath: string): Promise<boolean> =>
  access(targetPath).then(
    () => true,
    () => false,
  );

function resolveOptions(
  options: ProviderBinaryResolutionOptions,
): ResolvedProviderBinaryResolutionOptions {
  return {
    env: options.env ?? process.env,
    platform: options.platform ?? process.platform,
    pathExists: options.pathExists ?? defaultPathExists,
    isExecutable:
      options.isExecutable ??
      ((path) => isExecutableFileAsync(path, { env: options.env, platform: options.platform })),
  };
}

export async function commandExistsOnPath(
  command: string,
  options: ProviderBinaryResolutionOptions = {},
): Promise<boolean> {
  const resolved = resolveOptions(options);
  // PATH presence alone does not prove a CLI can be spawned: directories and non-executable files must not pass.
  const canExecute =
    options.isExecutable ?? (options.pathExists ? resolved.pathExists : resolved.isExecutable);
  for (const candidate of executableCandidates(command, resolved)) {
    if (await canExecute(candidate.path)) return true;
  }
  return false;
}

export async function resolvePosixBinaryAtPaths(
  candidates: ReadonlyArray<string>,
  options: ProviderBinaryResolutionOptions = {},
): Promise<string | undefined> {
  const resolved = resolveOptions(options);
  if (resolved.platform === "win32") return undefined;

  const canExecute =
    options.isExecutable ?? (options.pathExists ? resolved.pathExists : resolved.isExecutable);
  for (const candidate of candidates) {
    if (await canExecute(candidate)) return candidate;
  }
  return undefined;
}

export async function resolvePosixUserLocalBinary(
  command: string,
  options: ProviderBinaryResolutionOptions = {},
): Promise<string | undefined> {
  const resolved = resolveOptions(options);
  const home = resolved.env.HOME?.trim();
  if (!home) return undefined;

  return await resolvePosixBinaryAtPaths([posix.join(home, ".local", "bin", command)], options);
}

export async function resolveWindowsLocalAppDataBinary(
  relativeCandidates: ReadonlyArray<ReadonlyArray<string>>,
  options: ProviderBinaryResolutionOptions = {},
): Promise<string | undefined> {
  const resolved = resolveOptions(options);
  if (resolved.platform !== "win32") return undefined;

  const localAppData =
    resolved.env.LOCALAPPDATA?.trim() ||
    (resolved.env.USERPROFILE?.trim()
      ? win32.join(resolved.env.USERPROFILE.trim(), "AppData", "Local")
      : undefined);
  if (!localAppData) return undefined;

  const canExecute =
    options.isExecutable ?? (options.pathExists ? resolved.pathExists : resolved.isExecutable);
  for (const relativePath of relativeCandidates) {
    const candidate = win32.join(localAppData, ...relativePath);
    if (await canExecute(candidate)) return candidate;
  }
  return undefined;
}

async function posixPackageManagerBinaryDirectories(
  env: NodeJS.ProcessEnv,
): Promise<ReadonlyArray<string>> {
  const home = env.HOME?.trim();
  const directories: string[] = [
    "/opt/homebrew/bin",
    "/usr/local/bin",
    "/home/linuxbrew/.linuxbrew/bin",
    "/opt/local/bin",
  ];
  if (home) {
    directories.push(
      join(home, ".bun", "bin"),
      join(home, ".local", "bin"),
      join(home, "bin"),
      join(home, ".npm-global", "bin"),
      join(home, ".volta", "bin"),
      join(home, ".asdf", "shims"),
      join(home, ".local", "share", "mise", "shims"),
      join(home, ".proto", "shims"),
      join(home, ".deno", "bin"),
      join(home, ".local", "share", "pnpm"),
      join(home, "Library", "pnpm"),
      join(home, ".yarn", "bin"),
    );
    try {
      for (const versionDir of await readdir(join(home, ".nvm", "versions", "node"), {
        withFileTypes: true,
      })) {
        if (versionDir.isDirectory()) {
          directories.push(join(home, ".nvm", "versions", "node", versionDir.name, "bin"));
        }
      }
    } catch {}
    for (const fnmRoot of [
      join(home, "Library", "Application Support", "fnm", "node-versions"),
      join(home, ".local", "share", "fnm", "node-versions"),
    ]) {
      try {
        for (const versionDir of await readdir(fnmRoot, { withFileTypes: true })) {
          if (versionDir.isDirectory()) {
            directories.push(join(fnmRoot, versionDir.name, "installation", "bin"));
          }
        }
      } catch {}
    }
  }
  const pnpmHome = env.PNPM_HOME?.trim();
  if (pnpmHome) directories.push(pnpmHome);
  const npmPrefix = env.npm_config_prefix?.trim();
  if (npmPrefix) directories.push(join(npmPrefix, "bin"));
  return directories;
}

function windowsPackageManagerBinaryDirectories(env: NodeJS.ProcessEnv): ReadonlyArray<string> {
  const userProfile = env.USERPROFILE?.trim();
  const localAppData =
    env.LOCALAPPDATA?.trim() ||
    (userProfile ? win32.join(userProfile, "AppData", "Local") : undefined);
  const roamingAppData =
    env.APPDATA?.trim() ||
    (userProfile ? win32.join(userProfile, "AppData", "Roaming") : undefined);
  const directories: string[] = [];
  if (userProfile) {
    directories.push(
      win32.join(userProfile, ".bun", "bin"),
      win32.join(userProfile, "scoop", "shims"),
      win32.join(userProfile, ".local", "bin"),
      win32.join(userProfile, ".volta", "bin"),
    );
  }
  if (localAppData) {
    directories.push(
      win32.join(localAppData, "pnpm"),
      win32.join(localAppData, "mise", "shims"),
      win32.join(localAppData, "Yarn", "bin"),
    );
  }
  const pnpmHome = env.PNPM_HOME?.trim();
  if (pnpmHome) directories.push(pnpmHome);
  if (roamingAppData) {
    directories.push(win32.join(roamingAppData, "npm"));
  }
  const chocolateyInstall = env.ChocolateyInstall?.trim();
  if (chocolateyInstall) {
    directories.push(win32.join(chocolateyInstall, "bin"));
  } else {
    directories.push(win32.join("C:\\", "ProgramData", "chocolatey", "bin"));
  }
  return directories;
}

/** GUI-launched processes often inherit a minimal PATH that misses these dirs even when the CLI is installed. */
export async function openCodeBinarySearchDirectories(
  options: ProviderBinaryResolutionOptions = {},
): Promise<ReadonlyArray<string>> {
  const resolved = resolveOptions(options);
  const env = resolved.env;
  const installerDirs: string[] = [];
  if (resolved.platform === "win32") {
    const userProfile = env.USERPROFILE?.trim();
    const localAppData =
      env.LOCALAPPDATA?.trim() ||
      (userProfile ? win32.join(userProfile, "AppData", "Local") : undefined);
    if (userProfile) installerDirs.push(win32.join(userProfile, ".opencode", "bin"));
    if (localAppData) installerDirs.push(win32.join(localAppData, "Programs", "opencode"));
    installerDirs.push(...windowsPackageManagerBinaryDirectories(env));
  } else {
    const home = env.HOME?.trim();
    if (home) installerDirs.push(join(home, ".opencode", "bin"));
    installerDirs.push(...(await posixPackageManagerBinaryDirectories(env)));
  }
  return installerDirs;
}

export async function buildOpenCodeServerProcessEnv(input: {
  readonly experimentalWebSockets?: boolean;
  readonly baseEnv?: NodeJS.ProcessEnv;
}): Promise<NodeJS.ProcessEnv> {
  const env = buildProviderChildEnvironment({
    provider: "opencode",
    baseEnv: input.baseEnv ?? process.env,
    overrides: input.experimentalWebSockets ? { OPENCODE_EXPERIMENTAL_WEBSOCKETS: "true" } : {},
  });
  const searchDirectories = await directoriesContainingCommand(
    "opencode",
    await openCodeBinarySearchDirectories({ env }),
    { env },
  );
  return await appendDirectoriesToPathEnv(env, searchDirectories, { env });
}

export async function directoriesContainingCommand(
  command: string,
  directories: ReadonlyArray<string>,
  options: ProviderBinaryResolutionOptions = {},
): Promise<string[]> {
  const resolved = resolveOptions(options);
  const joinPath = resolved.platform === "win32" ? win32.join : join;
  const candidateNames = executableNameCandidates(command, resolved.platform, resolved.env);
  const matched: string[] = [];
  for (const directory of directories) {
    for (const name of candidateNames) {
      if (await resolved.isExecutable(joinPath(directory, name))) {
        matched.push(directory);
        break;
      }
    }
  }
  return matched;
}

export async function appendDirectoriesToPathEnv(
  env: NodeJS.ProcessEnv,
  directories: ReadonlyArray<string>,
  options: ProviderBinaryResolutionOptions = {},
): Promise<NodeJS.ProcessEnv> {
  const resolved = resolveOptions({ ...options, env });
  const platform = resolved.platform;
  const separator = platform === "win32" ? ";" : ":";
  const pathKey = envPathKeyFor(resolved.env, platform);
  const existing = (resolved.env[pathKey] ?? "")
    .split(separator)
    .map((entry) => entry.trim())
    .filter((entry) => entry.length > 0);
  const seen = new Set(
    existing.map((entry) => (platform === "win32" ? entry.toLowerCase() : entry)),
  );
  const appended: string[] = [];
  for (const directory of directories) {
    if (directory.trim().length === 0) continue;
    const key = platform === "win32" ? directory.toLowerCase() : directory;
    if (seen.has(key) || !(await resolved.pathExists(directory))) continue;
    seen.add(key);
    appended.push(directory);
  }
  if (appended.length === 0) return resolved.env;
  return { ...resolved.env, [pathKey]: [...existing, ...appended].join(separator) };
}

export async function withClaudeNativePath(
  env: NodeJS.ProcessEnv,
  options: ProviderBinaryResolutionOptions = {},
): Promise<NodeJS.ProcessEnv> {
  const resolved = resolveOptions({ ...options, env });
  const profile = env.USERPROFILE;
  if (
    resolved.platform !== "win32" ||
    !profile ||
    !win32.isAbsolute(profile) ||
    profile.includes(";")
  )
    return env;
  const bin = win32.join(profile, ".local", "bin");
  return (await resolved.isExecutable(win32.join(bin, "claude.exe")))
    ? await appendDirectoriesToPathEnv(env, [bin], resolved)
    : env;
}
