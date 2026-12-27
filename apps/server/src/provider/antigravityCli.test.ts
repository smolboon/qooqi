import { existsSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";

import { afterAll, afterEach, expect, it } from "vitest";
import { shellQuote } from "@qooqi/shared/shell";

import { runAntigravityHelperProcess, withAntigravityFileTokenStore } from "./antigravityCli";

const roots: string[] = [];
let sharedSshFixtureRoot: string | undefined;
let sharedSshFixtureAgy: string | undefined;

afterEach(() => {
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
});
afterAll(() => {
  if (sharedSshFixtureRoot) rmSync(sharedSshFixtureRoot, { recursive: true, force: true });
  sharedSshFixtureRoot = undefined;
  sharedSshFixtureAgy = undefined;
});

function writeNodeExecutable(targetPath: string, source: string): void {
  const scriptPath = `${targetPath}.cjs`;
  writeFileSync(scriptPath, source);
  writeFileSync(
    targetPath,
    `#!/bin/sh\nexec ${shellQuote(process.execPath)} ${shellQuote(scriptPath)} "$@"\n`,
    { mode: 0o755 },
  );
}

it.skipIf(process.platform === "win32")(
  "has a signed-out agy report the missing sign-in instead of opening the browser",
  async () => {
    const root = realpathSync(mkdtempSync(path.join(os.tmpdir(), "qooqi-agy-helper-")));
    roots.push(root);
    const opened = path.join(root, "opened");
    writeFileSync(path.join(root, "open"), `#!/bin/sh\ntouch '${opened}'\n`, { mode: 0o755 });
    const agy = path.join(root, "agy");
    writeNodeExecutable(
      agy,
      `if (require('node:fs').fstatSync(0).isCharacterDevice()) {
  require('node:child_process').spawnSync('open', ['https://accounts.google.com/o/oauth2/auth']);
  setInterval(() => {}, 1000);
} else {
  process.stderr.write("Error: authentication required. Run 'agy' to log in, then retry.\\n");
  process.exit(1);
}
`,
    );

    const result = await runAntigravityHelperProcess(agy, ["--print", "/usage"], {
      cwd: root,
      baseEnvironment: {
        HOME: root,
        PATH: `${root}${path.delimiter}${path.dirname(process.execPath)}${path.delimiter}/usr/bin${path.delimiter}/bin`,
      },
      timeoutMs: 10_000,
    });

    expect(result).toMatchObject({
      code: 1,
      stderr: expect.stringContaining("authentication required"),
    });
    expect(existsSync(opened)).toBe(false);
  },
);

it.skipIf(process.platform === "win32").each([
  ["an account on agy's file store", { AGY_CLI_FORCE_FILE_TOKEN_STORAGE: "true" }, true],
  ["the default account", {}, false],
])("runs agy as if over SSH only for %s", async (_name, account, ssh) => {
  const root = realpathSync(mkdtempSync(path.join(os.tmpdir(), "qooqi-agy-helper-")));
  roots.push(root);
  if (!sharedSshFixtureAgy) {
    sharedSshFixtureRoot = realpathSync(mkdtempSync(path.join(os.tmpdir(), "qooqi-agy-ssh-bin-")));
    sharedSshFixtureAgy = path.join(sharedSshFixtureRoot, "agy");
    writeNodeExecutable(
      sharedSshFixtureAgy,
      `process.stdout.write(process.env.SSH_CONNECTION ?? "");\n`,
    );
  }

  const result = await runAntigravityHelperProcess(sharedSshFixtureAgy, ["usage", "--json"], {
    cwd: root,
    baseEnvironment: { HOME: root, PATH: path.dirname(process.execPath), ...account },
    timeoutMs: 10_000,
  });

  expect(result.code).toBe(0);
  expect(result.stdout !== "").toBe(ssh);
});

it("keeps a real SSH session and leaves Windows and the keychain account alone", () => {
  const fileStore = { AGY_CLI_FORCE_FILE_TOKEN_STORAGE: "1" };
  expect(withAntigravityFileTokenStore(fileStore, "linux").SSH_CONNECTION).toBeTruthy();
  expect(
    withAntigravityFileTokenStore(
      { ...fileStore, SSH_CONNECTION: "10.0.0.2 5 10.0.0.1 22" },
      "darwin",
    ),
  ).toEqual({
    ...fileStore,
    SSH_CONNECTION: "10.0.0.2 5 10.0.0.1 22",
  });
  expect(withAntigravityFileTokenStore(fileStore, "win32")).toEqual(fileStore);
  expect(
    withAntigravityFileTokenStore({ AGY_CLI_FORCE_FILE_TOKEN_STORAGE: "false" }, "darwin"),
  ).toEqual({
    AGY_CLI_FORCE_FILE_TOKEN_STORAGE: "false",
  });
});
