#!/usr/bin/env node
// FILE: run-remote-policy-tests.mjs
// Purpose: Runs the remote-connection policy tests on Node 24, not Bun.
// Layer: CI and local server check

import { spawnSync } from "node:child_process";
import { existsSync, readFileSync, realpathSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const repoRoot = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const nodeMajor = Number(process.versions.node.split(".")[0]);

if (process.versions.bun || nodeMajor !== 24) {
  const runtime = process.versions.bun
    ? `bun ${process.versions.bun} (node ${process.versions.node})`
    : `node ${process.versions.node}`;
  console.error(
    `Remote policy tests require Node 24. This process is ${runtime}. Use the version in .nvmrc and run: node scripts/run-remote-policy-tests.mjs`,
  );
  process.exit(1);
}

function resolveVitestEntry() {
  for (const packageRoot of [repoRoot, join(repoRoot, "apps/server")]) {
    const manifestPath = join(packageRoot, "node_modules/vitest/package.json");
    if (!existsSync(manifestPath)) continue;
    const pkg = JSON.parse(readFileSync(manifestPath, "utf8"));
    const bin = typeof pkg.bin === "string" ? pkg.bin : pkg.bin?.vitest;
    if (!bin) continue;
    return realpathSync(join(dirname(manifestPath), bin));
  }
  return null;
}

const vitestEntry = resolveVitestEntry();
if (!vitestEntry) {
  console.error("Could not resolve vitest. Run bun install from the repository root.");
  process.exit(1);
}

const child = spawnSync(
  process.execPath,
  [vitestEntry, "run", "--config", "vitest.config.ts", "src/remoteFeaturePolicy.test.ts"],
  {
    cwd: join(repoRoot, "apps/server"),
    stdio: "inherit",
    env: { ...process.env, QOOQI_REMOTE_POLICY_RUNTIME: "node24" },
  },
);

if (child.error) {
  console.error(child.error.message);
  process.exit(1);
}
process.exit(child.status ?? 1);
