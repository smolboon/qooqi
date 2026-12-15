import { describe, expect, it } from "vitest";

import {
  AMBIENT_SECRET_ALLOW_ENV,
  AMBIENT_SECRET_ENV_KEYS,
  applyHermeticTestEnvironment,
  shouldAllowAmbientSecrets,
} from "./vitest-hermetic-setup";

describe("vitest hermetic setup", () => {
  it("enforces TZ=UTC and strips ambient secrets in the live test worker environment", () => {
    expect(process.env.TZ).toBe("UTC");
    expect(
      shouldAllowAmbientSecrets(process.env) ||
        AMBIENT_SECRET_ENV_KEYS.every((key) => process.env[key] === undefined),
    ).toBe(true);
  });

  it("strips ambient secrets while preserving unrelated variables", () => {
    const env: Record<string, string | undefined> = {
      ANTHROPIC_API_KEY: "sk-ant-test",
      OPENAI_API_KEY: "sk-openai-test",
      GEMINI_API_KEY: "gemini-test",
      GOOGLE_API_KEY: "google-test",
      XAI_API_KEY: "xai-test",
      OPENROUTER_API_KEY: "or-test",
      GITHUB_TOKEN: "ghp_test",
      GH_TOKEN: "gho_test",
      QOOQI_AUTH_TOKEN: "qooqi-secret",
      AWS_ACCESS_KEY_ID: "AKIA_TEST",
      AWS_SECRET_ACCESS_KEY: "aws-secret",
      AWS_SESSION_TOKEN: "aws-session",
      CLOUDFLARE_API_TOKEN: "cf-token",
      SUPABASE_SERVICE_ROLE_KEY: "supa-role",
      POLAR_ACCESS_TOKEN: "polar-token",
      WORKOS_API_KEY: "workos-key",
      TZ: "America/Los_Angeles",
      PATH: "/usr/bin",
      TEST_DATABASE_URL: "postgres://localhost:5432/test",
    };

    const result = applyHermeticTestEnvironment(env);

    expect(result.skippedSecrets).toBe(false);
    expect(result.tzSet).toBe(true);
    expect(env.TZ).toBe("UTC");
    expect(env.PATH).toBe("/usr/bin");
    expect(env.TEST_DATABASE_URL).toBe("postgres://localhost:5432/test");
    for (const key of AMBIENT_SECRET_ENV_KEYS) {
      expect(env[key]).toBeUndefined();
    }
    expect(result.strippedKeys).toContain("ANTHROPIC_API_KEY");
    expect(result.strippedKeys).toContain("QOOQI_AUTH_TOKEN");
    expect(result.strippedKeys).toContain("WORKOS_API_KEY");
  });

  it("retains ambient secrets when QOOQI_TEST_ALLOW_AMBIENT_SECRETS is opted in", () => {
    for (const flag of ["1", "true", " TRUE "]) {
      const env: Record<string, string | undefined> = {
        [AMBIENT_SECRET_ALLOW_ENV]: flag,
        ANTHROPIC_API_KEY: "sk-ant-live",
        OPENAI_API_KEY: "sk-openai-live",
        TZ: "Europe/Amsterdam",
      };

      expect(shouldAllowAmbientSecrets(env)).toBe(true);
      const result = applyHermeticTestEnvironment(env);
      expect(result.skippedSecrets).toBe(true);
      expect(result.strippedKeys).toEqual([]);
      expect(env.ANTHROPIC_API_KEY).toBe("sk-ant-live");
      expect(env.OPENAI_API_KEY).toBe("sk-openai-live");
      expect(env.TZ).toBe("UTC");
    }
  });

  it("ignores falsey opt-in values and handles undefined env safely", () => {
    expect(shouldAllowAmbientSecrets({ [AMBIENT_SECRET_ALLOW_ENV]: "0" })).toBe(false);
    expect(shouldAllowAmbientSecrets({ [AMBIENT_SECRET_ALLOW_ENV]: "false" })).toBe(false);
    expect(shouldAllowAmbientSecrets({})).toBe(false);

    expect(applyHermeticTestEnvironment(undefined)).toEqual({
      strippedKeys: [],
      skippedSecrets: true,
      tzSet: false,
    });
  });
});
