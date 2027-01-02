import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { quotaState, usageFromReports, usageMap, type UsageInfo, type UsageReport } from "../shared/catalog";
import { planTier, type PlanOptions } from "../shared/routing";
import { RoutingValuesSchema } from "../shared/settings";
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

  /** A host whose Antigravity reading is `ageHours` old until asked for a new one, which takes `delayMs`. */
  function manualHost(ageHours: number, delayMs = 0) {
    const report = (usedPct: number, hours: number): UsageReport => ({
      id: "agy", sourceId: "antigravity", refresh: "manual", fetchedAt: new Date(Date.now() - hours * 60 * MINUTE).toISOString(),
      report: { status: "available", windows: [{ id: "gemini-weekly", label: "Gemini weekly", usedPct }] },
    });
    const list = vi.fn(async (options?: { forceRefresh?: boolean }) => {
      if (!options?.forceRefresh) return { reports: [report(10, ageHours)] };
      await new Promise((done) => setTimeout(done, delayMs));
      return { reports: [report(95, 0)] };
    });
    const forced = () => list.mock.calls.filter(([options]) => options?.forceRefresh).length;
    return { api: { providers: {}, usage: { list } } as unknown as PaseoApi, forced };
  }
  const gemini = (usage: Awaited<ReturnType<HostReadings["usageNow"]>>) => usage?.get("antigravity")?.windows[0]?.usedPct;
  const SOURCES = new Set(["antigravity"]);

  it("reads a manual source again before it chooses a model by a reading from days ago", async () => {
    const { api, forced } = manualHost(5 * 24);
    const readings = new HostReadings();
    const first = readings.usageToRoute(api, SOURCES);
    await vi.advanceTimersByTimeAsync(10);
    expect(gemini(await first)).toBe(95);
    await readings.usageToRoute(api, SOURCES);
    expect(forced()).toBe(1);
  });

  it("uses the old reading when a new one takes longer than a few seconds", async () => {
    const { api } = manualHost(5 * 24, 10_000);
    const readings = new HostReadings();
    const first = readings.usageToRoute(api, SOURCES);
    await vi.advanceTimersByTimeAsync(3_001);
    expect(gemini(await first)).toBe(10);
    await vi.advanceTimersByTimeAsync(10_000);
    expect(gemini(readings.lastUsage)).toBe(95);
  });

  it("leaves a manual reading from the last hour alone", async () => {
    const { api, forced } = manualHost(0.5);
    expect(gemini(await new HostReadings().usageToRoute(api, SOURCES))).toBe(10);
    expect(forced()).toBe(0);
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

  it("reads again in usageFresh right after a recent passive usageNow, then reuses the fresh reading", async () => {
    const { api, listUsage } = host([claude(20)], [claude(100)]);
    const readings = new HostReadings();
    expect(used(await readings.usageNow(api))).toBe(20);
    await vi.advanceTimersByTimeAsync(2_000);
    expect(used(await readings.usageFresh(api))).toBe(100);
    expect(listUsage).toHaveBeenCalledTimes(2);
    await vi.advanceTimersByTimeAsync(5_000);
    expect(used(await readings.usageFresh(api))).toBe(100);
    expect(listUsage).toHaveBeenCalledTimes(2);
  });

  it("does not let an in-flight passive usageNow overwrite a newer usageFresh reading", async () => {
    let resolveSlow!: (value: { providers: UsageInfo[] }) => void;
    let resolveFresh!: (value: { providers: UsageInfo[] }) => void;
    const listUsage = vi
      .fn()
      .mockImplementationOnce(() => new Promise<{ providers: UsageInfo[] }>((resolve) => (resolveSlow = resolve)))
      .mockImplementationOnce(() => new Promise<{ providers: UsageInfo[] }>((resolve) => (resolveFresh = resolve)));
    const api = { providers: { listUsage } } as unknown as PaseoApi;
    const readings = new HostReadings();
    const passive = readings.usageNow(api);
    const fresh = readings.usageFresh(api);
    resolveFresh({ providers: [claude(100)] });
    expect(used(await fresh)).toBe(100);
    resolveSlow({ providers: [claude(20)] });
    await passive;
    expect(used(readings.lastUsage)).toBe(100);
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
  beforeEach(() => void vi.useFakeTimers({ now: NOW }));
  afterEach(() => void vi.useRealTimers());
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
    for (const reports of [[work, own], [own, work]]) {
      const usage = usageMap(usageFromReports(reports, NOW), null, NOW);
      expect(usage.get("claude")?.windows).toEqual(windows(20));
      expect(usage.get("claude-work")?.windows).toEqual(windows(80));
    }
  });

  const entry = (provider: string, model = "") => ({ id: `${provider}/${model}`, provider, model, thinking: "", readsImages: true, enabled: true, quotaThreshold: null });
  const routeOf = (reports: UsageReport[], entries: ReturnType<typeof entry>[], more: Partial<PlanOptions> = {}, pick: "order" | "balance" = "balance") => {
    const values = RoutingValuesSchema.parse({ tiers: [{ id: "t", name: "T", pick, entries }], defaultTierId: "t" });
    return planTier(values, values.tiers[0]!, "test", { hasImages: false, usage: usageMap(usageFromReports(reports, NOW), null, NOW), now: NOW, ...more }).candidates;
  };
  const account = (id: string, usedPct: number, providers: string[], sourceId = "claude") =>
    report({ id, sourceId, report: { status: "available", windows: windows(usedPct) }, providerInstances: providers.map((provider) => ({ id: provider })) });

  it("routes by the usage of the account that each provider runs on", () => {
    const entries = [entry("claude-work", "opus"), entry("claude", "opus")];
    expect(routeOf([account("home", 20, ["claude"]), account("work", 99, ["claude-work"])], entries).map(({ provider }) => provider)).toEqual(["claude"]);
  });

  it("reads OpenCode Go, and a Claude plan that OpenCode uses, each for its own models only", () => {
    const reports = [account("home", 99, ["claude", "opencode"]), account("go", 30, ["opencode"], "opencode-go")];
    const usage = usageMap(usageFromReports(reports, NOW), null, NOW);
    const state = (provider: string, model: string) => quotaState(usage, { provider, model }, 90).level;
    expect(state("claude", "opus")).toBe("over");
    expect(state("opencode", "anthropic/claude-opus-5-6")).toBe("over");
    expect(state("opencode", "opencode-go/glm-5")).toBe("ok");
    expect(state("opencode", "openai/gpt-6")).toBe("unknown");
    // A failed reading of one account leaves the other's alone.
    const later = usageMap(usageFromReports([{ ...reports[0]!, report: { status: "error" } }, reports[1]!], NOW), usage, NOW);
    expect(quotaState(later, { provider: "opencode", model: "anthropic/claude-opus-5-6" }, 90).level).toBe("over");
  });

  it("treats two providers on one account as one quota", () => {
    const reports = [account("shared", 20, ["claude", "claude-fast"]), account("other", 50, ["codex"], "codex")];
    const entries = [entry("claude-fast", "opus"), entry("claude", "opus"), entry("codex", "gpt")];
    expect(routeOf(reports, entries, { spent: ["claude"] }).map(({ provider }) => provider)).toEqual(["codex"]);
    // Thirty chats on one of them have used the other's share too.
    expect(routeOf(reports, entries, { sentSince: (quota) => (quota === "claude" ? 30 : 0) })[0]!.provider).toBe("codex");
    expect(routeOf(reports, entries)[0]!.provider).toBe("claude-fast");
  });

  it("asks a manual source again for a provider that only runs on its account", async () => {
    const work = report({ id: "antigravity:work", sourceId: "antigravity", refresh: "manual", providerInstances: [{ id: "antigravity-work" }], report: { status: "not_fetched" } });
    const list = vi.fn(async (_options?: unknown) => ({ reports: [work] }));
    await new HostReadings().usageFresh({ ...host([]).api, usage: { list } } as unknown as PaseoApi, new Set(["antigravity-work"]));
    expect(list).toHaveBeenNthCalledWith(2, { reportIds: ["antigravity:work"], forceRefresh: true });
  });

  it("never forces manual sources during passive usageNow", async () => {
    const list = vi.fn(async () => ({
      reports: [
        report({ id: "antigravity:acc1", sourceId: "antigravity", refresh: "manual", report: { status: "not_fetched" } }),
        report({ id: "antigravity:acc2", sourceId: "antigravity", refresh: "manual", successfulAt: at(25), report: { status: "available", windows: windows(10) } }),
      ],
    }));
    const { api } = host([claude(99)]);
    await new HostReadings().usageNow({ ...api, usage: { list } } as unknown as PaseoApi);
    expect(list).toHaveBeenCalledExactlyOnceWith();
  });

  it("refreshes unfetched or stale manual reports for requested providers in usageFresh", async () => {
    const geminiWindows = [
      { id: "gemini-5h", label: "Gemini · 5h", usedPct: 13, resetsAt: "2027-01-05T00:00:00Z" },
      { id: "3p-5h", label: "Claude and GPT · 5h", usedPct: 38, resetsAt: "2027-01-05T00:00:00Z" },
    ];
    for (const initial of [
      report({ id: "antigravity:acc1", sourceId: "antigravity", refresh: "manual", report: { status: "not_fetched" } }),
      report({ id: "antigravity:acc1", sourceId: "antigravity", refresh: "manual", successfulAt: at(21), report: { status: "available", windows: windows(10) } }),
    ]) {
      const list = vi.fn(async (options?: { reportIds?: string[]; forceRefresh?: boolean }) => {
        if (options?.forceRefresh) {
          return {
            reports: [
              report({ id: "antigravity:acc1", sourceId: "antigravity", refresh: "manual", successfulAt: at(0), report: { status: "available", windows: geminiWindows } }),
            ],
          };
        }
        return { reports: [initial] };
      });
      const { api } = host([]);
      const usage = await new HostReadings().usageFresh({ ...api, usage: { list } } as unknown as PaseoApi, new Set(["antigravity"]));
      expect(list).toHaveBeenCalledTimes(2);
      expect(list).toHaveBeenNthCalledWith(1);
      expect(list).toHaveBeenNthCalledWith(2, { reportIds: ["antigravity:acc1"], forceRefresh: true });
      const state = quotaState(usage, { provider: "antigravity", model: "gemini-4-carbon" }, 90);
      expect(state).toMatchObject({ level: "ok" });
      expect(state.age).toBeUndefined();
    }
  });

  it("does not force-refresh manual reports that are fresh, disabled, or unrequested", async () => {
    const list = vi.fn(async () => ({
      reports: [
        report({ id: "antigravity:fresh", sourceId: "antigravity", refresh: "manual", successfulAt: at(19), report: { status: "available", windows: windows(10) } }),
        report({ id: "other:disabled", sourceId: "other", refresh: "manual", defaultEnabled: false, report: { status: "not_fetched" } }),
        report({ id: "unrequested:old", sourceId: "unrequested", refresh: "manual", successfulAt: at(30), report: { status: "available", windows: windows(10) } }),
      ],
    }));
    const { api } = host([]);
    await new HostReadings().usageFresh({ ...api, usage: { list } } as unknown as PaseoApi, new Set(["antigravity", "other"]));
    expect(list).toHaveBeenCalledExactlyOnceWith();
  });

  it("refreshes only the own account when multiple manual accounts exist", async () => {
    const work = report({ id: "antigravity:work", sourceId: "antigravity", refresh: "manual", providerInstances: [{ id: "antigravity-work" }], report: { status: "not_fetched" } });
    const own = report({ id: "antigravity:own", sourceId: "antigravity", refresh: "manual", providerInstances: [{ id: "antigravity" }], report: { status: "not_fetched" } });
    const list = vi.fn(async (options?: { reportIds?: string[]; forceRefresh?: boolean }) =>
      options?.forceRefresh
        ? { reports: [{ ...own, successfulAt: at(0), report: { status: "available", windows: windows(12) } }] }
        : { reports: [work, own] },
    );
    const { api } = host([]);
    const usage = await new HostReadings().usageFresh({ ...api, usage: { list } } as unknown as PaseoApi, new Set(["antigravity"]));
    expect(list).toHaveBeenCalledTimes(2);
    expect(list).toHaveBeenNthCalledWith(2, { reportIds: ["antigravity:own"], forceRefresh: true });
    expect(usage?.get("antigravity")?.windows).toEqual(windows(12));
  });

  it("falls back to initial reports if manual forceRefresh fails", async () => {
    const initial = report({ id: "antigravity:acc1", sourceId: "antigravity", refresh: "manual", successfulAt: at(25), report: { status: "available", windows: windows(15) } });
    const list = vi.fn(async (options?: { reportIds?: string[]; forceRefresh?: boolean }) => {
      if (options?.forceRefresh) throw new Error("refresh failed");
      return { reports: [initial] };
    });
    const { api } = host([]);
    const usage = await new HostReadings().usageFresh({ ...api, usage: { list } } as unknown as PaseoApi, new Set(["antigravity"]));
    expect(list).toHaveBeenCalledTimes(2);
    expect(usage?.get("antigravity")?.windows).toEqual(windows(15));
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
