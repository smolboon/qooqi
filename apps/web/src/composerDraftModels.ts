// FILE: composerDraftModels.ts
// Purpose: Normalizes provider-scoped model selections and resolves effective composer models.
// Exports: Model state helpers used by persistence, actions, and the public facade.

import {
  GROK_REASONING_EFFORT_OPTIONS,
  ProviderKind,
  type ClaudeCodeEffort,
  type CodexReasoningEffort,
  type CursorModelOptions,
  type DevinModelOptions,
  type DroidReasoningEffort,
  type GrokReasoningEffort,
  type ModelSelection,
  type ModelSlug,
  type OmpModelOptions,
  type PiThinkingLevel,
  type ProviderInstanceId,
  type ProviderModelOptions,
} from "@qooqi/contracts";
import * as Schema from "effect/Schema";

import {
  getDefaultModel,
  normalizeGrokModelOptions,
  normalizeModelSlug,
  normalizeStoredModelSlug,
  normalizeOmpModelOptions,
  resolveModelSlugForProvider,
  resolveSelectableModel,
} from "@qooqi/shared/model";
import {
  newChatDefaultInstanceIdFor,
  resolveAppModelSelection,
  type NewChatDefault,
} from "./appSettings";
import type {
  ComposerThreadDraftState,
  ModelSelectionByProviderInstance,
} from "./composerDraftDomain";
import { classifyProviderReasoningEffortSupport } from "./lib/codexReasoningEffort";

export const COMPOSER_PROVIDER_KINDS = [
  "codex",
  "claudeAgent",
  "cursor",
  "devin",
  "antigravity",
  "grok",
  "droid",
  "opencode",
  "pi",
  "omp",
] as const satisfies readonly ProviderKind[];

const PROVIDER_KIND_SET = new Set<string>(ProviderKind.literals);
// Mirrors ProviderSlug in packages/contracts/src/providerInstance.ts without per-call Schema overhead.
const PROVIDER_INSTANCE_ID_MAX_CHARS = 64;
const PROVIDER_INSTANCE_ID_PATTERN = /^[A-Za-z][A-Za-z0-9_-]*$/;

const GROK_REASONING_EFFORT_SET = new Set<string>(GROK_REASONING_EFFORT_OPTIONS);

export const LegacyCodexFields = Schema.Struct({
  effort: Schema.optionalKey(Schema.String),
  codexFastMode: Schema.optionalKey(Schema.Boolean),
  serviceTier: Schema.optionalKey(Schema.String),
});

export type LegacyCodexFields = typeof LegacyCodexFields.Type;

const ANTIGRAVITY_REASONING_EFFORT_SET = new Set(["low", "medium", "high", "thinking"]);

export interface EffectiveComposerModelState {
  selectedModel: ModelSlug;
  modelOptions: ProviderModelOptions | null;
}

function hasOwnEntries(record: Record<string, unknown>): boolean {
  for (const key in record) {
    if (Object.hasOwn(record, key)) return true;
  }
  return false;
}

function modelSelectionMatchesProviderInstance(
  selection: ModelSelection | null | undefined,
  provider: ProviderKind,
  instanceId: ProviderInstanceId | null | undefined,
): selection is ModelSelection {
  if (!selection || selection.provider !== provider) {
    return false;
  }
  return (selection.instanceId ?? selection.provider) === (instanceId ?? provider);
}

function deriveEffectiveComposerModelOptions(input: {
  draft:
    | Pick<ComposerThreadDraftState, "modelSelectionByProvider" | "activeProvider">
    | null
    | undefined;
  selectedProvider: ProviderKind;
  selectedProviderInstanceId?: ProviderInstanceId | null | undefined;
  threadModelSelection: ModelSelection | null | undefined;
  projectModelSelection: ModelSelection | null | undefined;
}): ProviderModelOptions | null {
  const result: Partial<Record<ProviderKind, ProviderModelOptions[ProviderKind]>> = {};
  const applySelection = (selection: ModelSelection | null | undefined) => {
    if (!selection) return;
    const provider = selection.provider;
    if (
      provider === input.selectedProvider &&
      !modelSelectionMatchesProviderInstance(
        selection,
        input.selectedProvider,
        input.selectedProviderInstanceId,
      )
    ) {
      return;
    }
    if (selection.options) {
      result[provider] = selection.options;
    } else {
      delete result[provider];
    }
  };

  applySelection(input.projectModelSelection);
  applySelection(input.threadModelSelection);

  const draftSelections = input.draft?.modelSelectionByProvider;
  if (draftSelections) {
    for (const key in draftSelections) {
      if (!Object.hasOwn(draftSelections, key)) continue;
      applySelection(draftSelections[key as ProviderInstanceId]);
    }
  }
  return hasOwnEntries(result) ? (result as ProviderModelOptions) : null;
}

export function normalizeProviderKind(value: unknown): ProviderKind | null {
  if (typeof value !== "string") {
    return null;
  }
  if (PROVIDER_KIND_SET.has(value)) {
    return value as ProviderKind;
  }
  if (value === "gemini") {
    return "antigravity";
  }
  if (value === "kilo") {
    return "opencode";
  }
  return null;
}

function trimStringOrUndefined(value: unknown): string | undefined {
  if (typeof value !== "string") {
    return undefined;
  }
  const trimmed = value.trim();
  return trimmed.length > 0 ? trimmed : undefined;
}

export function normalizeProviderInstanceId(value: unknown): ProviderInstanceId | undefined {
  if (typeof value !== "string") {
    return undefined;
  }
  const trimmed = value.trim();
  if (
    trimmed.length === 0 ||
    trimmed.length > PROVIDER_INSTANCE_ID_MAX_CHARS ||
    !PROVIDER_INSTANCE_ID_PATTERN.test(trimmed)
  ) {
    return undefined;
  }
  return trimmed as ProviderInstanceId;
}

export function providerInstanceModelSelectionKey(
  provider: ProviderKind,
  instanceId?: ProviderInstanceId | null | undefined,
): ProviderInstanceId {
  return normalizeProviderInstanceId(instanceId) ?? (provider as ProviderInstanceId);
}

export function modelSelectionStorageKey(selection: ModelSelection): ProviderInstanceId {
  return providerInstanceModelSelectionKey(selection.provider, selection.instanceId);
}

export function readModelSelectionForProviderInstance(
  selections: ModelSelectionByProviderInstance | null | undefined,
  provider: ProviderKind,
  instanceId?: ProviderInstanceId | null | undefined,
): ModelSelection | undefined {
  return selections?.[providerInstanceModelSelectionKey(provider, instanceId)];
}

export function normalizeModelSelectionMapByInstance(
  selections: ModelSelectionByProviderInstance,
): ModelSelectionByProviderInstance {
  const result: ModelSelectionByProviderInstance = {};
  for (const selection of Object.values(selections)) {
    if (selection) {
      result[modelSelectionStorageKey(selection)] = selection;
    }
  }
  return result;
}

function booleanOrUndefined(value: unknown): boolean | undefined {
  return typeof value === "boolean" ? value : undefined;
}

function isGrokReasoningEffort(value: unknown): value is GrokReasoningEffort {
  return typeof value === "string" && GROK_REASONING_EFFORT_SET.has(value);
}

export function makeModelSelection(
  provider: ProviderKind,
  model: string,
  options?: ProviderModelOptions[ProviderKind],
  supportsAutoMode?: boolean,
  instanceId?: ProviderInstanceId | null | undefined,
): ModelSelection {
  const instance = normalizeProviderInstanceId(instanceId);
  switch (provider) {
    case "antigravity":
      return {
        provider,
        model,
        ...(instance ? { instanceId: instance } : {}),
        ...(options
          ? {
              options: options as Extract<ModelSelection, { provider: "antigravity" }>["options"],
            }
          : {}),
      };
    case "codex":
      return {
        provider,
        model,
        ...(instance ? { instanceId: instance } : {}),
        ...(options
          ? { options: options as Extract<ModelSelection, { provider: "codex" }>["options"] }
          : {}),
      };
    case "claudeAgent":
      return {
        provider,
        model,
        ...(instance ? { instanceId: instance } : {}),
        ...(options
          ? {
              options: options as Extract<ModelSelection, { provider: "claudeAgent" }>["options"],
            }
          : {}),
        ...(typeof supportsAutoMode === "boolean" ? { supportsAutoMode } : {}),
      };
    case "cursor":
      return {
        provider,
        model,
        ...(instance ? { instanceId: instance } : {}),
        ...(options
          ? { options: options as Extract<ModelSelection, { provider: "cursor" }>["options"] }
          : {}),
      };
    case "devin":
      return {
        provider,
        model,
        ...(instance ? { instanceId: instance } : {}),
        ...(options
          ? { options: options as Extract<ModelSelection, { provider: "devin" }>["options"] }
          : {}),
      };
    case "grok":
      return {
        provider,
        model,
        ...(instance ? { instanceId: instance } : {}),
        ...(options
          ? { options: options as Extract<ModelSelection, { provider: "grok" }>["options"] }
          : {}),
      };
    case "droid":
      return {
        provider,
        model,
        ...(instance ? { instanceId: instance } : {}),
        ...(options
          ? { options: options as Extract<ModelSelection, { provider: "droid" }>["options"] }
          : {}),
      };
    case "opencode":
      return {
        provider,
        model,
        ...(instance ? { instanceId: instance } : {}),
        ...(options
          ? { options: options as Extract<ModelSelection, { provider: "opencode" }>["options"] }
          : {}),
      };
    case "pi":
      return {
        provider,
        model,
        ...(instance ? { instanceId: instance } : {}),
        ...(options
          ? { options: options as Extract<ModelSelection, { provider: "pi" }>["options"] }
          : {}),
      };
    case "omp":
      return {
        provider,
        model,
        ...(instance ? { instanceId: instance } : {}),
        ...(options
          ? { options: options as Extract<ModelSelection, { provider: "omp" }>["options"] }
          : {}),
      };
  }
}

function normalizeCodexProviderOptions(
  codexCandidate: Record<string, unknown> | null,
  provider?: ProviderKind | null,
  legacy?: LegacyCodexFields,
): ProviderModelOptions["codex"] | undefined {
  if (!codexCandidate && !legacy) return undefined;
  const codexReasoningEffort: CodexReasoningEffort | undefined =
    trimStringOrUndefined(codexCandidate?.reasoningEffort) ??
    (provider === "codex" ? trimStringOrUndefined(legacy?.effort) : undefined);
  const codexFastMode =
    codexCandidate?.fastMode === true
      ? true
      : codexCandidate?.fastMode === false
        ? false
        : (provider === "codex" && legacy?.codexFastMode === true) ||
            (typeof legacy?.serviceTier === "string" && legacy.serviceTier === "fast")
          ? true
          : undefined;
  const codexServiceTier =
    codexCandidate?.serviceTier === "ultrafast" ? ("ultrafast" as const) : undefined;
  if (
    codexReasoningEffort === undefined &&
    codexFastMode === undefined &&
    codexServiceTier === undefined
  ) {
    return undefined;
  }
  return {
    ...(codexReasoningEffort !== undefined ? { reasoningEffort: codexReasoningEffort } : {}),
    ...(codexFastMode !== undefined ? { fastMode: codexFastMode } : {}),
    ...(codexServiceTier !== undefined ? { serviceTier: codexServiceTier } : {}),
  };
}

function normalizeSingleProviderOptions(
  provider: ProviderKind,
  rawOptions: unknown,
  legacy?: LegacyCodexFields,
): ProviderModelOptions[ProviderKind] | undefined {
  const candidate =
    rawOptions && typeof rawOptions === "object" ? (rawOptions as Record<string, unknown>) : null;
  switch (provider) {
    case "codex":
      return normalizeCodexProviderOptions(candidate, provider, legacy);
    case "claudeAgent": {
      if (!candidate) return undefined;
      const claudeThinking = booleanOrUndefined(candidate.thinking);
      const claudeEffort: ClaudeCodeEffort | undefined =
        candidate.effort === "low" ||
        candidate.effort === "medium" ||
        candidate.effort === "high" ||
        candidate.effort === "xhigh" ||
        candidate.effort === "max" ||
        candidate.effort === "ultrathink" ||
        candidate.effort === "ultracode"
          ? candidate.effort
          : undefined;
      const claudeFastMode = booleanOrUndefined(candidate.fastMode);
      const claudeAutoCompactWindow =
        trimStringOrUndefined(candidate.autoCompactWindow) ??
        trimStringOrUndefined(candidate.contextWindow);
      if (
        claudeThinking === undefined &&
        claudeEffort === undefined &&
        claudeFastMode === undefined &&
        claudeAutoCompactWindow === undefined
      ) {
        return undefined;
      }
      return {
        ...(claudeThinking !== undefined ? { thinking: claudeThinking } : {}),
        ...(claudeEffort !== undefined ? { effort: claudeEffort } : {}),
        ...(claudeFastMode !== undefined ? { fastMode: claudeFastMode } : {}),
        ...(claudeAutoCompactWindow !== undefined
          ? { autoCompactWindow: claudeAutoCompactWindow }
          : {}),
      };
    }
    case "cursor": {
      if (!candidate) return undefined;
      const cursorReasoningEffort = trimStringOrUndefined(candidate.reasoningEffort);
      const cursorFastMode = booleanOrUndefined(candidate.fastMode);
      const cursorThinking = booleanOrUndefined(candidate.thinking);
      const cursorContextWindow = trimStringOrUndefined(candidate.contextWindow);
      if (
        cursorReasoningEffort === undefined &&
        cursorFastMode === undefined &&
        cursorThinking === undefined &&
        cursorContextWindow === undefined
      ) {
        return undefined;
      }
      const cursor: CursorModelOptions = {
        ...(cursorReasoningEffort !== undefined ? { reasoningEffort: cursorReasoningEffort } : {}),
        ...(cursorFastMode !== undefined ? { fastMode: cursorFastMode } : {}),
        ...(cursorThinking !== undefined ? { thinking: cursorThinking } : {}),
        ...(cursorContextWindow !== undefined ? { contextWindow: cursorContextWindow } : {}),
      };
      return cursor;
    }
    case "antigravity": {
      if (!candidate) return undefined;
      const reasoningEffort = trimStringOrUndefined(candidate.reasoningEffort);
      return reasoningEffort !== undefined ? { reasoningEffort } : undefined;
    }
    case "grok": {
      if (!candidate) return undefined;
      const reasoningEffort: GrokReasoningEffort | undefined = isGrokReasoningEffort(
        candidate.reasoningEffort,
      )
        ? candidate.reasoningEffort
        : undefined;
      return reasoningEffort !== undefined ? { reasoningEffort } : undefined;
    }
    case "droid": {
      if (!candidate) return undefined;
      const reasoningEffort: DroidReasoningEffort | undefined = trimStringOrUndefined(
        candidate.reasoningEffort,
      );
      return reasoningEffort !== undefined ? { reasoningEffort } : undefined;
    }
    case "opencode": {
      if (!candidate) return undefined;
      const variant = trimStringOrUndefined(candidate.variant);
      const agent = trimStringOrUndefined(candidate.agent);
      if (variant === undefined && agent === undefined) return undefined;
      return {
        ...(variant !== undefined ? { variant } : {}),
        ...(agent !== undefined ? { agent } : {}),
      };
    }
    case "pi": {
      if (!candidate) return undefined;
      const thinkingLevel: PiThinkingLevel | undefined =
        candidate.thinkingLevel === "off" ||
        candidate.thinkingLevel === "minimal" ||
        candidate.thinkingLevel === "low" ||
        candidate.thinkingLevel === "medium" ||
        candidate.thinkingLevel === "high" ||
        candidate.thinkingLevel === "xhigh" ||
        candidate.thinkingLevel === "max"
          ? candidate.thinkingLevel
          : undefined;
      return thinkingLevel !== undefined ? { thinkingLevel } : undefined;
    }
    case "devin": {
      if (!candidate) return undefined;
      const fastMode = booleanOrUndefined(candidate.fastMode);
      const reasoningEffort = trimStringOrUndefined(candidate.reasoningEffort);
      const thinking = booleanOrUndefined(candidate.thinking);
      const contextWindow = trimStringOrUndefined(candidate.contextWindow);
      const modelVariant = trimStringOrUndefined(candidate.modelVariant);
      if (
        reasoningEffort === undefined &&
        fastMode === undefined &&
        thinking === undefined &&
        contextWindow === undefined &&
        modelVariant === undefined
      ) {
        return undefined;
      }
      const devin: DevinModelOptions = {
        ...(reasoningEffort !== undefined ? { reasoningEffort } : {}),
        ...(fastMode !== undefined ? { fastMode } : {}),
        ...(thinking !== undefined ? { thinking } : {}),
        ...(contextWindow !== undefined ? { contextWindow } : {}),
        ...(modelVariant !== undefined ? { modelVariant } : {}),
      };
      return devin;
    }
    case "omp":
      return candidate
        ? normalizeOmpModelOptions(candidate as OmpModelOptions | null | undefined)
        : undefined;
  }
}

export function normalizeProviderModelOptions(
  value: unknown,
  provider?: ProviderKind | null,
  legacy?: LegacyCodexFields,
): ProviderModelOptions | null {
  const candidate = value && typeof value === "object" ? (value as Record<string, unknown>) : null;
  if (!candidate && !legacy) {
    return null;
  }
  const codexCandidate =
    candidate?.codex && typeof candidate.codex === "object"
      ? (candidate.codex as Record<string, unknown>)
      : null;
  const codex = normalizeCodexProviderOptions(codexCandidate, provider, legacy);
  const claude = candidate?.claudeAgent
    ? (normalizeSingleProviderOptions(
        "claudeAgent",
        candidate.claudeAgent,
      ) as ProviderModelOptions["claudeAgent"])
    : undefined;
  const cursor = candidate?.cursor
    ? (normalizeSingleProviderOptions("cursor", candidate.cursor) as CursorModelOptions | undefined)
    : undefined;
  const devin = candidate?.devin
    ? (normalizeSingleProviderOptions("devin", candidate.devin) as DevinModelOptions | undefined)
    : undefined;
  const antigravity = candidate?.antigravity
    ? (normalizeSingleProviderOptions(
        "antigravity",
        candidate.antigravity,
      ) as ProviderModelOptions["antigravity"])
    : undefined;
  const grok = candidate?.grok
    ? (normalizeSingleProviderOptions("grok", candidate.grok) as ProviderModelOptions["grok"])
    : undefined;
  const droid = candidate?.droid
    ? (normalizeSingleProviderOptions("droid", candidate.droid) as ProviderModelOptions["droid"])
    : undefined;
  const opencode = candidate?.opencode
    ? (normalizeSingleProviderOptions(
        "opencode",
        candidate.opencode,
      ) as ProviderModelOptions["opencode"])
    : undefined;
  const pi = candidate?.pi
    ? (normalizeSingleProviderOptions("pi", candidate.pi) as ProviderModelOptions["pi"])
    : undefined;
  const omp = candidate?.omp
    ? (normalizeSingleProviderOptions("omp", candidate.omp) as ProviderModelOptions["omp"])
    : undefined;
  if (
    !codex &&
    !claude &&
    !cursor &&
    !devin &&
    !antigravity &&
    !grok &&
    !droid &&
    !opencode &&
    !pi &&
    !omp
  ) {
    return null;
  }
  return {
    ...(codex ? { codex } : {}),
    ...(claude ? { claudeAgent: claude } : {}),
    ...(cursor ? { cursor } : {}),
    ...(devin ? { devin } : {}),
    ...(antigravity ? { antigravity } : {}),
    ...(grok ? { grok } : {}),
    ...(droid ? { droid } : {}),
    ...(opencode ? { opencode } : {}),
    ...(pi ? { pi } : {}),
    ...(omp ? { omp } : {}),
  };
}

export function normalizeModelSelection(
  value: unknown,
  legacy?: {
    provider?: unknown;
    model?: unknown;
    modelOptions?: unknown;
    legacyCodex?: LegacyCodexFields;
  },
): ModelSelection | null {
  const candidate = value && typeof value === "object" ? (value as Record<string, unknown>) : null;
  const rawProvider = candidate?.provider ?? legacy?.provider;
  const migratedGeminiSelection = rawProvider === "gemini";
  const provider = normalizeProviderKind(rawProvider);
  if (provider === null) {
    return null;
  }
  const rawModel = candidate?.model ?? legacy?.model;
  if (typeof rawModel !== "string") {
    return null;
  }
  const instanceId = normalizeProviderInstanceId(candidate?.instanceId);
  const antigravityLegacyMatch =
    provider === "antigravity" ? rawModel.trim().match(/^(.*?)\s+\(([^()]+)\)$/u) : null;
  const antigravityLegacyEffort = antigravityLegacyMatch?.[2]?.trim().toLowerCase();
  const hasLegacyAntigravityEffort =
    antigravityLegacyMatch?.[1] !== undefined &&
    antigravityLegacyEffort !== undefined &&
    ANTIGRAVITY_REASONING_EFFORT_SET.has(antigravityLegacyEffort);
  const normalizedRawModel = migratedGeminiSelection
    ? getDefaultModel("antigravity")
    : hasLegacyAntigravityEffort
      ? antigravityLegacyMatch[1]!.trim()
      : rawModel;
  const model = normalizeStoredModelSlug(normalizedRawModel, provider);
  if (!model) {
    return null;
  }
  let rawProviderOptions: ProviderModelOptions[ProviderKind] | undefined;
  if (!migratedGeminiSelection) {
    if (candidate?.options) {
      rawProviderOptions = normalizeSingleProviderOptions(
        provider,
        candidate.options,
        provider === "codex" ? legacy?.legacyCodex : undefined,
      );
    } else if (legacy?.modelOptions || (provider === "codex" && legacy?.legacyCodex)) {
      const legacyBag =
        legacy.modelOptions && typeof legacy.modelOptions === "object"
          ? (legacy.modelOptions as Record<string, unknown>)
          : null;
      rawProviderOptions = normalizeSingleProviderOptions(
        provider,
        legacyBag?.[provider],
        provider === "codex" ? legacy.legacyCodex : undefined,
      );
    }
  }
  const options =
    provider === "grok"
      ? normalizeGrokModelOptions(model, rawProviderOptions as ProviderModelOptions["grok"])
      : rawProviderOptions;
  const normalizedOptions =
    provider === "antigravity" && hasLegacyAntigravityEffort
      ? {
          reasoningEffort:
            (rawProviderOptions as ProviderModelOptions["antigravity"] | undefined)
              ?.reasoningEffort ?? antigravityLegacyEffort,
        }
      : options;
  return makeModelSelection(
    provider,
    model,
    normalizedOptions,
    provider === "claudeAgent" && typeof candidate?.supportsAutoMode === "boolean"
      ? candidate.supportsAutoMode
      : undefined,
    instanceId,
  );
}

export function reconcileProviderScopedModelSelection(
  requested: ModelSelection,
  current: ModelSelection | null | undefined,
): ModelSelection {
  if (
    requested.options !== undefined ||
    !modelSelectionMatchesProviderInstance(current, requested.provider, requested.instanceId)
  ) {
    return requested;
  }
  if (current.model === requested.model) {
    const currentSupportsAutoMode =
      current.provider === "claudeAgent" ? current.supportsAutoMode : undefined;
    return makeModelSelection(
      requested.provider,
      requested.model,
      current.options,
      requested.provider === "claudeAgent"
        ? (requested.supportsAutoMode ?? currentSupportsAutoMode)
        : undefined,
      requested.instanceId,
    );
  }
  if (
    current.provider !== "codex" &&
    current.provider !== "cursor" &&
    current.provider !== "claudeAgent"
  ) {
    return requested;
  }
  let preservedOptions = current.options;
  const effort =
    current.provider === "claudeAgent"
      ? current.options?.effort
      : current.provider === "codex" || current.provider === "cursor"
        ? current.options?.reasoningEffort
        : undefined;
  if (
    effort !== undefined &&
    classifyProviderReasoningEffortSupport({
      provider: requested.provider,
      model: requested.model,
      effort,
    }) !== "supported"
  ) {
    if (current.provider === "claudeAgent") {
      const { effort: _effort, ...remainingOptions } = current.options ?? {};
      preservedOptions = Object.keys(remainingOptions).length > 0 ? remainingOptions : undefined;
    } else if (current.provider === "codex" || current.provider === "cursor") {
      const { reasoningEffort: _reasoningEffort, ...remainingOptions } = current.options ?? {};
      preservedOptions = Object.keys(remainingOptions).length > 0 ? remainingOptions : undefined;
    }
  }
  return makeModelSelection(
    requested.provider,
    requested.model,
    preservedOptions,
    requested.provider === "claudeAgent" ? requested.supportsAutoMode : undefined,
    requested.instanceId,
  );
}

export function stripNonStickyModelOptions(selection: ModelSelection): ModelSelection {
  if (
    selection.provider !== "claudeAgent" ||
    (!selection.options?.contextWindow && !selection.options?.autoCompactWindow)
  ) {
    return selection;
  }
  const {
    contextWindow: _contextWindow,
    autoCompactWindow: _autoCompactWindow,
    ...rest
  } = selection.options;
  return makeModelSelection(
    selection.provider,
    selection.model,
    Object.keys(rest).length > 0 ? rest : undefined,
    selection.supportsAutoMode,
    selection.instanceId,
  );
}

export function sanitizeStickyModelSelectionMap(
  map: ModelSelectionByProviderInstance,
): ModelSelectionByProviderInstance {
  let next = map;
  for (const [key, selection] of Object.entries(map)) {
    if (
      selection?.provider === "claudeAgent" &&
      (selection.options?.contextWindow || selection.options?.autoCompactWindow)
    ) {
      if (next === map) next = { ...map };
      next[key as ProviderInstanceId] = stripNonStickyModelOptions(selection);
    }
  }
  return next;
}

export function legacySyncModelSelectionOptions(
  modelSelection: ModelSelection | null,
  modelOptions: ProviderModelOptions | null | undefined,
): ModelSelection | null {
  if (modelSelection === null) {
    return null;
  }
  const normalizedOptions =
    modelSelection.provider === "grok"
      ? normalizeGrokModelOptions(modelSelection.model, modelOptions?.grok)
      : modelOptions?.[modelSelection.provider];
  return makeModelSelection(
    modelSelection.provider,
    modelSelection.model,
    normalizedOptions,
    modelSelection.provider === "claudeAgent" ? modelSelection.supportsAutoMode : undefined,
    modelSelection.instanceId,
  );
}

export function legacyMergeModelSelectionIntoProviderModelOptions(
  modelSelection: ModelSelection | null,
  currentModelOptions: ProviderModelOptions | null | undefined,
): ProviderModelOptions | null {
  if (modelSelection?.options === undefined) {
    return normalizeProviderModelOptions(currentModelOptions);
  }
  return legacyReplaceProviderModelOptions(
    normalizeProviderModelOptions(currentModelOptions),
    modelSelection.provider,
    modelSelection.options,
  );
}

function legacyReplaceProviderModelOptions(
  currentModelOptions: ProviderModelOptions | null | undefined,
  provider: ProviderKind,
  nextProviderOptions: ProviderModelOptions[ProviderKind] | null | undefined,
): ProviderModelOptions | null {
  const { [provider]: _discardedProviderModelOptions, ...otherProviderModelOptions } =
    currentModelOptions ?? {};
  const normalizedNextProviderOptions = normalizeProviderModelOptions(
    { [provider]: nextProviderOptions },
    provider,
  );

  return normalizeProviderModelOptions({
    ...otherProviderModelOptions,
    ...(normalizedNextProviderOptions ? normalizedNextProviderOptions : {}),
  });
}

export function legacyToModelSelectionByProvider(
  modelSelection: ModelSelection | null,
  modelOptions: ProviderModelOptions | null | undefined,
): ModelSelectionByProviderInstance {
  const result: ModelSelectionByProviderInstance = {};
  // Add entries from the options bag (for non-active providers)
  if (modelOptions) {
    for (const provider of COMPOSER_PROVIDER_KINDS) {
      const options = modelOptions[provider];
      if (options && Object.keys(options).length > 0) {
        const model =
          modelSelection?.provider === provider ? modelSelection.model : getDefaultModel(provider);
        if (model) {
          result[providerInstanceModelSelectionKey(provider)] = makeModelSelection(
            provider,
            model,
            provider === "grok" ? normalizeGrokModelOptions(model, modelOptions.grok) : options,
          );
        }
      }
    }
  }
  // Add/overwrite the active selection (it's authoritative for its provider)
  if (modelSelection) {
    result[modelSelectionStorageKey(modelSelection)] = modelSelection;
  }
  return result;
}

export function deriveEffectiveComposerModelState(input: {
  draft:
    | Pick<ComposerThreadDraftState, "modelSelectionByProvider" | "activeProvider">
    | null
    | undefined;
  selectedProvider: ProviderKind;
  selectedProviderInstanceId?: ProviderInstanceId | null | undefined;
  threadModelSelection: ModelSelection | null | undefined;
  projectModelSelection: ModelSelection | null | undefined;
  customModelsByProvider: Record<ProviderKind, readonly string[]>;
  availableModelOptionsByProvider?: Partial<
    Record<ProviderKind, ReadonlyArray<{ slug: string; name: string }>>
  >;
}): EffectiveComposerModelState {
  const { selectedProvider, selectedProviderInstanceId } = input;
  const threadMatches = modelSelectionMatchesProviderInstance(
    input.threadModelSelection,
    selectedProvider,
    selectedProviderInstanceId,
  );
  const projectMatches = modelSelectionMatchesProviderInstance(
    input.projectModelSelection,
    selectedProvider,
    selectedProviderInstanceId,
  );
  const activeSelection = readModelSelectionForProviderInstance(
    input.draft?.modelSelectionByProvider,
    selectedProvider,
    selectedProviderInstanceId,
  );

  // OMP selections are explicit, potentially opaque selectors, not catalog
  // rankings. Keep the requested model ahead of older selections and defaults,
  // including obsolete picker-only role keys: the picker explains the required
  // selection, and the OMP send boundary rejects them rather than substituting.
  if (selectedProvider === "omp") {
    const requestedSelection =
      (modelSelectionMatchesProviderInstance(
        activeSelection,
        selectedProvider,
        selectedProviderInstanceId,
      )
        ? activeSelection
        : null) ??
      (threadMatches ? input.threadModelSelection : null) ??
      (projectMatches ? input.projectModelSelection : null);
    if (requestedSelection) {
      return {
        selectedModel:
          normalizeModelSlug(requestedSelection.model, "omp") ?? requestedSelection.model,
        modelOptions: deriveEffectiveComposerModelOptions(input),
      };
    }
  }

  const availableOptions = input.availableModelOptionsByProvider?.[selectedProvider];
  const hasAvailableOptions = availableOptions !== undefined && availableOptions.length > 0;
  const resolveAvailableModel = (candidate: string | null | undefined): ModelSlug | null =>
    hasAvailableOptions
      ? resolveSelectableModel(selectedProvider, candidate, availableOptions)
      : null;

  let selectedDraftModelComputed = false;
  let selectedDraftModelCache: ModelSlug | null = null;
  const getSelectedDraftModel = (): ModelSlug | null => {
    if (!selectedDraftModelComputed) {
      selectedDraftModelComputed = true;
      selectedDraftModelCache = activeSelection?.model
        ? resolveAppModelSelection(
            selectedProvider,
            input.customModelsByProvider,
            activeSelection.model,
          )
        : null;
    }
    return selectedDraftModelCache;
  };

  let selectedModel =
    resolveAvailableModel(activeSelection?.model) ??
    resolveAvailableModel(threadMatches ? input.threadModelSelection!.model : null) ??
    resolveAvailableModel(projectMatches ? input.projectModelSelection!.model : null);

  if (selectedModel === null) {
    const selectedDraftModel = getSelectedDraftModel();
    selectedModel =
      resolveAvailableModel(selectedDraftModel) ??
      (threadMatches
        ? (normalizeModelSlug(input.threadModelSelection!.model, selectedProvider) ??
          input.threadModelSelection!.model)
        : null) ??
      (projectMatches
        ? (normalizeModelSlug(input.projectModelSelection!.model, selectedProvider) ??
          input.projectModelSelection!.model)
        : null) ??
      (selectedProvider === "pi" || selectedProvider === "omp" ? selectedDraftModel : null) ??
      availableOptions?.[0]?.slug ??
      selectedDraftModel ??
      resolveModelSlugForProvider(
        selectedProvider,
        (threadMatches ? input.threadModelSelection!.model : null) ??
          (projectMatches ? input.projectModelSelection!.model : null) ??
          getDefaultModel(selectedProvider),
      ) ??
      getDefaultModel("codex");
  }

  return {
    selectedModel,
    modelOptions: deriveEffectiveComposerModelOptions(input),
  };
}

export function resolvePreferredComposerModelSelection(input: {
  draft:
    | Pick<ComposerThreadDraftState, "modelSelectionByProvider" | "activeProvider">
    | null
    | undefined;
  threadModelSelection: ModelSelection | null | undefined;
  projectModelSelection: ModelSelection | null | undefined;
  /**
   * Agent and account picked in Settings for new chats (see resolveNewChatDefault).
   * Applies only when nothing else decides the provider; draft, thread, and
   * project selections keep their own account. Omitted means codex.
   */
  newChatDefault?: NewChatDefault | null | undefined;
  resolveProviderForInstanceId?: (
    instanceId: ProviderInstanceId,
  ) => ProviderKind | null | undefined;
}): ModelSelection {
  // The draft's selection is the user's most recently used target: a fresh draft
  // is seeded from the sticky (last-used) state, so this precedence is what
  // makes a new chat reopen with the model and options used last time. Project
  // and global defaults only apply when nothing has been used yet.
  const activeInstanceId = input.draft?.activeProvider ?? null;
  const activeDraftSelection = activeInstanceId
    ? input.draft?.modelSelectionByProvider[activeInstanceId]
    : undefined;
  const draftProviderWithSelection = activeDraftSelection?.provider ?? null;
  const activeInstanceProvider = activeInstanceId
    ? (activeDraftSelection?.provider ??
      input.resolveProviderForInstanceId?.(activeInstanceId) ??
      normalizeProviderKind(activeInstanceId))
    : null;
  const selectedProvider =
    activeInstanceProvider ??
    draftProviderWithSelection ??
    input.threadModelSelection?.provider ??
    input.projectModelSelection?.provider ??
    null;
  const preferredProvider = selectedProvider ?? input.newChatDefault?.defaultProvider ?? "codex";
  const defaultInstanceId =
    selectedProvider === null
      ? normalizeProviderInstanceId(
          newChatDefaultInstanceIdFor(
            input.newChatDefault,
            preferredProvider,
            input.projectModelSelection?.provider,
          ),
        )
      : undefined;
  // Ignore an account that resolves to a different agent than the default one.
  const defaultAccountInstanceId =
    defaultInstanceId &&
    (input.resolveProviderForInstanceId?.(defaultInstanceId) ??
      normalizeProviderKind(defaultInstanceId) ??
      preferredProvider) === preferredProvider
      ? defaultInstanceId
      : undefined;

  const preferredPersistedSelection =
    input.threadModelSelection?.provider === preferredProvider
      ? input.threadModelSelection
      : input.projectModelSelection?.provider === preferredProvider
        ? input.projectModelSelection
        : null;
  const preferredInstanceId = providerInstanceModelSelectionKey(
    preferredProvider,
    activeInstanceProvider === preferredProvider
      ? activeInstanceId
      : (preferredPersistedSelection?.instanceId ?? defaultAccountInstanceId),
  );
  const persistedSelection =
    (modelSelectionMatchesProviderInstance(
      input.threadModelSelection,
      preferredProvider,
      preferredInstanceId,
    )
      ? input.threadModelSelection
      : null) ??
    (modelSelectionMatchesProviderInstance(
      input.projectModelSelection,
      preferredProvider,
      preferredInstanceId,
    )
      ? input.projectModelSelection
      : null);
  const draftSelection = readModelSelectionForProviderInstance(
    input.draft?.modelSelectionByProvider,
    preferredProvider,
    preferredInstanceId,
  );

  // Pi and OMP have no static default model, so an empty draft falls back to Codex.
  const fallbackProvider =
    preferredProvider === "pi" || preferredProvider === "omp" ? "codex" : preferredProvider;
  const fallbackInstanceId =
    fallbackProvider === preferredProvider ? preferredInstanceId : fallbackProvider;

  return (
    draftSelection ??
    persistedSelection ??
    makeModelSelection(
      fallbackProvider,
      getDefaultModel(fallbackProvider),
      undefined,
      undefined,
      fallbackInstanceId,
    )
  );
}
