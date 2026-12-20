import {
  PROVIDER_DISPLAY_NAMES,
  THREAD_GOAL_MAX_CHARS,
  type GitBranch,
  type ProviderInteractionMode,
  type ProviderKind,
} from "@qooqi/contracts";
import { DEFAULT_PROVIDER_ORDER } from "./providerOrdering";
import {
  BUILT_IN_COMPOSER_SLASH_COMMANDS,
  isBuiltInComposerSlashCommandName,
  normalizeComposerSlashCommandName,
  type BuiltInComposerSlashCommand,
} from "@qooqi/shared/composerSlashCommands";
import {
  normalizeProviderDiscoveryText,
  rankProviderDiscoveryItems,
  type ProviderDiscoverySearchField,
} from "./lib/providerDiscovery";

export { BUILT_IN_COMPOSER_SLASH_COMMANDS };

export type ComposerSlashCommand = BuiltInComposerSlashCommand;

export interface ComposerSlashCommandDefinition {
  command: ComposerSlashCommand;
  label: `/${ComposerSlashCommand}`;
  description: string;
  source: "app" | "shared";
}

export interface ComposerSlashInvocation {
  command: ComposerSlashCommand;
  args: string;
}

export type FastSlashCommandAction = "toggle" | "on" | "off" | "status" | "invalid";
export type ForkSlashCommandTarget = "local" | "worktree";
export type GoalSlashCommandAction =
  | { readonly action: "show" }
  | { readonly action: "clear" }
  | { readonly action: "pause" }
  | { readonly action: "resume" }
  | { readonly action: "edit" }
  | { readonly action: "set"; readonly goal: string }
  | { readonly action: "too-long" };

const CLAUDE_NATIVE_COMMAND_ALIASES: Record<string, readonly string[]> = {
  clear: ["reset", "new"],
  config: ["settings"],
  desktop: ["app"],
  exit: ["quit"],
  feedback: ["bug"],
  mobile: ["ios", "android"],
  permissions: ["allowed-tools"],
  "remote-control": ["rc"],
  resume: ["continue"],
};

function getProviderNativeSlashCommandAliases(
  provider: ProviderKind,
  command: string,
): readonly string[] {
  const normalizedCommand = normalizeComposerSlashCommandName(command);
  if (provider !== "claudeAgent") {
    return [];
  }
  return CLAUDE_NATIVE_COMMAND_ALIASES[normalizedCommand] ?? [];
}

/**
 * Providers where app-owned /review (target picker + structured prompt) must
 * win over listing a native "review" command. OpenCode exposes /review in its
 * command list but does not honor bare `/review` text turns (#218).
 */
export function providerUsesAppOwnedReviewSlashCommand(provider: ProviderKind): boolean {
  return provider === "codex" || provider === "opencode";
}

const ALWAYS_KEPT_BUILT_IN_SLASH_COMMANDS = new Set<ComposerSlashCommand>([
  "debug",
  "default",
  "automation",
  "computer-use",
  "design",
  "export",
  "feedback",
  "fork",
  "goal",
  "rename",
]);

const ALWAYS_HIDDEN_NATIVE_COMMANDS = new Set(["automation", "computer-use", "debug", "default"]);

const APP_AVAILABLE_HIDDEN_NATIVE_COMMANDS = new Set([
  "design",
  "export",
  "feedback",
  "fork",
  "goal",
  "rename",
]);

function shouldKeepBuiltInSlashCommandDespiteNativeCollision(
  provider: ProviderKind,
  command: ComposerSlashCommand,
): boolean {
  return (
    ALWAYS_KEPT_BUILT_IN_SLASH_COMMANDS.has(command) ||
    (providerUsesAppOwnedReviewSlashCommand(provider) && command === "review")
  );
}

export function shouldHideProviderNativeCommandFromComposerMenu(
  provider: ProviderKind,
  command: string,
  options: { readonly availableAppCommands?: ReadonlySet<string> } = {},
): boolean {
  const normalizedCommand = normalizeComposerSlashCommandName(command);
  if (ALWAYS_HIDDEN_NATIVE_COMMANDS.has(normalizedCommand)) {
    return true;
  }
  if (APP_AVAILABLE_HIDDEN_NATIVE_COMMANDS.has(normalizedCommand)) {
    return options.availableAppCommands?.has(normalizedCommand) ?? true;
  }
  return providerUsesAppOwnedReviewSlashCommand(provider) && normalizedCommand === "review";
}

/**
 * True when a discovered native "review" command should be sent as plain
 * `/review` text. Codex/OpenCode use the app review UX instead (#218).
 */
export function providerSupportsTextNativeReviewCommand(
  provider: ProviderKind,
  nativeCommandNames: ReadonlyArray<{ readonly name: string } | string>,
): boolean {
  if (providerUsesAppOwnedReviewSlashCommand(provider)) {
    return false;
  }
  return nativeCommandNames.some((command) => {
    const name = typeof command === "string" ? command : command.name;
    return name.trim().toLowerCase() === "review";
  });
}

export function getProviderNativeSlashCommandSearchTerms(
  provider: ProviderKind,
  command: string,
): readonly string[] {
  const normalizedCommand = normalizeComposerSlashCommandName(command);
  return [normalizedCommand, ...getProviderNativeSlashCommandAliases(provider, normalizedCommand)];
}

const COMPOSER_SLASH_COMMAND_DEFINITIONS: Record<
  ComposerSlashCommand,
  ComposerSlashCommandDefinition
> = {
  clear: {
    command: "clear",
    label: "/clear",
    description: "Start a fresh thread and clear the current conversation context",
    source: "shared",
  },
  compact: {
    command: "compact",
    label: "/compact",
    description: "Compact the current thread context to free space",
    source: "app",
  },
  model: {
    command: "model",
    label: "/model",
    description: "Switch response model for this thread",
    source: "shared",
  },
  plan: {
    command: "plan",
    label: "/plan",
    description: "Switch this thread into plan mode",
    source: "app",
  },
  debug: {
    command: "debug",
    label: "/debug",
    description: "Switch this thread into evidence-first debug mode",
    source: "app",
  },
  default: {
    command: "default",
    label: "/default",
    description: "Switch this thread back to normal chat mode",
    source: "app",
  },
  review: {
    command: "review",
    label: "/review",
    description: "Start a code review for current changes",
    source: "app",
  },
  fork: {
    command: "fork",
    label: "/fork",
    description: "Fork this thread into local or a new worktree",
    source: "app",
  },
  side: {
    command: "side",
    label: "/side",
    description: "Open a guarded Side from this thread, optionally on another provider",
    source: "app",
  },
  status: {
    command: "status",
    label: "/status",
    description: "Show context usage and rate-limit status",
    source: "app",
  },
  subagents: {
    command: "subagents",
    label: "/subagents",
    description: "Insert a prompt that asks the assistant to delegate work",
    source: "app",
  },
  "computer-use": {
    command: "computer-use",
    label: "/computer-use",
    description: "Use Qooqi Computer for this request only",
    source: "app",
  },
  fast: {
    command: "fast",
    label: "/fast",
    description: "Turn fast mode on or off for this thread",
    source: "app",
  },
  export: {
    command: "export",
    label: "/export",
    description: "Download this thread as a ZIP archive (thread.json + transcript.md)",
    source: "app",
  },
  goal: {
    command: "goal",
    label: "/goal",
    description: "Set, edit, pause, resume, or clear this thread's persistent goal",
    source: "app",
  },
  rename: {
    command: "rename",
    label: "/rename",
    description: "Regenerate this thread title, or set an exact title",
    source: "app",
  },
  feedback: {
    command: "feedback",
    label: "/feedback",
    description: "Send feedback to the Qooqi team",
    source: "app",
  },
  automation: {
    command: "automation",
    label: "/automation",
    description: "Create a scheduled automation from this prompt",
    source: "app",
  },
  design: {
    command: "design",
    label: "/design",
    description: "Make a new Qooqi Design from a brief",
    source: "app",
  },
};

export function isBuiltInComposerSlashCommand(value: string): value is ComposerSlashCommand {
  return isBuiltInComposerSlashCommandName(value);
}

export function parseComposerSlashInvocation(text: string): ComposerSlashInvocation | null {
  return parseComposerSlashInvocationForCommands(text, BUILT_IN_COMPOSER_SLASH_COMMANDS);
}

export function parseComposerSlashInvocationForCommands(
  text: string,
  commands: ReadonlyArray<ComposerSlashCommand>,
): ComposerSlashInvocation | null {
  const match = /^\/([a-z-]+)(?:\s+([\s\S]*))?$/i.exec(text.trim());
  if (!match) {
    return null;
  }
  const command = normalizeComposerSlashCommandName(match[1] ?? "");
  if (!command || !commands.includes(command as ComposerSlashCommand)) {
    return null;
  }
  return {
    command: command as ComposerSlashCommand,
    args: (match[2] ?? "").trim(),
  };
}

const SLASH_COMMAND_SEARCH_FIELDS: Readonly<
  Record<ComposerSlashCommand, readonly ProviderDiscoverySearchField[]>
> = (() => {
  const fields = {} as Record<ComposerSlashCommand, readonly ProviderDiscoverySearchField[]>;
  for (const command of BUILT_IN_COMPOSER_SLASH_COMMANDS) {
    const definition = COMPOSER_SLASH_COMMAND_DEFINITIONS[command];
    fields[command] = [
      { value: command, normalizedValue: normalizeProviderDiscoveryText(command) },
      {
        value: definition.description,
        normalizedValue: normalizeProviderDiscoveryText(definition.description),
        weight: 200,
      },
    ];
  }
  return fields;
})();

export function filterComposerSlashCommands(
  query: string,
  commands: ReadonlyArray<ComposerSlashCommand> = BUILT_IN_COMPOSER_SLASH_COMMANDS,
): ComposerSlashCommandDefinition[] {
  const matches = rankProviderDiscoveryItems(
    commands,
    query,
    (command) => SLASH_COMMAND_SEARCH_FIELDS[command],
  );

  return matches.map((command) => COMPOSER_SLASH_COMMAND_DEFINITIONS[command]);
}

function hasMeaningfulComposerText(prompt: string): boolean {
  return prompt.trim().length > 0;
}

export function canOfferForkSlashCommand(input: {
  prompt: string;
  imageCount: number;
  terminalContextCount: number;
  selectedSkillCount: number;
  selectedMentionCount: number;
  interactionMode: ProviderInteractionMode;
}): boolean {
  return (
    !hasMeaningfulComposerText(input.prompt) &&
    input.imageCount === 0 &&
    input.terminalContextCount === 0 &&
    input.selectedSkillCount === 0 &&
    input.selectedMentionCount === 0 &&
    input.interactionMode === "default"
  );
}

// Structural Side availability: attachments/mode/thread kind. Prompt emptiness is only
// required when offering `/side` in the composer menu — executing `/side <provider>
// [prompt]` intentionally carries args in the composer text.
export function canExecuteSideSlashCommand(input: {
  imageCount: number;
  terminalContextCount: number;
  selectedSkillCount: number;
  selectedMentionCount: number;
  interactionMode: ProviderInteractionMode;
  isSidechat: boolean;
}): boolean {
  return (
    input.imageCount === 0 &&
    input.terminalContextCount === 0 &&
    input.selectedSkillCount === 0 &&
    input.selectedMentionCount === 0 &&
    input.interactionMode === "default" &&
    !input.isSidechat
  );
}

export function canOfferSideSlashCommand(input: {
  prompt: string;
  imageCount: number;
  terminalContextCount: number;
  selectedSkillCount: number;
  selectedMentionCount: number;
  interactionMode: ProviderInteractionMode;
  isSidechat: boolean;
}): boolean {
  return (
    !hasMeaningfulComposerText(input.prompt) &&
    canExecuteSideSlashCommand({
      imageCount: input.imageCount,
      terminalContextCount: input.terminalContextCount,
      selectedSkillCount: input.selectedSkillCount,
      selectedMentionCount: input.selectedMentionCount,
      interactionMode: input.interactionMode,
      isSidechat: input.isSidechat,
    })
  );
}

export function canOfferReviewSlashCommand(input: {
  prompt: string;
  imageCount: number;
  terminalContextCount: number;
  selectedSkillCount: number;
  selectedMentionCount: number;
}): boolean {
  return (
    !hasMeaningfulComposerText(input.prompt) &&
    input.imageCount === 0 &&
    input.terminalContextCount === 0 &&
    input.selectedSkillCount === 0 &&
    input.selectedMentionCount === 0
  );
}

export function buildSubagentsPrompt(existingPrompt: string): string {
  const cannedPrompt =
    "Run subagents for different tasks. Delegate distinct work in parallel when helpful and then synthesize the results.";
  const trimmedPrompt = existingPrompt.trim();
  return trimmedPrompt.length > 0 ? `${trimmedPrompt}\n\n${cannedPrompt}` : cannedPrompt;
}

/** The turn `/design <brief>` sends: the agent makes a new Qooqi Design beside the chat. */
export function buildDesignSlashCommandPrompt(brief: string): string {
  return `Make a new Qooqi Design from this brief:\n\n${brief.trim()}`;
}

export function buildReviewPrompt(input: { target: "changes" | "base-branch" }): string {
  const baseInstruction =
    "Review the local code changes for bugs, risks, behavioural regressions, and missing tests. Findings first, ordered by severity.";
  if (input.target === "base-branch") {
    return `${baseInstruction}\nFocus on the current branch diff against its base branch.`;
  }
  return `${baseInstruction}\nFocus on the current uncommitted changes.`;
}

export function parseFastSlashCommandAction(text: string): FastSlashCommandAction | null {
  const invocation = parseComposerSlashInvocation(text);
  if (!invocation || invocation.command !== "fast") {
    return null;
  }
  const arg = invocation.args.toLowerCase();
  if (!arg) {
    return "toggle";
  }
  if (arg === "on") {
    return "on";
  }
  if (arg === "off") {
    return "off";
  }
  if (arg === "status") {
    return "status";
  }
  return "invalid";
}

/** Prefilled objectives are literal even when they match a `/goal` control word. */
export function buildGoalSlashCommandPrompt(goal: string): string {
  return `/goal -- ${goal.trim()}`;
}

export function parseGoalSlashCommandArgs(args: string): GoalSlashCommandAction {
  const trimmed = args.trim();
  const literal = /^--(?:\s|$)/.test(trimmed);
  const goal = literal ? trimmed.slice(2).trim() : trimmed;
  if (!goal) {
    return { action: "show" };
  }
  if (!literal) {
    const control = goal.toLowerCase();
    if (control === "clear") {
      return { action: "clear" };
    }
    if (control === "pause" || control === "resume" || control === "edit") {
      return { action: control };
    }
  }
  if (goal.length > THREAD_GOAL_MAX_CHARS) {
    return { action: "too-long" };
  }
  return { action: "set", goal };
}

export function resolveComposerSlashRootBranch(input: {
  branches: ReadonlyArray<GitBranch> | null | undefined;
  activeProjectCwd: string | null | undefined;
  activeThreadBranch: string | null | undefined;
}): string | null {
  return (
    input.branches?.find(
      (branch) =>
        branch.current === true &&
        (branch.worktreePath === null ||
          branch.worktreePath === undefined ||
          branch.worktreePath === input.activeProjectCwd),
    )?.name ??
    input.branches?.find((branch) => branch.current === true)?.name ??
    input.activeThreadBranch ??
    null
  );
}

export function getAvailableComposerSlashCommands(input: {
  provider: ProviderKind;
  supportsFastSlashCommand: boolean;
  canOfferCompactCommand: boolean;
  canOfferReviewCommand: boolean;
  canOfferForkCommand: boolean;
  canOfferSideCommand: boolean;
  canOfferExportCommand: boolean;
  /** Qooqi Design can open beside this chat (its access is known). */
  canOfferDesignCommand: boolean;
  providerNativeCommandNames?: ReadonlyArray<string>;
}): ComposerSlashCommand[] {
  let collidingNativeCommandNames: Set<ComposerSlashCommand> | null = null;
  const nativeNames = input.providerNativeCommandNames;
  if (nativeNames && nativeNames.length > 0) {
    const addIfColliding = (name: string) => {
      if (
        isBuiltInComposerSlashCommand(name) &&
        !shouldKeepBuiltInSlashCommandDespiteNativeCollision(input.provider, name)
      ) {
        (collidingNativeCommandNames ??= new Set()).add(name);
      }
    };
    for (let i = 0; i < nativeNames.length; i += 1) {
      const normalizedCommandName = normalizeComposerSlashCommandName(nativeNames[i]!);
      if (!normalizedCommandName) continue;
      addIfColliding(normalizedCommandName);
      if (input.provider === "claudeAgent") {
        const aliases = CLAUDE_NATIVE_COMMAND_ALIASES[normalizedCommandName];
        if (aliases) {
          for (let j = 0; j < aliases.length; j += 1) {
            addIfColliding(aliases[j]!);
          }
        }
      }
    }
  }

  const availableCommands: ComposerSlashCommand[] = [];
  const pushIfAllowed = (command: ComposerSlashCommand) => {
    if (collidingNativeCommandNames === null || !collidingNativeCommandNames.has(command)) {
      availableCommands.push(command);
    }
  };

  if (input.provider !== "claudeAgent") {
    pushIfAllowed("clear");
    if (input.canOfferCompactCommand) pushIfAllowed("compact");
    pushIfAllowed("model");
    if (input.supportsFastSlashCommand) pushIfAllowed("fast");
    pushIfAllowed("plan");
    pushIfAllowed("debug");
    pushIfAllowed("default");
    if (input.canOfferReviewCommand) pushIfAllowed("review");
    if (input.canOfferForkCommand) pushIfAllowed("fork");
    if (input.canOfferSideCommand) pushIfAllowed("side");
    if (input.canOfferDesignCommand) pushIfAllowed("design");
    pushIfAllowed("status");
    pushIfAllowed("subagents");
    pushIfAllowed("computer-use");
    if (input.canOfferExportCommand) pushIfAllowed("export");
    pushIfAllowed("goal");
    pushIfAllowed("rename");
    pushIfAllowed("feedback");
    pushIfAllowed("automation");
  } else {
    // Claude owns most slash-command UX natively; sidechat remains app-level because it
    // creates a Qooqi split/context clone before the provider sees the first turn.
    // /fork is app-level for the same reason — it creates a Qooqi thread with fork
    // lineage (native session forking under the hood), not a provider text command.
    // /export is app-level too — Qooqi owns the thread transcript, so the download
    // happens in the app rather than being forwarded to Claude's native /export.
    if (input.canOfferForkCommand) pushIfAllowed("fork");
    if (input.canOfferSideCommand) pushIfAllowed("side");
    // /design is Qooqi Design, not Claude's artifact command of the same name.
    if (input.canOfferDesignCommand) pushIfAllowed("design");
    if (input.canOfferExportCommand) pushIfAllowed("export");
    pushIfAllowed("goal");
    pushIfAllowed("rename");
    pushIfAllowed("debug");
    pushIfAllowed("computer-use");
    pushIfAllowed("default");
    pushIfAllowed("feedback");
    pushIfAllowed("automation");
  }
  return availableCommands;
}

export function hasProviderNativeSlashCommand(
  provider: ProviderKind,
  commandNames: ReadonlyArray<string>,
  command: string,
): boolean {
  const normalizedCommand = normalizeComposerSlashCommandName(command);
  if (!normalizedCommand) {
    return false;
  }
  const isClaude = provider === "claudeAgent";
  for (let i = 0; i < commandNames.length; i += 1) {
    const normalizedCommandName = normalizeComposerSlashCommandName(commandNames[i]!);
    if (!normalizedCommandName) continue;
    if (normalizedCommandName === normalizedCommand) {
      return true;
    }
    if (isClaude) {
      const aliases = CLAUDE_NATIVE_COMMAND_ALIASES[normalizedCommandName];
      if (aliases && aliases.includes(normalizedCommand)) {
        return true;
      }
    }
  }
  return false;
}

export function buildSlashReviewComposerPrompt(args: string): string {
  const trimmedArgs = args.trim();
  const normalizedArgs = trimmedArgs.toLowerCase();
  const reviewTarget =
    normalizedArgs === "base" || normalizedArgs.startsWith("base ") ? "base-branch" : "changes";
  const basePrompt = buildReviewPrompt({ target: reviewTarget });
  if (!trimmedArgs) {
    return basePrompt;
  }
  if (reviewTarget === "base-branch") {
    const baseBranchHint = trimmedArgs.replace(/^base\b/i, "").trim();
    return baseBranchHint.length > 0
      ? `${basePrompt}\nUse ${baseBranchHint} as the base branch if needed.`
      : basePrompt;
  }
  return `${basePrompt}\nFocus especially on: ${trimmedArgs}`;
}

export interface SideSlashCommandArgs {
  targetProvider: ProviderKind | null;
  prompt: string;
  unavailableProvider: ProviderKind | null;
}

const SIDE_PROVIDER_BY_TOKEN = (() => {
  const map = new Map<string, ProviderKind>();
  for (const provider of DEFAULT_PROVIDER_ORDER) {
    const kindKey = provider.toLowerCase();
    if (!map.has(kindKey)) map.set(kindKey, provider);
    const displayKey = PROVIDER_DISPLAY_NAMES[provider].toLowerCase();
    if (!map.has(displayKey)) map.set(displayKey, provider);
  }
  return map;
})();

function matchSideProviderToken(token: string): ProviderKind | null {
  return SIDE_PROVIDER_BY_TOKEN.get(token.toLowerCase()) ?? null;
}

// `/side [provider] [prompt]`: an optional leading provider token (kind or
// display name) starts the sidechat on that provider.
export function parseSideSlashCommandArgs(
  args: string,
  input: {
    currentProvider: ProviderKind;
    availableTargetProviders: ReadonlyArray<ProviderKind>;
  },
): SideSlashCommandArgs {
  const trimmedArgs = args.trim();
  const firstToken = trimmedArgs.split(/\s+/, 1)[0] ?? "";
  const matchedProvider = firstToken.length > 0 ? matchSideProviderToken(firstToken) : null;
  if (!matchedProvider) {
    return { targetProvider: null, prompt: trimmedArgs, unavailableProvider: null };
  }
  const prompt = trimmedArgs.slice(firstToken.length).trim();
  if (matchedProvider === input.currentProvider) {
    return { targetProvider: null, prompt, unavailableProvider: null };
  }
  if (!input.availableTargetProviders.includes(matchedProvider)) {
    return { targetProvider: null, prompt, unavailableProvider: matchedProvider };
  }
  return { targetProvider: matchedProvider, prompt, unavailableProvider: null };
}

// `/fork` optionally accepts only an explicit target shorthand like `/fork local`.
export function parseForkSlashCommandArgs(args: string): {
  target: ForkSlashCommandTarget | null;
  invalid: boolean;
} {
  const trimmedArgs = args.trim();
  if (!trimmedArgs) {
    return { target: null, invalid: false };
  }

  const match = /^(local|worktree)$/i.exec(trimmedArgs);
  if (!match) {
    return { target: null, invalid: true };
  }

  return {
    target: match[1]!.toLowerCase() as ForkSlashCommandTarget,
    invalid: false,
  };
}
