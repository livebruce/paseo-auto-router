import { describe, expect, it, vi } from "vitest";
import { missedRows, reopenChats, rowsSince } from "./pickup";
import type { AgentHandle, DelegateItem, PaseoApi } from "./types";

const text = (value: string) => ({ type: "assistant_message", text: value }) as DelegateItem;
const tool = (callId: string, status: string) => ({ type: "tool_call", callId, name: "shell", status }) as unknown as DelegateItem;

describe("what a chat missed", () => {
  it("is the rest of a text it has in part, and everything after it", () => {
    expect(missedRows([text("One"), text("Two, ha")], [text("One"), text("Two, half done"), tool("a", "completed")])).toEqual([text("lf done"), tool("a", "completed")]);
  });
  it("leaves out the line that Paseo itself adds about the lost connection", () => {
    expect(missedRows([text("Two, ha"), text("[System Error] Provider connection closed")], [text("Two, half done")])).toEqual([text("lf done")]);
  });
  it("does not depend on how the text is split into rows", () => {
    expect(missedRows([text("OneTwo")], [text("One"), text("Two"), text("Three")])).toEqual([text("Three")]);
  });
  it("is a tool whose state changed, not one it has", () => {
    expect(missedRows([tool("a", "completed"), tool("b", "running")], [tool("a", "completed"), tool("b", "completed")])).toEqual([tool("b", "completed")]);
  });
  it("shows the same words again when the model said them twice", () => {
    expect(missedRows([], [text("Ok"), tool("a", "completed"), text("Ok")])).toHaveLength(3);
  });
});

describe("the rows of a turn", () => {
  const row = (seqEnd: number, item: object) => ({ item, seqEnd, timestamp: new Date(seqEnd * 1_000).toISOString() });
  it("start after its message, on an older page if need be", async () => {
    const pages = [
      { entries: [row(3, text("b")), row(4, text("c"))], hasOlder: true, startCursor: { epoch: "e", seq: 3 } },
      { entries: [row(1, { type: "user_message", text: "Go", messageId: "m" }), row(2, text("a"))], hasOlder: false },
    ];
    const handle = { timeline: { refetch: async () => pages.shift() } } as unknown as AgentHandle;
    expect(await rowsSince(handle, { turn: "m", sentAt: 1_000 })).toEqual({ items: [text("a"), text("b"), text("c")], end: 4, lastAt: 4_000 });
  });
});

describe("chats to open again after a reload", () => {
  const chat = (over: object = {}) => ({ provider: "auto-router", status: "error", lastError: "Provider connection closed", archivedAt: null, ...over });
  async function run(chats: Record<string, object>, delegates: object[], reload = vi.fn(async (_id: string) => undefined)) {
    const api = { agents: {
      list: async () => ({ entries: delegates.map((agent) => ({ agent: { status: "running", pendingPermissions: [], archivedAt: null, ...agent } })) }),
      ref: (id: string) => ({ refresh: async () => (chats[id] ? { agent: chats[id] } : null), reload: () => reload(id) }),
    } } as unknown as PaseoApi;
    const done = await reopenChats(api);
    return { done, opened: reload.mock.calls.map(([id]) => id) };
  }
  const of = (id: string, more: object = {}) => ({ labels: { "paseo.parent-agent-id": id }, ...more });

  it("are Auto's own closed ones with a model at work", async () => {
    const chats = {
      working: chat({ status: "closed", lastError: null }), finished: chat(), quiet: chat({ status: "closed", lastError: null }),
      archived: chat({ archivedAt: "now" }), open: chat({ status: "idle" }), other: chat({ provider: "claude" }),
    };
    const delegates = [of("working"), of("finished", { status: "idle" }), of("quiet", { status: "idle" }), of("archived"), of("open"), of("other"), of("gone"), { labels: {} }];
    expect(await run(chats, delegates)).toEqual({ done: true, opened: ["working", "finished"] });
  });

  it("are tried again when Paseo does not know Auto yet", async () => {
    expect((await run({ a: chat() }, [of("a")], vi.fn(async () => Promise.reject(new Error("unknown provider"))))).done).toBe(false);
  });
});

describe("missedRows, from the 1.10.2 review", () => {
  const say = (text: string) => ({ type: "assistant_message", text }) as never;
  const tool = (callId: string) => ({ type: "tool_call", callId, name: "test", status: "completed", error: null, detail: { type: "shell", command: "npm test" } }) as never;

  it("shows a message that repeats an earlier one", () => {
    const shown = [say("All tests pass."), tool("1")];
    const model = [...shown, say("I changed the parser."), tool("2"), say("All tests pass.")];
    expect(missedRows(shown, model)).toEqual(model.slice(2));
  });

  it("does not repeat text after the turn moved to another model", () => {
    expect(missedRows([say("Model one began."), say("Model two reads the")], [say("Model two reads the workspace.")])).toEqual([say(" workspace.")]);
  });

  it("does not take a few equal letters for the same text", () => {
    const model = [say("The parser is fixed.")];
    expect(missedRows([say("I use T")], model)).toEqual(model);
  });
});
