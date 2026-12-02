import { AUTO_PROVIDER_ID, type Entry } from "./settings";

/** The parts of a provider snapshot entry that routing and the settings screen use. */
export interface ModelInfo {
  id: string;
  label?: string;
  isDefault?: boolean;
  isSelectable?: boolean;
  legacy?: boolean;
  defaultThinkingOptionId?: string;
  thinkingOptions?: ReadonlyArray<{ id: string; label?: string; isDefault?: boolean }>;
}

export interface ProviderInfo {
  provider: string;
  label?: string;
  status?: string;
  enabled?: boolean;
  error?: string;
  models?: readonly ModelInfo[];
  /** Models ticked in Settings → Providers. Empty or missing means the user has not chosen. */
  shownModels?: readonly string[];
  /** Permission modes, which decide how Auto's own modes translate. */
  modes?: ReadonlyArray<{ id: string; label?: string }>;
  defaultModeId?: string | null;
}

export interface UsageWindowInfo {
  id: string;
  label: string;
  shortLabel?: string;
  usedPct?: number | null;
  resetsAt?: string | null;
}

export interface UsageInfo {
  /** The usage source ID. Auto matches it to the provider with the same ID. */
  providerId: string;
  status?: string;
  fetchedAt?: string | null;
  windows: readonly UsageWindowInfo[];
}

export type ProviderMap = ReadonlyMap<string, ProviderInfo>;
export type UsageMap = ReadonlyMap<string, UsageInfo>;

export function providerMap(entries: readonly ProviderInfo[]): ProviderMap {
  return new Map(entries.filter((entry) => entry.provider !== AUTO_PROVIDER_ID).map((entry) => [entry.provider, entry]));
}

/** Usage is reported per usage source; a source whose ID names a provider covers that provider. */
export function usageMap(providers: readonly UsageInfo[]): UsageMap {
  return new Map(providers.filter((entry) => entry.status !== "error").map((entry) => [entry.providerId, entry]));
}

export function providerLabel(providers: ProviderMap | null | undefined, id: string): string {
  return providers?.get(id)?.label ?? id;
}

/** Why a provider cannot take a chat right now, or null when it may start. */
export function providerProblem(providers: ProviderMap | null | undefined, id: string): string | null {
  if (!providers) return null;
  const entry = providers.get(id);
  if (!entry) return "provider not found";
  if (entry.enabled === false) return "provider disabled";
  if (entry.status === "unavailable" || entry.status === "error") return entry.error ? `unavailable: ${entry.error}` : "unavailable";
  return null;
}

/** Providers offered in the Provider dropdown: enabled and not known to be broken. */
export function providerChoices(providers: ProviderMap): ProviderInfo[] {
  return [...providers.values()].filter((entry) => providerProblem(providers, entry.provider) === null);
}

/**
 * Models offered for a provider: the ones ticked in Settings → Providers, or every selectable
 * current model when none are ticked. The bool says whether the list came from the user's ticks.
 */
export function modelChoices(provider: ProviderInfo | undefined): { models: ModelInfo[]; fromShown: boolean } {
  const models = provider?.models ?? [];
  const shown = new Set(provider?.shownModels ?? []);
  if (shown.size > 0) {
    const picked = models.filter((model) => shown.has(model.id));
    if (picked.length > 0) return { models: picked, fromShown: true };
  }
  return { models: models.filter((model) => model.isSelectable !== false && !model.legacy), fromShown: false };
}

/** The model an entry runs: its own, or the provider's default when it names none. */
export function modelOf(provider: ProviderInfo | undefined, modelId: string): ModelInfo | undefined {
  const models = provider?.models ?? [];
  if (modelId) return models.find((model) => model.id === modelId);
  const selectable = models.filter((model) => model.isSelectable !== false);
  return selectable.find((model) => model.isDefault) ?? selectable[0];
}

export function thinkingChoices(provider: ProviderInfo | undefined, modelId: string) {
  return modelOf(provider, modelId)?.thinkingOptions ?? [];
}

/** `provider/model`, or the bare provider when the entry uses the provider's default model. */
export function targetOf(entry: Pick<Entry, "provider" | "model">): string {
  return entry.model ? `${entry.provider}/${entry.model}` : entry.provider;
}

/** `claude/opus (thinking: high)` */
export function describeEntry(entry: Pick<Entry, "provider" | "model" | "thinking">, providers?: ProviderMap | null): string {
  const target = targetOf(entry);
  if (!entry.thinking) return target;
  const option = thinkingChoices(providers?.get(entry.provider), entry.model).find((choice) => choice.id === entry.thinking);
  return `${target} (thinking: ${option?.label ?? entry.thinking})`;
}

export type QuotaLevel = "ok" | "over" | "unknown";

export interface QuotaState {
  level: QuotaLevel;
  /** The fullest usage window that has not reset yet. */
  peak?: UsageWindowInfo & { usedPct: number };
  /** For example "5-hour 88% · weekly 14%", or "usage unknown". */
  summary: string;
  /** For example "from 3 h ago", when the reading is old. */
  age?: string;
}

const STALE_MS = 15 * 60_000;

function ago(ms: number): string {
  const minutes = Math.round(ms / 60_000);
  if (minutes < 60) return `${minutes} min ago`;
  const hours = Math.round(minutes / 60);
  return hours < 48 ? `${hours} h ago` : `${Math.round(hours / 24)} days ago`;
}

/**
 * Usage for an entry's provider against its threshold. Only usage windows count; balances do not.
 * A window that has already reset, or a provider with no usage source, counts as fine.
 */
export function quotaState(usage: UsageMap | null | undefined, provider: string, threshold: number, now = Date.now()): QuotaState {
  const report = usage?.get(provider);
  const windows = (report?.windows ?? []).filter(
    (window): window is UsageWindowInfo & { usedPct: number } =>
      typeof window.usedPct === "number" && !(window.resetsAt && Date.parse(window.resetsAt) <= now),
  );
  if (!report || windows.length === 0) return { level: "unknown", summary: "usage unknown" };
  const peak = windows.reduce((top, window) => (window.usedPct > top.usedPct ? window : top));
  const fetched = report.fetchedAt ? Date.parse(report.fetchedAt) : NaN;
  return {
    level: peak.usedPct > threshold ? "over" : "ok",
    peak,
    summary: windows.map((window) => `${window.label} ${Math.round(window.usedPct)}%`).join(" · "),
    ...(Number.isFinite(fetched) && now - fetched > STALE_MS ? { age: `from ${ago(now - fetched)}` } : {}),
  };
}

export function thresholdOf(entry: Pick<Entry, "quotaThreshold">, globalThreshold: number): number {
  return entry.quotaThreshold ?? globalThreshold;
}
