import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";

import type { VoiceDictationRequest } from "@qooqi/contracts";
import { afterEach, beforeEach, describe, expect, it } from "vitest";

import { encodePcm16AsWav } from "./audioValidation.ts";
import { SherpaOnnxWorkerHost, buildVoiceWorkerChildEnvironment } from "./sherpaOnnxWorkerHost.ts";

function makeValidWavRequest(
  overrides: Partial<VoiceDictationRequest> = {},
): VoiceDictationRequest {
  const pcm = Buffer.alloc(160, 0x01);
  const wav = encodePcm16AsWav(pcm, 16_000, 1);
  return {
    mimeType: "audio/wav",
    sampleRateHz: 16_000,
    channels: 1,
    durationMs: 1_000,
    audioBase64: wav.toString("base64"),
    allowFallback: true,
    ...overrides,
  };
}

/**
 * Clean-room test worker script speaking the exact bounded NDJSON stdio RPC
 * protocol. Supports:
 * - normal echo transcription + reporting its sanitized env/mem-arena flags
 * - `prompt === "HANG_IGNORE_SIGTERM"` to simulate a wedged native ONNX worker
 *   that ignores SIGTERM and must be terminated with SIGKILL + verified exit
 * - `prompt === "CORRUPT_JSON"` to test protocol violation teardown
 */
const MOCK_WORKER_SCRIPT = `
const readline = require("node:readline");

process.on("SIGTERM", () => {
  if (global.__ignoreSigterm) {
    return;
  }
  process.exit(0);
});

const rl = readline.createInterface({ input: process.stdin, crlfDelay: Infinity });
rl.on("line", (line) => {
  if (!line.trim()) return;
  const req = JSON.parse(line);
  const prompt = req.params && req.params.prompt;
  if (prompt === "HANG_IGNORE_SIGTERM") {
    global.__ignoreSigterm = true;
    // Keep the event loop alive while ignoring SIGTERM to simulate a wedged native ONNX call.
    setInterval(() => {}, 60_000);
    return;
  }
  if (prompt === "CORRUPT_JSON") {
    process.stdout.write("{not-valid-json\\n");
    return;
  }
  if (prompt === "INSPECT_ENV") {
    const info = {
      pid: process.pid,
      ortArena: process.env.ORT_ENABLE_CPU_MEM_ARENA,
      sherpaArena: process.env.SHERPA_ONNX_ENABLE_CPU_MEM_ARENA,
      hasQooqiToken: Object.prototype.hasOwnProperty.call(process.env, "QOOQI_AUTH_TOKEN"),
      hasOpenAiKey: Object.prototype.hasOwnProperty.call(process.env, "OPENAI_API_KEY"),
      hasGroqKey: Object.prototype.hasOwnProperty.call(process.env, "GROQ_API_KEY"),
      hasElevenKey: Object.prototype.hasOwnProperty.call(process.env, "ELEVENLABS_API_KEY"),
      hasAnthropicKey: Object.prototype.hasOwnProperty.call(process.env, "ANTHROPIC_API_KEY"),
      hasNodeOptions: Object.prototype.hasOwnProperty.call(process.env, "NODE_OPTIONS"),
      enableCpuMemArenaParam: req.params.enableCpuMemArena,
    };
    process.stdout.write(JSON.stringify({ id: req.id, ok: true, text: JSON.stringify(info) }) + "\\n");
    return;
  }
  process.stdout.write(JSON.stringify({
    id: req.id,
    ok: true,
    text: "transcribed-pid-" + process.pid + "-" + req.params.modelId,
    language: req.params.language || "en",
    processingMs: 12,
  }) + "\\n");
});
`;

function isPidAlive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
}

describe("SherpaOnnxWorkerHost", () => {
  let tempDir: string;
  let workerScriptPath: string;
  const hostsToDispose: SherpaOnnxWorkerHost[] = [];

  beforeEach(async () => {
    tempDir = await fs.mkdtemp(path.join(os.tmpdir(), "qooqi-sherpa-worker-test-"));
    workerScriptPath = path.join(tempDir, "mock-worker.cjs");
    await fs.writeFile(workerScriptPath, MOCK_WORKER_SCRIPT, "utf8");
  });

  afterEach(async () => {
    while (hostsToDispose.length > 0) {
      const host = hostsToDispose.pop();
      await host?.dispose();
    }
    await fs.rm(tempDir, { recursive: true, force: true });
  });

  it("strips control-plane & provider credentials and sets EnableCpuMemArena=0 env hints", () => {
    const env = buildVoiceWorkerChildEnvironment(
      {
        PATH: "/usr/bin",
        QOOQI_AUTH_TOKEN: "secret-control-plane",
        QOOQI_DESKTOP_BUNDLE_ID: "si.qooqi.app",
        OPENAI_API_KEY: "sk-openai-secret",
        ANTHROPIC_API_KEY: "sk-ant-secret",
        GROQ_API_KEY: "gsk_secret",
        ELEVENLABS_API_KEY: "xi_secret",
        XI_API_KEY: "xi_secret2",
        CUSTOM_DB_PASSWORD: "pw",
        NODE_OPTIONS: "--require /evil.js",
        LANG: "en_US.UTF-8",
      },
      { numThreads: 3 },
    );

    expect(env.PATH).toBe("/usr/bin");
    expect(env.LANG).toBe("en_US.UTF-8");
    expect(env.QOOQI_AUTH_TOKEN).toBeUndefined();
    expect(env.QOOQI_DESKTOP_BUNDLE_ID).toBeUndefined();
    expect(env.OPENAI_API_KEY).toBeUndefined();
    expect(env.ANTHROPIC_API_KEY).toBeUndefined();
    expect(env.GROQ_API_KEY).toBeUndefined();
    expect(env.ELEVENLABS_API_KEY).toBeUndefined();
    expect(env.XI_API_KEY).toBeUndefined();
    expect(env.CUSTOM_DB_PASSWORD).toBeUndefined();
    expect(env.NODE_OPTIONS).toBeUndefined();
    expect(env.ORT_ENABLE_CPU_MEM_ARENA).toBe("0");
    expect(env.ONNXRUNTIME_ENABLE_CPU_MEM_ARENA).toBe("0");
    expect(env.SHERPA_ONNX_ENABLE_CPU_MEM_ARENA).toBe("0");
    expect(env.OMP_NUM_THREADS).toBe("3");
  });

  it("cleanly reports runtime-unavailable when sherpa-onnx binary/addon is not installed", async () => {
    const host = new SherpaOnnxWorkerHost({
      runtimeBinaryPath: path.join(tempDir, "nonexistent-sherpa-onnx-worker"),
    });
    hostsToDispose.push(host);

    const probe = await host.checkRuntimeAvailability();
    expect(probe.available).toBe(false);
    expect(probe.reason).toContain("sherpa-onnx");

    await expect(
      host.transcribe({
        request: makeValidWavRequest(),
        modelId: "parakeet-tdt-0.6b-v3-int8",
        modelDir: tempDir,
      }),
    ).rejects.toMatchObject({
      code: "RUNTIME_UNAVAILABLE",
      provider: "local-sherpa-onnx",
      retryable: true,
    });
    expect(host.getMetrics().spawnCount).toBe(0);
  });

  it("validates WAV/PCM input headers before spawning the child worker", async () => {
    const host = new SherpaOnnxWorkerHost({
      workerLaunch: { command: process.execPath, args: [workerScriptPath] },
    });
    hostsToDispose.push(host);

    await expect(
      host.transcribe({
        request: makeValidWavRequest({
          audioBase64: Buffer.from("NOT_A_RIFF_WAVE_FILE_DATA").toString("base64"),
        }),
        modelId: "parakeet-tdt-0.6b-v3-int8",
        modelDir: tempDir,
      }),
    ).rejects.toMatchObject({ code: "INVALID_AUDIO" });

    // Worker was never spawned for invalid audio.
    expect(host.getMetrics().spawnCount).toBe(0);
  });

  it("spawns isolated child worker with stripped credentials and EnableCpuMemArena=0", async () => {
    const host = new SherpaOnnxWorkerHost({
      workerLaunch: { command: process.execPath, args: [workerScriptPath] },
      baseEnv: {
        ...process.env,
        QOOQI_AUTH_TOKEN: "top-secret-qooqi",
        OPENAI_API_KEY: "sk-top-secret-openai",
        GROQ_API_KEY: "gsk_top_secret_groq",
        ELEVENLABS_API_KEY: "xi_top_secret_eleven",
        ANTHROPIC_API_KEY: "sk-ant-top-secret",
        NODE_OPTIONS: "--inspect",
      },
      idleUnloadMs: 60_000,
    });
    hostsToDispose.push(host);

    const result = await host.transcribe({
      request: makeValidWavRequest({ prompt: "INSPECT_ENV" }),
      modelId: "parakeet-tdt-0.6b-v3-int8",
      modelDir: tempDir,
    });

    const envReport = JSON.parse(result.text) as Record<string, unknown>;
    expect(envReport.ortArena).toBe("0");
    expect(envReport.sherpaArena).toBe("0");
    expect(envReport.enableCpuMemArenaParam).toBe(false);
    expect(envReport.hasQooqiToken).toBe(false);
    expect(envReport.hasOpenAiKey).toBe(false);
    expect(envReport.hasGroqKey).toBe(false);
    expect(envReport.hasElevenKey).toBe(false);
    expect(envReport.hasAnthropicKey).toBe(false);
    expect(envReport.hasNodeOptions).toBe(false);
    expect(host.getMetrics().running).toBe(true);
  });

  it("enforces hard per-utterance timeout with SIGKILL + verified exit + clean respawn", async () => {
    const host = new SherpaOnnxWorkerHost({
      workerLaunch: { command: process.execPath, args: [workerScriptPath] },
      utteranceTimeoutMs: 180,
      idleUnloadMs: 60_000,
    });
    hostsToDispose.push(host);

    // 1. Warm up a healthy worker and record its PID.
    const first = await host.transcribe({
      request: makeValidWavRequest(),
      modelId: "parakeet-tdt-0.6b-v3-int8",
      modelDir: tempDir,
    });
    const firstPid = first.workerPid!;
    expect(firstPid).toBeGreaterThan(1);
    expect(isPidAlive(firstPid)).toBe(true);

    // 2. Send a wedged utterance that ignores SIGTERM -> must timeout and escalate to SIGKILL.
    await expect(
      host.transcribe({
        request: makeValidWavRequest({ prompt: "HANG_IGNORE_SIGTERM" }),
        modelId: "parakeet-tdt-0.6b-v3-int8",
        modelDir: tempDir,
      }),
    ).rejects.toMatchObject({
      code: "WORKER_TIMEOUT",
      provider: "local-sherpa-onnx",
      retryable: true,
    });

    const afterKill = host.getMetrics();
    expect(afterKill.running).toBe(false);
    expect(afterKill.timeoutCount).toBe(1);
    expect(afterKill.lastKilledPid).toBe(firstPid);
    expect(afterKill.lastTeardownEscalated).toBe(true);
    expect(isPidAlive(firstPid)).toBe(false);

    // 3. Subsequent utterance cleanly respawns a brand-new worker PID and succeeds.
    const recovered = await host.transcribe({
      request: makeValidWavRequest(),
      modelId: "whisper-turbo-int8",
      modelDir: tempDir,
    });
    expect(recovered.workerPid).not.toBe(firstPid);
    expect(recovered.text).toContain("whisper-turbo-int8");
    expect(host.getMetrics().respawnCount).toBe(1);
  });

  it("automatically unloads an idle worker after inactivity and respawns on next utterance", async () => {
    let resolveUnload!: (pid: number | null) => void;
    const unloaded = new Promise<number | null>((resolve) => {
      resolveUnload = resolve;
    });

    const host = new SherpaOnnxWorkerHost({
      workerLaunch: { command: process.execPath, args: [workerScriptPath] },
      idleUnloadMs: 120,
      onIdleUnload: (pid) => resolveUnload(pid),
    });
    hostsToDispose.push(host);

    const first = await host.transcribe({
      request: makeValidWavRequest(),
      modelId: "parakeet-tdt-0.6b-v3-int8",
      modelDir: tempDir,
    });
    const firstPid = first.workerPid!;
    expect(host.getMetrics().running).toBe(true);

    const unloadedPid = await unloaded;
    expect(unloadedPid).toBe(firstPid);
    expect(host.getMetrics().running).toBe(false);
    expect(host.getMetrics().idleUnloadCount).toBe(1);
    expect(isPidAlive(firstPid)).toBe(false);

    // Next utterance seamlessly respawns a fresh worker.
    const second = await host.transcribe({
      request: makeValidWavRequest(),
      modelId: "parakeet-tdt-0.6b-v3-int8",
      modelDir: tempDir,
    });
    expect(second.workerPid).not.toBe(firstPid);
    expect(host.getMetrics().running).toBe(true);
    expect(host.getMetrics().respawnCount).toBe(1);
  });

  it("tears down worker on malformed JSON RPC output and recovers on next utterance", async () => {
    const host = new SherpaOnnxWorkerHost({
      workerLaunch: { command: process.execPath, args: [workerScriptPath] },
      idleUnloadMs: 60_000,
    });
    hostsToDispose.push(host);

    await expect(
      host.transcribe({
        request: makeValidWavRequest({ prompt: "CORRUPT_JSON" }),
        modelId: "parakeet-tdt-0.6b-v3-int8",
        modelDir: tempDir,
      }),
    ).rejects.toMatchObject({ code: "WORKER_PROTOCOL_ERROR" });

    expect(host.getMetrics().running).toBe(false);

    const next = await host.transcribe({
      request: makeValidWavRequest(),
      modelId: "parakeet-tdt-0.6b-v3-int8",
      modelDir: tempDir,
    });
    expect(next.text).toContain("parakeet-tdt-0.6b-v3-int8");
  });
});
