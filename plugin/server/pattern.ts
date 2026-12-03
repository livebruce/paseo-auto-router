/**
 * Runs tier patterns on the daemon with a time limit. A regular expression runs synchronously, so a
 * slow one would stall every chat on the daemon; a `vm` script with a timeout interrupts it.
 */
import { createContext, Script } from "node:vm";
import type { PatternTester } from "../shared/routing";

/** Longer than any reasonable pattern needs on 4,000 characters, short enough not to be noticed. */
export const PATTERN_TIME_LIMIT_MS = 50;
const CACHE_LIMIT = 50;

const script = new Script("pattern.test(text)");
const context = createContext({ pattern: null as RegExp | null, text: "" });
const compiled = new Map<string, RegExp | null>();

function compile(pattern: string): RegExp | null {
  if (compiled.has(pattern)) return compiled.get(pattern)!;
  let regex: RegExp | null;
  try {
    regex = new RegExp(pattern, "i");
  } catch {
    regex = null;
  }
  if (compiled.size >= CACHE_LIMIT) compiled.delete(compiled.keys().next().value!);
  compiled.set(pattern, regex);
  return regex;
}

/** True or false, or null when the pattern ran out of time. An invalid pattern matches nothing. */
export function createPatternTester(limitMs = PATTERN_TIME_LIMIT_MS): PatternTester {
  return (pattern, text) => {
    const regex = compile(pattern);
    if (!regex) return false;
    context.pattern = regex;
    context.text = text;
    try {
      return script.runInContext(context, { timeout: limitMs }) === true;
    } catch {
      return null;
    } finally {
      context.pattern = null;
      context.text = "";
    }
  };
}
