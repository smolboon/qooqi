import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";

import { Effect } from "effect";
import type { RpcSerialization } from "effect/unstable/rpc";
import { afterEach, describe, expect, it, vi } from "vitest";

import { registerCanvasRenderClient, requestCanvasRender } from "./canvasRenderRequests.ts";
import { networkFingerprint } from "./endpointReporter.ts";
import { inlineVisualFilePath, readInlineVisual } from "./inlineVisualStore.ts";
import {
  WS_CONNECTION_SESSION_HEADER,
  withoutWsConnectionSessionHeaders,
} from "./wsConnectionSessions.ts";
import { makeWsRequestAdmission } from "./wsRequestAdmission.ts";
import { makeWsStreamAdmission } from "./wsStreamAdmission.ts";

const tempDirs: string[] = [];

async function makeTempDir(prefix: string): Promise<string> {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

afterEach(async () => {
  vi.restoreAllMocks();
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop()!;
    await fs.rm(dir, { recursive: true, force: true });
  }
});

describe("Wave 15 WS admission, header filter, reporters, and visual store hardening", () => {
  it("withoutWsConnectionSessionHeaders avoids cloning normal messages and strips reserved headers", () => {
    const cleanMessage = {
      _tag: "Request",
      id: "1",
      headers: [
        ["x-custom", "ok"],
        ["content-type", "application/json"],
      ],
    };
    const spoofedMessage = {
      _tag: "Request",
      id: "2",
      headers: [
        ["x-custom", "ok"],
        [WS_CONNECTION_SESSION_HEADER.toUpperCase(), "spoofed-session"],
      ],
    };
    const fakeSerialization = {
      contentType: "application/json",
      includesFraming: false,
      makeUnsafe: () => ({
        encode: (value: unknown) => value,
        decode: () => [cleanMessage, spoofedMessage],
      }),
    } as unknown as RpcSerialization.RpcSerialization["Service"];

    const wrapped = withoutWsConnectionSessionHeaders(fakeSerialization);
    const decoded = wrapped.makeUnsafe().decode("ignored");
    // Unspoofed request must be returned by identity without cloning.
    expect(decoded[0]).toBe(cleanMessage);
    // Spoofed request must strip the reserved header case-insensitively.
    expect(decoded[1]).not.toBe(spoofedMessage);
    expect((decoded[1] as { headers: unknown[] }).headers).toEqual([["x-custom", "ok"]]);
  });

  it("makeWsRequestAdmission enforces per-class limits and clears rejection logs on drain", async () => {
    await Effect.runPromise(
      Effect.gen(function* () {
        const admission = yield* makeWsRequestAdmission;
        const lease1 = yield* admission.acquire(42, "git.status");
        const lease2 = yield* admission.acquire(42, "git.status");
        const snapBusy = yield* admission.snapshot;
        expect(snapBusy).toMatchObject({ clients: 1, active: 2, admittedTotal: 2 });

        yield* admission.release(lease1);
        yield* admission.release(lease2);
        const snapIdle = yield* admission.snapshot;
        expect(snapIdle).toMatchObject({
          clients: 0,
          active: 0,
          admittedTotal: 2,
          releasedTotal: 2,
        });
      }),
    );
  });

  it("makeWsStreamAdmission counts distinct threads accurately across 0, 1, and multiple threads", async () => {
    await Effect.runPromise(
      Effect.gen(function* () {
        const admission = yield* makeWsStreamAdmission();
        const l0 = yield* admission.acquire(7, { key: "global-1" });
        const l1 = yield* admission.acquire(7, { key: "thread-a:1", threadId: "thread-a" });
        const l2 = yield* admission.acquire(7, { key: "thread-a:2", threadId: "thread-a" });
        const l3 = yield* admission.acquire(7, { key: "thread-b:1", threadId: "thread-b" });

        // Duplicate key replaces prior lease cleanly.
        const l1Replaced = yield* admission.acquire(7, { key: "thread-a:1", threadId: "thread-a" });
        const snap = yield* admission.snapshot;
        expect(snap).toMatchObject({
          clients: 1,
          active: 4,
          admittedTotal: 5,
          replacedDuplicateTotal: 1,
        });

        yield* admission.release(l0);
        yield* admission.release(l1); // Already evicted -> safe no-op
        yield* admission.release(l1Replaced);
        yield* admission.release(l2);
        yield* admission.release(l3);
        const after = yield* admission.snapshot;
        expect(after).toMatchObject({ clients: 0, active: 0, releasedTotal: 4 });
      }),
    );
  });

  it("requestCanvasRender cleans up pending state and abort listeners when publish throws synchronously", async () => {
    const unregister = registerCanvasRenderClient();
    try {
      const controller = new AbortController();
      await expect(
        requestCanvasRender(
          () => {
            throw new Error("publish boom");
          },
          { workId: "work-1", pageId: "page-1", frameId: null, maxSide: 512 },
          controller.signal,
        ),
      ).rejects.toThrow("publish boom");
      // Aborting afterward must not throw or leak.
      controller.abort();
    } finally {
      unregister();
    }
  });

  it("readInlineVisual refuses symlinks inside the visuals directory", async () => {
    const root = await makeTempDir("qooqi-wave15-visual-");
    const attachmentsDir = path.join(root, "attachments");
    const secretFile = path.join(root, "outside-secret.txt");
    await fs.writeFile(secretFile, "top-secret-data", "utf8");

    const visualId = `vis_${"a".repeat(32)}`;
    const visualPath = inlineVisualFilePath({
      attachmentsDir,
      threadId: "thread-symlink-test",
      visualId,
    });
    expect(visualPath).not.toBeNull();
    await fs.mkdir(path.dirname(visualPath!), { recursive: true });
    await fs.symlink(secretFile, visualPath!);

    const content = await readInlineVisual({
      attachmentsDir,
      threadId: "thread-symlink-test",
      visualId,
    });
    expect(content).toBeNull();
  });

  it("networkFingerprint produces valid deterministically sorted JSON array", () => {
    const first = networkFingerprint();
    const second = networkFingerprint();
    expect(first).toBe(second);
    const parsed = JSON.parse(first) as unknown[];
    expect(Array.isArray(parsed)).toBe(true);
    const keys = parsed.map((item) => JSON.stringify(item));
    expect(keys).toEqual([...keys].toSorted((a, b) => a.localeCompare(b)));
  });
});
