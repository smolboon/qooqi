import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

vi.mock("next/headers", () => ({ headers: vi.fn(async () => new Headers()) }));
import { headers } from "next/headers";
import { fetchPublicProfile } from "./publicProfile";

beforeEach(() => {
  vi.stubEnv("QOOQI_ENABLE_HOSTED_SERVICES", "1");
});

afterEach(() => {
  vi.unstubAllEnvs();
  vi.unstubAllGlobals();
  vi.mocked(headers).mockResolvedValue(new Headers());
});

describe("public profile publication", () => {
  it("rechecks publication after a public profile becomes private", async () => {
    const fetch = vi
      .fn()
      .mockResolvedValueOnce(Response.json({ handle: "ada", displayName: "Ada" }))
      .mockResolvedValueOnce(new Response(null, { status: 404 }));
    vi.stubGlobal("fetch", fetch);

    expect(await fetchPublicProfile("ada")).toMatchObject({ handle: "ada" });
    expect(await fetchPublicProfile("ada")).toBeNull();
    for (const [, options] of fetch.mock.calls) {
      expect(options.cache).toBe("no-store");
      expect(options.next).toBeUndefined();
    }
  });

  it("does not turn an upstream outage into a missing profile", async () => {
    vi.stubGlobal("fetch", vi.fn().mockResolvedValue(new Response(null, { status: 503 })));
    await expect(fetchPublicProfile("ada")).rejects.toThrow("503");
  });

  it("forwards the Cloudflare caller instead of a forged proxy chain", async () => {
    vi.mocked(headers).mockResolvedValue(
      new Headers({
        "cf-connecting-ip": "2001:db8::1",
        "x-forwarded-for": "192.0.2.9, 192.0.2.10",
        "x-real-ip": "192.0.2.11",
      }),
    );
    const fetch = vi.fn().mockResolvedValue(new Response(null, { status: 404 }));
    vi.stubGlobal("fetch", fetch);
    await fetchPublicProfile("ada");
    expect(fetch.mock.calls[0]![1].headers["x-qooqi-viewer-ip"]).toBe("2001:db8::1");
  });

  it("does not contact the placeholder account origin unless hosted services are enabled", async () => {
    vi.stubEnv("QOOQI_ENABLE_HOSTED_SERVICES", "");
    const fetch = vi.fn();
    vi.stubGlobal("fetch", fetch);
    await expect(fetchPublicProfile("ada")).rejects.toThrow(/disabled/i);
    expect(fetch).not.toHaveBeenCalled();
  });

  it("does not forward an untrusted address when the Cloudflare header is absent", async () => {
    vi.mocked(headers).mockResolvedValue(new Headers({ "x-forwarded-for": "192.0.2.9" }));
    const fetch = vi.fn().mockResolvedValue(new Response(null, { status: 404 }));
    vi.stubGlobal("fetch", fetch);
    await fetchPublicProfile("ada");
    expect(fetch.mock.calls[0]![1].headers?.["x-qooqi-viewer-ip"]).toBeUndefined();
  });
});
