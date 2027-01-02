/** Tells a used-up quota from other failures, and what it was a quota of. It imports only pure code, so the live end-to-end scripts use it as well. */
import { namesModel, quotaKey } from "../shared/catalog";

const ANTIGRAVITY_THIRD_PARTY_LIMIT = /^(?:\d+-hour|weekly) third-party usage limit reached\b/i;
const QUOTA_FAILURES = [
  /^you['’]ve (?:hit|reached) your (?!(?:[\w'’.-]+ ){0,4}(?:rate|fast|context|tokens?|requests?|concurren\w+|turns?|length) )(?:[\w'’.-]+ ){0,5}limit\b/i,
  /^(?:you['’]re|your (?:org(?:anization)?|workspace) is) out of (?:extra )?(?:usage|credits)\b/i,
  /^you(?:['’]ve)? hit your spend cap\b/i,
  /^(?:your )?credit balance is too low\b/i,
  /^(?:\d+-(?:hour|day)|session|weekly) limit reached\b/i,
  ANTIGRAVITY_THIRD_PARTY_LIMIT,
  /^(?:model |individual )?quota (?:limit )?(?:reached|exceeded|exhausted)\b/i,
  /^usage[_ ]limit[_ ](?:reached|exceeded)\b/i,
  /^your AI credits balance is too low to continue\b/i,
];
/** Codex's own name for the failure, whatever its text says. */
const QUOTA_CODE = /^usage_?limit_?exceeded$/i;

/** Only explicit quota failures. An HTTP status or a temporary rate limit is not enough. */
export function isQuotaExhaustion(error: string | undefined, code?: string): boolean {
  if (code && QUOTA_CODE.test(code)) return true;
  const message = error && quotaMessage(error);
  return !!message && QUOTA_FAILURES.some((pattern) => pattern.test(message));
}

function quotaMessage(error: string): string {
  return error.trim().replace(/^(?:(?:API Error|Error|RESOURCE_EXHAUSTED)(?: \(code \d{3}\))?:\s*|⚠\ufe0f?\s*)+/i, "");
}

export function isAntigravityThirdPartyLimit(error: string): boolean {
  return ANTIGRAVITY_THIRD_PARTY_LIMIT.test(quotaMessage(error));
}

/** Words of a limit's name that say how long it lasts, not what it is for. */
const PLAIN = /\b(?:\d+-(?:hour|day)|session|daily|weekly|monthly|usage)\b/gi;

/**
 * The quota that a refusal was about: one model's, as in "your Opus weekly limit" or "your usage limit
 * for GPT-5.3-Codex-Spark", or else the whole quota this model draws on.
 */
export function refusedQuota(provider: string, model: string, error: string): string {
  const quota = quotaKey(provider, model);
  const message = quotaMessage(error);
  const named = /^you['’]ve (?:hit|reached) your (?:usage )?limit for (.+?)(?:\. |, |\.?$)/i.exec(message)?.[1]
    ?? /^you['’]ve (?:hit|reached) your ((?:[\w'’.-]+ ){1,5})limit\b/i.exec(message)?.[1];
  const name = named?.replace(PLAIN, "").replace(/\s+/g, " ").trim();
  return name && !quota.includes(":") && namesModel(name, model) ? `${quota}#${name}` : quota;
}
