const OMITTED = "[Earlier chat history omitted]";
const TRUNCATED = "\n[Message truncated]\n";

/** At most this much of the budget goes to the user's own messages before anything else is kept. */
const USER_SHARE = 0.4;
/** Tool lines are the least telling and the most numerous, so they get at most this much. */
const TOOL_SHARE = 0.25;

export interface HandoffEntry {
  type: string;
  text?: string;
  messageId?: string;
  clientMessageId?: string;
  name?: string;
  status?: string;
  detail?: { type?: string; command?: string; filePath?: string; query?: string; url?: string; description?: string };
}

/** What a tool call acted on, in one short line: the command, file, query or URL. */
function toolLine(entry: HandoffEntry): string {
  const detail = entry.detail;
  const target = detail?.command ?? detail?.filePath ?? detail?.query ?? detail?.url ?? detail?.description;
  const subject = target ? `: ${target.replace(/\s+/g, " ").trim().slice(0, 160)}` : "";
  return `Tool: ${entry.name} (${entry.status ?? "unknown"})${subject}`;
}

export interface HandoffInput {
  entries: readonly HandoffEntry[];
  hasOlder: boolean;
  /** The chat's first request, kept when older history is cut so the new model knows the task. */
  firstRequest?: string;
  interruptedRequest?: string;
  fromTarget: string | null;
  toTarget: string;
  title?: string | null;
  cwd: string;
  budgetChars: number;
  /** No model has the chat yet: `entries` hold messages that reached none. */
  unsent?: boolean;
  /** The model already has the chat up to here, and `entries` are only what happened since. */
  returning?: boolean;
}

type Kind = "user" | "assistant" | "tool";
interface Line {
  kind: Kind;
  text: string;
}

function linesOf(entries: readonly HandoffEntry[]): Line[] {
  return entries.flatMap((entry): Line[] => {
    if (entry.type === "user_message" && entry.text?.trim()) return [{ kind: "user", text: `User: ${entry.text.trim()}` }];
    if (entry.type === "assistant_message" && entry.text?.trim()) return [{ kind: "assistant", text: `Assistant: ${entry.text.trim()}` }];
    if (entry.type === "tool_call" && entry.name) return [{ kind: "tool", text: toolLine(entry) }];
    return [];
  });
}

/** Cuts the middle out of a long line. */
function shorten(text: string, limit: number): string {
  if (text.length <= limit) return text;
  const available = Math.max(0, limit - TRUNCATED.length);
  const head = Math.ceil(available / 2);
  return text.slice(0, head) + TRUNCATED + text.slice(text.length - (available - head));
}

/**
 * True once older history could not add anything to a summary of this size: the user's messages and
 * the conversation each fill their part. A chat's newest rows are often all tool calls, so a fixed
 * number of rows says nothing about how much of the conversation they hold.
 */
export function handoffIsFull(entries: readonly HandoffEntry[], budgetChars: number): boolean {
  let user = 0;
  let talk = 0;
  for (const line of linesOf(entries)) {
    if (line.kind === "tool") continue;
    // One long paste is shortened, so it cannot fill the user's part alone.
    const size = Math.min(line.text.length, line.kind === "user" ? userLineLimit(budgetChars) : line.text.length);
    talk += size;
    if (line.kind === "user") user += size;
  }
  return user >= budgetChars * USER_SHARE && talk >= budgetChars;
}

const userLineLimit = (budget: number) => Math.max(200, Math.floor(budget / 8));

/**
 * Builds the bounded history a replacement delegate receives, in the same
 * `<chat-history-summary>` envelope Paseo's native provider switch uses. When it does not all fit,
 * the user's newest messages are kept first, then the newest replies, then the newest tool calls,
 * all in their original order.
 */
export function buildHandoff(input: HandoffInput): { text: string; includedItems: number; userMessages: number; truncated: boolean } | null {
  const lines = linesOf(input.entries);
  if (lines.length === 0) return null;

  const header = [
    input.unsent
      ? "Earlier messages of this Paseo conversation. No model got the last of them, so nothing was done about those yet."
      : input.returning
      ? `You worked on this Paseo conversation earlier and still have it up to that point. Auto has now moved it back to you (${input.toTarget}) from ${input.fromTarget ?? "an unavailable delegate"}. This is what happened in between.`
      : `Chat history from this Paseo conversation before Auto moved it from ${input.fromTarget ?? "an unavailable delegate"} to ${input.toTarget}.`,
    ...(input.title?.trim() ? [`Conversation: ${input.title.trim().slice(0, 1_000)}`] : []),
    `Directory: ${input.cwd}`,
    ...(input.interruptedRequest?.trim()
      ? [`Interrupted request (context): ${input.interruptedRequest.trim().slice(0, Math.floor(input.budgetChars / 4))}`]
      : []),
  ].join("\n");
  const wrap = (body: string) => `<chat-history-summary>\n${header}\n\n${body}\n</chat-history-summary>`;
  const budget = Math.max(0, input.budgetChars - wrap("").length);
  const usersIn = (kept: readonly Line[]) => kept.filter((line) => line.kind === "user").length;

  const whole = lines.map((line) => line.text).join("\n");
  if (!input.hasOlder && whole.length <= budget) {
    return { text: wrap(whole), includedItems: lines.length, userMessages: usersIn(lines), truncated: false };
  }

  // Room is set aside for the chat's first request, up to a quarter of the budget, in case it is cut.
  const first = input.returning ? "" : (input.firstRequest?.trim() ?? "");
  const firstLine = first ? `User (first request): ${first}`.slice(0, Math.floor(budget / 4)) : "";
  let remaining = Math.max(0, budget - OMITTED.length - 1 - (firstLine ? firstLine.length + 1 : 0));
  const total = remaining;
  const kept = new Map<number, string>();
  /** Keeps lines of one kind, newest first, until `share` is used or one does not fit. */
  const keep = (kind: Kind, share: number, limit = Infinity) => {
    let left = Math.min(remaining, share);
    for (let index = lines.length - 1; index >= 0; index--) {
      const line = lines[index]!;
      if (line.kind !== kind || kept.has(index)) continue;
      let text = shorten(line.text, limit);
      // The newest line of the conversation is cut to fit; an older one that does not fit ends the pass.
      if (text.length + 1 > left) {
        const newest = ![...kept.keys()].some((other) => lines[other]!.kind === kind);
        if (kind === "tool" || !newest || left < TRUNCATED.length + 20) break;
        text = shorten(text, left - 1);
      }
      kept.set(index, text);
      left -= text.length + 1;
      remaining -= text.length + 1;
    }
  };
  keep("user", Math.floor(total * USER_SHARE), lines.length === 1 ? Infinity : userLineLimit(budget));
  // Tool calls get their part only of what the conversation leaves.
  const tools = lines.reduce((sum, line) => sum + (line.kind === "tool" ? line.text.length + 1 : 0), 0);
  keep("assistant", remaining - Math.min(tools, Math.floor(total * TOOL_SHARE)));
  keep("tool", remaining);
  keep("user", remaining, userLineLimit(budget));

  const order = [...kept.keys()].sort((a, b) => a - b);
  const keepFirst = firstLine && !order.some((index) => lines[index]!.kind === "user" && lines[index]!.text === `User: ${first}` && kept.get(index) === lines[index]!.text);
  return {
    text: wrap([...(keepFirst ? [firstLine] : []), OMITTED, ...order.map((index) => kept.get(index)!)].join("\n")),
    includedItems: order.length,
    userMessages: usersIn(order.map((index) => lines[index]!)),
    truncated: true,
  };
}
