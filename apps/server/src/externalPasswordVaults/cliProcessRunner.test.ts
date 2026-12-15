import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { clearRegisteredSecrets } from "../secrets/runtimeSecretRedaction.ts";
import { buildVaultCliEnvironment, defaultVaultCliRunner } from "./cliProcessRunner.ts";
import { ExternalPasswordVaultError } from "./errors.ts";

describe("externalPasswordVaults cliProcessRunner", () => {
  beforeEach(() => {
    clearRegisteredSecrets();
    vi.unstubAllEnvs();
  });

  afterEach(() => {
    clearRegisteredSecrets();
    vi.unstubAllEnvs();
    vi.restoreAllMocks();
  });

  it("strips Qooqi control-plane vars, runtime injection hooks, LLM keys, and ambient OP_VAULT", () => {
    const env = buildVaultCliEnvironment({
      PATH: "/usr/bin:/bin",
      HOME: "/Users/example",
      QOOQI_AUTH_TOKEN: "qooqi-secret-token",
      QOOQI_DESKTOP_BUNDLE_ID: "si.qooqi.app.remote",
      NODE_OPTIONS: "--require /tmp/inject.js",
      BUN_OPTIONS: "--preload /tmp/inject.js",
      ELECTRON_RUN_AS_NODE: "1",
      ANTHROPIC_API_KEY: "sk-ant-test-key",
      OPENAI_API_KEY: "sk-openai-test-key",
      AWS_SECRET_ACCESS_KEY: "aws-secret",
      OP_VAULT: "Personal",
      op_vault: "Private",
      OP_SERVICE_ACCOUNT_TOKEN: "ops_valid_token",
      BW_SESSION: "bw-session-token",
    });

    expect(env.PATH).toBe("/usr/bin:/bin");
    expect(env.HOME).toBe("/Users/example");
    expect(env.OP_SERVICE_ACCOUNT_TOKEN).toBe("ops_valid_token");
    expect(env.BW_SESSION).toBe("bw-session-token");

    expect(env.QOOQI_AUTH_TOKEN).toBeUndefined();
    expect(env.QOOQI_DESKTOP_BUNDLE_ID).toBeUndefined();
    expect(env.NODE_OPTIONS).toBeUndefined();
    expect(env.BUN_OPTIONS).toBeUndefined();
    expect(env.ELECTRON_RUN_AS_NODE).toBeUndefined();
    expect(env.ANTHROPIC_API_KEY).toBeUndefined();
    expect(env.OPENAI_API_KEY).toBeUndefined();
    expect(env.AWS_SECRET_ACCESS_KEY).toBeUndefined();
    expect(env.OP_VAULT).toBeUndefined();
    expect(env.op_vault).toBeUndefined();
  });

  it("spawns strictly via argv arrays without shell interpolation and propagates stripped env", async () => {
    const shellPayload = "$(echo PWNED) && `whoami` | cat /etc/passwd; 'quoted'";
    const env = buildVaultCliEnvironment({
      ...process.env,
      QOOQI_AUTH_TOKEN: "must-not-appear",
      OP_VAULT: "Personal",
      OPENAI_API_KEY: "sk-must-not-appear",
    });

    const result = await defaultVaultCliRunner({
      command: process.execPath,
      args: [
        "-e",
        "process.stdout.write(JSON.stringify({ arg: process.argv[1], hasQooqi: 'QOOQI_AUTH_TOKEN' in process.env, hasOpVault: 'OP_VAULT' in process.env, hasOpenAi: 'OPENAI_API_KEY' in process.env }))",
        shellPayload,
      ],
      env,
      timeoutMs: 5_000,
    });

    expect(result.exitCode).toBe(0);
    expect(JSON.parse(result.stdout)).toEqual({
      arg: shellPayload,
      hasQooqi: false,
      hasOpVault: false,
      hasOpenAi: false,
    });
  });

  it("terminates runaway child processes on timeout and reports CLI_TIMEOUT", async () => {
    let caught: unknown;
    try {
      await defaultVaultCliRunner({
        command: process.execPath,
        args: ["-e", "setTimeout(() => {}, 30000)"],
        env: buildVaultCliEnvironment(process.env),
        timeoutMs: 150,
      });
    } catch (error) {
      caught = error;
    }

    expect(caught).toBeInstanceOf(ExternalPasswordVaultError);
    expect((caught as ExternalPasswordVaultError).code).toBe("CLI_TIMEOUT");
  });

  it("returns CLI_NOT_FOUND when the configured binary does not exist", async () => {
    let caught: unknown;
    try {
      await defaultVaultCliRunner({
        command: "/nonexistent-qooqi-vault-binary-9f8e7d6c",
        args: ["--version"],
        env: buildVaultCliEnvironment(process.env),
        timeoutMs: 2_000,
      });
    } catch (error) {
      caught = error;
    }

    expect(caught).toBeInstanceOf(ExternalPasswordVaultError);
    expect((caught as ExternalPasswordVaultError).code).toBe("CLI_NOT_FOUND");
  });

  it("enforces bounded stdout caps without leaking captured output", async () => {
    let caught: unknown;
    try {
      await defaultVaultCliRunner({
        command: process.execPath,
        args: ["-e", "process.stdout.write('SECRET_MARKER_'.repeat(200))"],
        env: buildVaultCliEnvironment(process.env),
        timeoutMs: 5_000,
        maxStdoutBytes: 128,
      });
    } catch (error) {
      caught = error;
    }

    expect(caught).toBeInstanceOf(ExternalPasswordVaultError);
    const err = caught as ExternalPasswordVaultError;
    expect(err.code).toBe("CLI_OUTPUT_TOO_LARGE");
    expect(err.message).not.toContain("SECRET_MARKER_");
  });
});
