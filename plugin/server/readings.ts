/**
 * Cached readings of the host's providers and usage. The provider list changes rarely and usage
 * slowly, while fetching usage can be slow, so turns reuse recent readings.
 */
import { hostUsage, USAGE_TTL_MS, usageMap, usageReadAt, type ProviderInfo, type ProviderMap, type UsageMap } from "../shared/catalog";
import type { PaseoApi } from "./types";

/** After a failed first lookup, or when a quota just ran out, usage is asked for again this soon. */
const USAGE_RETRY_MS = 60_000;
const USAGE_WAIT_MS = 3_000;
/** A usage lookup that has not answered by then counts as failed, so a later one can try again. */
const USAGE_GIVE_UP_MS = 20_000;
/** A source that Paseo reads only on request is read again for a new chat when its reading is older than this, and asked at most this often. */
export const MANUAL_MAX_AGE_MS = 60 * 60_000;
/** The provider list changes rarely; a chat's turns reuse one reading for this long. */
const PROVIDERS_TTL_MS = 10_000;

function coveredBy(have: true | Set<string> | undefined, want: boolean | ReadonlySet<string>): boolean {
  if (!want) return true;
  if (have === true) return true;
  if (!have || want === true) return false;
  return [...want].every((id) => have.has(id));
}

function mergeManual(existing: true | Set<string> | undefined, added: true | ReadonlySet<string>): true | Set<string> {
  if (existing === true || added === true) return true;
  return new Set([...(existing ?? []), ...added]);
}

export class HostReadings {
  /** `onUsage` gets each new reading. */
  constructor(private readonly onUsage: (usage: UsageMap) => void = () => undefined) {}

  private providersCache: { at: number; value: ProviderMap } | undefined;
  private usage: { at: number; value: UsageMap | null } | undefined;
  private usageLoad: Promise<UsageMap | null> | undefined;
  private freshAt: number | undefined;
  private freshManual: true | Set<string> | undefined;
  private freshLoad: { manual: true | Set<string>; promise: Promise<UsageMap | null> } | undefined;
  private manualAskedAt = -Infinity;
  private usageSeq = 0;
  private appliedSeq = 0;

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
    const load = this.freshLoad?.promise ?? (this.usageLoad ??= this.startLoad(api, false));
    if (usage) return Promise.resolve(usage.value);
    return Promise.race([load, new Promise<null>((done) => setTimeout(() => done(null), USAGE_WAIT_MS).unref?.())]);
  }

  /**
   * Usage for choosing a model, which a reading from days ago would mislead. When the reading of one
   * of these manual sources is old, a new one is asked for, and the message waits for it at most a
   * few seconds. One that has never been read is asked for in the background. Either at most once an hour.
   */
  async usageToRoute(api: PaseoApi, sources: ReadonlySet<string>): Promise<UsageMap | null> {
    const usage = await this.usageNow(api);
    const now = Date.now();
    if (now - this.manualAskedAt < MANUAL_MAX_AGE_MS) return usage;
    const reports = [...sources].map((source) => usage?.get(source));
    const old = reports.some((report) => report?.manual && !(now - usageReadAt(report) <= MANUAL_MAX_AGE_MS));
    if (!old && reports.every(Boolean)) return usage;
    this.manualAskedAt = now;
    const load = this.usageFresh(api, sources);
    if (!old) return usage;
    return Promise.race([load, new Promise<UsageMap | null>((done) => setTimeout(() => done(this.lastUsage), USAGE_WAIT_MS).unref?.())]);
  }

  /**
   * Like `usageNow`, but waits for the new reading instead of using an old one. A turn can run for
   * hours, so the reading from its start says nothing about which model has room when it ends.
   * When `refreshManual` is passed, manual usage sources that are missing or stale are refreshed.
   */
  usageFresh(api: PaseoApi, refreshManual: boolean | ReadonlySet<string> = true): Promise<UsageMap | null> {
    const usage = this.usage;
    if (usage && this.freshAt !== undefined && Date.now() - this.freshAt < USAGE_RETRY_MS && coveredBy(this.freshManual, refreshManual)) {
      return Promise.resolve(usage.value);
    }
    if (this.freshLoad && coveredBy(this.freshLoad.manual, refreshManual)) {
      return this.freshLoad.promise;
    }
    const manual: true | Set<string> = !refreshManual
      ? new Set()
      : this.freshLoad
        ? mergeManual(this.freshLoad.manual, refreshManual)
        : refreshManual === true
          ? true
          : new Set(refreshManual);
    const promise = this.startLoad(api, refreshManual);
    const current = { manual, promise };
    this.freshLoad = current;
    void promise.finally(() => {
      if (this.freshLoad === current) this.freshLoad = undefined;
    });
    return promise;
  }

  private startLoad(api: PaseoApi, refreshManual: boolean | ReadonlySet<string>): Promise<UsageMap | null> {
    const seq = ++this.usageSeq;
    const promise = Promise.race([
      hostUsage(api, refreshManual ? { refreshManual } : undefined).then((entries) => {
        const usage = usageMap(entries, this.usage?.value);
        if (seq >= this.appliedSeq) {
          const now = Date.now();
          this.appliedSeq = seq;
          this.usage = { at: now, value: usage };
          this.onUsage(usage);
          if (refreshManual) {
            const expired = this.freshAt === undefined || now - this.freshAt >= USAGE_RETRY_MS;
            this.freshAt = now;
            this.freshManual = expired ? mergeManual(undefined, refreshManual) : mergeManual(this.freshManual, refreshManual);
          }
        }
        return this.usage?.value ?? usage;
      }),
      new Promise<never>((_, fail) => setTimeout(() => fail(new Error("usage lookup timed out")), USAGE_GIVE_UP_MS).unref?.()),
    ])
      .catch(() => {
        const value = this.usage?.value ?? null;
        if (seq >= this.appliedSeq) {
          const now = Date.now();
          this.appliedSeq = seq;
          this.usage = { at: now, value };
          if (refreshManual) {
            this.freshAt = now;
            this.freshManual = refreshManual === true ? true : new Set(refreshManual);
          }
        }
        return value;
      })
      .finally(() => {
        if (!refreshManual && this.usageLoad === promise) this.usageLoad = undefined;
      });
    return promise;
  }
}
