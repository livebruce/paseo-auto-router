import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { quotaState, usageFromReports, usageMap, type UsageInfo, type UsageReport } from "../shared/catalog";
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

  it("passes on each new reading once, and gives the last one without asking", async () => {
    const { api, listUsage } = host([claude(20)]);
    const seen = vi.fn();
    const readings = new HostReadings(seen);
    expect(readings.lastUsage).toBeNull();
    await readings.usageNow(api);
    await readings.usageNow(api);
    expect(used(readings.lastUsage)).toBe(20);
    expect(seen).toHaveBeenCalledTimes(1);
    expect(listUsage).toHaveBeenCalledTimes(1);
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
    await vi.advanceTimersByTimeAsync(25 * MINUTE);
    const usage = await readings.usageFresh(api);
    expect(quotaState(usage, { provider: "claude", model: "" }, 90)).toMatchObject({ level: "over", age: "from 25 min ago" });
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

describe("dated reports (Paseo 0.23)", () => {
  const NOW = Date.parse("2026-12-30T12:00:00Z");
  const at = (minutes: number) => new Date(NOW - minutes * MINUTE).toISOString();
  const windows = (usedPct: number) => [{ id: "weekly", label: "Weekly", usedPct }];
  const report = (more: Partial<UsageReport>): UsageReport => ({ sourceId: "claude", fetchedAt: at(0), report: { status: "available", windows: windows(20) }, ...more });

  it("uses the newer call when the host has it, and never forces a reading", async () => {
    const list = vi.fn(async () => ({ reports: [report({ successfulAt: at(12) })] }));
    const { api, listUsage } = host([claude(99)]);
    const usage = await new HostReadings().usageNow({ ...api, usage: { list } } as unknown as PaseoApi);
    expect(usage?.get("claude")).toMatchObject({ fetchedAt: at(12), windows: windows(20) });
    expect(list).toHaveBeenCalledExactlyOnceWith();
    expect(listUsage).not.toHaveBeenCalled();
  });

  it("dates a reading by when it was taken, also after a failed try", () => {
    expect(usageFromReports([
      report({ successfulAt: at(12) }),
      report({ sourceId: "codex", report: { status: "error" }, lastSuccessful: { fetchedAt: at(90), report: { windows: windows(70) } } }),
      report({ sourceId: "old", report: { status: "error" }, lastSuccessful: { fetchedAt: at(25 * 60), report: { windows: windows(70) } } }),
      report({ sourceId: "gone", report: { status: "unavailable" }, lastSuccessful: { fetchedAt: at(5), report: { windows: windows(70) } } }),
      report({ sourceId: "manual", report: { status: "not_fetched" } }),
    ], NOW)).toEqual([
      { providerId: "claude", status: "available", windows: windows(20), fetchedAt: at(12) },
      { providerId: "codex", status: "available", windows: windows(70), fetchedAt: at(90) },
      { providerId: "old", status: "error", windows: [], fetchedAt: at(0) },
      { providerId: "gone", status: "unavailable", windows: [], fetchedAt: at(0) },
    ]);
  });

  it("goes by the account the provider itself runs on", () => {
    const work = report({ report: { status: "available", windows: windows(80) }, providerInstances: [{ id: "claude-work" }] });
    const own = report({ providerInstances: [{ id: "claude" }] });
    for (const reports of [[work, own], [own, work]]) expect(usageFromReports(reports, NOW)[0]!.windows).toEqual(windows(20));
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
