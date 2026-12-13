import { describe, expect, it } from "vitest";
import { SHARE_TWEET_TEXT, shareIntentUrl, shareLinkUrl } from "./shareCardExport";

describe("shareCardExport", () => {
  it("uses the Qooqi brand name without tagging an unowned social handle", () => {
    expect(SHARE_TWEET_TEXT).toContain("Qooqi");
    expect(SHARE_TWEET_TEXT).not.toContain("@");
  });

  it("falls back to qooqi.si when no public profile URL is available", () => {
    expect(shareLinkUrl(null)).toBe("https://qooqi.si");
    expect(shareLinkUrl("https://qooqi.si/@ada")).toBe("https://qooqi.si/@ada");
  });

  it("builds social share intents with optional public profile URLs", () => {
    const defaultX = new URL(shareIntentUrl("x"));
    expect(defaultX.origin + defaultX.pathname).toBe("https://x.com/intent/tweet");
    expect(defaultX.searchParams.get("text")).toBe(SHARE_TWEET_TEXT);

    const profileX = new URL(shareIntentUrl("x", "https://qooqi.si/@ada"));
    expect(profileX.searchParams.get("text")).toBe(`${SHARE_TWEET_TEXT} https://qooqi.si/@ada`);

    const linkedin = new URL(shareIntentUrl("linkedin", "https://qooqi.si/@ada"));
    expect(linkedin.searchParams.get("url")).toBe("https://qooqi.si/@ada");

    const reddit = new URL(shareIntentUrl("reddit", "https://qooqi.si/@ada"));
    expect(reddit.searchParams.get("url")).toBe("https://qooqi.si/@ada");
    expect(reddit.searchParams.get("title")).toBe("My Qooqi dev stats");
  });
});
