/**
 * Quotas that refused a message lately. A usage reading can be minutes old, or days for a source that
 * Paseo reads only on request, so what a provider just said counts for more. Kept in memory only.
 */
import { NEARLY_EXHAUSTED_PCT, type UsageInfo, type UsageMap, usageReadAt, windowsOfQuota } from "../shared/catalog";

/** How long a refusal counts when it does not say when the quota resets, and when any reading may overrule it. */
export const SPENT_FOR_MS = 10 * 60_000;
const UNIT_MS: Readonly<Record<string, number>> = { d: 24 * 60 * 60_000, h: 60 * 60_000, m: 60_000, s: 1_000 };

/** The time until the reset that a refusal names, as in "Resets in 1h59m32s." or "try again in 2 hours", in milliseconds. */
export function resetsInMs(error: string | undefined): number | undefined {
  const named = /\b(?:resets?|try again) in ((?:\d+\s*[dhms]\s*)+)/i.exec(error ?? "")?.[1];
  if (!named) return undefined;
  return [...named.matchAll(/(\d+)\s*([dhms])/gi)].reduce((sum, [, count, unit]) => sum + Number(count) * UNIT_MS[unit!.toLowerCase()]!, 0);
}

export class SpentQuotas {
  private readonly quotas = new Map<string, { since: number; until: number }>();

  add(quota: string, error?: string, now = Date.now()) {
    this.quotas.set(quota, { since: now, until: now + Math.max(resetsInMs(error) ?? SPENT_FOR_MS, 60_000) });
  }

  /** A turn that began after the refusal completed, so the quota has room again. */
  worked(quota: string, startedAt: number) {
    const known = this.quotas.get(quota);
    if (known && startedAt > known.since) this.quotas.delete(quota);
  }

  /** A reading taken well after a refusal shows room, such as after an upgrade or an early reset. */
  read(usage: UsageMap) {
    for (const [quota, { since }] of this.quotas) {
      const report: UsageInfo | undefined = usage.get(quota.split(":")[0]!);
      if (!report || !(usageReadAt(report) >= since + SPENT_FOR_MS)) continue;
      const windows = windowsOfQuota(quota, report).filter(({ usedPct }) => typeof usedPct === "number");
      if (windows.length && windows.every(({ usedPct }) => usedPct! < NEARLY_EXHAUSTED_PCT)) this.quotas.delete(quota);
    }
  }

  has(quota: string, now = Date.now()): boolean {
    return (this.quotas.get(quota)?.until ?? 0) > now;
  }

  recent(now = Date.now()): string[] {
    return [...this.quotas.keys()].filter((quota) => this.has(quota, now));
  }

  clear() {
    this.quotas.clear();
  }
}

/** The classifier and the chats draw on the same quotas, so they share what was refused. */
export const spentQuotas = new SpentQuotas();
