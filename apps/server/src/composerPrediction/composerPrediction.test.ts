import {
  DEFAULT_SERVER_SETTINGS,
  MessageId,
  ThreadId,
  TurnId,
  type ModelSelection,
  type OrchestrationSession,
  type ServerSettings,
} from "@qooqi/contracts";
import { Duration, Effect } from "effect";
import { describe, expect, it, vi } from "vitest";

import { COMPOSER_PREDICTION_CONTEXT_BUDGET } from "../git/textGenerationShared.ts";
import {
  buildComposerPredictionConversation,
  COMPOSER_PREDICTION_REDACTED_VALUE,
  isComposerPredictionTurnCurrent,
  lowestSupportedEffort,
  COMPOSER_PREDICTION_DEFAULT_HEDGE_DELAY_MS,
  COMPOSER_PREDICTION_MIN_HEDGE_DELAY_MS,
  redactComposerPredictionSecrets,
  resolveComposerPredictionHedgeDelayMs,
  resolveComposerPredictionRouting,
  resolveComposerPredictionTurnBlocker,
  resolveComposerPredictionWithFastPath,
  resolveWarmCachedComposerPrediction,
  resolveWarmSessionSamplerPrediction,
} from "./composerPrediction.ts";
import {
  createCodexWarmSessionPredictionSampler,
  createHotSessionPredictionCache,
  recordClaudePromptSuggestion,
} from "./hotSessionPredictions.ts";

const TURN = TurnId.makeUnsafe("turn-2");
const FINAL_REPLY = MessageId.makeUnsafe("assistant-final");
const NOW = "2026-11-10T10:00:00.000Z";

function session(overrides: Partial<OrchestrationSession> = {}): OrchestrationSession {
  return {
    threadId: ThreadId.makeUnsafe("thread-1"),
    status: "ready",
    providerName: "claudeAgent",
    runtimeMode: "full-access",
    activeTurnId: null,
    lastError: null,
    updatedAt: NOW,
    ...overrides,
  };
}

function settledThread(overrides: Record<string, unknown> = {}) {
  return {
    archivedAt: null,
    latestTurn: {
      turnId: TURN,
      state: "completed" as const,
      requestedAt: NOW,
      startedAt: NOW,
      completedAt: NOW,
      assistantMessageId: FINAL_REPLY,
    },
    session: session(),
    hasPendingApprovals: false,
    hasPendingUserInput: false,
    ...overrides,
  };
}

describe("isComposerPredictionTurnCurrent", () => {
  it.each([
    [
      "a running turn",
      settledThread({
        latestTurn: { ...settledThread().latestTurn, state: "running", completedAt: null },
      }),
    ],
    [
      "an interrupted turn",
      settledThread({ latestTurn: { ...settledThread().latestTurn, state: "interrupted" } }),
    ],
    [
      "a failed turn",
      settledThread({ latestTurn: { ...settledThread().latestTurn, state: "error" } }),
    ],
  ])("rejects %s", (_label, thread) => {
    expect(isComposerPredictionTurnCurrent(thread as never, TURN)).toBe(false);
  });
});

describe("resolveComposerPredictionTurnBlocker", () => {
  it("finds nothing in the way of the settled latest turn", () => {
    expect(resolveComposerPredictionTurnBlocker(settledThread(), TURN)).toBeNull();
  });

  it.each([
    ["thread-missing", undefined],
    ["thread-archived", settledThread({ archivedAt: NOW })],
    [
      "turn-not-latest",
      settledThread({
        latestTurn: { ...settledThread().latestTurn, turnId: TurnId.makeUnsafe("turn-3") },
      }),
    ],
    [
      "turn-incomplete",
      settledThread({ latestTurn: { ...settledThread().latestTurn, assistantMessageId: null } }),
    ],
    ["session-busy", settledThread({ session: session({ status: "starting" }) })],
    ["pending-approval", settledThread({ hasPendingApprovals: true })],
    ["pending-user-input", settledThread({ hasPendingUserInput: true })],
  ])("names %s", (reason, thread) => {
    expect(resolveComposerPredictionTurnBlocker(thread as never, TURN)).toBe(reason);
  });
});

type Message = Parameters<typeof buildComposerPredictionConversation>[0]["messages"][number];
let messageCounter = 0;
function message(role: Message["role"], text: string, overrides: Partial<Message> = {}): Message {
  messageCounter += 1;
  return {
    id: MessageId.makeUnsafe(`m-${messageCounter}`),
    role,
    text,
    streaming: false,
    turnId: null,
    ...overrides,
  };
}
const finalReply = (text: string, overrides: Partial<Message> = {}) =>
  message("assistant", text, { id: FINAL_REPLY, ...overrides });

describe("buildComposerPredictionConversation", () => {
  it.each(["Deploy", "Rollback?", "Continue", "Continuer"])(
    "keeps the short request %s eligible",
    (request) => {
      expect(
        buildComposerPredictionConversation({
          finalReplyMessageId: FINAL_REPLY,
          messages: [message("user", request), finalReply("Which environment should I use?")],
        }),
      ).toContain(request);
    },
  );

  it("keeps a greeting with an attachment eligible for a follow-up prediction", () => {
    const greetingWithAttachment = {
      ...message("user", "Hi"),
      attachments: [
        {
          type: "image",
          id: "screenshot-1",
          name: "login-failure.png",
          mimeType: "image/png",
          sizeBytes: 47,
        },
      ] as const,
    };
    expect(
      buildComposerPredictionConversation({
        finalReplyMessageId: FINAL_REPLY,
        messages: [greetingWithAttachment, finalReply("Which part should I investigate?")],
      }),
    ).toBe("User: Hi\n\nAssistant: Which part should I investigate?");
  });

  it("reads only visible user and assistant text, one closing reply per exchange", () => {
    const conversation = buildComposerPredictionConversation({
      finalReplyMessageId: FINAL_REPLY,
      messages: [
        message("assistant", "Orphan reply before the window"),
        message("user", "Investigate the red CI run"),
        message("assistant", "Looking at the logs..."),
        message("system", "Session restarted"),
        message("assistant", "The fixture is stale; `parser.test.ts` fails."),
        message("user", "   "),
        message("user", "Why is it stale?"),
        finalReply("It still encodes the old schema."),
      ],
    });

    expect(conversation).toBe(
      [
        "User: Investigate the red CI run",
        "Assistant: The fixture is stale; `parser.test.ts` fails.",
        "User: Why is it stale?",
        "Assistant: It still encodes the old schema.",
      ].join("\n\n"),
    );
  });

  it("keeps a reply when a later turn posts a status update without a request", () => {
    const turn = (id: string) => ({ turnId: TurnId.makeUnsafe(id) });
    const messages = [
      message("user", "Does the parser handle BOM?"),
      message("assistant", "Checking...", turn("turn-a")),
      message("assistant", "Yes, it strips a leading BOM.", turn("turn-a")),
      message("assistant", "Background clone finished.", turn("turn-b")),
      message("user", "Add a test for it"),
      finalReply("Added `bom.test.ts`.", turn("turn-c")),
    ];

    expect(
      buildComposerPredictionConversation({ finalReplyMessageId: FINAL_REPLY, messages }),
    ).toBe(
      [
        "User: Does the parser handle BOM?",
        "Assistant: Yes, it strips a leading BOM.",
        "Assistant: Background clone finished.",
        "User: Add a test for it",
        "Assistant: Added `bom.test.ts`.",
      ].join("\n\n"),
    );
  });

  it("predicts after a status-only turn from the earlier exchange plus the status line", () => {
    const conversation = buildComposerPredictionConversation({
      finalReplyMessageId: FINAL_REPLY,
      messages: [
        message("user", "Does the parser handle BOM?"),
        message("assistant", "Yes, it strips a leading BOM.", { turnId: TURN }),
        finalReply("Background clone finished.", { turnId: TurnId.makeUnsafe("turn-3") }),
      ],
    });

    expect(conversation).toBe(
      [
        "User: Does the parser handle BOM?",
        "Assistant: Yes, it strips a leading BOM.",
        "Assistant: Background clone finished.",
      ].join("\n\n"),
    );
  });

  it("keeps the user's oversized request and its answer when a background update finishes last", () => {
    const request = `ASK-START ${"r".repeat(16_000)} ASK-END`;
    const reply = `${"a".repeat(16_000)} ANSWER-END`;
    const status = `${"s".repeat(16_000)} STATUS-END`;
    const conversation = buildComposerPredictionConversation({
      finalReplyMessageId: FINAL_REPLY,
      messages: [
        message("user", request),
        message("assistant", reply, { turnId: TURN }),
        finalReply(status, { turnId: TurnId.makeUnsafe("background") }),
      ],
    })!;

    expect(conversation.length).toBeLessThanOrEqual(COMPOSER_PREDICTION_CONTEXT_BUDGET.maxChars);
    expect(conversation).toMatch(/^User: ASK-START[\s\S]*ASK-END\n\nAssistant:/);
    expect(conversation).toContain("ANSWER-END\n\nAssistant:");
    expect(conversation.endsWith("STATUS-END")).toBe(true);
  });

  it.each([
    ["the final reply is missing", [message("user", "Hi"), message("assistant", "Hello")]],
    [
      "the final reply is still streaming",
      [message("user", "Hi"), finalReply("Hel", { streaming: true })],
    ],
    ["the final reply is empty", [message("user", "Hi"), finalReply("  ")]],
    [
      "the user already wrote after it",
      [message("user", "Hi"), finalReply("Hello"), message("user", "Next")],
    ],
    ["there is no user request", [finalReply("Hello")]],
    [
      "the only exchange is a trivial single-word greeting with a short reply",
      [message("user", "hi"), finalReply("Hello! How can I help you today?")],
    ],
  ])("returns null when %s", (_label, messages) => {
    expect(
      buildComposerPredictionConversation({ finalReplyMessageId: FINAL_REPLY, messages }),
    ).toBeNull();
  });

  it("keeps at most the newest four exchanges", () => {
    const messages = [1, 2, 3, 4, 5].flatMap((index) => [
      message("user", `Request ${index}`),
      index === 5 ? finalReply(`Reply ${index}`) : message("assistant", `Reply ${index}`),
    ]);
    const conversation = buildComposerPredictionConversation({
      finalReplyMessageId: FINAL_REPLY,
      messages,
    });

    expect(conversation).not.toContain("Request 1");
    expect(conversation?.startsWith("User: Request 2")).toBe(true);
    expect(conversation?.endsWith("Assistant: Reply 5")).toBe(true);
  });

  it("drops older exchanges whole before trimming the latest one", () => {
    const longText = "x".repeat(6_000);
    const conversation = buildComposerPredictionConversation({
      finalReplyMessageId: FINAL_REPLY,
      messages: [
        message("user", `Oldest ${longText}`),
        message("assistant", "Oldest reply"),
        message("user", `Older ${longText}`),
        message("assistant", "Older reply"),
        message("user", "Latest request"),
        finalReply("Final reply"),
      ],
    })!;

    expect(conversation).not.toContain("Oldest");
    expect(conversation.startsWith("User: Older")).toBe(true);
    expect(conversation).toContain("User: Latest request\n\nAssistant: Final reply");
    expect(conversation.length).toBeLessThanOrEqual(COMPOSER_PREDICTION_CONTEXT_BUDGET.maxChars);
  });

  it("keeps the end of an oversized final reply and both ends of an oversized request", () => {
    const request = `ASK-START ${"r".repeat(20_000)} ASK-END`;
    const reply = `REPLY-START ${"a".repeat(20_000)} REPLY-END`;
    const conversation = buildComposerPredictionConversation({
      finalReplyMessageId: FINAL_REPLY,
      messages: [
        message("user", "Earlier request"),
        message("assistant", "Earlier reply"),
        message("user", request),
        finalReply(reply),
      ],
    })!;

    expect(conversation.length).toBeLessThanOrEqual(COMPOSER_PREDICTION_CONTEXT_BUDGET.maxChars);
    expect(conversation).not.toContain("Earlier request");
    expect(conversation).toContain("ASK-START");
    expect(conversation).toContain("ASK-END");
    expect(conversation).not.toContain("REPLY-START");
    expect(conversation.endsWith("REPLY-END")).toBe(true);
    expect(conversation.indexOf("Assistant: [...]")).toBeGreaterThan(0);
  });

  it("masks secrets and credentials in recent turns before prediction generation", () => {
    const jwt = "eyJhbGciOiJIUzI1NiJ9.eyJzdWIiOiJ1c2VyLTEyMyJ9.signaturepart12345";
    const conversation = buildComposerPredictionConversation({
      finalReplyMessageId: FINAL_REPLY,
      messages: [
        message(
          "user",
          [
            "Use OPENAI_API_KEY=sk-proj-abc1234567890abcdef and ghp_1234567890abcdefghij123456.",
            `Authorization: Bearer ${jwt}`,
            "Also check https://alice:supersecret@api.example.com/v1?api_key=my_query_secret",
          ].join("\n"),
        ),
        finalReply(
          'Updated config with {"client_secret": "shh-top-secret", "prompt_tokens": 420} and checked src/auth.ts.',
        ),
      ],
    })!;

    expect(conversation).not.toContain("sk-proj-abc1234567890abcdef");
    expect(conversation).not.toContain("ghp_1234567890abcdefghij123456");
    expect(conversation).not.toContain(jwt);
    expect(conversation).not.toContain("supersecret");
    expect(conversation).not.toContain("my_query_secret");
    expect(conversation).not.toContain("shh-top-secret");
    expect(conversation).toContain(COMPOSER_PREDICTION_REDACTED_VALUE);
    // Benign code context and token usage counters stay intact.
    expect(conversation).toContain('"prompt_tokens": 420');
    expect(conversation).toContain("src/auth.ts");
  });
});

describe("redactComposerPredictionSecrets", () => {
  it("redacts PEM private keys, cloud keys, and cookie headers while preserving normal text", () => {
    const input = [
      "-----BEGIN RSA PRIVATE KEY-----\nMIIEowIBAAKCAQEAsecretdata\n-----END RSA PRIVATE KEY-----",
      "ANTHROPIC_API_KEY=sk-ant-api03-secretvalue123456",
      "AWS key AKIAIOSFODNN7EXAMPLE and Cookie: session=xyz123",
      "Run vitest on apps/server/src/parser.test.ts (commit 0123456789abcdef0123456789abcdef01234567)",
    ].join("\n");

    const redacted = redactComposerPredictionSecrets(input);
    expect(redacted).not.toContain("MIIEowIBAAKCAQEAsecretdata");
    expect(redacted).not.toContain("sk-ant-api03-secretvalue123456");
    expect(redacted).not.toContain("AKIAIOSFODNN7EXAMPLE");
    expect(redacted).not.toContain("session=xyz123");
    expect(redacted).toContain("apps/server/src/parser.test.ts");
    expect(redacted).toContain("0123456789abcdef0123456789abcdef01234567");
  });
});

describe("lowestSupportedEffort", () => {
  it.each([
    ["claudeAgent", "claude-opus-4-8", "low"],
    ["codex", "gpt-5.5", "low"],
    ["cursor", "gpt-5.6-sol", "none"],
    ["droid", "claude-opus-4-8", "off"],
    ["claudeAgent", "claude-haiku-4-5", null],
    ["opencode", "openai/gpt-5", null],
  ] as const)("picks the catalog minimum for %s %s", (provider, model, expected) => {
    expect(lowestSupportedEffort(provider, model)).toBe(expected);
  });
});

function settings(overrides: Partial<ServerSettings> = {}): ServerSettings {
  return { ...DEFAULT_SERVER_SETTINGS, ...overrides };
}

const claudeChat = {
  modelSelection: {
    provider: "claudeAgent",
    instanceId: "claudeAgent",
    model: "claude-opus-4-8",
    options: { effort: "max", fastMode: true },
  } as ModelSelection,
  session: session({ providerInstanceId: "claudeAgent" }),
};

describe("resolveComposerPredictionRouting", () => {
  it("uses the Git-writing model when it resolves to the chat's own instance", () => {
    const configured = {
      provider: "claudeAgent",
      instanceId: "claudeAgent",
      model: "claude-haiku-4-5",
    } as ModelSelection;
    const routing = resolveComposerPredictionRouting({
      thread: claudeChat,
      settings: settings({ textGenerationModelSelection: configured }),
    });

    expect(routing).toMatchObject({ source: "git-writing-model", modelSelection: configured });
  });

  it("runs the Git-writing model at its lowest effort instead of the Git-writing default", () => {
    const routing = resolveComposerPredictionRouting({
      thread: {
        modelSelection: {
          provider: "codex",
          instanceId: "codex",
          model: "gpt-6-astra",
          options: { reasoningEffort: "high" },
        } as ModelSelection,
        session: session({ providerInstanceId: "codex" }),
      },
      settings: settings({
        textGenerationModelSelection: {
          provider: "codex",
          instanceId: "codex",
          model: "gpt-6-luna",
        } as ModelSelection,
      }),
    });

    expect(routing).toMatchObject({
      source: "git-writing-model",
      modelSelection: { model: "gpt-6-luna", options: { reasoningEffort: "low" } },
    });
  });

  it("lowers the effort when the options travel as a list of selections", () => {
    const routing = resolveComposerPredictionRouting({
      thread: {
        modelSelection: {
          provider: "claudeAgent",
          instanceId: "claudeAgent",
          model: "claude-opus-4-8",
          options: [
            { id: "effort", value: "max" },
            { id: "fastMode", value: true },
          ],
        } as unknown as ModelSelection,
        session: session({ providerInstanceId: "claudeAgent" }),
      },
      settings: settings({
        textGenerationModelSelection: {
          provider: "claudeAgent",
          instanceId: "claudeAgent",
          model: "claude-opus-4-8",
          options: [
            { id: "effort", value: "max" },
            { id: "fastMode", value: true },
          ],
        } as unknown as ModelSelection,
      }),
    });

    expect(routing?.modelSelection.options).toEqual([
      { id: "fastMode", value: true },
      { id: "effort", value: "low" },
    ]);
  });

  it("uses the smaller prediction model when the Git-writing model is elsewhere", () => {
    const routing = resolveComposerPredictionRouting({ thread: claudeChat, settings: settings() });

    expect(routing).toMatchObject({
      source: "prediction-model",
      modelSelection: {
        provider: "claudeAgent",
        instanceId: "claudeAgent",
        model: "claude-sonnet-5-5",
      },
    });
    expect(routing?.modelSelection.options).toEqual({ effort: "low" });
  });

  it("keeps the chat's model when its provider has no prediction model", () => {
    const routing = resolveComposerPredictionRouting({
      thread: {
        modelSelection: {
          provider: "droid",
          instanceId: "droid",
          model: "claude-opus-4-8",
        } as ModelSelection,
        session: null,
      },
      settings: settings({
        providerInstances: {
          droid: { driver: "droid", enabled: true, config: {} },
        } as ServerSettings["providerInstances"],
      }),
    });

    expect(routing).toMatchObject({
      source: "chat-model",
      modelSelection: { instanceId: "droid", model: "claude-opus-4-8" },
    });
  });

  it("does not use a Git-writing model from another account of the same provider", () => {
    const routing = resolveComposerPredictionRouting({
      thread: {
        modelSelection: {
          provider: "codex",
          instanceId: "codex_work",
          model: "gpt-5.5",
        } as ModelSelection,
        session: null,
      },
      settings: settings({
        providerInstances: {
          codex_work: { driver: "codex", enabled: true, config: { homePath: "/tmp/codex-work" } },
        } as ServerSettings["providerInstances"],
      }),
    });

    expect(routing).toMatchObject({
      source: "prediction-model",
      modelSelection: {
        instanceId: "codex_work",
        model: "gpt-6-luna",
        options: { reasoningEffort: "low" },
      },
      providerOptions: { codex: expect.objectContaining({ homePath: "/tmp/codex-work" }) },
      codexHomePath: "/tmp/codex-work",
    });
  });

  it.each([
    [
      "the chat provider has no dedicated text generation",
      {
        modelSelection: { provider: "grok", instanceId: "grok", model: "grok-4.6" },
        session: null,
      },
      settings(),
    ],
    [
      "the chat's instance is disabled",
      claudeChat,
      settings({
        providerInstances: {
          claudeAgent: { driver: "claudeAgent", enabled: false, config: {} },
        } as ServerSettings["providerInstances"],
      }),
    ],
    [
      "the chat's instance is not registered",
      {
        modelSelection: {
          provider: "claudeAgent",
          instanceId: "claude_gone",
          model: "claude-opus-4-8",
        },
        session: null,
      },
      settings(),
    ],
    [
      "the live session runs on another instance",
      { ...claudeChat, session: session({ providerInstanceId: "claude_other" }) },
      settings(),
    ],
  ])("returns null when %s", (_label, thread, serverSettings) => {
    expect(
      resolveComposerPredictionRouting({
        thread: thread as typeof claudeChat,
        settings: serverSettings,
      }),
    ).toBeNull();
  });
});

describe("resolveComposerPredictionHedgeDelayMs", () => {
  const timeoutMs = 20_000;

  it("waits the default delay on a route with no history", () => {
    expect(resolveComposerPredictionHedgeDelayMs({ recentDurationsMs: [], timeoutMs })).toBe(
      COMPOSER_PREDICTION_DEFAULT_HEDGE_DELAY_MS,
    );
  });

  it("never starts sooner than the minimum on a fast route", () => {
    expect(
      resolveComposerPredictionHedgeDelayMs({
        recentDurationsMs: [2_600, 2_400, 2_900],
        timeoutMs,
      }),
    ).toBe(COMPOSER_PREDICTION_MIN_HEDGE_DELAY_MS);
  });

  it("waits twice the usual time and ignores a single outlier", () => {
    expect(
      resolveComposerPredictionHedgeDelayMs({
        recentDurationsMs: [4_000, 17_000, 4_200],
        timeoutMs,
      }),
    ).toBe(8_400);
  });

  it("gives a slow route no second attempt", () => {
    expect(
      resolveComposerPredictionHedgeDelayMs({ recentDurationsMs: [9_000, 11_000], timeoutMs }),
    ).toBeNull();
  });
});

describe("warm-session native fast path and cold fallback", () => {
  const THREAD = ThreadId.makeUnsafe("thread-warm-fast-path");

  it("serves Claude promptSuggestions from hot cache with secret masking and skips cold fallback", async () => {
    const cache = createHotSessionPredictionCache({ nowMs: () => 1_000 });
    const claudeToken = ["sk", "ant", "api03", "warmcachesuggestion1234"].join("-");
    recordClaudePromptSuggestion({
      threadId: THREAD,
      turnId: TURN,
      suggestion: `Run unit tests without ${claudeToken}`,
      cache,
    });

    const cached = resolveWarmCachedComposerPrediction({
      threadId: THREAD,
      turnId: TURN,
      provider: "claudeAgent",
      hotSessionCache: cache,
      nowMs: 1_500,
    });
    expect(cached).toEqual({
      source: "hot-cache",
      suggestion: `Run unit tests without ${COMPOSER_PREDICTION_REDACTED_VALUE}`,
    });

    const routing = resolveComposerPredictionRouting({ thread: claudeChat, settings: settings() })!;
    const fallbackCold = vi.fn(() => Effect.succeed({ suggestion: "Should not run" }));

    const resolved = await Effect.runPromise(
      resolveComposerPredictionWithFastPath({
        threadId: THREAD,
        turnId: TURN,
        conversation: "User: Fix parser\n\nAssistant: Fixed.",
        routing,
        hotSessionCache: cache,
        nowMs: 1_500,
        fallbackCold,
      }),
    );

    expect(resolved).toEqual({
      source: "hot-cache",
      suggestion: `Run unit tests without ${COMPOSER_PREDICTION_REDACTED_VALUE}`,
    });
    expect(fallbackCold).not.toHaveBeenCalled();
  });

  it("uses Codex thread/sample warm session hook with secret masking before falling back to cold generation", async () => {
    const githubToken = ["ghp", "codexwarmsampler9876543210ab"].join("_");
    const slackAppToken = ["xapp", "1", "A0123456789", "secret9876543210"].join("-");
    const codexThread = {
      modelSelection: {
        provider: "codex",
        instanceId: "codex",
        model: "gpt-6-astra",
      } as ModelSelection,
      session: session({ providerName: "codex", providerInstanceId: "codex" }),
    };
    const routing = resolveComposerPredictionRouting({
      thread: codexThread,
      settings: settings(),
    })!;
    const rpc = vi.fn(async (_method: "thread/sample", params: { readonly prompt: string }) => {
      expect(params.prompt).not.toContain(githubToken);
      expect(params.prompt).toContain(COMPOSER_PREDICTION_REDACTED_VALUE);
      return {
        outputText: `Verify rotation of ${slackAppToken} and re-run lint.`,
      };
    });
    const codexSampler = createCodexWarmSessionPredictionSampler({
      hasActiveSession: () => true,
      request: rpc,
    });
    const fallbackCold = vi.fn(() => Effect.succeed({ suggestion: "Cold fallback suggestion" }));

    const warmResolved = await Effect.runPromise(
      resolveComposerPredictionWithFastPath({
        threadId: THREAD,
        turnId: TURN,
        conversation: `User: Rotate ${githubToken}\n\nAssistant: Done.`,
        routing,
        hotSessionCache: createHotSessionPredictionCache(),
        getHotSessionSampler: (provider) => (provider === "codex" ? codexSampler : undefined),
        fallbackCold,
      }),
    );

    expect(warmResolved).toEqual({
      source: "warm-sampler",
      suggestion: `Verify rotation of ${COMPOSER_PREDICTION_REDACTED_VALUE} and re-run lint.`,
    });
    expect(rpc).toHaveBeenCalledTimes(1);
    expect(fallbackCold).not.toHaveBeenCalled();

    // When Codex app-server does not support thread/sample (-32601), falls back to cold flow cleanly.
    rpc.mockRejectedValueOnce(Object.assign(new Error("Method not found"), { code: -32601 }));
    const coldResolved = await Effect.runPromise(
      resolveComposerPredictionWithFastPath({
        threadId: THREAD,
        turnId: TurnId.makeUnsafe("turn-3"),
        conversation: `User: Check ${githubToken}\n\nAssistant: Checked.`,
        routing,
        hotSessionCache: createHotSessionPredictionCache(),
        getHotSessionSampler: (provider) => (provider === "codex" ? codexSampler : undefined),
        fallbackCold: ({ conversation }) => {
          expect(conversation).not.toContain(githubToken);
          expect(conversation).toContain(COMPOSER_PREDICTION_REDACTED_VALUE);
          return Effect.succeed({
            suggestion: `Push fix without ${slackAppToken}`,
          });
        },
      }),
    );

    expect(coldResolved).toEqual({
      source: "cold-fallback",
      suggestion: `Push fix without ${COMPOSER_PREDICTION_REDACTED_VALUE}`,
    });
    expect(codexSampler.isSupported()).toBe(false);
  });

  it("returns null from resolveWarmSessionSamplerPrediction when sampler fails or times out", async () => {
    const failing = await Effect.runPromise(
      resolveWarmSessionSamplerPrediction({
        threadId: THREAD,
        turnId: TURN,
        conversation: "User: Hi\n\nAssistant: Hello.",
        modelSelection: claudeChat.modelSelection,
        timeout: Duration.millis(50),
        getHotSessionSampler: () => ({
          provider: "claudeAgent",
          sample: () => Effect.fail(new Error("warm channel closed")),
        }),
      }),
    );
    expect(failing).toBeNull();
  });
});
