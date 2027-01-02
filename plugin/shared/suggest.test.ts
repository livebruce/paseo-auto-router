import { describe, expect, it } from "vitest";
import { DEFAULT_TIERS, RoutingValuesSchema } from "./settings";
import { isSuggested, modelForLevel, suggestTiers, withSuggestions } from "./suggest";

const provider = (id: string, models: string[], status = "ready") => ({ provider: id, status, models: models.map((model) => ({ id: model })) });
const claude = provider("claude", ["claude-opus-5-5", "claude-sonnet-5-5", "claude-haiku-5-5"]);
const antigravity = provider("antigravity", ["gemini-4-neon", "gemini-4-flash", "gemini-4-pro"]);

describe("suggested models", () => {
  it.each([
    [claude, "claude-haiku-5-5", "claude-sonnet-5-5", "claude-opus-5-5"],
    // "gemini" holds "mini", which must not make every Gemini model a fast one.
    [antigravity, "gemini-4-flash", "", "gemini-4-pro"],
    [provider("codex", ["gpt-6-sol", "gpt-6-terra", "gpt-6-luna"]), "gpt-6-luna", "gpt-6-terra", "gpt-6-sol"],
    [provider("other", ["something"]), "", "", ""],
  ])("picks by name for each level", (from, fast, medium, strong) => {
    expect([1, 2, 3].map((level) => modelForLevel(from, level as 1 | 2 | 3))).toEqual([fast, medium, strong]);
  });

  it("fills each tier from every available provider, in the host's order", () => {
    const tiers = suggestTiers({ tiers: DEFAULT_TIERS, defaultTierId: "medium" }, [claude, provider("broken", ["x"], "unavailable"), antigravity]);
    expect(tiers.map((tier) => [tier.id, tier.entries.map((entry) => entry.model)])).toEqual([
      ["complex", ["claude-opus-5-5", "gemini-4-pro"]],
      ["medium", ["claude-sonnet-5-5", ""]],
      ["simple", ["claude-haiku-5-5", "gemini-4-flash"]],
    ]);
  });
});

describe("suggestions while tiers are being set up", () => {
  const own = { id: "own", provider: "claude", model: "claude-opus-5-5" };
  const values = (filled: string[], rest: Record<string, unknown> = {}) =>
    RoutingValuesSchema.parse({ tiers: DEFAULT_TIERS.map((tier) => ({ ...tier, entries: filled.includes(tier.id) ? [own] : [] })), defaultTierId: "medium", ...rest });
  const kinds = (result: ReturnType<typeof withSuggestions>) => result?.tiers.map((tier) => tier.entries.map(({ id }) => (isSuggested(id) ? "suggested" : id)));

  it("fills every tier when none has a model", () => {
    expect(kinds(withSuggestions(values([]), [claude, antigravity]))).toEqual([["suggested", "suggested"], ["suggested", "suggested"], ["suggested", "suggested"]]);
  });

  it("leaves the tier that was set up alone and still fills the others", () => {
    expect(kinds(withSuggestions(values(["complex"]), [claude]))).toEqual([["own"], ["suggested"], ["suggested"]]);
  });

  it("stops once the default tier has a model, which then takes an empty tier's chats", () => {
    expect(withSuggestions(values(["medium"]), [claude])).toBeNull();
  });

  it("suggests nothing without an available provider", () => {
    expect(withSuggestions(values([]), [provider("claude", ["x"], "unavailable")])).toBeNull();
  });
});
