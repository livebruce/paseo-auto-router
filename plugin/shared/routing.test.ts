import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { createPatternTester } from "../server/pattern";
import { modelChoices, providerMap, quotaState, usageMap, type ProviderInfo } from "./catalog";
import {
  FIRST_RUN_REASON,
  firstRunCandidates,
  isUnconfigured,
  isUndecided,
  matchesKeyword,
  matchTier,
  messageSize,
  parseKeywords,
  parseReroute,
  planExplicit,
  planNext,
  planReroute,
  planMatched,
  routeNote,
  routingText,
  setPatternTester,
} from "./routing";
import { DEFAULT_TIERS, isRiskyPattern, migrate, migrateV1, RoutingValuesSchema, type Entry } from "./settings";

// Patterns run only through a tester with a time limit; the daemon sets this one.
beforeAll(() => setPatternTester(createPatternTester()));
afterAll(() => setPatternTester(null));

let next = 0;
const entry = (provider: string, model = "", extra: Partial<Entry> = {}): Entry => ({
  id: `e${++next}`,
  provider,
  model,
  thinking: "",
  readsImages: true,
  enabled: true,
  quotaThreshold: null,
  ...extra,
});

const values = RoutingValuesSchema.parse({
  tiers: [
    { id: "simple", name: "Simple", keywords: ["typo", "quick fix"], entries: [entry("codex", "mini")] },
    { id: "medium", name: "Medium", entries: [entry("codex", "gpt"), entry("claude", "sonnet")] },
    {
      id: "complex",
      name: "Complex",
      keywords: ["plan", "review"],
      pattern: "\\barchitect",
      entries: [entry("claude", "opus", { thinking: "high", readsImages: false }), entry("codex", "gpt", { thinking: "xhigh" })],
    },
  ],
  defaultTierId: "medium",
});
const targets = (plan: { candidates: Array<{ target: string }> }) => plan.candidates.map((candidate) => candidate.target);
const none = { hasImages: false };

describe("keywords", () => {
  it("match whole words and phrases, case-insensitively", () => {
    expect(matchesKeyword("Please REVIEW this", "review")).toBe(true);
    expect(matchesKeyword("a reviewer said", "review")).toBe(false);
    expect(matchesKeyword("needs a quick  fix.", "quick fix")).toBe(true);
    expect(matchesKeyword("c++ code", "c++")).toBe(true);
  });
  it("parse from comma-separated text without blanks or repeats", () => {
    expect(parseKeywords(" plan, review ,, plan,quick   fix ")).toEqual(["plan", "review", "quick fix"]);
    expect(parseKeywords("重构，评审、plan")).toEqual(["重构", "评审", "plan"]);
  });
  it("match inside sentences of scripts that put no spaces between words", () => {
    expect(matchesKeyword("请重构这个模块", "重构")).toBe(true);
    expect(matchesKeyword("この関数をリファクタリングして", "リファクタリング")).toBe(true);
    expect(matchesKeyword("이 모듈을 리팩터링해 줘", "리팩터링")).toBe(true);
    expect(matchesKeyword("ช่วยตรวจสอบโค้ดนี้", "ตรวจสอบ")).toBe(true);
    expect(matchesKeyword("请review这段代码", "review")).toBe(true);
    expect(matchesKeyword("请做代码review吧", "代码review")).toBe(true);
    // Latin words next to Latin letters still need their own edges.
    expect(matchesKeyword("请看reviewer的意见", "review")).toBe(false);
    expect(matchesKeyword("请修改这个模块", "重构")).toBe(false);
    expect(matchesKeyword("anything", " ")).toBe(false);
  });
  it("match the default tiers' common word forms", () => {
    const defaults = RoutingValuesSchema.parse({});
    for (const text of ["reviewing the auth flow", "debugging a crash"]) expect(matchTier(defaults, text).tier.id).toBe("complex");
  });
});

describe("messageSize", () => {
  it("counts English as before, and Chinese and Japanese by their letters", () => {
    expect(messageSize("  Fix the - third button ")).toEqual({ chars: 22, words: 5 });
    expect(messageSize("")).toEqual({ chars: 0, words: 0 });
    expect(messageSize("请重新设计数据库")).toEqual({ chars: 16, words: 4 });
    expect(messageSize("继续")).toEqual({ chars: 4, words: 1 });
    // "OK, go ahead, thanks" is short in Thai too, though a longer request without spaces is not.
    expect(messageSize("โอเค ทำต่อไปได้เลยครับ ขอบคุณครับ").chars).toBeLessThan(40);
    expect(messageSize("ช่วยออกแบบฐานข้อมูลใหม่ทั้งหมดและย้ายข้อมูลเดิมไปยังโครงสร้างใหม่").words).toBeGreaterThan(6);
  });
});

describe("isUndecided", () => {
  it("is true when no tier or several tiers matched", () => {
    expect(isUndecided(matchTier(values, "Hello"))).toBe(true);
    expect(isUndecided(matchTier(values, "Fix this typo, then review"))).toBe(true);
    expect(isUndecided(matchTier(values, "Fix this typo"))).toBe(false);
  });
});

describe("matchTier", () => {
  it("uses the first matching tier in display order", () => {
    expect(matchTier(values, "Fix this typo, then review").tier.id).toBe("simple");
    expect(matchTier(values, "Review the plan")).toMatchObject({ tier: { id: "complex" }, reason: "matched “plan”" });
  });
  it("checks the pattern after the keywords", () => {
    expect(matchTier(values, "Architecture notes")).toMatchObject({ tier: { id: "complex" }, reason: "matched its pattern" });
  });
  it("sends everything else to the default tier, whose keywords are ignored", () => {
    const withDefaultKeywords = { ...values, tiers: values.tiers.map((tier) => (tier.id === "medium" ? { ...tier, keywords: ["fix"] } : tier)) };
    expect(matchTier(withDefaultKeywords, "Fix the bug")).toMatchObject({ tier: { id: "medium" }, reason: "no keywords matched" });
  });
});

/** As the daemon does it: the message picks a tier, whose entries are then ordered. */
const planRoute = (from: Parameters<typeof matchTier>[0], text: string, options: Parameters<typeof planMatched>[2]) => planMatched(from, matchTier(from, text), options);

describe("planRoute", () => {
  it("tries the tier's entries in order, with their thinking level", () => {
    const plan = planRoute(values, "Plan it", none);
    expect(targets(plan)).toEqual(["claude/opus", "codex/gpt"]);
    expect(plan.candidates[0]).toMatchObject({ thinking: "high", tierId: "complex", label: "claude/opus (thinking: high)" });
  });

  it("falls back within the tier only", () => {
    expect(targets(planRoute(values, "typo", none))).toEqual(["codex/mini"]);
  });

  it("skips turned-off entries, and falls through to the default tier when a tier has none", () => {
    const off = { ...values, tiers: values.tiers.map((tier) => (tier.id === "simple" ? { ...tier, entries: tier.entries.map((e) => ({ ...e, enabled: false })) } : tier)) };
    const plan = planRoute(off, "typo", none);
    expect(plan.tier?.id).toBe("medium");
    expect(targets(plan)).toEqual(["codex/gpt", "claude/sonnet"]);
    expect(plan.notes).toEqual(["Simple has no models, so Auto used Medium."]);
  });

  it("skips entries that cannot read images, and fails when none in the tier can", () => {
    const plan = planRoute(values, "Plan this", { hasImages: true });
    expect(targets(plan)).toEqual(["codex/gpt"]);
    expect(plan.skipped).toEqual([{ label: "claude/opus (thinking: high)", reason: "cannot read images" }]);
    const textOnly = { ...values, tiers: values.tiers.map((tier) => ({ ...tier, entries: tier.entries.map((e) => ({ ...e, readsImages: false })) })) };
    expect(planRoute(textOnly, "Plan this", { hasImages: true }).error).toMatch(/No model in Complex can read images/);
  });

  it("skips providers that are missing, disabled or unavailable", () => {
    const providers = providerMap([
      { provider: "claude", status: "unavailable", error: "not signed in" },
      { provider: "codex", status: "ready", enabled: false },
    ]);
    const plan = planRoute(values, "Plan it", { hasImages: false, providers });
    expect(plan.candidates).toEqual([]);
    expect(plan.skipped.map((item) => item.reason)).toEqual(["unavailable: not signed in", "provider disabled"]);
    expect(planRoute(values, "x", { hasImages: false, providers: providerMap([]) }).skipped[0]?.reason).toBe("provider not found");
  });
});

describe("quota", () => {
  const now = Date.parse("2026-12-02T12:00:00Z");
  const usage = usageMap([
    { providerId: "claude", fetchedAt: "2026-12-02T11:59:00Z", windows: [{ id: "5h", label: "5-hour", usedPct: 95, resetsAt: "2026-12-02T14:00:00Z" }] },
    { providerId: "codex", fetchedAt: "2026-12-02T09:00:00Z", windows: [{ id: "5h", label: "5-hour", usedPct: 40 }, { id: "wk", label: "weekly", usedPct: 85 }] },
  ]);

  it("reports the fullest window and old readings", () => {
    expect(quotaState(usage, entry("claude", ""), 90, { now })).toMatchObject({ level: "over", peak: { id: "5h" }, summary: "5-hour 95%" });
    expect(quotaState(usage, entry("codex", ""), 95, { now })).toMatchObject({ level: "ok", summary: "5-hour 40% · weekly 85%", age: "from 3 h ago" });
    expect(quotaState(usage, entry("gemini", ""), 90, { now })).toEqual({ level: "unknown", summary: "usage unknown" });
  });

  it("ignores windows that have already reset", () => {
    expect(quotaState(usage, entry("claude", ""), 90, { now: Date.parse("2026-12-02T15:00:00Z") }).level).toBe("unknown");
  });

  it("skips entries over their limit while another has room", () => {
    const plan = planRoute(values, "Plan it", { hasImages: false, usage, now });
    expect(targets(plan)).toEqual(["codex/gpt"]);
    expect(plan.candidates[0]?.quota?.level).toBe("ok");
    expect(plan.skipped).toEqual([{ label: "claude/opus (thinking: high)", reason: "5-hour usage at 95%" }]);
  });

  it("honours a per-entry threshold", () => {
    const strict = { ...values, quotaThreshold: 99 };
    expect(targets(planRoute(strict, "Plan it", { hasImages: false, usage, now }))).toEqual(["claude/opus", "codex/gpt"]);
  });

  it("uses the entry with the most headroom when the whole tier is over", () => {
    const tight = { ...values, quotaThreshold: 30 };
    const plan = planRoute(tight, "Plan it", { hasImages: false, usage, now });
    expect(targets(plan)).toEqual(["codex/gpt", "claude/opus"]);
    expect(plan.notes[0]).toMatch(/most room/);
  });
});

describe("Antigravity quota pools", () => {
  const neon = entry("antigravity", "gemini-4-neon");
  const opus = entry("antigravity", "claude-opus-5-5");
  const tier = RoutingValuesSchema.parse({
    tiers: [{ id: "split", name: "Split", pick: "balance", entries: [neon, opus, entry("codex", "gpt")] }],
    defaultTierId: "split",
  });
  const antigravityUsage = (gemini: number, thirdParty: number) => usageMap([
    { providerId: "antigravity", windows: [
      { id: "gemini-5h", label: "Gemini 5h", usedPct: gemini },
      { id: "gemini-weekly", label: "Gemini weekly", usedPct: 2 },
      { id: "3p-5h", label: "Claude and GPT 5h", usedPct: 0 },
      { id: "3p-weekly", label: "Claude and GPT weekly", usedPct: thirdParty },
    ] },
    { providerId: "codex", windows: [{ id: "weekly", label: "Weekly", usedPct: 30 }] },
  ]);

  it.each([
    [95, 10, "claude-opus-5-5", "Gemini 5h usage at 95%"],
    [10, 95, "gemini-4-neon", "Claude and GPT weekly usage at 95%"],
  ])("routes around a full pool (%s%% Gemini, %s%% Claude/GPT)", (gemini, thirdParty, winner, reason) => {
    const plan = planRoute(tier, "hello", { hasImages: false, usage: antigravityUsage(gemini, thirdParty) });
    expect(targets(plan)).toEqual([`antigravity/${winner}`, "codex/gpt"]);
    expect(plan.skipped).toEqual([expect.objectContaining({ reason })]);
  });

  it("ranks the models independently and uses the same quota when rerouted", () => {
    const options = { hasImages: false, usage: antigravityUsage(40, 10) };
    expect(targets(planRoute(tier, "hello", options))).toEqual(["antigravity/gemini-4-neon", "antigravity/claude-opus-5-5", "codex/gpt"]);
    expect(targets(planNext(tier, { target: "antigravity/gemini-4-neon", tierId: "split", entryId: neon.id }, options))[0]).toBe("antigravity/claude-opus-5-5");
    expect(planExplicit("antigravity/claude-opus-5-5", options).candidates[0]?.quota?.peak?.usedPct).toBe(10);
  });

  it("resolves the catalog default and treats an unmatched model or missing pool as unknown", () => {
    const providers = providerMap([{ provider: "antigravity", models: [{ id: opus.model, isDefault: true }] }]);
    expect(quotaState(antigravityUsage(95, 10), { ...opus, model: "" }, 90, { providers }))
      .toMatchObject({ level: "ok", summary: "Claude and GPT 5h 0% · Claude and GPT weekly 10%" });
    expect(quotaState(antigravityUsage(95, 10), { ...opus, model: "unclassified" }, 90).level).toBe("unknown");
    const partial = usageMap([{ providerId: "antigravity", windows: [{ id: "gemini-weekly", label: "Gemini weekly", usedPct: 95 }] }]);
    expect(quotaState(partial, opus, 90).level).toBe("unknown");
  });

  it("keeps compatibility with Antigravity reports that only have provider-wide usage", () => {
    const usage = usageMap([{ providerId: "antigravity", windows: [{ id: "weekly", label: "weekly", usedPct: 95 }] }]);
    expect(quotaState(usage, opus, 90).level).toBe("over");
  });
});

describe("balancing by one kind of window", () => {
  const now = Date.parse("2026-12-02T12:00:00Z");
  const usage = usageMap([
    { providerId: "codex", windows: [{ id: "5h", label: "5-hour", usedPct: 70 }] },
    { providerId: "pi", windows: [{ id: "5h", label: "5-hour", usedPct: 20 }] },
    { providerId: "omp", windows: [{ id: "5h", label: "5-hour", usedPct: 95 }] },
  ]);
  const spread = RoutingValuesSchema.parse({
    tiers: [
      {
        id: "spread",
        name: "Spread",
        pick: "balance",
        entries: [entry("claude", "opus"), entry("codex", "gpt"), entry("omp", "x"), entry("pi", "y"), entry("gemini", "z")],
      },
    ],
    defaultTierId: "spread",
  });

  it("puts quotas with more left first, then unknown usage in list order, and leaves out models over the limit", () => {
    const plan = planRoute(spread, "anything", { hasImages: false, usage, now });
    expect(targets(plan)).toEqual(["pi/y", "codex/gpt", "claude/opus", "gemini/z"]);
    expect(plan.skipped).toEqual([{ label: "omp/x", reason: "5-hour usage at 95%" }]);
    expect(routeNote(plan, plan.candidates[0]!)).toBe(
      "Auto → Spread · pi/y · no keywords matched · balanced: 5-hour 20% used. Skipped omp/x (5-hour usage at 95%).",
    );
  });

  it("says when no model's usage is known", () => {
    expect(planRoute(spread, "x", { hasImages: false, now }).candidates[0]).toMatchObject({ target: "claude/opus", why: "balanced: its turn, usage unknown" });
  });

  it("moves a reroute to the quota with the most left other than the current one", () => {
    const current = spread.tiers[0]!.entries[3]!;
    expect(targets(planNext(spread, { target: "pi/y", tierId: "spread", entryId: current.id }, { hasImages: false, usage, now }))).toEqual([
      "codex/gpt",
      "claude/opus",
      "gemini/z",
      "pi/y",
    ]);
  });

  it("keeps list order in an in-order tier", () => {
    const ordered = { ...spread, tiers: [{ ...spread.tiers[0]!, pick: "order" as const }] };
    expect(targets(planRoute(ordered, "x", { hasImages: false, usage, now }))).toEqual(["claude/opus", "codex/gpt", "pi/y", "gemini/z"]);
  });
});

describe("reroute", () => {
  const known = new Set(["codex", "claude"]);
  it("parses a tier name, a target, or plain instructions", () => {
    expect(parseReroute("complex  Review it\nthen fix", values, known)).toMatchObject({ tier: { id: "complex" }, instructions: "Review it\nthen fix" });
    expect(parseReroute("claude/opus go", values, known)).toEqual({ target: "claude/opus", instructions: "go" });
    expect(parseReroute("review the plan", values, known)).toEqual({ instructions: "review the plan" });
    expect(parseReroute("auto-router/auto x", values, new Set(["auto-router"]))).toEqual({ instructions: "auto-router/auto x", unrecognized: "auto-router/auto" });
    expect(parseReroute("  ", values, known)).toEqual({ instructions: "" });
  });

  it("moves to the next entry in the tier, then the default tier, and the current one last", () => {
    const complex = values.tiers[2]!;
    const plan = planNext(values, { target: "claude/opus", tierId: "complex", entryId: complex.entries[0]!.id }, none);
    expect(plan.candidates.map((c) => c.label)).toEqual(["codex/gpt (thinking: xhigh)", "codex/gpt", "claude/sonnet", "claude/opus (thinking: high)"]);
  });

  it("names the tier a reroute landed in", () => {
    const simple = values.tiers[0]!;
    const plan = planNext(values, { target: "codex/mini", tierId: "simple", entryId: simple.entries[0]!.id }, none);
    expect(routeNote(plan, plan.candidates[0]!)).toBe("Auto → Medium · codex/gpt · chosen with /reroute.");
  });

  it("moves to another tier, away from the current target", () => {
    expect(targets(planReroute(values, values.tiers[1]!, { target: "codex/gpt" }, none))).toEqual(["claude/sonnet", "codex/gpt"]);
  });

  it("goes exactly where an explicit target says", () => {
    expect(planExplicit("codex/gpt-5.5", none)).toMatchObject({ candidates: [{ target: "codex/gpt-5.5" }], reason: "chosen with /reroute" });
    expect(planExplicit("pi", { hasImages: false, providers: providerMap([]) }).error).toMatch(/provider not found/);
  });
});

describe("close calls and reroute mistakes", () => {
  it("names later tiers that also matched", () => {
    const both = RoutingValuesSchema.parse({ ...values, tiers: [values.tiers[0], values.tiers[1], values.tiers[2]] });
    expect(matchTier(both, "Plan the typo fix").alsoMatched.map((tier) => tier.name)).toEqual(["Complex"]);
    expect(planRoute(both, "Plan the typo fix", none).notes[0]).toBe("Also matched Complex; /reroute complex moves the chat there.");
  });

  it("runs a custom pattern on the start of a long message only", () => {
    const slow = RoutingValuesSchema.parse({ tiers: [{ id: "a", name: "A", pattern: "^(a+)+b", entries: [entry("codex")] }, { id: "b", name: "B", entries: [entry("claude")] }], defaultTierId: "b" });
    const started = Date.now();
    expect(matchTier(slow, "a".repeat(5_000)).tier.name).toBe("B");
    expect(Date.now() - started).toBeLessThan(1_000);
    const late = RoutingValuesSchema.parse({ tiers: [{ id: "a", name: "A", pattern: "deploy", entries: [entry("codex")] }, { id: "b", name: "B", entries: [entry("claude")] }], defaultTierId: "b" });
    expect(matchTier(late, `${"x ".repeat(3_000)}deploy`).tier.name).toBe("B");
  });

  it("stops a pattern that runs too long and says so, instead of stalling the daemon", () => {
    // Both pass the static check and take seconds to minutes without a limit.
    for (const pattern of ["(a|a)*$", "\\w*\\w*#"]) {
      const slow = RoutingValuesSchema.parse({ tiers: [{ id: "a", name: "A", pattern, entries: [entry("codex")] }, { id: "b", name: "B", entries: [entry("claude")] }], defaultTierId: "b" });
      const started = Date.now();
      const matched = matchTier(slow, `${"a".repeat(3_000)}!x`);
      expect(Date.now() - started, pattern).toBeLessThan(1_000);
      expect(matched.tier.name).toBe("B");
      expect(matched.slow.map((tier) => tier.name)).toEqual(["A"]);
      expect(planRoute(slow, `${"a".repeat(3_000)}!x`, none).notes.at(-1)).toBe("The pattern for A took too long on this message, so it did not count. Simplify it in Settings → Plugins → Auto router.");
    }
  });

  it("leaves patterns unchecked without a tester, as in the app, and plans a match made elsewhere", () => {
    setPatternTester(null);
    try {
      const matched = matchTier(values, "Architecture notes");
      expect(matched.tier.id).toBe("medium");
      expect(matched.unchecked.map((tier) => tier.id)).toEqual(["complex"]);
      const complex = values.tiers.find((tier) => tier.id === "complex")!;
      expect(planMatched(values, { tier: complex, reason: "matched its pattern", alsoMatched: [], slow: [] }, none).tier?.id).toBe("complex");
    } finally {
      setPatternTester(createPatternTester());
    }
  });

  it("ignores code blocks and inline code when matching keywords and patterns", () => {
    expect(routingText("Why does this fail?\n```\nERROR: format invalid, debug=1\n```\nthanks")).not.toMatch(/format|debug/);
    expect(routingText("Rename `planView` please")).toBe("Rename   please");
    expect(matchTier(values, "Why is this slow?\n```js\nplan(review)\n```").reason).toBe("no keywords matched");
    expect(matchTier(values, "Plan this. Log:\n```\nok\n```").reason).toBe("matched “plan”");
    // An unclosed fence hides the rest of the message, as Markdown would.
    expect(routingText("Look:\n```\nplan")).not.toMatch(/plan/);
  });

  it("spots repeats inside repeated groups", () => {
    for (const risky of ["(a+)+", "(\\w*,)*x", "((ab)*)+", "(x{2,})*"]) expect(isRiskyPattern(risky), risky).toBe(true);
    for (const fine of ["\\bplan\\b", "(?:plan|review)s?", "[a+]+", "\\(a+\\)+", "(ab)+", "docs?"]) expect(isRiskyPattern(fine), fine).toBe(false);
  });

  it("flags a lone word or target that names nothing", () => {
    const known = new Set(["codex", "claude"]);
    expect(parseReroute("complx", values, known)).toEqual({ instructions: "complx", unrecognized: "complx" });
    expect(parseReroute("gemini/pro fix it", values, known)).toEqual({ instructions: "gemini/pro fix it", unrecognized: "gemini/pro" });
    expect(parseReroute("keep going with the tests", values, known)).toEqual({ instructions: "keep going with the tests" });
  });

  it("refuses a reroute that could only restart the same model", () => {
    const single = RoutingValuesSchema.parse({ tiers: [{ id: "a", name: "Solo", entries: [entry("codex", "gpt")] }], defaultTierId: "a" });
    const plan = planNext(single, { target: "codex/gpt", tierId: "a", entryId: single.tiers[0]!.entries[0]!.id }, none);
    expect(plan.candidates).toEqual([]);
    expect(plan.error).toMatch(/already runs on codex\/gpt\. Solo has no other model that can start now/);
  });
});

describe("route note", () => {
  it("names the tier, the model and why", () => {
    const plan = planRoute(values, "Review please", { hasImages: true });
    expect(routeNote(plan, plan.candidates[0]!, [{ label: "x", reason: "failed to start: boom" }])).toBe(
      "Auto → Complex · codex/gpt (thinking: xhigh) · matched “review”. Skipped claude/opus (thinking: high) (cannot read images), x (failed to start: boom).",
    );
  });
});

describe("models", () => {
  const provider: ProviderInfo = {
    provider: "codex",
    models: [
      { id: "a", isDefault: true },
      { id: "b", legacy: true },
      { id: "c", isSelectable: false },
      { id: "d" },
    ],
  };
  it("offers the models ticked in Settings → Providers, else the current selectable ones", () => {
    expect(modelChoices({ ...provider, shownModels: ["b", "d"] })).toEqual({ models: [{ id: "b", legacy: true }, { id: "d" }], fromShown: true });
    expect(modelChoices(provider).models.map((model) => model.id)).toEqual(["a", "d"]);
  });
});

describe("settings", () => {
  it("defaults to Complex, Medium and Simple, Complex matched first, with Medium as the default tier", () => {
    const defaults = RoutingValuesSchema.parse({});
    expect(defaults.tiers.map((tier) => tier.name)).toEqual(["Complex", "Medium", "Simple"]);
    expect(matchTier(defaults, "Refactor this and fix the typo").tier.name).toBe("Complex");
    expect(defaults.defaultTierId).toBe("medium");
    expect(defaults.tiers).toEqual(DEFAULT_TIERS);
  });

  it("rejects bad patterns, duplicate names, routing to Auto and a missing default tier", () => {
    const result = RoutingValuesSchema.safeParse({
      tiers: [
        { id: "a", name: "Same", pattern: "(", entries: [entry("auto-router")] },
        { id: "b", name: "same" },
      ],
      defaultTierId: "zzz",
    });
    expect(result.error?.issues.map((issue) => issue.path.join("."))).toEqual(
      expect.arrayContaining(["tiers.0.pattern", "tiers.0.entries.0.provider", "tiers.1.name", "defaultTierId"]),
    );
  });

  it("migrates v0.1 rules into tiers that keep the old order of attempts", () => {
    const migrated = migrateV1({
      rules: [
        { id: "a", label: "Planning", pattern: "\\bplan\\b", target: "claude/opus" },
        { id: "b", label: "Review", pattern: "review", target: "claude/opus" },
        { id: "c", label: "Docs", pattern: "docs?", target: "codex" },
      ],
      defaultTarget: "codex/gpt",
      fallbacks: ["claude/sonnet"],
      textOnlyTargets: ["claude/opus"],
      handoffBudgetChars: 500,
    });
    expect(migrated.tiers.map((tier) => [tier.name, tier.pattern, tier.entries.map((e) => `${e.provider}/${e.model}:${e.readsImages}`)])).toEqual([
      ["Planning / Review", "(?:\\bplan\\b)|(?:review)", ["claude/opus:false", "codex/gpt:true", "claude/sonnet:true"]],
      ["Docs", "docs?", ["codex/:true", "codex/gpt:true", "claude/sonnet:true"]],
      ["Default", "", ["codex/gpt:true", "claude/sonnet:true"]],
    ]);
    expect(migrated.defaultTierId).toBe("default");
    expect(migrated.handoffBudgetChars).toBe(2000);
    expect(planRoute(migrated, "plan the docs", none).candidates[0]?.target).toBe("claude/opus");
  });

  it("migrates v2 tiers to v3 with in-order picking, and v1 through to v3", () => {
    const v2 = { tiers: [{ id: "a", name: "A", keywords: ["x"], pattern: "", entries: [entry("codex")] }], defaultTierId: "a" };
    const parsed = RoutingValuesSchema.parse(migrate(v2, 2));
    expect(parsed.tiers[0]).toMatchObject({ pick: "order", keywords: ["x"], entries: [{ provider: "codex" }] });
    expect(RoutingValuesSchema.parse(migrate({ defaultTarget: "codex" }, 1)).tiers[0]?.pick).toBe("order");
  });

  it("migrates v3's most usage headroom to balancing and leaves in-order tiers alone", () => {
    const v3 = { tiers: [{ id: "a", name: "A", pick: "headroom" }, { id: "b", name: "B", pick: "order" }, { id: "c", name: "C" }], defaultTierId: "a" };
    expect(RoutingValuesSchema.parse(migrate(v3, 3)).tiers.map((tier) => tier.pick)).toEqual(["balance", "order", "order"]);
    expect(RoutingValuesSchema.parse({}).tiers.every((tier) => tier.pick === "balance")).toBe(true);
    expect(migrate(undefined, 3)).toBeUndefined();
  });

  it("allows ten models in a tier, not eleven", () => {
    const tier = (count: number) => ({ tiers: [{ id: "a", name: "A", entries: Array.from({ length: count }, () => entry("codex")) }], defaultTierId: "a" });
    expect(RoutingValuesSchema.safeParse(tier(10)).success).toBe(true);
    expect(RoutingValuesSchema.safeParse(tier(11)).success).toBe(false);
  });

  it("migrates v0.1 rules with blank or clashing labels, broken patterns and unusable targets", () => {
    const migrated = migrateV1({
      rules: [
        { id: "a", label: "", pattern: "plan", target: "claude/opus" },
        { id: "b", label: "Default", pattern: "docs", target: "codex/gpt" },
        { id: "c", label: "Broken", pattern: "(", target: "claude/sonnet" },
        { id: "d", label: "Loop", pattern: "x", target: "auto-router/auto" },
      ],
      defaultTarget: "auto-router/auto",
      fallbacks: ["codex/gpt", "nonsense target"],
    });
    expect(migrated.tiers.map((tier) => tier.name)).toEqual(["claude/opus", "Default 2", "Default"]);
    expect(migrated.tiers.at(-1)!.entries.map((e) => `${e.provider}/${e.model}`)).toEqual(["codex/gpt"]);
    expect(migrateV1({ rules: "not a list" }).tiers).toHaveLength(3);
  });

  it("migrates empty v0.1 settings to an unconfigured default tier", () => {
    const migrated = migrateV1({});
    expect(isUnconfigured(migrated)).toBe(true);
    expect(migrated.tiers).toHaveLength(1);
  });
});

describe("a quota that just refused a message", () => {
  const tiers = RoutingValuesSchema.parse({
    defaultTierId: "medium",
    tiers: [{ id: "medium", name: "Medium", entries: [entry("antigravity", "gemini-4-neon"), entry("antigravity", "claude-opus-5-5"), entry("codex", "gpt")] }],
  });
  const plan = (spent: string[], usedPct = 95) => planMatched(tiers, matchTier(tiers, "Hello"), {
    hasImages: false, spent, usage: usageMap([{ providerId: "codex", windows: [{ id: "w", label: "Weekly", usedPct }] }]),
  });

  it("is skipped like one over its limit, with the other models of its quota only", () => {
    const { candidates, skipped } = plan(["antigravity:gemini"], 10);
    expect(candidates.map(({ target }) => target)).toEqual(["antigravity/claude-opus-5-5", "codex/gpt"]);
    expect(skipped).toEqual([{ label: "antigravity/gemini-4-neon", reason: "ran out of quota" }]);
  });

  it("is tried last when every model is over its limit", () => {
    expect(plan(["antigravity:gemini", "antigravity:3p"]).candidates.map(({ target }) => target)).toEqual(["codex/gpt", "antigravity/gemini-4-neon", "antigravity/claude-opus-5-5"]);
  });
});

describe("a provider with a recent outage", () => {
  const tiers = RoutingValuesSchema.parse({
    defaultTierId: "medium",
    tiers: [{ id: "medium", name: "Medium", entries: [entry("claude", "opus"), entry("claude", "sonnet"), entry("codex", "gpt")] }],
  });
  const order = (options: Partial<Parameters<typeof planMatched>[2]>) => {
    const plan = planMatched(tiers, matchTier(tiers, "Hello"), { hasImages: false, ...options });
    return [plan.candidates.map(({ target }) => target), plan.notes];
  };

  it("goes last, and is still there when nothing else can start", () => {
    expect(order({ troubled: ["claude"] })).toEqual([["codex/gpt", "claude/opus", "claude/sonnet"], ["claude had an outage in the last 10 minutes, so its models go last."]]);
    expect(order({ troubled: ["codex"] })).toEqual([["claude/opus", "claude/sonnet", "codex/gpt"], []]);
    expect(order({ troubled: ["claude", "codex"] })[0]).toEqual(["claude/opus", "claude/sonnet", "codex/gpt"]);
    const usage = usageMap([{ providerId: "codex", windows: [{ id: "w", label: "Weekly", usedPct: 99 }] }]);
    expect(order({ troubled: ["claude"], usage })[0]).toEqual(["claude/opus", "claude/sonnet"]);
  });

  it("goes last when a chat moves on too", () => {
    const [opus] = tiers.tiers[0]!.entries;
    expect(planNext(tiers, { target: "claude/opus", tierId: "medium", entryId: opus!.id }, { hasImages: false, troubled: ["claude"] }).candidates.map(({ target }) => target))
      .toEqual(["codex/gpt", "claude/sonnet", "claude/opus"]);
  });
});

describe("first run", () => {
  it("treats settings with no model turned on as unconfigured", () => {
    expect(isUnconfigured(RoutingValuesSchema.parse({}))).toBe(true);
    expect(isUnconfigured(values)).toBe(false);
  });

  it("offers enabled providers that may work, in host order, never Auto itself", () => {
    const candidates = firstRunCandidates([
      { provider: "auto-router", status: "ready" },
      { provider: "claude", status: "ready" },
      { provider: "pi", status: "ready", enabled: false },
      { provider: "opencode", status: "unavailable" },
      { provider: "copilot", status: "error" },
      // A fresh daemon reports this until the provider's catalogue is probed.
      { provider: "codex", status: "loading" },
    ]);
    expect(candidates.map((candidate) => candidate.target)).toEqual(["claude", "codex"]);
    expect(FIRST_RUN_REASON).toMatch(/first available provider/);
  });
});
