import { describe, expect, it } from "vitest";
import { modeFromNative, nativeModeLabel, resolveThinking, speedOptions, thinkingFromNative, translateMode } from "./controls";

const claude = { modes: ["plan", "default", "acceptEdits", "auto", "bypassPermissions"], defaultModeId: "default" };
const codex = { modes: ["auto", "auto-review", "full-access"], defaultModeId: "auto" };
const opencode = { modes: ["build", "plan"], defaultModeId: "build" };
const other = { modes: ["normal", "plan"], defaultModeId: "normal" };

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
    expect(translateMode("ask", { modes: [] })).toEqual({ options: {}, effective: "ask" });
    expect(translateMode("plan", { modes: [] }).fallback).toMatch(/has not reported its modes yet, so Plan could not be applied/);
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
    expect(nativeModeLabel(translateMode("ask", { modes: [] }), [])).toBe("");
  });
});
