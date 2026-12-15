/**
 * Open - Browser/editor launch service interface.
 *
 * Owns process launch helpers for opening URLs in a browser and workspace
 * paths in a configured editor.
 *
 * @module Open
 */
import { resolveExecutable } from "@qooqi/shared/executable";
import { spawnProcess } from "@qooqi/shared/processRuntime";
import { stat } from "node:fs/promises";
import { dirname, extname } from "node:path";
import pathWin32 from "node:path/win32";

import { EDITORS, type EditorId } from "@qooqi/contracts";
import { isMacAppBundlePath } from "@qooqi/shared/filesystemPlatform";
import { resolveWindowsSystemRoot } from "@qooqi/shared/platformEnvironment";
import { ServiceMap, Schema, Effect, Layer } from "effect";
import {
  getEditorMacApplications,
  fileManagerCommandForPlatform,
  getEditorWindowsUriScheme,
  resolveAvailableMacApplication,
  resolveAvailableCommand,
  type EditorDefinition,
} from "./editorAppDiscovery";

// ==============================
// Definitions
// ==============================

export class OpenError extends Schema.TaggedErrorClass<OpenError>()("OpenError", {
  message: Schema.String,
  cause: Schema.optional(Schema.Defect),
}) {}

export interface OpenInEditorInput {
  readonly cwd: string;
  readonly editor: EditorId;
}

export interface EditorLaunch {
  readonly command: string;
  readonly args: ReadonlyArray<string>;
}

interface CommandAvailabilityOptions {
  readonly platform?: NodeJS.Platform;
  readonly env?: NodeJS.ProcessEnv;
}

const TARGET_WITH_POSITION_PATTERN = /^(.*?):(\d+)(?::(\d+))?$/;

function parseTargetPathAndPosition(target: string): {
  path: string;
  line: string | undefined;
  column: string | undefined;
} | null {
  const match = TARGET_WITH_POSITION_PATTERN.exec(target);
  if (!match?.[1] || !match[2]) {
    return null;
  }

  return {
    path: match[1],
    line: match[2],
    column: match[3],
  };
}

async function resolveCommandEditorArgs(
  editor: EditorDefinition,
  target: string,
  command?: string,
): Promise<ReadonlyArray<string>> {
  const parsedTarget = parseTargetPathAndPosition(target);

  switch (editor.launchStyle) {
    case "direct-path":
      return [target];
    case "goto":
      return parsedTarget ? ["--goto", target] : [target];
    case "line-column": {
      if (!parsedTarget) {
        return [target];
      }

      const { path, line, column } = parsedTarget;
      return [...(line ? ["--line", line] : []), ...(column ? ["--column", column] : []), path];
    }
    case "terminal-working-directory":
      return resolveTerminalCommandArgs(command ?? editor.commands?.[0] ?? editor.id, target);
  }
}

// Converts the shared launch metadata into `open -a` arguments for macOS-only apps.
async function resolveMacApplicationArgs(
  editor: EditorDefinition,
  target: string,
): Promise<ReadonlyArray<string>> {
  switch (editor.launchStyle) {
    case "terminal-working-directory":
      if (editor.id === "ghostty") {
        return ["--args", `--working-directory=${await resolveTerminalWorkingDirectory(target)}`];
      }
      return [await resolveTerminalWorkingDirectory(target)];
    case "line-column":
      return ["--args", ...(await resolveCommandEditorArgs(editor, target))];
    case "direct-path":
    case "goto":
      return [target];
  }
}

async function resolveMacOpenArgs(
  editor: EditorDefinition,
  appName: string,
  target: string,
): Promise<ReadonlyArray<string>> {
  if (editor.id === "ghostty") {
    return ["-a", appName, await resolveTerminalWorkingDirectory(target)];
  }

  return ["-a", appName, ...(await resolveMacApplicationArgs(editor, target))];
}

// `open` launches an app bundle like a double-click, so reveal those as well as files.
async function shouldRevealInFinder(target: string): Promise<boolean> {
  try {
    const info = await stat(target);
    return !info.isDirectory() || isMacAppBundlePath(target, "darwin");
  } catch {
    return false;
  }
}

async function resolveFileManagerLaunch(
  target: string,
  platform: NodeJS.Platform,
): Promise<EditorLaunch> {
  const command = fileManagerCommandForPlatform(platform);
  const shouldReveal = platform === "darwin" && (await shouldRevealInFinder(target));

  return { command, args: shouldReveal ? ["-R", target] : [target] };
}

// Terminal integrations should receive a directory even when the source target is file:line:column.
async function resolveTerminalWorkingDirectory(target: string): Promise<string> {
  const targetPath = parseTargetPathAndPosition(target)?.path ?? target;

  try {
    const info = await stat(targetPath);
    return info.isDirectory() ? targetPath : dirname(targetPath);
  } catch {
    return extname(targetPath).length > 0 ? dirname(targetPath) : targetPath;
  }
}

function normalizeCommandName(command: string): string {
  const executableName = command.split(/[\\/]/).pop() ?? command;
  return executableName.toLowerCase().replace(/\.(?:bat|cmd|com|exe)$/i, "");
}

function quotePowerShellLiteral(value: string): string {
  return `'${value.replaceAll("'", "''")}'`;
}

type TerminalArgsBuilder = (workingDirectory: string) => ReadonlyArray<string>;

const DEFAULT_TERMINAL_ARGS: TerminalArgsBuilder = (workingDirectory) => [
  `--working-directory=${workingDirectory}`,
];

const TERMINAL_ARGS_BY_COMMAND: Readonly<Record<string, TerminalArgsBuilder>> = {
  wt: (workingDirectory) => ["-d", workingDirectory],
  cmd: (workingDirectory) => ["/K", "cd", "/d", workingDirectory],
  powershell: (workingDirectory) => [
    "-NoExit",
    "-Command",
    `Set-Location -LiteralPath ${quotePowerShellLiteral(workingDirectory)}`,
  ],
  pwsh: (workingDirectory) => [
    "-NoExit",
    "-Command",
    `Set-Location -LiteralPath ${quotePowerShellLiteral(workingDirectory)}`,
  ],
  konsole: (workingDirectory) => ["--workdir", workingDirectory],
  kitty: (workingDirectory) => ["--directory", workingDirectory],
  wezterm: (workingDirectory) => ["start", "--cwd", workingDirectory],
  ghostty: DEFAULT_TERMINAL_ARGS,
  // Muxy's CLI opens a project from a bare path, matching its `muxy .` flow.
  muxy: (workingDirectory) => [workingDirectory],
  warp: DEFAULT_TERMINAL_ARGS,
};

async function resolveTerminalCommandArgs(
  command: string,
  target: string,
): Promise<ReadonlyArray<string>> {
  const workingDirectory = await resolveTerminalWorkingDirectory(target);
  const buildArgs =
    TERMINAL_ARGS_BY_COMMAND[normalizeCommandName(command)] ?? DEFAULT_TERMINAL_ARGS;
  return buildArgs(workingDirectory);
}

function shouldPreferMacApplicationLaunch(
  editor: EditorDefinition,
  platform: NodeJS.Platform,
): boolean {
  return platform === "darwin" && editor.launchStyle === "terminal-working-directory";
}

function shouldUseImplicitMacApplicationFallback(editor: EditorDefinition): boolean {
  return editor.id === "ghostty" || editor.id === "terminal";
}

function resolveFallbackEditorCommand(
  editor: EditorDefinition,
  platform: NodeJS.Platform,
): string | null {
  if (editor.id === "terminal") {
    return platform === "win32" ? "cmd" : "x-terminal-emulator";
  }

  return editor.commands?.[0] ?? null;
}

function encodeWindowsEditorUriPath(targetPath: string): string {
  return targetPath
    .replaceAll("\\", "/")
    .split("/")
    .map((segment) => encodeURIComponent(segment).replaceAll("%3A", ":"))
    .join("/");
}

async function isDirectoryPath(targetPath: string): Promise<boolean> {
  try {
    return (await stat(targetPath)).isDirectory();
  } catch {
    return false;
  }
}

async function resolveWindowsEditorUri(scheme: string, target: string): Promise<string> {
  const parsedTarget = parseTargetPathAndPosition(target);
  const targetPath = parsedTarget?.path ?? target;
  const encodedPath = encodeWindowsEditorUriPath(targetPath);
  // UNC paths normalize to //server/share; adding another slash changes the network path.
  const filePathSeparator = encodedPath.startsWith("//") ? "" : "/";
  const directorySuffix = !parsedTarget && (await isDirectoryPath(targetPath)) ? "/" : "";
  const positionSuffix = parsedTarget?.line
    ? `:${parsedTarget.line}${parsedTarget.column ? `:${parsedTarget.column}` : ""}`
    : "";

  return `${scheme}://file${filePathSeparator}${encodedPath}${directorySuffix}${positionSuffix}`;
}

async function resolveWindowsEditorUriLaunch(
  editor: EditorDefinition,
  target: string,
  platform: NodeJS.Platform = process.platform,
  env: NodeJS.ProcessEnv = process.env,
): Promise<EditorLaunch | null> {
  const scheme = getEditorWindowsUriScheme(editor);
  if (platform !== "win32" || !scheme) return null;

  return {
    command: pathWin32.join(resolveWindowsSystemRoot(env), "explorer.exe"),
    args: [await resolveWindowsEditorUri(scheme, target)],
  };
}

function isCommandAvailable(command: string, options: CommandAvailabilityOptions = {}): boolean {
  return resolveExecutable(command, options) !== null;
}

/**
 * OpenShape - Service API for browser and editor launch actions.
 */
export interface OpenShape {
  /**
   * Open a URL target in the default browser.
   */
  readonly openBrowser: (target: string) => Effect.Effect<void, OpenError>;

  /**
   * Open a workspace path in a selected editor integration.
   *
   * Launches the editor as a detached process so server startup is not blocked.
   */
  readonly openInEditor: (input: OpenInEditorInput) => Effect.Effect<void, OpenError>;
}

/**
 * Open - Service tag for browser/editor launch operations.
 */
export class Open extends ServiceMap.Service<Open, OpenShape>()("qooqi/open") {}

// ==============================
// Implementations
// ==============================

export const resolveEditorLaunch = Effect.fnUntraced(function* (
  input: OpenInEditorInput,
  platform: NodeJS.Platform = process.platform,
  env: NodeJS.ProcessEnv = process.env,
): Effect.fn.Return<EditorLaunch, OpenError> {
  const editorDef = EDITORS.find((editor) => editor.id === input.editor);
  if (!editorDef) {
    return yield* new OpenError({ message: `Unknown editor: ${input.editor}` });
  }

  const preferredMacApplication = shouldPreferMacApplicationLaunch(editorDef, platform)
    ? ((yield* Effect.promise(() =>
        resolveAvailableMacApplication(getEditorMacApplications(editorDef), platform, env),
      )) ??
      (shouldUseImplicitMacApplicationFallback(editorDef)
        ? (getEditorMacApplications(editorDef)?.[0] ?? null)
        : null))
    : null;
  if (preferredMacApplication) {
    return {
      command: "open",
      args: yield* Effect.promise(() =>
        resolveMacOpenArgs(editorDef, preferredMacApplication, input.cwd),
      ),
    };
  }

  if (editorDef.commands) {
    const command = resolveAvailableCommand(editorDef.commands, (candidate) =>
      resolveExecutable(candidate, { platform, env }),
    );
    if (command) {
      return {
        command,
        args: yield* Effect.promise(() => resolveCommandEditorArgs(editorDef, input.cwd, command)),
      };
    }
  }

  const windowsUriLaunch = yield* Effect.promise(() =>
    resolveWindowsEditorUriLaunch(editorDef, input.cwd, platform, env),
  );
  if (windowsUriLaunch) {
    return windowsUriLaunch;
  }

  const macApplication =
    (yield* Effect.promise(() =>
      resolveAvailableMacApplication(getEditorMacApplications(editorDef), platform, env),
    )) ?? (platform === "darwin" ? (getEditorMacApplications(editorDef)?.[0] ?? null) : null);
  if (macApplication) {
    return {
      command: "open",
      args: yield* Effect.promise(() => resolveMacOpenArgs(editorDef, macApplication, input.cwd)),
    };
  }

  if (editorDef.commands) {
    const fallbackCommand = resolveFallbackEditorCommand(editorDef, platform);
    if (!fallbackCommand) {
      return yield* new OpenError({ message: `Unsupported editor: ${input.editor}` });
    }
    return {
      command: fallbackCommand,
      args: yield* Effect.promise(() =>
        resolveCommandEditorArgs(editorDef, input.cwd, fallbackCommand),
      ),
    };
  }

  if (editorDef.id !== "file-manager") {
    return yield* new OpenError({ message: `Unsupported editor: ${input.editor}` });
  }

  return yield* Effect.promise(() => resolveFileManagerLaunch(input.cwd, platform));
});

function editorLaunchesEqual(left: EditorLaunch, right: EditorLaunch): boolean {
  return left.command === right.command && left.args.join("\0") === right.args.join("\0");
}

function launchDetachedWithEditorFallback(
  input: OpenInEditorInput,
  launch: EditorLaunch,
): Effect.Effect<void, OpenError> {
  return launchDetached(launch).pipe(
    Effect.catch((primaryError) =>
      Effect.gen(function* () {
        const editorDef = EDITORS.find((editor) => editor.id === input.editor);
        const fallbackLaunch = editorDef
          ? yield* Effect.promise(() => resolveWindowsEditorUriLaunch(editorDef, input.cwd))
          : null;

        if (!fallbackLaunch || editorLaunchesEqual(launch, fallbackLaunch)) {
          return yield* Effect.fail(primaryError);
        }

        return yield* launchDetached(fallbackLaunch);
      }),
    ),
  );
}

export const launchDetached = (launch: EditorLaunch) =>
  Effect.gen(function* () {
    if (!isCommandAvailable(launch.command)) {
      return yield* new OpenError({ message: `Editor command not found: ${launch.command}` });
    }

    yield* Effect.callback<void, OpenError>((resume) => {
      let child;
      try {
        child = spawnProcess(launch.command, launch.args, {
          detached: true,
          stdio: "ignore",
          requireExecutable: true,
        });
      } catch (error) {
        return resume(
          Effect.fail(new OpenError({ message: "failed to spawn detached process", cause: error })),
        );
      }

      const handleSpawn = () => {
        child.unref();
        resume(Effect.void);
      };

      child.once("spawn", handleSpawn);
      child.once("error", (cause) =>
        resume(Effect.fail(new OpenError({ message: "failed to spawn detached process", cause }))),
      );
    });
  });

const make = Effect.sync(() => {
  // Defer loading `open` until a browser/system-default launch is requested (~10 ms saved on boot).
  let openModulePromise: Promise<typeof import("open")> | null = null;
  const loadOpen = () =>
    Effect.tryPromise({
      try: () => (openModulePromise ??= import("open")),
      catch: (cause) => new OpenError({ message: "failed to load browser opener", cause }),
    });

  return {
    openBrowser: (target) =>
      Effect.flatMap(loadOpen(), (open) =>
        Effect.tryPromise({
          try: () => open.default(target),
          catch: (cause) => new OpenError({ message: "Browser auto-open failed", cause }),
        }),
      ),
    openInEditor: (input) =>
      // The "system-default" pseudo-editor opens the target with the OS default
      // application (Preview for PDFs on macOS, the registered viewer elsewhere).
      // Reuse the cross-platform `open` package instead of guessing
      // per-platform launch commands.
      input.editor === "system-default"
        ? Effect.flatMap(loadOpen(), (open) =>
            Effect.tryPromise({
              try: () => open.default(input.cwd),
              catch: (cause) =>
                new OpenError({ message: "Failed to open with default app", cause }),
            }),
          )
        : Effect.flatMap(resolveEditorLaunch(input), (launch) =>
            launchDetachedWithEditorFallback(input, launch),
          ),
  } satisfies OpenShape;
});

export const OpenLive = Layer.effect(Open, make);
