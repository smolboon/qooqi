import { QOOQI_DESKTOP_BUNDLE_ID_ENV } from "@qooqi/shared/desktopIdentity";
import { afterEach, describe, expect, it, vi } from "vitest";

import { desktopInstallName } from "./installIdentity";

afterEach(() => {
  vi.unstubAllEnvs();
});

describe("desktopInstallName", () => {
  it("uses the bundle id's flavor so each app keeps its own cookie", () => {
    expect(desktopInstallName("si.qooqi.app")).toBe("app");
    expect(desktopInstallName("si.qooqi.app.beta")).toBe("beta");
    expect(desktopInstallName("si.qooqi.app.canary")).toBe("canary");
    expect(desktopInstallName("SI.Qooqi.App.CUA")).toBe("cua");
  });

  it("reads the shell's own env when no bundle id is passed", () => {
    vi.stubEnv(QOOQI_DESKTOP_BUNDLE_ID_ENV, "si.qooqi.app.remote");
    expect(desktopInstallName()).toBe("remote");
  });

  it("returns null when nothing names the install, so the port fallback applies", () => {
    vi.stubEnv(QOOQI_DESKTOP_BUNDLE_ID_ENV, "");
    expect(desktopInstallName()).toBeNull();
    expect(desktopInstallName("")).toBeNull();
    expect(desktopInstallName("not a bundle id!!")).toBeNull();
  });
});
