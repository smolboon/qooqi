import http from "node:http";
import type { AddressInfo } from "node:net";

import { afterEach, describe, expect, it } from "vitest";

import { OutboundHttpError, outboundHttp, type OutboundHttpPolicy } from "./outboundHttp";

const servers: http.Server[] = [];

async function startServer(
  handler: (req: http.IncomingMessage, res: http.ServerResponse) => void,
): Promise<{ readonly server: http.Server; readonly origin: string }> {
  const server = http.createServer(handler);
  servers.push(server);
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const { port } = server.address() as AddressInfo;
  return { server, origin: `http://127.0.0.1:${port}` };
}

afterEach(async () => {
  while (servers.length > 0) {
    const server = servers.pop()!;
    server.closeAllConnections?.();
    await new Promise<void>((resolve) => server.close(() => resolve()));
  }
});

describe("outboundHttp Wave 14 admission queue & service gate eviction", () => {
  it("preserves FIFO admission across queued waiters and mid-queue aborts without stalling", async () => {
    const releases: Array<() => void> = [];
    const seenOrder: string[] = [];

    const { origin } = await startServer((req, res) => {
      const id = new URL(req.url ?? "/", "http://127.0.0.1").searchParams.get("id") ?? "";
      seenOrder.push(id);
      if (id === "blocker") {
        releases.push(() => {
          res.writeHead(200, { "content-type": "text/plain" });
          res.end(id);
        });
        return;
      }
      res.writeHead(200, { "content-type": "text/plain" });
      res.end(id);
    });

    const policy: OutboundHttpPolicy = {
      service: `wave14-fifo-${Date.now()}`,
      allowedOrigins: [origin],
      timeoutMs: 5_000,
      maxRequestBytes: 4_096,
      maxResponseBytes: 4_096,
      maxRedirects: 0,
      maxConcurrent: 1,
      maxQueued: 20,
      requirePublicAddress: false,
      allowLoopbackHttp: true,
    };

    const blocker = outboundHttp.request({ policy, url: `${origin}/?id=blocker` });
    // Wait until blocker reaches the server so subsequent requests enqueue behind it.
    while (releases.length === 0) {
      await new Promise((r) => setTimeout(r, 5));
    }

    const abortCtrl = new AbortController();
    const w1 = outboundHttp.request({ policy, url: `${origin}/?id=w1` });
    const w2Aborted = outboundHttp.request({
      policy,
      url: `${origin}/?id=w2-aborted`,
      signal: abortCtrl.signal,
    });
    const w3 = outboundHttp.request({ policy, url: `${origin}/?id=w3` });

    // Abort w2 while queued; w1 and w3 must still drain in exact FIFO order.
    abortCtrl.abort();
    await expect(w2Aborted).rejects.toBeInstanceOf(OutboundHttpError);

    releases.shift()!();
    const [r0, r1, r3] = await Promise.all([blocker, w1, w3]);
    expect(r0.status).toBe(200);
    expect(r1.status).toBe(200);
    expect(r3.status).toBe(200);
    expect(seenOrder).toEqual(["blocker", "w1", "w3"]);
  });

  it("evicts idle service admission gates cleanly across >260 distinct service keys", async () => {
    const { origin } = await startServer((_req, res) => {
      res.writeHead(200, { "content-type": "text/plain" });
      res.end("ok");
    });

    const prefix = `wave14-evict-${Date.now()}`;
    for (let i = 0; i < 270; i += 1) {
      const response = await outboundHttp.request({
        policy: {
          service: `${prefix}-${i}`,
          allowedOrigins: [origin],
          timeoutMs: 5_000,
          maxRequestBytes: 1_024,
          maxResponseBytes: 1_024,
          maxRedirects: 0,
          maxConcurrent: 2,
          maxQueued: 2,
          requirePublicAddress: false,
          allowLoopbackHttp: true,
        },
        url: `${origin}/`,
      });
      expect(response.status).toBe(200);
    }
  });
});
