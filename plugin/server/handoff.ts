const OMITTED = "[Earlier chat history omitted]";
const TRUNCATED = "\n[Message truncated]\n";

export interface HandoffEntry {
  type: string;
  text?: string;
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
}

/**
 * Builds the bounded history a replacement delegate receives, in the same
 * `<chat-history-summary>` envelope Paseo's native provider switch uses. The newest turns are
 * kept whole; older ones are dropped first.
 */
export function buildHandoff(input: HandoffInput): { text: string; includedItems: number; truncated: boolean } | null {
  const lines = input.entries.flatMap((entry) => {
    if (entry.type === "user_message" && entry.text?.trim()) return [`User: ${entry.text.trim()}`];
    if (entry.type === "assistant_message" && entry.text?.trim()) return [`Assistant: ${entry.text.trim()}`];
    if (entry.type === "tool_call" && entry.name) return [toolLine(entry)];
    return [];
  });
  if (lines.length === 0) return null;

  const header = [
    `Chat history from this Paseo conversation before Auto moved it from ${input.fromTarget ?? "an unavailable delegate"} to ${input.toTarget}.`,
    ...(input.title?.trim() ? [`Conversation: ${input.title.trim().slice(0, 1_000)}`] : []),
    `Directory: ${input.cwd}`,
    ...(input.interruptedRequest?.trim()
      ? [`Interrupted request (context): ${input.interruptedRequest.trim().slice(0, Math.floor(input.budgetChars / 4))}`]
      : []),
  ].join("\n");
  const wrap = (body: string) => `<chat-history-summary>\n${header}\n\n${body}\n</chat-history-summary>`;
  const budget = Math.max(0, input.budgetChars - wrap("").length);

  const whole = lines.join("\n");
  if (!input.hasOlder && whole.length <= budget) {
    return { text: wrap(whole), includedItems: lines.length, truncated: false };
  }

  // Room is set aside for the chat's first request, up to a quarter of the budget, in case it is cut.
  const first = input.firstRequest?.trim() ?? "";
  const firstLine = first ? `User (first request): ${first}`.slice(0, Math.floor(budget / 4)) : "";
  const selected: string[] = [];
  let remaining = Math.max(0, budget - OMITTED.length - 1 - (firstLine ? firstLine.length + 1 : 0));
  for (let index = lines.length - 1; index >= 0; index--) {
    const line = lines[index]!;
    const size = line.length + (selected.length > 0 ? 1 : 0);
    if (size <= remaining) {
      selected.push(line);
      remaining -= size;
      continue;
    }
    if (selected.length === 0 && remaining > TRUNCATED.length + 2) {
      const available = remaining - TRUNCATED.length;
      const head = Math.ceil(available / 2);
      selected.push(line.slice(0, head) + TRUNCATED + line.slice(line.length - (available - head)));
    }
    break;
  }
  const keepFirst = firstLine && !selected.includes(`User: ${first}`);
  return {
    text: wrap([...(keepFirst ? [firstLine] : []), OMITTED, ...selected.reverse()].join("\n")),
    includedItems: selected.length,
    truncated: true,
  };
}
