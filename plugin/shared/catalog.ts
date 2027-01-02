import { AUTO_PROVIDER_ID, type Entry } from "./settings";

/** The parts of a provider snapshot entry that routing and the settings screen use. */
export interface ModelInfo {
  id: string;
  label?: string;
  isDefault?: boolean;
  isSelectable?: boolean;
  legacy?: boolean;
  defaultThinkingOptionId?: string;
  contextWindowMaxTokens?: number;
  thinkingOptions?: ReadonlyArray<{ id: string; label?: string; isDefault?: boolean }>;
}

export interface ModeInfo {
  id: string;
  label?: string;
  /** How much the mode allows: "planning", "safe", "moderate" or "dangerous". Older hosts give only the colour, which says the same. */
  permissionTier?: string;
  colorTier?: string;
  /** The mode never asks for an approval. */
  isUnattended?: boolean;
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
  modes?: readonly ModeInfo[];
  defaultModeId?: string | null;
}

export interface UsageWindowInfo {
  id: string;
  label: string;
  shortLabel?: string;
  usedPct?: number | null;
  resetsAt?: string | null;
  /** The window's full length, when the provider says. */
  durationSeconds?: number;
}

export interface UsageInfo {
  /** The provider this usage limits. Hosts before 0.23 name the usage source, which has its provider's ID. */
  providerId: string;
  /** The usage source, when it is not named like the provider: a second Claude login, or a Claude plan that OpenCode uses. */
  sourceId?: string;
  /** Names the account, which several providers can run on. */
  account?: string;
  /** Readings of the other accounts that this provider's models run on, by source. */
  others?: readonly UsageInfo[];
  status?: string;
  fetchedAt?: string | null;
  windows: readonly UsageWindowInfo[];
  /** When Auto got this reading, in case the host does not date it. */
  seenAt?: number;
  /** Paseo reads this source only when asked to, so its reading can be days old. */
  manual?: boolean;
}

export type ProviderMap = ReadonlyMap<string, ProviderInfo>;
export type UsageMap = ReadonlyMap<string, UsageInfo>;

export function providerMap(entries: readonly ProviderInfo[]): ProviderMap {
  return new Map(entries.filter((entry) => entry.provider !== AUTO_PROVIDER_ID).map((entry) => [entry.provider, entry]));
}

/**
 * How often Auto asks the host for usage. Paseo asks the providers itself, about this often, and some
 * limit how often that may be done, so asking more brings nothing new and can get a login refused.
 */
export const USAGE_TTL_MS = 5 * 60_000;
/** How long a provider's last reading stands in while its usage cannot be read. */
const KEEP_USAGE_MS = 24 * 60 * 60_000;

/** One account's usage as Paseo 0.23 reports it, as far as Auto reads it. */
export interface UsageReport {
  id?: string;
  sourceId: string;
  /** When Paseo last asked, whether or not that worked. */
  fetchedAt: string;
  /** When the reading in `report` was taken, if a later try failed. */
  successfulAt?: string;
  /** Set when Paseo fetches this source only on an explicit refresh, as for Antigravity. */
  refresh?: "automatic" | "manual";
  /** False when Paseo marks the source's provider disabled or inactive. */
  defaultEnabled?: boolean;
  /** The providers that run on this account. */
  providerInstances?: ReadonlyArray<{ id: string }>;
  report: { status: string; windows?: readonly UsageWindowInfo[] };
  /** The last reading before the failure in `report`. */
  lastSuccessful?: { fetchedAt: string; report: { windows: readonly UsageWindowInfo[] } };
}

/** The providers that run on a report's account. A host that names none leaves only the source's own ID. */
const providersOf = ({ sourceId, providerInstances }: UsageReport): readonly string[] =>
  providerInstances?.length ? providerInstances.map(({ id }) => id) : [sourceId];

/**
 * The report that counts for each provider and source. Among several accounts of one source, one that
 * names the provider goes before one that only has its ID.
 */
function chosenReports(reports: readonly UsageReport[]): Array<{ provider: string; report: UsageReport }> {
  const chosen = new Map<string, { provider: string; report: UsageReport }>();
  const names = ({ providerInstances }: UsageReport, provider: string) => providerInstances?.some(({ id }) => id === provider) ?? false;
  for (const report of reports) {
    for (const provider of providersOf(report)) {
      const key = `${provider}|${report.sourceId}`;
      const known = chosen.get(key);
      if (!known || (names(report, provider) && !names(known.report, provider))) chosen.set(key, { provider, report });
    }
  }
  return [...chosen.values()];
}

/** Each provider's usage with the time of its reading, once for each source that it runs on. */
export function usageFromReports(reports: readonly UsageReport[], now = Date.now()): UsageInfo[] {
  return chosenReports(reports.filter(({ report }) => report.status !== "not_fetched"))
    .map(({ provider: providerId, report: { id, sourceId, report, fetchedAt, successfulAt, lastSuccessful, refresh } }) => ({
      ...(report.status === "error" && lastSuccessful && now - Date.parse(lastSuccessful.fetchedAt) <= KEEP_USAGE_MS
        ? { providerId, status: "available", windows: lastSuccessful.report.windows, fetchedAt: lastSuccessful.fetchedAt }
        : { providerId, status: report.status, windows: report.windows ?? [], fetchedAt: successfulAt ?? fetchedAt }),
      ...(sourceId !== providerId ? { sourceId } : {}),
      ...(id ? { account: id } : {}),
      ...(refresh === "manual" ? { manual: true } : {}),
    }));
}

interface UsageHost {
  usage?: { list(options?: { reportIds?: string[]; forceRefresh?: boolean }): Promise<{ reports: readonly unknown[] }> };
  providers: { listUsage(): Promise<{ providers: readonly unknown[] }> };
}

/** The host's usage: from Paseo 0.23's dated reports, or the older list, which has no dates. Never forces a new reading unless `refreshManual` asks for manual sources that are missing or stale. */
export async function hostUsage(
  host: unknown,
  options?: { refreshManual?: boolean | ReadonlySet<string>; now?: number },
): Promise<UsageInfo[]> {
  const { usage, providers } = host as UsageHost;
  if (typeof usage?.list !== "function") return [...((await providers.listUsage()).providers as UsageInfo[])];
  const listed = (await usage.list()).reports as UsageReport[];
  if (!options?.refreshManual) return usageFromReports(listed, options?.now);
  const now = options.now ?? Date.now();
  const reportIds: string[] = [];
  for (const { provider, report: entry } of chosenReports(listed)) {
    if (options.refreshManual !== true && !options.refreshManual.has(provider)) continue;
    if (entry.id && reportIds.includes(entry.id)) continue;
    if (entry.refresh !== "manual" || typeof entry.id !== "string" || entry.id.length === 0 || entry.defaultEnabled === false) continue;
    const readAt = entry.report.status === "available" ? Date.parse(entry.successfulAt ?? entry.fetchedAt) : NaN;
    if (Number.isFinite(readAt) && now - readAt <= STALE_MS) continue;
    reportIds.push(entry.id);
  }
  if (reportIds.length === 0) return usageFromReports(listed, now);
  const refreshed = (await usage.list({ reportIds, forceRefresh: true }).catch(() => ({ reports: [] }))).reports as UsageReport[];
  if (refreshed.length === 0) return usageFromReports(listed, now);
  const byId = new Map(refreshed.filter((entry) => typeof entry.id === "string" && entry.id.length > 0).map((entry) => [entry.id!, entry]));
  const merged = listed.map((entry) => (entry.id && byId.has(entry.id) ? byId.get(entry.id)! : entry));
  return usageFromReports(merged, options.now ?? Date.now());
}

/** When a reading was taken, or when Auto got it if the host does not say. NaN when neither is known. */
export const usageReadAt = ({ fetchedAt, seenAt }: UsageInfo): number => (fetchedAt ? Date.parse(fetchedAt) : NaN) || (seenAt ?? NaN);

const sourceOf = ({ providerId, sourceId }: UsageInfo) => sourceId ?? providerId;

/**
 * Usage by provider. An account that could not be read, such as when its source limits requests, keeps
 * its reading in `previous`, dated: usage only grows until a limit resets, so an old reading still says
 * more than none. A provider that runs on several sources has the one named like it first.
 */
export function usageMap(providers: readonly UsageInfo[], previous?: UsageMap | null, now = Date.now()): UsageMap {
  const readAt = (report: UsageInfo) => usageReadAt(report) || now;
  const keyOf = (report: UsageInfo) => `${report.providerId}|${sourceOf(report)}`;
  const kept = new Map(providers.filter((entry) => entry.status !== "error").map((entry) => [keyOf(entry), { ...entry, seenAt: now }]));
  for (const entry of providers) {
    const before = previous?.get(entry.providerId);
    const last = [...(before ? [before] : []), ...(before?.others ?? [])].find((report) => sourceOf(report) === sourceOf(entry));
    if (entry.status !== "error" || kept.has(keyOf(entry)) || last?.seenAt === undefined || now - readAt(last) > KEEP_USAGE_MS) continue;
    const { others: _others, ...own } = last;
    kept.set(keyOf(entry), { ...own, seenAt: last.seenAt, fetchedAt: last.fetchedAt ?? new Date(last.seenAt).toISOString() });
  }
  const map = new Map<string, UsageInfo>();
  for (const report of kept.values()) {
    const known = map.get(report.providerId);
    if (!known) map.set(report.providerId, report);
    else {
      const { others = [], ...first } = known;
      const [main, ...rest] = !report.sourceId ? [report, first, ...others] : [first, ...others, report];
      map.set(report.providerId, { ...main!, others: rest });
    }
  }
  return map;
}

/** How OpenCode, Pi and the like name the makers whose plans a usage source reads, at the start of a model's ID. */
const VENDORS: Readonly<Record<string, readonly string[]>> = {
  claude: ["anthropic"],
  codex: ["openai"],
  copilot: ["github-copilot", "copilot"],
  grok: ["xai", "grok"],
  kimi: ["kimi", "moonshot"],
  zai: ["zai", "z-ai"],
};

/** Whether a model of a provider that offers several makers' models draws on this source. A plain model ID, as Claude's and Codex's are, always does. */
function drawsOn(report: UsageInfo, model: string): boolean {
  const { sourceId } = report;
  if (!sourceId || !model.includes("/")) return true;
  const vendor = model.split("/", 1)[0]!.toLowerCase();
  return (VENDORS[sourceId] ?? [sourceId]).some((name) => vendor.startsWith(name));
}

/** The reading that limits a model: its provider's, or the one of the account that serves this model there. */
function reportFor(usage: UsageMap | null | undefined, provider: string, model: string): UsageInfo | undefined {
  const main = usage?.get(provider);
  return main && [main, ...(main.others ?? [])].find((report) => drawsOn(report, model));
}

/** The providers whose models draw on the same account as this one, itself included, in a fixed order. */
export function sharingProviders(usage: UsageMap | null | undefined, provider: string, model: string): string[] {
  const account = reportFor(usage, provider, model)?.account;
  if (!account) return [provider];
  const sharing = [...usage!.values()].filter((main) => [main, ...(main.others ?? [])].some((report) => report.account === account)).map(({ providerId }) => providerId);
  return [...new Set([provider, ...sharing])].sort();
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

/** The thinking a model uses when none is asked for. */
export const defaultThinkingOf = (model: ModelInfo | undefined): string | undefined =>
  model?.defaultThinkingOptionId ?? model?.thinkingOptions?.find((option) => option.isDefault)?.id;

export function thinkingChoices(provider: ProviderInfo | undefined, modelId: string) {
  return modelOf(provider, modelId)?.thinkingOptions ?? [];
}

/** The model part of `provider/model`, or an empty string for the provider's default. */
export const modelIdOf = (target: string) => (target.includes("/") ? target.slice(target.indexOf("/") + 1) : "");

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
  /** For example "resets in 40 min", when the fullest window says when. */
  resets?: string;
  /**
   * Over the limit, but every window over it resets within the hour and still has a little room, so
   * a running chat loses less by staying than by moving to another model.
   */
  resetsSoon?: boolean;
  /** It just refused a message, whatever the reading says. */
  spent?: boolean;
}

const RESET_SOON_MS = 60 * 60_000;
/** Above this a model is too close to stopping to wait for its reset. */
export const NEARLY_EXHAUSTED_PCT = 97;

function resetsIn(resetsAt: string | null | undefined, now: number): string | undefined {
  const ms = resetsAt ? Date.parse(resetsAt) - now : NaN;
  if (!Number.isFinite(ms) || ms <= 0) return undefined;
  const minutes = Math.max(1, Math.round(ms / 60_000));
  if (minutes < 90) return `resets in ${minutes} min`;
  const hours = Math.round(minutes / 60);
  return hours < 48 ? `resets in ${hours} h` : `resets in ${Math.round(hours / 24)} days`;
}

/** Paseo reuses Claude's reading for 15 minutes, and Auto a reading for five, so this is as old as a current one gets. */
const STALE_MS = 20 * 60_000;

function ago(ms: number): string {
  const minutes = Math.round(ms / 60_000);
  if (minutes < 60) return `${minutes} min ago`;
  const hours = Math.round(minutes / 60);
  return hours < 48 ? `${hours} h ago` : `${Math.round(hours / 24)} days ago`;
}

const ANTIGRAVITY_WINDOWS = {
  gemini: ["gemini-weekly", "gemini-5h"],
  "3p": ["3p-weekly", "3p-5h"],
};

export function antigravityQuotaPool(model: string): keyof typeof ANTIGRAVITY_WINDOWS | undefined {
  if (model.startsWith("gemini-")) return "gemini";
  if (/^(claude|gpt)-/.test(model)) return "3p";
}

/** Limits on a part of a plan that no chat uses. */
const OTHER_FEATURES = /\bcode review\b|\binline completions?\b/i;
/** A label's part that names a length of time rather than what is limited. */
const PERIOD = /^(?:session|weekly|monthly|daily|hourly|interval|\d+[- ]?(?:h|d|hours?|days?|weeks?|months?)|(?:primary|secondary) limit)$/i;

const wordsOf = (name: string) => name.toLowerCase().match(/[a-z]+|\d+/g) ?? [];

/** Whether a limit's name, such as "Fable" or "GPT-5.3-Codex-Spark", is about this model. */
export function namesModel(name: string, model: string): boolean {
  const words = new Set(wordsOf(model));
  const wanted = wordsOf(name);
  return wanted.length > 0 && wanted.every((word) => words.has(word));
}

/**
 * What a window limits, when that is not the whole plan. "GPT-5.3-Codex-Spark · Weekly" is a limit of
 * that model's own, which then has no part in the plan's. "Weekly · Fable" comes on top of the plan's.
 */
function scopeOf({ id, label }: UsageWindowInfo): { name: string; separate: boolean } | null {
  if (OTHER_FEATURES.test(label)) return { name: "", separate: false };
  const parts = label.split(" · ").map((part) => part.trim());
  const named = parts.filter((part) => part && !PERIOD.test(part));
  if (parts.length < 2 || !named.length || named.length === parts.length) return null;
  const name = named.join(" ");
  // Claude limits what it calls surfaces as well. A chat runs in Claude Code.
  if (/^weekly_surface_/.test(id)) return /\bcode\b/i.test(name) ? null : { name: "", separate: false };
  return { name, separate: !PERIOD.test(parts[0]!) };
}

function quotaWindows(windows: readonly UsageWindowInfo[], provider: string, model: string) {
  // Older reports may expose only provider-wide usage.
  if (provider === "antigravity" && windows.some(({ id }) => Object.values(ANTIGRAVITY_WINDOWS).some((ids) => ids.includes(id)))) {
    const pool = antigravityQuotaPool(model);
    return pool ? windows.filter(({ id }) => ANTIGRAVITY_WINDOWS[pool].includes(id)) : [];
  }
  const scoped = windows.map((window) => ({ window, scope: scopeOf(window) }));
  const mine = scoped.filter(({ scope }) => scope?.name && namesModel(scope.name, model));
  const own = mine.filter(({ scope }) => scope!.separate);
  const applies = own.length ? own : scoped.filter((item) => !item.scope || mine.includes(item));
  // A plan with a limit for each model, none of which has this model's name, says at least how full the plan is.
  const shown = applies.length ? applies : scoped.filter(({ scope }) => scope?.name);
  return shown.map(({ window }) => window);
}

/**
 * The usage windows that limit a quota, named as `quotaKey` does. A `#` adds the one model that a
 * refusal was about.
 */
export function windowsOfQuota(quota: string, usage: UsageMap): { report: UsageInfo; windows: readonly UsageWindowInfo[] } | null {
  const [key = quota, limit = ""] = quota.split("#");
  const [provider = key, pool] = key.split(":");
  // Any model of a pool stands for it.
  const model = pool === "3p" ? "claude-" : pool ? "gemini-" : limit;
  const report = reportFor(usage, provider, model);
  return report ? { report, windows: quotaWindows(report.windows, provider, model) } : null;
}

/** Names the usage windows that limit a model, so that two models under the same limits can be told. */
export const limitsOf = (usage: UsageMap | null | undefined, provider: string, model: string): string =>
  quotaWindows(reportFor(usage, provider, model)?.windows ?? [], provider, model).map(({ id }) => id).join(",");

/** Whether one of the refused quotas is this model's: its provider's, its pool's, its own limit, or one of a provider on the same account. */
export function isSpent(spent: readonly string[] | undefined, provider: string, model: string, usage?: UsageMap | null): boolean {
  if (!spent?.length) return false;
  const keys = sharingProviders(usage, provider, model).map((id) => quotaKey(id, model));
  return spent.some((quota) => {
    const [key = quota, limit] = quota.split("#");
    return keys.includes(key) && (limit === undefined || namesModel(limit, model));
  });
}

/** A reset that a refusal names and one in a reading are the same when they are this close. */
const SAME_RESET_MS = 2 * 60_000;

/**
 * The Antigravity pool that refused a message, when the refusal does not name one. It is the model's
 * own pool if the named reset is that pool's and not the other's, or if a current reading shows that
 * pool used up. Otherwise the limit could be the whole account's, so the answer is undefined.
 */
export function refusedPool(
  usage: UsageMap | null | undefined,
  model: string,
  { resetsInMs, now = Date.now() }: { resetsInMs?: number; now?: number } = {},
): keyof typeof ANTIGRAVITY_WINDOWS | undefined {
  const pool = antigravityQuotaPool(model);
  const report = reportFor(usage, "antigravity", model);
  if (!pool || !report) return undefined;
  const own = report.windows.filter(({ id }) => ANTIGRAVITY_WINDOWS[pool].includes(id));
  const others = report.windows.filter(({ id }) => ANTIGRAVITY_WINDOWS[pool === "3p" ? "gemini" : "3p"].includes(id));
  const named = ({ resetsAt }: UsageWindowInfo) =>
    resetsInMs !== undefined && Boolean(resetsAt) && Math.abs(Date.parse(resetsAt!) - now - resetsInMs) <= SAME_RESET_MS;
  const mine = own.some(named);
  const theirs = others.some(named);
  if (mine !== theirs) return mine ? pool : undefined;
  if (!(now - usageReadAt(report) <= STALE_MS)) return undefined;
  const usedUp = own.some(({ usedPct, resetsAt }) => (usedPct ?? 0) >= NEARLY_EXHAUSTED_PCT && !(resetsAt && Date.parse(resetsAt) <= now));
  return usedUp ? pool : undefined;
}

/** What names a quota: its provider, and for Antigravity which of its two pools. */
export function quotaKey(provider: string, model: string): string {
  const pool = provider === "antigravity" ? antigravityQuotaPool(model) : undefined;
  return pool ? `${provider}:${pool}` : provider;
}

/** "Claude", "Antigravity · Gemini". */
export function quotaLabel(providers: ProviderMap | null | undefined, key: string): string {
  const [provider = key, pool] = key.split(":");
  const label = providerLabel(providers, provider);
  return pool ? `${label} · ${pool === "3p" ? "Claude and GPT" : "Gemini"}` : label;
}

const DAY_MS = 24 * 60 * 60_000;
/** Used when a provider gives neither a window's length nor a name that says it. */
const USUAL_DAYS = 7;
/** A reset closer than this counts as this far away, so the last few percent of a quota do not win. */
const MIN_DAYS = 1;
/** What one chat is assumed to use of a quota until a reading shows it. */
export const CHAT_COST_PCT = 2;
/** Chats sent this recently count when a reading does not say when it was taken. Paseo reuses Claude's for this long. */
const UNDATED_READING_MS = 15 * 60_000;
/** A chat that started this soon before a reading has hardly used anything yet, so it still counts. */
const JUST_STARTED_MS = 60_000;

function windowDays({ id, label, durationSeconds }: UsageWindowInfo): number | undefined {
  if (durationSeconds && durationSeconds > 0) return durationSeconds / 86_400;
  const name = `${id} ${label}`.toLowerCase();
  if (/month/.test(name)) return 30;
  if (/week/.test(name)) return 7;
  if (/\bday\b|daily/.test(name)) return 1;
  if (/hour|\b\d+h\b|session/.test(name)) return 5 / 24;
  return undefined;
}

/** A window no longer than this can fill up within one sitting. */
const SHORT_WINDOW_DAYS = 1;
type KnownWindow = UsageWindowInfo & { usedPct: number };
const isShort = (window: UsageWindowInfo): window is KnownWindow => typeof window.usedPct === "number" && (windowDays(window) ?? Infinity) <= SHORT_WINDOW_DAYS;

/** A provider's short usage windows, each with the quota it limits. */
export function shortWindows(provider: string, { windows }: Pick<UsageInfo, "windows">): Array<{ quota: string; window: KnownWindow }> {
  if (provider !== "antigravity") return windows.filter(isShort).map((window) => ({ quota: provider, window }));
  // Any model of a pool stands for it.
  return ["gemini-", "claude-"].flatMap((model) => quotaWindows(windows, provider, model).filter(isShort).map((window) => ({ quota: quotaKey(provider, model), window })));
}

/** Percent of a quota's window used per hour while it is in use, when known. */
export type PerHour = (quota: string, window: string) => number | undefined;
/** A short window that would be full sooner than this is no place for a new chat. */
const LASTS_HOURS = 1;

/** The short window that would fill up within the hour at the quota's usual pace, before it resets. */
export function runsOutSoon(
  usage: UsageMap | null | undefined,
  { provider, model }: Pick<Entry, "provider" | "model">,
  perHour: PerHour,
  now = Date.now(),
): { label: string; minutes: number } | null {
  const quota = quotaKey(provider, model);
  for (const window of quotaWindows(reportFor(usage, provider, model)?.windows ?? [], provider, model).filter(isShort)) {
    const resets = window.resetsAt ? (Date.parse(window.resetsAt) - now) / 3_600_000 : Infinity;
    const pace = perHour(quota, window.id);
    if (!pace || resets <= 0) continue;
    const hours = Math.max(0, 100 - window.usedPct) / pace;
    if (hours < LASTS_HOURS && hours < resets) return { label: window.label, minutes: Math.round(hours * 60) };
  }
  return null;
}

export interface QuotaStanding {
  /** Percent left per day until the reset. The higher, the more would go unused. */
  perDay: number;
  /** For example "Weekly 29% used, resets in 3 days". */
  summary: string;
}

/**
 * How much of a quota is left for each day until it resets, by its longest window: shorter ones only
 * decide whether a model has room now. A window whose reset has passed since the reading, or that
 * has not started, is unused with its whole length ahead. Null when the usage is unknown.
 */
export function quotaStanding(
  usage: UsageMap | null | undefined,
  { provider, model }: Pick<Entry, "provider" | "model">,
  { now = Date.now(), sentSince = () => 0 }: { now?: number; sentSince?: (at: number) => number } = {},
): QuotaStanding | null {
  const report = reportFor(usage, provider, model);
  const windows = quotaWindows(report?.windows ?? [], provider, model).filter(
    (window): window is UsageWindowInfo & { usedPct: number } => typeof window.usedPct === "number",
  );
  if (!report || windows.length === 0) return null;
  const read = report.fetchedAt ? Date.parse(report.fetchedAt) : NaN;
  const countFrom = Number.isFinite(read) ? read - JUST_STARTED_MS : now - UNDATED_READING_MS;
  const judged = windows.map((window) => {
    const resetsAt = window.resetsAt ? Date.parse(window.resetsAt) : NaN;
    const left = (resetsAt - now) / DAY_MS;
    const passed = left <= 0;
    const days = windowDays(window) ?? (left > 0 ? left : USUAL_DAYS);
    const used = (passed ? 0 : window.usedPct) + CHAT_COST_PCT * sentSince(passed ? Math.max(countFrom, resetsAt) : countFrom);
    const resets = resetsIn(window.resetsAt, now);
    return {
      days,
      perDay: Math.max(0, 100 - used) / Math.max(MIN_DAYS, left > 0 ? left : days),
      summary: passed ? `${window.label} has reset` : `${window.label} ${Math.round(window.usedPct)}% used${resets ? `, ${resets}` : ""}`,
    };
  });
  const longest = Math.max(...judged.map(({ days }) => days));
  const { perDay, summary } = judged.filter(({ days }) => days === longest).reduce((least, item) => (item.perDay < least.perDay ? item : least));
  return { perDay, summary };
}

/** The fullest active usage window for the model's quota pool, or its provider's usage. */
export function quotaState(
  usage: UsageMap | null | undefined,
  { provider, model }: Pick<Entry, "provider" | "model">,
  threshold: number,
  { providers, now = Date.now() }: { providers?: ProviderMap | null; now?: number } = {},
): QuotaState {
  const modelId = model || modelOf(providers?.get(provider), "")?.id || "";
  const report = reportFor(usage, provider, modelId);
  const windows = quotaWindows(report?.windows ?? [], provider, modelId).filter(
    (window): window is UsageWindowInfo & { usedPct: number } =>
      typeof window.usedPct === "number" && !(window.resetsAt && Date.parse(window.resetsAt) <= now),
  );
  if (!report || windows.length === 0) return { level: "unknown", summary: "usage unknown" };
  const peak = windows.reduce((top, window) => (window.usedPct > top.usedPct ? window : top));
  const fetched = report.fetchedAt ? Date.parse(report.fetchedAt) : NaN;
  const resets = resetsIn(peak.resetsAt, now);
  const full = windows.filter((window) => window.usedPct > threshold);
  const resetsSoon = full.length > 0 && full.every((window) =>
    window.usedPct < NEARLY_EXHAUSTED_PCT && window.resetsAt && Date.parse(window.resetsAt) - now <= RESET_SOON_MS);
  return {
    level: peak.usedPct > threshold ? "over" : "ok",
    peak,
    summary: windows.map((window) => `${window.label} ${Math.round(window.usedPct)}%`).join(" · "),
    ...(Number.isFinite(fetched) && now - fetched > STALE_MS ? { age: `from ${ago(now - fetched)}` } : {}),
    ...(resets ? { resets } : {}),
    ...(resetsSoon ? { resetsSoon } : {}),
  };
}

export function thresholdOf(entry: Pick<Entry, "quotaThreshold">, globalThreshold: number): number {
  return entry.quotaThreshold ?? globalThreshold;
}
