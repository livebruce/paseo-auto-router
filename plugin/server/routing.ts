import { AUTO_PROVIDER_ID, TARGET_PATTERN, type RoutingValues } from "../shared/settings";

export interface Candidate {
  target: string;
  provider: string;
  reason: string;
}

export interface RoutePlan {
  candidates: Candidate[];
  /** Targets left out before any start attempt, with the reason shown to the user. */
  skipped: Array<{ target: string; reason: string }>;
}

export function providerOf(target: string): string {
  return target.split("/")[0]!;
}

/**
 * Orders the targets to try for one message: matching rules in settings order, then the default,
 * then the fallbacks. Each target appears once, at its first position.
 */
export function planRoutes(
  settings: RoutingValues,
  text: string,
  options: { hasImages: boolean; exclude?: string; explicit?: string },
): RoutePlan {
  const ordered: Candidate[] = [];
  const add = (target: string, reason: string) => {
    if (!target || ordered.some((candidate) => candidate.target === target)) return;
    ordered.push({ target, provider: providerOf(target), reason });
  };
  if (options.explicit) add(options.explicit, "chosen with /reroute");
  for (const rule of settings.rules) {
    if (new RegExp(rule.pattern, "i").test(text)) add(rule.target, `matched rule “${rule.label}”`);
  }
  add(settings.defaultTarget, "default route");
  for (const target of settings.fallbacks) add(target, "fallback");

  const skipped: RoutePlan["skipped"] = [];
  const textOnly = new Set(settings.textOnlyTargets);
  const candidates = ordered.filter((candidate) => {
    if (options.hasImages && textOnly.has(candidate.target)) {
      skipped.push({ target: candidate.target, reason: "cannot read images" });
      return false;
    }
    return true;
  });
  // A reroute should move away from the current delegate when anything else can take the work.
  if (options.exclude && !options.explicit && candidates.length > 1) {
    const index = candidates.findIndex((candidate) => candidate.target === options.exclude);
    if (index !== -1) {
      candidates.splice(index, 1);
      skipped.push({ target: options.exclude, reason: "current delegate" });
    }
  }
  return { candidates, skipped };
}

/** Parses `/reroute [provider/model] [instructions]`. A leading word is a target only if it names a known provider. */
export function parseReroute(
  args: string,
  knownProviders: ReadonlySet<string>,
): { target?: string; instructions: string } {
  const trimmed = args.trim();
  const first = trimmed.split(/\s/, 1)[0] ?? "";
  if (first && TARGET_PATTERN.test(first) && knownProviders.has(providerOf(first))) {
    return { target: first, instructions: trimmed.slice(first.length).trim() };
  }
  return { instructions: trimmed };
}

export const FIRST_RUN_REASON = "Auto has no routes yet, so it used the first available provider";

export function isUnconfigured(settings: RoutingValues): boolean {
  return settings.rules.length === 0 && settings.defaultTarget === "" && settings.fallbacks.length === 0;
}

/**
 * Candidates for a host where Auto has no routes: every enabled provider that is not known to be
 * unavailable, in the order the host lists them, so a fresh install answers its first message.
 * A fresh daemon reports providers as `loading` until their catalogue is probed; one that cannot
 * start fails at creation and Auto moves on.
 */
export function firstRunCandidates(
  entries: ReadonlyArray<{ provider: string; enabled?: boolean; status?: string }>,
): Candidate[] {
  return entries
    .filter((entry) => entry.provider !== AUTO_PROVIDER_ID && entry.enabled !== false && entry.status !== "unavailable" && entry.status !== "error")
    .map((entry) => ({ target: entry.provider, provider: entry.provider, reason: FIRST_RUN_REASON }));
}
