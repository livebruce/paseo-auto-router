/**
 * Which quotas chats went to lately, so that a tier which balances quotas can take turns and can count
 * chats a usage reading does not show yet. It starts from the routing log and is then kept in memory.
 */
import type { Arrival } from "../shared/activity";
import { TURNS_FOR_MS } from "../shared/routing";

export class QuotaLedger {
  private arrivals: Arrival[] = [];
  private readonly holds = new Set<Arrival>();
  /** Settles once the log was read; a log that cannot be read counts as empty. */
  readonly ready: Promise<void>;

  constructor(load: () => Promise<Arrival[]> = async () => []) {
    this.ready = load().then((earlier) => void this.arrivals.unshift(...earlier), () => undefined);
  }

  add(quota: string, at = Date.now()) {
    this.arrivals = this.arrivals.filter((item) => item.at >= at - TURNS_FOR_MS);
    this.arrivals.push({ quota, at });
  }

  /** Counts a chat from the moment its model is chosen, so that chats started together spread out. */
  hold(quota: string): () => void {
    const held = { quota, at: Date.now() };
    this.holds.add(held);
    return () => void this.holds.delete(held);
  }

  readonly sentSince = (quota: string, at: number): number => this.list().filter((item) => item.quota === quota && item.at >= at).length;

  list(): Arrival[] {
    return [...this.arrivals, ...this.holds];
  }

  clear() {
    this.arrivals = [];
  }
}
