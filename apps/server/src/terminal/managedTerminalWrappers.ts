// FILE: managedTerminalWrappers.ts
// Purpose: Create Superset-style managed command wrappers so terminal agent identity is canonical
// and survives zsh startup that rewrites PATH.

import fs from "node:fs/promises";
import path from "node:path";

import {
  defaultTerminalTitleForCliKind,
  managedTerminalCommandNameForCliKind,
  QOOQI_TERMINAL_HOOK_OSC_PREFIX,
  QOOQI_TERMINAL_CLI_KIND_ENV_KEY,
  type TerminalAgentHookEventType,
  type ManagedTerminalCliKind,
} from "@qooqi/shared/terminalThreads";

import { envPathKeyFor, resolveExecutable } from "../executableLookup.ts";
import {
  ensurePrivateDirectory,
  PRIVATE_EXECUTABLE_FILE_MODE,
  PRIVATE_FILE_MODE,
} from "../privatePathPermissions";

export interface ManagedTerminalWrapperState {
  binDir: string | null;
  codexHomeDir: string | null;
  hookScriptPath: string | null;
  claudeSettingsPath: string | null;
  zshDir: string | null;
  targetPathByCliKind: Partial<Record<ManagedTerminalCliKind, string>>;
}

export interface ManagedTerminalProfile {
  readonly instanceId?: string;
  readonly commandName: string;
  readonly targetPath: string;
  readonly environment: Readonly<Record<string, string>>;
  readonly isolateEnvironment: boolean;
  readonly omittedSensitiveEnvironmentNames?: ReadonlyArray<string>;
}

const PROVIDER_PROFILE_MANIFEST_FILENAME = "provider-profiles.json";

function shellQuote(value: string): string {
  return `'${value.replaceAll("'", `'"'"'`)}'`;
}

function buildHookOscSequence(eventType: TerminalAgentHookEventType): string {
  return `\\033]${QOOQI_TERMINAL_HOOK_OSC_PREFIX}${eventType}\\007`;
}

function buildNotifyHookScript(): string {
  return `#!/bin/sh
set -eu
if [ "$#" -gt 0 ]; then
  _qooqi_hook_input="$1"
else
  _qooqi_hook_input="$(cat)"
fi

_qooqi_extract_event() {
  printf '%s' "$_qooqi_hook_input" | sed -n "s/.*\\"$1\\"[[:space:]]*:[[:space:]]*\\"\\([^\\"]*\\)\\".*/\\1/p" | head -n 1
}

_qooqi_event="$(_qooqi_extract_event hook_event_name)"
if [ -z "$_qooqi_event" ]; then
  _qooqi_type="$(_qooqi_extract_event type)"
  case "$_qooqi_type" in
    task_started|userPromptSubmitted|user_prompt_submit)
      _qooqi_event="Start"
      ;;
    task_complete|agent-turn-complete|stop|session_end|sessionEnd)
      _qooqi_event="Stop"
      ;;
    exec_approval_request|apply_patch_approval_request|request_user_input)
      _qooqi_event="PermissionRequest"
      ;;
  esac
fi

_qooqi_emit_osc() {
  _qooqi_sequence="$1"
  if [ -w /dev/tty ]; then
    printf '%b' "$_qooqi_sequence" > /dev/tty 2>/dev/null || printf '%b' "$_qooqi_sequence"
    return
  fi
  printf '%b' "$_qooqi_sequence"
}

case "$_qooqi_event" in
  UserPromptSubmit|PostToolUse|PostToolUseFailure|Start)
    _qooqi_emit_osc '${buildHookOscSequence("Start")}'
    ;;
  Stop)
    _qooqi_emit_osc '${buildHookOscSequence("Stop")}'
    ;;
  PermissionRequest|PreToolUse|Notification)
    _qooqi_emit_osc '${buildHookOscSequence("PermissionRequest")}'
    ;;
esac
`;
}

function buildClaudeSettingsJson(notifyHookPath: string): string {
  const command = notifyHookPath;
  return JSON.stringify(
    {
      hooks: {
        UserPromptSubmit: [{ hooks: [{ type: "command", command }] }],
        Stop: [{ hooks: [{ type: "command", command }] }],
        PostToolUse: [{ matcher: "*", hooks: [{ type: "command", command }] }],
        PostToolUseFailure: [{ matcher: "*", hooks: [{ type: "command", command }] }],
        PermissionRequest: [{ matcher: "*", hooks: [{ type: "command", command }] }],
        Notification: [{ matcher: "*", hooks: [{ type: "command", command }] }],
      },
    },
    null,
    2,
  );
}

function buildCodexHooksJson(notifyHookPath: string): string {
  const command = notifyHookPath;
  return JSON.stringify(
    {
      hooks: {
        UserPromptSubmit: [{ hooks: [{ type: "command", command }] }],
        Stop: [{ hooks: [{ type: "command", command }] }],
      },
    },
    null,
    2,
  );
}

function buildCodexWrapperScript(input: {
  codexHomeDir: string;
  notifyHookPath: string;
  targetPath: string;
}): string {
  const { codexHomeDir, notifyHookPath, targetPath } = input;
  return [
    `export CODEX_HOME=${shellQuote(codexHomeDir)}`,
    `if [ -f ${shellQuote(notifyHookPath)} ]; then`,
    "  export CODEX_TUI_RECORD_SESSION=1",
    '  if [ -z "${CODEX_TUI_SESSION_LOG_PATH:-}" ]; then',
    '    _qooqi_codex_ts="$(date +%s 2>/dev/null || echo "$$")"',
    '    export CODEX_TUI_SESSION_LOG_PATH="${TMPDIR:-/tmp}/qooqi-codex-session-$$_${_qooqi_codex_ts}.jsonl"',
    "  fi",
    "  (",
    '    _qooqi_log="$CODEX_TUI_SESSION_LOG_PATH"',
    `    _qooqi_notify=${shellQuote(notifyHookPath)}`,
    '    _qooqi_last_turn_id=""',
    '    _qooqi_last_approval_id=""',
    '    _qooqi_last_exec_call_id=""',
    "    _qooqi_approval_fallback_seq=0",
    "",
    "    _qooqi_emit_event() {",
    '      _qooqi_event="$1"',
    `      _qooqi_payload=$(printf '{"hook_event_name":"%s"}' "$_qooqi_event")`,
    '      "$_qooqi_notify" "$_qooqi_payload" >/dev/null 2>&1 || true',
    "    }",
    "",
    "    _qooqi_i=0",
    '    while [ ! -f "$_qooqi_log" ] && [ "$_qooqi_i" -lt 200 ]; do',
    "      _qooqi_i=$((_qooqi_i + 1))",
    "      sleep 0.05",
    "    done",
    '    if [ ! -f "$_qooqi_log" ]; then',
    "      exit 0",
    "    fi",
    "",
    '    tail -n 0 -F "$_qooqi_log" 2>/dev/null | while IFS= read -r _qooqi_line; do',
    '      case "$_qooqi_line" in',
    `        *'"dir":"to_tui"'*'"kind":"codex_event"'*'"msg":{"type":"task_started"'*)`,
    `          _qooqi_turn_id=$(printf '%s\n' "$_qooqi_line" | awk -F'"turn_id":"' 'NF > 1 { sub(/".*/, "", $2); print $2; exit }')`,
    '          [ -n "$_qooqi_turn_id" ] || _qooqi_turn_id="task_started"',
    '          if [ "$_qooqi_turn_id" != "$_qooqi_last_turn_id" ]; then',
    '            _qooqi_last_turn_id="$_qooqi_turn_id"',
    '            _qooqi_emit_event "Start"',
    "          fi",
    "          ;;",
    `        *'"dir":"to_tui"'*'"kind":"codex_event"'*'"msg":{"type":"'*'_approval_request"'*)`,
    `          _qooqi_approval_id=$(printf '%s\n' "$_qooqi_line" | awk -F'"id":"' 'NF > 1 { sub(/".*/, "", $2); print $2; exit }')`,
    `          [ -n "$_qooqi_approval_id" ] || _qooqi_approval_id=$(printf '%s\n' "$_qooqi_line" | awk -F'"approval_id":"' 'NF > 1 { sub(/".*/, "", $2); print $2; exit }')`,
    `          [ -n "$_qooqi_approval_id" ] || _qooqi_approval_id=$(printf '%s\n' "$_qooqi_line" | awk -F'"call_id":"' 'NF > 1 { sub(/".*/, "", $2); print $2; exit }')`,
    '          if [ -z "$_qooqi_approval_id" ]; then',
    "            _qooqi_approval_fallback_seq=$((_qooqi_approval_fallback_seq + 1))",
    '            _qooqi_approval_id="approval_request_${_qooqi_approval_fallback_seq}"',
    "          fi",
    '          if [ "$_qooqi_approval_id" != "$_qooqi_last_approval_id" ]; then',
    '            _qooqi_last_approval_id="$_qooqi_approval_id"',
    '            _qooqi_emit_event "PermissionRequest"',
    "          fi",
    "          ;;",
    `        *'"dir":"to_tui"'*'"kind":"codex_event"'*'"msg":{"type":"exec_command_begin"'*)`,
    `          _qooqi_exec_call_id=$(printf '%s\n' "$_qooqi_line" | awk -F'"call_id":"' 'NF > 1 { sub(/".*/, "", $2); print $2; exit }')`,
    '          if [ -n "$_qooqi_exec_call_id" ]; then',
    '            if [ "$_qooqi_exec_call_id" != "$_qooqi_last_exec_call_id" ]; then',
    '              _qooqi_last_exec_call_id="$_qooqi_exec_call_id"',
    '              _qooqi_emit_event "Start"',
    "            fi",
    "          else",
    '            _qooqi_emit_event "Start"',
    "          fi",
    "          ;;",
    "      esac",
    "    done",
    "  ) &",
    "  QOOQI_CODEX_START_WATCHER_PID=$!",
    "fi",
    `${shellQuote(targetPath)} --enable codex_hooks -c ${shellQuote(`notify=["bash",${JSON.stringify(notifyHookPath)}]`)} "$@"`,
    "_qooqi_status=$?",
    'if [ -n "${QOOQI_CODEX_START_WATCHER_PID:-}" ]; then',
    '  kill "$QOOQI_CODEX_START_WATCHER_PID" >/dev/null 2>&1 || true',
    '  wait "$QOOQI_CODEX_START_WATCHER_PID" 2>/dev/null || true',
    "fi",
    'exit "$_qooqi_status"',
  ].join("\n");
}

function buildWrapperScript(input: {
  claudeSettingsPath: string;
  cliKind: ManagedTerminalCliKind;
  codexHomeDir: string;
  notifyHookPath: string;
  targetPath: string;
}): string {
  const { claudeSettingsPath, cliKind, codexHomeDir, notifyHookPath, targetPath } = input;
  const commandName = managedTerminalCommandNameForCliKind(cliKind);
  const title = defaultTerminalTitleForCliKind(cliKind);
  const commandBody =
    cliKind === "claude"
      ? `exec ${shellQuote(targetPath)} --settings ${shellQuote(claudeSettingsPath)} "$@"`
      : buildCodexWrapperScript({ codexHomeDir, notifyHookPath, targetPath });
  return [
    "#!/bin/sh",
    `# Managed ${commandName} wrapper injected by qooqi terminal sessions.`,
    `printf '\\033]0;%s\\007' ${shellQuote(title)}`,
    `export ${QOOQI_TERMINAL_CLI_KIND_ENV_KEY}=${shellQuote(cliKind)}`,
    commandBody,
    "",
  ].join("\n");
}

const PROFILE_INHERITED_ENV_KEYS = [
  "ALL_PROXY",
  "CURL_CA_BUNDLE",
  "COLORTERM",
  "COMSPEC",
  "SYSTEMROOT",
  "WINDIR",
  "PATHEXT",
  "TEMP",
  "TMP",
  "FORCE_COLOR",
  "GIT_SSL_CAINFO",
  "HTTP_PROXY",
  "HTTPS_PROXY",
  "http_proxy",
  "https_proxy",
  "LANG",
  "LANGUAGE",
  "LC_ALL",
  "LOGNAME",
  "NODE_EXTRA_CA_CERTS",
  "NO_COLOR",
  "NO_PROXY",
  "no_proxy",
  "PATH",
  "REQUESTS_CA_BUNDLE",
  "SHELL",
  "SSL_CERT_DIR",
  "SSL_CERT_FILE",
  "SSH_AUTH_SOCK",
  "TERM",
  "TMPDIR",
  "TZ",
  "USER",
  "XDG_RUNTIME_DIR",
] as const;

export function buildProviderProfileProcessEnv(
  profile: ManagedTerminalProfile,
  baseEnv: NodeJS.ProcessEnv,
): NodeJS.ProcessEnv {
  const inherited = profile.isolateEnvironment
    ? Object.fromEntries(
        Object.entries(baseEnv).filter(([key]) =>
          PROFILE_INHERITED_ENV_KEYS.some((allowed) => allowed.toUpperCase() === key.toUpperCase()),
        ),
      )
    : baseEnv;
  return { ...inherited, ...profile.environment };
}

export function buildProviderProfileWrapperScript(profile: ManagedTerminalProfile): string {
  const fixedEnvironment = Object.entries(profile.environment).toSorted(([left], [right]) =>
    left.localeCompare(right),
  );
  const environmentArguments = profile.isolateEnvironment
    ? [
        "exec env -i \\",
        ...PROFILE_INHERITED_ENV_KEYS.map((name) => [`  ${name}="\${${name}:-}" `, "\\"].join("")),
        ...fixedEnvironment.map(([name, value]) =>
          [`  ${name}=${shellQuote(value)} `, "\\"].join(""),
        ),
        `  ${shellQuote(profile.targetPath)} "$@"`,
      ]
    : [
        ...fixedEnvironment.map(([name, value]) => `export ${name}=${shellQuote(value)}`),
        `exec ${shellQuote(profile.targetPath)} "$@"`,
      ];
  return [
    "#!/bin/sh",
    `# Qooqi provider profile: ${profile.commandName}`,
    ...(profile.omittedSensitiveEnvironmentNames?.length
      ? [
          `# Sensitive environment is intentionally not serialized: ${profile.omittedSensitiveEnvironmentNames.join(
            ", ",
          )}`,
        ]
      : []),
    ...environmentArguments,
    "",
  ].join("\n");
}

async function pathExists(targetPath: string): Promise<boolean> {
  try {
    await fs.access(targetPath);
    return true;
  } catch {
    return false;
  }
}

async function writeFileIfChanged(filePath: string, content: string, mode: number): Promise<void> {
  let currentContent: string | null = null;
  try {
    currentContent = await fs.readFile(filePath, "utf8");
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
  }
  if (currentContent !== content) {
    await fs.writeFile(filePath, content, { mode });
  }
  try {
    await fs.chmod(filePath, mode);
  } catch {
    // Best effort.
  }
}

async function readProviderProfileManifest(rootDir: string): Promise<string[]> {
  try {
    const parsed: unknown = JSON.parse(
      await fs.readFile(path.join(rootDir, PROVIDER_PROFILE_MANIFEST_FILENAME), "utf8"),
    );
    return Array.isArray(parsed)
      ? parsed.filter(
          (value): value is string =>
            typeof value === "string" && /^[A-Za-z][A-Za-z0-9_-]{0,127}$/.test(value),
        )
      : [];
  } catch {
    return [];
  }
}

async function synchronizeProviderProfileWrappers(
  rootDir: string,
  profiles: ReadonlyArray<ManagedTerminalProfile>,
): Promise<void> {
  const nextNames = new Set(profiles.map((profile) => profile.commandName));
  for (const previousName of await readProviderProfileManifest(rootDir)) {
    if (nextNames.has(previousName)) continue;
    try {
      await fs.unlink(path.join(rootDir, previousName));
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
    }
  }
  for (const profile of profiles) {
    await writeFileIfChanged(
      path.join(rootDir, profile.commandName),
      buildProviderProfileWrapperScript(profile),
      PRIVATE_EXECUTABLE_FILE_MODE,
    );
  }
  await writeFileIfChanged(
    path.join(rootDir, PROVIDER_PROFILE_MANIFEST_FILENAME),
    `${JSON.stringify([...nextNames].toSorted(), null, 2)}\n`,
    PRIVATE_FILE_MODE,
  );
}

// Restore the user's parameter, including the unset state that makes zsh use HOME.
function restoreZshDotDir(variable: "QOOQI_ORIGINAL_ZDOTDIR" | "_qooqi_user_zdotdir"): string {
  return `if [[ -v ${variable} ]]; then
  ZDOTDIR="\${${variable}}"
else
  unset ZDOTDIR
fi
`;
}

function sourceZshStartupFile(file: ".zshenv" | ".zprofile" | ".zshrc"): string {
  return `[[ -f "\${ZDOTDIR-$HOME}/${file}" ]] && source "\${ZDOTDIR-$HOME}/${file}"
`;
}

function buildManagedZshRc(): string {
  return `# Qooqi zsh rc wrapper
${restoreZshDotDir("_qooqi_user_zdotdir")}unset _qooqi_user_zdotdir
${sourceZshStartupFile(".zshrc")}if [ -n "\${QOOQI_MANAGED_BIN_DIR:-}" ] && [ -d "\${QOOQI_MANAGED_BIN_DIR}" ]; then
  case ":$PATH:" in
    *:\${QOOQI_MANAGED_BIN_DIR}:*) ;;
    *) export PATH="\${QOOQI_MANAGED_BIN_DIR}:$PATH" ;;
  esac
  unalias claude 2>/dev/null || true
  claude() {
    if [ -x "\${QOOQI_MANAGED_BIN_DIR}/claude" ] && [ ! -d "\${QOOQI_MANAGED_BIN_DIR}/claude" ]; then
      "\${QOOQI_MANAGED_BIN_DIR}/claude" "$@"
    else
      command claude "$@"
    fi
  }
  unalias codex 2>/dev/null || true
  codex() {
    if [ -x "\${QOOQI_MANAGED_BIN_DIR}/codex" ] && [ ! -d "\${QOOQI_MANAGED_BIN_DIR}/codex" ]; then
      "\${QOOQI_MANAGED_BIN_DIR}/codex" "$@"
    else
      command codex "$@"
    fi
  }
  typeset -ga precmd_functions 2>/dev/null || true
  _qooqi_ensure_managed_bin() {
    case ":$PATH:" in
      *:\${QOOQI_MANAGED_BIN_DIR}:*) ;;
      *) PATH="\${QOOQI_MANAGED_BIN_DIR}:$PATH" ;;
    esac
  }
  {
    precmd_functions=(\${precmd_functions:#_qooqi_ensure_managed_bin} _qooqi_ensure_managed_bin)
  } 2>/dev/null || true
fi
`;
}

async function ensureManagedZshWrappers(zshDir: string): Promise<void> {
  await ensurePrivateDirectory(zshDir);
  // Only the interactive startup stages still need Qooqi's wrapper directory.
  // Carry any change made by user code forward, and let zsh use it after .zshrc.
  const continueToManagedRc = `if [[ -o interactive && -o rcs ]]; then
  if [[ -v ZDOTDIR ]]; then
    _qooqi_user_zdotdir="$ZDOTDIR"
  else
    unset _qooqi_user_zdotdir
  fi
  ZDOTDIR=${shellQuote(zshDir)}
fi
`;
  await writeFileIfChanged(
    path.join(zshDir, ".zshenv"),
    `# Qooqi zsh env wrapper
${restoreZshDotDir("QOOQI_ORIGINAL_ZDOTDIR")}unset QOOQI_ORIGINAL_ZDOTDIR
${sourceZshStartupFile(".zshenv")}${continueToManagedRc}`,
    PRIVATE_FILE_MODE,
  );
  await writeFileIfChanged(
    path.join(zshDir, ".zprofile"),
    `# Qooqi zsh profile wrapper
${restoreZshDotDir("_qooqi_user_zdotdir")}${sourceZshStartupFile(".zprofile")}${continueToManagedRc}`,
    PRIVATE_FILE_MODE,
  );
  await writeFileIfChanged(path.join(zshDir, ".zshrc"), buildManagedZshRc(), PRIVATE_FILE_MODE);
}

export async function prepareManagedTerminalWrappers(options: {
  baseEnv: NodeJS.ProcessEnv;
  profiles?: ReadonlyArray<ManagedTerminalProfile>;
  rootDir: string;
  zshRootDir: string;
}): Promise<ManagedTerminalWrapperState> {
  if (process.platform === "win32") {
    return {
      binDir: null,
      codexHomeDir: null,
      hookScriptPath: null,
      claudeSettingsPath: null,
      zshDir: null,
      targetPathByCliKind: {},
    };
  }

  const targetPathByCliKind: Partial<Record<ManagedTerminalCliKind, string>> = {};
  for (const cliKind of ["codex", "claude"] as const) {
    const commandName = managedTerminalCommandNameForCliKind(cliKind);
    const targetPath = resolveExecutable(commandName, { env: options.baseEnv });
    if (!targetPath) {
      continue;
    }
    targetPathByCliKind[cliKind] = targetPath;
  }

  if (Object.keys(targetPathByCliKind).length === 0 && (options.profiles?.length ?? 0) === 0) {
    if (await pathExists(options.rootDir)) {
      await synchronizeProviderProfileWrappers(options.rootDir, []);
    }
    return {
      binDir: null,
      codexHomeDir: null,
      hookScriptPath: null,
      claudeSettingsPath: null,
      zshDir: null,
      targetPathByCliKind,
    };
  }

  await ensurePrivateDirectory(options.rootDir);
  const codexHomeDir = path.join(options.rootDir, "codex-home");
  const hookScriptPath = path.join(options.rootDir, "notify-hook.sh");
  const claudeSettingsPath = path.join(options.rootDir, "claude-settings.json");
  await ensurePrivateDirectory(codexHomeDir);
  await writeFileIfChanged(hookScriptPath, buildNotifyHookScript(), PRIVATE_EXECUTABLE_FILE_MODE);
  await writeFileIfChanged(
    claudeSettingsPath,
    buildClaudeSettingsJson(hookScriptPath),
    PRIVATE_FILE_MODE,
  );
  await writeFileIfChanged(
    path.join(codexHomeDir, "hooks.json"),
    buildCodexHooksJson(hookScriptPath),
    PRIVATE_FILE_MODE,
  );
  for (const [cliKind, targetPath] of Object.entries(targetPathByCliKind) as Array<
    [ManagedTerminalCliKind, string]
  >) {
    const wrapperPath = path.join(options.rootDir, managedTerminalCommandNameForCliKind(cliKind));
    await writeFileIfChanged(
      wrapperPath,
      buildWrapperScript({
        claudeSettingsPath,
        cliKind,
        codexHomeDir,
        notifyHookPath: hookScriptPath,
        targetPath,
      }),
      PRIVATE_EXECUTABLE_FILE_MODE,
    );
  }
  await synchronizeProviderProfileWrappers(options.rootDir, options.profiles ?? []);
  await ensureManagedZshWrappers(options.zshRootDir);

  return {
    binDir: options.rootDir,
    codexHomeDir,
    hookScriptPath,
    claudeSettingsPath,
    zshDir: options.zshRootDir,
    targetPathByCliKind,
  };
}

function applyManagedTerminalWrapperEnvState(
  env: NodeJS.ProcessEnv,
  wrapperState: {
    binDir: string | null;
    zshDir: string | null;
  },
): NodeJS.ProcessEnv {
  if (!wrapperState.binDir) {
    return env;
  }

  const envPathKey = envPathKeyFor(env);
  const currentPath = env[envPathKey]?.trim() ?? "";
  const currentEntries = currentPath
    .split(path.delimiter)
    .map((entry) => entry.trim())
    .filter(Boolean);

  if (!currentEntries.includes(wrapperState.binDir)) {
    currentEntries.unshift(wrapperState.binDir);
  }

  return {
    ...env,
    QOOQI_MANAGED_BIN_DIR: wrapperState.binDir,
    ...(env.ZDOTDIR !== undefined ? { QOOQI_ORIGINAL_ZDOTDIR: env.ZDOTDIR } : {}),
    ...(wrapperState.zshDir ? { ZDOTDIR: wrapperState.zshDir } : {}),
    [envPathKey]: currentEntries.join(path.delimiter),
  };
}

export function applyManagedTerminalAgentWrapperEnv(
  env: NodeJS.ProcessEnv,
  wrapperState: {
    binDir: string | null;
    zshDir: string | null;
  },
): NodeJS.ProcessEnv {
  return applyManagedTerminalWrapperEnvState(env, wrapperState);
}

export function prepareManagedTerminalAgentWrappers(options: {
  baseEnv: NodeJS.ProcessEnv;
  profiles?: ReadonlyArray<ManagedTerminalProfile>;
  targetDir: string;
  zshDir: string;
}): Promise<ManagedTerminalWrapperState> {
  return prepareManagedTerminalWrappers({
    baseEnv: options.baseEnv,
    ...(options.profiles ? { profiles: options.profiles } : {}),
    rootDir: options.targetDir,
    zshRootDir: options.zshDir,
  });
}
