const BOOT_FALLBACK_MESSAGES: Readonly<Record<string, string>> = {
  "common:signedOutQooqi": "Signed out · Qooqi",
  "common:sessionClosed": "Session closed",
  "common:thisBrowserNoLongerControlsQooqi": "This browser no longer controls Qooqi.",
  "common:theSessionAndItsLiveConnectionsWereRevokedTo":
    "The session and its live connections were revoked. To reconnect, generate a fresh pairing link from an active owner session and open it in this browser.",
  "common:pairingFailedQooqi": "Pairing failed · Qooqi",
  "common:securePairingInterrupted": "Secure pairing interrupted",
  "common:thisPairingLinkCouldNotBeUsed": "This pairing link could not be used.",
  "common:theLinkMayBeIncompleteExpiredOrAlreadyUsed":
    "The link may be incomplete, expired, or already used. Generate a new pairing link from the Qooqi server and try again.",
};

type BootTranslator = (message: string) => string;

let registeredTranslator: BootTranslator | null = null;

export function registerBootTranslator(translator: BootTranslator): void {
  registeredTranslator = translator;
}

export function t(message: string): string {
  if (registeredTranslator !== null) {
    return registeredTranslator(message);
  }
  return BOOT_FALLBACK_MESSAGES[message] ?? message;
}
