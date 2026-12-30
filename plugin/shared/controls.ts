/**
 * Auto's own composer controls (permissions, thinking, speed) and how each one translates onto the
 * provider a chat is routed to. Known provider IDs select the translation. Custom providers can expose a
 * compatible set of modes, and the catalog determines which translations are available.
 */

export const AUTO_MODES = [
  { id: "ask", label: "Ask", description: "The provider's standard mode, which asks before risky actions", icon: "Shield", colorTier: "safe" },
  { id: "accept-edits", label: "Accept edits", description: "Edit files without asking; ask before other tools", icon: "ShieldPlus", colorTier: "moderate" },
  { id: "auto-review", label: "Auto-review", description: "Let the provider's reviewer approve routine requests", icon: "ShieldCheck", colorTier: "moderate" },
  { id: "full-access", label: "Full access", description: "Run tools and edit files without asking (use with caution)", icon: "ShieldOff", colorTier: "dangerous" },
  { id: "plan", label: "Plan", description: "Plan only: read and analyze without editing", icon: "ShieldEllipsis", colorTier: "planning" },
] as const;
export type AutoMode = (typeof AUTO_MODES)[number]["id"];
export const DEFAULT_MODE: AutoMode = "ask";

export const AUTO_THINKING = [
  { id: "auto", label: "Auto", description: "The tier's thinking setting, or Medium" },
  { id: "low", label: "Low" },
  { id: "medium", label: "Medium" },
  { id: "high", label: "High" },
  { id: "max", label: "Max" },
] as const;
export type AutoThinking = (typeof AUTO_THINKING)[number]["id"];
export const DEFAULT_THINKING: AutoThinking = "auto";
/** What Auto thinking means when the tier's model entry leaves thinking blank. */
export const AUTO_THINKING_FALLBACK = "medium";

export const SPEED_KEY = "speed";
export const SPEEDS = [
  { value: "normal", label: "Normal" },
  { value: "flex", label: "Flex", description: "Slower and cheaper" },
  { value: "fast", label: "Fast", description: "Faster; uses more of your limits" },
] as const;
export type Speed = (typeof SPEEDS)[number]["value"];
export const DEFAULT_SPEED: Speed = "normal";
export const SPEED_CONTROL = {
  type: "select" as const,
  key: SPEED_KEY,
  label: "Speed",
  description: "Applies to Codex models",
  icon: "zap",
  defaultValue: DEFAULT_SPEED,
  choices: SPEEDS.map((speed) => ({ ...speed })),
};

export interface Controls {
  mode: AutoMode;
  thinking: AutoThinking;
  speed: Speed;
}
export const DEFAULT_CONTROLS: Controls = { mode: DEFAULT_MODE, thinking: DEFAULT_THINKING, speed: DEFAULT_SPEED };

export const isMode = (value: unknown): value is AutoMode => AUTO_MODES.some((mode) => mode.id === value);
export const isThinking = (value: unknown): value is AutoThinking => AUTO_THINKING.some((option) => option.id === value);
export const isSpeed = (value: unknown): value is Speed => SPEEDS.some((speed) => speed.value === value);
export const modeLabel = (mode: AutoMode) => AUTO_MODES.find((item) => item.id === mode)!.label;

/** How a provider family names Auto's modes. Missing entries have no equivalent. */
type Family = "claude" | "codex" | "opencode" | "antigravity" | "generic";
const NATIVE: Record<Exclude<Family, "generic">, Partial<Record<AutoMode, string>>> = {
  claude: { ask: "default", "accept-edits": "acceptEdits", "auto-review": "auto", "full-access": "bypassPermissions", plan: "plan" },
  // Codex plans through a toggle on its default mode.
  codex: { ask: "auto", "auto-review": "auto-review", "full-access": "full-access", plan: "auto" },
  antigravity: { ask: "default", "accept-edits": "accept-edits", "auto-review": "auto-review", "full-access": "full-access", plan: "plan" },
  // OpenCode has full access as an auto-accept toggle on Build.
  opencode: { ask: "build", "full-access": "build", plan: "plan" },
};
/** From most to least permissive. A missing mode falls to the next one down; Plan falls to Ask. */
const SAFER: Record<AutoMode, AutoMode | null> = { "full-access": "auto-review", "auto-review": "accept-edits", "accept-edits": "ask", ask: null, plan: "ask" };

function familyOf(provider: ProviderModes): Family {
  const id = provider.providerId;
  if (id === "claude" || id === "codex" || id === "opencode" || id === "antigravity") return id;
  // Keep compatibility with custom providers that expose a built-in family's modes.
  const has = (mode: string) => provider.modes.includes(mode);
  if (has("bypassPermissions") || has("acceptEdits")) return "claude";
  if (provider.defaultModeId === "auto" && has("auto-review") && has("full-access")) return "codex";
  if (has("build")) return "opencode";
  return "generic";
}

export interface ProviderModes {
  /** The provider ID used in the routing target. */
  providerId: string;
  /** Mode IDs the provider reports. Empty when unknown. */
  modes: readonly string[];
  defaultModeId?: string | null;
}

export interface ModeTranslation {
  /** The provider's mode ID, or undefined to keep the provider's default. */
  modeId?: string;
  /** Option keys to set alongside the mode. */
  options: Record<string, unknown>;
  /** The Auto mode the chat actually gets, after any fallback. */
  effective: AutoMode;
  /** Set when the chosen mode has no equivalent, e.g. `Accept edits is not offered here, so it runs with Ask`. */
  fallback?: string;
}

function nativeOf(family: Family, mode: AutoMode, provider: ProviderModes): string | undefined | null {
  if (family === "generic") {
    if (mode === "ask") return provider.defaultModeId ?? undefined;
    return provider.modes.includes(mode) ? mode : null;
  }
  // Paseo can default to unattended Full access on Antigravity. Always select an
  // explicit approval-gated mode for Ask, even when the catalog is unavailable.
  if (family === "antigravity" && mode === "ask") {
    if (!provider.modes.length || provider.modes.includes("default")) return "default";
    if (provider.modes.includes("plan")) return "plan";
    throw new Error("Antigravity does not report an approval-gated mode for Ask");
  }
  const id = NATIVE[family][mode];
  if (!id) return null;
  return provider.modes.includes(id) ? id : null;
}

export function translateMode(mode: AutoMode, provider: ProviderModes): ModeTranslation {
  const family = familyOf(provider);
  // Without the provider's modes there is nothing to translate to; it keeps its own default.
  if (provider.modes.length === 0 && family !== "antigravity") {
    return mode === "ask"
      ? { options: {}, effective: "ask" }
      : { options: {}, effective: "ask", fallback: `the provider has not reported its modes yet, so ${modeLabel(mode)} could not be applied and it runs with its default` };
  }
  let effective: AutoMode = mode;
  let modeId = nativeOf(family, effective, provider);
  while (modeId === null && SAFER[effective]) {
    // Accept edits grants automatic write approval. Use Ask when Antigravity
    // doesn't offer an equivalent to Auto-review.
    effective = family === "antigravity" && effective === "auto-review" ? "ask" : SAFER[effective]!;
    modeId = nativeOf(family, effective, provider);
  }
  const options: Record<string, unknown> = {};
  if (family === "codex") options.plan_mode = effective === "plan";
  if (family === "opencode") options.auto_accept = effective === "full-access";
  return {
    ...(modeId ? { modeId } : {}),
    options,
    effective,
    ...(effective !== mode ? { fallback: `${modeLabel(mode)} is not offered here, so it runs with ${modeLabel(effective)}` } : {}),
  };
}

/** The Auto mode closest to what a delegate already runs with, for chats routed before Auto had controls. */
export function modeFromNative(modeId: string | null | undefined, options: Readonly<Record<string, unknown>>, provider: ProviderModes): AutoMode {
  const family = familyOf(provider);
  if (family === "codex" && options.plan_mode === true) return "plan";
  if (family === "opencode" && options.auto_accept === true && modeId === "build") return "full-access";
  if (family === "generic") return modeId && isMode(modeId) ? modeId : DEFAULT_MODE;
  return (modeId && INVERSE[family][modeId]) || DEFAULT_MODE;
}
const INVERSE: Record<Exclude<Family, "generic">, Record<string, AutoMode>> = {
  claude: { default: "ask", acceptEdits: "accept-edits", auto: "auto-review", bypassPermissions: "full-access", plan: "plan" },
  codex: { auto: "ask", "auto-review": "auto-review", "full-access": "full-access" },
  opencode: { build: "ask", plan: "plan" },
  antigravity: { default: "ask", "accept-edits": "accept-edits", "auto-review": "auto-review", "full-access": "full-access", plan: "plan" },
};

/** Codex calls its speeds service tiers. Other providers have no speed setting. */
export function speedOptions(speed: Speed, provider: ProviderModes): Record<string, unknown> {
  if (!speedApplies(provider)) return {};
  return { service_tier: { normal: "default", flex: "flex", fast: "priority" }[speed] };
}

/** Every thinking ID providers use, from least to most. */
const LADDER = ["off", "none", "minimal", "low", "medium", "high", "xhigh", "max", "ultra"];

export interface ThinkingChoice {
  /** The provider's thinking ID to start with, or undefined to keep the model's default. */
  id?: string;
  /** Set when the wanted level is not offered, e.g. `Max not offered`. */
  stepDown?: string;
}

/**
 * The thinking a chat starts its model with. Auto uses the entry's setting, else Medium. A level
 * the model does not offer becomes the nearest lower one it has, or its lowest when none is lower.
 */
export function resolveThinking(choice: AutoThinking, entryThinking: string, offered: readonly string[] | null): ThinkingChoice {
  // The entry's own value was chosen from this model's list in Settings, so it is used as is.
  if (choice === "auto" && entryThinking) return { id: entryThinking };
  // While the model's levels are unknown, Auto keeps the model's default rather than guess.
  if (!offered) return choice === "auto" ? {} : { id: choice };
  const wanted = choice === "auto" ? AUTO_THINKING_FALLBACK : choice;
  if (offered.length === 0) return {};
  if (offered.includes(wanted)) return { id: wanted };
  const rank = LADDER.indexOf(wanted);
  const ranked = offered.filter((id) => LADDER.includes(id)).sort((a, b) => LADDER.indexOf(a) - LADDER.indexOf(b));
  const lower = ranked.filter((id) => LADDER.indexOf(id) < rank).at(-1);
  const id = lower ?? ranked[0];
  if (!id) return {};
  const label = AUTO_THINKING.find((option) => option.id === wanted)?.label ?? wanted;
  return { id, stepDown: `${label} not offered` };
}

/** Auto raises thinking on its own up to this level; the ones above are the user's to choose. */
const RAISE_LIMIT = "high";

/** The next level up from `current` that a model offers, up to High. Undefined when there is none, or `current` is unknown. */
export function raisedThinking(current: string | null | undefined, offered: readonly string[]): string | undefined {
  const rank = LADDER.indexOf(current ?? "");
  if (rank === -1) return undefined;
  return offered
    .filter((id) => LADDER.indexOf(id) > rank && LADDER.indexOf(id) <= LADDER.indexOf(RAISE_LIMIT))
    .sort((a, b) => LADDER.indexOf(a) - LADDER.indexOf(b))[0];
}

/** The Auto thinking value closest to what a delegate already runs with. */
export function thinkingFromNative(thinkingId: string | null | undefined, entryThinking: string): AutoThinking {
  if (!thinkingId || thinkingId === entryThinking) return DEFAULT_THINKING;
  return isThinking(thinkingId) ? thinkingId : DEFAULT_THINKING;
}

/**
 * The provider's own name for a translated mode, e.g. `“Default” with Plan mode on`, for route notes.
 * Empty when the provider keeps its default because its modes are unknown.
 */
export function nativeModeLabel(translation: ModeTranslation, modes: ReadonlyArray<{ id: string; label?: string }>): string {
  if (!translation.modeId) return "";
  const label = modes.find((mode) => mode.id === translation.modeId)?.label ?? translation.modeId;
  const toggles = [translation.options.plan_mode === true ? "Plan mode on" : "", translation.options.auto_accept === true ? "Auto-accept on" : ""].filter(Boolean);
  return `“${label}”${toggles.length ? ` with ${toggles.join(" and ")}` : ""}`;
}

/** True when Auto's Speed control changes anything on this provider. */
export const speedApplies = (provider: ProviderModes) => provider.modes.length > 0 && familyOf(provider) === "codex";

/** The lowest thinking level a model offers, for quick helper calls. Undefined when it has none. */
export function lowestThinking(offered: readonly string[]): string | undefined {
  const ranked = offered.filter((id) => LADDER.includes(id)).sort((a, b) => LADDER.indexOf(a) - LADDER.indexOf(b));
  return ranked[0] ?? offered[0];
}
