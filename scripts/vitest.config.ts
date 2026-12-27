import * as path from "node:path";
import { defineConfig } from "vitest/config";

export default defineConfig({
  resolve: {
    alias: [
      {
        find: /^@qooqi\/contracts$/,
        replacement: path.resolve(import.meta.dirname, "../packages/contracts/src/index.ts"),
      },
      {
        find: /^~\//,
        replacement: `${path.resolve(import.meta.dirname, "../apps/web/src")}/`,
      },
    ],
  },
  test: {
    // Subprocess/git tests and macOS XProtect first-exec scans on temp scripts can exceed 5s under load.
    testTimeout: 30_000,
    setupFiles: [path.resolve(import.meta.dirname, "./vitest-hermetic-setup.ts")],
  },
});
