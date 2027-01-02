import { describe, expect, it } from "vitest";
import { isSpent, usageMap } from "../shared/catalog";
import { refusedQuota } from "./quota-failure";
import { resetsInMs, SPENT_FOR_MS, SpentQuotas } from "./spent";

const MINUTE = 60_000;

describe("quotas that refused a message", () => {
  it.each([
    ["Individual quota reached. Resets in 59m32s.", 59 * MINUTE + 32_000],
    ["limit reached. Resets in 1d2h3m", (26 * 60 + 3) * MINUTE],
    ["Try again in 2 hours", 120 * MINUTE],
    ["You've hit your usage limit", undefined],
    ["Try again in 3 hours 50 minutes.", 230 * MINUTE],
    ["try again in 2 days and 1 hour", 49 * 60 * MINUTE],
    ["the service resets ion 5", undefined],
  ])("reads the reset from “%s”", (error, ms) => expect(resetsInMs(error)).toBe(ms));

  const at = (text: string) => Date.parse(text);
  it.each([
    // Los Angeles is eight hours behind in winter.
    ["You've hit your session limit · resets 1:20pm (America/Los_Angeles)", "2027-01-01T18:00:00Z", "2027-01-01T21:20:00Z"],
    ["You've hit your session limit · resets 1:20pm (America/Los_Angeles)", "2027-01-01T22:00:00Z", "2027-01-02T21:20:00Z"],
    ["You've hit your session limit · resets 12am (America/Los_Angeles)", "2027-01-01T18:00:00Z", "2027-01-02T08:00:00Z"],
    ["You've hit your weekly limit · resets Jan 5, 3pm (America/Los_Angeles)", "2027-01-01T18:00:00Z", "2027-01-05T23:00:00Z"],
    ["You've hit your weekly limit · resets Jan 5, 3pm (America/Los_Angeles)", "2026-12-31T18:00:00Z", "2027-01-05T23:00:00Z"],
    // The clocks go forward on the 14th.
    ["You've hit your weekly limit · resets Mar 15, 3pm (America/Los_Angeles)", "2027-03-12T18:00:00Z", "2027-03-15T22:00:00Z"],
    // It has just come.
    ["You've hit your session limit · resets 1:20pm (America/Los_Angeles)", "2027-01-01T21:21:00Z", "2027-01-01T21:21:00Z"],
  ])("reads a time of day with its zone: %s, at %s", (error, now, reset) => expect(resetsInMs(error, at(now))).toBe(at(reset) - at(now)));

  it("reads Codex's times by this computer's clock", () => {
    const now = new Date(2027, 0, 1, 10, 0).getTime();
    expect(resetsInMs("or try again at 9:00 PM.", now)).toBe(new Date(2027, 0, 1, 21, 0).getTime() - now);
    expect(resetsInMs("or try again at Jan 5th, 2027 3:42 PM.", now)).toBe(new Date(2027, 0, 5, 15, 42).getTime() - now);
    expect(resetsInMs("resets 3pm (Nowhere/Land)", now)).toBeUndefined();
  });

  it("keeps one model's own limit apart from its provider's quota", () => {
    const opus = refusedQuota("claude", "claude-opus-5-6", "You've hit your Opus weekly limit · resets 3pm");
    const spark = refusedQuota("codex", "gpt-5.3-codex-spark", "You’ve hit your usage limit for GPT-5.3-Codex-Spark. Switch to another model now, or try again at 3:42 PM.");
    expect([opus, spark]).toEqual(["claude#Opus", "codex#GPT-5.3-Codex-Spark"]);
    expect(isSpent([opus, spark], "claude", "claude-opus-5-6")).toBe(true);
    expect(isSpent([opus, spark], "claude", "claude-sonnet-5-6")).toBe(false);
    expect(isSpent([opus, spark], "codex", "gpt-6-luna")).toBe(false);
    for (const text of ["You've hit your session limit", "You've hit your weekly limit", "You've hit your 5-hour limit", "You’ve hit your usage limit. Upgrade to Pro", "You've hit your Sonnet weekly limit"]) {
      expect(refusedQuota("claude", "claude-opus-5-6", text)).toBe("claude");
    }
    expect(refusedQuota("antigravity", "gemini-4-pro", "Individual quota reached.")).toBe("antigravity:gemini");
    const spent = new SpentQuotas();
    spent.add(opus, undefined, 0);
    spent.worked("claude", 1_000, "claude-sonnet-5-6");
    expect(spent.recent(2_000)).toEqual([opus]);
    const read = (label: string) => usageMap([{ providerId: "claude", fetchedAt: new Date(15 * MINUTE).toISOString(), windows: [{ id: "x", label, usedPct: 5 }] }]);
    spent.read(read("Weekly"));
    expect(spent.recent(2_000)).toEqual([opus]);
    spent.read(read("Weekly · Opus"));
    expect(spent.recent(2_000)).toEqual([]);
  });

  it("counts one until the reset it names, or for ten minutes", () => {
    const spent = new SpentQuotas();
    spent.add("claude", "You've hit your usage limit", 0);
    spent.add("antigravity:gemini", "Resets in 1h", 0);
    expect(spent.recent(SPENT_FOR_MS - 1)).toEqual(["claude", "antigravity:gemini"]);
    expect(spent.recent(SPENT_FOR_MS)).toEqual(["antigravity:gemini"]);
    expect(spent.recent(60 * MINUTE)).toEqual([]);
  });

  it("forgets one only for a turn that began after the refusal", () => {
    const spent = new SpentQuotas();
    spent.add("claude", undefined, 1_000);
    spent.worked("claude", 500);
    expect(spent.has("claude", 2_000)).toBe(true);
    spent.worked("claude", 1_500);
    expect(spent.has("claude", 2_000)).toBe(false);
  });

  it("believes a later reading of that quota that shows room, and no other", () => {
    const read = (minutes: number, gemini: number) => usageMap([{
      providerId: "antigravity", fetchedAt: new Date(minutes * MINUTE).toISOString(),
      windows: [{ id: "gemini-5h", label: "Gemini", usedPct: gemini }, { id: "3p-5h", label: "Claude and GPT", usedPct: 10 }],
    }]);
    const spent = new SpentQuotas();
    spent.add("antigravity:gemini", "Resets in 5h", 0);
    spent.read(read(5, 20));
    spent.read(read(15, 99));
    expect(spent.has("antigravity:gemini", 20 * MINUTE)).toBe(true);
    spent.read(read(15, 20));
    expect(spent.has("antigravity:gemini", 20 * MINUTE)).toBe(false);
  });
});
