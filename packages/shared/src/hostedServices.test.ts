import { afterEach, describe, expect, it, vi } from "vitest";

import {
  hostedFetchBlocked,
  hostedServicesEnabled,
  isPlaceholderHostedUrl,
  QOOQI_ENABLE_HOSTED_SERVICES_ENV,
} from "./hostedServices";

afterEach(() => {
  vi.unstubAllGlobals();
  delete process.env[QOOQI_ENABLE_HOSTED_SERVICES_ENV];
});

describe("hosted services gate", () => {
  it("treats only the placeholder origin as hosted", () => {
    expect(isPlaceholderHostedUrl("https://qooqi.si/api/v1")).toBe(true);
    expect(isPlaceholderHostedUrl("https://downloads.qooqi.si/releases/latest.json")).toBe(true);
    expect(isPlaceholderHostedUrl("http://127.0.0.1:8787/api/v1")).toBe(false);
    expect(isPlaceholderHostedUrl("https://example.test")).toBe(false);
    expect(isPlaceholderHostedUrl("not a url")).toBe(false);
  });

  it("blocks placeholder fetches until the operator enables them", () => {
    expect(hostedServicesEnabled({})).toBe(false);
    expect(hostedFetchBlocked("https://qooqi.si/v1/events", {})).toBe(true);
    expect(
      hostedFetchBlocked("https://qooqi.si/v1/events", {
        [QOOQI_ENABLE_HOSTED_SERVICES_ENV]: "1",
      }),
    ).toBe(false);
    expect(hostedFetchBlocked("https://account.example.test/api/v1", {})).toBe(false);
  });

  it("honors a process-level opt-in when the caller snapshot omitted it", () => {
    process.env[QOOQI_ENABLE_HOSTED_SERVICES_ENV] = "true";
    expect(hostedFetchBlocked("https://qooqi.si/api/feedback", {})).toBe(false);
  });

  it("works in browser runtimes where global process is undefined", () => {
    vi.stubGlobal("process", undefined);
    expect(hostedServicesEnabled()).toBe(false);
    expect(hostedFetchBlocked("https://qooqi.si/api/feedback")).toBe(true);
    expect(hostedFetchBlocked("https://feedback.example.test/api/feedback")).toBe(false);
  });
});
