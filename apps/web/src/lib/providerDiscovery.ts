// FILE: providerDiscovery.ts
// Purpose: Shares provider-discovery helpers across chat and browser surfaces.
// Layer: Web lib
// Exports: cwd resolution, search normalization, and provider skill/plugin display helpers.

import { resolveThreadBranchSourceCwd } from "@qooqi/shared/threadEnvironment";
import type {
  ProviderNativeCommandDescriptor,
  ProviderPluginDescriptor,
  ProviderSkillDescriptor,
} from "@qooqi/contracts";

// Prefer the most specific workspace context so discovery reflects the active thread first.
export function resolveProviderDiscoveryCwd(options: {
  activeThreadWorktreePath: string | null;
  activeProjectCwd: string | null;
  serverCwd: string | null;
}): string | null {
  return (
    resolveThreadBranchSourceCwd({
      projectCwd: options.activeProjectCwd,
      worktreePath: options.activeThreadWorktreePath,
    }) ?? options.serverCwd
  );
}

export function normalizeProviderDiscoveryText(value: string | undefined): string {
  if (!value) return "";
  const len = value.length;
  let clean = true;
  let prevSpace = true;
  for (let i = 0; i < len; i += 1) {
    const code = value.charCodeAt(i);
    if (
      (code >= 97 && code <= 122) ||
      (code >= 48 && code <= 57) ||
      (code > 32 &&
        code < 0x7f &&
        code !== 58 &&
        code !== 47 &&
        code !== 95 &&
        code !== 45 &&
        !(code >= 65 && code <= 90))
    ) {
      prevSpace = false;
    } else if (code === 32 && !prevSpace && i < len - 1) {
      prevSpace = true;
    } else {
      clean = false;
      break;
    }
  }
  if (clean && !prevSpace) {
    return value;
  }
  return value
    .toLowerCase()
    .replace(/[:/_-]+/g, " ")
    .replace(/\s+/g, " ")
    .trim();
}

export interface ProviderDiscoverySearchField {
  value: string | null | undefined;
  weight?: number;
  /** Optional pre-normalized value (output of normalizeProviderDiscoveryText) for static catalogs. */
  normalizedValue?: string;
}

interface RankedProviderDiscoveryItem<T> {
  item: T;
  score: number;
  index: number;
}

const PROVIDER_DISCOVERY_SECONDARY_FIELD_WEIGHT = 200;
const PROVIDER_DISCOVERY_TERTIARY_FIELD_WEIGHT = 400;

// Lower scores mean stronger intent: title/name hits beat descriptions, and
// fuzzy matching is reserved for primary fields to avoid noisy long-copy wins.
function compactNormalizedText(value: string): string {
  return value.replace(/\s+/g, "");
}

function scoreSubsequenceMatch(value: string, query: string): number | null {
  if (!query) return 0;

  let queryIndex = 0;
  let firstMatchIndex = -1;
  let previousMatchIndex = -1;
  let gapPenalty = 0;

  for (let valueIndex = 0; valueIndex < value.length; valueIndex += 1) {
    if (value[valueIndex] !== query[queryIndex]) {
      continue;
    }

    if (firstMatchIndex === -1) {
      firstMatchIndex = valueIndex;
    }
    if (previousMatchIndex !== -1) {
      gapPenalty += valueIndex - previousMatchIndex - 1;
    }

    previousMatchIndex = valueIndex;
    queryIndex += 1;
    if (queryIndex === query.length) {
      // The matched span beyond the query length always equals gapPenalty, so
      // fold the former span weighting into a single gap coefficient.
      const lengthPenalty = Math.min(64, value.length - query.length);
      return firstMatchIndex * 2 + gapPenalty * 4 + lengthPenalty;
    }
  }

  return null;
}

interface PreparedDiscoveryQuery {
  readonly query: string;
  readonly compactQuery: string;
  readonly spacedQuery: string;
  readonly hasSpace: boolean;
  readonly tokens: readonly string[];
}

function prepareDiscoveryQuery(normalizedQuery: string): PreparedDiscoveryQuery {
  const hasSpace = normalizedQuery.includes(" ");
  return {
    query: normalizedQuery,
    compactQuery: hasSpace ? compactNormalizedText(normalizedQuery) : normalizedQuery,
    spacedQuery: ` ${normalizedQuery}`,
    hasSpace,
    tokens: hasSpace ? normalizedQuery.split(" ").filter((token) => token.length > 0) : [],
  };
}

function scoreTokenCoverage(value: string, tokens: readonly string[]): number | null {
  if (tokens.length <= 1) {
    return null;
  }

  let offset = 0;
  let totalDistance = 0;
  for (let i = 0; i < tokens.length; i += 1) {
    const token = tokens[i]!;
    const index = value.indexOf(token, offset);
    if (index === -1) {
      return null;
    }
    totalDistance += index - offset;
    offset = index + token.length;
  }
  return totalDistance;
}

function scoreNormalizedDiscoveryText(
  value: string,
  prepared: PreparedDiscoveryQuery,
  allowFuzzy: boolean,
): number | null {
  const { query, compactQuery, spacedQuery, hasSpace, tokens } = prepared;
  if (!query) {
    return 0;
  }
  if (!value) {
    return null;
  }

  if (value === query) return 0;
  const valueHasSpace = value.includes(" ");
  const compactValue = valueHasSpace ? compactNormalizedText(value) : value;
  if (compactValue === compactQuery) return 0;
  if (value.startsWith(query) || compactValue.startsWith(compactQuery)) return 10;

  const phraseIndex = value.indexOf(query);
  if (phraseIndex !== -1) {
    const boundaryIndex = valueHasSpace ? value.indexOf(spacedQuery) : -1;
    if (boundaryIndex !== -1) {
      if (!hasSpace) {
        // `value` is normalized (single spaces, trimmed) and did not start with `query`,
        // so the first word starting with `query` begins immediately after `boundaryIndex`.
        let wordIndex = 0;
        for (let i = 0; i <= boundaryIndex; i += 1) {
          if (value.charCodeAt(i) === 32) {
            wordIndex += 1;
          }
        }
        return 20 + wordIndex;
      }
      return 30 + boundaryIndex;
    }
    return 40 + phraseIndex;
  }

  if (tokens.length > 1) {
    const tokenCoverageScore = scoreTokenCoverage(value, tokens);
    if (tokenCoverageScore !== null) return 80 + tokenCoverageScore;
  }

  if (!allowFuzzy) {
    return null;
  }

  const subsequenceScore = scoreSubsequenceMatch(compactValue, compactQuery);
  if (subsequenceScore !== null) return 120 + subsequenceScore;

  return null;
}

function scoreProviderDiscoverySearchFieldsForNormalizedQuery(
  prepared: PreparedDiscoveryQuery,
  fields: readonly ProviderDiscoverySearchField[],
): number | null {
  if (!prepared.query) {
    return 0;
  }

  let bestScore: number | null = null;
  for (let i = 0; i < fields.length; i += 1) {
    const field = fields[i]!;
    const fieldWeight = field.weight ?? 0;
    // Since fieldScore >= 0, a field whose base weight is already >= bestScore cannot win.
    if (bestScore !== null && fieldWeight >= bestScore) {
      continue;
    }
    const normalizedValue =
      field.normalizedValue ?? normalizeProviderDiscoveryText(field.value ?? undefined);
    const fieldScore = scoreNormalizedDiscoveryText(normalizedValue, prepared, fieldWeight === 0);
    if (fieldScore === null) {
      continue;
    }
    const weightedScore = fieldWeight + fieldScore;
    if (bestScore === null || weightedScore < bestScore) {
      bestScore = weightedScore;
    }
  }
  return bestScore;
}

export function rankProviderDiscoveryItems<T>(
  items: readonly T[],
  query: string,
  fieldsForItem: (item: T) => readonly ProviderDiscoverySearchField[],
): T[] {
  const normalizedQuery = normalizeProviderDiscoveryText(query);
  if (!normalizedQuery) {
    return [...items];
  }

  const prepared = prepareDiscoveryQuery(normalizedQuery);
  const ranked: RankedProviderDiscoveryItem<T>[] = [];
  for (let index = 0; index < items.length; index += 1) {
    const item = items[index]!;
    const score = scoreProviderDiscoverySearchFieldsForNormalizedQuery(
      prepared,
      fieldsForItem(item),
    );
    if (score !== null) {
      ranked.push({ item, score, index });
    }
  }
  ranked.sort((left, right) => left.score - right.score || left.index - right.index);
  return ranked.map((entry) => entry.item);
}

export function buildSkillSearchFields(
  skill: Pick<ProviderSkillDescriptor, "name" | "description" | "interface"> &
    Partial<Pick<ProviderSkillDescriptor, "path">>,
): ProviderDiscoverySearchField[] {
  return [
    { value: skill.name },
    { value: skill.interface?.displayName },
    {
      value: skill.interface?.shortDescription,
      weight: PROVIDER_DISCOVERY_SECONDARY_FIELD_WEIGHT,
    },
    { value: skill.description, weight: PROVIDER_DISCOVERY_SECONDARY_FIELD_WEIGHT },
    { value: skill.path, weight: PROVIDER_DISCOVERY_TERTIARY_FIELD_WEIGHT },
  ];
}

export function isInstalledProviderPlugin(
  plugin: Pick<ProviderPluginDescriptor, "installed" | "enabled" | "installPolicy">,
): boolean {
  return plugin.installed || plugin.enabled || plugin.installPolicy === "INSTALLED_BY_DEFAULT";
}

export function buildPluginSearchFields(
  plugin: Pick<ProviderPluginDescriptor, "name" | "interface">,
): ProviderDiscoverySearchField[] {
  return [
    { value: plugin.name },
    { value: plugin.interface?.displayName },
    {
      value: plugin.interface?.shortDescription,
      weight: PROVIDER_DISCOVERY_SECONDARY_FIELD_WEIGHT,
    },
    { value: plugin.interface?.category, weight: PROVIDER_DISCOVERY_SECONDARY_FIELD_WEIGHT },
    { value: plugin.interface?.developerName, weight: PROVIDER_DISCOVERY_SECONDARY_FIELD_WEIGHT },
  ];
}

export function buildCommandSearchFields(
  command: Pick<ProviderNativeCommandDescriptor, "name" | "description">,
): ProviderDiscoverySearchField[] {
  return [
    { value: command.name },
    { value: command.description, weight: PROVIDER_DISCOVERY_SECONDARY_FIELD_WEIGHT },
  ];
}

export function formatSkillScope(scope: string | undefined): string {
  if (!scope) return "Personal";
  const normalized = scope.trim();
  if (normalized.length === 0) return "Personal";
  return normalized.charAt(0).toUpperCase() + normalized.slice(1);
}
