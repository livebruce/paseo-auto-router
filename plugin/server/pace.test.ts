import { describe, expect, it } from "vitest";
import { usageMap, type UsageInfo } from "../shared/catalog";
import { QuotaPace } from "./pace";

const NOW = Date.parse("2026-12-30T12:00:00Z");
const MINUTE = 60_000;
const RESET = NOW + 180 * MINUTE;
/** A reading taken `minute` minutes in. */
const reading = (minute: number, usedPct: number, resetsAt = RESET): ReturnType<typeof usageMap> => usageMap([
  { providerId: "claude", fetchedAt: new Date(NOW + minute * MINUTE).toISOString(), windows: [
    { id: "five_hour", label: "Session", usedPct, durationSeconds: 18_000, resetsAt: new Date(resetsAt).toISOString() },
    { id: "weekly", label: "Weekly", usedPct, durationSeconds: 604_800 },
  ] } satisfies UsageInfo,
]);
const at = (minute: number) => NOW + minute * MINUTE;

describe("how fast a quota fills", () => {
  it("learns the pace of a short window from readings in a row", () => {
    const pace = new QuotaPace();
    expect(pace.add(reading(0, 4), at(0))).toEqual([]);
    expect(pace.add(reading(10, 24), at(10))).toEqual([{ quota: "claude", window: "five_hour", rose: 20, ms: 10 * MINUTE, at: at(10) }]);
    expect(pace.perHour("claude", "five_hour", at(10))).toBe(120);
    expect(pace.perHour("claude", "weekly", at(10))).toBeUndefined();
  });

  it("says nothing from too little time or use", () => {
    const short = new QuotaPace();
    short.add(reading(0, 4), at(0));
    short.add(reading(5, 30), at(5));
    expect(short.perHour("claude", "five_hour", at(5))).toBeUndefined();
    const little = new QuotaPace();
    little.add(reading(0, 4), at(0));
    little.add(reading(30, 7), at(30));
    expect(little.perHour("claude", "five_hour", at(30))).toBeUndefined();
  });

  it("leaves out a repeated reading, idle time, a reset and a long gap", () => {
    const pace = new QuotaPace();
    pace.add(reading(0, 10), at(0));
    expect(pace.add(reading(0, 10), at(5))).toEqual([]);
    expect(pace.add(reading(10, 10), at(10))).toEqual([]);
    expect(pace.add(reading(200, 40), at(200))).toEqual([]);
    pace.clear(at(205));
    pace.add(reading(210, 50, at(215)), at(210));
    expect(pace.add(reading(220, 60, at(500)), at(220))).toEqual([]);
  });

  it("discards the baseline and any pending history when cleared", async () => {
    const pace = new QuotaPace(async () => [{ quota: "claude", window: "five_hour", rose: 30, ms: 15 * MINUTE, at: NOW }]);
    pace.add(reading(0, 10), at(0));
    pace.clear(at(12));
    await Promise.resolve();
    pace.add(reading(0, 10), at(13));
    expect(pace.add(reading(15, 40), at(15))).toEqual([]);
    expect(pace.perHour("claude", "five_hour", at(15))).toBeUndefined();
  });

  it("starts from the log, forgets after a week and can be cleared", async () => {
    const pace = new QuotaPace(async () => [{ quota: "claude", window: "five_hour", rose: 30, ms: 30 * MINUTE, at: NOW }]);
    await new Promise((done) => setTimeout(done, 1));
    expect(pace.perHour("claude", "five_hour", at(1))).toBe(60);
    expect(pace.perHour("claude", "five_hour", at(8 * 24 * 60))).toBeUndefined();
    pace.clear();
    expect(pace.list()).toEqual([]);
  });
});
