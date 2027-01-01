/**
 * How fast each quota's short usage window fills while it is in use. A 5-hour limit can go from empty
 * to full within one long task, which the share used so far does not show. It is learned from the
 * usage readings Auto takes anyway, starts from the routing log and is then kept in memory.
 */
import { shortWindows, type UsageMap } from "../shared/catalog";

/** A window that filled by `rose` percent within `ms`. */
export interface Rise {
  quota: string;
  window: string;
  rose: number;
  ms: number;
  at: number;
}

/** Readings further apart than this may have a long quiet time between them. */
const MAX_GAP_MS = 60 * 60_000;
const KEEP_MS = 7 * 24 * 60 * 60_000;
/** Less than this says too little about a quota's usual pace. */
const MIN_TIME_MS = 10 * 60_000;
const MIN_ROSE = 5;

const keyOf = (quota: string, window: string) => `${quota}|${window}`;

export class QuotaPace {
  private clearedAt?: number;
  private rises: Rise[] = [];
  private readonly last = new Map<string, { usedPct: number; at: number; resetsAt: number }>();

  constructor(load: () => Promise<Rise[]> = async () => []) {
    void load().then((earlier) => {
      if (this.clearedAt === undefined) this.rises.unshift(...earlier);
    }, () => undefined);
  }

  /** Compares a reading with the one before it. Returns what rose, for the log. */
  add(usage: UsageMap | null, now = Date.now()): Rise[] {
    const found: Rise[] = [];
    for (const [provider, report] of usage ?? []) {
      const read = report.fetchedAt ? Date.parse(report.fetchedAt) : NaN;
      const at = Number.isFinite(read) ? read : now;
      // A failed refresh may replay a cached reading from before Clear.
      if (this.clearedAt !== undefined && at < this.clearedAt) continue;
      for (const { quota, window } of shortWindows(provider, report)) {
        const key = keyOf(quota, window.id);
        const before = this.last.get(key);
        if (before && at <= before.at) continue;
        this.last.set(key, { usedPct: window.usedPct, at, resetsAt: window.resetsAt ? Date.parse(window.resetsAt) : NaN });
        // After a reset the window starts over, so the two readings have nothing in common.
        if (!before || window.usedPct <= before.usedPct || before.resetsAt <= at || at - before.at > MAX_GAP_MS) continue;
        found.push({ quota, window: window.id, rose: window.usedPct - before.usedPct, ms: at - before.at, at });
      }
    }
    if (found.length) this.rises = [...this.rises.filter((rise) => rise.at >= now - KEEP_MS), ...found];
    return found;
  }

  /** Percent of a window used per hour while it is in use, once there is enough to tell. */
  readonly perHour = (quota: string, window: string, now = Date.now()): number | undefined => {
    const rises = this.rises.filter((rise) => rise.quota === quota && rise.window === window && rise.at >= now - KEEP_MS);
    const ms = rises.reduce((sum, rise) => sum + rise.ms, 0);
    const rose = rises.reduce((sum, rise) => sum + rise.rose, 0);
    return ms >= MIN_TIME_MS && rose >= MIN_ROSE ? (rose * 3_600_000) / ms : undefined;
  };

  list(): Array<{ quota: string; window: string; perHour: number }> {
    const keys = new Map(this.rises.map(({ quota, window }) => [keyOf(quota, window), { quota, window }]));
    return [...keys.values()].flatMap((item) => {
      const perHour = this.perHour(item.quota, item.window);
      return perHour === undefined ? [] : [{ ...item, perHour }];
    });
  }

  clear(now = Date.now()) {
    this.clearedAt = now;
    this.last.clear();
    this.rises = [];
  }
}
