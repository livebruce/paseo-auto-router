import { describe, expect, it } from "vitest";
import { ProviderEventSchema } from "@getpaseo/plugin/server/provider";
import { TimelineRelay } from "./relay";
import { buildHandoff } from "./handoff";
import { mapPermission, splitContent } from "./auto-provider";
import type { DelegateItem, DelegatePermission } from "./types";

const valid = (item: unknown) =>
  ProviderEventSchema.safeParse({ type: "timeline.item", sessionId: "s", item }).success;

describe("TimelineRelay", () => {
  it("merges streamed assistant deltas into one growing snapshot", () => {
    const relay = new TimelineRelay("t");
    const chunks = ["Hel", "lo, ", "world"].map((text) =>
      relay.accept({ type: "assistant_message", text, messageId: "m1" } as DelegateItem),
    );
    expect(chunks.map((item) => item && "text" in item && item.text)).toEqual(["Hel", "Hello, ", "Hello, world"]);
    expect(new Set(chunks.map((item) => item?.id)).size).toBe(1);
    expect(chunks.every(valid)).toBe(true);
  });

  it("starts a new row for a new message, after a tool call, and for reasoning", () => {
    const relay = new TimelineRelay("t");
    const first = relay.accept({ type: "assistant_message", text: "One", messageId: "m1" } as DelegateItem);
    const second = relay.accept({ type: "assistant_message", text: "Two", messageId: "m2" } as DelegateItem);
    const thinking = relay.accept({ type: "reasoning", text: "hmm" } as DelegateItem);
    const tool = relay.accept({
      type: "tool_call",
      callId: "c1",
      name: "shell",
      status: "running",
      error: null,
      detail: { type: "shell", command: "ls" },
    } as DelegateItem);
    const third = relay.accept({ type: "assistant_message", text: "Three" } as DelegateItem);
    const ids = [first, second, thinking, tool, third].map((item) => item?.id);
    expect(new Set(ids).size).toBe(5);
    expect(tool?.id).toBe("t:tool:c1");
    expect([first, second, thinking, tool, third].every(valid)).toBe(true);
  });

  it("merges deltas without message IDs, as built-in providers send them", () => {
    const relay = new TimelineRelay("t");
    relay.accept({ type: "assistant_message", text: "a" } as DelegateItem);
    const merged = relay.accept({ type: "assistant_message", text: "b" } as DelegateItem);
    expect(merged).toMatchObject({ text: "ab" });
  });

  it("updates a tool call in place by call ID and drops delegate-only fields", () => {
    const relay = new TimelineRelay("t");
    const base = { type: "tool_call", callId: "c1", name: "shell", detail: { type: "shell", command: "ls" } };
    const running = relay.accept({ ...base, status: "running", error: null, agentMessage: { x: 1 } } as unknown as DelegateItem);
    const done = relay.accept({ ...base, status: "completed", error: null } as DelegateItem);
    expect(running?.id).toBe(done?.id);
    expect(running).not.toHaveProperty("agentMessage");
    expect(valid(done)).toBe(true);
  });

  it("skips the delegate's copy of the user message and provider switches", () => {
    const relay = new TimelineRelay("t");
    expect(relay.accept({ type: "user_message", text: "hi" } as DelegateItem)).toBeNull();
    expect(relay.accept({ type: "provider_switch" } as unknown as DelegateItem)).toBeNull();
  });

  it("keeps one todo row and one compaction row per start", () => {
    const relay = new TimelineRelay("t");
    const a = relay.accept({ type: "todo", items: [{ text: "x", completed: false }] } as DelegateItem);
    const b = relay.accept({ type: "todo", items: [{ text: "x", completed: true }] } as DelegateItem);
    expect(a?.id).toBe(b?.id);
    const loading = relay.accept({ type: "compaction", status: "loading" } as DelegateItem);
    const completed = relay.accept({ type: "compaction", status: "completed" } as DelegateItem);
    const next = relay.accept({ type: "compaction", status: "loading" } as DelegateItem);
    expect(loading?.id).toBe(completed?.id);
    expect(next?.id).not.toBe(loading?.id);
  });
});

describe("buildHandoff", () => {
  const base = { fromTarget: "codex", toTarget: "claude", cwd: "/repo", title: "Fix login" };
  it("wraps user, assistant and tool rows in the native switch envelope", () => {
    const result = buildHandoff({
      ...base,
      hasOlder: false,
      budgetChars: 10_000,
      entries: [
        { type: "user_message", text: "Fix login" },
        { type: "notification", text: "ignored" },
        { type: "tool_call", name: "shell", status: "completed" },
        { type: "assistant_message", text: "Done" },
      ],
    });
    expect(result?.text).toMatch(/^<chat-history-summary>\n/);
    expect(result?.text).toContain("Auto moved it from codex to claude");
    expect(result?.text).toContain("User: Fix login\nTool: shell (completed)\nAssistant: Done");
    expect(result).toMatchObject({ includedItems: 3, truncated: false });
  });

  it("keeps the newest rows within the budget and marks the omission", () => {
    const entries = Array.from({ length: 50 }, (_, index) => ({ type: "user_message", text: `message ${index} ${"x".repeat(100)}` }));
    const result = buildHandoff({ ...base, hasOlder: false, budgetChars: 2_000, entries })!;
    expect(result.text.length).toBeLessThanOrEqual(2_000);
    expect(result.truncated).toBe(true);
    expect(result.text).toContain("[Earlier chat history omitted]");
    expect(result.text).toContain("message 49");
    expect(result.text).not.toContain("message 0 ");
  });

  it("cuts a single oversized message in the middle", () => {
    const result = buildHandoff({ ...base, hasOlder: false, budgetChars: 2_000, entries: [{ type: "user_message", text: "a".repeat(5_000) + "END" }] })!;
    expect(result.text.length).toBeLessThanOrEqual(2_000);
    expect(result.text).toContain("[Message truncated]");
    expect(result.text).toContain("END");
  });

  it("returns null when there is nothing to hand off", () => {
    expect(buildHandoff({ ...base, hasOlder: false, budgetChars: 5_000, entries: [] })).toBeNull();
  });
});

describe("mapPermission", () => {
  it("passes a well-formed request through without the provider field", () => {
    const request = mapPermission({
      id: "p1",
      provider: "codex",
      name: "shell",
      kind: "tool",
      title: "Run ls?",
      input: { command: "ls" },
    } as DelegatePermission);
    expect(request).toEqual({ id: "p1", name: "shell", kind: "tool", title: "Run ls?", input: { command: "ls" } });
  });

  it("falls back to a reduced request instead of dropping one the schema rejects", () => {
    const request = mapPermission({
      id: "p2",
      provider: "codex",
      name: "edit",
      kind: "tool",
      detail: { type: "not-a-detail" },
    } as unknown as DelegatePermission);
    expect(request).toMatchObject({ id: "p2", name: "edit", kind: "tool", title: "Allow edit?" });
    expect(request.description).toContain("Open the delegate chat");
  });
});

describe("splitContent", () => {
  it("forwards text, images and attachments separately", () => {
    const attachment = { type: "text", mimeType: "text/plain", text: "notes", title: "Notes" } as const;
    expect(
      splitContent([
        { type: "text", text: "a" },
        { type: "image", data: "AAA", mimeType: "image/png" },
        { type: "text", text: "b" },
        attachment,
      ] as never),
    ).toEqual({ text: "a\nb", images: [{ data: "AAA", mimeType: "image/png" }], attachments: [attachment] });
  });

  it("keeps the history from a provider switch out of the routed text and forwards it", () => {
    const history = "<chat-history-summary>\nChat history from this Paseo conversation before switching from claude to auto-router.\n\n[User] Plan and review the architecture\n</chat-history-summary>";
    const work = splitContent([{ type: "text", text: `${history}\n\nWrite a summary` }] as never);
    expect(work.text).toBe("Write a summary");
    expect(work.attachments).toEqual([{ type: "text", mimeType: "text/plain", title: "Chat history", text: history }]);
  });
});
