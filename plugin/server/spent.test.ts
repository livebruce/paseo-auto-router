import { describe, expect, it } from "vitest";
import { usageMap } from "../shared/catalog";
import { resetsInMs, SPENT_FOR_MS, SpentQuotas } from "./spent";

const MINUTE = 60_000;

describe("quotas that refused a message", () => {
  it.each([
    ["Individual quota reached. Resets in 59m32s.", 59 * MINUTE + 32_000],
    ["limit reached. Resets in 1d2h3m", (26 * 60 + 3) * MINUTE],
    ["Try again in 2 hours", 120 * MINUTE],
    ["You've hit your usage limit", undefined],
  ])("reads the reset from “%s”", (error, ms) => expect(resetsInMs(error)).toBe(ms));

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
