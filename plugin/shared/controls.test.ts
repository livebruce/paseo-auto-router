import { describe, expect, it } from "vitest";
import { modeFromNative, nativeModeLabel, raisedThinking, resolveThinking, speedOptions, thinkingFromNative, translateMode } from "./controls";

const claude = { providerId: "claude", modes: ["plan", "default", "acceptEdits", "auto", "bypassPermissions"], defaultModeId: "default" };
const codex = { providerId: "codex", modes: ["auto", "auto-review", "full-access"], defaultModeId: "auto" };
const opencode = { providerId: "opencode", modes: ["build", "plan"], defaultModeId: "build" };
const other = { providerId: "other", modes: ["normal", "plan"], defaultModeId: "normal" };

const antigravity = { providerId: "antigravity", modes: ["default", "accept-edits", "plan", "full-access"], defaultModeId: "full-access" };

describe("raisedThinking", () => {
  it.each([
    ["low", ["low", "medium", "high", "xhigh", "max"], "medium"],
    ["medium", ["low", "medium", "high", "xhigh", "max"], "high"],
    ["high", ["low", "medium", "high", "xhigh", "max"], undefined],
    ["xhigh", ["low", "high", "xhigh"], undefined],
    ["low", ["high", "low"], "high"],
    ["medium", ["medium", "xhigh"], undefined],
    ["own-level", ["own-level", "high"], undefined],
    [null, ["low", "high"], undefined],
  ])("goes from %s, among %j, to %s", (current, offered, next) => {
    expect(raisedThinking(current, offered)).toBe(next);
  });
});

describe("Antigravity controls", () => {
  it.each([
    ["ask", "default", "ask"],
    ["accept-edits", "accept-edits", "accept-edits"],
    ["auto-review", "default", "ask"],
    ["full-access", "full-access", "full-access"],
    ["plan", "plan", "plan"],
  ] as const)("translates %s without Codex options", (requested, modeId, effective) => {
    const translated = translateMode(requested, antigravity);
    expect(translated).toMatchObject({ modeId, options: {}, effective });
    expect(Boolean(translated.fallback)).toBe(requested !== effective);
    expect(modeFromNative(modeId, { plan_mode: true }, antigravity)).toBe(effective);
    expect(speedOptions("fast", antigravity)).toEqual({});
  });

  it("uses an approval-gated mode when a requested mode is missing", () => {
    const modes = { ...antigravity, modes: ["default", "full-access"] };
    expect(translateMode("accept-edits", modes)).toMatchObject({ modeId: "default", effective: "ask" });
    expect(translateMode("plan", modes)).toMatchObject({ modeId: "default", effective: "ask" });
    expect(translateMode("ask", { ...modes, modes: [] }).modeId).toBe("default");
    expect(translateMode("ask", { ...modes, modes: ["plan", "full-access"] }).modeId).toBe("plan");
    expect(() => translateMode("ask", { ...modes, modes: ["full-access"] })).toThrow(/approval-gated mode/);
  });

  it("does not infer Codex options from another provider's mode IDs", () => {
    const provider = { providerId: "another-provider", modes: ["default", "auto-review", "full-access"], defaultModeId: "default" };
    expect(translateMode("auto-review", provider)).toEqual({ modeId: "auto-review", options: {}, effective: "auto-review" });
    expect(speedOptions("fast", provider)).toEqual({});
  });
});

describe("translateMode", () => {
  it("maps every Auto mode onto Claude's own", () => {
    expect(translateMode("ask", claude)).toEqual({ modeId: "default", options: {}, effective: "ask" });
    expect(translateMode("accept-edits", claude).modeId).toBe("acceptEdits");
    expect(translateMode("auto-review", claude).modeId).toBe("auto");
    expect(translateMode("full-access", claude).modeId).toBe("bypassPermissions");
    expect(translateMode("plan", claude).modeId).toBe("plan");
  });

  it("plans on Codex with its Plan toggle and falls back to the safer mode for Accept edits", () => {
    expect(translateMode("plan", codex)).toEqual({ modeId: "auto", options: { plan_mode: true }, effective: "plan" });
    expect(translateMode("full-access", codex)).toEqual({ modeId: "full-access", options: { plan_mode: false }, effective: "full-access" });
    expect(translateMode("accept-edits", codex)).toEqual({
      modeId: "auto",
      options: { plan_mode: false },
      effective: "ask",
      fallback: "Accept edits is not offered here, so it runs with Ask",
    });
  });

  it("gives OpenCode full access through Auto-accept and never anything more permissive than asked", () => {
    expect(translateMode("full-access", opencode)).toEqual({ modeId: "build", options: { auto_accept: true }, effective: "full-access" });
    const review = translateMode("auto-review", opencode);
    expect(review).toMatchObject({ modeId: "build", options: { auto_accept: false }, effective: "ask" });
    expect(review.fallback).toMatch(/Auto-review is not offered here, so it runs with Ask/);
    expect(translateMode("plan", opencode).modeId).toBe("plan");
  });

  it("keeps an unknown provider on its default mode unless it offers the mode by name", () => {
    expect(translateMode("ask", other)).toEqual({ modeId: "normal", options: {}, effective: "ask" });
    expect(translateMode("plan", other).modeId).toBe("plan");
    expect(translateMode("full-access", other)).toMatchObject({ modeId: "normal", effective: "ask" });
  });
});

describe("translateMode with unknown modes", () => {
  it("keeps the provider's default and says why", () => {
    expect(translateMode("ask", { providerId: "other", modes: [] })).toEqual({ options: {}, effective: "ask" });
    expect(translateMode("plan", { providerId: "other", modes: [] }).fallback).toMatch(/has not reported its modes yet, so Plan could not be applied/);
  });
});

describe("modeFromNative", () => {
  it("reads back what an existing delegate runs with", () => {
    expect(modeFromNative("bypassPermissions", {}, claude)).toBe("full-access");
    expect(modeFromNative("default", {}, claude)).toBe("ask");
    expect(modeFromNative("auto", { plan_mode: true }, codex)).toBe("plan");
    expect(modeFromNative("auto", {}, codex)).toBe("ask");
    expect(modeFromNative("build", { auto_accept: true }, opencode)).toBe("full-access");
    expect(modeFromNative("something-new", {}, claude)).toBe("ask");
  });
});

describe("speedOptions", () => {
  it("sets Codex's service tier and nothing elsewhere", () => {
    expect(speedOptions("fast", codex)).toEqual({ service_tier: "priority" });
    expect(speedOptions("normal", codex)).toEqual({ service_tier: "default" });
    expect(speedOptions("fast", claude)).toEqual({});
  });
});

describe("resolveThinking", () => {
  const claudeLevels = ["low", "medium", "high", "xhigh", "max"];
  it("uses the entry's thinking for Auto, else Medium", () => {
    expect(resolveThinking("auto", "high", claudeLevels)).toEqual({ id: "high" });
    expect(resolveThinking("auto", "", claudeLevels)).toEqual({ id: "medium" });
    expect(resolveThinking("auto", "", ["low", "medium", "high", "xhigh", "max", "ultra"])).toEqual({ id: "medium" });
  });

  it("lets an explicit level override the entry", () => {
    expect(resolveThinking("low", "high", claudeLevels)).toEqual({ id: "low" });
  });

  it("steps down to the nearest lower level the model offers", () => {
    expect(resolveThinking("max", "", ["default", "low", "medium", "high"])).toEqual({ id: "high", stepDown: "Max not offered" });
    expect(resolveThinking("medium", "", ["low", "high"])).toEqual({ id: "low", stepDown: "Medium not offered" });
    expect(resolveThinking("low", "", ["high", "max"])).toEqual({ id: "high", stepDown: "Low not offered" });
  });

  it("passes an explicit level as is when the model's list is unknown, and nothing when it has none", () => {
    expect(resolveThinking("high", "", null)).toEqual({ id: "high" });
    expect(resolveThinking("auto", "", null)).toEqual({});
    expect(resolveThinking("high", "", [])).toEqual({});
  });
});

describe("thinkingFromNative", () => {
  it("shows Auto for the entry's own level and an explicit level otherwise", () => {
    expect(thinkingFromNative("high", "high")).toBe("auto");
    expect(thinkingFromNative("low", "high")).toBe("low");
    expect(thinkingFromNative("ultra", "")).toBe("auto");
  });
});

describe("nativeModeLabel", () => {
  it("names the provider's mode and the toggles Auto set", () => {
    const modes = [{ id: "auto", label: "Default" }, { id: "full-access", label: "Full access" }];
    expect(nativeModeLabel(translateMode("plan", codex), modes)).toBe("“Default” with Plan mode on");
    expect(nativeModeLabel(translateMode("full-access", codex), modes)).toBe("“Full access”");
    expect(nativeModeLabel(translateMode("full-access", opencode), [{ id: "build" }])).toBe("“build” with Auto-accept on");
    expect(nativeModeLabel(translateMode("ask", { providerId: "other", modes: [] }), [])).toBe("");
  });
});
