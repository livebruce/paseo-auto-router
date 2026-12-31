import { describe, expect, it } from "vitest";
import { DEFAULT_TIERS } from "./settings";
import { modelForLevel, suggestTiers } from "./suggest";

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
