import { describe, expect, it } from "vitest";
import { RoutingValuesSchema } from "../shared/settings";
import { FIRST_RUN_REASON, firstRunCandidates, isUnconfigured, parseReroute, planRoutes } from "./routing";

const settings = RoutingValuesSchema.parse({
  rules: [
    { id: "a", label: "Planning", pattern: "\\b(plan|review)\\b", target: "claude/opus" },
    { id: "b", label: "Docs", pattern: "docs?", target: "codex" },
  ],
  defaultTarget: "codex",
  fallbacks: ["claude/sonnet", "codex"],
  textOnlyTargets: ["claude/opus"],
});

describe("planRoutes", () => {
  it("tries matching rules in order, then the default, then fallbacks, once each", () => {
    const plan = planRoutes(settings, "Plan the docs", { hasImages: false });
    expect(plan.candidates.map((candidate) => candidate.target)).toEqual(["claude/opus", "codex", "claude/sonnet"]);
    expect(plan.candidates[0]?.reason).toBe("matched rule “Planning”");
    expect(plan.candidates[1]?.reason).toBe("matched rule “Docs”");
  });

  it("matches case-insensitively and falls through to the default", () => {
    expect(planRoutes(settings, "REVIEW this", { hasImages: false }).candidates[0]?.target).toBe("claude/opus");
    expect(planRoutes(settings, "Fix the bug", { hasImages: false }).candidates[0]).toMatchObject({
      target: "codex",
      provider: "codex",
      reason: "default route",
    });
  });

  it("skips text-only targets for messages with images", () => {
    const plan = planRoutes(settings, "Plan this", { hasImages: true });
    expect(plan.candidates.map((candidate) => candidate.target)).toEqual(["codex", "claude/sonnet"]);
    expect(plan.skipped).toEqual([{ target: "claude/opus", reason: "cannot read images" }]);
  });

  it("moves a reroute away from the current delegate when another target exists", () => {
    const plan = planRoutes(settings, "", { hasImages: false, exclude: "codex" });
    expect(plan.candidates.map((candidate) => candidate.target)).toEqual(["claude/sonnet"]);
  });

  it("keeps the current target when it is the only one", () => {
    const only = RoutingValuesSchema.parse({ defaultTarget: "codex" });
    expect(planRoutes(only, "", { hasImages: false, exclude: "codex" }).candidates.map((c) => c.target)).toEqual(["codex"]);
  });

  it("puts an explicit target first and does not exclude it", () => {
    const plan = planRoutes(settings, "", { hasImages: false, exclude: "codex", explicit: "codex/gpt-5.5" });
    expect(plan.candidates[0]).toMatchObject({ target: "codex/gpt-5.5", reason: "chosen with /reroute" });
  });

  it("returns nothing when Auto is not configured", () => {
    expect(planRoutes(RoutingValuesSchema.parse({}), "hello", { hasImages: false }).candidates).toEqual([]);
  });
});

describe("settings schema", () => {
  it("rejects invalid patterns, malformed targets and routing to Auto itself", () => {
    const result = RoutingValuesSchema.safeParse({
      rules: [{ id: "x", label: "Bad", pattern: "(", target: "Not A Target" }],
      defaultTarget: "auto-router/auto",
    });
    expect(result.success).toBe(false);
    expect(result.error?.issues.map((issue) => issue.path.join("."))).toEqual(
      expect.arrayContaining(["rules.0.pattern", "rules.0.target", "defaultTarget"]),
    );
  });
});

describe("parseReroute", () => {
  const known = new Set(["codex", "claude"]);
  it("reads a leading known target and keeps the instructions' line breaks", () => {
    expect(parseReroute("claude/opus Review it\nthen fix", known)).toEqual({
      target: "claude/opus",
      instructions: "Review it\nthen fix",
    });
  });
  it("treats an unknown first word as instructions", () => {
    expect(parseReroute("review the plan", known)).toEqual({ instructions: "review the plan" });
  });
  it("accepts an empty argument", () => {
    expect(parseReroute("  ", known)).toEqual({ instructions: "" });
  });
});

describe("first run", () => {
  it("treats empty settings as unconfigured, and any route as configured", () => {
    expect(isUnconfigured(RoutingValuesSchema.parse({}))).toBe(true);
    expect(isUnconfigured(RoutingValuesSchema.parse({ defaultTarget: "codex" }))).toBe(false);
    expect(isUnconfigured(settings)).toBe(false);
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
    expect(candidates.every((candidate) => candidate.reason === FIRST_RUN_REASON)).toBe(true);
  });
});
