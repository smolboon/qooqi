import { describe, expect, it } from "vitest";
import {
  normalizeSocialUsername,
  sanitizeSocialLinks,
  socialLinkLabel,
  socialProfileUrl,
} from "./socialLinks";

describe("normalizeSocialUsername", () => {
  it("accepts a bare username or a leading @", () => {
    expect(normalizeSocialUsername("x", "octodev")).toBe("octodev");
    expect(normalizeSocialUsername("x", "  @octodev ")).toBe("octodev");
    expect(normalizeSocialUsername("threads", "@ada.dev")).toBe("ada.dev");
  });

  it("extracts the username from that platform's profile URL", () => {
    expect(normalizeSocialUsername("x", "https://twitter.com/octodev?s=21")).toBe("octodev");
    expect(normalizeSocialUsername("x", "x.com/octodev/")).toBe("octodev");
    expect(normalizeSocialUsername("linkedin", "https://www.linkedin.com/in/ada-dev/")).toBe(
      "ada-dev",
    );
    expect(normalizeSocialUsername("github", "https://github.com/Octo-dev04")).toBe("Octo-dev04");
    expect(normalizeSocialUsername("threads", "https://www.threads.net/@ada.dev")).toBe("ada.dev");
    expect(normalizeSocialUsername("youtube", "m.youtube.com/@adadev")).toBe("adadev");
  });

  it("rejects other hosts, other paths and invalid usernames", () => {
    expect(normalizeSocialUsername("x", "https://evil.example/octodev")).toBeNull();
    expect(normalizeSocialUsername("github", "https://github.com/a/b")).toBeNull();
    expect(normalizeSocialUsername("linkedin", "https://linkedin.com/company/acme")).toBeNull();
    expect(normalizeSocialUsername("x", "way_too_long_for_x_handles")).toBeNull();
    expect(normalizeSocialUsername("github", "-leading-dash")).toBeNull();
    expect(normalizeSocialUsername("x", "javascript:alert(1)")).toBeNull();
    expect(normalizeSocialUsername("youtube", "")).toBeNull();
  });
});

describe("socialProfileUrl", () => {
  it("builds each canonical profile URL", () => {
    expect(socialProfileUrl("x", "a")).toBe("https://x.com/a");
    expect(socialProfileUrl("linkedin", "abc")).toBe("https://www.linkedin.com/in/abc");
    expect(socialProfileUrl("github", "a")).toBe("https://github.com/a");
    expect(socialProfileUrl("threads", "a")).toBe("https://www.threads.com/@a");
    expect(socialProfileUrl("youtube", "abc")).toBe("https://www.youtube.com/@abc");
    expect(socialLinkLabel("linkedin")).toBe("LinkedIn");
  });
});

describe("sanitizeSocialLinks", () => {
  it("keeps known platforms with valid usernames only", () => {
    expect(
      sanitizeSocialLinks({
        x: "octodev",
        github: "https://github.com/x",
        mastodon: "someone",
        youtube: 42,
      }),
    ).toEqual({ x: "octodev" });
    expect(sanitizeSocialLinks(null)).toEqual({});
    expect(sanitizeSocialLinks(["x"])).toEqual({});
  });
});
