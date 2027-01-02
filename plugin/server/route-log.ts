/**
 * A local record of what Auto decided, for tuning tiers and the classifier: one JSON object per
 * line. It never holds message text, a classifier's words about a message, or a file path. A matched
 * keyword is kept as the settings spell it. Writing is best effort and never holds up or fails a turn.
 */
import { appendFile, mkdir, readFile, rename, rm, stat } from "node:fs/promises";
import { homedir } from "node:os";
import { dirname, join } from "node:path";
import { parseLog, type ChoiceMethod, type ClassifyFailure, type LogEntry, type TierMove } from "../shared/activity";
import type { ProviderUsage } from "@getpaseo/plugin/server/provider";
import type { Outage } from "./outages";

export type RouteEvent =
  /** The classifier was asked, or a check was skipped and why. */
  | {
      type: "classify";
      chat?: string;
      /** `harder-tier` covers every check of a running chat's tier, also one that could name an easier tier. */
      purpose: "first-message" | "new-task" | "harder-tier";
      outcome: "answered" | "stay" | "failed" | "not-ready" | "paused" | "slow";
      /** Why it failed. */
      failure?: ClassifyFailure;
      model?: string;
      tier?: string;
      ms?: number;
      cold?: boolean;
    }
  /** A chat got a model: its first, or another one. */
  | {
      type: "route";
      chat?: string;
      cause: "first-message" | "reroute" | "new-task" | "harder-tier" | "easier-tier" | "over-quota" | "quota-exhausted" | "outage" | "thinking" | "more-thinking" | "lost" | "build";
      tier?: string;
      tierId?: string;
      /** The tier the chat was on, which can be the same one. */
      fromTier?: string;
      fromTierId?: string;
      from?: string;
      to: string;
      /** Who picked the tier now; absent when the chat kept its tier or left the tiers. */
      chosenBy?: "auto" | "user";
      /** How Auto picked it. */
      method?: ChoiceMethod;
      keyword?: string;
      /** Set on the user's first move to another tier after Auto's choice. */
      move?: TierMove;
      /** The chat went back to a model session it had used before. */
      returned: boolean;
      /** The same session went on with the new model and has the whole conversation. */
      kept?: boolean;
      skipped: number;
      handoffChars?: number;
      handoffUserMessages?: number;
    }
  /** What happened to a chat whose model is over its usage limit. */
  | { type: "quota"; chat?: string; model: string; usedPct: number; resetsAt?: string; outcome: "stay-reset-soon" | "warned" | "asked" }
  /** A provider was overloaded or had a server error. Its own words are left out. A `route` caused by it, or a retry, may follow. */
  | { type: "outage"; chat?: string; model: string; kind: Outage }
  /** The user had the same model try again after an outage. */
  | { type: "outage-retry"; chat?: string; model: string }
  /** How a turn ended. */
  | {
      type: "turn";
      chat?: string;
      /** `interrupted` turns were cut off by a restart or reload, or by closing the chat. */
      outcome: "completed" | "failed" | "stopped" | "interrupted";
      /** The tier and model that had the message. A failed turn that no model could start has only the tier it was for; a stopped one, neither. */
      tier?: string;
      tierId?: string;
      model?: string;
      /** From when a model accepted the message to the end. */
      ms?: number;
      /** Each model's part of that time, when the turn moved from one to another. */
      models?: Array<{ model: string; ms: number }>;
      /** As the provider reports it, which may cover a request, the turn or the whole session. */
      usage?: ProviderUsage;
    }
  /** A review by another maker's model: how it ended, never what it said. Skipped ones name no model. */
  | {
      type: "review";
      chat?: string;
      trigger: "build" | "turn" | "command";
      outcome: "findings" | "clean" | "unclear" | "failed" | "skipped";
      model?: string;
      maker?: string;
      findings?: number;
      files?: number;
      ms?: number;
    }
  /** What the user did with a review's findings. */
  | { type: "review-answer"; chat?: string; maker: string; choice: "sent" | "dismissed" }
  /** The user's answer to a question about switching. */
  | { type: "choice"; chat?: string; about: "new-task" | "harder-tier" | "easier-tier" | "more-thinking" | "over-quota"; choice: "keep" | "switch" | "cancel" }
  /** The user moved the chat from Auto to another provider. */
  | { type: "left"; chat: string; to: string }
  /** A quota's short window filled by `rose` percent in `ms`, for balancing. */
  | { type: "usage"; quota: string; window: string; rose: number; ms: number };

export type RecordEvent = (event: RouteEvent) => void;

const MAX_BYTES = 1_000_000;

/** Under the daemon's home, apart from every other plugin. */
export function routeLogPath(): string {
  return join(process.env.PASEO_HOME || join(homedir(), ".paseo"), "plugin-data", "auto-router", "routing.jsonl");
}

/** Appends events in order. A full log is kept once as `<path>.1`, so the two stay near 2 MB. */
export function createRouteLog(path = routeLogPath(), maxBytes = MAX_BYTES): {
  record: RecordEvent;
  flush(): Promise<void>;
  /** Everything recorded so far, oldest file first. */
  read(): Promise<LogEntry[]>;
  /** Deletes the log and its old copy. */
  clear(): Promise<void>;
} {
  let queue: Promise<void> = Promise.resolve();
  async function write(line: string) {
    await mkdir(dirname(path), { recursive: true, mode: 0o700 });
    const size = await stat(path).then((file) => file.size, () => 0);
    if (size > 0 && size + Buffer.byteLength(line) > maxBytes) await rename(path, `${path}.1`);
    await appendFile(path, line, { mode: 0o600 });
  }
  /** Runs after every write asked for so far, and before any asked for later. */
  function next<T>(work: () => Promise<T>): Promise<T> {
    const run = queue.then(work);
    queue = run.then(() => undefined, () => undefined);
    return run;
  }
  const text = (file: string) =>
    readFile(file, "utf8").catch((error: NodeJS.ErrnoException) => {
      if (error.code === "ENOENT") return "";
      throw error;
    });
  return {
    record(event) {
      const line = `${JSON.stringify({ at: new Date().toISOString(), ...event })}\n`;
      void next(() => write(line)).catch(() => undefined);
    },
    flush: () => queue,
    read: () => next(async () => parseLog(`${await text(`${path}.1`)}\n${await text(path)}`)),
    clear: () => next(async () => void (await Promise.all([path, `${path}.1`].map((file) => rm(file, { force: true }))))),
  };
}
