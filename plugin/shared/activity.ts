/** What the Activity tab shows, worked out from the routing log. */
import { z } from "zod";
import { modelIdOf, quotaKey } from "./catalog";
import type { RoutingValues } from "./settings";

export const ACTIVITY_DAYS = 30;
/** A user's move after more messages than this on Auto's choice means the work grew, not that Auto chose wrongly. */
export const CORRECTION_MESSAGES = 3;
const RECENT_CORRECTIONS = 10;

const METHODS = ["keyword", "pattern", "classifier", "default"] as const;
/** How Auto picked a tier. */
export type ChoiceMethod = (typeof METHODS)[number];

const FAILURES = ["timeout", "quota", "error", "no-reply", "bad-reply", "unavailable"] as const;
/** Why the classifier gave no usable answer. */
export type ClassifyFailure = (typeof FAILURES)[number];

const MoveSchema = z.object({
  tier: z.string(),
  tierId: z.string(),
  method: z.enum(METHODS),
  keyword: z.string().optional(),
  messages: z.number(),
  direction: z.enum(["up", "down"]).optional(),
});
/** The user's first move to another tier after Auto's choice, and the choice it left. */
export type TierMove = z.infer<typeof MoveSchema>;

/** The parts of the log Activity reads. Fields that 1.3 did not write are optional. */
const EntrySchema = z.discriminatedUnion("type", [
  z.object({
    type: z.literal("classify"),
    at: z.string(),
    outcome: z.enum(["answered", "stay", "failed", "not-ready", "paused", "slow"]),
    failure: z.enum(FAILURES).optional(),
    ms: z.number().optional(),
  }),
  z.object({
    type: z.literal("route"),
    at: z.string(),
    chat: z.string().optional(),
    cause: z.string(),
    from: z.string().optional(),
    to: z.string().optional(),
    tier: z.string().optional(),
    tierId: z.string().optional(),
    chosenBy: z.enum(["auto", "user"]).optional(),
    method: z.enum(METHODS).optional(),
    move: MoveSchema.optional(),
  }),
  z.object({
    type: z.literal("turn"),
    at: z.string(),
    tier: z.string().optional(),
    tierId: z.string().optional(),
    outcome: z.enum(["completed", "failed", "stopped", "interrupted"]),
    ms: z.number().optional(),
  }),
  z.object({ type: z.literal("choice"), at: z.string(), about: z.string(), choice: z.string() }),
  z.object({ type: z.literal("quota"), at: z.string() }),
  z.object({ type: z.enum(["outage", "outage-retry"]), at: z.string(), model: z.string() }),
  z.object({ type: z.literal("review"), at: z.string(), outcome: z.enum(["findings", "clean", "unclear", "failed", "skipped"]), maker: z.string().optional(), model: z.string().optional(), ms: z.number().optional() }),
  z.object({ type: z.literal("review-answer"), at: z.string(), maker: z.string(), choice: z.enum(["sent", "dismissed"]) }),
  z.object({ type: z.literal("left"), at: z.string(), chat: z.string(), to: z.string() }),
  z.object({ type: z.literal("usage"), at: z.string(), quota: z.string(), window: z.string(), rose: z.number(), ms: z.number() }),
]);
export type LogEntry = z.infer<typeof EntrySchema>;

/** One chat or review that began to use a quota. */
export interface Arrival {
  quota: string;
  at: number;
}
const quotaOfTarget = (target: string) => quotaKey(target.split("/", 1)[0]!, modelIdOf(target));

/** The quota a chat's move newly draws on. None for a move within one quota, such as a thinking change. */
export function arrivalOf({ from, to }: { from?: string; to?: string }): string | null {
  if (!to) return null;
  const quota = quotaOfTarget(to);
  return from && quotaOfTarget(from) === quota ? null : quota;
}

/** What the log says began to use each quota, for balancing. */
export function arrivals(log: readonly LogEntry[], since: number): Arrival[] {
  return log.flatMap((entry) => {
    const at = Date.parse(entry.at);
    const quota = at < since ? null : entry.type === "route" ? arrivalOf(entry) : entry.type === "review" && entry.model ? arrivalOf({ to: entry.model }) : null;
    return quota ? [{ quota, at }] : [];
  });
}

/** What the log says about how fast quotas fill, for balancing. */
export function rises(log: readonly LogEntry[], since: number): Array<{ quota: string; window: string; rose: number; ms: number; at: number }> {
  return log.flatMap((entry) => {
    const at = Date.parse(entry.at);
    return entry.type === "usage" && at >= since ? [{ quota: entry.quota, window: entry.window, rose: entry.rose, ms: entry.ms, at }] : [];
  });
}

/** Chats that Auto was routing when the log ends. */
export function chatsOnAuto(log: readonly LogEntry[]): Set<string> {
  const chats = new Set<string>();
  for (const entry of log) {
    if (entry.type === "route" && entry.chat) chats.add(entry.chat);
    else if (entry.type === "left") chats.delete(entry.chat);
  }
  return chats;
}

/** Reads the log's lines, leaving out any that are damaged or of a kind this version does not know. */
export function parseLog(text: string): LogEntry[] {
  return text.split("\n").flatMap((line) => {
    if (!line.trim()) return [];
    try {
      const parsed = EntrySchema.safeParse(JSON.parse(line));
      return parsed.success && Number.isFinite(Date.parse(parsed.data.at)) ? [parsed.data] : [];
    } catch {
      return [];
    }
  });
}

const count = z.number();
export const ActivitySchema = z.object({
  /** Nothing is on record at all, not even from before the period. */
  empty: z.boolean(),
  /** When the data starts, if that is less than the whole period ago. */
  since: z.string().nullable(),
  tiers: z.array(
    z.object({
      key: z.string(),
      name: z.string(),
      removed: z.boolean(),
      chosen: count,
      up: count,
      down: count,
      grew: count,
      failed: count,
      stopped: count,
      /** Cut off by a restart or reload, or by closing the chat. */
      interrupted: count,
      typicalMs: z.number().nullable(),
    }),
  ),
  methods: z.array(z.object({ method: z.enum([...METHODS, "unrecorded"]), chosen: count, up: count, down: count })),
  /** Chats that began to use each quota, most first. */
  quotas: z.array(z.object({ quota: z.string(), chats: count })),
  /** Overloads and server errors by provider, and what came next. Stopped means that nothing did. */
  outages: z.array(z.object({ provider: z.string(), total: count, moved: count, retried: count, stopped: count })),
  /** Times Auto made a chat's model think harder. */
  thinkingRaised: count,
  /** Approved plans that a build tier's model took over. */
  builds: count,
  /** Reviews by the maker of the reviewing model. */
  reviews: z.array(z.object({ maker: z.string(), findings: count, clean: count, unclear: count, failed: count, sent: count, dismissed: count, typicalMs: z.number().nullable() })),
  /** Chats the user moved from Auto to another provider, and how many came back. */
  left: z.array(z.object({ provider: z.string(), chats: count, returned: count })),
  /** Reviews that did not start, such as when no other maker's model had room. */
  reviewsSkipped: count,
  classifier: z.object({ on: z.boolean(), answered: count, failed: count, skipped: count, typicalMs: z.number().nullable(), accepted: count, declined: count, easierAccepted: count, easierDeclined: count, failures: z.array(z.object({ failure: z.enum(FAILURES), times: count })) }),
  corrections: z.array(
    z.object({ at: z.string(), from: z.string(), to: z.string(), direction: z.enum(["up", "down"]), method: z.enum(METHODS), keyword: z.string().optional() }),
  ),
});
export type Activity = z.infer<typeof ActivitySchema>;
type TierActivity = Activity["tiers"][number];

function median(values: number[]): number | null {
  if (!values.length) return null;
  const sorted = [...values].sort((a, b) => a - b);
  const middle = Math.floor(sorted.length / 2);
  return Math.round(sorted.length % 2 ? sorted[middle]! : (sorted[middle - 1]! + sorted[middle]!) / 2);
}

/** Counts the last 30 days. Tiers keep their current order and names; removed ones follow. */
export function summarize(log: readonly LogEntry[], values: Pick<RoutingValues, "tiers" | "classifier">, now = Date.now()): Activity {
  const start = now - ACTIVITY_DAYS * 24 * 3_600_000;
  const entries = log.filter((entry) => Date.parse(entry.at) >= start).sort((a, b) => Date.parse(a.at) - Date.parse(b.at));

  const row = (key: string, name: string, removed: boolean): TierActivity & { times: number[] } =>
    ({ key, name, removed, chosen: 0, up: 0, down: 0, grew: 0, failed: 0, stopped: 0, interrupted: 0, typicalMs: null, times: [] });
  const tiers = new Map(values.tiers.map((tier) => [tier.id, row(tier.id, tier.name, false)]));
  // The last name each ID had, and the last ID each name had, from every entry that says both. A
  // move also names the tier it left, but by its name when Auto chose it, which can be an older one.
  const lastName = new Map<string, string>();
  const lastId = new Map<string, string>();
  for (const entry of entries) {
    if ((entry.type !== "route" && entry.type !== "turn") || !entry.tierId || !entry.tier) continue;
    lastName.set(entry.tierId, entry.tier);
    lastId.set(entry.tier, entry.tierId);
  }
  for (const tier of values.tiers) lastId.set(tier.name, tier.id);
  /** Entries from before 1.4 name a tier without its ID. */
  const tierOf = (id: string | undefined, name: string) => {
    const key = id ?? lastId.get(name) ?? `name:${name}`;
    const known = tiers.get(key) ?? row(key, lastName.get(key) ?? name, true);
    tiers.set(key, known);
    return known;
  };
  const methods = new Map(([...METHODS, "unrecorded"] as const).map((method) => [method, { method, chosen: 0, up: 0, down: 0 }]));
  const classifier: Activity["classifier"] = { on: values.classifier.mode === "model", answered: 0, failed: 0, skipped: 0, typicalMs: null, accepted: 0, declined: 0, easierAccepted: 0, easierDeclined: 0, failures: [] };
  const failures = new Map<ClassifyFailure, number>();
  const left = new Map<string, Activity["left"][number]>();
  /** Where each chat that left Auto went, until it comes back. */
  const away = new Map<string, Activity["left"][number]>();
  const answerTimes: number[] = [];
  let builds = 0;
  let thinkingRaised = 0;
  const outages = new Map<string, Omit<Activity["outages"][number], "provider" | "stopped">>();
  const outagesOf = (model: string) => {
    const provider = model.split("/", 1)[0]!;
    const known = outages.get(provider) ?? { total: 0, moved: 0, retried: 0 };
    outages.set(provider, known);
    return known;
  };
  let reviewsSkipped = 0;
  const quotas = new Map<string, number>();
  const reviews = new Map<string, Activity["reviews"][number] & { times: number[] }>();
  const reviewer = (maker: string) => {
    const known = reviews.get(maker) ?? { maker, findings: 0, clean: 0, unclear: 0, failed: 0, sent: 0, dismissed: 0, typicalMs: null, times: [] };
    reviews.set(maker, known);
    return known;
  };
  const corrections: Array<{ at: string; from: TierActivity; to: TierActivity; direction: "up" | "down"; method: ChoiceMethod; keyword?: string }> = [];

  for (const entry of entries) {
    if (entry.type === "left") {
      const item = left.get(entry.to) ?? { provider: entry.to, chats: 0, returned: 0 };
      item.chats += 1;
      left.set(entry.to, item);
      away.set(entry.chat, item);
    } else if (entry.type === "route") {
      const from = entry.chat ? away.get(entry.chat) : undefined;
      if (from) {
        from.returned += 1;
        away.delete(entry.chat!);
      }
      if (entry.cause === "build") builds += 1;
      if (entry.cause === "more-thinking") thinkingRaised += 1;
      if (entry.cause === "outage" && entry.from) outagesOf(entry.from).moved += 1;
      const quota = arrivalOf(entry);
      if (quota) quotas.set(quota, (quotas.get(quota) ?? 0) + 1);
      // 1.3 did not say who chose; only these two causes were always Auto.
      const before14 = !entry.tierId && (entry.cause === "first-message" || entry.cause === "new-task");
      if (entry.tier && (entry.chosenBy === "auto" || before14)) {
        tierOf(entry.tierId, entry.tier).chosen += 1;
        methods.get(entry.method ?? "unrecorded")!.chosen += 1;
      }
      const { move } = entry;
      if (!move?.direction || !entry.tier) continue;
      const before = tierOf(move.tierId, move.tier);
      if (move.messages <= CORRECTION_MESSAGES) {
        before[move.direction] += 1;
        methods.get(move.method)![move.direction] += 1;
        corrections.push({ at: entry.at, from: before, to: tierOf(entry.tierId, entry.tier), direction: move.direction, method: move.method, ...(move.keyword ? { keyword: move.keyword } : {}) });
      } else if (move.direction === "up") before.grew += 1;
    } else if (entry.type === "turn") {
      if (!entry.tier) continue;
      const tier = tierOf(entry.tierId, entry.tier);
      if (entry.outcome !== "completed") tier[entry.outcome] += 1;
      else if (entry.ms !== undefined) tier.times.push(entry.ms);
    } else if (entry.type === "classify") {
      if (entry.outcome === "answered" || entry.outcome === "stay") {
        classifier.answered += 1;
        if (entry.ms !== undefined) answerTimes.push(entry.ms);
      } else if (entry.outcome === "failed") {
        classifier.failed += 1;
        if (entry.failure) failures.set(entry.failure, (failures.get(entry.failure) ?? 0) + 1);
      } else classifier.skipped += 1;
    } else if (entry.type === "review") {
      if (entry.outcome === "skipped" || !entry.maker) {
        reviewsSkipped += 1;
        continue;
      }
      const row = reviewer(entry.maker);
      row[entry.outcome] += 1;
      if (entry.outcome !== "failed" && entry.ms !== undefined) row.times.push(entry.ms);
    } else if (entry.type === "outage") {
      outagesOf(entry.model).total += 1;
    } else if (entry.type === "outage-retry") {
      outagesOf(entry.model).retried += 1;
    } else if (entry.type === "review-answer") {
      reviewer(entry.maker)[entry.choice] += 1;
    } else if (entry.type === "choice" && entry.about === "harder-tier") {
      if (entry.choice === "switch") classifier.accepted += 1;
      else if (entry.choice === "keep") classifier.declined += 1;
    } else if (entry.type === "choice" && entry.about === "easier-tier") {
      if (entry.choice === "switch") classifier.easierAccepted += 1;
      else if (entry.choice === "keep") classifier.easierDeclined += 1;
    }
  }
  classifier.typicalMs = median(answerTimes);
  classifier.failures = [...failures].map(([failure, times]) => ({ failure, times })).sort((a, b) => b.times - a.times);
  const reachesBack = log.some((entry) => Date.parse(entry.at) < start);
  return {
    empty: !log.some((entry) => entry.type !== "usage"),
    since: reachesBack ? null : (entries[0]?.at ?? null),
    tiers: [...tiers.values()].map(({ times, ...tier }) => ({ ...tier, typicalMs: median(times) })),
    methods: [...methods.values()].filter((item) => item.method !== "unrecorded" || item.chosen > 0),
    quotas: [...quotas].map(([quota, chats]) => ({ quota, chats })).sort((a, b) => b.chats - a.chats),
    // A move or retry at the start of the period can answer an outage from before it.
    outages: [...outages].filter(([, item]) => item.total > 0)
      .map(([provider, item]) => ({ provider, ...item, stopped: Math.max(0, item.total - item.moved - item.retried) }))
      .sort((a, b) => b.total - a.total),
    thinkingRaised,
    builds,
    reviews: [...reviews.values()].map(({ times, ...item }) => ({ ...item, typicalMs: median(times) })),
    left: [...left.values()].sort((a, b) => b.chats - a.chats),
    reviewsSkipped,
    classifier,
    corrections: corrections.slice(-RECENT_CORRECTIONS).reverse().map(({ from, to, ...rest }) => ({ ...rest, from: from.name, to: to.name })),
  };
}
