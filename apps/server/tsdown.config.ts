// FILE: tsdown.config.ts
// Purpose: Builds the Qooqi server CLI and controls diagnostic source maps.
// Layer: Server build config
// Depends on: tsdown.

import { createHash } from "node:crypto";
import * as fs from "node:fs";
import * as path from "node:path";
import { fileURLToPath } from "node:url";

import { buildArtifactReact, encodeArtifactReact } from "./scripts/buildArtifactReact.ts";
import { defineConfig } from "tsdown";
import serverPackageJson from "./package.json" with { type: "json" };

const sourcemapEnv = process.env.QOOQI_SERVER_SOURCEMAP?.trim().toLowerCase();
const buildSourcemap = sourcemapEnv === "1" || sourcemapEnv === "true";
const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../..");
const migrationRuntimeSource = fs.readFileSync(
  path.join(repoRoot, "apps/server/src/persistence/Migrations.ts"),
  "utf8",
);
const migrationRuntimeSourceDigest = createHash("sha256")
  .update(migrationRuntimeSource, "utf8")
  .digest("hex");
// Only the published bin entries run as executables; worker, smoke, and lazy
// chunks are loaded by Node directly and do not need a shebang line.
const executableEntryFiles = new Set(
  Object.values(serverPackageJson.bin).map((binPath) => path.basename(binPath)),
);

const POSTCSS_DISABLED_MODULE_PREFIX = "\0qooqi-postcss-disabled:";
const POSTCSS_IMPORTER_RE = /[\\/]node_modules[\\/]postcss[\\/]/u;

// PostCSS is only used via `postcss/lib/parse` to inspect CSS declarations and
// `@font-face` rules (never `process()`, source maps, or ANSI terminal syntax
// highlighting). PostCSS itself declares these three modules optional in its
// `package.json#browser` map and guards them at runtime (`sourceMapAvailable`,
// `if (terminalHighlight)`). Disabling them drops `source-map-js` (~28 KiB),
// `previous-map`, and `terminal-highlight`/`picocolors` from the server bundle.
const postcssParseOnlyPlugin = {
  name: "qooqi-postcss-parse-only",
  resolveId(source: string, importer?: string) {
    if (!importer || !POSTCSS_IMPORTER_RE.test(importer)) return null;
    if (
      source === "source-map-js" ||
      source === "./previous-map" ||
      source === "./terminal-highlight"
    ) {
      return `${POSTCSS_DISABLED_MODULE_PREFIX}${source}`;
    }
    return null;
  },
  load(id: string) {
    if (!id.startsWith(POSTCSS_DISABLED_MODULE_PREFIX)) return null;
    const target = id.slice(POSTCSS_DISABLED_MODULE_PREFIX.length);
    if (target === "./terminal-highlight") {
      // `css-syntax-error.js` checks `if (terminalHighlight)` (truthiness).
      return "module.exports = null;";
    }
    return "module.exports = {};";
  },
};

// package.json is the single source of truth for what ships unbundled. tsdown keeps
// `dependencies` external, and the desktop stage installs exactly those into
// app.asar; every devDependency (Effect, the MCP and ACP SDKs, zod, x509, parse5,
// jose, ...) is bundled and tree-shaken, with dynamic imports kept as lazy chunks.
// Keep a package in `dependencies` only when it must stay a real file: native
// addons (node-pty), shipped helper binaries (open's xdg-open), files read at
// runtime (typescript's lib.*.d.ts, the Claude SDK resolved for a child process),
// singletons shared with desktop (undici, ws), or lazy loads kept off cold boot
// (yaml). None of them imports Effect; a second Effect copy would break service
// identity, so a new external dependency must not either.

export default defineConfig({
  entry: {
    index: "src/index.ts",
    restoreMigrationBackup: "src/restoreMigrationBackup.ts",
    compactDatabase: "src/compactDatabase.ts",
    runtimeDependencySmoke: "src/runtimeDependencySmoke.ts",
    editorDiscoveryWorker: "src/editorDiscoveryWorker.ts",
    languageWorker: "src/editor/languageWorker.ts",
  },
  format: ["esm"],
  outDir: "dist",
  plugins: [postcssParseOnlyPlugin],
  // Prefer a package's ES module build over its CommonJS `main` when it has no
  // `exports` map. Today this only changes the lazy remote-TLS certificate chunk
  // (@peculiar/x509, its asn1 schemas, and tsyringe), whose ESM builds tree-shake
  // about 110 KiB smaller. Vitest already resolves these packages the same way.
  inputOptions: { resolve: { mainFields: ["module", "main"] } },
  // Bun builtins only resolve at runtime under Bun; MigrationBackup.ts guards
  // the import behind a `process.versions.bun` check.
  // The Pi SDK stays out of the bundle: the provider resolves it from the
  // user's `pi` CLI install at runtime (piSdkImports.ts).
  external: [/^bun:/u, /^@earendil-works\//u],
  minify: true,
  sourcemap: buildSourcemap,
  // `effect` imports `yaml`, `toml`, `ini` (in CLI Primitive.fileParsers) and
  // `msgpackr` (in RpcSerialization.msgPack / layerMsgPack), and `@opencode-ai/sdk`
  // imports `cross-spawn` (in createOpencodeServer). None of those bindings are
  // used by the server, and `diff` is pure ESM (only structuredPatch/formatPatch
  // are used). Marking these pure packages side-effect-free lets Rolldown drop
  // dead transitive code and avoids keeping a dead `import "yaml"` or bare
  // `import "module"` on the cold boot path.
  treeshake: {
    moduleSideEffects: [
      { test: /^yaml$/u, external: true, sideEffects: false },
      {
        test: /[\\/]node_modules[\\/](toml|ini|msgpackr|msgpackr-extract|node-gyp-build-optional-packages|detect-libc|cross-spawn|which|isexe|diff)[\\/]/u,
        sideEffects: false,
      },
    ],
  },
  define: {
    // The artifact React runtime is page data, not server code: ship it
    // brotli-compressed and inflate it on the first JSX artifact render.
    __QOOQI_ARTIFACT_REACT_BR__: JSON.stringify(encodeArtifactReact(buildArtifactReact())),
    __QOOQI_MIGRATION_RUNTIME_SOURCE_DIGEST__: JSON.stringify(migrationRuntimeSourceDigest),
  },
  clean: true,
  noExternal: (id) => id.startsWith("@qooqi/"),
  inlineOnly: false,
  // Rolldown's per-chunk hook, not tsdown's `banner`: tsdown 0.20 evaluates a
  // `banner` function once and reuses its result for every chunk. tsdown still
  // marks entries that start with a shebang executable.
  outputOptions: {
    postBanner: (chunk) =>
      chunk.isEntry && executableEntryFiles.has(chunk.fileName) ? "#!/usr/bin/env node\n" : "",
  },
});
