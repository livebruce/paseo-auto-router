import { describe, expect, it } from "vitest";
import { providerMap, quotaKey, quotaLabel, quotaStanding, quotaState, usageMap, type UsageInfo } from "./catalog";
import { makerOf } from "./makers";
import { planBuildElsewhere, planReroute, planReview, planTier, type PlanOptions } from "./routing";
import { RoutingValuesSchema } from "./settings";

const NOW = Date.parse("2026-12-30T16:00:00Z");
const DAY = 86_400_000;
const inDays = (days: number) => new Date(NOW + days * DAY).toISOString();
const week = (id: string, label: string, usedPct: number, resetsAt?: string) => ({ id, label, usedPct, durationSeconds: 604_800, ...(resetsAt ? { resetsAt } : {}) });
const five = (id: string, label: string, usedPct: number, resetsAt?: string) => ({ id, label, usedPct, durationSeconds: 18_000, ...(resetsAt ? { resetsAt } : {}) });
const read = new Date(NOW - 60_000).toISOString();

/** The readings the feature was designed from. */
const REPORTS: UsageInfo[] = [
  { providerId: "antigravity", fetchedAt: new Date(NOW - DAY / 2).toISOString(), windows: [
    five("gemini-5h", "Gemini · 5h", 0.6, inDays(-0.45)), week("gemini-weekly", "Gemini · Weekly", 0.2, inDays(1.06)),
    five("3p-5h", "Claude and GPT · 5h", 0), week("3p-weekly", "Claude and GPT · Weekly", 0),
  ] },
  { providerId: "claude", fetchedAt: read, windows: [five("five_hour", "Session", 3, inDays(0.2)), week("weekly", "Weekly", 29, inDays(2.87))] },
  { providerId: "codex", fetchedAt: read, windows: [five("five_hour", "5-hour", 0, inDays(0.2)), week("weekly", "Weekly", 4, inDays(6.5))] },
];
const entry = (provider: string, model: string) => ({ id: `${provider}-${model}`, provider, model });
const values = RoutingValuesSchema.parse({
  tiers: [
    { id: "complex", name: "Complex", pick: "balance", entries: [entry("claude", "claude-opus-5-6"), entry("codex", "gpt-6.3-astra"), entry("antigravity", "gemini-4-carbon"), entry("antigravity", "claude-opus-5-5")] },
    { id: "medium", name: "Medium", pick: "balance", entries: [entry("claude", "claude-sonnet-5-6"), entry("codex", "gpt-6.2-sol")] },
  ],
  defaultTierId: "medium",
});
const [complex, medium] = values.tiers as [(typeof values.tiers)[number], (typeof values.tiers)[number]];
const options = (reports: UsageInfo[] | null = REPORTS, extra: Partial<PlanOptions> = {}): PlanOptions => ({ hasImages: false, usage: reports && usageMap(reports), now: NOW, ...extra });
const order = (opts: PlanOptions, tier = complex) => planTier(values, tier, "x", opts).candidates.map(({ target }) => target);
/** Chats per quota, all sent a moment ago. */
const sent = (chats: Record<string, number>) => (quota: string, at: number) => (at <= NOW ? (chats[quota] ?? 0) : 0);

describe("balancing quotas", () => {
  it("sends a chat to the quota with the most left per day until its reset", () => {
    const plan = planTier(values, complex, "x", options());
    expect(plan.candidates.map(({ target }) => target)).toEqual(["antigravity/gemini-4-carbon", "claude/claude-opus-5-6", "codex/gpt-6.3-astra", "antigravity/claude-opus-5-5"]);
    expect(plan.candidates[0]!.why).toBe("balanced: Gemini · Weekly 0% used, resets in 25 h");
    expect(plan.candidates[1]!.why).toBeUndefined();
  });

  describe("a short window that fills fast", () => {
    const reports = (usedPct: number, resetsIn = 0.1): UsageInfo[] => [
      { providerId: "claude", fetchedAt: read, windows: [five("five_hour", "Session", usedPct, inDays(resetsIn)), week("weekly", "Weekly", 5, inDays(1))] },
      { providerId: "codex", fetchedAt: read, windows: [five("five_hour", "5-hour", 10, inDays(0.1)), week("weekly", "Weekly", 60, inDays(6))] },
    ];
    const perHour = (pace: Record<string, number>) => (quota: string, window: string) => (window === "five_hour" ? pace[quota] : undefined);
    const plan = (usedPct: number, pace: Record<string, number>, resetsIn?: number) => planTier(values, medium, "x", options(reports(usedPct, resetsIn), { perHour: perHour(pace) })).candidates;

    it("goes behind a quota that lasts, and the reason says so", () => {
      const candidates = plan(50, { claude: 100, codex: 20 });
      expect(candidates.map(({ target }) => target)).toEqual(["codex/gpt-6.2-sol", "claude/claude-sonnet-5-6"]);
      expect(candidates[0]!.why).toMatch(/^balanced: Weekly 60% used.*; .*laude \(Session\) would run out in about 30 min$/);
    });

    it.each([
      ["the pace is not known", 50, {}, undefined],
      ["it lasts more than an hour", 50, { claude: 40 }, undefined],
      ["it resets first", 50, { claude: 100 }, 0.01],
      ["no quota would last", 50, { claude: 100, codex: 200 }, undefined],
    ] as const)("keeps its place when %s", (_, usedPct, pace, resetsIn) => {
      expect(plan(usedPct, pace, resetsIn)[0]!.target).toBe("claude/claude-sonnet-5-6");
    });
  });

  it("does not let a quota with little left win because it resets soon", () => {
    const nearly: UsageInfo[] = [
      { providerId: "claude", fetchedAt: read, windows: [week("weekly", "Weekly", 89, inDays(1 / 24))] },
      { providerId: "codex", fetchedAt: read, windows: [week("weekly", "Weekly", 4, inDays(6.5))] },
    ];
    expect(order(options(nearly), medium)[0]).toBe("codex/gpt-6.2-sol");
  });

  it("counts a quota whose reset has passed since the reading as unused, with its whole length ahead", () => {
    const usage = usageMap([{ providerId: "claude", fetchedAt: inDays(-3), windows: [week("weekly", "Weekly", 80, inDays(-1))] }]);
    expect(quotaStanding(usage, { provider: "claude", model: "x" }, { now: NOW })).toEqual({ perDay: 100 / 7, summary: "Weekly has reset" });
  });

  it("goes by the longest window, and lets a shorter one only rule a model out", () => {
    const busy: UsageInfo[] = [
      { providerId: "claude", fetchedAt: read, windows: [five("five_hour", "Session", 85, inDays(0.1)), week("weekly", "Weekly", 10, inDays(2))] },
      { providerId: "codex", fetchedAt: read, windows: [five("five_hour", "5-hour", 0), week("weekly", "Weekly", 10, inDays(5))] },
    ];
    expect(order(options(busy), medium)[0]).toBe("claude/claude-sonnet-5-6");
    busy[0]!.windows[0]!.usedPct = 95;
    expect(order(options(busy), medium)).toEqual(["codex/gpt-6.2-sol"]);
  });

  it.each([["Weekly", 7], ["Monthly", 30], ["Daily", 1], ["Credits", 7]])("reads the length of a %s window from its name", (label, days) => {
    const usage = usageMap([{ providerId: "pi", windows: [{ id: "w", label, usedPct: 30 }] }]);
    expect(quotaStanding(usage, { provider: "pi", model: "x" }, { now: NOW })!.perDay).toBeCloseTo(70 / days);
  });

  it("spreads chats that start together, by counting ones the reading does not show yet", () => {
    const even: UsageInfo[] = ["claude", "codex"].map((providerId) => ({ providerId, fetchedAt: read, windows: [week("weekly", "Weekly", 10, inDays(3))] }));
    expect(order(options(even), medium)[0]).toBe("claude/claude-sonnet-5-6");
    expect(order(options(even, { sentSince: sent({ claude: 1 }) }), medium)[0]).toBe("codex/gpt-6.2-sol");
    // One from well before the reading is in it already; one from just before has hardly used anything yet.
    expect(order(options(even, { sentSince: (quota, at) => (quota === "claude" && at < Date.parse(read) - 60_000 ? 1 : 0) }), medium)[0]).toBe("claude/claude-sonnet-5-6");
    expect(order(options(even, { sentSince: (quota, at) => (quota === "claude" && at < Date.parse(read) ? 1 : 0) }), medium)[0]).toBe("codex/gpt-6.2-sol");
  });

  it("gives a quota with unknown usage its turn, and only its turn", () => {
    const known = REPORTS.filter(({ providerId }) => providerId === "claude");
    expect(order(options(known), medium)[0]).toBe("claude/claude-sonnet-5-6");
    expect(order(options(known, { sentSince: sent({ claude: 1 }) }), medium)[0]).toBe("codex/gpt-6.2-sol");
    expect(order(options(known, { sentSince: sent({ claude: 1, codex: 1 }) }), medium)[0]).toBe("claude/claude-sonnet-5-6");
    expect(order(options(null, { sentSince: sent({ claude: 3, codex: 2 }) }), medium)[0]).toBe("codex/gpt-6.2-sol");
  });

  it("shares a week's chats evenly when no usage is known", () => {
    const chats: Record<string, number> = {};
    for (let index = 0; index < 12; index++) {
      const [first] = planTier(values, complex, "x", options(null, { sentSince: sent(chats) })).candidates;
      const key = quotaKey(first!.provider, first!.target.split("/")[1]!);
      chats[key] = (chats[key] ?? 0) + 1;
    }
    expect(chats).toEqual({ claude: 3, codex: 3, "antigravity:gemini": 3, "antigravity:3p": 3 });
  });

  it("keeps a move with the provider that can take the conversation along, while it has room", () => {
    const current = { target: "codex/gpt-6.2-sol", tierId: "medium" };
    const moved = (opts: PlanOptions) => planReroute(values, complex, current, opts).candidates[0]!.target;
    expect(moved(options())).toBe("antigravity/gemini-4-carbon");
    expect(moved(options(REPORTS, { stayOn: "codex" }))).toBe("codex/gpt-6.3-astra");
    const full = REPORTS.map((report) => (report.providerId === "codex" ? { ...report, windows: [week("weekly", "Weekly", 97, inDays(3))] } : report));
    expect(moved(options(full, { stayOn: "codex" }))).toBe("antigravity/gemini-4-carbon");
  });

  it("leaves in-order tiers alone, also for a move", () => {
    const ordered = { ...complex, pick: "order" as const };
    expect(order(options(REPORTS, { stayOn: "codex" }), ordered)[0]).toBe("claude/claude-opus-5-6");
  });

  it("names quotas", () => {
    const providers = providerMap([{ provider: "antigravity", label: "Antigravity" }]);
    expect([quotaKey("antigravity", "gpt-6"), quotaKey("antigravity", "odd"), quotaKey("claude", "x")]).toEqual(["antigravity:3p", "antigravity", "claude"]);
    expect(quotaLabel(providers, "antigravity:3p")).toBe("Antigravity · Claude and GPT");
    expect(quotaLabel(providers, "claude")).toBe("claude");
  });
});

describe("limits of one model or feature", () => {
  const usage = usageMap([
    { providerId: "claude", fetchedAt: read, windows: [five("five_hour", "Session", 5), week("weekly", "Weekly", 20, inDays(5)), week("weekly_model_fable", "Weekly · Fable", 100, inDays(5)), week("weekly_surface_cowork", "Weekly · Cowork", 100, inDays(5))] },
    { providerId: "codex", fetchedAt: read, windows: [
      five("five_hour", "5-hour", 100, inDays(0.1)), week("weekly", "Weekly", 40, inDays(5)),
      five("spark_5h", "GPT-5.3-Codex-Spark · 5-hour", 3, inDays(0.1)), week("spark_weekly", "GPT-5.3-Codex-Spark · Weekly", 8, inDays(5)),
      week("review_weekly", "Code review · Weekly", 100, inDays(5)),
    ] },
    { providerId: "copilot", fetchedAt: read, windows: [{ id: "premium_interactions", label: "Premium requests", usedPct: 10 }, { id: "completions", label: "Inline completions", usedPct: 100 }] },
  ], null, NOW);
  const state = (provider: string, model: string) => quotaState(usage, { provider, model }, 90, { now: NOW });

  it("limits only the models it is for", () => {
    expect(state("claude", "claude-haiku-5-5")).toMatchObject({ level: "ok", summary: "Session 5% · Weekly 20%" });
    expect(state("claude", "claude-fable-5-2")).toMatchObject({ level: "over", summary: "Session 5% · Weekly 20% · Weekly · Fable 100%" });
    expect(state("copilot", "claude-sonnet-5")).toMatchObject({ level: "ok", summary: "Premium requests 10%" });
  });

  it("keeps a model with a quota of its own apart from the plan's", () => {
    expect(state("codex", "gpt-5.3-codex-spark")).toMatchObject({ level: "ok", summary: "GPT-5.3-Codex-Spark · 5-hour 3% · GPT-5.3-Codex-Spark · Weekly 8%" });
    expect(state("codex", "gpt-6-sol")).toMatchObject({ level: "over", summary: "5-hour 100% · Weekly 40%" });
  });

  it("balances by the same windows", () => {
    expect(quotaStanding(usage, { provider: "claude", model: "claude-haiku-5-5" }, { now: NOW })).toMatchObject({ summary: "Weekly 20% used, resets in 5 days", perDay: 16 });
    expect(quotaStanding(usage, { provider: "claude", model: "claude-fable-5-2" }, { now: NOW })?.perDay).toBe(0);
  });

  it("counts every window of a plan that names other models only", () => {
    const minimax = usageMap([{ providerId: "minimax", fetchedAt: read, windows: [week("weekly_x", "Speech-02 · Weekly", 95)] }], null, NOW);
    expect(quotaState(minimax, { provider: "minimax", model: "other" }, 90, { now: NOW }).level).toBe("over");
  });
});

describe("makers", () => {
  it.each([
    ["claude/claude-opus-5-6", "Anthropic"], ["antigravity/claude-opus-5-5", "Anthropic"], ["claude/opus", "Anthropic"],
    ["codex/gpt-6.3-astra", "OpenAI"], ["antigravity/gemini-4-carbon", "Google"], ["opencode/openai/gpt-oss-120b", "OpenAI"],
    ["opencode/anthropic/claude-sonnet-5", "Anthropic"], ["opencode/openrouter/deepseek-r1-distill-llama-70b", "DeepSeek"], ["pi/o3", "OpenAI"],
    ["codex/unheard-of", "OpenAI"], ["muse/spark", "Meta"], ["cursor/composer-2", null], ["pi", null],
  ])("knows who made %s", (target, maker) => expect(makerOf(target)).toBe(maker));

  it("resolves a provider's default model", () => {
    expect(makerOf("pi", providerMap([{ provider: "pi", models: [{ id: "grok-5", isDefault: true }] }]))).toBe("xAI");
  });
});

describe("another maker's builder and reviewer", () => {
  const targets = (list: Array<{ target: string }>) => list.map(({ target }) => target);

  it("builds on another maker's model from the build tier", () => {
    expect(targets(planBuildElsewhere(values, "claude/claude-opus-5-6", options()))).toEqual(["codex/gpt-6.2-sol"]);
    expect(planBuildElsewhere(values, "cursor/composer", options())).toEqual([]);
  });

  it("prefers a reviewer that neither planned nor built, and never the builder's maker", () => {
    const review = planReview(values, { planner: "claude/claude-opus-5-6", builder: "codex/gpt-6.2-sol", tierId: "complex" }, options());
    expect(targets(review.candidates)).toEqual(["antigravity/gemini-4-carbon", "claude/claude-opus-5-6", "antigravity/claude-opus-5-5"]);
    // Claude on Antigravity is no independent reviewer of Claude.
    expect(targets(planReview(values, { builder: "claude/claude-opus-5-6", tierId: "complex" }, options()).candidates)).not.toContain("antigravity/claude-opus-5-5");
  });

  it("uses the review tier when one is set, and balances it whatever its own order", () => {
    const set = { ...values, reviewTierId: "medium", tiers: [complex, { ...medium, pick: "order" as const }] };
    expect(targets(planReview(set, { builder: "antigravity/gemini-4-carbon", tierId: "complex" }, options()).candidates)).toEqual(["claude/claude-sonnet-5-6", "codex/gpt-6.2-sol"]);
  });

  it("says why there is no reviewer", () => {
    const one = RoutingValuesSchema.parse({ tiers: [{ id: "a", name: "Solo", entries: [entry("claude", "claude-opus-5-6"), entry("antigravity", "claude-opus-5-5")] }], defaultTierId: "a" });
    expect(planReview(one, { builder: "claude/claude-opus-5-6" }, options()).problem).toBe("Solo has no model that can start from another maker than Anthropic");
    // A reviewer from an easier tier would not be what the user chose.
    const lone = { ...values, tiers: [{ ...complex, entries: complex.entries.slice(0, 1) }, medium] };
    expect(planReview(lone, { builder: "claude/claude-opus-5-6", tierId: "complex" }, options()).problem).toContain("Complex has no model");
    expect(planReview(values, { builder: "cursor/composer" }, options()).problem).toContain("cannot tell who made cursor/composer");
    const full = REPORTS.map((report) => (report.providerId === "codex" ? { ...report, windows: [week("weekly", "Weekly", 97, inDays(3))] } : report));
    expect(planReview(values, { builder: "claude/claude-opus-5-6", tierId: "medium" }, options(full)).problem).toBe("every other maker's model in Medium is over its usage limit");
  });
});
