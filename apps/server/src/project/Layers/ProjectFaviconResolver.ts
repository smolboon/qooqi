// Resolves project-owned image files for the favicon route without following
// repository declarations or symlinks outside the canonical project root.
import { isSupportedLocalImagePath } from "@qooqi/shared/localPreviewFiles";
import { Effect, FileSystem, Layer, Path } from "effect";

import { isContainedPath } from "../../workspace/realPathContainment";

import {
  ProjectFaviconResolver,
  type ProjectFaviconResolverShape,
} from "../Services/ProjectFaviconResolver";

const FAVICON_CANDIDATES = [
  "favicon.svg",
  "favicon.ico",
  "favicon.png",
  "public/favicon.svg",
  "public/favicon.ico",
  "public/favicon.png",
  "app/favicon.ico",
  "app/favicon.png",
  "app/icon.svg",
  "app/icon.png",
  "app/icon.ico",
  "src/favicon.ico",
  "src/favicon.svg",
  "src/app/favicon.ico",
  "src/app/icon.svg",
  "src/app/icon.png",
  "assets/icon.svg",
  "assets/icon.png",
  "assets/logo.svg",
  "assets/logo.png",
] as const;

const NESTED_FAVICON_CANDIDATES = [
  "apps/web/public/favicon.svg",
  "apps/web/public/favicon.ico",
  "apps/web/public/favicon.png",
  "web/public/favicon.svg",
  "web/public/favicon.ico",
  "web/public/favicon.png",
] as const;

const ICON_SOURCE_FILES = [
  "index.html",
  "public/index.html",
  "app/routes/__root.tsx",
  "src/routes/__root.tsx",
  "app/root.tsx",
  "src/root.tsx",
  "src/index.html",
] as const;

const NESTED_APP_FAVICON_NAMES = ["favicon.svg", "favicon.ico", "favicon.png"] as const;
const APP_FOLDER_RE = /(?:web|front|dash|app|client|site)/i;

// Bound icon source reads so huge bundled HTML/JS files cannot exhaust memory.
// Icon declarations live in <head> or top-level route config near the start of the file.
const MAX_ICON_SOURCE_BYTES = 256 * 1024;
const UTF8_DECODER = new TextDecoder();

// Linear-time patterns: match individual <link ...> tags or rel-keyed object spans
// rather than unanchored lookaheads over `[^}]*` (which backtrack quadratically on
// large brace-free inputs).
const LINK_TAG_RE = /<link\b[^>]*>/gi;
const LINK_HTML_REL_RE = /\brel=["'](?:icon|shortcut icon)["']/i;
const LINK_HTML_HREF_RE = /\bhref=["']([^"'?]+)/i;
const LINK_OBJ_REL_RE = /\brel\s*:\s*["'](?:icon|shortcut icon)["']/gi;
const LINK_OBJ_HREF_RE = /\bhref\s*:\s*["']([^"'?]+)/i;

export function extractIconHref(source: string): string | null {
  LINK_TAG_RE.lastIndex = 0;
  for (let match = LINK_TAG_RE.exec(source); match !== null; match = LINK_TAG_RE.exec(source)) {
    const tag = match[0];
    if (!LINK_HTML_REL_RE.test(tag)) continue;
    const hrefMatch = LINK_HTML_HREF_RE.exec(tag);
    if (hrefMatch?.[1]) return hrefMatch[1];
  }
  LINK_OBJ_REL_RE.lastIndex = 0;
  for (
    let match = LINK_OBJ_REL_RE.exec(source);
    match !== null;
    match = LINK_OBJ_REL_RE.exec(source)
  ) {
    const blockStart = source.lastIndexOf("}", match.index) + 1;
    const closingBrace = source.indexOf("}", match.index);
    const blockEnd = closingBrace === -1 ? source.length : closingBrace;
    const hrefMatch = LINK_OBJ_HREF_RE.exec(source.slice(blockStart, blockEnd));
    if (hrefMatch?.[1]) return hrefMatch[1];
    // Skip past this brace-delimited block so repeated rel matches don't rescan it.
    if (closingBrace !== -1 && LINK_OBJ_REL_RE.lastIndex <= closingBrace) {
      LINK_OBJ_REL_RE.lastIndex = closingBrace + 1;
    }
  }
  return null;
}

export const makeProjectFaviconResolver = Effect.gen(function* () {
  const fileSystem = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;

  const resolveIconHref = (projectCwd: string, href: string): string[] => {
    const clean = href.replace(/^\//, "");
    return [path.join(projectCwd, "public", clean), path.join(projectCwd, clean)];
  };

  // Return canonical paths so later reads do not follow the discovered symlink.
  const resolveContainedPath = Effect.fn(function* (projectCwd: string, candidate: string) {
    if (!isContainedPath(projectCwd, path.resolve(candidate))) return null;
    const canonicalPath = yield* fileSystem
      .realPath(candidate)
      .pipe(Effect.catch(() => Effect.succeed(null)));
    return canonicalPath && isContainedPath(projectCwd, canonicalPath) ? canonicalPath : null;
  });

  const findExistingFile = Effect.fn(function* (
    projectCwd: string,
    candidates: ReadonlyArray<string>,
  ) {
    for (const candidate of candidates) {
      if (!isSupportedLocalImagePath(candidate)) continue;
      const canonicalPath = yield* resolveContainedPath(projectCwd, candidate);
      if (!canonicalPath || !isSupportedLocalImagePath(canonicalPath)) continue;
      const stats = yield* fileSystem
        .stat(canonicalPath)
        .pipe(Effect.catch(() => Effect.succeed(null)));
      if (stats?.type === "File") {
        return canonicalPath;
      }
    }
    return null;
  });

  const readBoundedSourcePrefix = Effect.fn(function* (sourcePath: string) {
    const stats = yield* fileSystem.stat(sourcePath).pipe(Effect.catch(() => Effect.succeed(null)));
    if (!stats || stats.type !== "File") return null;
    const fileSize = Number(stats.size);
    if (!Number.isFinite(fileSize) || fileSize <= 0) return null;
    const bytesToRead = Math.min(fileSize, MAX_ICON_SOURCE_BYTES);
    return yield* Effect.gen(function* () {
      const file = yield* fileSystem.open(sourcePath);
      const chunk = yield* file.readAlloc(bytesToRead);
      return chunk && chunk.length > 0 ? UTF8_DECODER.decode(chunk) : null;
    }).pipe(
      Effect.scoped,
      Effect.catch(() => Effect.succeed(null)),
    );
  });

  const resolvePath: ProjectFaviconResolverShape["resolvePath"] = Effect.fn(function* (projectCwd) {
    const cwd = yield* fileSystem
      .realPath(projectCwd)
      .pipe(Effect.catch(() => Effect.succeed(null)));
    if (!cwd) return null;

    for (const candidate of FAVICON_CANDIDATES) {
      const existing = yield* findExistingFile(cwd, [path.join(cwd, candidate)]);
      if (existing) {
        return existing;
      }
    }

    for (const sourceFile of ICON_SOURCE_FILES) {
      const sourcePath = yield* resolveContainedPath(cwd, path.join(cwd, sourceFile));
      if (!sourcePath) continue;
      const source = yield* readBoundedSourcePrefix(sourcePath);
      if (!source) {
        continue;
      }
      const href = extractIconHref(source);
      if (!href) {
        continue;
      }
      const existing = yield* findExistingFile(cwd, resolveIconHref(cwd, href));
      if (existing) {
        return existing;
      }
    }

    // Nested app discovery is a fallback to the project's own icon and declaration.
    for (const candidate of NESTED_FAVICON_CANDIDATES) {
      const existing = yield* findExistingFile(cwd, [path.join(cwd, candidate)]);
      if (existing) {
        return existing;
      }
    }

    // Some repositories keep the web app one directory below the project root.
    // Limit discovery to app-like first-level folders so a sidebar refresh does
    // not scan unrelated source trees or dependency directories.
    const children = yield* fileSystem
      .readDirectory(cwd)
      .pipe(Effect.catch(() => Effect.succeed([] as string[])));
    const appFolders = children
      .filter((name) => !name.startsWith(".") && APP_FOLDER_RE.test(name))
      .toSorted()
      .slice(0, 16);
    for (const folder of appFolders) {
      const existing = yield* findExistingFile(
        cwd,
        NESTED_APP_FAVICON_NAMES.map((name) => path.join(cwd, folder, "public", name)),
      );
      if (existing) return existing;
    }

    return null;
  });

  return { resolvePath } satisfies ProjectFaviconResolverShape;
});

export const ProjectFaviconResolverLive = Layer.effect(
  ProjectFaviconResolver,
  makeProjectFaviconResolver,
);
