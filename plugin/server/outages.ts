/**
 * Telling a provider's outage from every other failure, and which providers had one lately. Those go
 * last for a while, so the next chat does not run into the same outage. Kept in memory only.
 */

/** `overloaded` also covers a model with no capacity left. */
export type Outage = "overloaded" | "server-error";

/** Codes that Claude (`overloaded`) and Codex (`serverOverloaded`) give, in lower-case letters only. */
const OUTAGE_CODES: Readonly<Record<string, Outage>> = {
  overloaded: "overloaded",
  overloadederror: "overloaded",
  serveroverloaded: "overloaded",
  servererror: "server-error",
  internalservererror: "server-error",
};
/**
 * Codes that say nothing about whose fault it was, so the message decides. Codex uses the last four
 * for the user's own network as well as for its servers; a server's answer then has a status in it.
 */
const VAGUE_CODES = new Set(["", "unknown", "other", "responsetoomanyfailedattempts", "httpconnectionfailed", "responsestreamconnectionfailed", "responsestreamdisconnected"]);

const OVERLOADED = [
  /\boverloaded_error\b/i,
  /^(?:repeated )?529\b/i,
  /^overloaded\b/i,
  /^\S+(?: \S+)? is experiencing high load\b/i,
  /^selected model is at capacity\b/i,
  /^we['’]re currently experiencing high demand\b/i,
  /^(?:the|this) model is (?:currently )?(?:overloaded|experiencing high demand)\b/i,
  /^no capacity available for model\b/i,
];
const SERVER_ERROR = [
  /^(?:unexpected status|exceeded retry limit, last status:?|got status:?|http|status(?: code)?:?|error code:) 5\d\d\b/i,
  /^5\d\d (?:\{|internal server error|bad gateway|service unavailable|gateway time-?out|unavailable)/i,
  /^internal server error\b/i,
];

/** The kind of outage a provider clearly reports, or undefined for every other failure. */
export function outageOf(error: string | undefined, code?: unknown): Outage | undefined {
  // Claude can give its exit code, a number, which means nothing here.
  const name = typeof code === "string" && !/^-?\d+$/.test(code) ? code.toLowerCase().replace(/[^a-z]/g, "") : "";
  const known = OUTAGE_CODES[name];
  if (known) return known;
  if (!VAGUE_CODES.has(name)) return undefined;
  const lines = (error ?? "").split("\n").map((line) => line.trim().replace(/^(?:(?:API Error|Error|RESOURCE_EXHAUSTED|UNAVAILABLE)(?: \(code \d{3}\))?:?\s*|INTERNAL(?: \(code \d{3}\))?:\s*)+/i, ""));
  const says = (patterns: readonly RegExp[]) => lines.some((line) => patterns.some((pattern) => pattern.test(line)));
  return says(OVERLOADED) ? "overloaded" : says(SERVER_ERROR) ? "server-error" : undefined;
}

/** "was overloaded", for sentences about a model. */
export const describeOutage = (outage: Outage) => (outage === "overloaded" ? "was overloaded" : "had a server error");

/** How long a provider goes last after an outage. */
export const OUTAGE_MS = 10 * 60_000;

export class Outages {
  private readonly until = new Map<string, number>();

  add(provider: string, at = Date.now()) {
    this.until.set(provider, at + OUTAGE_MS);
  }

  /** The provider completed a turn, so it works again. */
  clear(provider: string) {
    this.until.delete(provider);
  }

  /** Providers that had an outage lately. */
  recent(now = Date.now()): string[] {
    return [...this.until].filter(([, until]) => until > now).map(([provider]) => provider);
  }
}
