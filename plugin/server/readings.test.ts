import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { quotaState, usageMap, type UsageInfo } from "../shared/catalog";
import { HostReadings } from "./readings";
import type { PaseoApi } from "./types";

const MINUTE = 60_000;
const claude = (usedPct: number, more: Partial<UsageInfo> = {}): UsageInfo => ({
  providerId: "claude", status: "available", windows: [{ id: "weekly", label: "Weekly", usedPct, resetsAt: "2027-01-05T00:00:00Z" }], ...more,
});
const refused: UsageInfo = { providerId: "claude", status: "error", windows: [] };
const codex: UsageInfo = { providerId: "codex", status: "available", windows: [{ id: "weekly", label: "Weekly", usedPct: 10 }] };

/** A host that gives `answers` in turn, then the last one again. */
function host(...answers: Array<UsageInfo[] | Error>) {
  const listUsage = vi.fn(async () => {
    const answer = answers.length > 1 ? answers.shift()! : answers[0]!;
    if (answer instanceof Error) throw answer;
    return { providers: answer };
  });
  return { api: { providers: { listUsage } } as unknown as PaseoApi, listUsage };
}
const used = (usage: Awaited<ReturnType<HostReadings["usageNow"]>>) => usage?.get("claude")?.windows[0]?.usedPct;

describe("usage readings", () => {
  beforeEach(() => void vi.useFakeTimers({ now: Date.parse("2026-12-30T12:00:00Z") }));
  afterEach(() => void vi.useRealTimers());

  it("asks the host at most every five minutes, however many turns need usage", async () => {
    const { api, listUsage } = host([claude(20)]);
    const readings = new HostReadings();
    for (let minute = 0; minute < 60; minute++) {
      await Promise.all([readings.usageNow(api), readings.usageNow(api)]);
      await vi.advanceTimersByTimeAsync(MINUTE);
    }
    expect(listUsage).toHaveBeenCalledTimes(12);
  });

  it("reads again soon when a quota just ran out", async () => {
    const { api, listUsage } = host([claude(20)], [claude(100)]);
    const readings = new HostReadings();
    await readings.usageNow(api);
    await vi.advanceTimersByTimeAsync(2 * MINUTE);
    expect(used(await readings.usageFresh(api))).toBe(100);
    expect(listUsage).toHaveBeenCalledTimes(2);
  });

  it("keeps a provider's last reading, with its age, while the provider refuses requests", async () => {
    const { api } = host([claude(95), codex], [refused, codex]);
    const readings = new HostReadings();
    await readings.usageNow(api);
    await vi.advanceTimersByTimeAsync(20 * MINUTE);
    const usage = await readings.usageFresh(api);
    expect(quotaState(usage, { provider: "claude", model: "" }, 90)).toMatchObject({ level: "over", age: "from 20 min ago" });
    expect(quotaState(usage, { provider: "codex", model: "" }, 90).age).toBeUndefined();
  });

  it("tries again after a minute when it has no reading at all", async () => {
    const { api, listUsage } = host(new Error("starting"), [claude(20)]);
    const readings = new HostReadings();
    expect(await readings.usageNow(api)).toBeNull();
    await readings.usageNow(api);
    expect(listUsage).toHaveBeenCalledTimes(1);
    await vi.advanceTimersByTimeAsync(MINUTE);
    await readings.usageNow(api);
    await vi.advanceTimersByTimeAsync(0);
    expect(used(await readings.usageNow(api))).toBe(20);
  });
});

describe("usageMap", () => {
  const NOW = Date.parse("2026-12-30T12:00:00Z");

  it("keeps the first date through several failures, and drops a reading after a day", () => {
    const first = usageMap([claude(50)], null, NOW);
    const second = usageMap([refused], first, NOW + 10 * MINUTE);
    const third = usageMap([refused], second, NOW + 60 * MINUTE);
    expect(third.get("claude")?.fetchedAt).toBe(new Date(NOW).toISOString());
    expect(usageMap([refused], third, NOW + 25 * 60 * MINUTE).has("claude")).toBe(false);
  });

  it("does not keep a reading for a login that is gone, or over another account that was read", () => {
    const first = usageMap([claude(50)], null, NOW);
    expect(usageMap([], first, NOW).has("claude")).toBe(false);
    expect(usageMap([{ ...refused, status: "unavailable" }], first, NOW).get("claude")?.windows).toEqual([]);
    expect(usageMap([claude(70), refused], first, NOW).get("claude")?.windows[0]?.usedPct).toBe(70);
  });
});
