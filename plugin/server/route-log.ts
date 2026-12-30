/**
 * A local record of what Auto decided, for tuning tiers and the classifier: one JSON object per
 * line. It never holds message text, a classifier's words about a message, or a file path. Writing is best effort and never
 * holds up or fails a turn.
 */
import { appendFile, mkdir, rename, stat } from "node:fs/promises";
import { homedir } from "node:os";
import { dirname, join } from "node:path";

export type RouteEvent =
  /** The classifier was asked, or a check was skipped and why. */
  | {
      type: "classify";
      chat?: string;
      purpose: "first-message" | "new-task" | "harder-tier";
      outcome: "answered" | "stay" | "failed" | "not-ready" | "paused" | "slow";
      model?: string;
      tier?: string;
      ms?: number;
      cold?: boolean;
    }
  /** A chat got a model: its first, or another one. */
  | {
      type: "route";
      chat?: string;
      cause: "first-message" | "reroute" | "new-task" | "harder-tier" | "over-quota" | "quota-exhausted" | "thinking" | "lost";
      tier?: string;
      from?: string;
      to: string;
      /** The chat went back to a model session it had used before. */
      returned: boolean;
      skipped: number;
      handoffChars?: number;
      handoffUserMessages?: number;
    }
  /** What happened to a chat whose model is over its usage limit. */
  | { type: "quota"; chat?: string; model: string; usedPct: number; resetsAt?: string; outcome: "stay-reset-soon" | "warned" | "asked" }
  /** The user's answer to a question about switching. */
  | { type: "choice"; chat?: string; about: "new-task" | "harder-tier" | "over-quota"; choice: "keep" | "switch" | "cancel" };

export type RecordEvent = (event: RouteEvent) => void;

const MAX_BYTES = 1_000_000;

/** Under the daemon's home, apart from every other plugin. */
export function routeLogPath(): string {
  return join(process.env.PASEO_HOME || join(homedir(), ".paseo"), "plugin-data", "auto-router", "routing.jsonl");
}

/** Appends events in order. A full log is kept once as `<path>.1`, so the two stay near 2 MB. */
export function createRouteLog(path = routeLogPath(), maxBytes = MAX_BYTES): { record: RecordEvent; flush(): Promise<void> } {
  let queue: Promise<void> = Promise.resolve();
  async function write(line: string) {
    await mkdir(dirname(path), { recursive: true, mode: 0o700 });
    const size = await stat(path).then((file) => file.size, () => 0);
    if (size > 0 && size + Buffer.byteLength(line) > maxBytes) await rename(path, `${path}.1`);
    await appendFile(path, line, { mode: 0o600 });
  }
  return {
    record(event) {
      const line = `${JSON.stringify({ at: new Date().toISOString(), ...event })}\n`;
      queue = queue.then(() => write(line)).catch(() => undefined);
    },
    flush: () => queue,
  };
}
