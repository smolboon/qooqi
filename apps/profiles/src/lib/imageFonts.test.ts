import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

vi.mock("next/headers", () => ({ headers: vi.fn(async () => new Headers()) }));
import { imageFonts } from "./imageFonts";
import { fetchPublicProfile } from "./publicProfile";
import { readBoundedJson, ResponseBodyTooLargeError } from "./httpResponseBounds";

function makeTrackedStreamResponse(input: {
  readonly status?: number;
  readonly headers?: Record<string, string>;
  readonly chunks: readonly Uint8Array[];
}): {
  readonly response: Response;
  readonly isCancelled: () => boolean;
} {
  let cancelled = false;
  let index = 0;
  const stream = new ReadableStream<Uint8Array>({
    pull(controller) {
      if (index >= input.chunks.length) {
        controller.close();
        return;
      }
      controller.enqueue(input.chunks[index]!);
      index += 1;
    },
    cancel() {
      cancelled = true;
    },
  });
  return {
    response: new Response(stream, {
      status: input.status ?? 200,
      ...(input.headers ? { headers: input.headers } : {}),
    }),
    isCancelled: () => cancelled,
  };
}

beforeEach(() => {
  vi.stubEnv("QOOQI_ENABLE_HOSTED_SERVICES", "1");
});

afterEach(() => {
  vi.unstubAllEnvs();
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

describe("Wave 17 profiles HTTP response bounds & socket release", () => {
  it("fetchPublicProfile passes a timeout signal and cancels unread bodies on 404/503 and oversized 200", async () => {
    const notFound = makeTrackedStreamResponse({
      status: 404,
      chunks: [new TextEncoder().encode("not found")],
    });
    const outage = makeTrackedStreamResponse({
      status: 503,
      chunks: [new TextEncoder().encode("down")],
    });
    const oversized = makeTrackedStreamResponse({
      status: 200,
      headers: { "content-length": String(3 * 1024 * 1024) },
      chunks: [new TextEncoder().encode('{"handle":"ada"}')],
    });
    const fetchMock = vi
      .fn<typeof fetch>()
      .mockResolvedValueOnce(notFound.response)
      .mockResolvedValueOnce(outage.response)
      .mockResolvedValueOnce(oversized.response);
    vi.stubGlobal("fetch", fetchMock);

    await expect(fetchPublicProfile("missing")).resolves.toBeNull();
    expect(notFound.isCancelled()).toBe(true);
    expect(fetchMock.mock.calls[0]?.[1]?.signal).toBeInstanceOf(AbortSignal);

    await expect(fetchPublicProfile("outage")).rejects.toThrow("503");
    expect(outage.isCancelled()).toBe(true);

    await expect(fetchPublicProfile("huge")).rejects.toBeInstanceOf(ResponseBodyTooLargeError);
    expect(oversized.isCancelled()).toBe(true);
  });

  it("imageFonts cancels non-OK and oversized font CSS/TTF responses and does not cache failures", async () => {
    const badCss = makeTrackedStreamResponse({
      status: 500,
      chunks: [new TextEncoder().encode("error")],
    });
    const hugeCss = makeTrackedStreamResponse({
      status: 200,
      headers: { "content-length": String(256 * 1024) },
      chunks: [new TextEncoder().encode("@font-face {}")],
    });
    const goodCss = new Response(
      "@font-face { font-weight: 400; src: url(https://fonts.gstatic.com/s/test/v1/ok.ttf) format('truetype'); }",
      { status: 200 },
    );
    const hugeTtf = makeTrackedStreamResponse({
      status: 200,
      headers: { "content-length": String(5 * 1024 * 1024) },
      chunks: [new Uint8Array([0, 1, 2, 3])],
    });
    const fetchMock = vi
      .fn<typeof fetch>()
      .mockResolvedValueOnce(badCss.response)
      .mockResolvedValueOnce(hugeCss.response)
      .mockResolvedValueOnce(goodCss)
      .mockResolvedValueOnce(hugeTtf.response);
    vi.stubGlobal("fetch", fetchMock);

    await expect(imageFonts([{ family: "Wave17 Test Font", weights: [400] }])).resolves.toEqual([]);
    expect(badCss.isCancelled()).toBe(true);
    expect(fetchMock.mock.calls[0]?.[1]?.signal).toBeInstanceOf(AbortSignal);

    // Failed loads were evicted from cache, so the retry fetches again.
    await expect(imageFonts([{ family: "Wave17 Test Font", weights: [400] }])).resolves.toEqual([]);
    expect(hugeCss.isCancelled()).toBe(true);

    await expect(imageFonts([{ family: "Wave17 Test Font", weights: [400] }])).resolves.toEqual([]);
    expect(hugeTtf.isCancelled()).toBe(true);
    expect(fetchMock).toHaveBeenCalledTimes(4);
  });

  it("readBoundedJson rejects chunked overflow without Content-Length", async () => {
    const chunk = new Uint8Array(600).fill(0x20);
    const tracked = makeTrackedStreamResponse({ chunks: [chunk, chunk, chunk] });
    await expect(readBoundedJson(tracked.response, 1024)).rejects.toBeInstanceOf(
      ResponseBodyTooLargeError,
    );
    expect(tracked.isCancelled()).toBe(true);
  });
});
