/** Tells a used-up quota from other failures. It imports nothing, so the live end-to-end scripts use it as well. */
const ANTIGRAVITY_THIRD_PARTY_LIMIT = /^(?:\d+-hour|weekly) third-party usage limit reached\b/i;
const QUOTA_FAILURES = [
  /^you['’]ve (?:hit|reached) your (?!(?:[\w'’.-]+ ){0,4}(?:rate|fast|context|tokens?|requests?|concurren\w+|turns?|length) )(?:[\w'’.-]+ ){0,5}limit\b/i,
  /^(?:you['’]re|your org(?:anization)? is) out of (?:extra )?usage\b/i,
  /^(?:\d+-(?:hour|day)|session|weekly) limit reached\b/i,
  ANTIGRAVITY_THIRD_PARTY_LIMIT,
  /^(?:model |individual )?quota (?:limit )?(?:reached|exceeded|exhausted)\b/i,
  /^usage[_ ]limit[_ ](?:reached|exceeded)\b/i,
  /^your AI credits balance is too low to continue\b/i,
];

/** Only explicit quota failures. An HTTP status or a temporary rate limit is not enough. */
export function isQuotaExhaustion(error: string | undefined): boolean {
  const message = error && quotaMessage(error);
  return !!message && QUOTA_FAILURES.some((pattern) => pattern.test(message));
}

function quotaMessage(error: string): string {
  return error.trim().replace(/^(?:(?:API Error|Error|RESOURCE_EXHAUSTED)(?: \(code \d{3}\))?:\s*|⚠\ufe0f?\s*)+/i, "");
}

export function isAntigravityThirdPartyLimit(error: string): boolean {
  return ANTIGRAVITY_THIRD_PARTY_LIMIT.test(quotaMessage(error));
}
