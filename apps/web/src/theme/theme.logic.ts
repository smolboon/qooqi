// FILE: theme.logic.ts
// Purpose: Owns the Codex-style theme model, share-string parsing, and derived CSS token math.
// Layer: Web appearance domain logic
// Exports: Theme types, normalization helpers, import/export utilities, and CSS variable builders.

import {
  DESKTOP_WINDOW_BLUR_RADIUS_MAX,
  DESKTOP_WINDOW_BLUR_RADIUS_MIN,
  type DesktopWindowTranslucency,
} from "@qooqi/contracts";
import { THEME_SEED_CATALOG } from "./theme.seed.generated";
import {
  normalizeFontFamilyCssValue,
  normalizeMonospaceFontFamilyCssValue,
} from "../lib/fontFamily";

export type ThemeMode = "light" | "dark" | "system";
export type ThemeVariant = "light" | "dark";
export type WindowMaterial = "opaque" | "translucent";
/** Which surfaces a translucent shell lets the desktop through: `none` when it is opaque. */
export type WindowTranslucencyScope = "none" | "sidebar" | "window";

export interface ThemeFonts {
  ui: string | null;
  code: string | null;
}

export interface ThemeSemanticColors {
  diffAdded: string;
  diffRemoved: string;
  skill: string;
}

export interface ChromeTheme {
  accent: string;
  contrast: number;
  fonts: ThemeFonts;
  ink: string;
  opaqueWindows: boolean;
  semanticColors: ThemeSemanticColors;
  surface: string;
}

export interface ThemePack {
  codeThemeId: string;
  theme: ChromeTheme;
}

/**
 * How see-through the translucent shell is. Kept beside the theme pack rather than in it,
 * so Codex share strings keep their format. Only applies when `opaqueWindows` is off.
 */
export interface WindowTranslucency {
  /** Glass fill strength, WINDOW_TRANSLUCENCY_OPACITY_MIN to 100 (solid tint). */
  opacity: number;
  /**
   * Desktop blur radius behind the window in points, DESKTOP_WINDOW_BLUR_RADIUS_MIN to
   * DESKTOP_WINDOW_BLUR_RADIUS_MAX.
   * `null` keeps the macOS vibrancy material instead of a custom blur.
   */
  blur: number | null;
  /**
   * Limit the glass to the sidebar (and the rail layout's shell band) and keep the route
   * content opaque. Off by default to share one translucent fill across the whole window.
   */
  sidebarOnly: boolean;
}

export interface ThemeState {
  chromeThemes: Record<ThemeVariant, ChromeTheme>;
  codeThemeIds: Record<ThemeVariant, string>;
  mode: ThemeMode;
  /** Ignore the theme pack's custom UI font and let the native system stack apply. */
  systemUiFont: boolean;
  translucency: Record<ThemeVariant, WindowTranslucency>;
}

export interface CodeThemeOption {
  id: string;
  label: string;
  variants: readonly ThemeVariant[];
}

export interface ThemeSharePayload {
  codeThemeId: string;
  theme: ChromeTheme;
  variant: ThemeVariant;
}

export interface ThemeCssVariableBuild {
  material: WindowMaterial;
  translucencyScope: WindowTranslucencyScope;
  variables: Record<string, string>;
}

export interface ThemeDerivedTokens {
  accentBackground: string;
  accentBackgroundActive: string;
  accentBackgroundHover: string;
  border: string;
  borderOpaque: string;
  borderFocus: string;
  borderHeavy: string;
  borderLight: string;
  buttonPrimaryBackground: string;
  buttonPrimaryBackgroundActive: string;
  buttonPrimaryBackgroundHover: string;
  buttonPrimaryBackgroundInactive: string;
  buttonSecondaryBackground: string;
  buttonSecondaryBackgroundActive: string;
  buttonSecondaryBackgroundHover: string;
  buttonSecondaryBackgroundInactive: string;
  buttonTertiaryBackground: string;
  buttonTertiaryBackgroundActive: string;
  buttonTertiaryBackgroundHover: string;
  controlBackground: string;
  controlBackgroundOpaque: string;
  elevatedPrimary: string;
  elevatedPrimaryOpaque: string;
  elevatedSecondary: string;
  elevatedSecondaryOpaque: string;
  iconAccent: string;
  iconPrimary: string;
  iconSecondary: string;
  iconTertiary: string;
  simpleScrim: string;
  textAccent: string;
  textButtonPrimary: string;
  textButtonSecondary: string;
  textButtonTertiary: string;
  textForeground: string;
  textForegroundSecondary: string;
  textForegroundTertiary: string;
}

export interface ResolvedThemeTokens {
  aliases: Record<string, string>;
  codexVariables: Record<string, string>;
  computed: {
    contrast: number;
    editorBackground: string;
    panel: string;
    surfaceUnder: string;
  };
  derived: ThemeDerivedTokens;
}

type ChromeThemeSeedPatch = Partial<
  Pick<ChromeTheme, "accent" | "contrast" | "ink" | "opaqueWindows" | "surface">
> & {
  fonts?: Partial<ThemeFonts>;
  semanticColors?: Partial<ThemeSemanticColors>;
};

type CodeThemeSeedPatchMetadata = {
  contrast?: true;
  fonts?: Partial<Record<keyof ThemeFonts, true>>;
  opaqueWindows?: true;
};

type RgbColor = {
  red: number;
  green: number;
  blue: number;
};

const BLACK: RgbColor = { blue: 0, green: 0, red: 0 };
const WHITE: RgbColor = { blue: 255, green: 255, red: 255 };
const HEX_COLOR_RE = /^#[0-9a-fA-F]{6}$/;
const THEME_SHARE_PREFIX = "codex-theme-v1:";
const CONTRAST_CURVE_BELOW_BASELINE = 0.7;
const CONTRAST_CURVE_ABOVE_BASELINE = 2;
// Keep Codex's original curve anchors even though Qooqi presets start at zero.
// This makes the new default render exactly like manually moving the old slider to zero.
const CONTRAST_CURVE_BASELINE: Record<ThemeVariant, number> = {
  dark: 60,
  light: 45,
};
// Normalized strength of Codex's default light contrast (45 on the slider): the lowest the
// light tertiary text tone goes.
const LIGHT_TERTIARY_CONTRAST_FLOOR = CONTRAST_CURVE_BASELINE.light / 100;
const SURFACE_UNDER_BASE_ALPHA: Record<ThemeVariant, number> = {
  dark: 0.16,
  light: 0.04,
};
const SURFACE_UNDER_CONTRAST_STEP: Record<ThemeVariant, number> = {
  dark: 0.0015,
  light: 0.0012,
};
const WARNING_COLOR_BY_VARIANT: Record<ThemeVariant, string> = {
  dark: "#f5b44a",
  light: "#d97706",
};
const PANEL_BASE_ALPHA: Record<ThemeVariant, number> = {
  dark: 0.03,
  light: 0.18,
};
const PANEL_CONTRAST_STEP: Record<ThemeVariant, number> = {
  dark: 0.03,
  light: 0.008,
};
const CODE_THEME_SEED_PATCH_METADATA: Partial<
  Record<string, Partial<Record<ThemeVariant, CodeThemeSeedPatchMetadata>>>
> = {
  linear: {
    dark: { fonts: { ui: true }, opaqueWindows: true },
    light: { fonts: { ui: true }, opaqueWindows: true },
  },
  lobster: {
    dark: { fonts: { ui: true } },
  },
  matrix: {
    dark: { fonts: { code: true, ui: true }, opaqueWindows: true },
  },
  notion: {
    dark: { fonts: { code: true, ui: true }, opaqueWindows: true },
    light: { fonts: { code: true, ui: true }, opaqueWindows: true },
  },
  proof: {
    light: { fonts: { code: true, ui: true }, opaqueWindows: true },
  },
  raycast: {
    dark: { fonts: { code: true, ui: true }, opaqueWindows: true },
    light: { fonts: { code: true, ui: true }, opaqueWindows: true },
  },
  sentry: {
    dark: { fonts: { code: true, ui: true } },
  },
  vercel: {
    dark: { contrast: true, fonts: { code: true, ui: true }, opaqueWindows: true },
    light: { contrast: true, fonts: { code: true, ui: true }, opaqueWindows: true },
  },
  qooqi: {
    // Selecting Qooqi explicitly applies the complete Codex-based preset, including
    // its native fonts and translucent material, rather than retaining Linear's style.
    dark: { contrast: true, fonts: { code: true, ui: true }, opaqueWindows: true },
    light: { contrast: true, fonts: { code: true, ui: true }, opaqueWindows: true },
  },
};

// Mirror the packaged Codex catalog closely enough that share-string validation
// can preserve the "known theme + variant availability" behavior.
export const CODE_THEME_OPTIONS: readonly CodeThemeOption[] = [
  { id: "absolutely", label: "Absolutely", variants: ["light", "dark"] },
  { id: "ayu", label: "Ayu", variants: ["dark"] },
  { id: "catppuccin", label: "Catppuccin", variants: ["light", "dark"] },
  { id: "codex", label: "Codex", variants: ["light", "dark"] },
  { id: "qooqi", label: "Qooqi", variants: ["light", "dark"] },
  { id: "dracula", label: "Dracula", variants: ["dark"] },
  { id: "everforest", label: "Everforest", variants: ["light", "dark"] },
  { id: "github", label: "GitHub", variants: ["light", "dark"] },
  { id: "gruvbox", label: "Gruvbox", variants: ["light", "dark"] },
  { id: "linear", label: "Linear", variants: ["light", "dark"] },
  { id: "lobster", label: "Lobster", variants: ["dark"] },
  { id: "material", label: "Material", variants: ["dark"] },
  { id: "matrix", label: "Matrix", variants: ["dark"] },
  { id: "monokai", label: "Monokai", variants: ["dark"] },
  { id: "night-owl", label: "Night Owl", variants: ["dark"] },
  { id: "nord", label: "Nord", variants: ["dark"] },
  { id: "notion", label: "Notion", variants: ["light", "dark"] },
  { id: "one", label: "One", variants: ["light", "dark"] },
  { id: "oscurange", label: "Oscurange", variants: ["dark"] },
  { id: "proof", label: "Proof", variants: ["light"] },
  { id: "raycast", label: "Raycast", variants: ["light", "dark"] },
  { id: "rose-pine", label: "Rose Pine", variants: ["light", "dark"] },
  { id: "sentry", label: "Sentry", variants: ["dark"] },
  { id: "solarized", label: "Solarized", variants: ["light", "dark"] },
  { id: "temple", label: "Temple", variants: ["dark"] },
  { id: "tokyo-night", label: "Tokyo Night", variants: ["dark"] },
  { id: "vercel", label: "Vercel", variants: ["light", "dark"] },
  { id: "vscode-plus", label: "VS Code Plus", variants: ["light", "dark"] },
] as const;

export const DEFAULT_CHROME_THEME_BY_VARIANT: Record<ThemeVariant, ChromeTheme> = {
  dark: {
    accent: "#339cff",
    contrast: 0,
    fonts: { code: null, ui: null },
    ink: "#ffffff",
    opaqueWindows: false,
    semanticColors: {
      diffAdded: "#40c977",
      diffRemoved: "#fa423e",
      skill: "#ad7bf9",
    },
    surface: "#181818",
  },
  light: {
    accent: "#339cff",
    contrast: 0,
    fonts: { code: null, ui: null },
    ink: "#1a1c1f",
    opaqueWindows: false,
    semanticColors: {
      diffAdded: "#00a240",
      diffRemoved: "#ba2623",
      skill: "#924ff7",
    },
    surface: "#ffffff",
  },
};

// Full-window glass defaults shared by light and dark themes.
export const DEFAULT_WINDOW_TRANSLUCENCY_BY_VARIANT: Record<ThemeVariant, WindowTranslucency> = {
  dark: { opacity: 90, blur: 64, sidebarOnly: false },
  light: { opacity: 90, blur: 64, sidebarOnly: false },
};

/** Thinnest glass fill: below this the window reads as see-through rather than as glass. */
export const WINDOW_TRANSLUCENCY_OPACITY_MIN = 15;

/** Where the blur slider rests while the vibrancy material is in use; roughly its frosting. */
export const VIBRANCY_EQUIVALENT_BLUR_RADIUS = 30;

// The rail layout's shell tint scales with the sidebar opacity from its original values
// (dark 72% -> 64%, light 38% -> 82%), so both surfaces move together.
const RAIL_SHELL_OPACITY_RATIO_BY_VARIANT: Record<ThemeVariant, number> = {
  dark: 64 / 72,
  light: 82 / 38,
};

// Whole-window glass: raised chrome (composers, docked panels, cards, controls) is a denser
// pane of the elevated tone over the body's coat. Its fill tracks the coat's opacity from a
// floor, so it keeps its contrast against the window at every slider position. Light themes
// run thinner: their elevated tone is white, and a white pane reads as solid at a fill a dark
// pane of the same strength does not.
const RAISED_GLASS_OPACITY_BY_VARIANT: Record<ThemeVariant, { floor: number; ratio: number }> = {
  dark: { floor: 10, ratio: 0.5 },
  light: { floor: 4, ratio: 0.3 },
};

// Floating overlays (menus, pickers, popovers, tooltips, toasts) share the composer's material
// so the whole UI reads as one. Off a whole-window glass shell that is the composer's own fill
// (`--composer-glass-opacity` in index.css) over a backdrop blur; on one it is the raised tint,
// with the page cut out from under the overlay instead of blurred (see glassOverlayCutout.ts).
const OVERLAY_OPACITY = 55;

export const DEFAULT_THEME_STATE: ThemeState = {
  chromeThemes: {
    dark: getCodeThemeSeed("qooqi", "dark"),
    light: getCodeThemeSeed("qooqi", "light"),
  },
  codeThemeIds: {
    dark: "qooqi",
    light: "qooqi",
  },
  systemUiFont: true,
  mode: "system",
  translucency: DEFAULT_WINDOW_TRANSLUCENCY_BY_VARIANT,
};

// ─── Theme catalog helpers ────────────────────────────────────────────────

export function isThemeMode(value: unknown): value is ThemeMode {
  return value === "light" || value === "dark" || value === "system";
}

export function isThemeVariant(value: unknown): value is ThemeVariant {
  return value === "light" || value === "dark";
}

const AVAILABLE_CODE_THEMES_BY_VARIANT: Readonly<Record<ThemeVariant, readonly CodeThemeOption[]>> =
  {
    light: CODE_THEME_OPTIONS.filter((option) => option.variants.includes("light")),
    dark: CODE_THEME_OPTIONS.filter((option) => option.variants.includes("dark")),
  };

const CODE_THEME_IDS_BY_VARIANT: Readonly<Record<ThemeVariant, ReadonlySet<string>>> = {
  light: new Set(AVAILABLE_CODE_THEMES_BY_VARIANT.light.map((option) => option.id)),
  dark: new Set(AVAILABLE_CODE_THEMES_BY_VARIANT.dark.map((option) => option.id)),
};

export function getAvailableCodeThemes(variant: ThemeVariant): readonly CodeThemeOption[] {
  return AVAILABLE_CODE_THEMES_BY_VARIANT[variant];
}

export function isCodeThemeAvailable(codeThemeId: string, variant: ThemeVariant): boolean {
  return CODE_THEME_IDS_BY_VARIANT[variant].has(codeThemeId.trim().toLowerCase());
}

export function normalizeCodeThemeId(
  codeThemeId: unknown,
  variant: ThemeVariant,
  fallback = DEFAULT_THEME_STATE.codeThemeIds[variant],
): string {
  const normalizedCodeThemeId =
    typeof codeThemeId === "string" ? codeThemeId.trim().toLowerCase() : "";
  return isCodeThemeAvailable(normalizedCodeThemeId, variant) ? normalizedCodeThemeId : fallback;
}

// ─── Theme normalization ──────────────────────────────────────────────────

export function normalizeThemeFonts(value: unknown): ThemeFonts {
  const fonts = isRecord(value) ? value : {};
  return {
    code: normalizeFontSelection(fonts.code),
    ui: normalizeFontSelection(fonts.ui),
  };
}

export function normalizeSemanticColors(
  value: unknown,
  fallback: ThemeSemanticColors,
): ThemeSemanticColors {
  const semanticColors = isRecord(value) ? value : {};
  return {
    diffAdded: normalizeHexColor(semanticColors.diffAdded) ?? fallback.diffAdded,
    diffRemoved: normalizeHexColor(semanticColors.diffRemoved) ?? fallback.diffRemoved,
    skill: normalizeHexColor(semanticColors.skill) ?? fallback.skill,
  };
}

export function normalizeChromeTheme(value: unknown, variant: ThemeVariant): ChromeTheme {
  const fallback = DEFAULT_CHROME_THEME_BY_VARIANT[variant];
  const theme = isRecord(value) ? value : {};

  return {
    accent: normalizeHexColor(theme.accent) ?? fallback.accent,
    contrast: normalizeStoredContrast(theme.contrast, fallback.contrast),
    fonts: normalizeThemeFonts(theme.fonts),
    ink: normalizeHexColor(theme.ink) ?? fallback.ink,
    opaqueWindows:
      theme.opaqueWindows === true || theme.opaqueWindows === false
        ? theme.opaqueWindows
        : fallback.opaqueWindows,
    semanticColors: normalizeSemanticColors(theme.semanticColors, fallback.semanticColors),
    surface: normalizeHexColor(theme.surface) ?? fallback.surface,
  };
}

export function normalizeWindowTranslucency(
  value: unknown,
  variant: ThemeVariant,
): WindowTranslucency {
  const fallback = DEFAULT_WINDOW_TRANSLUCENCY_BY_VARIANT[variant];
  const translucency = isRecord(value) ? value : {};
  return {
    opacity: normalizeIntegerInRange(
      translucency.opacity,
      WINDOW_TRANSLUCENCY_OPACITY_MIN,
      100,
      fallback.opacity,
    ),
    blur:
      typeof translucency.blur === "number" && Number.isFinite(translucency.blur)
        ? normalizeIntegerInRange(
            translucency.blur,
            DESKTOP_WINDOW_BLUR_RADIUS_MIN,
            DESKTOP_WINDOW_BLUR_RADIUS_MAX,
            DESKTOP_WINDOW_BLUR_RADIUS_MIN,
          )
        : translucency.blur === null
          ? null
          : fallback.blur,
    sidebarOnly:
      typeof translucency.sidebarOnly === "boolean"
        ? translucency.sidebarOnly
        : fallback.sidebarOnly,
  };
}

export function normalizeThemePack(value: unknown, variant: ThemeVariant): ThemePack {
  const pack = isRecord(value) ? value : {};
  return {
    codeThemeId: normalizeCodeThemeId(pack.codeThemeId, variant, "codex"),
    theme: normalizeChromeTheme(pack.theme, variant),
  };
}

function hasStoredCustomUiFont(state: Record<string, unknown>): boolean {
  const chromeThemes = isRecord(state.chromeThemes) ? state.chromeThemes : {};
  const packs = isRecord(state.packs) ? state.packs : {};

  return (["dark", "light"] as const).some((variant) => {
    const chromeTheme = isRecord(chromeThemes[variant]) ? chromeThemes[variant] : {};
    const chromeFonts = isRecord(chromeTheme.fonts) ? chromeTheme.fonts : {};
    if (normalizeFontSelection(chromeFonts.ui) !== null) return true;

    const legacyPack = isRecord(packs[variant]) ? packs[variant] : {};
    const legacyTheme = isRecord(legacyPack.theme) ? legacyPack.theme : {};
    const legacyFonts = isRecord(legacyTheme.fonts) ? legacyTheme.fonts : {};
    return normalizeFontSelection(legacyFonts.ui) !== null;
  });
}

export function normalizeThemeState(value: unknown): ThemeState {
  // Missing fields in an existing store keep the old Codex defaults. Only a missing
  // store or an explicit reset opts into the new Qooqi defaults.
  const state = isRecord(value) ? value : {};
  const codeThemeIds = isRecord(state.codeThemeIds) ? state.codeThemeIds : {};
  const chromeThemes = isRecord(state.chromeThemes) ? state.chromeThemes : {};
  const packs = isRecord(state.packs) ? state.packs : null;
  const translucency = isRecord(state.translucency) ? state.translucency : {};
  const legacyDarkPackRaw = packs && isRecord(packs.dark) ? packs.dark : null;
  const legacyLightPackRaw = packs && isRecord(packs.light) ? packs.light : null;
  return {
    chromeThemes: {
      dark: isRecord(chromeThemes.dark)
        ? normalizeChromeTheme(chromeThemes.dark, "dark")
        : legacyDarkPackRaw
          ? normalizeChromeTheme(legacyDarkPackRaw.theme, "dark")
          : getCodeThemeSeed("codex", "dark"),
      light: isRecord(chromeThemes.light)
        ? normalizeChromeTheme(chromeThemes.light, "light")
        : legacyLightPackRaw
          ? normalizeChromeTheme(legacyLightPackRaw.theme, "light")
          : getCodeThemeSeed("codex", "light"),
    },
    codeThemeIds: {
      dark: normalizeCodeThemeId(
        codeThemeIds.dark ??
          (legacyDarkPackRaw
            ? normalizeCodeThemeId(legacyDarkPackRaw.codeThemeId, "dark", "codex")
            : "codex"),
        "dark",
        "codex",
      ),
      light: normalizeCodeThemeId(
        codeThemeIds.light ??
          (legacyLightPackRaw
            ? normalizeCodeThemeId(legacyLightPackRaw.codeThemeId, "light", "codex")
            : "codex"),
        "light",
        "codex",
      ),
    },
    mode: isThemeMode(state.mode) ? state.mode : DEFAULT_THEME_STATE.mode,
    // Preserve the UI font older theme states already rendered. New/default states use the
    // native stack, while an explicit preference always wins after the first save.
    systemUiFont:
      typeof state.systemUiFont === "boolean" ? state.systemUiFont : !hasStoredCustomUiFont(state),
    translucency: {
      dark: normalizeWindowTranslucency(translucency.dark, "dark"),
      light: normalizeWindowTranslucency(translucency.light, "light"),
    },
  };
}

export function parseStoredThemeState(rawValue: string | null | undefined): ThemeState {
  if (!rawValue) {
    return DEFAULT_THEME_STATE;
  }
  if (isThemeMode(rawValue)) {
    return normalizeThemeState({ mode: rawValue });
  }

  try {
    return normalizeThemeState(JSON.parse(rawValue));
  } catch {
    return DEFAULT_THEME_STATE;
  }
}

export function serializeThemeState(state: ThemeState): string {
  return JSON.stringify(state);
}

// ─── Share-string import / export ─────────────────────────────────────────

export function createThemeShareString(variant: ThemeVariant, pack: ThemePack): string {
  return `${THEME_SHARE_PREFIX}${JSON.stringify({
    codeThemeId: pack.codeThemeId,
    theme: pack.theme,
    variant,
  })}`;
}

export function parseThemeShareString(rawValue: string): ThemeSharePayload {
  const value = rawValue.trim();
  if (!value.startsWith(THEME_SHARE_PREFIX)) {
    throw new Error("Theme share string must start with codex-theme-v1:");
  }

  const payloadText = value.slice(THEME_SHARE_PREFIX.length);
  let payload: unknown;
  try {
    const jsonText = payloadText.startsWith("{") ? payloadText : decodeURIComponent(payloadText);
    payload = JSON.parse(jsonText);
  } catch {
    throw new Error("Theme share string does not contain valid JSON.");
  }

  const themeShare = parseThemeSharePayload(payload);
  if (!isCodeThemeAvailable(themeShare.codeThemeId, themeShare.variant)) {
    throw new Error(
      `Code theme "${themeShare.codeThemeId}" is not available for ${themeShare.variant}.`,
    );
  }

  return {
    codeThemeId: themeShare.codeThemeId,
    theme: normalizeChromeTheme(themeShare.theme, themeShare.variant),
    variant: themeShare.variant,
  };
}

export function canParseThemeShareString(value: string, targetVariant?: ThemeVariant): boolean {
  try {
    parseThemeShareStringForVariant(value, targetVariant);
    return true;
  } catch {
    return false;
  }
}

export function parseThemeShareStringForVariant(
  value: string,
  targetVariant?: ThemeVariant,
): ThemeSharePayload {
  const payload = parseThemeShareString(value);
  if (targetVariant && payload.variant !== targetVariant) {
    throw new Error(
      `Theme variant mismatch. Expected ${targetVariant}, received ${payload.variant}.`,
    );
  }
  return payload;
}

export function updateThemePackFromShareString(
  state: ThemeState,
  value: string,
  targetVariant: ThemeVariant,
): ThemeState {
  const payload = parseThemeShareStringForVariant(value, targetVariant);
  return {
    ...state,
    chromeThemes: {
      ...state.chromeThemes,
      [targetVariant]: payload.theme,
    },
    codeThemeIds: {
      ...state.codeThemeIds,
      [targetVariant]: payload.codeThemeId,
    },
  };
}

// ─── Granular pack mutators ───────────────────────────────────────────────

export function updateChromeTheme(
  state: ThemeState,
  variant: ThemeVariant,
  patch: Partial<ChromeTheme>,
): ThemeState {
  const previousTheme = state.chromeThemes[variant];
  const nextPatch: ChromeThemeSeedPatch = { ...patch };
  if (patch.fonts) {
    nextPatch.fonts = patch.fonts;
  }
  if (patch.semanticColors) {
    nextPatch.semanticColors = patch.semanticColors;
  }
  return {
    ...state,
    chromeThemes: {
      ...state.chromeThemes,
      [variant]: normalizeChromeTheme(mergeThemeSeedPatch(previousTheme, nextPatch), variant),
    },
  };
}

export function setThemeCodeThemeId(
  state: ThemeState,
  variant: ThemeVariant,
  codeThemeId: string,
): ThemeState {
  const normalized = normalizeCodeThemeId(codeThemeId, variant);
  const previousTheme = resolveThemePack(state, variant).theme;
  const nextTheme = normalizeChromeTheme(
    mergeThemeSeedPatch(previousTheme, getCodeThemeSeedPatch(normalized, variant)),
    variant,
  );
  return {
    ...state,
    chromeThemes: {
      ...state.chromeThemes,
      [variant]: nextTheme,
    },
    codeThemeIds: {
      ...state.codeThemeIds,
      [variant]: normalized,
    },
  };
}

export function getCodeThemeSeed(codeThemeId: string, variant: ThemeVariant): ChromeTheme {
  const fallback = DEFAULT_CHROME_THEME_BY_VARIANT[variant];
  const themeSeed = THEME_SEED_CATALOG[codeThemeId]?.[variant];
  return themeSeed ? normalizeChromeTheme(themeSeed, variant) : fallback;
}

function getCodeThemeSeedPatch(codeThemeId: string, variant: ThemeVariant): ChromeThemeSeedPatch {
  const themeSeed = THEME_SEED_CATALOG[codeThemeId]?.[variant];
  if (!themeSeed) {
    return {};
  }

  const normalizedSeed = normalizeChromeTheme(themeSeed, variant);
  const metadata = CODE_THEME_SEED_PATCH_METADATA[codeThemeId]?.[variant];
  const patch: ChromeThemeSeedPatch = {
    accent: normalizedSeed.accent,
    ink: normalizedSeed.ink,
    semanticColors: normalizedSeed.semanticColors,
    surface: normalizedSeed.surface,
  };

  if (metadata?.contrast) {
    patch.contrast = normalizedSeed.contrast;
  }

  if (metadata?.opaqueWindows) {
    patch.opaqueWindows = normalizedSeed.opaqueWindows;
  }

  if (metadata?.fonts) {
    const fontPatch: Partial<ThemeFonts> = {};
    if (metadata.fonts.code) {
      fontPatch.code = normalizedSeed.fonts.code;
    }
    if (metadata.fonts.ui) {
      fontPatch.ui = normalizedSeed.fonts.ui;
    }
    if (Object.keys(fontPatch).length > 0) {
      patch.fonts = fontPatch;
    }
  }

  return patch;
}

function mergeThemeSeedPatch(
  currentTheme: ChromeTheme,
  seedPatch: ChromeThemeSeedPatch,
): ChromeThemeSeedPatch {
  return {
    ...currentTheme,
    ...seedPatch,
    fonts: seedPatch.fonts ? { ...currentTheme.fonts, ...seedPatch.fonts } : currentTheme.fonts,
    semanticColors: seedPatch.semanticColors
      ? { ...currentTheme.semanticColors, ...seedPatch.semanticColors }
      : currentTheme.semanticColors,
  };
}

export function setThemeFonts(
  state: ThemeState,
  variant: ThemeVariant,
  patch: Partial<ThemeFonts>,
): ThemeState {
  const previousTheme = state.chromeThemes[variant];
  return {
    ...state,
    chromeThemes: {
      ...state.chromeThemes,
      [variant]: normalizeChromeTheme(
        {
          ...previousTheme,
          fonts: { ...previousTheme.fonts, ...patch },
        },
        variant,
      ),
    },
  };
}

export function resetThemeVariant(state: ThemeState, variant: ThemeVariant): ThemeState {
  return {
    ...state,
    chromeThemes: {
      ...state.chromeThemes,
      [variant]: DEFAULT_THEME_STATE.chromeThemes[variant],
    },
    codeThemeIds: {
      ...state.codeThemeIds,
      [variant]: DEFAULT_THEME_STATE.codeThemeIds[variant],
    },
    translucency: {
      ...state.translucency,
      [variant]: DEFAULT_THEME_STATE.translucency[variant],
    },
  };
}

export function setWindowTranslucency(
  state: ThemeState,
  variant: ThemeVariant,
  patch: Partial<WindowTranslucency>,
): ThemeState {
  return {
    ...state,
    translucency: {
      ...state.translucency,
      [variant]: normalizeWindowTranslucency({ ...state.translucency[variant], ...patch }, variant),
    },
  };
}

export function areWindowTranslucenciesEqual(
  left: WindowTranslucency,
  right: WindowTranslucency,
): boolean {
  return (
    left.opacity === right.opacity &&
    left.blur === right.blur &&
    left.sidebarOnly === right.sidebarOnly
  );
}

export function resolveThemePack(state: ThemeState, variant: ThemeVariant): ThemePack {
  return {
    codeThemeId: normalizeCodeThemeId(state.codeThemeIds[variant], variant),
    theme: normalizeChromeTheme(state.chromeThemes[variant], variant),
  };
}

/** Publish the raw chrome accent for both appearances, normalized to six-digit hex. */
export function resolveProfileThemeAccent(state: ThemeState): { light: string; dark: string } {
  return {
    light: resolveThemePack(state, "light").theme.accent,
    dark: resolveThemePack(state, "dark").theme.accent,
  };
}

export function areThemePacksEqual(left: ThemePack, right: ThemePack): boolean {
  return (
    left.codeThemeId === right.codeThemeId &&
    left.theme.accent === right.theme.accent &&
    left.theme.contrast === right.theme.contrast &&
    left.theme.fonts.code === right.theme.fonts.code &&
    left.theme.fonts.ui === right.theme.fonts.ui &&
    left.theme.ink === right.theme.ink &&
    left.theme.opaqueWindows === right.theme.opaqueWindows &&
    left.theme.semanticColors.diffAdded === right.theme.semanticColors.diffAdded &&
    left.theme.semanticColors.diffRemoved === right.theme.semanticColors.diffRemoved &&
    left.theme.semanticColors.skill === right.theme.semanticColors.skill &&
    left.theme.surface === right.theme.surface
  );
}

// ─── Theme derivation ─────────────────────────────────────────────────────

export function resolveThemeVariant(mode: ThemeMode, systemDark: boolean): ThemeVariant {
  if (mode === "system") {
    return systemDark ? "dark" : "light";
  }
  return mode;
}

// Bounded internal cache for buildThemeCssVariables so translucency slider drags
// reuse derived color tokens when only window material/opacity/blur/font options change.
const MAX_CACHED_THEME_TOKEN_ENTRIES = 16;
interface CachedThemeTokenBundle {
  readonly resolvedTokens: ResolvedThemeTokens;
  readonly composerFocusBorder: string;
}
const resolvedThemeTokensCache = new Map<string, CachedThemeTokenBundle>();

function getCachedThemeTokenBundle(pack: ThemePack, variant: ThemeVariant): CachedThemeTokenBundle {
  const { theme } = pack;
  const cacheKey = `${variant}\u0000${theme.surface}\u0000${theme.ink}\u0000${theme.accent}\u0000${theme.contrast}\u0000${theme.semanticColors.diffAdded}\u0000${theme.semanticColors.diffRemoved}\u0000${theme.semanticColors.skill}`;
  const cached = resolvedThemeTokensCache.get(cacheKey);
  if (cached) {
    resolvedThemeTokensCache.delete(cacheKey);
    resolvedThemeTokensCache.set(cacheKey, cached);
    return cached;
  }
  const resolvedTokens = buildResolvedThemeTokens(pack, variant);
  const bundle: CachedThemeTokenBundle = {
    resolvedTokens,
    composerFocusBorder: buildComposerFocusBorder(pack, variant, resolvedTokens.computed.panel),
  };
  if (resolvedThemeTokensCache.size >= MAX_CACHED_THEME_TOKEN_ENTRIES) {
    const oldestKey = resolvedThemeTokensCache.keys().next().value;
    if (oldestKey !== undefined) {
      resolvedThemeTokensCache.delete(oldestKey);
    }
  }
  resolvedThemeTokensCache.set(cacheKey, bundle);
  return bundle;
}

export function buildThemeCssVariables(
  pack: ThemePack,
  variant: ThemeVariant,
  options?: {
    /** How the desktop window backs glass; null or absent for an opaque window. */
    windowTranslucency?: DesktopWindowTranslucency | null;
    systemUiFont?: boolean;
    translucency?: WindowTranslucency;
  },
): ThemeCssVariableBuild {
  const { resolvedTokens, composerFocusBorder } = getCachedThemeTokenBundle(pack, variant);
  const codexVariables = resolvedTokens.codexVariables;
  // The translucent shell needs something blurring the desktop behind the window: macOS
  // vibrancy, or the Hyprland compositor. Elsewhere (Windows, other Linux sessions, the
  // browser) the window is opaque, and a translucent shell would leave the transparent body
  // and backdrop-filter surfaces bleeding through and (on fractional DPI) rendering blurry.
  const material: WindowMaterial =
    options?.windowTranslucency != null && !pack.theme.opaqueWindows ? "translucent" : "opaque";
  const warningColor = WARNING_COLOR_BY_VARIANT[variant];
  const translucency = options?.translucency ?? DEFAULT_WINDOW_TRANSLUCENCY_BY_VARIANT[variant];
  const translucentOpacity = translucency.opacity;
  const translucencyScope: WindowTranslucencyScope =
    material === "opaque" ? "none" : translucency.sidebarOnly ? "sidebar" : "window";
  const wholeWindowGlass = translucencyScope === "window";
  // Codex paints the app sidebar with the PRIMARY surface (--color-background-surface,
  // mapped through --color-token-side-bar-background), not the darker "under" surface.
  // The under-surface is reserved for the window body behind the content (see
  // --app-shell-background / --background). Sourcing the sidebar from the primary
  // surface keeps its pure color matching Codex in both light and dark.
  const sidebarSurface = codexVariables["--color-background-surface"]!;
  const settingsSurface = sidebarSurface;
  const contentSurface = sidebarSurface;
  const surfaceUnder = codexVariables["--color-background-surface-under"]!;
  const textForeground = codexVariables["--color-text-foreground"]!;
  const borderColor = codexVariables["--color-border"]!;
  const secondaryHover = codexVariables["--color-background-button-secondary-hover"]!;
  // The glass fill at the chosen opacity. Dark themes deepen it toward black so it reads
  // as charcoal glass. Keep the defaults in sync with the `:root` / `.dark` fallbacks in
  // index.css.
  const glassSurface =
    variant === "dark"
      ? `color-mix(in srgb, color-mix(in srgb, ${sidebarSurface} 80%, black) ${translucentOpacity}%, transparent)`
      : `color-mix(in srgb, ${sidebarSurface} ${translucentOpacity}%, transparent)`;
  const controlOpaque = codexVariables["--color-background-control-opaque"]!;
  const composerSurface =
    variant === "dark"
      ? controlOpaque
      : "color-mix(in oklab, var(--color-background-control) 90%, transparent)";
  // Floating surfaces share the composer's fill, tracking the coat on whole-window glass.
  const raisedGlass = RAISED_GLASS_OPACITY_BY_VARIANT[variant];
  const raisedGlassOpacity = Math.round(raisedGlass.floor + translucentOpacity * raisedGlass.ratio);
  const raisedGlassSurface = `color-mix(in srgb, var(--popover) ${raisedGlassOpacity}%, transparent)`;
  const overlaySurface = wholeWindowGlass
    ? raisedGlassSurface
    : `color-mix(in srgb, var(--popover) ${OVERLAY_OPACITY}%, transparent)`;
  const composerPickerMenuSurface = overlaySurface;
  // Shared surface for the user message bubble and fenced code blocks so both
  // read as the same "input/source" affordance inside the transcript. Sourced
  // from the user-message token so code blocks pick up the bubble's color.
  const chatCodeSurface = codexVariables["--color-background-user-message"]!;
  const appVariables: Record<string, string> = {
    "--accent": codexVariables["--color-background-accent"]!,
    "--accent-foreground": textForeground,
    "--app-shell-background": material === "translucent" ? "transparent" : surfaceUnder,
    // Whole-window glass: the body carries the ONE translucent coat for the entire window,
    // and the sidebar, rail shell, and route surfaces above it go clear. Painting the fill
    // per surface instead would stack it wherever surfaces nest (route wrapper + chat view)
    // and turn those regions nearly opaque.
    "--app-window-background": wholeWindowGlass
      ? glassSurface
      : material === "translucent"
        ? "transparent"
        : surfaceUnder,
    // Route content surfaces (chat column, route wrappers, dock body); see
    // `.app-content-surface` in index.css.
    "--app-content-surface": wholeWindowGlass ? "transparent" : contentSurface,
    // Rail layout shell (top strip + rail): a solid tone on opaque windows, a sheer tint
    // over the desktop blur so the glass still shows through (see index.css rail rules).
    // Light keeps a denser tint so the shell stays a light grey over bright wallpapers.
    "--app-rail-shell-opacity": wholeWindowGlass
      ? "0%"
      : material === "translucent"
        ? `${Math.min(100, Math.round(translucentOpacity * RAIL_SHELL_OPACITY_RATIO_BY_VARIANT[variant]))}%`
        : "100%",
    "--app-composer-focus-border": composerFocusBorder,
    // Raised-chrome fill over the body's coat when the whole window is glass. Empty elsewhere,
    // which leaves each surface's own fill in charge (see `.app-glass-raised` in index.css).
    "--app-glass-raised-surface": wholeWindowGlass ? raisedGlassSurface : "",
    // Frosted blur only when the shell is translucent. On an opaque
    // shell this promotes the surface to a GPU layer that Chromium rasterizes at
    // the wrong scale on fractional DPI (Windows), so text reads blurry until a
    // repaint. Keep it "none" on opaque windows.
    // NOTE: this gates window-vibrancy frosting only. The composer's own glass
    // (`.chat-composer-surface`, index.css) frosts page content, not the window
    // material, so — like the floating menus — it stays on across platforms.
    "--app-composer-picker-backdrop-filter": material === "translucent" ? "blur(32px)" : "none",
    "--app-composer-picker-surface": composerPickerMenuSurface,
    "--app-overlay-surface": overlaySurface,
    // The coat an overlay sits on once the page is cut out from under it. Whole-window glass
    // already paints it on the body; sidebar-only glass has no body coat, so the overlay
    // carries it itself and looks the same over the sidebar and over the content.
    "--app-overlay-backing": translucencyScope === "sidebar" ? glassSurface : "",
    "--app-chat-code-surface": chatCodeSurface,
    "--app-user-message-background": chatCodeSurface,
    // Settings mirrors the chat surface (opaque --color-background-surface) so every
    // settings element reads as outline-only. With an opaque page there is nothing to
    // frost, so we skip the backdrop blur (and its compositing cost) entirely.
    "--app-settings-backdrop-filter": "none",
    // Sidebar-only glass: the sidebar paints the fill so the desktop shows through it (the
    // desktop blur itself is set natively). Whole-window glass: the body already paints it.
    "--app-sidebar-surface":
      translucencyScope === "sidebar"
        ? glassSurface
        : wholeWindowGlass
          ? "transparent"
          : sidebarSurface,
    // Sidebar icon chips need a fill of their own so overlapping chips stay separated.
    "--app-sidebar-chip-surface": translucencyScope === "none" ? sidebarSurface : glassSurface,
    // Matches the chat surface exactly: opaque unless the whole window is glass.
    "--app-settings-surface": wholeWindowGlass ? "transparent" : settingsSurface,
    "--background": surfaceUnder,
    "--border": borderColor,
    "--card": codexVariables["--color-background-panel"]!,
    "--card-foreground": textForeground,
    "--composer-surface": composerSurface,
    "--destructive": pack.theme.semanticColors.diffRemoved,
    "--destructive-foreground": pack.theme.surface,
    "--foreground": textForeground,
    "--info": pack.theme.accent,
    // Keep legacy app-level "info" consumers on Codex's accent-text path so
    // links, file labels, and similar affordances inherit the real light/dark logic.
    "--info-foreground": codexVariables["--color-text-accent"]!,
    "--input": controlOpaque,
    "--muted": codexVariables["--color-background-elevated-secondary"]!,
    "--muted-foreground": codexVariables["--color-text-secondary"]!,
    "--popover": codexVariables["--color-background-elevated-primary-opaque"]!,
    "--popover-foreground": textForeground,
    "--primary": codexVariables["--color-background-button-primary"]!,
    "--primary-foreground": codexVariables["--color-text-button-primary"]!,
    "--ring": codexVariables["--color-border-focus"]!,
    "--secondary": codexVariables["--color-background-button-secondary"]!,
    "--secondary-foreground": codexVariables["--color-text-button-secondary"]!,
    "--sidebar": sidebarSurface,
    "--sidebar-accent": secondaryHover,
    "--sidebar-accent-active": secondaryHover,
    // Selected sidebar row shares the user-message bubble gray so it pairs with the theme.
    "--sidebar-selected": chatCodeSurface,
    "--sidebar-accent-foreground": textForeground,
    "--sidebar-border": borderColor,
    "--sidebar-foreground": textForeground,
    "--success": pack.theme.semanticColors.diffAdded,
    "--success-foreground": pack.theme.surface,
    "--theme-font-code-family": normalizeMonospaceFontFamilyCssValue(pack.theme.fonts.code) ?? "",
    // Empty string → the applier removes the property, so the base -apple-system stack
    // (SF Pro on macOS) takes over when the user prefers the native font.
    "--theme-font-ui-family": options?.systemUiFont
      ? ""
      : (normalizeFontFamilyCssValue(pack.theme.fonts.ui) ?? ""),
    "--warning": warningColor,
    "--warning-foreground": pack.theme.surface,
  };

  return {
    material,
    translucencyScope,
    variables: {
      ...codexVariables,
      ...resolvedTokens.aliases,
      ...appVariables,
    },
  };
}

export function buildResolvedThemeTokens(
  pack: ThemePack,
  variant: ThemeVariant,
): ResolvedThemeTokens {
  const computedTheme = buildComputedTheme(pack.theme, variant);
  const derived =
    variant === "light"
      ? buildLightDerivedTokens(computedTheme)
      : buildDarkDerivedTokens(computedTheme);
  const panel = buildPanelBackground(computedTheme);
  const codexVariables = buildCodexCssVariables(computedTheme, derived, panel);

  return {
    aliases: buildThemeTokenAliases(codexVariables),
    codexVariables,
    computed: {
      contrast: computedTheme.contrast,
      editorBackground: formatOpaqueRgb(computedTheme.editorBackground),
      panel,
      surfaceUnder: computedTheme.surfaceUnder,
    },
    derived,
  };
}

function buildComputedTheme(theme: ChromeTheme, variant: ThemeVariant) {
  const contrast = normalizeContrastStrength(theme.contrast, variant);
  const surface = parseHexColor(theme.surface);
  const ink = parseHexColor(theme.ink);

  return {
    accent: parseHexColor(theme.accent),
    contrast,
    editorBackground:
      variant === "light" ? mixRgb(surface, WHITE, 0.12) : mixRgb(surface, ink, 0.07),
    ink,
    surface,
    surfaceUnder: buildSurfaceUnder(theme, surface, ink, variant),
    theme,
    variant,
  };
}

function buildCodexCssVariables(
  theme: ReturnType<typeof buildComputedTheme>,
  derivedTokens:
    | ReturnType<typeof buildLightDerivedTokens>
    | ReturnType<typeof buildDarkDerivedTokens>,
  panelBackground: string,
) {
  const diffAddedRgb = parseHexColor(theme.theme.semanticColors.diffAdded);
  const diffRemovedRgb = parseHexColor(theme.theme.semanticColors.diffRemoved);
  const terminalAnsiGreen = mixRgbToHex(diffAddedRgb, BLACK, 0.18);
  const editorDiffAlpha = theme.variant === "light" ? 0.15 : 0.23;

  return {
    "--codex-base-accent": theme.theme.accent,
    "--codex-base-contrast": String(theme.theme.contrast),
    "--codex-base-ink": theme.theme.ink,
    "--codex-base-surface": theme.theme.surface,
    "--color-accent-blue": theme.theme.accent,
    "--color-accent-green": theme.theme.semanticColors.diffAdded,
    "--color-accent-red": theme.theme.semanticColors.diffRemoved,
    "--color-accent-purple": theme.theme.semanticColors.skill,
    "--color-accent-yellow": WARNING_COLOR_BY_VARIANT[theme.variant],
    "--color-background-accent": derivedTokens.accentBackground,
    "--color-background-accent-active": derivedTokens.accentBackgroundActive,
    "--color-background-accent-hover": derivedTokens.accentBackgroundHover,
    "--color-background-button-primary": derivedTokens.buttonPrimaryBackground,
    "--color-background-button-primary-active": derivedTokens.buttonPrimaryBackgroundActive,
    "--color-background-button-primary-hover": derivedTokens.buttonPrimaryBackgroundHover,
    "--color-background-button-primary-inactive": derivedTokens.buttonPrimaryBackgroundInactive,
    "--color-background-button-secondary": derivedTokens.buttonSecondaryBackground,
    "--color-background-button-secondary-active": derivedTokens.buttonSecondaryBackgroundActive,
    "--color-background-button-secondary-hover": derivedTokens.buttonSecondaryBackgroundHover,
    "--color-background-button-secondary-inactive": derivedTokens.buttonSecondaryBackgroundInactive,
    "--color-background-button-tertiary": derivedTokens.buttonTertiaryBackground,
    "--color-background-button-tertiary-active": derivedTokens.buttonTertiaryBackgroundActive,
    "--color-background-button-tertiary-hover": derivedTokens.buttonTertiaryBackgroundHover,
    "--color-background-control": derivedTokens.controlBackground,
    "--color-background-control-opaque": derivedTokens.controlBackgroundOpaque,
    "--color-background-editor-opaque": formatOpaqueRgb(theme.editorBackground),
    "--color-background-elevated-primary": derivedTokens.elevatedPrimary,
    "--color-background-elevated-primary-opaque": derivedTokens.elevatedPrimaryOpaque,
    "--color-background-elevated-secondary": derivedTokens.elevatedSecondary,
    "--color-background-elevated-secondary-opaque": derivedTokens.elevatedSecondaryOpaque,
    "--color-background-panel": panelBackground,
    "--color-background-surface": theme.theme.surface,
    "--color-background-surface-under": theme.surfaceUnder,
    // The user message bubble has always reused the subtle secondary surface
    // (theme ink at ~4% over the background); keep it sourced from there.
    "--color-background-user-message": derivedTokens.buttonSecondaryBackground,
    "--color-border": derivedTokens.border,
    "--color-border-opaque": derivedTokens.borderOpaque,
    "--color-border-focus": derivedTokens.borderFocus,
    "--color-border-heavy": derivedTokens.borderHeavy,
    "--color-border-light": derivedTokens.borderLight,
    "--color-decoration-added": theme.theme.semanticColors.diffAdded,
    "--color-decoration-deleted": theme.theme.semanticColors.diffRemoved,
    "--color-editor-added": formatRgba(diffAddedRgb, editorDiffAlpha),
    "--color-editor-deleted": formatRgba(diffRemovedRgb, editorDiffAlpha),
    "--color-icon-accent": derivedTokens.iconAccent,
    "--color-icon-primary": derivedTokens.iconPrimary,
    "--color-icon-secondary": derivedTokens.iconSecondary,
    "--color-icon-tertiary": derivedTokens.iconTertiary,
    "--color-simple-scrim": derivedTokens.simpleScrim,
    "--color-text-accent": derivedTokens.textAccent,
    "--color-text-button-primary": derivedTokens.textButtonPrimary,
    "--color-text-button-secondary": derivedTokens.textButtonSecondary,
    "--color-text-button-tertiary": derivedTokens.textButtonTertiary,
    "--color-text-foreground": derivedTokens.textForeground,
    "--color-text-foreground-secondary": derivedTokens.textForegroundSecondary,
    // Codex's everyday secondary text (`--color-text-secondary`): ink at a fixed 65%.
    "--color-text-secondary": formatRgba(theme.ink, 0.65),
    "--color-text-foreground-tertiary": derivedTokens.textForegroundTertiary,
    "--vscode-terminal-ansiBlack": derivedTokens.textForegroundTertiary,
    "--vscode-terminal-ansiBlue": theme.theme.accent,
    "--vscode-terminal-ansiBrightBlack": derivedTokens.textForegroundSecondary,
    "--vscode-terminal-ansiBrightBlue": theme.theme.accent,
    "--vscode-terminal-ansiBrightCyan": theme.theme.accent,
    "--vscode-terminal-ansiBrightGreen": terminalAnsiGreen,
    "--vscode-terminal-ansiBrightMagenta": theme.theme.semanticColors.skill,
    "--vscode-terminal-ansiBrightRed": theme.theme.semanticColors.diffRemoved,
    "--vscode-terminal-ansiBrightWhite": derivedTokens.textForeground,
    "--vscode-terminal-ansiBrightYellow": WARNING_COLOR_BY_VARIANT[theme.variant],
    "--vscode-terminal-ansiCyan": theme.theme.accent,
    "--vscode-terminal-ansiGreen": terminalAnsiGreen,
    "--vscode-terminal-ansiMagenta": theme.theme.semanticColors.skill,
    "--vscode-terminal-ansiRed": theme.theme.semanticColors.diffRemoved,
    "--vscode-terminal-ansiWhite": derivedTokens.textForeground,
    "--vscode-terminal-ansiYellow": WARNING_COLOR_BY_VARIANT[theme.variant],
    "--vscode-terminal-background": theme.theme.surface,
    "--vscode-terminal-border": derivedTokens.border,
    "--vscode-terminal-foreground": derivedTokens.textForeground,
  };
}

function buildThemeTokenAliases(
  codexVariables: ReturnType<typeof buildCodexCssVariables>,
): Record<string, string> {
  const textForeground = codexVariables["--color-text-foreground"];
  const border = codexVariables["--color-border"];
  const accentBg = codexVariables["--color-background-accent"];
  const textAccent = codexVariables["--color-text-accent"];
  const textSecondary = codexVariables["--color-text-foreground-secondary"];
  const textTertiary = codexVariables["--color-text-foreground-tertiary"];
  const surface = codexVariables["--color-background-surface"];
  const secondaryHover = codexVariables["--color-background-button-secondary-hover"];

  return {
    "--color-token-badge-background": accentBg,
    "--color-token-badge-foreground": textForeground,
    "--color-token-border": border,
    "--color-token-border-default": border,
    "--color-token-border-heavy": codexVariables["--color-border-heavy"],
    "--color-token-border-light": codexVariables["--color-border-light"],
    "--color-token-button-background": codexVariables["--color-background-button-primary"],
    "--color-token-button-border": border,
    "--color-token-button-foreground": codexVariables["--color-text-button-primary"],
    "--color-token-button-secondary-hover-background": secondaryHover,
    "--color-token-checkbox-active-background": codexVariables["--color-background-accent-hover"],
    "--color-token-checkbox-active-foreground": textForeground,
    "--color-token-description-foreground": textSecondary,
    "--color-token-disabled-foreground": textTertiary,
    "--color-token-dropdown-background": codexVariables["--color-background-control-opaque"],
    "--color-token-focus-border": codexVariables["--color-border-focus"],
    "--color-token-foreground": textForeground,
    "--color-token-input-background": codexVariables["--color-background-control"],
    "--color-token-input-border": border,
    "--color-token-input-foreground": textForeground,
    "--color-token-input-placeholder-foreground": textTertiary,
    "--color-token-link": textAccent,
    "--color-token-list-active-selection-background":
      codexVariables["--color-background-button-secondary"],
    "--color-token-list-active-selection-foreground": textForeground,
    "--color-token-list-active-selection-icon-foreground": codexVariables["--color-icon-primary"],
    "--color-token-list-hover-background": secondaryHover,
    "--color-token-main-surface-primary": surface,
    "--color-token-menu-background": codexVariables["--color-background-elevated-primary"],
    "--color-token-menu-border": border,
    "--color-token-progress-bar-background": accentBg,
    "--color-token-radio-active-foreground": codexVariables["--color-icon-accent"],
    "--color-token-scrollbar-slider-active-background": codexVariables["--color-border-heavy"],
    "--color-token-scrollbar-slider-background": codexVariables["--color-border-light"],
    "--color-token-scrollbar-slider-hover-background": border,
    "--color-token-side-bar-background": surface,
    "--color-token-terminal-ansi-black": codexVariables["--vscode-terminal-ansiBlack"],
    "--color-token-terminal-ansi-blue": codexVariables["--vscode-terminal-ansiBlue"],
    "--color-token-terminal-ansi-bright-black": codexVariables["--vscode-terminal-ansiBrightBlack"],
    "--color-token-terminal-ansi-bright-blue": codexVariables["--vscode-terminal-ansiBrightBlue"],
    "--color-token-terminal-ansi-bright-cyan": codexVariables["--vscode-terminal-ansiBrightCyan"],
    "--color-token-terminal-ansi-bright-green": codexVariables["--vscode-terminal-ansiBrightGreen"],
    "--color-token-terminal-ansi-bright-magenta":
      codexVariables["--vscode-terminal-ansiBrightMagenta"],
    "--color-token-terminal-ansi-bright-red": codexVariables["--vscode-terminal-ansiBrightRed"],
    "--color-token-terminal-ansi-bright-white": codexVariables["--vscode-terminal-ansiBrightWhite"],
    "--color-token-terminal-ansi-bright-yellow":
      codexVariables["--vscode-terminal-ansiBrightYellow"],
    "--color-token-terminal-ansi-cyan": codexVariables["--vscode-terminal-ansiCyan"],
    "--color-token-terminal-ansi-green": codexVariables["--vscode-terminal-ansiGreen"],
    "--color-token-terminal-ansi-magenta": codexVariables["--vscode-terminal-ansiMagenta"],
    "--color-token-terminal-ansi-red": codexVariables["--vscode-terminal-ansiRed"],
    "--color-token-terminal-ansi-white": codexVariables["--vscode-terminal-ansiWhite"],
    "--color-token-terminal-ansi-yellow": codexVariables["--vscode-terminal-ansiYellow"],
    "--color-token-terminal-background": codexVariables["--vscode-terminal-background"],
    "--color-token-terminal-border": codexVariables["--vscode-terminal-border"],
    "--color-token-terminal-foreground": codexVariables["--vscode-terminal-foreground"],
    "--color-token-text-code-block-background":
      codexVariables["--color-background-elevated-secondary-opaque"],
    "--color-token-text-link-active-foreground": textAccent,
    "--color-token-text-link-foreground": textAccent,
    "--color-token-text-primary": textForeground,
    "--color-token-text-secondary": textSecondary,
    "--color-token-text-tertiary": textTertiary,
    "--color-token-toolbar-hover-background":
      codexVariables["--color-background-button-tertiary-hover"],
    "--color-token-editor-background": codexVariables["--color-background-editor-opaque"],
    "--color-token-editor-foreground": textForeground,
  };
}

function buildLightDerivedTokens(theme: ReturnType<typeof buildComputedTheme>) {
  // Mirrors Codex Electron's light chrome derivation from chrome-theme-C3NmvE0H.js.
  const controlBase = mixRgb(theme.surface, WHITE, 0.09 + theme.contrast * 0.04);
  const elevatedSecondaryBase = mixRgb(theme.surface, WHITE, 0.08 + theme.contrast * 0.08);
  const elevatedPrimaryBase = mixRgb(theme.surface, WHITE, 0.16 + theme.contrast * 0.12);
  const ink65 = formatRgba(theme.ink, 0.65 + theme.contrast * 0.1);
  const ink45 = formatRgba(theme.ink, 0.45 + theme.contrast * 0.1);
  const ink03 = formatRgba(theme.ink, 0.03);

  return {
    accentBackground: mixRgbToHex(theme.surface, theme.accent, 0.11 + theme.contrast * 0.04),
    accentBackgroundActive: mixRgbToHex(theme.surface, theme.accent, 0.13 + theme.contrast * 0.05),
    accentBackgroundHover: mixRgbToHex(theme.surface, theme.accent, 0.12 + theme.contrast * 0.045),
    // Light borders run slightly stronger than Codex's base derivation so the chat
    // seam (--color-border) and chat/header dividers (--color-border-light) read
    // clearly on white surfaces. Keep the bump small; don't exceed borderHeavy.
    border: formatRgba(theme.ink, 0.09 + theme.contrast * 0.04),
    // The border composited onto the surface: lines that cross or meet (the tool-call
    // branches) keep one even tone instead of darkening where they overlap.
    borderOpaque: formatOpaqueRgb(mixRgb(theme.surface, theme.ink, 0.09 + theme.contrast * 0.04)),
    borderFocus: theme.theme.accent,
    borderHeavy: formatRgba(theme.ink, 0.09 + theme.contrast * 0.06),
    borderLight: formatRgba(theme.ink, 0.07 + theme.contrast * 0.02),
    buttonPrimaryBackground: theme.theme.ink,
    buttonPrimaryBackgroundActive: formatRgba(theme.ink, 0.1 + theme.contrast * 0.12),
    buttonPrimaryBackgroundHover: formatRgba(theme.ink, 0.05 + theme.contrast * 0.06),
    buttonPrimaryBackgroundInactive: formatRgba(theme.ink, 0.18 + theme.contrast * 0.14),
    buttonSecondaryBackground: ink03,
    buttonSecondaryBackgroundActive: formatRgba(theme.ink, 0.03 + theme.contrast * 0.02),
    buttonSecondaryBackgroundHover: ink03,
    buttonSecondaryBackgroundInactive: formatRgba(theme.ink, 0.01 + theme.contrast * 0.02),
    buttonTertiaryBackground: formatRgba(theme.ink, 0),
    buttonTertiaryBackgroundActive: formatRgba(theme.ink, 0.16 + theme.contrast * 0.08),
    buttonTertiaryBackgroundHover: formatRgba(theme.ink, 0.08 + theme.contrast * 0.04),
    controlBackground: formatRgba(controlBase, 0.96),
    controlBackgroundOpaque: formatOpaqueRgb(controlBase),
    elevatedPrimary: formatRgba(elevatedPrimaryBase, 0.96),
    elevatedPrimaryOpaque: formatOpaqueRgb(elevatedPrimaryBase),
    elevatedSecondary: formatRgba(theme.ink, 0.04),
    elevatedSecondaryOpaque: formatOpaqueRgb(elevatedSecondaryBase),
    iconAccent: theme.theme.accent,
    iconPrimary: theme.theme.ink,
    iconSecondary: ink65,
    iconTertiary: ink45,
    simpleScrim: formatRgba(BLACK, 0.08 + theme.contrast * 0.04),
    textAccent: theme.theme.accent,
    textButtonPrimary: theme.theme.surface,
    textButtonSecondary: theme.theme.ink,
    textButtonTertiary: ink45,
    textForeground: theme.theme.ink,
    textForegroundSecondary: ink65,
    // Tool-call rows, "Worked for" and other chrome labels: never lighter than Codex's
    // default contrast gives, so they stay legible while the surfaces keep the lighter
    // low-contrast look.
    textForegroundTertiary: formatRgba(
      theme.ink,
      0.45 + Math.max(theme.contrast, LIGHT_TERTIARY_CONTRAST_FLOOR) * 0.1,
    ),
  };
}

function buildDarkDerivedTokens(theme: ReturnType<typeof buildComputedTheme>) {
  // Mirrors Codex Electron's dark chrome derivation from chrome-theme-C3NmvE0H.js.
  const controlBase = mixRgb(theme.surface, theme.ink, 0.06 + theme.contrast * 0.05);
  const focusBase = mixRgb(theme.accent, WHITE, 0.3 + theme.contrast * 0.15);
  const focusOpaque = formatOpaqueRgb(focusBase);
  const elevatedPrimaryBase = mixRgb(theme.surface, theme.ink, 0.08 + theme.contrast * 0.08);
  const ink65 = formatRgba(theme.ink, 0.65 + theme.contrast * 0.1);
  const ink45 = formatRgba(theme.ink, 0.45 + theme.contrast * 0.1);
  const ink07 = formatRgba(theme.ink, 0.07 + theme.contrast * 0.05);
  const ink02 = formatRgba(theme.ink, 0.02 + theme.contrast * 0.02);

  return {
    accentBackground: mixRgbToHex(BLACK, theme.accent, 0.2 + theme.contrast * 0.08),
    accentBackgroundActive: mixRgbToHex(BLACK, theme.accent, 0.22 + theme.contrast * 0.12),
    accentBackgroundHover: mixRgbToHex(BLACK, theme.accent, 0.21 + theme.contrast * 0.1),
    border: formatRgba(theme.ink, 0.1 + theme.contrast * 0.04),
    // The border composited onto the surface: lines that cross or meet (the tool-call
    // branches) keep one even tone instead of darkening where they overlap.
    borderOpaque: formatOpaqueRgb(mixRgb(theme.surface, theme.ink, 0.1 + theme.contrast * 0.04)),
    // Opaque, as in the light derivation: at 0.63 alpha a 2px focus ring drew under 3:1
    // against the surface for darker accents (the Codex blue reads 2.56:1).
    borderFocus: focusOpaque,
    borderHeavy: formatRgba(theme.ink, 0.16 + theme.contrast * 0.06),
    borderLight: formatRgba(theme.ink, 0.06 + theme.contrast * 0.02),
    // High-contrast primary button (white-on-dark) mirroring the light-mode
    // derivation (bg = ink, text = surface). Intentionally diverges from Codex
    // Electron's dark elevated primary so the primary action reads as filled.
    buttonPrimaryBackground: theme.theme.ink,
    buttonPrimaryBackgroundActive: ink07,
    buttonPrimaryBackgroundHover: formatRgba(theme.ink, 0.04 + theme.contrast * 0.03),
    buttonPrimaryBackgroundInactive: ink02,
    buttonSecondaryBackground: formatRgba(theme.ink, 0.04 + theme.contrast * 0.02),
    buttonSecondaryBackgroundActive: formatRgba(theme.ink, 0.09 + theme.contrast * 0.05),
    buttonSecondaryBackgroundHover: formatRgba(theme.ink, 0.06 + theme.contrast * 0.03),
    buttonSecondaryBackgroundInactive: formatRgba(theme.ink, 0.02 + theme.contrast * 0.03),
    buttonTertiaryBackground: formatRgba(theme.ink, 0.02 + theme.contrast * 0.015),
    buttonTertiaryBackgroundActive: ink07,
    buttonTertiaryBackgroundHover: formatRgba(theme.ink, 0.05 + theme.contrast * 0.03),
    controlBackground: formatRgba(controlBase, 0.96),
    controlBackgroundOpaque: formatOpaqueRgb(controlBase),
    elevatedPrimary: formatRgba(elevatedPrimaryBase, 0.96),
    elevatedPrimaryOpaque: formatOpaqueRgb(elevatedPrimaryBase),
    elevatedSecondary: ink02,
    elevatedSecondaryOpaque: mixRgbToHex(theme.surface, theme.ink, 0.04 + theme.contrast * 0.05),
    iconAccent: focusOpaque,
    iconPrimary: formatRgba(theme.ink, 0.82 + theme.contrast * 0.14),
    iconSecondary: ink65,
    iconTertiary: ink45,
    simpleScrim: formatRgba(theme.ink, 0.08 + theme.contrast * 0.04),
    // Codex brightens dark accent affordances through the same focus mix used
    // for the border, rather than using the raw accent directly.
    textAccent: focusOpaque,
    textButtonPrimary: theme.theme.surface,
    // Full ink, as in the light derivation and the stylesheet default: a mix towards the
    // surface left secondary button labels near 3:1 on dark themes.
    textButtonSecondary: theme.theme.ink,
    textButtonTertiary: ink45,
    textForeground: theme.theme.ink,
    textForegroundSecondary: ink65,
    textForegroundTertiary: formatRgba(theme.ink, 0.42 + theme.contrast * 0.13),
  };
}

function buildSurfaceUnder(
  theme: ChromeTheme,
  surface: RgbColor,
  ink: RgbColor,
  variant: ThemeVariant,
): string {
  const baseline = CONTRAST_CURVE_BASELINE[variant];
  const mixAmount =
    SURFACE_UNDER_BASE_ALPHA[variant] +
    (theme.contrast - baseline) * SURFACE_UNDER_CONTRAST_STEP[variant];
  return variant === "light"
    ? mixRgbToHex(surface, ink, mixAmount)
    : mixRgbToHex(surface, BLACK, mixAmount);
}

function buildPanelBackground(theme: ReturnType<typeof buildComputedTheme>): string {
  const anchor = theme.variant === "light" ? WHITE : theme.ink;
  return mixRgbToHex(
    theme.surface,
    anchor,
    PANEL_BASE_ALPHA[theme.variant] + theme.contrast * PANEL_CONTRAST_STEP[theme.variant],
  );
}

function buildComposerFocusBorder(
  pack: ThemePack,
  variant: ThemeVariant,
  panelBackground: string,
): string {
  const panel = parseHexColor(panelBackground);
  const anchor = variant === "dark" ? WHITE : parseHexColor(pack.theme.ink);
  const contrast = normalizeContrastStrength(pack.theme.contrast, variant);
  const mixAmount = variant === "dark" ? 0.12 + contrast * 0.06 : 0.1 + contrast * 0.05;
  return mixRgbToHex(panel, anchor, mixAmount);
}

function normalizeContrastStrength(value: number, variant: ThemeVariant): number {
  const baseline = CONTRAST_CURVE_BASELINE[variant];
  const baselineRatio = baseline / 100;
  const curvedValue = value / 100 + ((value - baseline) / 60) * CONTRAST_CURVE_BELOW_BASELINE;

  if (value <= baseline) {
    return curvedValue;
  }

  return baselineRatio + (curvedValue - baselineRatio) * CONTRAST_CURVE_ABOVE_BASELINE;
}

// ─── Parsing helpers ──────────────────────────────────────────────────────

function parseThemeSharePayload(value: unknown): ThemeSharePayload {
  if (!isRecord(value)) {
    throw new Error("Theme share payload must be an object.");
  }

  const codeThemeId = normalizeRequiredString(value.codeThemeId, "Theme share codeThemeId");
  const variant = value.variant;
  if (!isThemeVariant(variant)) {
    throw new Error("Theme share variant must be either light or dark.");
  }

  const theme = parseStrictChromeTheme(value.theme);
  return {
    codeThemeId: codeThemeId.toLowerCase(),
    theme,
    variant,
  };
}

function parseStrictChromeTheme(value: unknown): ChromeTheme {
  if (!isRecord(value)) {
    throw new Error("Theme share theme must be an object.");
  }

  return {
    accent: parseRequiredHexColor(value.accent, "Theme accent"),
    contrast: parseRequiredContrast(value.contrast),
    fonts: parseStrictThemeFonts(value.fonts),
    ink: parseRequiredHexColor(value.ink, "Theme ink"),
    opaqueWindows: parseRequiredBoolean(value.opaqueWindows, "Theme opaqueWindows"),
    semanticColors: parseStrictSemanticColors(value.semanticColors),
    surface: parseRequiredHexColor(value.surface, "Theme surface"),
  };
}

function parseStrictThemeFonts(value: unknown): ThemeFonts {
  if (!isRecord(value)) {
    throw new Error("Theme fonts must be an object.");
  }

  return {
    code: parseNullableString(value.code, "Theme code font"),
    ui: parseNullableString(value.ui, "Theme UI font"),
  };
}

function parseStrictSemanticColors(value: unknown): ThemeSemanticColors {
  if (!isRecord(value)) {
    throw new Error("Theme semanticColors must be an object.");
  }

  return {
    diffAdded: parseRequiredHexColor(value.diffAdded, "Theme diffAdded"),
    diffRemoved: parseRequiredHexColor(value.diffRemoved, "Theme diffRemoved"),
    skill: parseRequiredHexColor(value.skill, "Theme skill"),
  };
}

function parseRequiredContrast(value: unknown): number {
  if (typeof value !== "number" || !Number.isInteger(value) || value < 0 || value > 100) {
    throw new Error("Theme contrast must be an integer between 0 and 100.");
  }
  return value;
}

function parseRequiredBoolean(value: unknown, label: string): boolean {
  if (value !== true && value !== false) {
    throw new Error(`${label} must be a boolean.`);
  }
  return value;
}

function parseNullableString(value: unknown, label: string): string | null {
  if (value === null) {
    return null;
  }
  if (typeof value !== "string") {
    throw new Error(`${label} must be a string or null.`);
  }
  return normalizeFontSelection(value);
}

function normalizeRequiredString(value: unknown, label: string): string {
  if (typeof value !== "string") {
    throw new Error(`${label} must be a string.`);
  }
  const trimmedValue = value.trim();
  if (trimmedValue.length === 0) {
    throw new Error(`${label} must not be empty.`);
  }
  return trimmedValue;
}

function parseRequiredHexColor(value: unknown, label: string): string {
  const normalizedColor = normalizeHexColor(value);
  if (!normalizedColor) {
    throw new Error(`${label} must be a 6-digit hex color.`);
  }
  return normalizedColor;
}

function normalizeStoredContrast(value: unknown, fallback: number): number {
  return typeof value === "number" && Number.isFinite(value)
    ? Math.min(100, Math.max(0, Math.round(value)))
    : fallback;
}

function normalizeIntegerInRange(
  value: unknown,
  min: number,
  max: number,
  fallback: number,
): number {
  if (typeof value !== "number" || !Number.isFinite(value)) return fallback;
  return Math.round(Math.min(max, Math.max(min, value)));
}

function normalizeHexColor(value: unknown): string | null {
  if (typeof value !== "string") {
    return null;
  }
  const trimmedValue = value.trim();
  return HEX_COLOR_RE.test(trimmedValue) ? trimmedValue.toLowerCase() : null;
}

function normalizeFontSelection(value: unknown): string | null {
  if (typeof value !== "string") {
    return null;
  }
  const trimmedValue = value.trim();
  return trimmedValue.length > 0 ? trimmedValue : null;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

// ─── Color math ───────────────────────────────────────────────────────────

const HEX_BYTE_TABLE: readonly string[] = Array.from({ length: 256 }, (_, value) =>
  value.toString(16).padStart(2, "0"),
);

function parseHexNibble(code: number): number {
  if (code >= 48 && code <= 57) return code - 48;
  if (code >= 97 && code <= 102) return code - 87;
  if (code >= 65 && code <= 70) return code - 55;
  return -1;
}

function parseHexColor(value: string): RgbColor {
  if (value.length === 7 && value.charCodeAt(0) === 35 /* # */) {
    const rHi = parseHexNibble(value.charCodeAt(1));
    const rLo = parseHexNibble(value.charCodeAt(2));
    const gHi = parseHexNibble(value.charCodeAt(3));
    const gLo = parseHexNibble(value.charCodeAt(4));
    const bHi = parseHexNibble(value.charCodeAt(5));
    const bLo = parseHexNibble(value.charCodeAt(6));
    if (rHi >= 0 && rLo >= 0 && gHi >= 0 && gLo >= 0 && bHi >= 0 && bLo >= 0) {
      return {
        red: (rHi << 4) | rLo,
        green: (gHi << 4) | gLo,
        blue: (bHi << 4) | bLo,
      };
    }
  }
  const hexValue = value.slice(1);
  return {
    blue: Number.parseInt(hexValue.slice(4, 6), 16),
    green: Number.parseInt(hexValue.slice(2, 4), 16),
    red: Number.parseInt(hexValue.slice(0, 2), 16),
  };
}

function mixRgbToHex(from: RgbColor, to: RgbColor, amount: number): string {
  const clampedAmount = Math.min(1, Math.max(0, amount));
  const red = mixChannel(from.red, to.red, clampedAmount);
  const green = mixChannel(from.green, to.green, clampedAmount);
  const blue = mixChannel(from.blue, to.blue, clampedAmount);
  return `#${formatHexChannel(red)}${formatHexChannel(green)}${formatHexChannel(blue)}`;
}

function mixRgb(from: RgbColor, to: RgbColor, amount: number): RgbColor {
  const clampedAmount = Math.min(1, Math.max(0, amount));
  return {
    blue: mixChannel(from.blue, to.blue, clampedAmount),
    green: mixChannel(from.green, to.green, clampedAmount),
    red: mixChannel(from.red, to.red, clampedAmount),
  };
}

function mixChannel(from: number, to: number, amount: number): number {
  return Math.round(from + (to - from) * amount);
}

function formatOpaqueRgb(color: RgbColor): string {
  return `rgb(${color.red}, ${color.green}, ${color.blue})`;
}

function formatRgba(color: RgbColor, opacity: number): string {
  return `rgba(${color.red}, ${color.green}, ${color.blue}, ${formatAlpha(opacity)})`;
}

function formatHexChannel(value: number): string {
  return HEX_BYTE_TABLE[value] ?? value.toString(16).padStart(2, "0");
}

function formatAlpha(value: number): string {
  const fixed = Math.min(1, Math.max(0, value)).toFixed(3);
  let end = fixed.length;
  while (end > 0 && fixed.charCodeAt(end - 1) === 48 /* '0' */) {
    end -= 1;
  }
  if (end > 0 && fixed.charCodeAt(end - 1) === 46 /* '.' */) {
    end -= 1;
  }
  return end === fixed.length ? fixed : fixed.slice(0, end);
}
