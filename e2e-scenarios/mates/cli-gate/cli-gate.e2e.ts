// A server with no desktop flavor (the `npx qooqi` CLI, a headless server) requires Qooqi Pro
// for QooMate, like Stable: before, an unknown flavor got QooMate free.
import * as nodeCrypto from "node:crypto";

import { test } from "@e2e-dev/web";
import { expect } from "e2e";

import {
  mateDraft,
  call,
  codeOf,
  loadApp,
  setBilling,
  signIn,
  skipFirstRunSheets,
} from "../page.ts";
import { CLI } from "../paths.ts";

test("a server with no desktop flavor requires Qooqi Pro for QooMate", async ({
  app,
  browser,
  screen,
}) => {
  await skipFirstRunSheets(browser, CLI.WORKTREES_DIR);
  await loadApp(app, browser);

  // Signed out: refused, and the Mates page asks for sign-in.
  expect(codeOf(await call(browser, "mates.list", {}))).toBe("SIGN_IN_REQUIRED");
  expect(codeOf(await call(browser, "mates.ensureMain", {}))).toBe("SIGN_IN_REQUIRED");
  // Stopping still answers.
  expect(codeOf(await call(browser, "mates.stopAll", {}))).toBe("ALLOWED");
  await loadApp(app, browser, "/mates");
  await expect(
    screen.getByText("Sign in to Qooqi on the computer running Mates.").first(),
  ).toBeVisible({
    timeout: 30_000,
  });
  await app.screenshot("cli-signed-out-gate");

  // Signed in on Free: still refused. The CLI's web app can sign in to a Qooqi account.
  await signIn(browser);
  expect(codeOf(await call(browser, "mates.list", {}))).toBe("SUBSCRIPTION_REQUIRED");
  await loadApp(app, browser, "/mates");
  await expect(screen.getByText("Mates require Qooqi Pro").first()).toBeVisible({
    timeout: 30_000,
  });
  await app.screenshot("cli-free-gate");

  // With Qooqi Pro the same server works.
  await setBilling(CLI.STATE_DIR, "alto");
  expect((await call(browser, "account.billingStatus")).ok).toBe(true);
  const main = await call(browser, "mates.ensureMain", {});
  expect(main.ok, JSON.stringify(main)).toBe(true);
  const created = await call(browser, "mates.create", {
    requestId: `cli-${nodeCrypto.randomUUID()}`,
    ...mateDraft("CLI mate", "Made with Qooqi Pro on the CLI"),
  });
  expect(created.ok, JSON.stringify(created)).toBe(true);
  // A page opened now shows QooMate, not the gate.
  await loadApp(app, browser, "/mates");
  await expect(screen.getByTestId("composer-editor").first()).toBeVisible({ timeout: 30_000 });
  await app.screenshot("cli-alto-mates");
});
