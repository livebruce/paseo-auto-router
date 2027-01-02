/**
 * What a model did while nobody followed it. Reloading the plugin ends Auto's side of a turn, but the
 * model works on. These compare its chat with the Auto chat, so that what is missing can be shown.
 */
import type { AgentHandle, DelegateItem, PaseoApi } from "./types";
import { AUTO_PROVIDER_ID } from "../shared/settings";

const PAGE = 200;
const PAGES = 10;
/** A row can be dated a little before Auto heard that the model had the message. */
const EARLY_MS = 2_000;

export interface RowsSince {
  items: DelegateItem[];
  /** Live events up to this number are in `items` already. */
  end: number;
  /** When the last row came. */
  lastAt?: number;
}

/** A chat's rows after the message `turn`, or from `sentAt` on when no message has that ID. */
export async function rowsSince(handle: AgentHandle, { turn, sentAt }: { turn: string; sentAt: number }): Promise<RowsSince> {
  const from = sentAt - EARLY_MS;
  let page = await handle.timeline.refetch({ direction: "tail", limit: PAGE });
  let rows = page.entries;
  const message = () => rows.map(({ item }) => item.type === "user_message" && (item.messageId === turn || item.clientMessageId === turn)).lastIndexOf(true);
  for (let read = 1; read < PAGES && page.hasOlder && page.startCursor && message() < 0 && !(Date.parse(rows[0]?.timestamp ?? "") < from); read += 1) {
    const older = await handle.timeline.refetch({ direction: "before", cursor: page.startCursor, limit: PAGE });
    if (!older.entries.length) break;
    page = older;
    rows = [...older.entries, ...rows];
  }
  const start = message();
  const since = start >= 0 ? rows.slice(start + 1) : rows.filter((row) => !(Date.parse(row.timestamp) < from));
  const lastAt = Date.parse(since.at(-1)?.timestamp ?? "");
  return {
    items: since.map(({ item }) => item as DelegateItem),
    end: rows.reduce((last, { seqEnd }) => Math.max(last, seqEnd ?? -1), -1),
    ...(Number.isFinite(lastAt) ? { lastAt } : {}),
  };
}

/** Paseo writes its own line about a lost connection as if the model had said it. */
const SYSTEM_ERROR = /^\s*\[System Error\] /;

/**
 * How much of the start of `model` the chat shows: the longest start that the chat's text ends with.
 * The chat can hold an earlier model's text first. Undefined when the two do not line up.
 */
function shownLength(chat: readonly string[], model: readonly string[]): number | undefined {
  const shown = chat.join("");
  const all = model.join("");
  for (let length = Math.min(shown.length, all.length); length > 0; length -= 1) {
    if (!shown.endsWith(all.slice(0, length))) continue;
    // A few letters can be the same by chance, so a whole row of either chat has to be.
    return length >= chat.at(-1)!.length || length >= model[0]!.length ? length : undefined;
  }
  return shown ? undefined : 0;
}

/** The model's rows that the chat does not show yet. Of a text that it shows in part, only the rest. */
export function missedRows(chat: readonly DelegateItem[], model: readonly DelegateItem[]): DelegateItem[] {
  const textsOf = (items: readonly DelegateItem[], type: "assistant_message" | "reasoning") =>
    items.flatMap((item) => (item.type === type && item.text && !(type === "assistant_message" && SYSTEM_ERROR.test(item.text)) ? [item.text] : []));
  const tools = new Map<string, string>();
  const others = new Set<string>();
  for (const item of chat) {
    if (item.type === "tool_call") tools.set(item.callId, item.status);
    else if (item.type !== "assistant_message" && item.type !== "reasoning") others.add(JSON.stringify(item));
  }
  // The two chats can break the same text into rows differently, so it is compared as one.
  const shown = { assistant_message: textsOf(chat, "assistant_message"), reasoning: textsOf(chat, "reasoning") };
  const left = { assistant_message: shownLength(shown.assistant_message, textsOf(model, "assistant_message")), reasoning: shownLength(shown.reasoning, textsOf(model, "reasoning")) };
  return model.flatMap((item): DelegateItem[] => {
    if (item.type === "tool_call") return tools.get(item.callId) === item.status ? [] : [item];
    if (item.type !== "assistant_message" && item.type !== "reasoning") return others.has(JSON.stringify(item)) ? [] : [item];
    const known = left[item.type];
    if (known === undefined) return shown[item.type].join("").includes(item.text) ? [] : [item];
    left[item.type] = Math.max(0, known - item.text.length);
    const rest = item.text.slice(known);
    return rest ? [{ ...item, text: rest }] : [];
  });
}

const OPEN_LIMIT_MS = 20_000;
const PARENT_LABEL = "paseo.parent-agent-id";

/**
 * Reopens the Auto chats whose model works on, or finished, after this plugin was reloaded, so that
 * they follow it again, and the chats in `asking`, which Auto owes a question or a review. Chats that are open, archived or on another provider are left alone. Returns
 * false when some chat could not be reopened yet, as before Paseo knows the Auto provider.
 */
export async function reopenChats(api: PaseoApi, asking: readonly string[] = []): Promise<boolean> {
  const { entries } = await api.agents.list({ includeBackground: true, filter: { statuses: ["running", "idle"] }, page: { limit: 200 } });
  const chats = new Map(asking.map((id) => [id, true]));
  for (const { agent } of entries) {
    const chat = agent.labels[PARENT_LABEL];
    if (!chat || agent.archivedAt) continue;
    const busy = agent.status === "running" || Boolean(agent.activeTurn) || agent.pendingPermissions.length > 0;
    chats.set(chat, busy || chats.get(chat) === true);
  }
  // Side by side, so that one chat that does not open holds up no other.
  const opened = await Promise.all([...chats].map(async ([id, busy]) => {
    const handle = api.agents.ref(id);
    const agent = (await handle.refresh().catch(() => null))?.agent;
    if (!agent || agent.provider !== AUTO_PROVIDER_ID || agent.archivedAt) return true;
    if (agent.status !== "closed" && agent.status !== "error") return true;
    // A model that is idle matters only if the chat was cut off while it worked.
    if (!busy && !/connection closed/i.test(agent.lastError ?? "")) return true;
    const late = new Promise<false>((done) => setTimeout(() => done(false), OPEN_LIMIT_MS).unref?.());
    return Promise.race([handle.reload().then(() => true, () => false), late]);
  }));
  return opened.every(Boolean);
}
