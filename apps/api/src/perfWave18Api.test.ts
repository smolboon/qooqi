// FILE: perfWave18Api.test.ts
// Purpose: Deterministic, shuffle-safe parity, batching, and micro-benchmark
//          regression tests for Wave 18 Account API optimizations.
// Layer: API algorithmic and hardening tests

import { performance } from "node:perf_hooks";

import { ARTIFACT_MAX_HTML_BYTES } from "@qooqi/contracts";
import type { NodePgDatabase } from "drizzle-orm/node-postgres";
import { afterEach, describe, expect, it, vi } from "vitest";

import { createAccountDeletionService } from "./accountDeletion";
import { artifactObjectKey, isArtifactObjectKey, verifyArtifactHtml } from "./artifactObject";
import { createArtifactStorage } from "./artifactStorage";
import { createSignedS3Request } from "./avatarStorage";
import type { ArtifactStorageConfig, AvatarStorageConfig } from "./config";
import { createConnectorsCatalogRoutes } from "./connectorsCatalog";
import * as schema from "./db/schema";
import type { AccountIdentityVerifier } from "./identity/interfaces";
import { parseWorkosIdentityMap } from "./identity/workosIdentityMap";

afterEach(() => {
  vi.useRealTimers();
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
  vi.unstubAllEnvs();
});

function measureMedianMs(fn: () => void, warmup = 1, runs = 5): number {
  for (let i = 0; i < warmup; i += 1) fn();
  const samples: number[] = [];
  for (let i = 0; i < runs; i += 1) {
    const start = performance.now();
    fn();
    samples.push(performance.now() - start);
  }
  samples.sort((a, b) => a - b);
  return samples[Math.floor(samples.length / 2)]!;
}

async function measureMedianAsyncMs(
  fn: () => Promise<void>,
  warmup = 1,
  runs = 5,
): Promise<number> {
  for (let i = 0; i < warmup; i += 1) await fn();
  const samples: number[] = [];
  for (let i = 0; i < runs; i += 1) {
    const start = performance.now();
    await fn();
    samples.push(performance.now() - start);
  }
  samples.sort((a, b) => a - b);
  return samples[Math.floor(samples.length / 2)]!;
}

function logBench(label: string, ms: number): void {
  if (process.env.WAVE18_BENCH === "1") {
    console.log(`[WAVE18_BENCH][api] ${label}: ${ms.toFixed(3)}ms`);
  }
}

describe("Wave 18 API hot paths & hardening", () => {
  it("createSignedS3Request caches daily SigV4 signing key and rotates across UTC midnight", async () => {
    const config: AvatarStorageConfig = {
      endpoint: "https://storage.example.com",
      region: "auto",
      bucket: "avatars",
      accessKeyId: "TESTACCESSKEY123",
      secretAccessKey: "secret-signing-material-for-tests",
      publicBaseUrl: "https://avatars.example.com",
    };
    const capturedAuthHeaders: string[] = [];
    const fetchFn = (async (_url: string, init: RequestInit) => {
      const headers = init.headers as Record<string, string>;
      capturedAuthHeaders.push(headers.authorization ?? "");
      return new Response(null, { status: 200 });
    }) satisfies Parameters<typeof createSignedS3Request>[1];

    const signedRequest = createSignedS3Request(config, fetchFn);
    const signal = AbortSignal.timeout(5_000);

    // Verify exact SigV4 parity across same-day cache hit and UTC midnight rotation
    vi.useFakeTimers();
    try {
      vi.setSystemTime(new Date("2026-06-15T23:59:59.000Z"));
      await signedRequest("GET", "v1/a/b/c", { signal });
      await signedRequest("GET", "v1/a/b/c", { signal });
      expect(capturedAuthHeaders[0]).toBe(capturedAuthHeaders[1]);
      expect(capturedAuthHeaders[0]).toMatch(
        /^AWS4-HMAC-SHA256 Credential=TESTACCESSKEY123\/20260615\/auto\/s3\/aws4_request, SignedHeaders=host;x-amz-content-sha256;x-amz-date, Signature=[0-9a-f]{64}$/,
      );

      vi.setSystemTime(new Date("2026-06-16T00:00:01.000Z"));
      await signedRequest("GET", "v1/a/b/c", { signal });
      const freshClient = createSignedS3Request(config, fetchFn);
      await freshClient("GET", "v1/a/b/c", { signal });
      expect(capturedAuthHeaders[2]).toBe(capturedAuthHeaders[3]);
      expect(capturedAuthHeaders[2]).toContain("/20260616/auto/s3/aws4_request");

      // Extra headers path signs identically with sorted headers
      await signedRequest("PUT", "v1/a/b/c", {
        signal,
        body: new Uint8Array([1, 2, 3]),
        headers: { "content-type": "image/png", "cache-control": "immutable" },
      });
      await freshClient("PUT", "v1/a/b/c", {
        signal,
        body: new Uint8Array([1, 2, 3]),
        headers: { "content-type": "image/png", "cache-control": "immutable" },
      });
      expect(capturedAuthHeaders[4]).toBe(capturedAuthHeaders[5]);
      expect(capturedAuthHeaders[4]).toContain(
        "SignedHeaders=cache-control;content-type;host;x-amz-content-sha256;x-amz-date",
      );
    } finally {
      vi.useRealTimers();
    }

    const s3Ms = await measureMedianAsyncMs(async () => {
      for (let i = 0; i < 2_000; i += 1) {
        await signedRequest("GET", `v1/pub/${i}/obj`, { signal });
      }
    });
    logBench("api.createSignedS3Request(2k GET)", s3Ms);
  });

  it("artifactObjectKey and verifyArtifactHtml preserve SHA-256 digest parity", async () => {
    const pubId = "11111111-1111-4111-8111-111111111111";
    const html = "<!doctype html><html><body><h1>Hello Qooqi 🚀</h1></body></html>";
    const key = await artifactObjectKey(pubId, html);
    expect(isArtifactObjectKey(key, pubId)).toBe(true);
    expect(await verifyArtifactHtml(key, html)).toBe(true);
    expect(await verifyArtifactHtml(key, `${html}!`)).toBe(false);

    const artifactObjMs = await measureMedianAsyncMs(async () => {
      for (let i = 0; i < 500; i += 1) {
        const k = await artifactObjectKey(pubId, html);
        expect(await verifyArtifactHtml(k, html)).toBe(true);
      }
    });
    logBench("api.artifactObjectKey+verify(500)", artifactObjMs);
  });

  it("createArtifactStorage encodes HTML once on PUT and rejects oversized bodies early", async () => {
    const config: ArtifactStorageConfig = {
      mode: "copy",
      endpoint: "https://0123456789abcdef0123456789abcdef.r2.cloudflarestorage.com",
      bucket: "artifacts",
      accessKeyId: "TESTACCESSKEY123",
      secretAccessKey: "secret-signing-material-for-tests",
    };
    const bodies: Uint8Array[] = [];
    const storage = createArtifactStorage(config, async (_url, init) => {
      if (init.body instanceof Uint8Array) bodies.push(init.body);
      return new Response(null, { status: 200 });
    });
    const key = await artifactObjectKey("11111111-1111-4111-8111-111111111111", "<p>ok</p>");
    await storage.put(key, "<p>ok</p>");
    expect(new TextDecoder().decode(bodies[0])).toBe("<p>ok</p>");
    // Fast-path length rejection
    await expect(storage.put(key, "a".repeat(ARTIFACT_MAX_HTML_BYTES + 1))).rejects.toThrow(
      /exceeds the HTML size limit/,
    );
    // Multi-byte UTF-8 rejection when UTF-16 length <= limit but UTF-8 byteLength > limit
    const multiByteChar = "€"; // 1 UTF-16 code unit, 3 UTF-8 bytes
    const overUtf8Count = Math.floor(ARTIFACT_MAX_HTML_BYTES / 3) + 2;
    await expect(storage.put(key, multiByteChar.repeat(overUtf8Count))).rejects.toThrow(
      /exceeds the HTML size limit/,
    );
  });

  it("parseWorkosIdentityMap and createConnectorsCatalogRoutes reuse compiled schemas", () => {
    const rawMap = JSON.stringify({
      clientId: "client_dest",
      users: Object.fromEntries(
        Array.from({ length: 50 }, (_, i) => [`user_old${i}`, `user_new${i}`]),
      ),
      organizations: Object.fromEntries(
        Array.from({ length: 20 }, (_, i) => [`org_old${i}`, `org_new${i}`]),
      ),
    });
    const parsed = parseWorkosIdentityMap(rawMap, "client_dest");
    expect(Object.keys(parsed.users).length).toBe(50);

    // Duplicate destination rejection
    expect(() =>
      parseWorkosIdentityMap(
        JSON.stringify({
          clientId: "client_dest",
          users: { user_a: "user_same", user_b: "user_same" },
          organizations: {},
        }),
        "client_dest",
      ),
    ).toThrow(/WORKOS_IDENTITY_MAP/);
    // Chained/self mapping rejection
    expect(() =>
      parseWorkosIdentityMap(
        JSON.stringify({
          clientId: "client_dest",
          users: { user_a: "user_b", user_b: "user_c" },
          organizations: {},
        }),
        "client_dest",
      ),
    ).toThrow(/WORKOS_IDENTITY_MAP/);

    const workosMapMs = measureMedianMs(() => {
      for (let i = 0; i < 500; i += 1) {
        expect(parseWorkosIdentityMap(rawMap, "client_dest").clientId).toBe("client_dest");
      }
    });
    logBench("api.parseWorkosIdentityMap(500)", workosMapMs);

    const catalogMs = measureMedianMs(() => {
      for (let i = 0; i < 50; i += 1) {
        createConnectorsCatalogRoutes();
      }
    });
    logBench("api.createConnectorsCatalogRoutes(50)", catalogMs);
  });

  it("accountDeletion batches liveActivityHosts deletion into a single statement per erasure", async () => {
    const runEraseWithHosts = async (hostIds: readonly string[]) => {
      const deletedTables: unknown[] = [];
      const tx = {
        select: () => ({
          from: () => ({
            where: () => ({
              orderBy: () => ({
                for: async () => hostIds.map((id) => ({ id })),
              }),
            }),
          }),
        }),
        delete: (table: unknown) => {
          deletedTables.push(table);
          return { where: async () => [] };
        },
        update: () => ({
          set: () => ({
            where: async () => [],
          }),
        }),
      };

      let selectCall = 0;
      const db = {
        select: () => ({
          from: () => ({
            where: () => {
              selectCall += 1;
              if (selectCall === 1) {
                return {
                  limit: async () => [{ userId: "user_erase", requestedAt: new Date(0) }],
                };
              }
              if (selectCall === 4) {
                return Promise.resolve([{ userId: "user_erase", identityDeletedAt: new Date() }]);
              }
              return Promise.resolve([]);
            },
          }),
        }),
        update: () => ({
          set: () => ({
            where: () => ({
              returning: async () => [{ userId: "user_erase", requestedAt: new Date(0) }],
            }),
          }),
        }),
        delete: () => ({ where: async () => [] }),
        transaction: async <T>(fn: (transaction: typeof tx) => Promise<T>) => fn(tx),
      } as unknown as NodePgDatabase<typeof schema>;

      const verifier = {
        deleteUser: async () => undefined,
      } as unknown as AccountIdentityVerifier;

      const service = createAccountDeletionService({ db, verifier });
      await service.flush();
      return deletedTables.filter((table) => table === schema.liveActivityHosts).length;
    };

    expect(await runEraseWithHosts(["h1", "h2", "h3", "h4", "h5"])).toBe(1);
    expect(await runEraseWithHosts([])).toBe(0);
  });
});
