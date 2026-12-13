// FILE: vitest-hermetic-setup.ts
// Purpose: Strips ambient developer shell secrets and pins TZ=UTC at Vitest worker startup.
// Layer: Test harness isolation

export const AMBIENT_SECRET_ALLOW_ENV = "QOOQI_TEST_ALLOW_AMBIENT_SECRETS";

export const AMBIENT_SECRET_ENV_KEYS = [
  // LLM & AI provider credentials
  "ANTHROPIC_API_KEY",
  "ANTHROPIC_AUTH_TOKEN",
  "CLAUDE_CODE_OAUTH_TOKEN",
  "OPENAI_API_KEY",
  "OPENAI_ADMIN_KEY",
  "OPENAI_ORG_ID",
  "AZURE_OPENAI_API_KEY",
  "GEMINI_API_KEY",
  "GOOGLE_API_KEY",
  "GOOGLE_GENERATIVE_AI_API_KEY",
  "XAI_API_KEY",
  "OPENROUTER_API_KEY",
  "DEEPSEEK_API_KEY",
  "MISTRAL_API_KEY",
  "GROQ_API_KEY",
  "CEREBRAS_API_KEY",
  "TOGETHER_API_KEY",
  "FIREWORKS_API_KEY",
  "PERPLEXITY_API_KEY",
  "COHERE_API_KEY",
  "HF_TOKEN",
  "HUGGING_FACE_HUB_TOKEN",

  // Source control, package registry & Qooqi runtime auth
  "GITHUB_TOKEN",
  "GH_TOKEN",
  "GITHUB_PAT",
  "NPM_TOKEN",
  "NODE_AUTH_TOKEN",
  "QOOQI_AUTH_TOKEN",
  "QOOQI_ACCOUNT_API_KEY",

  // Cloud, database, billing, identity & telemetry secrets
  "AWS_ACCESS_KEY_ID",
  "AWS_SECRET_ACCESS_KEY",
  "AWS_SESSION_TOKEN",
  "CLOUDFLARE_API_TOKEN",
  "CLOUDFLARE_ACCOUNT_ID",
  "SUPABASE_SERVICE_ROLE_KEY",
  "SUPABASE_ANON_KEY",
  "DATABASE_URL",
  "POLAR_ACCESS_TOKEN",
  "POLAR_WEBHOOK_SECRET",
  "STRIPE_SECRET_KEY",
  "WORKOS_API_KEY",
  "WORKOS_CLIENT_ID",
  "SENTRY_AUTH_TOKEN",
  "POSTHOG_API_KEY",
  "SLACK_BOT_TOKEN",
  "DISCORD_BOT_TOKEN",
  "TELEGRAM_BOT_TOKEN",
] as const;

export interface HermeticSetupResult {
  readonly strippedKeys: readonly string[];
  readonly skippedSecrets: boolean;
  readonly tzSet: boolean;
}

export function shouldAllowAmbientSecrets(
  env: Readonly<Record<string, string | undefined>>,
): boolean {
  const raw = env[AMBIENT_SECRET_ALLOW_ENV]?.trim().toLowerCase();
  return raw === "1" || raw === "true";
}

export function applyHermeticTestEnvironment(
  env: Record<string, string | undefined> | undefined,
): HermeticSetupResult {
  if (!env) {
    return { strippedKeys: [], skippedSecrets: true, tzSet: false };
  }

  const skippedSecrets = shouldAllowAmbientSecrets(env);
  const strippedKeys: string[] = [];

  if (!skippedSecrets) {
    for (const key of AMBIENT_SECRET_ENV_KEYS) {
      if (Object.hasOwn(env, key)) {
        delete env[key];
        strippedKeys.push(key);
      }
    }
  }

  env.TZ = "UTC";

  return {
    strippedKeys,
    skippedSecrets,
    tzSet: true,
  };
}

if (typeof process !== "undefined" && process.env) {
  applyHermeticTestEnvironment(process.env);
}
