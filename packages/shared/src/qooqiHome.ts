import * as OS from "node:os";
import * as Path from "node:path";

export const QOOQI_HOME_ENV_NAME = "QOOQI_HOME";
export const DEFAULT_QOOQI_HOME_DIRECTORY_NAME = ".qooqi";

export function expandHomePath(input: string, homeDirectory: string = OS.homedir()): string {
  if (input === "~") {
    return homeDirectory;
  }
  if (input.startsWith("~/") || input.startsWith("~\\")) {
    return Path.join(homeDirectory, input.slice(2));
  }
  return input;
}

/** Plain Node: the Electron main process needs this before Effect or `app.whenReady()`, and every process must agree on the location. */
export function resolveQooqiHomeDirectory(
  options: {
    readonly configuredHome?: string | undefined;
    readonly env?: NodeJS.ProcessEnv;
    readonly homeDirectory?: string;
    readonly directoryName?: string;
  } = {},
): string {
  const homeDirectory = options.homeDirectory ?? OS.homedir();
  const configured = (
    options.configuredHome ?? (options.env ?? process.env)[QOOQI_HOME_ENV_NAME]
  )?.trim();
  if (!configured) {
    return Path.join(homeDirectory, options.directoryName ?? DEFAULT_QOOQI_HOME_DIRECTORY_NAME);
  }
  return Path.resolve(expandHomePath(configured, homeDirectory));
}
