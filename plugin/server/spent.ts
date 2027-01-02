/**
 * Quotas that refused a message lately. A usage reading can be minutes old, or days for a source that
 * Paseo reads only on request, so what a provider just said counts for more. Kept in memory only.
 */
import { namesModel, NEARLY_EXHAUSTED_PCT, type UsageMap, usageReadAt, windowsOfQuota } from "../shared/catalog";

/** How long a refusal counts when it does not say when the quota resets, and when any reading may overrule it. */
export const SPENT_FOR_MS = 10 * 60_000;
const UNIT_MS: Readonly<Record<string, number>> = { d: 24 * 60 * 60_000, h: 60 * 60_000, m: 60_000, s: 1_000 };

const MONTHS = ["jan", "feb", "mar", "apr", "may", "jun", "jul", "aug", "sep", "oct", "nov", "dec"];
const IN = /\b(?:resets?|try again) in ((?:\d+\s*(?:d(?:ays?)?|h(?:(?:ou)?rs?)?|m(?:in(?:ute)?s?)?|s(?:ec(?:ond)?s?)?)(?![a-z])[\s,]*(?:and\s+)?)+)/i;
/** "resets 1:20pm (America/Los_Angeles)", "resets Jan 5, 3pm (…)", "try again at Jan 5th, 2027 3:42 PM". */
const AT = /\b(?:resets?|try again)(?: (?:at|on))? (?:([a-z]{3})[a-z]* (\d{1,2})(?:st|nd|rd|th)?,? (?:(\d{4}),? )?(?:at )?)?(\d{1,2})(?::(\d{2}))?\s?([ap])m\b(?: \(([\w+\-/]+)\))?/i;
/** A named time this little in the past has just come, rather than being tomorrow's. */
const JUST_PASSED_MS = 10 * UNIT_MS.m!;

/** What the clock of a time zone shows, as if it were UTC. Without a zone it is this computer's. */
function clockOf(at: number, timeZone?: string): number {
  const parts = Object.fromEntries(new Intl.DateTimeFormat("en-US", {
    timeZone, hourCycle: "h23", year: "numeric", month: "numeric", day: "numeric", hour: "numeric", minute: "numeric", second: "numeric",
  }).formatToParts(at).map(({ type, value }) => [type, Number(value)]));
  return Date.UTC(parts.year!, parts.month! - 1, parts.day, parts.hour, parts.minute, parts.second);
}

function namedTime(match: RegExpExecArray, now: number): number | undefined {
  const [, month, day, year, hour, minute = "0", half, zone] = match;
  const clock = clockOf(now, zone);
  const today = new Date(clock);
  const hours = (Number(hour) % 12) + (half!.toLowerCase() === "p" ? 12 : 0);
  const on = month ? MONTHS.indexOf(month.toLowerCase()) : today.getUTCMonth();
  if (on < 0) return undefined;
  const at = (ofYear: number, ofDay: number) => Date.UTC(ofYear, on, ofDay, hours, Number(minute));
  let named = at(year ? Number(year) : today.getUTCFullYear(), day ? Number(day) : today.getUTCDate());
  if (!year && named < clock - JUST_PASSED_MS) {
    // A time without a date is the next one. A date without a year is this year's, unless that is long gone.
    if (!month) named += UNIT_MS.d!;
    else if (named < clock - 30 * UNIT_MS.d!) named = at(today.getUTCFullYear() + 1, Number(day));
  }
  // The zone's clock can change by an hour before then, so its offset is taken at that time.
  const offset = clockOf(now + named - clock, zone) - (now + named - clock);
  return Math.max(0, named - offset - now);
}

/** The time until the reset that a refusal names, in milliseconds: "Resets in 1h59m32s.", "try again in 2 hours 5 minutes", or a time of day, with or without its date. */
export function resetsInMs(error: string | undefined, now = Date.now()): number | undefined {
  const named = IN.exec(error ?? "")?.[1];
  if (named) return [...named.matchAll(/(\d+)\s*([dhms])/gi)].reduce((sum, [, count, unit]) => sum + Number(count) * UNIT_MS[unit!.toLowerCase()]!, 0);
  const at = AT.exec(error ?? "");
  if (!at) return undefined;
  try {
    return namedTime(at, Math.floor(now / 1_000) * 1_000);
  } catch {
    // A zone this computer does not know.
    return undefined;
  }
}

export class SpentQuotas {
  private readonly quotas = new Map<string, { since: number; until: number }>();

  add(quota: string, error?: string, now = Date.now()) {
    this.quotas.set(quota, { since: now, until: now + Math.max(resetsInMs(error, now) ?? SPENT_FOR_MS, 60_000) });
  }

  /** A turn of this model that began after the refusal completed, so the quota has room again. */
  worked(quota: string, startedAt: number, model = "") {
    for (const [known, { since }] of this.quotas) {
      const [key, limit] = known.split("#");
      if (key === quota && (limit === undefined || namesModel(limit, model)) && startedAt > since) this.quotas.delete(known);
    }
  }

  /** A reading taken well after a refusal shows room, such as after an upgrade or an early reset. */
  read(usage: UsageMap) {
    for (const [quota, { since }] of this.quotas) {
      const found = windowsOfQuota(quota, usage);
      if (!found || !(usageReadAt(found.report) >= since + SPENT_FOR_MS)) continue;
      const limit = quota.split("#")[1];
      // Room in the whole plan says nothing about one model's own limit.
      const windows = found.windows.filter(({ usedPct, label }) => typeof usedPct === "number" && (!limit || namesModel(limit, label)));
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
