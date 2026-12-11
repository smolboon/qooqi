import { describe, expect, it } from "vitest";
import commonCatalog from "../../../../packages/shared/src/locales/en/common.json";

import { t as bootTranslate } from "./bootTranslator";

const EXPECTED_KEYS = [
  "signedOutQooqi",
  "sessionClosed",
  "thisBrowserNoLongerControlsQooqi",
  "theSessionAndItsLiveConnectionsWereRevokedTo",
  "pairingFailedQooqi",
  "securePairingInterrupted",
  "thisPairingLinkCouldNotBeUsed",
  "theLinkMayBeIncompleteExpiredOrAlreadyUsed",
] as const;

describe("bootTranslator", () => {
  it("keeps bootstrap English fallback copy in sync with the shared common catalog", () => {
    for (const key of EXPECTED_KEYS) {
      expect(bootTranslate(`common:${key}`)).toBe(commonCatalog[key]);
    }
  });
});
