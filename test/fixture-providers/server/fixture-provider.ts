import { randomUUID } from "node:crypto";
import { appendFileSync, existsSync, readdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import {
  negotiateProviderCapabilities,
  type ProviderEvent,
  type ProviderInput,
  type ProviderRegistration,
  type ProviderTimelineItem,
} from "@getpaseo/plugin/server/provider";

type Input<T extends ProviderInput["type"]> = Extract<ProviderInput, { type: T }>;
type Options = Record<string, unknown>;

/**
 * fixture-planner names its modes like Claude Code and offers no Medium thinking; fixture-builder
 * names them like Codex and has Codex's speed and Plan options. Auto translates its controls from
 * those mode names, so the tests exercise the real tables.
 */
function profileOf(id: string) {
  if (id === "fixture-builder") {
    return {
      modes: [
        { id: "auto", label: "Default Permissions" },
        { id: "auto-review", label: "Auto-review" },
        { id: "full-access", label: "Full Access" },
      ],
      defaultMode: "auto",
      thinking: [
        { id: "low", label: "Low", isDefault: true },
        { id: "medium", label: "Medium" },
        { id: "high", label: "High" },
      ],
      controls: [
        { type: "select" as const, key: "service_tier", label: "Speed", defaultValue: "default", choices: [{ value: "default", label: "Normal" }, { value: "flex", label: "Flex" }, { value: "priority", label: "Fast" }] },
        { type: "toggle" as const, key: "plan_mode", label: "Plan", defaultValue: false },
      ],
      options: { service_tier: "default", plan_mode: false } as Options,
    };
  }
  return {
    modes: [
      { id: "plan", label: "Plan Mode" },
      { id: "default", label: "Always Ask" },
      { id: "acceptEdits", label: "Accept File Edits" },
      { id: "auto", label: "Auto mode" },
      { id: "bypassPermissions", label: "Bypass" },
    ],
    defaultMode: "default",
    thinking: [
      { id: "low", label: "Low", isDefault: true },
      { id: "high", label: "High" },
    ],
    controls: [],
    options: {} as Options,
  };
}

/** Rejects what the real provider would, plus Flex, so a test can see a refused change. */
function checkOptions(id: string, known: Options, patch: Options): string | null {
  for (const [key, value] of Object.entries(patch)) {
    if (!(key in known)) return `${id} has no option ${key}`;
    if (key === "service_tier" && value === "flex") return `${id} has no flex tier`;
  }
  return null;
}
interface Active {
  id: string;
  timers: Array<ReturnType<typeof setTimeout>>;
  ignoresStop?: boolean;
  respond?: (input: Input<"session.permission">) => void;
}

/**
 * A deterministic provider. Its reply names the provider and its session key, so a test can tell
 * which native session answered. Markers in the prompt choose behavior:
 * While `fixture-slow-open` is in the daemon's home, sessions take 3 s to open.
 * `[ignore-stop]` acknowledges Stop but works on for 6 s, then adds a line to `fixture-worked.log`.
 * `[fail-now]` fails the turn at once, `[approve]` waits for a permission, `[slow]` runs for 30 s, `[fail-after-send]` fails the turn,
 * `[overload-after-send]` fails the turn as an overloaded provider, `[overload-once]` does so only the first time in a session,
 * `[two-messages]` answers with two assistant messages, `[many-tools]` runs 450 tool calls first. `fixture-broken` never opens. The reasoning
 * row names the thinking level the session runs with, and the model when it is not the default one.
 * `[ask-plan]` asks to approve a plan: fixture-planner within the turn, as Claude Code does, and fixture-builder
 * at the end of it, as Codex does, which then builds in a turn it starts itself. fixture-builder takes any model
 * without a word, as Codex does; the planner refuses an unknown one. A plan with `[writes]` in its request, once
 * built, leaves `built-by-<provider>.txt` in the workspace. Asked for a review, a fixture writes to its working directory,
 * asks for a permission and then reports one finding that says what it saw there, or none with `[review-clean]`. `[review-slow]` takes 30 s.
 * `claude-fixture`, `gpt-fixture` and `gemini-fixture` have names that tell who made them. It offers a `/tidy` command, takes a
 * message mid-turn as a steer, and reports usage and a metric when a turn completes. fixture-planner takes none while
 * `fixture-no-steer` is in the daemon's home as it connects, so Paseo replaces its turn instead.
 * `[wakes]` begins a turn by itself 2 s after its own ends, as Claude Code does when a command it left in the background
 * ends, and `[wakes-asks]` asks for a permission in that turn. `[repeats]` says the same thing twice, and waits in between
 * for `fixture-go` and then `fixture-end` in the daemon's home.
 */
export function createFixtureProvider(id: string): ProviderRegistration {
  const profile = profileOf(id);
  const MODELS = [{ id: "fixture", label: "Fixture", isDefault: true, thinkingOptions: profile.thinking, defaultThinkingOptionId: "low" }, { id: "fixture-lite", label: "Fixture Lite", thinkingOptions: profile.thinking, defaultThinkingOptionId: "low" },
    ...[["claude-fixture", "Claude Fixture"], ["gpt-fixture", "GPT Fixture"], ["gemini-fixture", "Gemini Fixture"]].map(([model, label]) => ({ id: model!, label: label!, thinkingOptions: profile.thinking, defaultThinkingOptionId: "low" }))];
  return {
    id,
    label: `${id} (test)`,
    async connect(request) {
      const capabilities = negotiateProviderCapabilities(request.capabilities, [
        "prompt.message",
        "prompt.image",
        "prompt.command",
        ...(id === "fixture-planner" && existsSync(join(process.env.PASEO_HOME ?? "", "fixture-no-steer")) ? [] : ["prompt.steer" as const]),
        "session.metrics",
        "session.persistence",
        "session.configure",
        "permission",
      ]);
      const sessions = new Map<string, { key: string; cwd: string; own: string; model: string; thinking: string; mode: string; options: Options; overloaded?: boolean; active?: Active; plan?: { respond: NonNullable<Active["respond"]>; dismiss(): void } }>();
      const listeners = new Set<(event: ProviderEvent) => void>();
      const emit = (event: ProviderEvent) => listeners.forEach((listener) => listener(event));
      const item = (sessionId: string, timelineItem: ProviderTimelineItem) =>
        emit({ type: "timeline.item", sessionId, item: timelineItem });

      function finish(sessionId: string, active: Active, state: "completed" | "failed" | "canceled", message?: string) {
        const session = sessions.get(sessionId);
        if (session?.active !== active) return;
        session.active = undefined;
        active.timers.forEach(clearTimeout);
        if (state === "completed") emit({ type: "session.usage", sessionId, turnId: active.id, usage: { inputTokens: 12, outputTokens: 7 } });
        const metrics = state === "completed" && capabilities.includes("session.metrics") ? { metrics: [{ label: "Fixture", value: id }] } : {};
        emit({ type: "session.turn", sessionId, turnId: active.id, state, ...(message ? { error: { message } } : {}), ...metrics });
      }

      function open(input: Input<"session.open">) {
        if (id === "fixture-broken") {
          emit({ type: "request.failed", requestId: input.requestId, error: { message: "fixture-broken cannot start" } });
          return;
        }
        const key = typeof input.persistence?.data === "string" ? input.persistence.data : randomUUID();
        const thinking = input.config.thinkingOption ?? "low";
        const mode = input.config.mode ?? profile.defaultMode;
        const given = (input.config.providerOptions ?? {}) as Options;
        const problem = profile.modes.some((item) => item.id === mode) ? checkOptions(id, profile.options, given) : `${id} has no mode ${mode}`;
        if (problem) {
          emit({ type: "request.failed", requestId: input.requestId, error: { message: problem } });
          return;
        }
        // The chat's own setup, as this session received it.
        const own = input.config.systemPrompt ? `${input.config.systemPrompt} with servers ${Object.keys(input.config.mcpServers).sort().join(", ")}` : "";
        const session = { key, cwd: input.config.cwd, own, model: input.config.model ?? "fixture", thinking, mode, options: { ...profile.options, ...given } };
        sessions.set(input.sessionId, session);
        emit({ type: "session.opened", requestId: input.requestId, sessionId: input.sessionId, cwd: input.config.cwd, capabilities, restoration: "core", persistence: { version: 1, data: key } });
        publishConfig(input.sessionId, session);
        if (capabilities.includes("prompt.command")) {
          emit({ type: "session.commands", sessionId: input.sessionId, commands: [{ name: "tidy", description: "Tidy the fixture's notes", argumentHint: "[what]" }] });
        }
        emit({ type: "session.ready", requestId: input.requestId, sessionId: input.sessionId });
      }

      function publishConfig(sessionId: string, session: { model: string; thinking: string; mode: string; options: Options }) {
        emit({
          type: "session.config",
          sessionId,
          config: {
            model: session.model,
            models: MODELS,
            modes: profile.modes,
            mode: session.mode,
            thinkingOptions: profile.thinking,
            thinkingOption: session.thinking,
            controls: profile.controls,
            providerOptions: session.options as Record<string, never>,
          },
        });
      }

      function configure(input: Input<"session.configure">) {
        const session = sessions.get(input.sessionId);
        const { changes } = input;
        const fail = (message: string) => emit({ type: "request.failed", requestId: input.requestId, error: { message } });
        if (!session) return fail("Fixture session is not open");
        if (changes.mode && !profile.modes.some((item) => item.id === changes.mode)) return fail(`${id} has no mode ${changes.mode}`);
        const problem = checkOptions(id, profile.options, (changes.providerOptions ?? {}) as Options);
        if (problem) return fail(problem);
        if (changes.model && id !== "fixture-builder" && !MODELS.some((item) => item.id === changes.model)) return fail(`${id} has no model ${changes.model}`);
        if (changes.model !== undefined) session.model = changes.model ?? "fixture";
        if (changes.mode !== undefined) session.mode = changes.mode ?? profile.defaultMode;
        if (changes.thinkingOption !== undefined) session.thinking = changes.thinkingOption ?? "low";
        session.options = { ...session.options, ...(changes.providerOptions ?? {}) };
        publishConfig(input.sessionId, session);
        emit({ type: "request.completed", requestId: input.requestId });
      }

      function prompt(input: Input<"session.prompt">) {
        const { sessionId, prompt: message } = input;
        const session = sessions.get(sessionId);
        // A steer joins the running turn: it is shown and answered within that turn.
        if (session?.active && message.delivery === "steer" && message.input.type === "message") {
          const steered = message.input.content.flatMap((block) => (block.type === "text" ? [block.text] : [])).join("\n").trim();
          const active = session.active;
          item(sessionId, { id: `user:${message.clientMessageId}`, type: "user_message", text: steered, clientMessageId: message.clientMessageId });
          item(sessionId, { id: `steer:${message.clientMessageId}`, type: "assistant_message", text: `${id} ${session.key} steered: ${steered}` });
          emit({ type: "session.prompt_result", sessionId, clientMessageId: message.clientMessageId, result: { type: "steer", turnId: active.id } });
          return;
        }
        if (session && !session.active && message.input.type === "command") {
          const command = `/${message.input.name} ${message.input.arguments}`.trim();
          const active: Active = { id: message.clientMessageId, timers: [] };
          session.active = active;
          emit({ type: "session.prompt_result", sessionId, clientMessageId: active.id, result: { type: "turn", turnId: active.id } });
          emit({ type: "session.turn", sessionId, turnId: active.id, state: "started" });
          active.timers.push(
            setTimeout(() => {
              item(sessionId, { id: `reply:${active.id}`, type: "assistant_message", text: `${id} ${session.key} ran ${command}` });
              finish(sessionId, active, "completed");
            }, 80),
          );
          return;
        }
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
        // Auto's classifier: `[classify:Name]` in the request answers that tier, `[classify-slow]` never answers.
        if (raw.includes("You are the classifier for Auto router")) {
          const request = raw.match(/<request>\n([\s\S]*?)\n<\/request>/)?.[1] ?? "";
          const active: Active = { id: message.clientMessageId, timers: [] };
          session.active = active;
          emit({ type: "session.prompt_result", sessionId, clientMessageId: active.id, result: { type: "turn", turnId: active.id } });
          emit({ type: "session.turn", sessionId, turnId: active.id, state: "started" });
          if (request.includes("[classify-slow]")) return;
          const tier = request.match(/\[classify:([^\]]+)\]/)?.[1] ?? "Nope";
          active.timers.push(
            setTimeout(() => {
              item(sessionId, { id: `reply:${active.id}`, type: "assistant_message", text: `{"tier": "${tier}"}` });
              finish(sessionId, active, "completed");
            }, 60),
          );
          return;
        }
        // Auto's harder-tier check: `[harder:Name]` in the latest request names that tier.
        if (raw.includes("A coding chat runs on a model tier")) {
          const latest = raw.match(/"latestRequest":"((?:[^"\\]|\\.)*)"/)?.[1] ?? "";
          const tier = latest.match(/\[harder:([^\]]+)\]/)?.[1];
          const active: Active = { id: message.clientMessageId, timers: [] };
          session.active = active;
          emit({ type: "session.prompt_result", sessionId, clientMessageId: active.id, result: { type: "turn", turnId: active.id } });
          emit({ type: "session.turn", sessionId, turnId: active.id, state: "started" });
          active.timers.push(
            setTimeout(() => {
              item(sessionId, { id: `reply:${active.id}`, type: "assistant_message", text: tier ? `{"escalate":true,"tier":"${tier}","why":"needs planning"}` : '{"escalate":false}' });
              finish(sessionId, active, "completed");
            }, 60),
          );
          return;
        }
        if (raw.includes("You are the independent reviewer")) {
          const active: Active = { id: message.clientMessageId, timers: [] };
          session.active = active;
          emit({ type: "session.prompt_result", sessionId, clientMessageId: active.id, result: { type: "turn", turnId: active.id } });
          emit({ type: "session.turn", sessionId, turnId: active.id, state: "started" });
          const files = readdirSync(session.cwd).sort().join(" ");
          const changed = raw.match(/<changed_files>\n([\s\S]*?)\n<\/changed_files>/)?.[1]?.split("\n").sort().join(" ");
          writeFileSync(join(session.cwd, "reviewer-was-here.txt"), "edit\n");
          const permissionId = `permission:${active.id}`;
          active.respond = (answer) => {
            if (answer.permissionId !== permissionId) return;
            emit({ type: "session.permission_resolved", sessionId, permissionId });
            active.timers.push(setTimeout(() => {
              const findings = raw.includes("[review-clean]") ? [] : [{ severity: "high", file: "built.txt", line: 1, problem: `In ${session.mode} mode, changed [${changed}] among [${files}], and asking got ${answer.response.behavior}.`, why: "Always." }];
              item(sessionId, { id: `reply:${active.id}`, type: "assistant_message", text: `I looked.\n${JSON.stringify({ findings })}` });
              finish(sessionId, active, "completed");
            }, raw.includes("[review-slow]") ? 30_000 : 700));
          };
          emit({ type: "session.permission", sessionId, request: { id: permissionId, name: "Edit", kind: "tool", title: "Edit a file?" } });
          return;
        }
        const active: Active = { id: message.clientMessageId, timers: [] };
        session.active = active;
        const takesPlan = text.includes("The user approved the plan below, which another model wrote");
        if (session.plan) {
          const plan = session.plan;
          session.plan = undefined;
          plan.dismiss();
        }
        item(sessionId, { id: `user:${active.id}`, type: "user_message", text, clientMessageId: active.id });
        emit({ type: "session.prompt_result", sessionId, clientMessageId: active.id, result: { type: "turn", turnId: active.id } });
        emit({ type: "session.turn", sessionId, turnId: active.id, state: "started" });

        if (text.includes("[fail-now]")) return finish(sessionId, active, "failed", "Fixture login expired");
        const reply = `${id} ${session.key} received ${images} image(s), attachments [${attachments.join(", ")}]: ${text}`;
        const later = (ms: number, step: () => void) => active.timers.push(setTimeout(step, ms));
        item(sessionId, { id: `thinking:${active.id}`, type: "reasoning", text: `Reading the request with ${session.thinking} thinking.` });
        item(sessionId, { id: `config:${active.id}`, type: "reasoning", text: `Running in ${session.mode} mode with options ${JSON.stringify(session.options)}.` });
        if (session.model !== "fixture") item(sessionId, { id: `model:${active.id}`, type: "reasoning", text: `Running on ${session.model}.` });
        item(sessionId, { id: `tool:${active.id}`, type: "tool_call", callId: `call-${active.id}`, name: "inspect", status: "running", error: null, detail: { type: "shell", command: "ls fixtures" } });
        if (session.own) item(sessionId, { id: `own:${active.id}`, type: "reasoning", text: `Own setup: ${session.own}.` });
        const envelope = raw.match(summary)?.[0];
        if (envelope) {
          const users = envelope.split("\n").filter((line) => line.startsWith("User: "));
          item(sessionId, { id: `summary:${active.id}`, type: "reasoning", text: `Summary (${envelope.includes("You worked on this Paseo conversation earlier") ? "since I left" : "whole chat"}) with requests: ${users.join(" | ")}. It came ${raw.indexOf("<chat-history-summary>") < raw.replace(summary, (match) => " ".repeat(match.length)).search(/\S/) ? "before" : "after"} the message.` });
        }
        if (text.includes("[many-tools]")) {
          for (let index = 0; index < 450; index++) {
            item(sessionId, { id: `many:${active.id}:${index}`, type: "tool_call", callId: `many-${active.id}-${index}`, name: "inspect", status: "completed", error: null, detail: { type: "shell", command: `ls fixtures/${index}`, output: "", exitCode: 0 } });
          }
        }
        const stream = () => {
          item(sessionId, { id: `tool:${active.id}`, type: "tool_call", callId: `call-${active.id}`, name: "inspect", status: "completed", error: null, detail: { type: "shell", command: "ls fixtures", output: "notes.md", exitCode: 0 } });
          // Growing snapshots under one ID: Paseo turns these into deltas.
          const parts = [reply.slice(0, 12), reply.slice(0, 30), reply];
          parts.forEach((snapshot, index) =>
            later(40 * (index + 1), () => item(sessionId, { id: `reply:${active.id}`, type: "assistant_message", text: snapshot })),
          );
          later(200, () => {
            if (text.includes("[two-messages]")) {
              item(sessionId, { id: `reply2:${active.id}`, type: "assistant_message", text: `Second message from ${id}.` });
            }
            const overloadOnce = text.includes("[overload-once]") && !session.overloaded;
            if (overloadOnce) session.overloaded = true;
            const error = text.includes("[exhaust-after-send]") ? "You've hit your 5-hour limit · resets 1:20pm (America/Los_Angeles)"
              : text.includes("[overload-after-send]") ? "API Error: Repeated 529 Overloaded errors"
              : overloadOnce ? "Selected model is at capacity. Please try a different model."
              : text.includes("[fail-after-send]") ? "Fixture failed after receiving the prompt" : undefined;
            finish(sessionId, active, error ? "failed" : "completed", error);
          });
        };
        if (takesPlan) {
          later(300, () => {
            if (text.includes("[writes]")) writeFileSync(join(session.cwd, `built-by-${id}.txt`), `${active.id}\n`);
            item(sessionId, { id: `built:${active.id}`, type: "assistant_message", text: `${id} ${session.key} took over the plan on ${session.model} in ${session.mode} mode: ${/<approved_plan>\n([\s\S]*?)\n<\/approved_plan>/.exec(text)?.[1]}` });
            finish(sessionId, active, "completed");
          });
        } else if (text.includes("[ask-plan]")) {
          const permissionId = `plan:${active.id}`;
          const own = id === "fixture-builder";
          const card = (status: "running" | "completed") =>
            item(sessionId, { id: `plan:${active.id}`, type: "tool_call", callId: `plan-${active.id}`, name: "plan_approval", status, error: null, detail: { type: "plain_text", text: "The plan" } });
          card("running");
          emit({
            type: "session.permission", sessionId,
            request: { id: permissionId, name: own ? "CodexPlanApproval" : "ExitPlanMode", kind: "plan", title: "Plan", input: { plan: "1. Build it" },
              actions: [{ id: own ? "dismiss" : "reject", label: own ? "Dismiss" : "Reject", behavior: "deny", variant: "danger" }, { id: "implement", label: "Implement", behavior: "allow", variant: "primary" }] },
          });
          const build = (turn: Active) =>
            turn.timers.push(setTimeout(() => {
              if (text.includes("[writes]")) writeFileSync(join(session.cwd, `built-by-${id}.txt`), `${turn.id}\n`);
              item(sessionId, { id: `built:${turn.id}`, type: "assistant_message", text: `${id} ${session.key} built the plan on ${session.model}` });
              finish(sessionId, turn, "completed");
            }, 300));
          const respond = (input: Input<"session.permission">) => {
            if (input.permissionId !== permissionId) return;
            const { behavior, selectedActionId } = input.response;
            if (behavior === "allow" && selectedActionId !== "implement") throw new Error(`Unknown action ${selectedActionId}`);
            card("completed");
            emit({ type: "session.permission_resolved", sessionId, permissionId });
            if (!own) return behavior === "allow" ? build(active) : finish(sessionId, active, "completed");
            session.plan = undefined;
            if (behavior !== "allow") return;
            const turn: Active = { id: `build-${active.id}`, timers: [] };
            session.active = turn;
            emit({ type: "session.turn", sessionId, turnId: turn.id, state: "started" });
            build(turn);
          };
          if (own) {
            session.plan = { respond, dismiss: () => { card("completed"); emit({ type: "session.permission_resolved", sessionId, permissionId }); } };
            finish(sessionId, active, "completed");
          } else active.respond = respond;
        } else if (text.includes("[repeats]")) {
          const say = (key: string, line: string) => item(sessionId, { id: `${key}:${active.id}`, type: "assistant_message", text: line });
          const ran = (key: string, shell: string) =>
            item(sessionId, { id: `${key}:${active.id}`, type: "tool_call", callId: `${key}-${active.id}`, name: "shell", status: "completed", error: null, detail: { type: "shell", command: shell } });
          const when = (name: string, step: () => void) => later(100, () => (existsSync(join(process.env.PASEO_HOME ?? "", name)) ? step() : when(name, step)));
          say("one", "All tests pass.");
          ran("edit", "edit parser");
          when("fixture-go", () => {
            say("two", "I changed the parser.");
            ran("test", "npm test");
            say("three", "All tests pass.");
            when("fixture-end", () => finish(sessionId, active, "completed"));
          });
        } else if (text.includes("[wakes")) {
          later(200, () => {
            item(sessionId, { id: `reply:${active.id}`, type: "assistant_message", text: "The tests run in the background." });
            finish(sessionId, active, "completed");
            setTimeout(() => {
              const turn: Active = { id: `autonomous-${randomUUID()}`, timers: [] };
              session.active = turn;
              emit({ type: "session.turn", sessionId, turnId: turn.id, state: "started" });
              const end = () => {
                item(sessionId, { id: `wake:${turn.id}`, type: "assistant_message", text: "The background tests are done: 3 failures." });
                finish(sessionId, turn, "completed");
              };
              if (!text.includes("[wakes-asks]")) return void turn.timers.push(setTimeout(end, 3_000));
              const permissionId = `permission:${turn.id}`;
              emit({ type: "session.permission", sessionId, request: { id: permissionId, name: "fixture_action", kind: "tool", title: "Edit orders.ts?" } });
              turn.respond = (response) => {
                if (response.permissionId !== permissionId) return;
                emit({ type: "session.permission_resolved", sessionId, permissionId });
                end();
              };
            }, 2_000);
          });
        } else if (text.includes("[approve]")) {
          const permissionId = `permission:${active.id}`;
          emit({ type: "session.permission", sessionId, request: { id: permissionId, name: "fixture_action", kind: "tool", title: "Allow the fixture to finish?" } });
          active.respond = (response) => {
            if (response.permissionId !== permissionId) return;
            emit({ type: "session.permission_resolved", sessionId, permissionId });
            if (response.response.behavior === "allow") stream();
            else finish(sessionId, active, "canceled");
          };
        } else {
          if (text.includes("[ignore-stop]")) {
            active.ignoresStop = true;
            later(6_000, () => {
              appendFileSync(join(process.env.PASEO_HOME ?? "", "fixture-worked.log"), "worked\n");
              stream();
            });
          } else later(text.includes("[slow]") ? 30_000 : 120, stream);
        }
      }

      async function dispatch(input: ProviderInput) {
        switch (input.type) {
          case "catalog":
            emit({ type: "catalog", requestId: input.requestId, catalog: { models: MODELS, modes: profile.modes, defaultModel: "fixture", defaultMode: profile.defaultMode } });
            return;
          case "sessions":
            emit({ type: "sessions", requestId: input.requestId, sessions: [] });
            return;
          case "session.open":
            if (existsSync(join(process.env.PASEO_HOME ?? "", "fixture-slow-open"))) await new Promise((done) => setTimeout(done, 3_000));
            return open(input);
          case "session.prompt":
            return prompt(input);
          case "session.permission":
            return (sessions.get(input.sessionId)?.plan?.respond ?? sessions.get(input.sessionId)?.active?.respond)?.(input);
          case "session.configure":
            return configure(input);
          case "session.interrupt": {
            const active = sessions.get(input.sessionId)?.active;
            if (active && !active.ignoresStop) finish(input.sessionId, active, "canceled");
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
