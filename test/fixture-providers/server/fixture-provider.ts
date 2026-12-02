import { randomUUID } from "node:crypto";
import {
  negotiateProviderCapabilities,
  type ProviderEvent,
  type ProviderInput,
  type ProviderRegistration,
  type ProviderTimelineItem,
} from "@getpaseo/plugin/server/provider";

type Input<T extends ProviderInput["type"]> = Extract<ProviderInput, { type: T }>;
const THINKING = [
  { id: "low", label: "Low", isDefault: true },
  { id: "high", label: "High" },
];
const MODELS = [{ id: "fixture", label: "Fixture", isDefault: true, thinkingOptions: THINKING, defaultThinkingOptionId: "low" }];
interface Active {
  id: string;
  timers: Array<ReturnType<typeof setTimeout>>;
  respond?: (input: Input<"session.permission">) => void;
}

/**
 * A deterministic provider. Its reply names the provider and its session key, so a test can tell
 * which native session answered. Markers in the prompt choose behavior:
 * `[approve]` waits for a permission, `[slow]` runs for 30 s, `[fail-after-send]` fails the turn,
 * `[two-messages]` answers with two assistant messages. `fixture-broken` never opens. The reasoning
 * row names the thinking level the session opened with.
 */
export function createFixtureProvider(id: string): ProviderRegistration {
  return {
    id,
    label: `${id} (test)`,
    async connect(request) {
      const capabilities = negotiateProviderCapabilities(request.capabilities, [
        "prompt.message",
        "prompt.image",
        "session.persistence",
        "permission",
      ]);
      const sessions = new Map<string, { key: string; thinking: string; active?: Active }>();
      const listeners = new Set<(event: ProviderEvent) => void>();
      const emit = (event: ProviderEvent) => listeners.forEach((listener) => listener(event));
      const item = (sessionId: string, timelineItem: ProviderTimelineItem) =>
        emit({ type: "timeline.item", sessionId, item: timelineItem });

      function finish(sessionId: string, active: Active, state: "completed" | "failed" | "canceled", message?: string) {
        const session = sessions.get(sessionId);
        if (session?.active !== active) return;
        session.active = undefined;
        active.timers.forEach(clearTimeout);
        emit({ type: "session.turn", sessionId, turnId: active.id, state, ...(message ? { error: { message } } : {}) });
      }

      function open(input: Input<"session.open">) {
        if (id === "fixture-broken") {
          emit({ type: "request.failed", requestId: input.requestId, error: { message: "fixture-broken cannot start" } });
          return;
        }
        const key = typeof input.persistence?.data === "string" ? input.persistence.data : randomUUID();
        const thinking = input.config.thinkingOption ?? "low";
        sessions.set(input.sessionId, { key, thinking });
        emit({ type: "session.opened", requestId: input.requestId, sessionId: input.sessionId, cwd: input.config.cwd, capabilities, restoration: "core", persistence: { version: 1, data: key } });
        emit({ type: "session.config", sessionId: input.sessionId, config: { model: "fixture", models: MODELS, modes: [], thinkingOptions: THINKING, thinkingOption: thinking } });
        emit({ type: "session.ready", requestId: input.requestId, sessionId: input.sessionId });
      }

      function prompt(input: Input<"session.prompt">) {
        const { sessionId, prompt: message } = input;
        const session = sessions.get(sessionId);
        if (!session || session.active || message.input.type !== "message") {
          emit({ type: "session.prompt_result", sessionId, clientMessageId: message.clientMessageId, result: { type: "failed", error: { message: "Fixture accepts one message turn at a time" } } });
          return;
        }
        const blocks = message.input.content;
        // Paseo inlines text attachments into the prompt text, so the handoff arrives as an envelope.
        const raw = blocks.flatMap((block) => (block.type === "text" ? [block.text] : [])).join("\n");
        const summary = /<chat-history-summary>[\s\S]*?<\/chat-history-summary>\s*/;
        const attachments = summary.test(raw) ? ["handoff-summary"] : [];
        const text = raw.replace(summary, "").trim();
        const images = blocks.filter((block) => block.type === "image").length;
        const active: Active = { id: message.clientMessageId, timers: [] };
        session.active = active;
        item(sessionId, { id: `user:${active.id}`, type: "user_message", text, clientMessageId: active.id });
        emit({ type: "session.prompt_result", sessionId, clientMessageId: active.id, result: { type: "turn", turnId: active.id } });
        emit({ type: "session.turn", sessionId, turnId: active.id, state: "started" });

        const reply = `${id} ${session.key} received ${images} image(s), attachments [${attachments.join(", ")}]: ${text}`;
        const later = (ms: number, step: () => void) => active.timers.push(setTimeout(step, ms));
        item(sessionId, { id: `thinking:${active.id}`, type: "reasoning", text: `Reading the request with ${session.thinking} thinking.` });
        item(sessionId, { id: `tool:${active.id}`, type: "tool_call", callId: `call-${active.id}`, name: "inspect", status: "running", error: null, detail: { type: "plain_text", label: "Inspect", text: "Looking around" } });
        const stream = () => {
          item(sessionId, { id: `tool:${active.id}`, type: "tool_call", callId: `call-${active.id}`, name: "inspect", status: "completed", error: null, detail: { type: "plain_text", label: "Inspect", text: "Looked around" } });
          // Growing snapshots under one ID: Paseo turns these into deltas.
          const parts = [reply.slice(0, 12), reply.slice(0, 30), reply];
          parts.forEach((snapshot, index) =>
            later(40 * (index + 1), () => item(sessionId, { id: `reply:${active.id}`, type: "assistant_message", text: snapshot })),
          );
          later(200, () => {
            if (text.includes("[two-messages]")) {
              item(sessionId, { id: `reply2:${active.id}`, type: "assistant_message", text: `Second message from ${id}.` });
            }
            const failed = text.includes("[fail-after-send]");
            finish(sessionId, active, failed ? "failed" : "completed", failed ? "Fixture failed after receiving the prompt" : undefined);
          });
        };
        if (text.includes("[approve]")) {
          const permissionId = `permission:${active.id}`;
          emit({ type: "session.permission", sessionId, request: { id: permissionId, name: "fixture_action", kind: "tool", title: "Allow the fixture to finish?" } });
          active.respond = (response) => {
            if (response.permissionId !== permissionId) return;
            emit({ type: "session.permission_resolved", sessionId, permissionId });
            if (response.response.behavior === "allow") stream();
            else finish(sessionId, active, "canceled");
          };
        } else {
          later(text.includes("[slow]") ? 30_000 : 120, stream);
        }
      }

      async function dispatch(input: ProviderInput) {
        switch (input.type) {
          case "catalog":
            emit({ type: "catalog", requestId: input.requestId, catalog: { models: MODELS, modes: [], defaultModel: "fixture" } });
            return;
          case "sessions":
            emit({ type: "sessions", requestId: input.requestId, sessions: [] });
            return;
          case "session.open":
            return open(input);
          case "session.prompt":
            return prompt(input);
          case "session.permission":
            return sessions.get(input.sessionId)?.active?.respond?.(input);
          case "session.interrupt": {
            const active = sessions.get(input.sessionId)?.active;
            if (active) finish(input.sessionId, active, "canceled");
            emit({ type: "request.completed", requestId: input.requestId });
            return;
          }
          case "session.close": {
            const active = sessions.get(input.sessionId)?.active;
            if (active) finish(input.sessionId, active, "canceled");
            sessions.delete(input.sessionId);
            emit({ type: "session.closed", sessionId: input.sessionId });
            emit({ type: "request.completed", requestId: input.requestId });
            return;
          }
          default:
            if ("requestId" in input) emit({ type: "request.failed", requestId: input.requestId, error: { message: `Unsupported: ${input.type}` } });
        }
      }

      return {
        version: 1,
        capabilities,
        async send(input) {
          void dispatch(input);
        },
        onEvent(listener) {
          listeners.add(listener);
          return () => {
            listeners.delete(listener);
          };
        },
        async close() {
          for (const [sessionId, session] of sessions) if (session.active) finish(sessionId, session.active, "canceled");
          sessions.clear();
          listeners.clear();
        },
      };
    },
  };
}
