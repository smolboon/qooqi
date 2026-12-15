import { afterEach, expect, it, vi } from "vitest";
import { getCachedSyntaxHighlightedHtml, scheduleSyntaxHighlight } from "./syntaxHighlighting";

vi.mock("@pierre/diffs", () => ({
  resolveLanguages: async () => [],
  resolveThemes: async () => [],
}));

afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllGlobals();
});

it("drops superseded work and caches only delivered settled blocks", async () => {
  vi.useFakeTimers();
  const messageListeners: Array<(event: { data: string }) => void> = [];
  const worker = {
    postMessage: vi.fn(),
    terminate: vi.fn(),
    addEventListener: (type: string, listener: (event: { data: string }) => void) => {
      if (type === "message") messageListeners.push(listener);
    },
  };
  const emitMessage = (data: string) => {
    for (const listener of messageListeners) listener({ data });
  };
  vi.stubGlobal(
    "Worker",
    vi.fn(function FakeWorker() {
      return worker;
    }),
  );
  const createJob = (code: string) => ({
    code,
    cacheKey: code,
    language: "js",
    themeName: "github-dark" as const,
    cacheResult: true,
    onHighlighted: vi.fn(),
  });
  const first = createJob("first");
  const superseded = createJob("superseded");
  const latest = createJob("latest");
  const cancelFirst = scheduleSyntaxHighlight(first);
  await vi.waitFor(() => expect(worker.postMessage).toHaveBeenCalledTimes(1));
  const cancelQueued = scheduleSyntaxHighlight(superseded);
  scheduleSyntaxHighlight(latest);
  cancelFirst();
  cancelQueued();
  emitMessage("stale");
  await vi.waitFor(() => expect(worker.postMessage).toHaveBeenCalledTimes(2));
  expect(worker.postMessage.mock.calls.map(([job]) => job.code)).toEqual(["first", "latest"]);
  expect(first.onHighlighted).not.toHaveBeenCalled();
  expect(getCachedSyntaxHighlightedHtml(first.cacheKey)).toBeNull();
  emitMessage("highlighted");
  await Promise.resolve();
  expect(latest.onHighlighted).toHaveBeenCalledWith("highlighted");
  expect(getCachedSyntaxHighlightedHtml(latest.cacheKey)).toBe("highlighted");
  await vi.runAllTimersAsync();
  expect(worker.terminate).toHaveBeenCalledOnce();
});
