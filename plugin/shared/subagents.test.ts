import { describe, expect, it } from "vitest";
import { RoutingValuesSchema } from "./settings";
import { claudeLevel, subagentInstruction, tierLevel } from "./subagents";

const values = RoutingValuesSchema.parse({
  tiers: [
    { id: "simple", name: "Simple", entries: [{ id: "s1", provider: "claude", model: "claude-haiku-5-5" }, { id: "s2", provider: "codex", model: "gpt-6.1-terra" }] },
    { id: "medium", name: "Medium", entries: [{ id: "m1", provider: "claude", model: "claude-sonnet-5-5" }, { id: "m2", provider: "codex", model: "gpt-6.2-sol" }] },
    { id: "complex", name: "Complex", entries: [{ id: "c1", provider: "claude", model: "claude-opus-5-5" }, { id: "c2", provider: "codex", model: "gpt-6.2-astra" }] },
  ],
  defaultTierId: "medium",
});

describe("subagentInstruction", () => {
  it("gives Claude the three aliases, capped at the chat's model", () => {
    const opus = subagentInstruction({ values, target: "claude/claude-opus-5-5", tierId: "complex" })!;
    expect(opus).toContain("`haiku`");
    expect(opus).toContain("`sonnet`");
    expect(opus).toContain("Never choose a model stronger than `opus`");
    expect(opus).toMatch(/If a model is not available, use your own model and say so\./);
    const sonnet = subagentInstruction({ values, target: "claude/claude-sonnet-5-5", tierId: "medium" })!;
    expect(sonnet).not.toContain("`opus`");
    expect(sonnet).toContain("stronger than `sonnet`");
  });

  it("gives nothing when there is no cheaper model to choose", () => {
    expect(subagentInstruction({ values, target: "claude/claude-haiku-5-5", tierId: "simple" })).toBeNull();
    expect(subagentInstruction({ values, target: "claude/claude-fable-5-2" })).toBeNull();
  });

  it("names Codex's own models from the tiers by exact ID", () => {
    const text = subagentInstruction({ values, target: "codex/gpt-6.2-astra", tierId: "complex" })!;
    expect(text).toContain("`gpt-6.1-terra`: finding files");
    expect(text).toContain("`gpt-6.2-sol`: ordinary code edits");
    expect(text).toContain("`gpt-6.2-astra`: design");
    expect(text).toContain("exact model ID");
    const medium = subagentInstruction({ values, target: "codex/gpt-6.2-sol", tierId: "medium" })!;
    expect(medium).not.toContain("gpt-6.2-astra");
  });

  it("fills a level without a model of that provider from the next lower one", () => {
    const sparse = RoutingValuesSchema.parse({
      tiers: [
        { id: "simple", name: "Simple", entries: [{ id: "a", provider: "muse", model: "muse-ember-1.0" }] },
        { id: "medium", name: "Medium", entries: [{ id: "b", provider: "claude", model: "claude-sonnet-5-5" }] },
        { id: "complex", name: "Complex", entries: [{ id: "c", provider: "muse", model: "muse-wonder-1.0" }] },
      ],
      defaultTierId: "medium",
    });
    const text = subagentInstruction({ values: sparse, target: "muse/muse-wonder-1.0", tierId: "complex" })!;
    expect(text).toContain("`muse-ember-1.0`: finding files");
    expect(text).toContain("`muse-ember-1.0`: ordinary code edits");
    expect(text).toContain("`muse-wonder-1.0`: design");
  });

  it("leaves other providers and a switched-off setting alone", () => {
    expect(subagentInstruction({ values, target: "opencode/anthropic/claude-sonnet-5-5" })).toBeNull();
    expect(subagentInstruction({ values, target: "copilot/gpt-6" })).toBeNull();
    expect(subagentInstruction({ values: { ...values, routeSubagents: false }, target: "claude/claude-opus-5-5" })).toBeNull();
  });
});

describe("levels", () => {
  it("reads tier and model levels from their names", () => {
    expect(tierLevel({ id: "t1", name: "Quick fixes" })).toBe(1);
    expect(tierLevel({ id: "planning", name: "Planning" })).toBe(3);
    expect(tierLevel({ id: "docs", name: "Docs" })).toBeNull();
    expect(tierLevel({ id: "docs", name: "Docs" }, { defaultTierId: "docs" })).toBe(2);
    expect(tierLevel({ id: "t2", name: "复杂", level: "auto" })).toBeNull();
    expect(tierLevel({ id: "t2", name: "复杂", level: "complex" })).toBe(3);
    expect(tierLevel({ id: "simple", name: "Simple", level: "medium" })).toBe(2);
    expect(claudeLevel("claude-opus-5-5")).toBe(3);
    expect(claudeLevel("claude-fable-5-2")).toBeNull();
  });
});
