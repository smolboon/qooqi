// FILE: perfWave16Shared.test.ts
// Purpose: Deterministic, shuffle-safe parity, ReDoS, HTTP-bound, cache-bound, and micro-benchmark
//          regression tests for Wave 16 shared runtime optimizations.
// Layer: Shared runtime algorithmic & hardening tests

import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { performance } from "node:perf_hooks";

import type { DesignLayer, DesignLayerAppliedEdit, DesignLayerTree } from "@qooqi/contracts";
import { afterEach, describe, expect, it, vi } from "vitest";

import {
  AccountApiError,
  createAccountClient,
  MAX_ACCOUNT_ERROR_RESPONSE_BYTES,
  MAX_ACCOUNT_JSON_RESPONSE_BYTES,
} from "./account";
import { installCloudflared } from "./cloudflared";
import { parseCodexConfigActiveProviderEnvKey } from "./codexConfig";
import { applyDesignLayerEdits } from "./designCanvasLayers";
import { redactDiagnosticText } from "./diagnosticsRedaction";
import { describeErrorMessage } from "./errorMessages";
import { markdownFirstLine, markdownToPlainText } from "./markdownPlainText";
import { filesOutsideMateScope, MAX_MATE_GLOB_CACHE_ENTRIES, mateScopePathMatches } from "./mates";

afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

function measureMedianMs(fn: () => void, warmup = 1, runs = 5): number {
  for (let i = 0; i < warmup; i += 1) fn();
  const samples: number[] = [];
  for (let i = 0; i < runs; i += 1) {
    const t0 = performance.now();
    fn();
    samples.push(performance.now() - t0);
  }
  samples.sort((a, b) => a - b);
  return samples[Math.floor(samples.length / 2)]!;
}

describe("Wave 16 shared performance, bounds, and parity", () => {
  it("markdownToPlainText and markdownFirstLine preserve edge-case parity with fast paths", () => {
    expect(markdownToPlainText("Plain prose without any formatting characters")).toBe(
      "Plain prose without any formatting characters",
    );
    // Exact emphasis pass ordering: `__*foo*__` strips `__` then `*`.
    expect(markdownToPlainText("__*nested emphasis*__ and ~~struck~~")).toBe(
      "nested emphasis and struck",
    );
    // Images, double-bang images, and broken outer bracket wrapping an inner valid link.
    expect(markdownToPlainText("!![alt](https://example.com/a.png)")).toBe("!");
    expect(markdownToPlainText("![[inner](https://example.com)](broken")).toBe("![inner](broken");
    expect(markdownToPlainText("Escaped \\*literal\\* and ``code `tick` span``")).toBe(
      "Escaped *literal* and code `tick` span",
    );
    expect(markdownToPlainText("> ```ts\n> const a = 1;\n> ```\n> after")).toBe(
      "const a = 1; after",
    );
    // Lazy reference resolution in markdownFirstLine.
    expect(
      markdownFirstLine(
        "Read [the guide][g] first.\n\n```ts\nconst x = 1;\n```\n\n[g]: https://example.com/guide",
      ),
    ).toBe("Read the guide first.");
    expect(
      markdownFirstLine("Keep [unmatched] literal.\n\n```\n[unmatched]: https://x.dev\n```"),
    ).toBe("Keep [unmatched] literal.");

    const plainMsg =
      "I updated the orchestration reducer to skip unchanged threads and verified all unit tests pass under shuffled execution order.";
    const richMsg =
      "See [the pull request](https://example.com/pr/1) and `runCheck()` for **details**.\n\n```ts\nconst x = 1;\n```\n\n- Fixed _alignment_\n- Added `cache`\n";
    const largeMd = `Summary of the change for the release notes.\n\n${"```ts\nconst line = 1234567890;\n".repeat(400)}\`\`\`\n\n${"More prose here.\n".repeat(100)}`;

    const plainMs = measureMedianMs(() => {
      let acc = 0;
      for (let i = 0; i < 5_000; i += 1) acc += markdownToPlainText(plainMsg).length;
      expect(acc).toBe(5_000 * plainMsg.length);
    });
    const richMs = measureMedianMs(() => {
      let acc = 0;
      for (let i = 0; i < 2_000; i += 1) acc += markdownToPlainText(richMsg).length;
      expect(acc).toBeGreaterThan(0);
    });
    const firstLineMs = measureMedianMs(() => {
      let acc = 0;
      for (let i = 0; i < 500; i += 1) acc += markdownFirstLine(largeMd).length;
      expect(acc).toBe(500 * "Summary of the change for the release notes.".length);
    });
    expect(firstLineMs).toBeLessThan(200);
    console.info(
      `[perfWave16Shared] markdownToPlainText(5k plain)=${plainMs.toFixed(2)}ms | markdownToPlainText(2k rich)=${richMs.toFixed(2)}ms | markdownFirstLine(500x12KB)=${firstLineMs.toFixed(2)}ms`,
    );
  });

  it("mates glob matching eliminates catastrophic ReDoS, bounds globCache, and matches exact semantics", () => {
    // Parity across glob features.
    expect(mateScopePathMatches("apps/web/src/App.tsx", ["apps/web/**/*.tsx"])).toBe(true);
    expect(mateScopePathMatches("apps/web/App.tsx", ["apps/web/**/*.tsx"])).toBe(true);
    expect(mateScopePathMatches("apps/web/App.ts", ["apps/web/**/*.tsx"])).toBe(false);
    expect(mateScopePathMatches("a/x/y/b/z/c1.ts", ["a/**/b/**/c?.ts"])).toBe(true);
    expect(mateScopePathMatches("a/b/c1.ts", ["a/**/b/**/c?.ts"])).toBe(true);
    expect(mateScopePathMatches("a/b/c12.ts", ["a/**/b/**/c?.ts"])).toBe(false);
    expect(mateScopePathMatches("apps\\web\\src\\a.ts", ["apps/web/**"])).toBe(true);
    expect(mateScopePathMatches("apps/web/a.ts", ["   ", "./apps/web/"])).toBe(true);
    expect(filesOutsideMateScope(["a.ts", "b.ts"], ["   "])).toEqual(["a.ts", "b.ts"]);

    // Adversarial multi-globstar and multi-star patterns complete in linear/polynomial time.
    const adversarialGlobstar = `${"**/".repeat(40)}foo.ts`;
    const adversarialPath = `${"a/".repeat(45)}bar.ts`;
    const adversarialStar = `${"*a".repeat(20)}b`;
    const redosMs = measureMedianMs(
      () => {
        expect(mateScopePathMatches(adversarialPath, [adversarialGlobstar])).toBe(false);
        expect(mateScopePathMatches(`${"a".repeat(40)}c`, [adversarialStar])).toBe(false);
      },
      0,
      3,
    );
    expect(redosMs).toBeLessThan(100);

    // Exercise > MAX_MATE_GLOB_CACHE_ENTRIES unique globs cleanly (LRU eviction stays bounded).
    for (let i = 0; i < MAX_MATE_GLOB_CACHE_ENTRIES + 64; i += 1) {
      expect(mateScopePathMatches(`pkg/mod-${i}/index.ts`, [`pkg/mod-${i}/*.ts`])).toBe(true);
    }

    const files = Array.from({ length: 5_000 }, (_, i) => `apps/web/src/components/Comp${i}.tsx`);
    const globs = [
      "./apps/server/**",
      "packages/contracts/**",
      "apps/desktop/**",
      "docs/**",
      "./scripts/**",
      "apps/api/**",
      "apps/analytics/**",
      "packages/shared/src/outbound*.ts",
      "apps/marketing/**",
      "packages/cli/**",
      "apps/web/src/lib/**/*.test.ts",
      "apps/web/src/components/**/*.tsx",
    ];
    const batchMs = measureMedianMs(() => {
      expect(filesOutsideMateScope(files, globs)).toEqual([]);
    });
    console.info(
      `[perfWave16Shared] filesOutsideMateScope(5k x 12)=${batchMs.toFixed(2)}ms | adversarial glob=${redosMs.toFixed(2)}ms`,
    );
  });

  it("redactDiagnosticText handles PEM blocks in linear O(N) time without ReDoS", () => {
    const valid =
      "prefix -----BEGIN RSA PRIVATE KEY-----\nSECRET1\n-----END RSA PRIVATE KEY----- middle -----BEGIN PRIVATE KEY-----\nSECRET2\n-----END PRIVATE KEY----- suffix";
    expect(redactDiagnosticText(valid, { maxLength: 4096 })).toBe(
      "prefix [redacted private key] middle [redacted private key] suffix",
    );

    const mixedUnclosed =
      "-----BEGIN lowercase PRIVATE KEY----- -----BEGIN EC PRIVATE KEY-----body-----END EC PRIVATE KEY----- tail -----BEGIN PRIVATE KEY----- unclosed";
    expect(redactDiagnosticText(mixedUnclosed, { maxLength: 4096 })).toBe(
      "-----BEGIN lowercase PRIVATE KEY----- [redacted private key] tail -----BEGIN PRIVATE KEY----- unclosed",
    );

    // Adversarial: 4,000 unclosed BEGIN markers (with an earlier END marker before them).
    const adversarialPem = `-----END PRIVATE KEY----- ${"-----BEGIN PRIVATE KEY----- ".repeat(4_000)}`;
    const pemMs = measureMedianMs(
      () => {
        const out = redactDiagnosticText(adversarialPem, { maxLength: 2048 });
        expect(out.length).toBeLessThanOrEqual(2048);
      },
      0,
      3,
    );
    expect(pemMs).toBeLessThan(100);
    console.info(`[perfWave16Shared] redactDiagnosticText(4k unclosed PEM)=${pemMs.toFixed(2)}ms`);
  });

  it("account client bounds JSON/error response sizes and discards unread bodies", async () => {
    // 1. requestEmpty discards unread body on success (200/204).
    let cancelledOnSuccess = false;
    const successBody = new ReadableStream<Uint8Array>({
      pull(controller) {
        controller.enqueue(new Uint8Array([1, 2, 3]));
      },
      cancel() {
        cancelledOnSuccess = true;
      },
    });
    const client = createAccountClient({
      baseUrl: "https://account.example.com",
      fetch: vi.fn(async () => new Response(successBody, { status: 200 })),
    });
    await client.revokeDevice("tok", "00000000-0000-4000-8000-000000000001");
    expect(cancelledOnSuccess).toBe(true);

    // 2. requestJson rejects oversized Content-Length before reading and cancels body.
    let cancelledOnHeaderLimit = false;
    const headerOversizedBody = new ReadableStream<Uint8Array>({
      pull(controller) {
        controller.enqueue(new Uint8Array(64));
      },
      cancel() {
        cancelledOnHeaderLimit = true;
      },
    });
    const headerClient = createAccountClient({
      baseUrl: "https://account.example.com",
      fetch: vi.fn(
        async () =>
          new Response(headerOversizedBody, {
            status: 200,
            headers: { "content-length": String(MAX_ACCOUNT_JSON_RESPONSE_BYTES + 1) },
          }),
      ),
    });
    await expect(headerClient.instance()).rejects.toMatchObject({
      status: 502,
      code: "internal_error",
    });
    expect(cancelledOnHeaderLimit).toBe(true);

    // 3. requestJson cancels streamed body that exceeds MAX_ACCOUNT_JSON_RESPONSE_BYTES without Content-Length.
    let cancelledOnStreamLimit = false;
    let chunksEmitted = 0;
    const chunk = new Uint8Array(1024 * 1024);
    const streamOversizedBody = new ReadableStream<Uint8Array>({
      pull(controller) {
        chunksEmitted += 1;
        controller.enqueue(chunk);
      },
      cancel() {
        cancelledOnStreamLimit = true;
      },
    });
    const streamClient = createAccountClient({
      baseUrl: "https://account.example.com",
      fetch: vi.fn(async () => new Response(streamOversizedBody, { status: 200 })),
    });
    await expect(streamClient.instance()).rejects.toBeInstanceOf(AccountApiError);
    expect(cancelledOnStreamLimit).toBe(true);
    expect(chunksEmitted).toBeLessThanOrEqual(10);

    // 4. toRequestError cancels oversized error stream and maps cleanly to AccountApiError.
    let cancelledOnErrorLimit = false;
    const errorChunk = new Uint8Array(64 * 1024);
    const errorOversizedBody = new ReadableStream<Uint8Array>({
      pull(controller) {
        controller.enqueue(errorChunk);
      },
      cancel() {
        cancelledOnErrorLimit = true;
      },
    });
    const errorClient = createAccountClient({
      baseUrl: "https://account.example.com",
      fetch: vi.fn(async () => new Response(errorOversizedBody, { status: 503 })),
    });
    await expect(errorClient.instance()).rejects.toMatchObject({
      status: 503,
      code: "internal_error",
      message: "Request failed with status 503",
    });
    expect(cancelledOnErrorLimit).toBe(true);
    expect(MAX_ACCOUNT_ERROR_RESPONSE_BYTES).toBeGreaterThan(0);
  });

  it("installCloudflared cancels unread response body on non-OK HTTP status", async () => {
    let cancelled = false;
    const errorBody = new ReadableStream<Uint8Array>({
      pull(controller) {
        controller.enqueue(new Uint8Array([65, 66, 67]));
      },
      cancel() {
        cancelled = true;
      },
    });
    vi.stubGlobal(
      "fetch",
      vi.fn(async () => new Response(errorBody, { status: 503 })),
    );
    const dir = await mkdtemp(join(tmpdir(), "qooqi-cf-w16-"));
    try {
      await expect(installCloudflared(dir, "darwin", "arm64")).rejects.toThrow(
        "Could not download the pinned Cloudflare connector",
      );
      expect(cancelled).toBe(true);
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });

  it("applyDesignLayerEdits preserves tree parity and avoids O(N*ops) parent scans", () => {
    // Multi-container tree: 100 containers x 10 children = 1,101 nodes.
    const rootChildren: string[] = [];
    const baseNodes: DesignLayer[] = [
      { id: "root", type: "element", tag: "div", attributes: {}, children: rootChildren },
    ];
    for (let c = 0; c < 100; c += 1) {
      const containerId = `c-${c}`;
      const childIds: string[] = [];
      rootChildren.push(containerId);
      baseNodes.push({
        id: containerId,
        type: "element",
        tag: "section",
        attributes: {},
        children: childIds,
      });
      for (let k = 0; k < 10; k += 1) {
        const childId = `n-${c}-${k}`;
        childIds.push(childId);
        baseNodes.push({ id: childId, type: "element", tag: "div", attributes: {}, children: [] });
      }
    }
    const tree: DesignLayerTree = { roots: ["root"], nodes: baseNodes };
    const ops: DesignLayerAppliedEdit[] = [];
    // Move nodes from late containers (worst case for linear scan) into container 0.
    for (let c = 50; c < 100; c += 1) {
      ops.push({ type: "move", nodeId: `n-${c}-9`, parentId: "c-0", beforeId: "n-0-0" });
      ops.push({ type: "delete", nodeId: `n-${c}-8` });
      ops.push({
        type: "insert_layers",
        parentId: `c-${c}`,
        layers: {
          roots: [`ins-${c}`],
          nodes: [{ id: `ins-${c}`, type: "element", tag: "span", attributes: {}, children: [] }],
        },
      });
    }
    // Delete a newly inserted node and re-insert with the same id to verify creation-order parity.
    ops.push({ type: "delete", nodeId: "ins-50" });
    ops.push({
      type: "insert_layers",
      parentId: "c-50",
      layers: {
        roots: ["ins-50"],
        nodes: [{ id: "ins-50", type: "text", text: "reborn" }],
      },
    });

    const result = applyDesignLayerEdits(tree, ops);
    expect(result.nodes.length).toBe(baseNodes.length);
    // Re-inserted node must appear at the very end in creation order.
    expect(result.nodes.at(-1)).toEqual({ id: "ins-50", type: "text", text: "reborn" });
    // Untouched container preserves exact object identity.
    const untouchedBefore = tree.nodes.find((n) => n.id === "c-1");
    const untouchedAfter = result.nodes.find((n) => n.id === "c-1");
    expect(untouchedAfter).toBe(untouchedBefore);

    const editsMs = measureMedianMs(() => {
      const next = applyDesignLayerEdits(tree, ops);
      expect(next.nodes.length).toBe(baseNodes.length);
    });
    expect(editsMs).toBeLessThan(100);
    console.info(
      `[perfWave16Shared] applyDesignLayerEdits(1101 multi-container nodes, 152 ops)=${editsMs.toFixed(2)}ms`,
    );
  });

  it("parseCodexConfigActiveProviderEnvKey and describeErrorMessage preserve parity quickly", () => {
    const toml = [
      "# comment",
      'approval_policy = "on-request"',
      'sandbox_mode = "workspace-write"',
      ...Array.from({ length: 40 }, (_, i) => `setting_${i} = "val_${i}"`),
      'model_provider = "custom"',
      ...Array.from(
        { length: 40 },
        (_, i) => `[model_providers.p${i}]\nbase_url = "https://x.test"\nenv_key = "KEY_${i}"`,
      ),
      "[model_providers.custom]",
      'base_url = "https://custom.test"',
      'env_key = "CUSTOM_API_KEY"',
    ].join("\n");
    const codexMs = measureMedianMs(() => {
      for (let i = 0; i < 2_000; i += 1) {
        expect(parseCodexConfigActiveProviderEnvKey(toml)).toBe("CUSTOM_API_KEY");
      }
    });

    const errChain = new Error("outer", {
      cause: new Error("dup", {
        cause: new Error("outer", { cause: new Error("leaf") }),
      }),
    });
    expect(describeErrorMessage(errChain, "fallback")).toBe("outer: dup: leaf");
    expect(describeErrorMessage(null, "fallback")).toBe("fallback");
    console.info(
      `[perfWave16Shared] parseCodexConfigActiveProviderEnvKey(2k)=${codexMs.toFixed(2)}ms`,
    );
  });
});
