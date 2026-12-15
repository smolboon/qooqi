import { buildSync } from "esbuild";
import { brotliCompressSync, constants as zlibConstants } from "node:zlib";
import { fileURLToPath } from "node:url";

// The only modules the bundler ever sees are fixed workspace dependencies.
// No artifact source or agent-specified path enters the bundle graph.
export function buildArtifactReact(): string {
  return buildSync({
    stdin: {
      contents:
        'import React from "react"; import { createRoot } from "react-dom/client"; Object.assign(window, {React, ReactDOM: {createRoot}});',
      resolveDir: fileURLToPath(new URL("../../web/", import.meta.url)),
    },
    bundle: true,
    minify: true,
    write: false,
    platform: "browser",
    define: { "process.env.NODE_ENV": '"production"' },
  }).outputFiles[0]!.text;
}

// Build-time only: packs the runtime as base64 brotli for the server bundle.
// `decodeArtifactReactRuntime` in src/artifactRenderer.ts is the inverse.
export function encodeArtifactReact(runtime: string): string {
  return brotliCompressSync(Buffer.from(runtime, "utf8"), {
    params: {
      [zlibConstants.BROTLI_PARAM_MODE]: zlibConstants.BROTLI_MODE_TEXT,
      [zlibConstants.BROTLI_PARAM_QUALITY]: zlibConstants.BROTLI_MAX_QUALITY,
    },
  }).toString("base64");
}
