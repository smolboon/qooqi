import { describe, expect, it } from "vitest";

import {
  buildMacDmgFinalizationCommands,
  buildUnsignedMacDmgCommands,
  resolveSingleMacDmgFileName,
} from "./mac-dmg-finalize.ts";

const credentials = {
  appleApiKey: "/tmp/AuthKey_TEST.p8",
  appleApiKeyId: "KEY123",
  appleApiIssuer: "issuer-123",
} as const;

describe("macOS DMG finalization", () => {
  it("requires exactly one DMG artifact", () => {
    expect(resolveSingleMacDmgFileName(["Qooqi-0.6.0-arm64.zip", "Qooqi-0.6.0-arm64.dmg"])).toBe(
      "Qooqi-0.6.0-arm64.dmg",
    );
    expect(() => resolveSingleMacDmgFileName([])).toThrow("found 0");
    expect(() => resolveSingleMacDmgFileName(["a.dmg", "b.dmg"])).toThrow("found 2");
  });

  it("sign-checks, notarizes, staples, and validates the final DMG in order", () => {
    const dmgPath = "/tmp/Qooqi-0.6.0-arm64.dmg";
    const commands = buildMacDmgFinalizationCommands(dmgPath, credentials);

    expect(commands.map(({ command, args }) => [command, args[0], args[1]])).toEqual([
      ["codesign", "--verify", "--strict"],
      ["xcrun", "notarytool", "submit"],
      ["xcrun", "stapler", "staple"],
      ["codesign", "--verify", "--strict"],
      ["spctl", "--assess", "--type"],
      ["xcrun", "stapler", "validate"],
    ]);
    expect(commands[1]?.args).toEqual([
      "notarytool",
      "submit",
      dmgPath,
      "--key",
      credentials.appleApiKey,
      "--key-id",
      credentials.appleApiKeyId,
      "--issuer",
      credentials.appleApiIssuer,
    ]);
  });

  it("fails closed when Apple notarization credentials are unavailable", () => {
    expect(() =>
      buildMacDmgFinalizationCommands("/tmp/Qooqi.dmg", {
        appleApiKey: undefined,
        appleApiKeyId: undefined,
        appleApiIssuer: undefined,
      }),
    ).toThrow("requires APPLE_API_KEY");
  });

  it("copies the final app and rebuilds the unsigned DMG from that payload", () => {
    expect(
      buildUnsignedMacDmgCommands(
        "/tmp/dist/mac-arm64/Qooqi.app",
        "/tmp/image-root",
        "/tmp/dist/Qooqi-arm64.dmg",
        "Qooqi",
      ),
    ).toEqual([
      {
        command: "ditto",
        args: ["/tmp/dist/mac-arm64/Qooqi.app", "/tmp/image-root/Qooqi.app"],
      },
      {
        command: "hdiutil",
        args: [
          "create",
          "-volname",
          "Qooqi",
          "-srcfolder",
          "/tmp/image-root",
          "-ov",
          "-format",
          "UDZO",
          "/tmp/dist/Qooqi-arm64.dmg",
        ],
      },
    ]);
  });
});
