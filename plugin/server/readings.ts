/**
 * Cached readings of the host's providers and usage. The provider list changes rarely and usage
 * slowly, while fetching usage can be slow, so turns reuse recent readings.
 */
import { hostUsage, USAGE_TTL_MS, usageMap, type ProviderInfo, type ProviderMap, type UsageMap } from "../shared/catalog";
import type { PaseoApi } from "./types";

/** After a failed first lookup, or when a quota just ran out, usage is asked for again this soon. */
const USAGE_RETRY_MS = 60_000;
const USAGE_WAIT_MS = 3_000;
/** A usage lookup that has not answered by then counts as failed, so a later one can try again. */
const USAGE_GIVE_UP_MS = 20_000;
/** The provider list changes rarely; a chat's turns reuse one reading for this long. */
const PROVIDERS_TTL_MS = 10_000;

export class HostReadings {
  /** `onUsage` gets each new reading. */
  constructor(private readonly onUsage: (usage: UsageMap) => void = () => undefined) {}

  private providersCache: { at: number; value: ProviderMap } | undefined;
  private usage: { at: number; value: UsageMap | null } | undefined;
  private usageLoad: Promise<UsageMap | null> | undefined;

  /** The host's providers, or the last reading when the host cannot answer; null when there is none. */
  async providers(api: PaseoApi): Promise<ProviderMap | null> {
    const cached = this.providersCache;
    if (cached && Date.now() - cached.at < PROVIDERS_TTL_MS) return cached.value;
    try {
      const snapshot = await api.providers.snapshot();
      const value: ProviderMap = new Map(snapshot.entries.map((entry) => [entry.provider, entry as ProviderInfo]));
      // A provider still probing its models reports none yet, so that reading is not reused.
      if (!snapshot.entries.some((entry) => entry.status === "loading")) this.providersCache = { at: Date.now(), value };
      return value;
    } catch {
      return this.providersCache?.value ?? null;
    }
  }

  /** The last reading, however old, without asking for a new one. */
  get lastUsage(): UsageMap | null {
    return this.usage?.value ?? null;
  }

  /**
   * Usage by provider. A reading is reused for five minutes, and an older one is used while a new one
   * loads, so only the first lookup waits, for at most a few seconds. No reading means usage is
   * unknown, which never blocks a route.
   */
  usageNow(api: PaseoApi): Promise<UsageMap | null> {
    const usage = this.usage;
    if (usage && Date.now() - usage.at < (usage.value ? USAGE_TTL_MS : USAGE_RETRY_MS)) return Promise.resolve(usage.value);
    const load = this.loadUsage(api);
    if (usage) return Promise.resolve(usage.value);
    return Promise.race([load, new Promise<null>((done) => setTimeout(() => done(null), USAGE_WAIT_MS).unref?.())]);
  }

  /**
   * Like `usageNow`, but waits for the new reading instead of using an old one. A turn can run for
   * hours, so the reading from its start says nothing about which model has room when it ends.
   */
  usageFresh(api: PaseoApi): Promise<UsageMap | null> {
    const usage = this.usage;
    if (usage && Date.now() - usage.at < USAGE_RETRY_MS) return Promise.resolve(usage.value);
    return this.loadUsage(api);
  }

  private loadUsage(api: PaseoApi): Promise<UsageMap | null> {
    this.usageLoad ??= Promise.race([
      hostUsage(api).then((entries) => {
        const usage = usageMap(entries, this.usage?.value);
        this.onUsage(usage);
        return usage;
      }),
      new Promise<never>((_, fail) => setTimeout(() => fail(new Error("usage lookup timed out")), USAGE_GIVE_UP_MS).unref?.()),
    ])
      .catch(() => this.usage?.value ?? null)
      .then((value) => {
        this.usage = { at: Date.now(), value };
        this.usageLoad = undefined;
        return value;
      });
    return this.usageLoad;
  }
}
