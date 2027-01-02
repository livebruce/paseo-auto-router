import {
  describeEntry,
  isSpent,
  limitsOf,
  modelIdOf,
  providerLabel,
  providerProblem,
  modelOf,
  quotaKey,
  quotaStanding,
  quotaState,
  runsOutSoon,
  sharingProviders,
  targetOf,
  thresholdOf,
  type PerHour,
  type ProviderMap,
  type QuotaState,
  type UsageMap,
} from "./catalog";
import type { ChoiceMethod } from "./activity";
import { makerOf } from "./makers";
import { AUTO_PROVIDER_ID, isRiskyPattern, TARGET_PATTERN, type Entry, type RoutingValues, type Tier } from "./settings";

export interface Candidate {
  /** `provider/model`, or the bare provider for its default model. */
  target: string;
  provider: string;
  thinking: string;
  tierId?: string;
  tierName?: string;
  entryId?: string;
  /** `claude/opus (thinking: high)` */
  label: string;
  quota?: QuotaState;
  /** Why this model came first in a tier that balances quotas, e.g. `balanced: Weekly 22% used, resets in 3 days`. */
  why?: string;
}

export interface RoutePlan {
  tier?: Tier;
  /** Why this tier, e.g. `matched “review”`. */
  reason: string;
  /** Entries in the order to try. */
  candidates: Candidate[];
  /** Entries left out before any start attempt, with the reason shown to the user. */
  skipped: Array<{ label: string; reason: string }>;
  /** Sentences for the route note, such as a fall-through to the default tier. */
  notes: string[];
  /** Set when the message cannot be routed at all; shown instead of starting anything. */
  error?: string;
}

export interface PlanOptions {
  hasImages: boolean;
  /** The host's providers; null when unknown, which skips the provider checks. */
  providers?: ProviderMap | null;
  usage?: UsageMap | null;
  now?: number;
  /** Chats sent to a quota since a time, for tiers that balance quotas. */
  sentSince?: (quota: string, at: number) => number;
  /** How fast a quota's short window fills, for tiers that balance quotas. */
  perHour?: PerHour;
  /** A provider whose session would keep the chat's conversation, so a balanced tier tries it first. */
  stayOn?: string;
  /** Providers that had an outage lately, which go last. */
  troubled?: readonly string[];
  /** Quotas that just refused a message, which count as over their limit. */
  spent?: readonly string[];
}

export function providerOf(target: string): string {
  return target.split("/")[0]!;
}

export function defaultTier(values: RoutingValues): Tier {
  return values.tiers.find((tier) => tier.id === values.defaultTierId) ?? values.tiers[0]!;
}

export function findTier(values: RoutingValues, id: string | undefined): Tier | undefined {
  return values.tiers.find((tier) => tier.id === id);
}

function escape(text: string): string {
  return text.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

/**
 * Letters of scripts that put no spaces between words (Thai, Chinese, Japanese), and Korean, which
 * attaches particles to them. Plain ranges, since not every app runtime knows `\p{Script=…}`.
 */
const UNSPACED = "\\u0e00-\\u0e7f\\u1100-\\u11ff\\u3005-\\u3007\\u3040-\\u30ff\\u3130-\\u318f\\u3400-\\u4dbf\\u4e00-\\u9fff\\uac00-\\ud7af\\uf900-\\ufaff\\uff66-\\uff9f\\u{20000}-\\u{3ffff}";
const STARTS_UNSPACED = new RegExp(`^[${UNSPACED}]`, "u");
const ENDS_UNSPACED = new RegExp(`[${UNSPACED}]$`, "u");
const THAI_LETTERS = /[\u0e00-\u0e7f]/g;
const UNSPACED_LETTERS = new RegExp(`(?![\\u0e00-\\u0e7f])[${UNSPACED}]`, "gu");

/**
 * Whole-word, case-insensitive. A keyword may be a phrase such as “quick fix”. Where words have no
 * spaces between them, “重构” matches anywhere in a sentence, and “review” matches in “请review代码”.
 */
export function matchesKeyword(text: string, keyword: string): boolean {
  const trimmed = keyword.trim();
  if (!trimmed) return false;
  const words = trimmed.split(/\s+/).map(escape).join("\\s+");
  const edge = `[^\\p{L}\\p{N}_]|[${UNSPACED}]`;
  const before = STARTS_UNSPACED.test(trimmed) ? "" : `(?:^|${edge})`;
  const after = ENDS_UNSPACED.test(trimmed) ? "" : `(?=$|${edge})`;
  return new RegExp(`${before}${words}${after}`, "iu").test(text);
}

/**
 * How much a message says, in English-like characters and words. A Chinese or Japanese letter says
 * about as much as two English ones, and about two of them make a word. Thai has an alphabet, so a
 * letter counts once, and about five make a word.
 */
export function messageSize(text: string): { chars: number; words: number } {
  const count = (part: string, letters: RegExp) => part.match(letters)?.length ?? 0;
  const unspaced = (part: string) => count(part, UNSPACED_LETTERS);
  const trimmed = text.trim();
  const parts = trimmed ? trimmed.split(/\s+/) : [];
  return {
    chars: trimmed.length + unspaced(trimmed),
    words: parts.reduce((sum, part) => sum + Math.max(1, Math.floor(unspaced(part) / 2 + count(part, THAI_LETTERS) / 5)), 0),
  };
}

/** Splits the keyword field's text into keywords, at commas of either width or “、”. */
export function parseKeywords(text: string): string[] {
  return [...new Set(text.split(/[,，、]/).map((keyword) => keyword.trim().replace(/\s+/g, " ")).filter(Boolean))];
}

/**
 * A custom pattern runs on at most this much of the message. A pattern with nested repeats can
 * take very long on a large pasted log, and the start of a message says what it is about.
 */
export const PATTERN_TEXT_LIMIT = 4_000;

/**
 * Runs a tier's pattern on a message: true or false, or null when it could not tell in time.
 * Some patterns take minutes on some text (`(a|a)*$`, or even `\w*\w*!` on a long line), and no
 * check of the pattern can rule that out, so patterns run only through a tester with a time limit.
 * The daemon sets one (see `server/pattern.ts`). Without one, patterns are not run here and the
 * match says which tiers were left unchecked, so the settings screen can ask the daemon.
 */
export type PatternTester = (pattern: string, text: string) => boolean | null;
let patternTester: PatternTester | null = null;

export function setPatternTester(tester: PatternTester | null): void {
  patternTester = tester;
}

const FENCED_CODE = /(^|\n)[ \t]*(```|~~~)[^\n]*\n[\s\S]*?(?:\n[ \t]*\2[ \t]*(?=\n|$)|$)/g;
const INLINE_CODE = /`[^`\n]*`/g;

/**
 * The part of a message that keywords and patterns read: the typed words, without fenced code
 * blocks or inline code, so a pasted log that says "format" or "debug" does not pick the tier.
 */
export function routingText(text: string): string {
  return text.replace(FENCED_CODE, "$1").replace(INLINE_CODE, " ");
}

/** How a tier was picked, as data: the reason text is for people. The keyword is spelled as in the settings. */
export interface ChosenBy {
  method: ChoiceMethod;
  keyword?: string;
}

type TierMatch = { reason: string; by: ChosenBy } | { unchecked: "slow" | "not run" } | null;

/** Why a tier matches `text`, or null when it does not. The default tier matches nothing itself. */
function tierMatch(values: RoutingValues, tier: Tier, text: string): TierMatch {
  if (tier.id === values.defaultTierId) return null;
  const keyword = tier.keywords.find((candidate) => matchesKeyword(text, candidate));
  if (keyword) return { reason: `matched “${keyword}”`, by: { method: "keyword", keyword } };
  if (!tier.pattern || isRiskyPattern(tier.pattern)) return null;
  if (!patternTester) return { unchecked: "not run" };
  const result = patternTester(tier.pattern, text.slice(0, PATTERN_TEXT_LIMIT));
  if (result === null) return { unchecked: "slow" };
  return result ? { reason: "matched its pattern", by: { method: "pattern" } } : null;
}

/** The reason a message that matched no tier's keywords or pattern goes to the default tier. */
export const NO_MATCH_REASON = "no keywords matched";

export interface TierChoice {
  tier: Tier;
  reason: string;
  by: ChosenBy;
  /** Later tiers that matched too, so the user can see a close call. */
  alsoMatched: Tier[];
  /** Tiers whose pattern ran out of time, which count as not matching. */
  slow: Tier[];
  /** Tiers whose pattern was not run because no tester is set; only the daemon can say. */
  unchecked: Tier[];
}

/** The first tier in display order whose keywords or pattern match; otherwise the default tier. */
export function matchTier(values: RoutingValues, text: string): TierChoice {
  const prose = routingText(text);
  const matched: Array<{ tier: Tier; reason: string; by: ChosenBy }> = [];
  const slow: Tier[] = [];
  const unchecked: Tier[] = [];
  for (const tier of values.tiers) {
    const result = tierMatch(values, tier, prose);
    if (!result) continue;
    if ("reason" in result) matched.push({ tier, reason: result.reason, by: result.by });
    else (result.unchecked === "slow" ? slow : unchecked).push(tier);
  }
  const [first, ...rest] = matched;
  if (first) return { ...first, alsoMatched: rest.map((item) => item.tier), slow, unchecked };
  return { tier: defaultTier(values), reason: NO_MATCH_REASON, by: { method: "default" }, alsoMatched: [], slow, unchecked };
}

/**
 * True when a classifier model, if one is on, should pick the tier: nothing matched, or several
 * tiers did, as in "fix the typo in the design doc", where the first match is only a guess.
 */
export function isUndecided(choice: Pick<TierChoice, "reason" | "alsoMatched">): boolean {
  return choice.reason === NO_MATCH_REASON || choice.alsoMatched.length > 0;
}

/** What a new chat does when the classifier has no answer, to end "classifier …, so …". */
export function undecidedFallback(choice: Pick<TierChoice, "tier" | "alsoMatched">): string {
  return choice.alsoMatched.length > 0 ? `it used the first match, ${choice.tier.name}` : "it used the default tier";
}

/** True when a tier's keywords or pattern match `text`. */
export function tierMatches(values: RoutingValues, tier: Tier, text: string): boolean {
  const result = tierMatch(values, tier, routingText(text));
  return result !== null && "reason" in result;
}

function candidateOf(entry: Entry, tier: Tier, options: PlanOptions): Candidate {
  return {
    target: targetOf(entry),
    provider: entry.provider,
    thinking: entry.thinking,
    tierId: tier.id,
    tierName: tier.name,
    entryId: entry.id,
    label: describeEntry(entry, options.providers),
  };
}

const enabledEntries = (tier: Tier) => tier.entries.filter((entry) => entry.enabled);

/**
 * Filters entries to the ones that can take this message and orders them. Entries over their
 * usage limit are skipped while another entry has room; when none has, they are tried with the
 * most room first.
 */
function rank(values: RoutingValues, tier: Tier, entries: ReadonlyArray<{ entry: Entry; tier: Tier }>, options: PlanOptions, reason: string): RoutePlan {
  const plan: RoutePlan = { tier, reason, candidates: [], skipped: [], notes: [] };
  const fine: Candidate[] = [];
  const over: Candidate[] = [];
  let blockedByImages = 0;
  for (const { entry, tier: owner } of entries) {
    const candidate = candidateOf(entry, owner, options);
    const problem = providerProblem(options.providers, entry.provider);
    if (problem) {
      plan.skipped.push({ label: candidate.label, reason: problem });
      continue;
    }
    if (options.hasImages && !entry.readsImages) {
      blockedByImages += 1;
      plan.skipped.push({ label: candidate.label, reason: "cannot read images" });
      continue;
    }
    candidate.quota = quotaState(options.usage, entry, thresholdOf(entry, values.quotaThreshold), options);
    if (isSpent(options.spent, entry.provider, modelIn(candidate.target, options.providers), options.usage)) candidate.quota = { ...candidate.quota, level: "over", spent: true };
    (candidate.quota.level === "over" ? over : fine).push(candidate);
  }
  if (fine.length > 0) {
    plan.candidates = troubledLast(byBalance(fine, entries, options), options, plan.notes);
    for (const candidate of over) {
      const { spent, peak } = candidate.quota!;
      plan.skipped.push({ label: candidate.label, reason: spent || !peak ? "ran out of quota" : `${peak.label} usage at ${Math.round(peak.usedPct)}%` });
    }
  } else if (over.length > 0) {
    // One that just refused a message has no room, whatever its reading says.
    const used = ({ quota }: Candidate) => (quota!.spent ? 1_000 : 0) + (quota!.peak?.usedPct ?? 100);
    plan.candidates = over.sort((a, b) => used(a) - used(b));
    plan.notes.push(
      over.length === 1
        ? `${plan.candidates[0]!.label} is over its usage limit, but it is the only model left.`
        : `Every model is over its usage limit, so Auto used the one with the most room.`,
    );
  } else if (blockedByImages > 0) {
    plan.error = `No model in ${tier.name} can read images. Turn on “Can read images” for one in Settings → Plugins → Auto router, remove the image, or use /reroute with a provider that reads images.`;
  }
  return plan;
}

/** Moves the models of providers with a recent outage behind the others, and says so when that changes the first one. */
function troubledLast(candidates: Candidate[], { troubled = [], providers }: PlanOptions, notes: string[]): Candidate[] {
  const isTroubled = (candidate: Candidate) => troubled.includes(candidate.provider);
  const [first] = candidates;
  const steady = candidates.filter((candidate) => !isTroubled(candidate));
  if (!first || !steady.length || steady.length === candidates.length) return candidates;
  if (isTroubled(first)) notes.push(`${providerLabel(providers, first.provider)} had an outage in the last 10 minutes, so its models go last.`);
  return [...steady, ...candidates.filter(isTroubled)];
}

/** How far back chats count towards a quota's turn. */
export const TURNS_FOR_MS = 7 * 24 * 60 * 60_000;

/** The model a target runs. A bare provider runs its default one. */
export const modelIn = (target: string, providers?: ProviderMap | null): string =>
  modelIdOf(target) || modelOf(providers?.get(providerOf(target)), "")?.id || "";

/** The quota a target draws on. */
export const quotaOf = (target: string, providers?: ProviderMap | null): string => quotaKey(providerOf(target), modelIn(target, providers));

/**
 * In a tier that balances quotas, the one with the most left per day until its reset comes first. A
 * quota with unknown usage goes ahead of them when it had less than an equal share of the last
 * week's chats, and last otherwise. A quota whose short window would be full within the hour at its
 * usual pace goes behind those that last. Models on one quota, and ties, keep list order. Runs of
 * candidates from other tiers keep their order.
 */
function byBalance(fine: Candidate[], entries: ReadonlyArray<{ entry: Entry; tier: Tier }>, options: PlanOptions): Candidate[] {
  const pickOf = new Map(entries.map(({ tier }) => [tier.id, tier.pick]));
  const out: Candidate[] = [];
  for (let start = 0; start < fine.length; ) {
    let end = start;
    while (end < fine.length && fine[end]!.tierId === fine[start]!.tierId) end += 1;
    const run = fine.slice(start, end);
    out.push(...(pickOf.get(run[0]!.tierId ?? "") === "balance" ? balance(run, options) : run));
    start = end;
  }
  return out;
}

function balance(run: Candidate[], { providers, usage, sentSince = () => 0, perHour = () => undefined, stayOn, now = Date.now() }: PlanOptions): Candidate[] {
  const quotas = new Map<string, Candidate[]>();
  /** Providers on one account share its quota, and so the chats it had. */
  const keysOf = ({ provider, target }: Candidate) => {
    const model = modelIn(target, providers);
    return sharingProviders(usage, provider, model).map((id) => quotaKey(id, model));
  };
  for (const candidate of run) {
    // A model with a limit of its own can have less room than the others on its quota.
    const model = modelIn(candidate.target, providers);
    const key = [...keysOf(candidate), limitsOf(usage, candidate.provider, model)].join("|");
    quotas.set(key, [...(quotas.get(key) ?? []), candidate]);
  }
  const judged = [...quotas.values()].map((candidates) => {
    const { provider, target } = candidates[0]!;
    const model = modelIn(target, providers);
    const keys = keysOf(candidates[0]!);
    const sent = (at: number) => keys.reduce((sum, key) => sum + sentSince(key, at), 0);
    return { candidates, chats: sent(now - TURNS_FOR_MS), standing: quotaStanding(usage, { provider, model }, { now, sentSince: sent }), soon: runsOutSoon(usage, { provider, model }, perHour, now) };
  });
  const share = judged.reduce((sum, { chats }) => sum + chats, 0) / judged.length;
  const known = judged.filter(({ standing }) => standing).sort((a, b) => b.standing!.perDay - a.standing!.perDay);
  const unknown = judged.filter(({ standing }) => !standing).sort((a, b) => a.chats - b.chats);
  const byRoom = [...unknown.filter(({ chats }) => chats < share), ...known, ...unknown.filter(({ chats }) => chats >= share)];
  // When none would last, the one with the most room is still the best there is.
  const order = [...byRoom.filter(({ soon }) => !soon), ...byRoom.filter(({ soon }) => soon)];
  const ranked = order.flatMap(({ candidates }) => candidates);
  const staying = stayOn ? ranked.filter((candidate) => candidate.provider === stayOn) : [];
  if (staying.length) return [...staying, ...ranked.filter((candidate) => candidate.provider !== stayOn)];
  if (order.length > 1) {
    const { standing } = order[0]!;
    const passed = byRoom[0] !== order[0] ? byRoom[0] : undefined;
    const because = passed?.soon ? `; ${providerLabel(providers, passed.candidates[0]!.provider)} (${passed.soon.label}) would run out in about ${Math.max(1, passed.soon.minutes)} min` : "";
    ranked[0] = { ...ranked[0]!, why: `${standing ? `balanced: ${standing.summary}` : "balanced: its turn, usage unknown"}${because}` };
  }
  return ranked;
}

/** Orders the entries of a tier already chosen by `matchTier`, here or on the daemon. */
export function planMatched(values: RoutingValues, matched: Omit<TierChoice, "unchecked" | "by">, options: PlanOptions): RoutePlan {
  const plan = planTier(values, matched.tier, matched.reason, options);
  if (matched.alsoMatched.length) {
    const names = matched.alsoMatched.map((tier) => tier.name).join(", ");
    plan.notes.unshift(`Also matched ${names}; /reroute ${matched.alsoMatched[0]!.name.toLowerCase()} moves the chat there.`);
  }
  if (matched.slow.length) {
    const names = matched.slow.map((tier) => tier.name).join(", ");
    plan.notes.push(`The pattern for ${names} took too long on this message, so it did not count. Simplify it in Settings → Plugins → Auto router.`);
  }
  return plan;
}

/** Orders one tier's entries. An empty tier falls through to the default tier. */
export function planTier(values: RoutingValues, tier: Tier, reason: string, options: PlanOptions): RoutePlan {
  const fallback = defaultTier(values);
  if (enabledEntries(tier).length === 0 && tier.id !== fallback.id) {
    const plan = rank(values, fallback, enabledEntries(fallback).map((entry) => ({ entry, tier: fallback })), options, reason);
    plan.notes.unshift(`${tier.name} has no models, so Auto used ${fallback.name}.`);
    return plan;
  }
  return rank(values, tier, enabledEntries(tier).map((entry) => ({ entry, tier })), options, reason);
}

/** The tier that builds approved plans: the chosen one, or the default tier. */
export function buildTier(values: RoutingValues): Tier {
  return findTier(values, values.buildTierId) ?? defaultTier(values);
}

/**
 * The first model in the build tier that can take over a plan from `provider`: the plan's session
 * goes on with it, so another provider cannot. Undefined when there is none.
 */
export function planBuild(values: RoutingValues, provider: string, options: PlanOptions): Candidate | undefined {
  const tier = buildTier(values);
  return planTier(values, tier, "plan approved", options).candidates.find(
    (candidate) => candidate.tierId === tier.id && candidate.provider === provider && candidate.quota?.level !== "over",
  );
}

/** The models that can build a plan from another maker's model, in a new session: the build tier's, in its own order. */
export function planBuildElsewhere(values: RoutingValues, planner: string, options: PlanOptions): Candidate[] {
  const made = makerOf(planner, options.providers);
  const tier = buildTier(values);
  if (!made) return [];
  return planTier(values, tier, "plan approved", options).candidates.filter((candidate) => {
    const maker = makerOf(candidate.target, options.providers);
    return candidate.tierId === tier.id && maker !== null && maker !== made && candidate.quota?.level !== "over";
  });
}

export interface ReviewPlan {
  tier: Tier;
  /** Models to try, best first. Empty when `problem` says why. */
  candidates: Candidate[];
  problem?: string;
}

/**
 * Who reviews work by `builder`: a model of the review tier by another maker, if possible one that
 * did not plan it either. Quota balance decides between equals, whatever the tier's own order.
 */
export function planReview(values: RoutingValues, work: { builder?: string; planner?: string; tierId?: string }, options: PlanOptions): ReviewPlan {
  const tier = findTier(values, values.reviewTierId) ?? findTier(values, work.tierId) ?? defaultTier(values);
  const built = work.builder ? makerOf(work.builder, options.providers) : null;
  if (work.builder && !built) return { tier, candidates: [], problem: `Auto cannot tell who made ${work.builder}, so it cannot pick an independent reviewer` };
  const planned = work.planner ? makerOf(work.planner, options.providers) : null;
  const isIndependent = (target: string) => {
    const maker = makerOf(target, options.providers);
    return maker !== null && maker !== built;
  };
  // Dropping the others first keeps their free quota from hiding that every independent one is over its limit.
  const entries = enabledEntries(tier).filter((entry) => isIndependent(targetOf(entry)));
  const reviewers: Tier = { ...tier, pick: "balance", entries };
  const independent = rank(values, reviewers, entries.map((entry) => ({ entry, tier: reviewers })), options, "review").candidates
    .map((candidate) => ({ candidate, maker: makerOf(candidate.target, options.providers) }));
  if (!independent.length) return { tier, candidates: [], problem: `${tier.name} has no model that can start from another maker${built ? ` than ${built}` : ""}` };
  const roomy = independent.filter(({ candidate }) => candidate.quota?.level !== "over");
  if (!roomy.length) return { tier, candidates: [], problem: `every other maker's model in ${tier.name} is over its usage limit` };
  const fresh = roomy.filter(({ maker }) => maker !== planned);
  return { tier, candidates: [...fresh, ...roomy.filter(({ maker }) => maker === planned)].map(({ candidate }) => candidate) };
}

/** Providers whose sessions can change model and keep the conversation. Each was tested live. */
export const KEEPS_CONVERSATION: ReadonlySet<string> = new Set(["claude", "codex"]);

export interface CurrentRoute {
  target: string;
  tierId?: string;
  entryId?: string;
}

/**
 * `/reroute` with no target: the entries after the current one in its tier, then the rest of that
 * tier, then the default tier. The current target is tried last, so the chat moves when it can.
 */
export function planNext(values: RoutingValues, current: CurrentRoute, options: PlanOptions): RoutePlan {
  const tier = findTier(values, current.tierId) ?? defaultTier(values);
  const own = enabledEntries(tier);
  const at = own.findIndex((entry) => entry.id === current.entryId || targetOf(entry) === current.target);
  // A balanced tier is ordered by usage, not position; moving the current model last is enough.
  const rotated = at === -1 || tier.pick === "balance" ? own : [...own.slice(at + 1), ...own.slice(0, at + 1)];
  const fallback = defaultTier(values);
  const ordered = [
    ...rotated.map((entry) => ({ entry, tier })),
    ...(fallback.id === tier.id ? [] : enabledEntries(fallback).map((entry) => ({ entry, tier: fallback }))),
  ];
  // The same target may appear in both tiers with different limits; each entry is judged on its own.
  const plan = rank(values, tier, ordered, options, "chosen with /reroute");
  return moveCurrentLast(plan, current.target);
}

/** `/reroute <tier>`: that tier's entries, away from the current target when another can start. */
export function planReroute(values: RoutingValues, tier: Tier, current: CurrentRoute | undefined, options: PlanOptions): RoutePlan {
  const plan = planTier(values, tier, "chosen with /reroute", options);
  return current ? moveCurrentLast(plan, current.target) : plan;
}

/**
 * Puts the current target last. When it is the only model that could take the chat, `/reroute`
 * would restart it on the same model and lose its context for nothing, so the plan says so instead.
 */
function moveCurrentLast(plan: RoutePlan, target: string): RoutePlan {
  const rest = plan.candidates.filter((candidate) => candidate.target !== target);
  if (rest.length === plan.candidates.length) return plan;
  if (rest.length === 0) {
    const where = plan.tier ? `${plan.tier.name} has no other model that can start now` : "No other model can start now";
    const skipped = plan.skipped.length ? ` (skipped ${plan.skipped.map((item) => `${item.label}: ${item.reason}`).join("; ")})` : "";
    return { ...plan, candidates: [], error: `This chat already runs on ${target}. ${where}${skipped}. Add a model to the tier, or name one: /reroute provider/model.` };
  }
  return { ...plan, candidates: [...rest, ...plan.candidates.filter((candidate) => candidate.target === target)] };
}

/** `/reroute provider/model`: exactly that target. */
export function planExplicit(target: string, options: PlanOptions): RoutePlan {
  const provider = providerOf(target);
  const plan: RoutePlan = { reason: "chosen with /reroute", candidates: [], skipped: [], notes: [] };
  const problem = providerProblem(options.providers, provider);
  if (problem) plan.error = `${target} cannot start: ${problem}.`;
  else plan.candidates.push({ target, provider, thinking: "", label: target, quota: quotaState(options.usage, { provider, model: modelIdOf(target) }, 100, options) });
  return plan;
}

export interface RerouteRequest {
  tier?: Tier;
  target?: string;
  instructions: string;
  /** A first word that looks like a tier or `provider/model` but names neither, so it was read as instructions. */
  unrecognized?: string;
}

/**
 * Parses `/reroute [tier | provider/model] [instructions]`. A tier name matches case-insensitively
 * and may contain spaces; a target must name a known provider. Anything else is instructions.
 */
export function parseReroute(args: string, values: RoutingValues, knownProviders: ReadonlySet<string>): RerouteRequest {
  const trimmed = args.trim();
  const lower = trimmed.toLowerCase();
  const tiers = [...values.tiers].sort((a, b) => b.name.length - a.name.length);
  for (const tier of tiers) {
    const name = tier.name.toLowerCase();
    if (lower.startsWith(name) && (lower.length === name.length || /\s/.test(lower[name.length]!))) {
      return { tier, instructions: trimmed.slice(name.length).trim() };
    }
  }
  const first = trimmed.split(/\s/, 1)[0] ?? "";
  if (first && TARGET_PATTERN.test(first) && knownProviders.has(providerOf(first)) && providerOf(first) !== AUTO_PROVIDER_ID) {
    return { target: first, instructions: trimmed.slice(first.length).trim() };
  }
  // `complx` alone or `gemini/pro` is most likely a mistyped tier or target, not instructions.
  const looksLikeName = first.includes("/") ? TARGET_PATTERN.test(first) : trimmed === first && first.length > 0 && first.length <= 30;
  return { instructions: trimmed, ...(looksLikeName ? { unrecognized: first } : {}) };
}

/** True when no tier has a model turned on. */
export function isUnconfigured(values: RoutingValues): boolean {
  return values.tiers.every((tier) => enabledEntries(tier).length === 0);
}

export const FIRST_RUN_REASON = "Auto has no models yet, so it used the first available provider";
/** Added to the reason when the tiers' models are Auto's suggestions. */
export const SUGGESTED_REASON = "a suggested model, as this tier has none set up";

/**
 * Candidates for a host where Auto has no models: every enabled provider that is not known to be
 * unavailable, in the order the host lists them, so a fresh install answers its first message.
 * A fresh daemon reports providers as `loading` until their catalogue is probed; one that cannot
 * start fails at creation and Auto moves on.
 */
export function firstRunCandidates(
  entries: ReadonlyArray<{ provider: string; enabled?: boolean; status?: string }>,
): Candidate[] {
  return entries
    .filter((entry) => entry.provider !== AUTO_PROVIDER_ID && entry.enabled !== false && entry.status !== "unavailable" && entry.status !== "error")
    .map((entry) => ({ target: entry.provider, provider: entry.provider, thinking: "", label: entry.provider }));
}

/** `Auto → Complex · claude/opus (thinking: high) · matched “review”. Skipped …` */
export function routeNote(plan: Pick<RoutePlan, "tier" | "reason" | "skipped" | "notes">, chosen: Candidate, extraSkipped: RoutePlan["skipped"] = []): string {
  const parts = `Auto → ${[chosen.tierName ?? plan.tier?.name, chosen.label, plan.reason, chosen.why].filter(Boolean).join(" · ")}`;
  const skipped = [...plan.skipped, ...extraSkipped];
  const tail = [
    ...plan.notes,
    ...(skipped.length ? [`Skipped ${skipped.map((item) => `${item.label} (${item.reason})`).join(", ")}.`] : []),
  ];
  return `${parts}.${tail.length ? ` ${tail.join(" ")}` : ""}`;
}
