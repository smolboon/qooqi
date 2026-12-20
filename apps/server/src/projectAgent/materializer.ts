import { constants as fsConstants } from "node:fs";
import * as fs from "node:fs/promises";
import * as path from "node:path";
import { createHash } from "node:crypto";

import { PROJECT_AGENT_DOCUMENT_MAX_BYTES } from "@qooqi/contracts";
import { normalizeProjectDocumentPath } from "@qooqi/shared/projectAgent";
import { Effect } from "effect";

import { writeFileStringAtomically } from "../atomicWrite.ts";
import {
  resolveRealPathForCreateWithinRoot,
  resolveRealPathWithinRoot,
} from "../workspace/realPathContainment.ts";

// Project documents are bounded at PROJECT_AGENT_DOCUMENT_MAX_BYTES UTF-16 code units;
// allow up to 4 UTF-8 bytes per code unit so any valid Unicode document reads cleanly
// while huge or corrupted mirror files on disk cannot exhaust memory.
export const MAX_PROJECT_DOCUMENT_MIRROR_BYTES = PROJECT_AGENT_DOCUMENT_MAX_BYTES * 4;

const NO_FOLLOW_FLAG = process.platform === "win32" ? 0 : (fsConstants.O_NOFOLLOW ?? 0);

function isFileNotFound(cause: unknown): boolean {
  return (cause as NodeJS.ErrnoException | null)?.code === "ENOENT";
}

export function projectContextRoot(stateDir: string, projectId: string): string {
  return path.join(stateDir, "project-context", projectId);
}

export function hashDocumentContent(content: string): string {
  return createHash("sha256").update(content, "utf8").digest("hex");
}

export function materializeDocumentPath(
  stateDir: string,
  projectId: string,
  logicalPath: string,
): string {
  const normalized = normalizeProjectDocumentPath(logicalPath);
  const root = projectContextRoot(stateDir, projectId);
  const resolved = path.resolve(root, normalized);
  const relative = path.relative(root, resolved);
  if (relative.startsWith("..") || path.isAbsolute(relative)) {
    throw new Error(`Materialized path escaped project context: ${logicalPath}`);
  }
  return resolved;
}

async function resolveSafeMirrorWritePath(
  root: string,
  filePath: string,
  logicalPath: string,
): Promise<string> {
  let rootStat: Awaited<ReturnType<typeof fs.lstat>> | null = null;
  try {
    rootStat = await fs.lstat(root);
  } catch (cause) {
    if (!isFileNotFound(cause)) throw cause;
  }
  if (rootStat === null) {
    return filePath;
  }
  if (rootStat.isSymbolicLink() || !rootStat.isDirectory()) {
    throw new Error(`Project context root is not a real directory: ${root}`);
  }
  const canonicalTarget = await resolveRealPathForCreateWithinRoot(root, filePath);
  if (canonicalTarget === null) {
    throw new Error(`Materialized path escaped project context: ${logicalPath}`);
  }
  for (const candidate of [filePath, canonicalTarget]) {
    try {
      const leafStat = await fs.lstat(candidate);
      if (leafStat.isSymbolicLink() || leafStat.isDirectory()) {
        throw new Error(`Project context path is not a regular file: ${candidate}`);
      }
    } catch (cause) {
      if (!isFileNotFound(cause)) throw cause;
    }
  }
  return canonicalTarget;
}

export function writeProjectDocumentMirror(input: {
  readonly stateDir: string;
  readonly projectId: string;
  readonly logicalPath: string;
  readonly content: string;
}) {
  return Effect.suspend(() => {
    const root = projectContextRoot(input.stateDir, input.projectId);
    const filePath = materializeDocumentPath(input.stateDir, input.projectId, input.logicalPath);
    return Effect.tryPromise({
      try: () => resolveSafeMirrorWritePath(root, filePath, input.logicalPath),
      catch: (cause) => cause,
    }).pipe(
      Effect.flatMap((safePath) =>
        writeFileStringAtomically({
          filePath: safePath,
          contents: input.content,
          beforeCommit: async () => {
            await resolveSafeMirrorWritePath(root, filePath, input.logicalPath);
          },
        }),
      ),
    );
  });
}

export function readProjectDocumentMirror(input: {
  readonly stateDir: string;
  readonly projectId: string;
  readonly logicalPath: string;
}) {
  return Effect.suspend(() => {
    const root = projectContextRoot(input.stateDir, input.projectId);
    const filePath = materializeDocumentPath(input.stateDir, input.projectId, input.logicalPath);
    return Effect.tryPromise({
      try: async () => {
        let leafStat: Awaited<ReturnType<typeof fs.lstat>>;
        try {
          leafStat = await fs.lstat(filePath);
        } catch (cause) {
          if (isFileNotFound(cause)) return null;
          throw cause;
        }
        if (leafStat.isSymbolicLink() || !leafStat.isFile()) {
          throw new Error(`Project context path is not a regular file: ${filePath}`);
        }
        if (leafStat.size > MAX_PROJECT_DOCUMENT_MIRROR_BYTES) {
          throw new Error(`Project context file exceeds size limit: ${filePath}`);
        }
        const resolved = await resolveRealPathWithinRoot(root, filePath);
        if (resolved === null) {
          throw new Error(`Materialized path escaped project context: ${input.logicalPath}`);
        }
        try {
          const handle = await fs.open(resolved, fsConstants.O_RDONLY | NO_FOLLOW_FLAG);
          try {
            const stat = await handle.stat();
            if (!stat.isFile()) {
              throw new Error(`Project context path is not a regular file: ${resolved}`);
            }
            if (stat.size > MAX_PROJECT_DOCUMENT_MIRROR_BYTES) {
              throw new Error(`Project context file exceeds size limit: ${resolved}`);
            }
            return await handle.readFile("utf8");
          } finally {
            await handle.close();
          }
        } catch (cause) {
          if (isFileNotFound(cause)) return null;
          throw cause;
        }
      },
      catch: (cause) => cause,
    });
  });
}

export function removeProjectDocumentMirror(input: {
  readonly stateDir: string;
  readonly projectId: string;
  readonly logicalPath: string;
}) {
  return Effect.suspend(() => {
    const root = projectContextRoot(input.stateDir, input.projectId);
    const filePath = materializeDocumentPath(input.stateDir, input.projectId, input.logicalPath);
    return Effect.tryPromise({
      try: async () => {
        let parentDir: string | null;
        try {
          parentDir = await resolveRealPathWithinRoot(root, path.dirname(filePath));
        } catch (cause) {
          if (isFileNotFound(cause)) return;
          throw cause;
        }
        if (parentDir === null) {
          throw new Error(`Materialized path escaped project context: ${input.logicalPath}`);
        }
        const target = path.join(parentDir, path.basename(filePath));
        let leafStat: Awaited<ReturnType<typeof fs.lstat>>;
        try {
          leafStat = await fs.lstat(target);
        } catch (cause) {
          if (isFileNotFound(cause)) return;
          throw cause;
        }
        if (leafStat.isDirectory() && !leafStat.isSymbolicLink()) {
          throw new Error(`Project context path is a directory: ${target}`);
        }
        await fs.rm(target, { force: true });
      },
      catch: (cause) => cause,
    });
  });
}
