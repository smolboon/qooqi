import { createHash } from "node:crypto";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";

import { CanvasId, ThreadId, WsRpcError, type DesignLayerTree } from "@qooqi/contracts";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { Effect, Layer, Stream } from "effect";
import { afterEach, describe, expect, it, vi } from "vitest";

import {
  accountCredentialsPath,
  readAccountFile,
  resolveEnvironmentId,
  resolveLanEndpoints,
} from "./accountAuth";
import { makeCanvasFontService } from "./canvasFonts";
import { makeCanvasLibraryStore } from "./canvasLibraryStore";
import { makeCanvasTurnHistory } from "./canvasTurnHistory";
import { disableCodexConfigSections, readQooqiConfigSuppressions } from "./codexProcessEnv";
import { deriveServerPaths, ServerConfig } from "./config";
import { DESIGN_CANVAS_OPT_IN_ENV } from "./designCanvasAccess";
import { editDesignLayers, patchStyles } from "./designCanvasLayers";
import { clearEditorIconInFlightCache, resolveCachedEditorIcon } from "./editorAppIcons";
import {
  readResponseJsonWithinLimit,
  readResponseTextWithinLimit,
  ResponseBodyTooLargeError,
} from "./httpResponseBounds";
import { Keybindings, KeybindingsLive } from "./keybindings";
import { enrichLocalServerProcessesWithPageTitles } from "./localServerMonitor";
import {
  archivedWorktreeHasNoOtherOwners,
  pruneExpiredManagedWorktreeSnapshots,
} from "./managedWorktrees";
import { ProjectionStateIncompleteError } from "./persistence/Errors";
import { aggregateProfileSkillUsageRows } from "./profileStats";
import { runProcess } from "./processRunner";
import {
  mapWithConcurrency,
  readCodexSessionSummary,
  readRecentClaudeUsageSamples,
} from "./providerUsageSnapshot";
import { ServerSettingsLive, ServerSettingsService } from "./serverSettings";
import { makeUsagePricingSource } from "./usagePricing";
import {
  buildGitWorkspaceIndexEntries,
  clearWorkspaceIndexCache,
  searchWorkspaceContent,
} from "./workspaceEntries";
import { toWsRpcError } from "./wsRpc";
import { exactJsonUtf8Bytes as snapshotExactJsonUtf8Bytes } from "./wsSnapshotLiveStream";
import { bufferLiveUiStream, exactJsonUtf8Bytes } from "./wsStreamBackpressure";

const tempDirs: string[] = [];

async function makeTempDir(prefix: string): Promise<string> {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

afterEach(async () => {
  vi.restoreAllMocks();
  vi.unstubAllEnvs();
  vi.unstubAllGlobals();
  clearEditorIconInFlightCache();
  await Promise.all(tempDirs.splice(0).map((dir) => fs.rm(dir, { recursive: true, force: true })));
});

describe("Wave 17 Server Root hardening & hot-path regressions", () => {
  describe("workspaceEntries content search & ASCII prefilter", () => {
    it("stops early with exact alphabetical top-K results and accurate truncation flag", async () => {
      const root = await makeTempDir("qooqi-w17-ws-");
      await fs.mkdir(path.join(root, "src"), { recursive: true });
      for (let i = 0; i < 60; i += 1) {
        const name = `src/mod_${String(i).padStart(3, "0")}.ts`;
        await fs.writeFile(
          path.join(root, name),
          `export const header_${i} = "alpha";\nexport const needleHit = ${i};\n`,
        );
      }

      clearWorkspaceIndexCache(root);
      const limited = await searchWorkspaceContent({ cwd: root, query: "NEEDLEHIT", limit: 10 });
      expect(limited.truncated).toBe(true);
      expect(limited.matches).toHaveLength(10);
      expect(limited.matches.map((match) => match.path)).toEqual(
        Array.from({ length: 10 }, (_, i) => `src/mod_${String(i).padStart(3, "0")}.ts`),
      );

      // Exact limit without an extra match must report truncated=false.
      const exactRoot = await makeTempDir("qooqi-w17-ws-exact-");
      await fs.mkdir(path.join(exactRoot, "src"), { recursive: true });
      for (let i = 0; i < 5; i += 1) {
        await fs.writeFile(path.join(exactRoot, `src/f_${i}.ts`), `const exactOnly = ${i};\n`);
      }
      for (let i = 5; i < 15; i += 1) {
        await fs.writeFile(path.join(exactRoot, `src/f_${i}.ts`), `const unrelated = ${i};\n`);
      }
      clearWorkspaceIndexCache(exactRoot);
      const exact = await searchWorkspaceContent({
        cwd: exactRoot,
        query: "exactonly",
        limit: 5,
      });
      expect(exact.truncated).toBe(false);
      expect(exact.matches).toHaveLength(5);
    });

    it("falls back to Unicode case-folding for non-ASCII buffers and rejects external symlinks", async () => {
      const root = await makeTempDir("qooqi-w17-ws-uni-");
      const outside = await makeTempDir("qooqi-w17-ws-out-");
      await fs.writeFile(path.join(outside, "secret.txt"), "leakedNeedleValue\n");
      // U+212A (KELVIN SIGN) lowercases to ASCII "k" in JS toLowerCase()
      await fs.writeFile(path.join(root, "kelvin.txt"), "prefix \u212Aeyword suffix\n");
      await fs.writeFile(path.join(root, "utf8.txt"), "café targetWord here\n");
      await fs.symlink(path.join(outside, "secret.txt"), path.join(root, "escape.txt"));

      clearWorkspaceIndexCache(root);
      const kelvin = await searchWorkspaceContent({ cwd: root, query: "keyword", limit: 10 });
      expect(kelvin.matches.map((m) => m.path)).toEqual(["kelvin.txt"]);

      const nonAsciiQuery = await searchWorkspaceContent({ cwd: root, query: "CAFÉ", limit: 10 });
      expect(nonAsciiQuery.matches.map((m) => m.path)).toEqual(["utf8.txt"]);

      const leaked = await searchWorkspaceContent({
        cwd: root,
        query: "leakedNeedleValue",
        limit: 10,
      });
      expect(leaked.matches).toEqual([]);

      const newlineQuery = await searchWorkspaceContent({
        cwd: root,
        query: "foo\nbar",
        limit: 10,
      });
      expect(newlineQuery.matches).toEqual([]);
    });

    it("sorts git workspace index entries consistently with cached Intl.Collator", () => {
      const { entries, entryCount } = buildGitWorkspaceIndexEntries([
        "z/b.ts",
        "a/c.ts",
        "a/b.ts",
        "a/b.ts",
      ]);
      expect(entryCount).toBe(5); // 2 dirs + 3 unique files
      expect(entries.map((entry) => `${entry.kind}:${entry.path}`)).toEqual([
        "directory:a",
        "directory:z",
        "file:a/b.ts",
        "file:a/c.ts",
        "file:z/b.ts",
      ]);
    });
  });

  describe("designCanvasLayers O(1) parent index & PostCSS single-parse", () => {
    it("applies mixed style, text, attribute, move, duplicate, and delete operations accurately", () => {
      const initial: DesignLayerTree = {
        roots: ["root"],
        nodes: [
          {
            id: "root",
            type: "element",
            tag: "div",
            attributes: { style: "display:flex;gap:8px" },
            children: ["boxA", "boxB"],
          },
          {
            id: "boxA",
            type: "element",
            tag: "div",
            attributes: { style: "color:#111;margin:4px;padding:8px" },
            children: ["txtA"],
          },
          { id: "txtA", type: "text", text: "Hello" },
          {
            id: "boxB",
            type: "element",
            tag: "div",
            attributes: { style: "color:#222" },
            children: [],
          },
        ],
      };

      const edited = editDesignLayers(initial, [
        {
          type: "set_styles",
          nodeId: "boxA",
          styles: { color: "#333", padding: "12px", margin: null },
        },
        { type: "set_text", nodeId: "txtA", text: "Updated" },
        { type: "set_frame_styles", styles: { background: "#fff" } },
        { type: "move", nodeId: "boxB", parentId: "root", beforeId: "boxA" },
        { type: "duplicate", nodeId: "boxB" },
        { type: "delete", nodeId: "boxB" },
      ]);

      expect(edited.frameStyle).toBe("background:#fff");
      const rootNode = edited.layers.nodes.find((node) => node.id === "root");
      expect(rootNode?.type).toBe("element");
      if (rootNode?.type === "element") {
        expect(rootNode.children).toHaveLength(2);
        expect(rootNode.children[1]).toBe("boxA");
      }
      const boxA = edited.layers.nodes.find((node) => node.id === "boxA");
      expect(boxA?.type === "element" ? boxA.attributes.style : "").toBe("color:#333;padding:12px");
      const txtA = edited.layers.nodes.find((node) => node.id === "txtA");
      expect(txtA?.type === "text" ? txtA.text : "").toBe("Updated");
    });

    it("refuses invalid HTML nesting via direct renderable token comparison", () => {
      const tree: DesignLayerTree = {
        roots: ["para"],
        nodes: [{ id: "para", type: "element", tag: "p", attributes: {}, children: [] }],
      };
      expect(() =>
        editDesignLayers(tree, [
          {
            type: "insert_layers",
            parentId: "para",
            layers: {
              roots: ["inner"],
              nodes: [{ id: "inner", type: "element", tag: "div", attributes: {}, children: [] }],
            },
          },
        ]),
      ).toThrow(/Invalid HTML layer nesting/);
    });

    it("patches duplicate existing declarations cleanly and honors rejected callback", () => {
      const rejected: string[] = [];
      const result = patchStyles(
        "color:#111;color:#222;margin:4px",
        { color: "#333", background: "url(javascript:alert(1))", margin: null },
        (prop, _val, reason) => rejected.push(`${prop}:${reason}`),
      );
      expect(result).toBe("color:#333");
      expect(rejected).toHaveLength(1);
    });
  });

  describe("profileStats linear trailing prompt block stripping", () => {
    it("strips stacked trailing blocks without quadratic regex backtracking on JSX prompts", () => {
      const jsxBody =
        "Please fix:\n" +
        "\n".repeat(300) +
        '<div className="card">\n<span>use /deploy-app </span>\n</div>\n'.repeat(10);
      const withTrailingBlocks =
        `${jsxBody}\n<pasted_text>\nignore /fake-pasted\n</pasted_text>\n\n` +
        `<terminal_context>\nignore $fake-term\n</terminal_context>   `;

      const start = performance.now();
      const usages = aggregateProfileSkillUsageRows([
        { messageId: "m1", text: withTrailingBlocks, skillsJson: null, mentionsJson: null },
        { messageId: "m2", text: jsxBody, skillsJson: null, mentionsJson: null },
      ]);
      const elapsedMs = performance.now() - start;

      expect(elapsedMs).toBeLessThan(2_000);
      expect(usages).toEqual([
        { name: "deploy-app", displayName: "$deploy-app", kind: "skill", runCount: 20 },
      ]);
    });
  });

  describe("providerUsageSnapshot Codex prefilter, chunk boundaries, and concurrency order", () => {
    it("finds token_count on line 1 across >64 KiB noise chunks and oversized lines", async () => {
      const dir = await makeTempDir("qooqi-w17-codex-usage-");
      const sessionFile = path.join(dir, "session.jsonl");
      const firstLine = JSON.stringify({
        type: "event_msg",
        timestamp: "2026-12-20T10:00:00.000Z",
        payload: {
          type: "token_count",
          info: { total_token_usage: { total_tokens: 98_765 } },
        },
      });
      const noise = JSON.stringify({
        type: "response_item",
        payload: { type: "output", text: "x".repeat(500) },
      });
      // >128 KiB of trailing noise + an oversized >1 MiB line to exercise chunk boundaries & skip logic.
      const oversized = JSON.stringify({ type: "response_item", blob: "z".repeat(1_100_000) });
      const content =
        [firstLine, ...Array.from({ length: 300 }, () => noise), oversized].join("\n") + "\n";
      await fs.writeFile(sessionFile, content);

      const summary = await readCodexSessionSummary(sessionFile);
      expect(summary?.totalTokens).toBe(98_765);
    });

    it("preserves exact index order in mapWithConcurrency", async () => {
      const items = [40, 10, 30, 5, 20];
      const mapped = await mapWithConcurrency(items, 3, async (ms) => {
        await new Promise((resolve) => setTimeout(resolve, ms));
        return ms * 2;
      });
      expect(mapped).toEqual([80, 20, 60, 10, 40]);
    });

    it("aggregates Claude usage samples cleanly", async () => {
      const dir = await makeTempDir("qooqi-w17-claude-usage-");
      const projDir = path.join(dir, "proj-a");
      await fs.mkdir(projDir, { recursive: true });
      const nowIso = new Date().toISOString();
      await fs.writeFile(
        path.join(projDir, "sess.jsonl"),
        `${JSON.stringify({
          type: "assistant",
          timestamp: nowIso,
          sessionId: "sess-1",
          requestId: "req-1",
          message: {
            id: "msg-1",
            model: "claude-sonnet-4-6",
            usage: { input_tokens: 100, output_tokens: 50 },
          },
        })}\n`,
      );
      const samples = await readRecentClaudeUsageSamples(dir);
      expect(samples).toHaveLength(1);
      expect(samples[0]?.totalTokens).toBe(150);
    });
  });

  describe("wsStreamBackpressure exactJsonUtf8Bytes & wsRpc hoisted schemas", () => {
    it("measures exact UTF-8 JSON bytes without calling JSON.stringify in failing backpressure streams", async () => {
      const payloads = [
        { a: "hello world", n: 42, ok: true, empty: null },
        { text: 'quote " and \\ slash\nline\t\u0001', emoji: "🚀", multi: "café 日本語" },
        { list: [1, -999, undefined, { nested: "value".repeat(20) }] },
      ];
      for (const sample of payloads) {
        expect(exactJsonUtf8Bytes(sample)).toBe(Buffer.byteLength(JSON.stringify(sample)));
        expect(snapshotExactJsonUtf8Bytes(sample)).toBe(exactJsonUtf8Bytes(sample));
      }

      const stringifySpy = vi.spyOn(JSON, "stringify");
      const stream = bufferLiveUiStream(
        Stream.fromIterable([
          { kind: "chunk", data: "a".repeat(40) },
          { kind: "chunk", data: "b".repeat(40) },
        ]),
        { overflowStrategy: "fail", capacity: 10, maxSerializedBytes: 10_000 },
      );
      const collected = await Effect.runPromise(Stream.runCollect(stream));
      expect(collected).toHaveLength(2);
      expect(stringifySpy).not.toHaveBeenCalled();
    });

    it("preserves WsRpcError and classifies ProjectionStateIncompleteError with hoisted guards", () => {
      const existing = new WsRpcError({ message: "already rpc", code: "CUSTOM" });
      expect(toWsRpcError(existing, "fallback")).toBe(existing);

      const incomplete = new ProjectionStateIncompleteError({
        missingProjectors: ["projection.hot"],
        knownProjectors: [],
      });
      const mapped = toWsRpcError(incomplete, "fallback");
      expect(mapped.code).toBe("ORCHESTRATION_PROJECTION_STATE_INCOMPLETE");
      expect(mapped.retryable).toBe(false);
    });
  });

  describe("codexProcessEnv suppression bounds & TOML escape parsing", () => {
    it("rejects symlinked or oversized suppression marker files", async () => {
      const dir = await makeTempDir("qooqi-w17-codex-env-");
      const target = path.join(dir, "real-marker.json");
      const link = path.join(dir, "link-marker.json");
      const huge = path.join(dir, "huge-marker.json");
      await fs.writeFile(
        target,
        JSON.stringify({ version: 1, sectionHeaders: ['[plugins."browser"]'] }),
      );
      await fs.symlink(target, link);
      await fs.writeFile(huge, " ".repeat(70 * 1024));

      expect(await readQooqiConfigSuppressions(target)).toEqual(['[plugins."browser"]']);
      expect(await readQooqiConfigSuppressions(link)).toEqual([]);
      expect(await readQooqiConfigSuppressions(huge)).toEqual([]);
    });

    it("parses TOML unicode escapes in quoted plugin headers without dynamic regex construction", () => {
      const config = '[plugins."\\u0062rowser"]\nenabled = true\n';
      const updated = disableCodexConfigSections(config, ['[plugins."browser"]']);
      expect(updated).toContain("enabled = false");
    });
  });

  describe("file store symlink & size bounds", () => {
    it("canvasLibraryStore rejects symlinked work files and restores frame order cleanly", async () => {
      vi.stubEnv(DESIGN_CANVAS_OPT_IN_ENV, "1");
      const stateDir = await makeTempDir("qooqi-w17-canvas-");
      const outsideDir = await makeTempDir("qooqi-w17-canvas-out-");
      const store = makeCanvasLibraryStore(stateDir);
      const workId = CanvasId.makeUnsafe("work-symlink-guard");
      const created = await store.create({ id: workId, title: "Safe Work" });
      expect(created.id).toBe(workId);

      // Replace a second work's storage file with a symlink pointing outside the library.
      const symlinkWorkId = CanvasId.makeUnsafe("work-symlink-target");
      const hash = createHash("sha256").update(symlinkWorkId).digest("hex");
      const outsideJson = path.join(outsideDir, "outside.json");
      await fs.writeFile(outsideJson, JSON.stringify({ ...created, id: symlinkWorkId }));
      await fs.symlink(
        outsideJson,
        path.join(stateDir, "design-canvases", "library", `${hash}.json`),
      );

      await expect(store.get(symlinkWorkId)).rejects.toThrow(/regular file/i);
    });

    it("canvasTurnHistory rejects symlinked history files while returning empty for ENOENT", async () => {
      const stateDir = await makeTempDir("qooqi-w17-history-");
      const outsideDir = await makeTempDir("qooqi-w17-history-out-");
      const history = makeCanvasTurnHistory(stateDir);
      const threadMissing = ThreadId.makeUnsafe("thread-missing");
      expect(await history.list(threadMissing)).toEqual([]);

      const threadLink = ThreadId.makeUnsafe("thread-link");
      const hash = createHash("sha256").update(threadLink).digest("hex");
      const historyDir = path.join(stateDir, "design-canvases", "history");
      await fs.mkdir(historyDir, { recursive: true });
      const outsideFile = path.join(outsideDir, "hist.json");
      await fs.writeFile(
        outsideFile,
        JSON.stringify({ version: 1, threadId: threadLink, entries: [] }),
      );
      await fs.symlink(outsideFile, path.join(historyDir, `${hash}.json`));

      await expect(history.list(threadLink)).rejects.toThrow(/regular file/i);
    });

    it("canvasFonts ignores symlinked cached catalog files", async () => {
      const stateDir = await makeTempDir("qooqi-w17-fonts-");
      const outsideDir = await makeTempDir("qooqi-w17-fonts-out-");
      const fontsDir = path.join(stateDir, "design-canvases", "fonts");
      await fs.mkdir(fontsDir, { recursive: true });
      const outsideCatalog = path.join(outsideDir, "catalog.json");
      await fs.writeFile(
        outsideCatalog,
        JSON.stringify({
          version: 1,
          fetchedAt: Date.now(),
          families: [
            { family: "Inter", category: "sans-serif", axis: null, upright: [400], italic: [] },
          ],
        }),
      );
      await fs.symlink(outsideCatalog, path.join(fontsDir, "catalog.json"));

      const service = makeCanvasFontService({
        stateDir,
        http: {
          request: async () => {
            throw new Error("offline");
          },
        },
      });
      const result = await service.catalog();
      expect(result).toEqual({ families: [], available: false });
    });

    it("accountAuth rejects symlinked and oversized account, environment-id, and runtime-state files", async () => {
      const baseDir = await makeTempDir("qooqi-w17-acct-");
      const outsideDir = await makeTempDir("qooqi-w17-acct-out-");
      const realAccount = path.join(outsideDir, "account.json");
      await fs.writeFile(
        realAccount,
        JSON.stringify({
          accountUrl: "https://accounts.example.com",
          workosClientId: "client_1",
          workosApiUrl: "https://api.workos.example",
        }),
      );
      await fs.symlink(realAccount, accountCredentialsPath(baseDir));
      expect(await readAccountFile(baseDir)).toBeUndefined();

      await fs.unlink(accountCredentialsPath(baseDir));
      await fs.writeFile(accountCredentialsPath(baseDir), " ".repeat(300 * 1024));
      expect(await readAccountFile(baseDir)).toBeUndefined();

      // Runtime state symlink returns no LAN endpoints.
      const paths = await Effect.runPromise(
        deriveServerPaths(baseDir, undefined).pipe(Effect.provide(NodeServices.layer)),
      );
      await fs.mkdir(path.dirname(paths.serverRuntimeStatePath), { recursive: true });
      const realState = path.join(outsideDir, "state.json");
      await fs.writeFile(
        realState,
        JSON.stringify({ host: "192.168.1.10", origin: "http://192.168.1.10:3773", port: 3773 }),
      );
      await fs.symlink(realState, paths.serverRuntimeStatePath);
      expect(await resolveLanEndpoints(baseDir)).toEqual([]);

      // Environment-id file symlink is not read back as a persisted id.
      const envDir = await makeTempDir("qooqi-w17-envid-");
      const envPaths = await Effect.runPromise(
        deriveServerPaths(envDir, undefined).pipe(Effect.provide(NodeServices.layer)),
      );
      await fs.mkdir(path.dirname(envPaths.environmentIdPath), { recursive: true });
      const outsideEnvId = path.join(outsideDir, "env-id");
      await fs.writeFile(outsideEnvId, "external-id\n");
      await fs.symlink(outsideEnvId, envPaths.environmentIdPath);
      await expect(resolveEnvironmentId(envDir)).rejects.toThrow();
    });

    it("usagePricing ignores symlinked cached price tables", async () => {
      const stateDir = await makeTempDir("qooqi-w17-pricing-");
      const outsideDir = await makeTempDir("qooqi-w17-pricing-out-");
      await fs.mkdir(path.join(stateDir, "usage-pricing"), { recursive: true });
      const outsidePrices = path.join(outsideDir, "prices.json");
      await fs.writeFile(
        outsidePrices,
        JSON.stringify({ fetchedAt: new Date().toISOString(), document: {} }),
      );
      await fs.symlink(outsidePrices, path.join(stateDir, "usage-pricing", "litellm-prices.json"));

      const source = makeUsagePricingSource({
        stateDir,
        fetchDocument: async () => {
          throw new Error("network disabled");
        },
      });
      const table = await source.load();
      expect(table.status).toBe("unavailable");
    });

    it("serverSettings and keybindings reject oversized config files", async () => {
      const baseDir = await makeTempDir("qooqi-w17-cfg-");
      const paths = await Effect.runPromise(
        deriveServerPaths(baseDir, undefined).pipe(Effect.provide(NodeServices.layer)),
      );
      await fs.mkdir(path.dirname(paths.settingsPath), { recursive: true });
      await fs.writeFile(paths.settingsPath, " ".repeat(4 * 1024 * 1024 + 64));
      await fs.writeFile(paths.keybindingsConfigPath, " ".repeat(1024 * 1024 + 64));

      const configLayer = ServerConfig.layerTest(process.cwd(), baseDir, {
        settingsPath: paths.settingsPath,
        keybindingsConfigPath: paths.keybindingsConfigPath,
      });

      const settingsLayer = ServerSettingsLive.pipe(
        Layer.provide(configLayer),
        Layer.provide(NodeServices.layer),
      );

      await expect(
        Effect.runPromise(
          Effect.gen(function* () {
            const service = yield* ServerSettingsService;
            yield* service.start;
          }).pipe(Effect.provide(settingsLayer)),
        ),
      ).rejects.toThrow(/exceeds/i);

      const kbLayer = KeybindingsLive.pipe(
        Layer.provide(configLayer),
        Layer.provide(NodeServices.layer),
      );
      await expect(
        Effect.runPromise(
          Effect.gen(function* () {
            const kb = yield* Keybindings;
            return yield* kb.loadConfigState;
          }).pipe(Effect.provide(kbLayer)),
        ),
      ).rejects.toThrow(/exceeds/i);
    });

    it("managedWorktrees ignores symlinked snapshot manifests and memoizes owner path checks", async () => {
      const root = await makeTempDir("qooqi-w17-wt-");
      const snapshotsDir = path.join(root, "snapshots");
      const snapA = path.join(snapshotsDir, "thread-a-1234567890ab");
      const outside = path.join(root, "outside-manifest.json");
      await fs.mkdir(snapA, { recursive: true });
      await fs.writeFile(outside, JSON.stringify({ createdAt: "2020-01-01T00:00:00.000Z" }));
      await fs.symlink(outside, path.join(snapA, "snapshot.json"));

      const pruned = await Effect.runPromise(
        pruneExpiredManagedWorktreeSnapshots({ snapshotsDir, now: Date.now() }),
      );
      // Symlinked manifest is ignored, so snapshot is conservatively kept.
      expect(pruned).toEqual([]);

      const wtPath = path.join(root, "wt-1");
      await fs.mkdir(wtPath, { recursive: true });
      const soleOwner = await Effect.runPromise(
        archivedWorktreeHasNoOtherOwners({
          worktreePath: wtPath,
          threadId: "owner-1",
          threads: [
            { id: "owner-1", worktreePath: wtPath, associatedWorktreePath: wtPath },
            {
              id: "other-2",
              worktreePath: path.join(root, "missing-wt"),
              associatedWorktreePath: path.join(root, "missing-wt"),
            },
          ],
        }),
      );
      expect(soleOwner).toBe(true);
    });
  });

  describe("editorAppIcons, localServerMonitor, httpResponseBounds, and unref timers", () => {
    it("editorAppIcons skips oversized .desktop files and resolves valid Linux desktop icons cleanly", async () => {
      const root = await makeTempDir("qooqi-w17-icons-");
      const dataHome = path.join(root, "share");
      const appsDir = path.join(dataHome, "applications");
      const iconsDir = path.join(dataHome, "icons");
      const cacheDir = path.join(root, "cache");
      await fs.mkdir(appsDir, { recursive: true });
      await fs.mkdir(iconsDir, { recursive: true });

      // Oversized .desktop file should be skipped safely.
      await fs.writeFile(
        path.join(appsDir, "oversized.desktop"),
        `[Desktop Entry]\nName=Cursor\nIcon=cursor\n# ${"a".repeat(300 * 1024)}\n`,
      );
      await fs.writeFile(
        path.join(appsDir, "cursor.desktop"),
        "[Desktop Entry]\nName=Cursor\nExec=cursor %F\nIcon=cursor-icon\n",
      );
      await fs.writeFile(path.join(iconsDir, "cursor-icon.svg"), "<svg></svg>");

      const resolved = await resolveCachedEditorIcon({
        editorId: "cursor",
        cacheDir,
        platform: "linux",
        env: { HOME: root, XDG_DATA_HOME: dataHome, XDG_DATA_DIRS: "" },
      });
      expect(resolved?.contentType).toBe("image/svg+xml");
      expect(resolved?.path.startsWith(cacheDir)).toBe(true);
    });

    it("localServerMonitor releases stream reader lock after reading response prefix", async () => {
      const chunks = [
        new TextEncoder().encode("<html><head><title>Wave17 Demo</title></head><body>"),
        new TextEncoder().encode("x".repeat(40_000)),
      ];
      let index = 0;
      const body = new ReadableStream<Uint8Array>({
        pull(controller) {
          if (index < chunks.length) {
            controller.enqueue(chunks[index++]!);
          } else {
            controller.close();
          }
        },
      });
      const fakeResponse = new Response(body, {
        status: 200,
        headers: { "content-type": "text/html; charset=utf-8" },
      });
      vi.stubGlobal(
        "fetch",
        vi.fn(async () => fakeResponse),
      );

      const enriched = await enrichLocalServerProcessesWithPageTitles([
        {
          id: "999999:5173",
          pid: 999999,
          command: "vite",
          args: "vite",
          displayName: "Vite",
          cwd: "/tmp",
          ports: [5173],
          addresses: [
            { family: "tcp4", host: "127.0.0.1", port: 5173, url: "http://127.0.0.1:5173" },
          ],
          isStoppable: false,
        },
      ]);
      expect(enriched[0]?.pageTitle).toBe("Wave17 Demo");
      expect(fakeResponse.body?.locked).toBe(false);
    });

    it("httpResponseBounds decodes bounded text/JSON and rejects oversized bodies", async () => {
      const okJson = new Response(JSON.stringify({ ok: true, label: "café" }), {
        headers: { "content-type": "application/json" },
      });
      expect(await readResponseJsonWithinLimit(okJson, 1024)).toEqual({ ok: true, label: "café" });

      const okText = new Response("hello UTF-8 🚀");
      expect(await readResponseTextWithinLimit(okText, 1024)).toBe("hello UTF-8 🚀");

      const tooBig = new Response("a".repeat(2048));
      await expect(readResponseTextWithinLimit(tooBig, 64)).rejects.toBeInstanceOf(
        ResponseBodyTooLargeError,
      );
    });

    it("processRunner unrefs its timeout timer so idle shutdown is never pinned", async () => {
      const unrefSpy = vi.fn();
      const realSetTimeout = globalThis.setTimeout;
      vi.spyOn(globalThis, "setTimeout").mockImplementation(((
        ...args: Parameters<typeof setTimeout>
      ) => {
        const handle = realSetTimeout(...args);
        const origUnref = handle.unref.bind(handle);
        handle.unref = () => {
          unrefSpy();
          return origUnref();
        };
        return handle;
      }) as typeof setTimeout);

      const res = await runProcess(process.execPath, ["-e", "process.stdout.write('ok')"], {
        timeoutMs: 5_000,
      });
      expect(res.stdout).toBe("ok");
      expect(unrefSpy).toHaveBeenCalled();
    });
  });
});
