import { appendFileSync, readFileSync } from "node:fs";
import { pathToFileURL } from "node:url";

import { changedPaths } from "./detect-code-changes.mjs";

const NATIVE_EXACT_PATHS = new Set([
  ".github/workflows/cua-native-check.yml",
  ".github/scripts/detect-cua-native-changes.mjs",
  "packages/shared/src/cuaDriverRelease.json",
]);

export function isCuaNativePath(filePath) {
  return (
    NATIVE_EXACT_PATHS.has(filePath) || filePath.startsWith("apps/desktop/patches/cua-driver/")
  );
}

export function hasCuaNativeChanges(paths) {
  return paths.length === 0 || paths.some((filePath) => isCuaNativePath(filePath));
}

function main() {
  const env = process.env;
  let native = true;
  try {
    const paths = changedPaths({
      eventName: env.GITHUB_EVENT_NAME,
      event: JSON.parse(readFileSync(env.GITHUB_EVENT_PATH, "utf8")),
    });
    if (paths === null) {
      console.log("Exact parent diff unavailable: running macOS native compilation.");
    } else {
      native = hasCuaNativeChanges(paths);
    }
  } catch (error) {
    console.log(
      `::warning::Cua native change detection failed (${error.message}): running native job.`,
    );
  }
  console.log(`native=${native}`);
  if (env.GITHUB_OUTPUT) appendFileSync(env.GITHUB_OUTPUT, `native=${native}\n`);
}

if (import.meta.url === pathToFileURL(process.argv[1] ?? "").href) main();
