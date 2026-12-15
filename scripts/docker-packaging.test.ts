// FILE: docker-packaging.test.ts
// Purpose: Validates Dockerfile, .dockerignore, Docker Compose, GHCR CI workflow, and self-hosting docs.
// Layer: Repository packaging tests
// Depends on: Dockerfile, .dockerignore, deploy/docker/*, .github/workflows/docker-image.yml, docs/self-hosting.md.

import { existsSync, readFileSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { CLOUDFLARED_ASSETS, CLOUDFLARED_VERSION } from "@qooqi/shared/cloudflared";
import { describe, expect, it } from "vitest";
import YAML from "yaml";

const repoRoot = fileURLToPath(new URL("..", import.meta.url));
const readRepoFile = (relPath: string) => readFileSync(resolve(repoRoot, relPath), "utf8");

describe("Dockerfile", () => {
  const dockerfile = readRepoFile("Dockerfile");

  it("uses multi-stage Node 24 builds matching .mise.toml and builds contracts, web, and server", () => {
    const mise = readRepoFile(".mise.toml");
    expect(mise).toMatch(/node\s*=\s*"24\./);

    expect(dockerfile).toContain("FROM --platform=$BUILDPLATFORM node:24-slim AS builder");
    expect(dockerfile).toContain("FROM node:24-slim AS prod-deps");
    expect(dockerfile).toContain("FROM node:24-slim AS runtime");
    expect(dockerfile).toContain("bun run --cwd packages/contracts build");
    expect(dockerfile).toContain("bun run --cwd apps/web build");
    expect(dockerfile).toContain("bun run --cwd apps/server build");
    expect(dockerfile).toContain("node apps/server/scripts/cli.ts pack");
  });

  it("installs required runtime tools and optional multi-arch cloudflared with pinned digests", () => {
    expect(dockerfile).toContain("tini");
    expect(dockerfile).toContain("ca-certificates");
    expect(dockerfile).toContain("git");
    expect(dockerfile).toContain("curl");
    expect(dockerfile).toContain("ARG INSTALL_CLOUDFLARED=true");
    expect(dockerfile).toContain(`ARG CLOUDFLARED_VERSION=${CLOUDFLARED_VERSION}`);
    expect(dockerfile).toContain(
      `ARG CLOUDFLARED_SHA256_AMD64=${CLOUDFLARED_ASSETS["linux-x64"]!.sha256}`,
    );
    expect(dockerfile).toContain(
      `ARG CLOUDFLARED_SHA256_ARM64=${CLOUDFLARED_ASSETS["linux-arm64"]!.sha256}`,
    );
    expect(dockerfile).toContain("amd64)");
    expect(dockerfile).toContain("arm64)");
    expect(dockerfile).toContain("sha256sum -c -");
  });

  it("runs as non-root qooqi (UID/GID 10001), uses tini, mounts /data, exposes 3773, and checks /health", () => {
    expect(dockerfile).toContain("--gid 10001");
    expect(dockerfile).toContain("--uid 10001");
    expect(dockerfile).toMatch(/^USER\s+qooqi$/m);
    expect(dockerfile).toContain("QOOQI_HOME=/data");
    expect(dockerfile).toContain("QOOQI_PORT=3773");
    expect(dockerfile).toContain('VOLUME ["/data"]');
    expect(dockerfile).toMatch(/^EXPOSE\s+3773$/m);
    expect(dockerfile).toContain('ENTRYPOINT ["/usr/bin/tini", "--"]');
    expect(dockerfile).toMatch(/^HEALTHCHECK\b/m);
    expect(dockerfile).toContain("http://127.0.0.1:${QOOQI_PORT:-3773}/health");
  });

  it("avoids Electron/Xvfb bloat and contains no embedded credentials", () => {
    const runtimeStage = dockerfile.slice(dockerfile.indexOf("AS runtime"));
    expect(runtimeStage).not.toMatch(/electron|xvfb|chromium|playwright/i);
    expect(dockerfile).not.toMatch(/QOOQI_AUTH_TOKEN\s*=/);
    expect(dockerfile).not.toMatch(/TUNNEL_TOKEN\s*=/);
  });
});

describe(".dockerignore", () => {
  const lines = readRepoFile(".dockerignore")
    .split("\n")
    .map((line) => line.trim())
    .filter((line) => line.length > 0 && !line.startsWith("#"));

  it("excludes VCS, dependencies, secrets, build caches, and non-server workspaces", () => {
    for (const required of [
      ".git",
      "node_modules",
      "**/node_modules",
      ".env",
      ".env.*",
      "*.tsbuildinfo",
      ".qooqi*",
      "apps/desktop/**",
      "apps/marketing/**",
      "apps/e2e/**",
      "apps/profiles/**",
      "apps/analytics/**",
    ]) {
      expect(lines).toContain(required);
    }
  });

  it("preserves workspace package.json manifests and apps/api for frozen-lockfile builds", () => {
    for (const preserved of [
      "!apps/desktop/package.json",
      "!apps/marketing/package.json",
      "!apps/e2e/package.json",
      "!apps/profiles/package.json",
      "!apps/analytics/package.json",
    ]) {
      expect(lines).toContain(preserved);
    }
    expect(lines).not.toContain("apps/api");
    expect(lines).not.toContain("apps/api/**");
  });
});

describe("deploy/docker Compose and env template", () => {
  interface ComposeService {
    image?: string;
    restart?: string;
    read_only?: boolean;
    security_opt?: string[];
    cap_drop?: string[];
    ports?: string[];
    profiles?: string[];
    environment?: Record<string, string>;
    volumes?: string[];
    command?: string[];
    healthcheck?: { test?: string[] };
  }

  const compose = YAML.parse(readRepoFile("deploy/docker/docker-compose.yml")) as {
    services: Record<string, ComposeService>;
    volumes: Record<string, unknown>;
  };

  it("hardens the qooqi service with loopback-only port binding and no-new-privileges", () => {
    const qooqi = compose.services.qooqi!;
    expect(qooqi).toBeDefined();
    expect(qooqi.restart).toBe("unless-stopped");
    expect(qooqi.read_only).toBe(true);
    expect(qooqi.security_opt).toContain("no-new-privileges:true");
    expect(qooqi.cap_drop).toContain("ALL");
    expect(qooqi.ports).toEqual(["127.0.0.1:${QOOQI_PORT:-3773}:3773"]);
    expect(qooqi.environment?.QOOQI_HOME).toBe("/data");
    expect(qooqi.volumes).toContain("qooqi-data:/data");
    expect(qooqi.healthcheck?.test?.join(" ")).toContain("http://127.0.0.1:3773/health");
  });

  it("provides an opt-in hardened Cloudflare Tunnel sidecar passing token via env only", () => {
    const cloudflared = compose.services.cloudflared!;
    expect(cloudflared).toBeDefined();
    expect(cloudflared.profiles).toEqual(["cloudflare"]);
    expect(cloudflared.image).toBe(`cloudflare/cloudflared:${CLOUDFLARED_VERSION}`);
    expect(cloudflared.read_only).toBe(true);
    expect(cloudflared.security_opt).toContain("no-new-privileges:true");
    expect(cloudflared.cap_drop).toContain("ALL");
    expect(cloudflared.command?.join(" ")).not.toContain("--token");
    expect(cloudflared.environment?.TUNNEL_TOKEN).toContain("CLOUDFLARE_TUNNEL_TOKEN");
  });

  it("ships placeholder-only deploy/docker/.env.example with zero real secrets", () => {
    const envExample = readRepoFile("deploy/docker/.env.example");
    expect(envExample).toMatch(/^QOOQI_AUTH_TOKEN=$/m);
    expect(envExample).toMatch(/^CLOUDFLARE_TUNNEL_TOKEN=$/m);
    expect(envExample).toMatch(/^QOOQI_PORT=3773$/m);
    expect(envExample).toMatch(/^QOOQI_ALLOW_INSECURE_REMOTE=false$/m);
  });
});

describe(".github/workflows/docker-image.yml", () => {
  interface WorkflowJob {
    if?: string;
    permissions?: Record<string, string>;
    steps: Array<{
      name?: string;
      uses?: string;
      if?: string;
      with?: Record<string, unknown>;
    }>;
  }

  const workflowText = readRepoFile(".github/workflows/docker-image.yml");
  const workflow = YAML.parse(workflowText) as {
    on: {
      pull_request?: { paths?: string[] };
      push?: { tags?: string[] };
      workflow_dispatch?: unknown;
    };
    permissions: Record<string, string>;
    env: { IMAGE_NAME: string };
    jobs: Record<string, WorkflowJob>;
  };

  it("validates single-arch builds on PRs without push or packages:write permission", () => {
    expect(workflow.permissions).toEqual({});
    expect(workflow.on.pull_request?.paths).toContain("Dockerfile");
    expect(workflow.on.pull_request?.paths).toContain(".dockerignore");
    expect(workflow.env.IMAGE_NAME).toBe("ghcr.io/smolboon/qooqi-server");

    const validate = workflow.jobs.validate!;
    expect(validate.permissions).toEqual({ contents: "read" });
    const buildStep = validate.steps.find((step) =>
      step.uses?.startsWith("docker/build-push-action@"),
    );
    expect(buildStep?.with?.platforms).toBe("linux/amd64");
    expect(buildStep?.with?.push).toBe(false);
  });

  it("publishes multi-arch images strictly on v* release tags with scoped permissions", () => {
    expect(workflow.on.push?.tags).toEqual(["v*"]);
    const publish = workflow.jobs.publish!;
    expect(publish.permissions).toEqual({ contents: "read", packages: "write" });
    const buildStep = publish.steps.find((step) =>
      step.uses?.startsWith("docker/build-push-action@"),
    );
    expect(buildStep?.with?.platforms).toBe("linux/amd64,linux/arm64");
    expect(buildStep?.with?.push).toBe("${{ startsWith(github.ref, 'refs/tags/v') }}");
    expect(workflowText).not.toContain("save-modules");
  });
});

describe("docs/self-hosting.md", () => {
  const docPath = resolve(repoRoot, "docs/self-hosting.md");
  const doc = readFileSync(docPath, "utf8");

  it("covers Docker, Compose, VPS systemd install, tunneling, revocation, backups, and upgrades", () => {
    expect(doc).toContain("127.0.0.1:3773");
    expect(doc).toContain("ghcr.io/smolboon/qooqi-server");
    expect(doc).toContain("docker compose --profile cloudflare up -d");
    expect(doc).toContain("scripts/install-vps.sh");
    expect(doc).toContain("--claim-token-stdin");
    expect(doc).toContain("qooqi remote revoke --device-jkt");
    expect(doc).toContain("qooqi-compact-database");
    expect(doc).toContain("qooqi-restore-migration-backup");
  });

  it("has only valid relative internal markdown links", () => {
    const linkPattern = /\[[^\]]+\]\(([^)]+)\)/g;
    const relativeLinks: string[] = [];
    for (const match of doc.matchAll(linkPattern)) {
      const target = match[1]!;
      if (/^(https?:|mailto:|#)/i.test(target)) continue;
      const targetPath = target.split("#")[0]!;
      if (!targetPath) continue;
      relativeLinks.push(targetPath);
      const resolved = resolve(dirname(docPath), targetPath);
      expect(existsSync(resolved), `Broken relative link in docs/self-hosting.md: ${target}`).toBe(
        true,
      );
    }
    expect(relativeLinks.length).toBeGreaterThan(0);
  });
});
