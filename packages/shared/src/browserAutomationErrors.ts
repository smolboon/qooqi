import {
  BrowserAutomationError,
  BrowserAutomationErrorMessages,
  BrowserFixedAutomationErrorInvariants,
  BrowserTimeoutMs,
  type BrowserAutomationErrorInput,
  type BrowserMcpToolErrorEnvelope,
} from "@qooqi/contracts";
import { Schema } from "effect";

const isBrowserTimeoutMs = Schema.is(BrowserTimeoutMs);
const decodeBrowserAutomationError = Schema.decodeUnknownSync(BrowserAutomationError);

// Classify known fields without exposing parser issues, code or credential values.
export const browserInputErrorCode = (argumentsValue: unknown) => {
  if (
    argumentsValue !== null &&
    typeof argumentsValue === "object" &&
    "timeoutMs" in argumentsValue &&
    argumentsValue.timeoutMs !== undefined &&
    !isBrowserTimeoutMs(argumentsValue.timeoutMs)
  ) {
    return "BrowserInvalidTimeout" as const;
  }
  return "BrowserInvalidArguments" as const;
};

type BrowserFixedAutomationErrorCode = keyof typeof BrowserFixedAutomationErrorInvariants;
type BrowserContextualAutomationErrorInput = Exclude<
  BrowserAutomationErrorInput,
  { readonly code: BrowserFixedAutomationErrorCode }
>;

const getFixedBrowserErrorInvariant = (code: BrowserAutomationErrorInput["code"]) =>
  BrowserFixedAutomationErrorInvariants[code as BrowserFixedAutomationErrorCode];

export const makeBrowserAutomationError = (
  input: BrowserAutomationErrorInput,
): BrowserAutomationError => {
  const fixedInvariant = getFixedBrowserErrorInvariant(input.code);
  const contextualInput = input as BrowserContextualAutomationErrorInput;
  const invariant = fixedInvariant ?? {
    retryable: contextualInput.retryable,
    phase: contextualInput.phase,
    effectMayHaveCommitted: contextualInput.effectMayHaveCommitted,
  };

  return decodeBrowserAutomationError({
    code: input.code,
    message: BrowserAutomationErrorMessages[input.code],
    ...invariant,
    ...(input.operationId === undefined ? {} : { operationId: input.operationId }),
    ...(input.tabId === undefined ? {} : { tabId: input.tabId }),
    ...(fixedInvariant || contextualInput.cause === undefined
      ? {}
      : { cause: contextualInput.cause }),
  });
};

export const makeBrowserMcpToolErrorEnvelope = (
  input: BrowserAutomationErrorInput,
): BrowserMcpToolErrorEnvelope => ({
  type: "qooqi_browser_error",
  version: 1,
  error: makeBrowserAutomationError(input),
});
