import type { ProviderTimelineItem } from "@getpaseo/plugin/server/provider";
import type { DelegateItem } from "./types";

interface OpenText {
  id: string;
  type: "assistant_message" | "reasoning";
  messageId?: string;
  text: string;
}

/**
 * Rebuilds complete timeline snapshots for the Auto chat from one delegate turn.
 *
 * The delegate stream carries assistant and reasoning text as deltas, tool calls as state
 * snapshots keyed by `callId`, and no row identity. Auto must publish complete snapshots under
 * stable IDs, so text deltas merge into the current text row until another kind of row arrives,
 * as the daemon's own timeline does.
 */
export class TimelineRelay {
  private open: OpenText | undefined;
  private compactionId: string | undefined;
  private sequence = 0;

  /** The last row of each tool call still running, by call ID. */
  readonly running = new Map<string, ProviderTimelineItem>();

  /** `earlier` holds rows an earlier relay left running, which their updates must still find. */
  constructor(private readonly prefix: string, private readonly earlier?: ReadonlyMap<string, ProviderTimelineItem>) {}

  accept(item: DelegateItem): ProviderTimelineItem | null {
    switch (item.type) {
      case "assistant_message":
      case "reasoning":
        return this.text(item.type, item.text, item.type === "assistant_message" ? item.messageId : undefined);
      // Auto records the user's own message; the delegate copy may carry a handoff summary.
      case "user_message":
      case "provider_switch":
        return null;
      case "tool_call": {
        this.open = undefined;
        const id = this.earlier?.get(item.callId)?.id ?? `${this.prefix}:tool:${item.callId}`;
        const row = { ...stripUndefined(item), id } as ProviderTimelineItem;
        if (item.status === "running") this.running.set(item.callId, row);
        else this.running.delete(item.callId);
        return row;
      }
      case "todo":
        this.open = undefined;
        return { ...item, id: `${this.prefix}:todo` };
      case "compaction": {
        this.open = undefined;
        const id = this.compactionId ?? this.nextId("compaction");
        this.compactionId = item.status === "loading" ? id : undefined;
        return { ...item, id };
      }
      case "plugin":
        this.open = undefined;
        return { ...item, id: `${this.prefix}:plugin:${item.id}` };
      case "error":
      case "notification":
        this.open = undefined;
        return { ...item, id: this.nextId(item.type) };
      default:
        return null;
    }
  }

  /** What comes next starts a row of its own. */
  break() {
    this.open = undefined;
  }

  private text(type: OpenText["type"], delta: string, messageId: string | undefined): ProviderTimelineItem {
    const open = this.open;
    const continues =
      open !== undefined &&
      open.type === type &&
      (open.messageId === undefined || messageId === undefined || open.messageId === messageId);
    if (continues) {
      open.text += delta;
      if (messageId !== undefined) open.messageId = messageId;
    } else {
      this.open = { id: this.nextId(type), type, text: delta, ...(messageId ? { messageId } : {}) };
    }
    const current = this.open!;
    return { id: current.id, type: current.type, text: current.text };
  }

  private nextId(kind: string): string {
    this.sequence += 1;
    return `${this.prefix}:${kind}:${this.sequence}`;
  }
}

/** The delegate's extra tool fields (`agentMessage`, undefined members) are not part of the provider row. */
function stripUndefined(item: Extract<DelegateItem, { type: "tool_call" }>) {
  const { agentMessage: _agentMessage, ...rest } = item as typeof item & { agentMessage?: unknown };
  return JSON.parse(JSON.stringify(rest)) as typeof rest;
}
