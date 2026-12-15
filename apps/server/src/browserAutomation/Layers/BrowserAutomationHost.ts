import { Effect, Layer } from "effect";

import {
  BrowserAutomationHost,
  type BrowserAutomationHostShape,
} from "../Services/BrowserAutomationHost.ts";
import {
  BrowserHostRpcError,
  callBrowserHostTool,
  resolveBrowserHostCapability,
  resolveBrowserHostPipePath,
  resolveDirectBrowserHostCapability,
} from "../browserHostRpcClient.ts";

/**
 * `capability` defaults to the directly configured one; the live layer resolves
 * the desktop's inherited capability descriptor asynchronously and passes it in.
 */
export function makeBrowserAutomationHost(
  env: NodeJS.ProcessEnv = process.env,
  capability: string | null = resolveDirectBrowserHostCapability(env),
): BrowserAutomationHostShape {
  const pipePath = resolveBrowserHostPipePath(env);
  if (env.QOOQI_MODE === "desktop" && (!pipePath || !capability)) {
    console.warn("[browser-host] Desktop browser transport is unavailable", {
      pipeConfigured: pipePath !== null,
      capabilityLoaded: capability !== null,
    });
  }
  return {
    available: pipePath !== null && capability !== null,
    execute: (input) => {
      if (!pipePath || !capability) {
        return Effect.fail(
          new BrowserHostRpcError(
            "unavailable",
            "The visible Qooqi browser is only available in the desktop app.",
          ),
        );
      }
      return Effect.tryPromise({
        try: (signal) => callBrowserHostTool({ ...input, pipePath, capability, signal }),
        catch: (error) =>
          error instanceof BrowserHostRpcError
            ? error
            : new BrowserHostRpcError("transport", String(error)),
      });
    },
  };
}

export const BrowserAutomationHostLive = Layer.effect(
  BrowserAutomationHost,
  Effect.promise(() => resolveBrowserHostCapability()).pipe(
    Effect.map((capability) => makeBrowserAutomationHost(process.env, capability)),
  ),
);
