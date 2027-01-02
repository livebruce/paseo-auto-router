import { defineSettings } from "@getpaseo/plugin";
import { z } from "zod";

export const AUTO_PROVIDER_ID = "auto-router";
export const MAX_TIERS = 5;
export const MAX_ENTRIES = 10;

const PROVIDER_ID = /^[a-z][a-z0-9._-]*$/;
/** `provider` or `provider/model`, the same form `paseo run --provider` accepts. */
export const TARGET_PATTERN = /^[a-z][a-z0-9._-]*(\/\S+)?$/;

export function isValidPattern(pattern: string): boolean {
  try {
    new RegExp(pattern, "i");
    return true;
  } catch {
    return false;
  }
}

/**
 * True for a pattern with a repeat inside a repeated group, such as `(a+)+` or `(\w*,)*x`. Those
 * can take exponential time on some text and would stall the daemon, so Auto does not run them.
 */
export function isRiskyPattern(pattern: string): boolean {
  // Strip escapes and character classes, then look for a quantified group whose body repeats.
  const plain = pattern.replace(/\\./g, "x").replace(/\[(?:[^\]\\]|\\.)*\]/g, "x");
  const stack: boolean[] = [];
  for (let index = 0; index < plain.length; index++) {
    const char = plain[index]!;
    if (char === "(") stack.push(false);
    else if (char === ")") {
      const repeats = stack.pop() ?? false;
      const next = plain[index + 1];
      const quantified = next === "+" || next === "*" || next === "{";
      if (repeats && quantified) return true;
      if (repeats && stack.length) stack[stack.length - 1] = true;
      if (quantified && stack.length) stack[stack.length - 1] = true;
    } else if ((char === "+" || char === "*" || char === "{") && stack.length) stack[stack.length - 1] = true;
  }
  return false;
}

export const EntrySchema = z.object({
  id: z.string().min(1),
  provider: z
    .string()
    .regex(PROVIDER_ID, "Choose a provider")
    .refine((value) => value !== AUTO_PROVIDER_ID, "Auto cannot route to itself"),
  /** Empty means the provider's default model. */
  model: z.string().default(""),
  /**
   * Empty means Auto's default: Medium, or the nearest level the model has, unless the chat's
   * Thinking control names a level.
   */
  thinking: z.string().default(""),
  readsImages: z.boolean().default(true),
  enabled: z.boolean().default(true),
  /** Overrides the global quota threshold for this entry; null uses the global one. */
  quotaThreshold: z.number().int().min(1).max(100).nullable().default(null),
});

export const TierSchema = z.object({
  id: z.string().min(1),
  name: z.string().trim().min(1, "Name the tier").max(30, "Use 30 characters or fewer"),
  /** Whole words or phrases, matched case-insensitively. */
  keywords: z.array(z.string().trim().min(1)).max(40, "Use 40 keywords or fewer").default([]),
  /** Optional case-insensitive regular expression, checked after the keywords. */
  pattern: z.string().default("").refine((value) => value === "" || isValidPattern(value), "Enter a valid regular expression"),
  entries: z.array(EntrySchema).max(MAX_ENTRIES, `A tier holds at most ${MAX_ENTRIES} models`).default([]),
  /**
   * How a new chat picks among the tier's models: the first that can start, or the one whose quota
   * has the most left per day until it resets. Either way the rest are fallbacks. Tiers saved
   * without it keep their order.
   */
  pick: z.enum(["order", "balance"]).default("order"),
  /** What the tier is for, in plain words. Only the classifier model reads it. Empty uses the built-in text for Simple, Medium and Complex. */
  description: z.string().trim().max(300, "Use 300 characters or fewer").default(""),
  /** How hard the tier's work is, for routing Codex and Muse subagents. Auto reads it from the tier's name. */
  level: z.enum(["auto", "simple", "medium", "complex"]).default("auto"),
});

/** Used when a Simple, Medium or Complex tier has no description of its own. */
export const DEFAULT_DESCRIPTIONS: Readonly<Record<string, string>> = {
  simple: "Small, well-defined changes: typos, renames, formatting, one-line fixes, quick questions.",
  medium: "Ordinary coding work: a feature or fix in a few files, writing tests, explaining code.",
  complex: "Design, architecture, multi-file refactors, hard debugging, reviews and planning.",
};

export const ClassifierSchema = z.object({
  /** Keywords: tiers' keywords and patterns only. Model: a model you choose judges first messages that match no keywords, or those of several tiers. */
  mode: z.enum(["keywords", "model"]).default("keywords"),
  provider: z.string().default(""),
  /** Empty means the provider's default model. */
  model: z.string().default(""),
});
export type Classifier = z.infer<typeof ClassifierSchema>;

export type TierPick = Tier["pick"];

/**
 * Tiers match in this order, so Complex comes first: "refactor this and fix the typo" is complex
 * work, not a typo fix.
 */
export const DEFAULT_TIERS: Tier[] = [
  {
    id: "complex",
    name: "Complex",
    keywords: ["plan", "review", "architecture", "design", "refactor", "investigate", "debug", "planning", "reviewing", "refactoring", "investigating", "debugging"],
    pattern: "",
    entries: [],
    pick: "balance",
    description: "",
    level: "auto",
  },
  { id: "medium", name: "Medium", keywords: [], pattern: "", entries: [], pick: "balance", description: "", level: "auto" },
  { id: "simple", name: "Simple", keywords: ["typo", "typos", "rename", "format", "lint", "quick fix", "renaming", "formatting"], pattern: "", entries: [], pick: "balance", description: "", level: "auto" },
];

export const RoutingValuesSchema = z
  .object({
    tiers: z.array(TierSchema).min(1).max(MAX_TIERS, `Use at most ${MAX_TIERS} tiers`).default(DEFAULT_TIERS),
    /** The tier for chats that match no keywords. */
    defaultTierId: z.string().default("medium"),
    /** Skip an entry when any of its provider's usage windows is above this percentage. */
    quotaThreshold: z.number().int().min(1).max(100).default(90),
    /**
     * Whether Auto may move a chat when its model is over its usage limit, ran out of quota or its
     * provider failed. Documents saved before 1.8 lack it; read it with `recoveryOf`.
     */
    recovery: z.enum(["off", "ask", "auto"]).optional(),
    /** This and the next two are what 1.7 reads instead of `recovery`, and are kept in step with it. */
    askOnQuota: z.boolean().default(false),
    resumeOnQuota: z.boolean().default(false),
    onOutage: z.enum(["off", "ask", "auto"]).default("ask"),
    /** Think harder, or move a chat to a harder tier, when the classifier is clearly sure a message needs it. */
    escalate: z.enum(["off", "ask", "auto"]).default("off"),
    /** Move the chat to the build tier when a plan is approved. */
    afterPlan: z.enum(["off", "ask", "auto"]).default("off"),
    /** Empty means the default tier, also when the chosen tier is removed. */
    buildTierId: z.string().default(""),
    /** Who builds: a model of the planner's provider, in the same session, or another maker's in a new one. */
    builder: z.enum(["same", "different"]).default("same"),
    /** Have another maker's model review what an approved plan's build changed. */
    review: z.enum(["off", "ask", "auto"]).default("off"),
    /** Empty means the tier that planned, also when the chosen tier is removed. */
    reviewTierId: z.string().default(""),
    /** Hours before asking the classifier about a follow-up; zero disables the check. */
    idleRouteHours: z.number().int().min(0).max(168).default(0),
    /** Largest handoff summary sent to a replacement delegate. */
    handoffBudgetChars: z.number().int().min(2_000).max(100_000).default(24_000),
    setupBannerDismissed: z.boolean().default(false),
    balanceTipDismissed: z.boolean().default(false),
    classifier: ClassifierSchema.default({ mode: "keywords", provider: "", model: "" }),
    /** Tell Claude, Codex and Muse delegates to pick a subagent model by subtask, capped at the chat's model. */
    routeSubagents: z.boolean().default(true),
  })
  .superRefine((values, context) => {
    if (!values.tiers.some((tier) => tier.id === values.defaultTierId)) {
      context.addIssue({ code: "custom", path: ["defaultTierId"], message: "Choose a default tier" });
    }
    const names = values.tiers.map((tier) => tier.name.toLowerCase());
    names.forEach((name, index) => {
      if (names.indexOf(name) !== index) {
        context.addIssue({ code: "custom", path: ["tiers", index, "name"], message: "Another tier has this name" });
      }
    });
    const ids = values.tiers.flatMap((tier) => [tier.id, ...tier.entries.map((entry) => entry.id)]);
    if (new Set(ids).size !== ids.length) context.addIssue({ code: "custom", path: ["tiers"], message: "Duplicate IDs" });
    if (values.classifier.mode === "model" && !PROVIDER_ID.test(values.classifier.provider)) {
      context.addIssue({ code: "custom", path: ["classifier", "provider"], message: "Choose the classifier's provider" });
    }
  });

const FIELD_NAMES: Readonly<Record<string, string>> = {
  name: "Name", keywords: "Keywords", pattern: "Regular expression", description: "Description", entries: "Models",
  handoffBudgetChars: "Handoff size", defaultTierId: "Default tier", classifier: "Classifier model",
};

export interface FieldProblem {
  /** As in `tiers.1.name`. */
  path: string;
  /** The tier it is in, if any, and the field's name on the screen. */
  tierId?: string;
  field: string;
  message: string;
}

/**
 * What can be saved of settings with a wrong field in them: everything else, with each wrong field as
 * it was `saved`. Null when that is not enough.
 */
export function savable(values: RoutingValues, saved: RoutingValues): { values: RoutingValues | null; problems: FieldProblem[] } {
  const parsed = RoutingValuesSchema.safeParse(values);
  if (parsed.success) return { values: parsed.data, problems: [] };
  const problems = new Map<string, FieldProblem>();
  const next = { ...values, tiers: values.tiers.map((tier) => ({ ...tier })) } as RoutingValues & Record<string, unknown>;
  for (const { path, message } of parsed.error.issues) {
    const [top, index, key] = path;
    const tier = top === "tiers" && typeof index === "number" ? values.tiers[index] : undefined;
    const field = String(tier && key !== undefined ? key : top);
    const id = tier ? `tiers.${String(index)}.${field}` : field;
    if (!problems.has(id)) problems.set(id, { path: id, ...(tier ? { tierId: tier.id } : {}), field: FIELD_NAMES[field] ?? field, message });
    if (tier) {
      const before = saved.tiers.find((item) => item.id === tier.id) as Record<string, unknown> | undefined;
      if (before) (next.tiers[index as number] as Record<string, unknown>)[field] = before[field];
    } else (next as Record<string, unknown>)[field] = (saved as Record<string, unknown>)[field];
  }
  const fixed = RoutingValuesSchema.safeParse(next);
  return { values: fixed.success ? fixed.data : null, problems: [...problems.values()] };
}

export type Recovery = NonNullable<z.infer<typeof RoutingValuesSchema>["recovery"]>;

/** The recovery choice, worked out from 1.7's three settings when the document predates it. */
export function recoveryOf(values: Pick<RoutingValues, "recovery" | "askOnQuota" | "resumeOnQuota" | "onOutage">): Recovery {
  if (values.recovery) return values.recovery;
  if (values.resumeOnQuota || values.onOutage === "auto") return "auto";
  return !values.askOnQuota && values.onOutage === "off" ? "off" : "ask";
}

/** A recovery choice, with 1.7's settings to match, so that rolling back keeps it. */
export function withRecovery(recovery: Recovery) {
  return { recovery, askOnQuota: recovery !== "off", resumeOnQuota: recovery === "auto", onOutage: recovery };
}

export type Entry = z.infer<typeof EntrySchema>;
export type Tier = z.infer<typeof TierSchema>;
export type RoutingValues = z.infer<typeof RoutingValuesSchema>;

const V1Schema = z.object({
  rules: z.array(z.object({ id: z.string(), label: z.string(), pattern: z.string(), target: z.string() })).default([]),
  defaultTarget: z.string().default(""),
  fallbacks: z.array(z.string()).default([]),
  textOnlyTargets: z.array(z.string()).default([]),
  handoffBudgetChars: z.number().default(24_000),
});

function slug(text: string, taken: Set<string>): string {
  const base = text.toLowerCase().replace(/[^a-z0-9]+/g, "-").replace(/^-|-$/g, "") || "tier";
  let id = base;
  for (let index = 2; taken.has(id); index++) id = `${base}-${index}`;
  taken.add(id);
  return id;
}

/**
 * Converts v0.1 settings (regex rules, a default, fallbacks) into tiers. Rules sharing a target
 * become one tier whose regex joins theirs. A rule tier keeps v0.1's order of attempts: its own
 * target, then the default, then the fallbacks. The default and fallbacks become the default tier.
 */
export function migrateV1(input: unknown): RoutingValues {
  const parsed = V1Schema.safeParse(input ?? {});
  // Unreadable v0.1 settings start over rather than leave every chat failing.
  if (!parsed.success) return RoutingValuesSchema.parse({});
  const old = parsed.data;
  const textOnly = new Set(old.textOnlyTargets);
  const taken = new Set<string>();
  const usable = (target: string) => TARGET_PATTERN.test(target) && !target.startsWith(`${AUTO_PROVIDER_ID}/`) && target !== AUTO_PROVIDER_ID;
  const names = new Set<string>(["default"]);
  /** A tier name the schema accepts and no other tier has. */
  const nameFor = (wanted: string, fallback: string) => {
    const base = (wanted.trim() || fallback).slice(0, 26);
    let name = base;
    for (let index = 2; names.has(name.toLowerCase()); index++) name = `${base} ${index}`;
    names.add(name.toLowerCase());
    return name;
  };
  let entryCount = 0;
  const entry = (target: string): Entry => {
    const [provider = "", ...model] = target.split("/");
    entryCount += 1;
    return {
      id: `entry-${entryCount}`,
      provider,
      model: model.join("/"),
      thinking: "",
      readsImages: !textOnly.has(target),
      enabled: true,
      quotaThreshold: null,
    };
  };
  const chain = (first: string) =>
    [...new Set([first, old.defaultTarget, ...old.fallbacks].filter(usable))]
      .slice(0, MAX_ENTRIES)
      .map(entry);

  const groups = new Map<string, { labels: string[]; patterns: string[] }>();
  for (const rule of old.rules) {
    // A rule with a broken pattern or an unusable target never matched in v0.1 either.
    if (!usable(rule.target) || !isValidPattern(rule.pattern)) continue;
    const group = groups.get(rule.target) ?? { labels: [], patterns: [] };
    group.labels.push(rule.label);
    group.patterns.push(rule.pattern);
    groups.set(rule.target, group);
  }
  const ruleTiers: Tier[] = [...groups.entries()].slice(0, MAX_TIERS - 1).map(([target, group]) => ({
    id: slug(group.labels.find((label) => label.trim()) ?? target, taken),
    name: nameFor(group.labels.filter((label) => label.trim()).join(" / "), target),
    keywords: [],
    pattern: group.patterns.length === 1 ? group.patterns[0]! : group.patterns.map((pattern) => `(?:${pattern})`).join("|"),
    entries: chain(target),
    pick: "order",
    description: "",
    level: "auto",
  }));
  const defaultId = slug("Default", taken);
  const defaultEntries = usable(old.defaultTarget) ? chain(old.defaultTarget) : [...new Set(old.fallbacks.filter(usable))].slice(0, MAX_ENTRIES).map(entry);
  return RoutingValuesSchema.parse({
    tiers: [...ruleTiers, { id: defaultId, name: "Default", keywords: [], pattern: "", entries: defaultEntries, pick: "order", description: "", level: "auto" }],
    defaultTierId: defaultId,
    handoffBudgetChars: Math.min(100_000, Math.max(2_000, old.handoffBudgetChars)),
  });
}

/**
 * v1 (rules) becomes tiers; v2 tiers gain `pick`, which the schema defaults to "order", so a
 * migrated tier routes exactly as before. v3's "most usage headroom" is now "balance".
 */
export function migrate(values: unknown, fromVersion: number): unknown {
  if (fromVersion === 1) return migrateV1(values);
  const { tiers } = (values ?? {}) as { tiers?: unknown };
  if (!Array.isArray(tiers)) return values;
  return { ...(values as object), tiers: tiers.map((tier) => (tier?.pick === "headroom" ? { ...tier, pick: "balance" } : tier)) };
}

export const routingSettings = defineSettings({
  id: "routing",
  scope: "host",
  version: 4,
  schema: RoutingValuesSchema,
  migrate,
});
