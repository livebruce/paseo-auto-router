import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import type { ProviderEvent, ProviderInput } from "@getpaseo/plugin/server/provider";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import * as changes from "./changes";
import { closeClassifiers } from "./classifier";
import { Outages } from "./outages";
import { createPatternTester } from "./pattern";
import { spentQuotas } from "./spent";
import { Unfinished } from "./unfinished";
import { setPatternTester } from "../shared/routing";
import type { RouteEvent } from "./route-log";
import type { UsageInfo } from "../shared/catalog";
import { RoutingValuesSchema, type RoutingValues } from "../shared/settings";
import { AGENT_ID_ENV, createAutoProvider, DELEGATE_METADATA_KEY, delegateRoute } from "./auto-provider";
import type { PaseoApi } from "./types";
import contribute from "../index.server";

// The classifier keeps a warm helper between calls; each test starts without one.
beforeEach(() => closeClassifiers());
afterEach(() => void vi.restoreAllMocks());
/** Moves the clock on, without waiting. */
const realNow = Date.now.bind(Date);
/** Moves the clock on. Calls add up. */
function later(ms: number) {
  const ahead = Date.now() - realNow() + ms;
  vi.spyOn(Date, "now").mockImplementation(() => realNow() + ahead);
}

type Listener = (payload: { event: Record<string, unknown>; seq?: number }) => void;

/** A stand-in for one Paseo agent, recording what Auto asks of it. */
class FakeAgent {
  listeners = new Set<Listener>();
  sent: Array<{ text: string; options: Record<string, unknown> }> = [];
  archived = false;
  /** The host no longer has the agent: refresh reads null. */
  deleted = false;
  reloads = 0;
  reloadError?: Error;
  /** On Paseo 0.23 an agent can also be cancelled and deleted. */
  modern = false;
  cancels = 0;
  cancelError?: Error;
  /** Changes made with `applyConfig`, and what `update` set. */
  configs: Array<Record<string, any>> = [];
  /** Rejects this many changes, after the model has changed, as Claude does for a bad thinking level. */
  configFails = 0;
  configGate?: Promise<void>;
  answerError?: Error;
  answerGate?: Promise<void>;
  answerStarted = false;
  labels: Record<string, string> = {};
  title = "";
  deleteError?: Error;
  /** Prompts given to `run`, for the classifier helper. */
  asked: string[] = [];
  /** This chat's rows, oldest first, when a test needs more than one. */
  rows: Array<{ item: Record<string, unknown>; timestamp: string; seqEnd?: number }> | null = null;
  answers: unknown[] = [];
  options: Record<string, unknown> = {};
  activeTurn: { turnId: string } | null = null;
  status = "idle";
  pendingPermissions: Array<Record<string, unknown>> = [];
  lastError: string | null = null;
  lastUsage?: Record<string, unknown>;
  /** Holds `send` until released, to test what happens meanwhile. */
  sendGate?: Promise<void>;
  sendError?: Error;
  refetchGate?: Promise<void>;
  /** What `run` answers, for the classifier helper. */
  reply: string | null = null;
  runGate?: Promise<void>;
  /** What `run` returns instead, for a reviewer that fails. */
  runResult?: Record<string, unknown>;
  metadata: Record<string, unknown> = {};
  constructor(
    readonly id: string,
    readonly config: Record<string, unknown> = {},
  ) {}
  emit(event: Record<string, unknown>, seq?: number) {
    for (const listener of this.listeners) listener({ event: { provider: "fake", ...event }, ...(seq === undefined ? {} : { seq }) });
  }
  handle() {
    // eslint-disable-next-line @typescript-eslint/no-this-alias
    const agent = this;
    return {
      ...(agent.modern
        ? {
            async cancel() {
              agent.cancels++;
              if (agent.cancelError) throw agent.cancelError;
            },
            async delete() {
              if (agent.deleteError) throw agent.deleteError;
              agent.deleted = true;
            },
            async applyConfig(patch: Record<string, any>) {
              agent.configs.push(patch);
              if (agent.configGate) await agent.configGate;
              const provider = String(agent.config.provider).split("/")[0];
              if (patch.model) agent.config.provider = `${provider}/${patch.model}`;
              if (agent.configFails > 0) {
                agent.configFails--;
                throw new Error("Invalid thinking level");
              }
              if (patch.thinkingOptionId !== undefined) agent.config.thinkingOptionId = patch.thinkingOptionId;
              if (patch.modeId) agent.config.modeId = patch.modeId;
              Object.assign(agent.options, patch.options);
              return { notice: null };
            },
            async update(patch: { title?: string; labels?: Record<string, string> }) {
              agent.title = patch.title ?? agent.title;
              Object.assign(agent.labels, patch.labels);
            },
          }
        : {}),
      id: agent.id,
      async refresh() {
        if (agent.deleted) return null;
        return {
          agent: {
            id: agent.id,
            workspaceId: "w1",
            cwd: agent.config.cwd,
            archivedAt: agent.archived ? "now" : null,
            activeTurn: agent.activeTurn,
            status: agent.status,
            pendingPermissions: agent.pendingPermissions,
            lastError: agent.lastError,
            lastUsage: agent.lastUsage,
            model: String(agent.config.provider ?? "").split("/")[1] ?? null,
            currentModeId: agent.config.modeId ?? null,
            thinkingOptionId: agent.config.thinkingOptionId ?? null,
            options: agent.options,
          },
        };
      },
      async reload() {
        agent.reloads++;
        if (agent.reloadError) throw agent.reloadError;
        // Like the host, reopening an archived agent restores it.
        agent.archived = false;
        return this.refresh();
      },
      async send(text: string, options: Record<string, unknown> = {}) {
        if (agent.sendGate) await agent.sendGate;
        if (agent.sendError) throw agent.sendError;
        agent.sent.push({ text, options });
      },
      async setOptions(patch: Record<string, unknown>) {
        Object.assign(agent.options, patch);
      },
      async respondToPermission(answer: unknown) {
        agent.answerStarted = true;
        if (agent.answerGate) await agent.answerGate;
        if (agent.answerError) throw agent.answerError;
        agent.answers.push(answer);
      },
      async commands() {
        // Like the host, asking wakes a closed agent up.
        if (agent.status === "closed") agent.status = "idle";
        return { agentId: agent.id, commands: [{ name: "compact", description: "Compact the chat", argumentHint: "" }], error: null, requestId: "r" };
      },
      async run(prompt: string) {
        agent.asked.push(prompt);
        if (agent.runGate) await agent.runGate;
        if (agent.runResult) return agent.runResult;
        return { status: "idle", final: null, error: null, lastMessage: agent.reply };
      },
      async archive() {
        agent.archived = true;
        return { archivedAt: "now" };
      },
      timeline: {
        subscribe(listener: Listener) {
          agent.listeners.add(listener);
          const stop = () => agent.listeners.delete(listener);
          return Object.assign(stop, { ready: Promise.resolve() });
        },
        async refetch(options: { direction?: string; limit?: number; cursor?: { seq: number } } = {}) {
          if (agent.refetchGate) await agent.refetchGate;
          if (agent.rows) {
            const end = options.direction === "before" ? options.cursor!.seq : agent.rows.length;
            const start = Math.max(0, end - (options.limit ?? 100));
            return { entries: agent.rows.slice(start, end), hasOlder: start > 0, startCursor: { epoch: "e", seq: start } };
          }
          return { entries: [{ item: { type: "user_message", text: "First question" } }], hasOlder: false };
        },
      },
    };
  }
}

const PROVIDERS = [
  {
    provider: "claude",
    label: "Claude",
    status: "ready",
    enabled: true,
    modes: [{ id: "default" }, { id: "acceptEdits" }, { id: "plan" }, { id: "bypassPermissions" }],
    defaultModeId: "default",
    models: [{ id: "opus", isDefault: true, thinkingOptions: [{ id: "low" }, { id: "medium" }, { id: "high" }] }],
  },
  {
    provider: "codex",
    label: "Codex",
    status: "ready",
    enabled: true,
    modes: [{ id: "auto" }, { id: "full-access" }],
    defaultModeId: "auto",
    models: [{ id: "gpt", isDefault: true, thinkingOptions: [{ id: "low" }, { id: "medium" }, { id: "high" }] }],
  },
  {
    provider: "antigravity",
    label: "Antigravity",
    status: "ready",
    enabled: true,
    modes: [{ id: "default" }, { id: "accept-edits" }, { id: "plan" }, { id: "full-access" }],
    defaultModeId: "full-access",
    models: [{ id: "gemini-4-neon", isDefault: true, thinkingOptions: [{ id: "medium" }] }],
  },
];

const VALUES = RoutingValuesSchema.parse({
  tiers: [
    { id: "complex", name: "Complex", keywords: ["plan"], entries: [{ id: "c1", provider: "claude", model: "opus", thinking: "high" }] },
    { id: "medium", name: "Medium", entries: [{ id: "m1", provider: "codex", model: "gpt" }, { id: "m2", provider: "claude", model: "opus" }] },
  ],
  defaultTierId: "medium",
});

async function setup({
  values = VALUES,
  create,
  classifierReply = null,
  helperGate,
  watchIntervalMs,
  refreshError,
  usage = [],
  listUsageReports,
  snapshot = () => PROVIDERS,
  modesWaitMs,
  modern = false,
  reviewer,
  reviewsDir,
  outages,
  unfinished,
}: { unfinished?: Unfinished; helperGate?: Promise<void>; outages?: Outages; reviewer?: (agent: FakeAgent) => void; reviewsDir?: string; modern?: boolean; snapshot?: () => unknown[] | Promise<unknown[]>; modesWaitMs?: number; usage?: UsageInfo[]; listUsageReports?: (options?: { reportIds?: string[]; forceRefresh?: boolean }) => Promise<{ reports: unknown[] }>; values?: RoutingValues; create?: (agent: FakeAgent) => Promise<void>; classifierReply?: string | null; watchIntervalMs?: number; refreshError?: Error } = {}) {
  const agents = new Map<string, FakeAgent>();
  const helpers: FakeAgent[] = [];
  const created: FakeAgent[] = [];
  const reviewers: FakeAgent[] = [];
  /** Workspaces opened for reviews and not archived yet. */
  const workspaces = new Map<string, { source: { projectId: string }; background: boolean }>();
  agents.set("auto-1", new FakeAgent("auto-1"));
  let count = 0;
  const api = {
    agents: {
      // Like the host, `ref` is lazy and an unknown agent reads null on refresh.
      ref: (id: string) => agents.get(id)?.handle() ?? { id, refresh: async () => (refreshError ? Promise.reject(refreshError) : null), archive: async () => ({ archivedAt: "now" }) },
      async create(input: { config: Record<string, unknown>; background?: boolean; cwd?: string; parent?: string; labels?: Record<string, string>; metadata?: Record<string, unknown> }) {
        if (input.background) {
          const helper = new FakeAgent(`helper${++count}`, input.config);
          helper.reply = classifierReply;
          if (helperGate) helper.runGate = helperGate;
          helper.modern = modern;
          helpers.push(helper);
          return helper.handle();
        }
        const agent = new FakeAgent(`d${++count}`, input.config);
        agent.metadata = input.metadata ?? {};
        agent.modern = modern;
        agents.set(agent.id, agent);
        created.push(agent);
        await create?.(agent);
        return agent.handle();
      },
    },
    workspaces: {
      ref: (id: string) => ({ id, refresh: async () => ({ projectId: "project" }) }),
      async create(input: { source: { path: string; projectId: string }; background: boolean }) {
        const workspace = { id: `w-${++count}`, ...input };
        workspaces.set(workspace.id, workspace);
        return {
          id: workspace.id,
          agents: {
            async create(options: { config: Record<string, unknown>; parent: string }) {
              const agent = new FakeAgent(`r${++count}`, { ...options.config, cwd: input.source.path, parent: options.parent });
              reviewers.push(agent);
              reviewer?.(agent);
              return agent.handle();
            },
          },
        };
      },
      archive: async (id: string) => void workspaces.delete(id),
    },
    providers: {
      snapshot: async () => ({ entries: await snapshot() }),
      listUsage: async () => ({ providers: usage }),
      listModels: async () => ({ models: [] }),
    },
    ...(listUsageReports ? { usage: { list: listUsageReports } } : {}),
  } as unknown as PaseoApi;
  const recorded: RouteEvent[] = [];
  const provider = createAutoProvider({ record: (event) => recorded.push(event), host: () => api, readSettings: async () => values, ...(outages ? { outages } : {}), ...(unfinished ? { unfinished } : {}), ...(reviewsDir ? { reviewsDir } : {}), ...(watchIntervalMs ? { watchIntervalMs } : {}), ...(modesWaitMs ? { modesWaitMs } : {}) });
  const connect = () => provider.connect({ capabilities: ["prompt.message", "prompt.command", "prompt.steer", "session.persistence", "session.can_stop_runtime", "session.configure", "session.metrics", "permission", "prompt.image"] } as never);
  const connection = await connect();
  let live = connection;
  const events: ProviderEvent[] = [];
  connection.onEvent((event) => events.push(event));
  const send = (input: Record<string, unknown>) => live.send(input as unknown as ProviderInput);
  let requests = 0;
  const open = async (persistence?: unknown, { env = {}, ...config }: { env?: Record<string, string>; [key: string]: unknown } = {}) => {
    await send({
      type: "session.open",
      requestId: `open-${++requests}`,
      sessionId: "s1",
      config: { cwd: "/tmp/x", env: { [AGENT_ID_ENV]: "auto-1", ...env }, persist: true, ...config },
      ...(persistence ? { persistence: { version: 1, data: persistence } } : {}),
    });
    await until(() => events.some((event) => event.type === "session.ready"));
  };
  const prompt = (id: string, text: string, extra: Record<string, unknown> = {}) =>
    send({ type: "session.prompt", sessionId: "s1", prompt: { clientMessageId: id, delivery: "auto", input: { type: "message", content: [{ type: "text", text }] }, ...extra } });
  const command = (id: string, name: string, args = "") =>
    send({ type: "session.prompt", sessionId: "s1", prompt: { clientMessageId: id, delivery: "auto", input: { type: "command", name, arguments: args } } });
  const notes = () => events.flatMap((event) => (event.type === "timeline.item" && event.item.type === "notification" ? [event.item.message] : []));
  const turnState = (id: string) => events.filter((event) => event.type === "session.turn" && event.turnId === id).map((event) => (event as { state: string }).state);
  const persisted = () => events.filter((event) => event.type === "session.persistence").at(-1) as { persistence: { data: Record<string, any> } } | undefined;
  /** What a plugin reload does: the connection ends, and the chat opens again from what it saved. */
  const disconnect = async () => {
    const saved = JSON.parse(JSON.stringify(persisted()?.persistence.data ?? null));
    await live.close();
    return saved;
  };
  const reconnect = async (saved: unknown, atOnce: () => unknown = () => undefined) => {
    events.length = 0;
    live = await connect();
    live.onEvent((event) => events.push(event));
    const opened = open(saved);
    await atOnce();
    await opened;
  };
  return { disconnect, reconnect, connection, recorded, agents, created, reviewers, workspaces, helpers, send, open, prompt, command, events, notes, turnState, persisted, nextId: () => `req-${++requests}` };
}

async function until(check: () => boolean, label = "condition") {
  for (let i = 0; i < 1500; i++) {
    if (check()) return;
    await new Promise((done) => setTimeout(done, 2));
  }
  throw new Error(`Timed out waiting for ${label}`);
}

function gate() {
  let release!: () => void;
  const promise = new Promise<void>((done) => (release = done));
  return { promise, release };
}

describe("resume routing", () => {
  const values = RoutingValuesSchema.parse({
    ...VALUES,
    idleRouteHours: 24,
    askOnQuota: true,
    classifier: { mode: "model", provider: "claude", model: "opus" },
  });

  async function resume(options: { reply?: string; ageHours?: number; usage?: UsageInfo[]; create?: (agent: FakeAgent) => Promise<void> } = {}) {
    const t = await setup({ values, classifierReply: options.reply, usage: options.usage, ...(options.create ? { create: options.create } : {}) });
    const delegate = new FakeAgent("existing", { provider: "codex/gpt", modeId: "auto" });
    t.agents.set(delegate.id, delegate);
    await t.open({
      key: "existing-chat",
      binding: { target: "codex/gpt", reason: "no keywords matched", delegateId: delegate.id, tierId: "medium", entryId: "m1" },
      lastActivityAt: Date.now() - (options.ageHours ?? 25) * 3_600_000,
      firstRequest: "Add a year filter",
      lastRequest: "Test the year filter",
    });
    const choice = () => t.events.find((event) => event.type === "session.permission");
    const answer = async (id: "keep" | "switch" | "cancel") => {
      const question = choice();
      if (question?.type !== "session.permission") throw new Error("Missing routing choice");
      await t.send({
        type: "session.permission", sessionId: "s1", permissionId: question.request.id,
        response: { behavior: id === "cancel" ? "deny" : "allow", selectedActionId: id },
      });
    };
    return { ...t, delegate, choice, answer };
  }

  it("suppresses the hint after declining a new-task switch", async () => {
    const t = await resume({ reply: '{"decision":"new-task","tier":"Complex"}' });
    await t.prompt("next", "plan the migration");
    await until(() => !!t.choice());
    await t.answer("keep");
    await until(() => t.delegate.sent.length === 1);
    expect(t.notes().join("")).not.toContain("/reroute Complex");
  });

  it("gives no hint for a tier declined as a new task on later messages either", async () => {
    const t = await resume({ reply: '{"decision":"new-task","tier":"Complex"}' });
    await t.prompt("next", "plan the migration");
    await until(() => !!t.choice());
    await t.answer("keep");
    await until(() => t.delegate.sent.length === 1);
    t.delegate.emit({ type: "turn_started", turnId: "t1" });
    t.delegate.emit({ type: "turn_completed", turnId: "t1" });
    await new Promise((done) => setTimeout(done, 5));
    await t.prompt("later", "revise the plan");
    await until(() => t.delegate.sent.length === 2);
    expect(t.notes().join("")).not.toContain("/reroute Complex");
  });

  it("waits for approval before switching for a new task after inactivity", async () => {
    const t = await resume({ reply: '{"decision":"new-task","tier":"Complex"}' });
    await t.prompt("next", "Design the multi-node storage migration");
    await until(() => Boolean(t.choice()));
    expect(t.choice()).toMatchObject({ request: { description: expect.stringContaining("new task for Complex") } });
    expect(t.delegate.sent).toEqual([]);
    expect(t.created).toEqual([]);

    await t.answer("switch");
    await until(() => t.created[0]?.sent.length === 1);
    expect(t.created[0]!.config.provider).toBe("claude/opus");
    expect(t.created[0]!.sent[0]).toMatchObject({
      text: "Design the multi-node storage migration",
      options: { attachments: [expect.objectContaining({ title: "Auto handoff" })] },
    });
    expect(t.delegate.sent).toEqual([]);
    expect(t.persisted()?.persistence.data).toMatchObject({
      binding: { target: "claude/opus" },
      taskRequest: "Design the multi-node storage migration",
    });
  });

  it.each([
    [25, '{"decision":"continue"}'],
    [25, '{"tier":"Complex"}'],
    [4, '{"decision":"new-task","tier":"Complex"}'],
  ])("keeps the existing model without a confirmed new task (%s hours)", async (ageHours, reply) => {
    const t = await resume({ ageHours, reply });
    await t.prompt("next", "Continue");
    await until(() => t.delegate.sent.length === 1);
    expect(t.choice()).toBeUndefined();
    expect(t.created).toEqual([]);
  });

  const usage = [
    { providerId: "codex", windows: [{ id: "5h", label: "5-hour", usedPct: 96 }] },
    { providerId: "claude", windows: [{ id: "5h", label: "Session", usedPct: 10 }] },
  ];

  it.each(["keep", "cancel"] as const)("offers a quota switch without waiting for inactivity and respects %s", async (choice) => {
    const t = await resume({ ageHours: 0, usage });
    await t.prompt("next", "Keep working on the filter");
    await until(() => Boolean(t.choice()));
    expect(t.choice()).toMatchObject({ request: { description: expect.stringContaining("96%") } });
    expect(t.delegate.sent).toEqual([]);
    await t.answer(choice);
    await until(() => choice === "keep" ? t.delegate.sent.length === 1 : t.turnState("next").includes("canceled"));
    expect(t.created).toEqual([]);
    expect(t.delegate.sent).toHaveLength(choice === "keep" ? 1 : 0);
  });

  it("stops a pending routing choice without dispatching the message", async () => {
    const t = await resume({ ageHours: 0, usage });
    await t.prompt("next", "Keep working on the filter");
    await until(() => Boolean(t.choice()));
    await t.send({ type: "session.interrupt", sessionId: "s1", requestId: "stop" });
    await until(() => t.turnState("next").includes("canceled"));
    expect(t.delegate.sent).toEqual([]);
    expect(t.created).toEqual([]);
    expect(t.events.some((event) => event.type === "session.permission_resolved")).toBe(true);
  });

  it("switches without a summary, and says so, when the summary cannot be built", async () => {
    const t = await resume({ ageHours: 0, usage });
    const chat = t.agents.get("auto-1")!;
    const handle = chat.handle.bind(chat);
    chat.handle = () => {
      const base = handle();
      return { ...base, timeline: { ...base.timeline, refetch: async () => Promise.reject(new Error("timeline unavailable")) } };
    };
    await t.prompt("next", "Keep working on the filter");
    await until(() => Boolean(t.choice()));
    await t.answer("switch");
    await until(() => t.created[0]?.sent.length === 1);
    expect(t.created[0]!.config.provider).toBe("claude/opus");
    expect(t.created[0]!.sent[0]!.options).not.toHaveProperty("attachments");
    expect(t.delegate.sent).toEqual([]);
    expect(t.notes()).toContainEqual(expect.stringContaining("could not build a handoff summary: timeline unavailable"));
    expect(t.persisted()?.persistence.data).toMatchObject({ binding: { target: "claude/opus" } });
  });

  it("keeps the current model, and says so, when the chosen model cannot start", async () => {
    const t = await resume({
      ageHours: 0,
      usage,
      create: async (agent) => {
        if (agent.config.provider === "claude/opus") throw new Error("login expired");
      },
    });
    await t.prompt("next", "Keep working on the filter");
    await until(() => Boolean(t.choice()));
    await t.answer("switch");
    await until(() => t.delegate.sent.length === 1);
    expect(t.delegate.sent[0]!.text).toBe("Keep working on the filter");
    expect(t.created.every((agent) => agent.sent.length === 0)).toBe(true);
    expect(t.notes()).toContainEqual(expect.stringMatching(/The switch failed, so this message stays on codex\/gpt\..*login expired/));
    expect(t.persisted()?.persistence.data).toMatchObject({ binding: { target: "codex/gpt" } });
  });

  it("does not offer a quota switch if the other model has no usage reading", async () => {
    const t = await resume({ ageHours: 0, usage: usage.slice(0, 1) });
    await t.prompt("next", "Keep working on the filter");
    await until(() => t.delegate.sent.length === 1);
    expect(t.choice()).toBeUndefined();
    expect(t.notes()).toContainEqual(expect.stringContaining("96%"));
  });
});

describe("a full model that has room again soon", () => {
  const values = RoutingValuesSchema.parse({ ...VALUES, askOnQuota: true });
  const usage = (usedPct: number, minutes: number): UsageInfo[] => [
    { providerId: "codex", windows: [{ id: "5h", label: "5-hour", usedPct, resetsAt: new Date(Date.now() + minutes * 60_000 + 5_000).toISOString() }] },
    { providerId: "claude", windows: [{ id: "5h", label: "Session", usedPct: 10 }] },
  ];
  async function followUp(report: UsageInfo[]) {
    const t = await setup({ values, usage: report });
    const delegate = new FakeAgent("existing", { provider: "codex/gpt", modeId: "auto" });
    t.agents.set(delegate.id, delegate);
    await t.open({ key: "k", binding: { target: "codex/gpt", reason: "no keywords matched", delegateId: delegate.id, tierId: "medium", entryId: "m1" } });
    await t.prompt("next", "Keep working on the filter");
    return { ...t, delegate, asked: () => t.events.some((event) => event.type === "session.permission") };
  }

  it("keeps the chat there and says when", async () => {
    const t = await followUp(usage(92, 40));
    await until(() => t.delegate.sent.length === 1);
    expect(t.asked()).toBe(false);
    expect(t.notes()).toContainEqual(expect.stringContaining("codex/gpt is at 92% of its 5-hour limit, which resets in 40 min. This chat stays on it until then; use /reroute"));
    expect(t.recorded).toContainEqual(expect.objectContaining({ type: "quota", outcome: "stay-reset-soon", usedPct: 92 }));
  });

  it.each([
    ["the reset is hours away", 92, 180, "resets in 3 h"],
    ["it is nearly exhausted", 98, 40, "resets in 40 min"],
  ])("still offers a switch when %s", async (_label, usedPct, minutes, when) => {
    const t = await followUp(usage(usedPct, minutes));
    await until(t.asked);
    expect(t.events.find((event) => event.type === "session.permission")).toMatchObject({ request: { description: expect.stringContaining(when) } });
    expect(t.delegate.sent).toEqual([]);
  });
});

describe("moving between models", () => {
  const done = (agent: FakeAgent, turnId: string) => {
    agent.emit({ type: "turn_started", turnId });
    agent.emit({ type: "turn_completed", turnId });
  };
  const row = (type: string, text: string, at = Date.now()) => ({ item: { type, text }, timestamp: new Date(at).toISOString() });

  async function awayAndBack(change?: (first: FakeAgent) => void) {
    const t = await setup();
    const chat = t.agents.get("auto-1")!;
    chat.rows = [row("user_message", "Before the move", Date.now() - 60_000)];
    await t.open();
    await t.prompt("m1", "Hello");
    await until(() => t.created[0]?.sent.length === 1);
    const first = t.created[0]!;
    done(first, "t1");
    await t.command("m2", "reroute", "claude/opus Take over");
    await until(() => t.created[1]?.sent.length === 1);
    await until(() => first.archived);
    chat.rows.push(row("user_message", "Said while away"), row("assistant_message", "Done while away"));
    done(t.created[1]!, "t2");
    change?.(first);
    await t.command("m3", "reroute", "codex/gpt Carry on");
    return { ...t, first, second: t.created[1]! };
  }

  it("goes back to the earlier session with only what happened since", async () => {
    const t = await awayAndBack();
    await until(() => t.first.sent.length === 2);
    expect(t.created).toHaveLength(2);
    expect(t.first.archived).toBe(false);
    const [handoff] = t.first.sent[1]!.options.attachments as Array<{ text: string }>;
    expect(handoff!.text).toContain("You worked on this Paseo conversation earlier");
    expect(handoff!.text).toContain("Said while away");
    expect(handoff!.text).not.toContain("Before the move");
    await until(() => t.second.archived);
    expect(t.notes().at(-1)).toContain("continues its earlier session");
    expect(t.persisted()?.persistence.data).toMatchObject({ binding: { delegateId: t.first.id }, parked: [{ model: "claude/opus", delegateId: t.second.id }] });
    expect(t.recorded.filter((event) => event.type === "route")).toMatchObject([
      { cause: "first-message", to: "codex/gpt", returned: false },
      { cause: "reroute", from: "codex/gpt", to: "claude/opus", returned: false },
      { cause: "reroute", from: "claude/opus", to: "codex/gpt", returned: true, handoffUserMessages: 1 },
    ]);
  });

  it.each([
    ["cannot be reopened", (first: FakeAgent) => void (first.reloadError = new Error("session file missing"))],
    ["was deleted", (first: FakeAgent) => void (first.deleted = true)],
    ["is in use on its own", (first: FakeAgent) => void (first.archived = false)],
  ])("starts a new session with a full summary when the earlier one %s", async (_label, change) => {
    const t = await awayAndBack(change);
    await until(() => t.created[2]?.sent.length === 1);
    expect(t.first.sent).toHaveLength(1);
    const [handoff] = t.created[2]!.sent[0]!.options.attachments as Array<{ text: string }>;
    expect(handoff!.text).toContain("Before the move");
    expect(t.turnState("m3")).toEqual(["started"]);
  });

  it.each([["auto", true], ["high", false]] as const)("goes back to a session started before thinking levels were known, with thinking on %s: %s", async (thinking, returns) => {
    const t = await setup();
    const earlier = new FakeAgent("earlier", { provider: "claude/opus", modeId: "default" });
    earlier.archived = true;
    const now = new FakeAgent("now", { provider: "codex/gpt", modeId: "auto" });
    t.agents.set(earlier.id, earlier).set(now.id, now);
    await t.open({
      key: "k",
      controls: { mode: "ask", thinking, speed: "normal" },
      binding: { target: "codex/gpt", reason: "chosen with /reroute", delegateId: now.id },
      parked: [{ model: "claude/opus", thinking: "", delegateId: earlier.id, leftAt: Date.now() - 1_000 }],
    });
    await t.command("m1", "reroute", "claude/opus Carry on");
    await until(() => (returns ? earlier : t.created[0])?.sent.length === 1);
    expect(t.created).toHaveLength(returns ? 0 : 1);
    if (returns) expect(t.notes().at(-1)).toMatch(/^Auto → claude\/opus · chosen/);
  });

  it("brings the earlier session to the chat's current permissions", async () => {
    const t = await setup();
    await t.open();
    await t.prompt("m1", "Hello");
    await until(() => t.created[0]?.sent.length === 1);
    done(t.created[0]!, "t1");
    await t.command("m2", "reroute", "claude/opus Take over");
    await until(() => t.created[1]?.sent.length === 1);
    done(t.created[1]!, "t2");
    await until(() => t.created[0]!.archived);
    await t.send({ type: "session.configure", sessionId: "s1", requestId: "cfg", changes: { mode: "full-access" } });
    await t.command("m3", "reroute", "codex/gpt Carry on");
    await until(() => t.created[0]!.sent.length === 2);
    expect(t.created[0]!.sent[1]!.options.sessionMode).toBe("full-access");
  });

  it("reads back past a long run of tool calls for the summary", async () => {
    const t = await setup();
    const at = Date.now() - 60_000;
    t.agents.get("auto-1")!.rows = [
      row("user_message", "Only trade in the paper account", at),
      row("assistant_message", "Understood", at),
      ...Array.from({ length: 700 }, (_, index) => ({ item: { type: "tool_call", name: "Bash", status: "completed", detail: { command: `step ${index}` } }, timestamp: new Date(at).toISOString() })),
    ];
    await t.open();
    await t.prompt("m1", "Hello");
    await until(() => t.created[0]?.sent.length === 1);
    done(t.created[0]!, "t1");
    await t.command("m2", "reroute", "claude/opus Take over");
    await until(() => t.created[1]?.sent.length === 1);
    const [handoff] = t.created[1]!.sent[0]!.options.attachments as Array<{ text: string }>;
    expect(handoff!.text).toContain("Only trade in the paper account");
    expect(handoff!.text).toContain("step 699");
  });
});

describe("tier escalation", () => {
  const LONG = "Design the multi-node storage migration and review every consumer of the old format";
  const yes = '{"escalate":true,"tier":"Complex","why":"multi-node migration design"}';

  const settle = () => new Promise((done) => setTimeout(done, 5));

  it("waits for a helper when none is there, as after a daemon restart", async () => {
    const t = await chat("auto", yes);
    closeClassifiers();
    await t.prompt("next", LONG);
    await until(() => t.created[0]?.sent.length === 1);
    expect(t.created[0]!.config.provider).toBe("claude/opus");
    expect(t.recorded[0]).toMatchObject({ type: "classify", outcome: "answered", cold: true });
  });

  it("waits for a helper that is still starting", async () => {
    const warm = gate();
    const t = await chat("auto", yes, warm.promise);
    await t.prompt("next", LONG);
    await settle();
    expect(t.delegate.sent).toEqual([]);
    warm.release();
    await until(() => t.created[0]?.sent.length === 1);
    expect(t.recorded[0]).toMatchObject({ type: "classify", outcome: "answered", cold: true });
  });

  it("skips the check, without delay, after a helper could not start", async () => {
    const t = await chat("auto", yes, Promise.reject(new Error("offline")));
    await until(() => t.helpers.every((helper) => helper.archived));
    await t.prompt("next", LONG);
    await until(() => t.delegate.sent.length === 1);
    expect(t.created).toEqual([]);
    expect(t.recorded).toEqual([expect.objectContaining({ type: "classify", outcome: "not-ready" })]);
  });

  it("checks less often after several answers that changed nothing, unless keywords point higher", async () => {
    const t = await chat("auto", '{"escalate":false}');
    const questions = () => t.helpers.flatMap((helper) => helper.asked).filter((prompt) => prompt.includes("harder tier"));
    const say = async (index: number, text: string) => {
      await settle();
      await t.prompt(`p${index}`, text);
      await until(() => t.delegate.sent.length === index);
      t.delegate.emit({ type: "turn_started", turnId: `t${index}` });
      t.delegate.emit({ type: "turn_completed", turnId: `t${index}` });
    };
    const plain = "Please also update the wording of the third button label";
    for (let index = 1; index <= 8; index++) await say(index, plain);
    expect(questions()).toHaveLength(3);
    expect(questions()[1]).toContain(`"previousRequest":"${plain}"`);
    await say(9, plain);
    expect(questions()).toHaveLength(4);
    await say(10, "Now plan the wording of every other button label in the app");
    expect(questions()).toHaveLength(5);
    expect(t.recorded.filter((event) => event.type === "classify" && event.outcome === "paused")).toHaveLength(5);
    expect(t.recorded.filter((event) => event.type === "classify" && event.outcome === "stay")).toHaveLength(5);
  });

  it("goes on checking every message when the checks fail, and after a pause that lasted half an hour", async () => {
    const plain = "Please also update the wording of the third button label";
    const talk = async (t: Awaited<ReturnType<typeof chat>>, from: number, to: number) => {
      for (let index = from; index <= to; index++) {
        await settle();
        await t.prompt(`p${index}`, plain);
        await until(() => t.delegate.sent.length === index);
        t.delegate.emit({ type: "turn_started", turnId: `t${index}` });
        t.delegate.emit({ type: "turn_completed", turnId: `t${index}` });
      }
    };
    const outcomes = (t: Awaited<ReturnType<typeof chat>>) => t.recorded.flatMap((event) => (event.type === "classify" ? [event.outcome] : []));
    const failing = await chat("auto", "no idea");
    await talk(failing, 1, 5);
    expect(outcomes(failing)).toEqual(Array(5).fill("failed"));
    expect(failing.recorded[0]).toMatchObject({ failure: "bad-reply" });
    closeClassifiers();
    const resting = await chat("auto", '{"escalate":false}');
    await talk(resting, 1, 4);
    expect(outcomes(resting)).toEqual(["stay", "stay", "stay", "paused"]);
    later(31 * 60_000);
    // The helper that waited is too old now; a look at the chat starts a new one.
    await resting.prompt("p5", plain);
    await until(() => resting.delegate.sent.length === 5);
    expect(outcomes(resting).at(-1)).not.toBe("paused");
  });

  it("checks even a short message that has a harder tier's keyword", async () => {
    const t = await chat("auto", yes);
    await t.prompt("next", "plan this first");
    await until(() => t.created[0]?.sent.length === 1);
    expect(t.created[0]!.config.provider).toBe("claude/opus");
    closeClassifiers();
    const stays = await chat("auto", '{"escalate":false}');
    await stays.prompt("next", "plan this first");
    await until(() => stays.delegate.sent.length === 1);
    expect(stays.recorded).toEqual([expect.objectContaining({ type: "classify", outcome: "stay" })]);
    // The classifier saw the keyword and said no, so there is no hint to move by hand.
    expect(stays.notes().join("\n")).not.toContain("/reroute");
  });

  async function chat(escalate: "off" | "ask" | "auto", reply: string, helperGate?: Promise<void>) {
    const values = RoutingValuesSchema.parse({
      ...VALUES, escalate, classifier: { mode: "model", provider: "claude", model: "opus" },
    });
    const t = await setup({ values, classifierReply: reply, ...(helperGate ? { helperGate } : {}) });
    const delegate = new FakeAgent("existing", { provider: "codex/gpt", modeId: "auto" });
    t.agents.set(delegate.id, delegate);
    await t.open({
      key: "existing-chat",
      binding: { target: "codex/gpt", reason: "no keywords matched", delegateId: delegate.id, tierId: "medium", entryId: "m1" },
      lastActivityAt: Date.now(),
      firstRequest: "Add a year filter",
      lastRequest: "Test the year filter",
    });
    // Opening the chat starts the helper the check needs.
    await settle();
    const choice = () => t.events.find((event) => event.type === "session.permission");
    const answer = async (id: "keep" | "switch" | "cancel") => {
      const question = choice();
      if (question?.type !== "session.permission") throw new Error("Missing routing choice");
      await t.send({
        type: "session.permission", sessionId: "s1", permissionId: question.request.id,
        response: { behavior: id === "cancel" ? "deny" : "allow", selectedActionId: id },
      });
    };
    return { ...t, delegate, choice, answer };
  }

  it("does not count broken output", async () => {
    const t = await chat("auto", 'I cannot decide whether to return "escalate":false or "escalate":true');
    for (let i = 1; i <= 4; i++) {
      await settle();
      await t.prompt("p" + i, "Please also update the wording of the third button label");
      await until(() => t.delegate.sent.length === i);
      t.delegate.emit({ type: "turn_started", turnId: "t" + i });
      t.delegate.emit({ type: "turn_completed", turnId: "t" + i });
    }
    const outcomes = t.recorded.flatMap((e) => (e.type === "classify" ? [e.outcome] : []));
    expect(outcomes).toEqual(Array(4).fill("failed"));
  });

  it("does not suggest a declined tier on the next keyword", async () => {
    const t = await chat("ask", '{"escalate":true,"tier":"Complex","why":"migration"}');
    await t.prompt("p1", "plan the migration");
    await until(() => !!t.choice());
    await t.answer("keep");
    await until(() => t.delegate.sent.length === 1);
    t.delegate.emit({ type: "turn_started", turnId: "t1" });
    t.delegate.emit({ type: "turn_completed", turnId: "t1" });
    await settle();
    await t.prompt("p2", "revise the plan");
    await until(() => t.delegate.sent.length === 2);
    expect(t.notes().join("")).not.toContain("/reroute Complex");
  });

  it("expires the saved 1.9.0 pause after 30 minutes", async () => {
    const values = RoutingValuesSchema.parse({ ...VALUES, escalate: "auto", classifier: { mode: "model", provider: "claude", model: "opus" } });
    const t = await setup({ values, classifierReply: '{"escalate":false}' });
    const delegate = new FakeAgent("old", { provider: "codex/gpt", modeId: "auto" });
    t.agents.set(delegate.id, delegate);
    await t.open({
      key: "old",
      binding: { target: "codex/gpt", reason: "no keywords matched", delegateId: "old", tierId: "medium", entryId: "m1" },
      lastActivityAt: Date.now() - 45 * 60_000,
      escalationPace: { stays: 3, skip: 5 },
    });
    await settle();
    await t.prompt("p1", "Design the multi-node storage migration and review every consumer of the old format");
    await until(() => delegate.sent.length === 1);
    expect(t.recorded[0]).toMatchObject({ type: "classify", outcome: "stay" });
  });

  it("asks before moving to a harder tier, then sends only to the new model with a summary", async () => {
    const t = await chat("ask", yes);
    await t.prompt("next", LONG);
    await until(() => Boolean(t.choice()));
    expect(t.choice()).toMatchObject({ request: { description: expect.stringContaining("multi-node migration design") } });
    expect(t.delegate.sent).toEqual([]);
    await t.answer("switch");
    await until(() => t.created[0]?.sent.length === 1);
    expect(t.created[0]!.config.provider).toBe("claude/opus");
    expect(t.created[0]!.sent[0]).toMatchObject({ options: { attachments: [expect.objectContaining({ title: "Auto handoff" })] } });
    expect(t.delegate.sent).toEqual([]);
  });

  it("checks a long message in Chinese, and not a short one", async () => {
    const t = await chat("auto", yes);
    await t.prompt("next", "请把整个存储层迁移到多节点架构，并检查所有仍在使用旧格式的模块");
    await until(() => t.created[0]?.sent.length === 1);
    expect(t.created[0]!.config.provider).toBe("claude/opus");
    const short = await chat("auto", yes);
    await short.prompt("next", "继续吧，然后运行测试");
    await until(() => short.delegate.sent.length === 1);
    expect(short.recorded).toEqual([]);
  });

  it("moves up without asking in automatic mode", async () => {
    const t = await chat("auto", yes);
    await t.prompt("next", LONG);
    await until(() => t.created[0]?.sent.length === 1);
    expect(t.choice()).toBeUndefined();
    expect(t.created[0]!.config.provider).toBe("claude/opus");
    expect(t.delegate.sent).toEqual([]);
  });

  it("does not ask again for a tier the user declined", async () => {
    const t = await chat("ask", yes);
    await t.prompt("one", LONG);
    await until(() => Boolean(t.choice()));
    await t.answer("keep");
    await until(() => t.delegate.sent.length === 1);
    t.delegate.emit({ type: "turn_started", turnId: "first" });
    t.delegate.emit({ type: "turn_completed", turnId: "first" });
    await until(() => t.turnState("one").includes("completed"));
    await t.prompt("two", `${LONG} again`);
    await until(() => t.delegate.sent.length === 2);
    expect(t.events.filter((event) => event.type === "session.permission")).toHaveLength(1);
    expect(t.created).toEqual([]);
  });

  it.each([
    ["off", yes, LONG],
    ["ask", yes, "Continue"],
    ["ask", '{"escalate":false}', LONG],
    ["ask", '{"escalate":true,"tier":"Simple"}', LONG],
    ["ask", "complex", LONG],
  ] as const)("keeps the model (%s, %s)", async (mode, reply, text) => {
    const t = await chat(mode, reply);
    await t.prompt("next", text);
    await until(() => t.delegate.sent.length === 1);
    expect(t.choice()).toBeUndefined();
    expect(t.created).toEqual([]);
  });
});

describe("automatic quota recovery", () => {
  const values = RoutingValuesSchema.parse({ ...VALUES, resumeOnQuota: true });
  const healthy: UsageInfo = { providerId: "claude", windows: [{ id: "5h", label: "Session", usedPct: 10 }] };
  const thirdPartyLimit = "5-hour third-party usage limit reached. Switch to Gemini models or wait for your limit to reset. Resets in 4h48m20s.";

  async function begin({ usage = [healthy], enabled = true }: { usage?: UsageInfo[]; enabled?: boolean } = {}) {
    const t = await setup({ values: { ...values, resumeOnQuota: enabled }, usage });
    await t.open();
    await t.prompt("task", "Add the second migration step");
    await until(() => t.created[0]?.sent.length === 1);
    const original = t.created[0]!;
    original.emit({ type: "turn_started", turnId: "original" });
    return { ...t, original };
  }

  it("uses a known-good model in the same tier and sends a resume, not the original prompt", async () => {
    const t = await begin();
    const error = "You’ve hit your usage limit. Try again later.";
    t.original.emit({ type: "turn_failed", turnId: "original", error });
    t.original.emit({ type: "turn_failed", turnId: "original", error });
    await until(() => t.created[1]?.sent.length === 1);
    const replacement = t.created[1]!;
    expect(replacement.config.provider).toBe("claude/opus");
    expect(replacement.sent[0]).toMatchObject({
      text: expect.stringContaining("inspect the current workspace"),
      options: { attachments: [
        expect.objectContaining({ title: "Auto handoff", text: expect.stringContaining("Interrupted request (context): Add the second migration step") }),
      ] },
    });
    expect(t.turnState("task")).toEqual(["started"]);
    expect(t.events.some((event) => event.type === "session.permission")).toBe(false);
    expect(t.persisted()?.persistence.data).toMatchObject({
      binding: { delegateId: replacement.id, tierId: "medium" },
      lastRequest: "Add the second migration step",
    });
    replacement.emit({ type: "turn_started", turnId: "recovery" });
    replacement.emit({ type: "turn_completed", turnId: "recovery" });
    expect(t.turnState("task")).toEqual(["started", "completed"]);
  });

  async function asked(options: Parameters<typeof begin>[0] = {}) {
    const t = await begin({ enabled: false, ...options });
    const cards = () => t.events.flatMap((event) => (event.type === "session.permission" ? [event.request] : []));
    const answer = (selectedActionId: string | undefined) => t.send({
      type: "session.permission", sessionId: "s1", permissionId: cards().at(-1)!.id,
      response: selectedActionId ? { behavior: "allow", selectedActionId } : { behavior: "deny" },
    });
    t.original.emit({ type: "turn_failed", turnId: "original", error: "You've hit your usage limit" });
    return { ...t, cards, answer };
  }

  it("asks before continuing, and offers no retry on the model without quota", async () => {
    const t = await asked();
    await until(() => t.cards().length === 1);
    expect(t.turnState("task")).toEqual(["started", "failed"]);
    expect(t.created).toHaveLength(1);
    expect(t.cards()[0]!.title).toContain("ran out of quota");
    expect(t.cards()[0]!.actions!.map(({ id }) => id)).toEqual(["continue", "dismiss"]);
    await t.answer("continue");
    await until(() => t.created[1]?.sent.length === 1);
    expect(t.created[1]!.config.provider).toBe("claude/opus");
  });

  it("starts nothing when the user stops", async () => {
    const t = await asked();
    await until(() => t.cards().length === 1);
    await t.answer(undefined);
    await new Promise((done) => setTimeout(done, 15));
    expect(t.created).toHaveLength(1);
  });

  it("shows no card when no other model has known quota", async () => {
    const t = await asked({ usage: [] });
    await new Promise((done) => setTimeout(done, 15));
    expect(t.cards()).toEqual([]);
  });

  it("resumes on Claude's 5-hour limit", async () => {
    const t = await begin();
    t.original.emit({ type: "turn_failed", turnId: "original", error: "You've hit your 5-hour limit · resets 1:20pm (America/Los_Angeles)" });
    await until(() => t.created[1]?.sent.length === 1);
    expect(t.created[1]!.config.provider).toBe("claude/opus");
    expect(t.turnState("task")).toEqual(["started"]);
  });

  it("reads usage again after a long turn instead of judging by the reading from its start", async () => {
    const start = Date.now();
    const usage: UsageInfo[] = [{ ...healthy, fetchedAt: new Date(start).toISOString() }];
    const t = await begin({ usage });
    const later = start + 2 * 3_600_000;
    const clock = vi.spyOn(Date, "now").mockImplementation(() => later);
    try {
      usage[0] = { ...healthy, fetchedAt: new Date(later).toISOString() };
      t.original.emit({ type: "turn_failed", turnId: "original", error: "You've hit your 5-hour limit" });
      await until(() => t.created[1]?.sent.length === 1 || t.turnState("task").includes("failed"));
    } finally {
      clock.mockRestore();
    }
    expect(t.turnState("task")).toEqual(["started"]);
    expect(t.created).toHaveLength(2);
  });

  it("resumes when the quota failure was missed during a reconnect", async () => {
    const t = await begin();
    t.original.lastError = "You've hit your 5-hour limit";
    t.original.emit({ type: "subscription_restored" });
    await until(() => t.created[1]?.sent.length === 1);
    expect(t.turnState("task")).toEqual(["started"]);
  });

  it("resumes when the watchdog finds a quota failure it was never told about", async () => {
    const t = await setup({ values, usage: [healthy], watchIntervalMs: 15 });
    await t.open();
    await t.prompt("task", "Add the second migration step");
    await until(() => t.created[0]?.sent.length === 1);
    t.created[0]!.lastError = "You've hit your 5-hour limit";
    t.created[0]!.emit({ type: "turn_started", turnId: "original" });
    await until(() => t.created[1]?.sent.length === 1);
    expect(t.created[1]!.config.provider).toBe("claude/opus");
  });

  it("does not steer a message into the exhausted model while the resume starts", async () => {
    let release!: () => void;
    const gate = new Promise<void>((resolve) => (release = resolve));
    const t = await setup({ values, usage: [healthy], create: async (agent) => { if (agent.config.provider === "claude/opus") await gate; } });
    await t.open();
    await t.prompt("task", "Add the second migration step");
    await until(() => t.created[0]?.sent.length === 1);
    const original = t.created[0]!;
    original.emit({ type: "turn_started", turnId: "original" });
    original.emit({ type: "turn_failed", turnId: "original", error: "You've hit your usage limit" });
    await until(() => t.created.length === 2, "the replacement to be starting");
    await t.send({ type: "session.prompt", sessionId: "s1", prompt: { clientMessageId: "late", delivery: "steer", input: { type: "message", content: [{ type: "text", text: "Also update the docs" }] } } });
    await until(() => t.events.some((event) => event.type === "session.prompt_result" && event.clientMessageId === "late"));
    release();
    await until(() => t.created[1]?.sent.length === 1);
    expect(original.sent).toHaveLength(1);
    expect(t.events.find((event) => event.type === "session.prompt_result" && event.clientMessageId === "late")).toMatchObject({ result: { type: "failed" } });
  });

  it("attempts recovery only once when the replacement also exhausts its quota", async () => {
    const t = await begin();
    t.original.emit({ type: "turn_failed", turnId: "original", error: "You've hit your usage limit" });
    await until(() => t.created[1]?.sent.length === 1);
    t.created[1]!.emit({ type: "turn_started", turnId: "recovery" });
    t.created[1]!.emit({ type: "turn_failed", turnId: "recovery", error: "You've hit your session limit" });
    expect(t.turnState("task")).toEqual(["started", "failed"]);
    expect(t.created).toHaveLength(2);
  });

  it.each([
    ["no usage report", []],
    ["usage above the threshold", [{ ...healthy, windows: [{ id: "5h", label: "Session", usedPct: 96 }] }]],
    ["an outdated report", [{ ...healthy, fetchedAt: new Date(Date.now() - 3_600_000).toISOString() }]],
  ] as const)("keeps the original failure when the other model has %s", async (_label, usage) => {
    const t = await begin({ usage: [...usage] });
    t.original.emit({ type: "turn_failed", turnId: "original", error: "You've hit your usage limit" });
    await until(() => t.turnState("task").includes("failed"));
    expect(t.created).toHaveLength(1);
    expect(t.original.archived).toBe(false);
  });

  it.each([
    [false, "You've hit your usage limit"],
    [true, "HTTP 429: Server is temporarily limiting requests (not your usage limit)"],
    [false, "RESOURCE_EXHAUSTED: The model is overloaded"],
  ])("preserves ordinary failures and the disabled setting (%s, %s)", async (enabled, error) => {
    const t = await begin({ enabled });
    t.original.emit({ type: "turn_failed", turnId: "original", error });
    expect(t.turnState("task")).toEqual(["started", "failed"]);
    expect(t.created).toHaveLength(1);
  });

  it.each([
    ["failed", "RESOURCE_EXHAUSTED: Model quota limit exceeded", false, true, "antigravity/claude-opus-5-5"],
    ["failed", "Individual quota reached. Please upgrade your subscription.", false, true, null],
    ["completed", "Individual quota reached. Please upgrade your subscription to increase your limits. Resets in 4h30m30s.", false, true, null],
    ["failed", thirdPartyLimit, true, true, "antigravity/gemini-4-neon"],
    ["completed", thirdPartyLimit, true, true, "antigravity/gemini-4-neon"],
    ["reconnected", thirdPartyLimit, true, true, "antigravity/gemini-4-neon"],
    ["completed", thirdPartyLimit, true, false, null],
  ] as const)("handles Antigravity quota after a %s turn (%s, third-party first: %s, resume: %s)", async (end, error, thirdPartyFirst, resumeOnQuota, target) => {
    const thirdParty = [
      { id: "opus", provider: "antigravity", model: "claude-opus-5-5" },
      { id: "gpt", provider: "antigravity", model: "gpt-5-5" },
    ];
    const gemini = [
      { id: "neon", provider: "antigravity", model: "gemini-4-neon" },
      { id: "hydrogen", provider: "antigravity", model: "gemini-4-hydrogen" },
    ];
    const picks = RoutingValuesSchema.parse({
      resumeOnQuota,
      defaultTierId: "medium",
      tiers: [{
        id: "medium", name: "Medium",
        entries: thirdPartyFirst ? [...thirdParty, ...gemini] : [...gemini, ...thirdParty],
      }],
    });
    const usage = [{ providerId: "antigravity", windows: [
      { id: "gemini-5h", label: "Gemini", usedPct: 25 },
      { id: "3p-5h", label: "Claude and GPT", usedPct: 10 },
    ] }];
    const t = await setup({ values: picks, usage });
    await t.open();
    await t.prompt("task", "Transfer the first batch");
    await until(() => t.created[0]?.sent.length === 1);
    const original = t.created[0]!;
    expect(original.config.provider).toBe(`antigravity/${thirdPartyFirst ? thirdParty[0]!.model : gemini[0]!.model}`);
    original.emit({ type: "turn_started", turnId: "agy" });
    if (end === "failed") {
      original.emit({ type: "turn_failed", turnId: "agy", error });
    } else {
      const warning = `⚠ ${error}`;
      original.emit({ type: "timeline", turnId: "agy", item: { type: "assistant_message", text: "Updated the files.\n" } });
      original.emit({ type: "timeline", turnId: "agy", item: { type: "assistant_message", text: warning.slice(0, 24) } });
      original.emit({ type: "timeline", turnId: "agy", item: { type: "assistant_message", text: warning.slice(24) } });
      expect(t.turnState("task")).toEqual(["started"]);
      if (end === "reconnected") original.emit({ type: "subscription_restored" });
      else original.emit({ type: "turn_completed", turnId: "agy", usage: { inputTokens: 10 } });
      expect(t.events.some((event) => event.type === "session.usage")).toBe(false);
    }
    if (target) {
      await until(() => t.created[1]?.sent.length === 1);
      const replacement = t.created[1]!;
      expect(replacement.config.provider).toBe(target);
      expect(replacement.sent[0]!.options).toMatchObject({
        attachments: [expect.objectContaining({ title: "Auto handoff", text: expect.stringContaining("Interrupted request (context): Transfer the first batch") })],
      });
      replacement.emit({ type: "turn_started", turnId: "replacement" });
      replacement.emit({ type: "turn_completed", turnId: "replacement" });
      expect(t.turnState("task")).toEqual(["started", "completed"]);
    } else {
      await until(() => t.turnState("task").includes("failed"));
      expect(t.created).toHaveLength(1);
    }
  });

  const complexValues = (recovery: "auto" | "ask") => RoutingValuesSchema.parse({
    recovery,
    defaultTierId: "complex",
    tiers: [{
      id: "complex",
      name: "Complex",
      pick: "balance",
      entries: [
        { id: "c1", provider: "claude", model: "claude-opus-5-6" },
        { id: "c2", provider: "codex", model: "gpt-6.3-astra" },
        { id: "c3", provider: "antigravity", model: "gemini-4-carbon" },
        { id: "c4", provider: "antigravity", model: "claude-opus-5-5" },
      ],
    }],
  });
  const complexProviders = [
    { ...PROVIDERS[0]!, models: [{ id: "claude-opus-5-6", isDefault: true, thinkingOptions: [{ id: "medium" }] }] },
    { ...PROVIDERS[1]!, models: [{ id: "gpt-6.3-astra", isDefault: true, thinkingOptions: [{ id: "medium" }] }] },
    {
      ...PROVIDERS[2]!,
      models: [
        { id: "gemini-4-carbon", isDefault: true, thinkingOptions: [{ id: "medium" }] },
        { id: "claude-opus-5-5", thinkingOptions: [{ id: "medium" }] },
      ],
    },
  ];
  const antigravityFreshWindows = (now: number) => [
    { id: "gemini-5h", label: "Gemini · 5h", usedPct: 13, resetsAt: new Date(now + 3 * 3_600_000).toISOString(), durationSeconds: 18_000 },
    { id: "gemini-weekly", label: "Gemini · Weekly", usedPct: 28, resetsAt: new Date(now + 6 * 86_400_000).toISOString(), durationSeconds: 604_800 },
    { id: "3p-5h", label: "Claude and GPT · 5h", usedPct: 38, resetsAt: new Date(now + 3 * 3_600_000).toISOString(), durationSeconds: 18_000 },
    { id: "3p-weekly", label: "Claude and GPT · Weekly", usedPct: 69, resetsAt: new Date(now + 5 * 86_400_000).toISOString(), durationSeconds: 604_800 },
  ];

  it.each([
    ["stale (>20 min old)", "stale"],
    ["not fetched yet", "not_fetched"],
  ] as const)("refreshes manual Antigravity usage and resumes on Gemini after Claude 5-hour limit (%s)", async (_label, mode) => {
    const now = Date.now();
    let claudeUsed = 63;
    const forcedCalls: string[][] = [];
    const listUsageReports = vi.fn(async (options?: { reportIds?: string[]; forceRefresh?: boolean }) => {
      if (options?.forceRefresh) {
        forcedCalls.push(options.reportIds ?? []);
        return {
          reports: [{
            id: "antigravity:acc",
            sourceId: "antigravity",
            refresh: "manual",
            fetchedAt: new Date(now).toISOString(),
            successfulAt: new Date(now).toISOString(),
            providerInstances: [{ id: "antigravity" }],
            report: { status: "available", windows: antigravityFreshWindows(now) },
          }],
        };
      }
      return {
        reports: [
          {
            id: "claude:acc",
            sourceId: "claude",
            fetchedAt: new Date(now).toISOString(),
            successfulAt: new Date(now).toISOString(),
            providerInstances: [{ id: "claude" }],
            report: { status: "available", windows: [{ id: "five_hour", label: "Session", usedPct: claudeUsed, resetsAt: new Date(now + 3 * 3_600_000).toISOString(), durationSeconds: 18_000 }] },
          },
          {
            id: "codex:acc",
            sourceId: "codex",
            fetchedAt: new Date(now).toISOString(),
            successfulAt: new Date(now).toISOString(),
            providerInstances: [{ id: "codex" }],
            report: { status: "available", windows: [{ id: "five_hour", label: "5-hour", usedPct: 100, resetsAt: new Date(now + 3 * 3_600_000).toISOString(), durationSeconds: 18_000 }] },
          },
          mode === "stale"
            ? {
                id: "antigravity:acc",
                sourceId: "antigravity",
                refresh: "manual",
                fetchedAt: new Date(now - 21 * 60_000).toISOString(),
                successfulAt: new Date(now - 21 * 60_000).toISOString(),
                providerInstances: [{ id: "antigravity" }],
                report: { status: "available", windows: antigravityFreshWindows(now) },
              }
            : {
                id: "antigravity:acc",
                sourceId: "antigravity",
                refresh: "manual",
                fetchedAt: new Date(now).toISOString(),
                providerInstances: [{ id: "antigravity" }],
                report: { status: "not_fetched" },
              },
        ],
      };
    });
    const t = await setup({ values: complexValues("auto"), snapshot: () => complexProviders, listUsageReports });
    const delegate = new FakeAgent("existing", { provider: "claude/claude-opus-5-6", modeId: "default" });
    t.agents.set(delegate.id, delegate);
    await t.open({ key: "k", binding: { target: "claude/claude-opus-5-6", reason: "classifier", delegateId: delegate.id, tierId: "complex", entryId: "c1" } });
    await t.prompt("task", "Continue investigating the router");
    await until(() => delegate.sent.length === 1);
    claudeUsed = 100;
    delegate.emit({ type: "turn_started", turnId: "orig" });
    delegate.emit({ type: "turn_failed", turnId: "orig", error: "You've hit your 5-hour limit · resets 2pm (America/Los_Angeles)", code: "rate_limit" });
    await until(() => t.created[0]?.sent.length === 1 || t.turnState("task").includes("failed"));
    expect(forcedCalls).toEqual([["antigravity:acc"]]);
    expect(t.created[0]?.config.provider).toBe("antigravity/gemini-4-carbon");
    expect(t.turnState("task")).toEqual(["started"]);
  });

  it("refreshes manual Antigravity usage and offers Gemini in ask mode after Claude 5-hour limit", async () => {
    const now = Date.now();
    let claudeUsed = 63;
    const listUsageReports = vi.fn(async (options?: { reportIds?: string[]; forceRefresh?: boolean }) => {
      if (options?.forceRefresh) {
        return {
          reports: [{
            id: "antigravity:acc",
            sourceId: "antigravity",
            refresh: "manual",
            fetchedAt: new Date(now).toISOString(),
            successfulAt: new Date(now).toISOString(),
            providerInstances: [{ id: "antigravity" }],
            report: { status: "available", windows: antigravityFreshWindows(now) },
          }],
        };
      }
      return {
        reports: [
          {
            id: "claude:acc",
            sourceId: "claude",
            fetchedAt: new Date(now).toISOString(),
            successfulAt: new Date(now).toISOString(),
            providerInstances: [{ id: "claude" }],
            report: { status: "available", windows: [{ id: "five_hour", label: "Session", usedPct: claudeUsed, resetsAt: new Date(now + 3 * 3_600_000).toISOString(), durationSeconds: 18_000 }] },
          },
          {
            id: "antigravity:acc",
            sourceId: "antigravity",
            refresh: "manual",
            fetchedAt: new Date(now).toISOString(),
            providerInstances: [{ id: "antigravity" }],
            report: { status: "not_fetched" },
          },
        ],
      };
    });
    const t = await setup({ values: complexValues("ask"), snapshot: () => complexProviders, listUsageReports });
    const delegate = new FakeAgent("existing", { provider: "claude/claude-opus-5-6", modeId: "default" });
    t.agents.set(delegate.id, delegate);
    await t.open({ key: "k", binding: { target: "claude/claude-opus-5-6", reason: "classifier", delegateId: delegate.id, tierId: "complex", entryId: "c1" } });
    await t.prompt("task", "Continue investigating the router");
    await until(() => delegate.sent.length === 1);
    claudeUsed = 100;
    delegate.emit({ type: "turn_started", turnId: "orig" });
    delegate.emit({ type: "turn_failed", turnId: "orig", error: "You've hit your 5-hour limit · resets 2pm (America/Los_Angeles)", code: "rate_limit" });
    const cards = () => t.events.flatMap((event) => (event.type === "session.permission" ? [event.request] : []));
    await until(() => cards().length === 1);
    expect(cards()[0]!.actions!.map(({ label }) => label)).toContain("Continue on antigravity/gemini-4-carbon");
    expect(listUsageReports).toHaveBeenCalledWith({ reportIds: ["antigravity:acc"], forceRefresh: true });
  });

  it("refreshes an unfetched manual alternative before sending when the current model is over its limit", async () => {
    const now = Date.now();
    const listUsageReports = vi.fn(async (options?: { reportIds?: string[]; forceRefresh?: boolean }) => {
      if (options?.forceRefresh) {
        return {
          reports: [{
            id: "antigravity:acc",
            sourceId: "antigravity",
            refresh: "manual",
            fetchedAt: new Date(now).toISOString(),
            successfulAt: new Date(now).toISOString(),
            providerInstances: [{ id: "antigravity" }],
            report: { status: "available", windows: antigravityFreshWindows(now) },
          }],
        };
      }
      return {
        reports: [
          {
            id: "claude:acc",
            sourceId: "claude",
            fetchedAt: new Date(now).toISOString(),
            successfulAt: new Date(now).toISOString(),
            providerInstances: [{ id: "claude" }],
            report: { status: "available", windows: [{ id: "five_hour", label: "Session", usedPct: 95, resetsAt: new Date(now + 3 * 3_600_000).toISOString(), durationSeconds: 18_000 }] },
          },
          {
            id: "codex:acc",
            sourceId: "codex",
            fetchedAt: new Date(now).toISOString(),
            successfulAt: new Date(now).toISOString(),
            providerInstances: [{ id: "codex" }],
            report: { status: "available", windows: [{ id: "five_hour", label: "5-hour", usedPct: 100, resetsAt: new Date(now + 3 * 3_600_000).toISOString(), durationSeconds: 18_000 }] },
          },
          {
            id: "antigravity:acc",
            sourceId: "antigravity",
            refresh: "manual",
            fetchedAt: new Date(now).toISOString(),
            providerInstances: [{ id: "antigravity" }],
            report: { status: "not_fetched" },
          },
        ],
      };
    });
    const t = await setup({ values: complexValues("ask"), snapshot: () => complexProviders, listUsageReports });
    const delegate = new FakeAgent("existing", { provider: "claude/claude-opus-5-6", modeId: "default" });
    t.agents.set(delegate.id, delegate);
    await t.open({ key: "k", binding: { target: "claude/claude-opus-5-6", reason: "classifier", delegateId: delegate.id, tierId: "complex", entryId: "c1" } });
    await t.prompt("task", "Continue investigating the router");
    const cards = () => t.events.flatMap((event) => (event.type === "session.permission" ? [event.request] : []));
    await until(() => cards().length === 1);
    expect(cards()[0]!.title).toBe("Keep the model or switch?");
    expect(cards()[0]!.description).toContain("antigravity/gemini-4-carbon");
    expect(delegate.sent).toEqual([]);
    expect(listUsageReports).toHaveBeenCalledWith({ reportIds: ["antigravity:acc"], forceRefresh: true });
  });
});

describe("provider outages", () => {
  const three = [{ id: "medium", name: "Medium", entries: [{ id: "m1", provider: "codex", model: "gpt" }, { id: "m2", provider: "claude", model: "opus" }, { id: "m3", provider: "antigravity", model: "gemini-4-neon" }] }];
  const OVERLOAD = { error: "Codex turn failed", code: "serverOverloaded" };

  async function begin(onOutage: "off" | "ask" | "auto" | undefined, tiers: unknown[] = three, text = "Add the second migration step") {
    const values = RoutingValuesSchema.parse({ tiers, defaultTierId: "medium", ...(onOutage ? { onOutage } : {}) });
    const t = await setup({ values });
    await t.open();
    await t.prompt("task", text);
    await until(() => t.created[0]?.sent.length === 1);
    const original = t.created[0]!;
    original.emit({ type: "turn_started", turnId: "original" });
    const cards = () => t.events.flatMap((event) => (event.type === "session.permission" ? [event.request] : []));
    const answer = (selectedActionId: string | undefined, card = cards().at(-1)!) => t.send({
      type: "session.permission", sessionId: "s1", permissionId: card.id,
      response: selectedActionId ? { behavior: "allow", selectedActionId } : { behavior: "deny" },
    });
    const turns = () => t.events.flatMap((event) => (event.type === "session.turn" ? [[event.turnId.replace(/-.*/, ""), event.state, event.error?.message ?? ""]] : []));
    const settle = () => new Promise((done) => setTimeout(done, 15));
    const kinds = () => t.recorded.map((event) => event.type === "route" ? `route:${event.cause}` : event.type);
    return { ...t, original, cards, answer, turns, settle, kinds };
  }
  const complete = (agent: FakeAgent, turnId = "done") => {
    agent.emit({ type: "turn_started", turnId });
    agent.emit({ type: "turn_completed", turnId });
  };

  it("continues on the next provider in the tier, within the same turn, when set to", async () => {
    const t = await begin("auto");
    t.original.emit({ type: "turn_failed", turnId: "original", ...OVERLOAD });
    await until(() => t.created[1]?.sent.length === 1);
    const next = t.created[1]!;
    expect(next.config.provider).toBe("claude/opus");
    expect(next.sent[0]).toMatchObject({
      text: expect.stringContaining("provider had an outage"),
      options: { attachments: [expect.objectContaining({ text: expect.stringContaining("Interrupted request (context): Add the second migration step") })] },
    });
    complete(next);
    expect(t.turnState("task")).toEqual(["started", "completed"]);
    expect(t.cards()).toEqual([]);
    expect(t.notes()).toContain("codex/gpt was overloaded. Continuing on claude/opus with a chat summary.");
    expect(t.recorded.find((event) => event.type === "outage")).toEqual({ type: "outage", model: "codex/gpt", kind: "overloaded", chat: "auto-1" });
    expect(t.recorded.filter((event) => event.type === "route").at(-1)).toMatchObject({ cause: "outage", from: "codex/gpt", to: "claude/opus" });
    expect(JSON.stringify(t.recorded)).not.toContain("Codex turn failed");
    expect(t.persisted()?.persistence.data).toMatchObject({ binding: { target: "claude/opus", tierId: "medium" }, parked: [{ model: "codex/gpt" }], lastRequest: "Add the second migration step" });
  });

  it("moves a message once, and names both models when the second fails too", async () => {
    const t = await begin("auto");
    t.original.emit({ type: "turn_failed", turnId: "original", ...OVERLOAD });
    await until(() => t.created[1]?.sent.length === 1);
    t.created[1]!.emit({ type: "turn_started", turnId: "second" });
    t.created[1]!.emit({ type: "turn_failed", turnId: "second", error: "API Error: Repeated 529 Overloaded errors" });
    await t.settle();
    expect(t.turns().at(-1)).toEqual(["task", "failed", "codex/gpt was overloaded, and claude/opus, which took over, failed too: API Error: Repeated 529 Overloaded errors"]);
    expect(t.created).toHaveLength(2);
    expect(t.cards()).toEqual([]);
    expect(t.persisted()?.persistence.data.binding.target).toBe("claude/opus");
  });

  it("asks by default, once the turn has failed, and continues on request", async () => {
    const t = await begin(undefined);
    t.original.emit({ type: "turn_failed", turnId: "original", ...OVERLOAD });
    expect(t.turns().at(-1)).toEqual(["task", "failed", "Codex turn failed"]);
    await until(() => t.cards().length === 1);
    expect(t.cards()[0]).toMatchObject({ title: "codex/gpt is overloaded", actions: [{ id: "continue", label: "Continue on claude/opus" }, { id: "retry", label: "Try codex/gpt again" }, { id: "dismiss", label: "Stop" }] });
    expect(t.created).toHaveLength(1);
    await t.answer("continue");
    await until(() => t.created[1]?.sent.length === 1);
    expect(t.created[1]!.config.provider).toBe("claude/opus");
    complete(t.created[1]!);
    expect(t.turns().slice(-2)).toEqual([["outage", "started", ""], ["outage", "completed", ""]]);
    // The move is used up, so a failure then ends it without another question.
    expect(t.kinds().filter((kind) => kind !== "turn")).toEqual(["route:first-message", "outage", "route:outage"]);
  });

  it("tries the same model again with its whole conversation, and asks again if that fails", async () => {
    const t = await begin("ask");
    t.original.emit({ type: "turn_failed", turnId: "original", ...OVERLOAD });
    await until(() => t.cards().length === 1);
    await t.answer("retry");
    await until(() => t.original.sent.length === 2);
    expect(t.original.sent[1]!.text).toMatch(/provider had an outage[\s\S]*Add the second migration step$/);
    expect(t.original.sent[1]!.options.attachments).toBeUndefined();
    expect(t.created).toHaveLength(1);
    t.original.emit({ type: "turn_started", turnId: "again" });
    t.original.emit({ type: "turn_failed", turnId: "again", ...OVERLOAD });
    await until(() => t.cards().length === 2);
    await t.answer("retry");
    await until(() => t.original.sent.length === 3);
    expect(t.original.sent[2]!.text).toBe(t.original.sent[1]!.text);
    complete(t.original);
    expect(t.turns().at(-1)).toEqual(["retry", "completed", ""]);
    expect(t.kinds().filter((kind) => kind.startsWith("outage"))).toEqual(["outage", "outage-retry", "outage", "outage-retry"]);
    expect(t.persisted()?.persistence.data).toMatchObject({ lastRequest: "Add the second migration step", choice: { messages: 1 } });
  });

  it("stops when the card is closed, or when another message is sent instead", async () => {
    const t = await begin("ask");
    t.original.emit({ type: "turn_failed", turnId: "original", ...OVERLOAD });
    await until(() => t.cards().length === 1);
    await t.answer(undefined);
    await t.settle();
    expect(t.turns()).toHaveLength(2);
    await t.prompt("second", "Then do the third step");
    await until(() => t.original.sent.length === 2);
    t.original.emit({ type: "turn_started", turnId: "b" });
    t.original.emit({ type: "turn_failed", turnId: "b", ...OVERLOAD });
    await until(() => t.cards().length === 2);
    await t.prompt("third", "Never mind, say hello");
    await until(() => t.original.sent.length === 3);
    expect(t.events.some((event) => event.type === "session.permission_resolved" && event.permissionId === t.cards()[1]!.id)).toBe(true);
    await t.answer("continue", t.cards()[1]!);
    await t.settle();
    expect(t.created).toHaveLength(1);
  });

  it("offers another model of the same provider only when there is no other provider", async () => {
    const models = [{ id: "opus", isDefault: true }, { id: "sonnet" }];
    const values = RoutingValuesSchema.parse({ onOutage: "auto", defaultTierId: "medium", tiers: [{ id: "medium", name: "Medium", entries: [{ id: "a", provider: "claude", model: "opus" }, { id: "b", provider: "claude", model: "opus", thinking: "high" }, { id: "c", provider: "claude", model: "sonnet" }] }] });
    const t = await setup({ values, snapshot: () => PROVIDERS.map((entry) => (entry.provider === "claude" ? { ...entry, models } : entry)) });
    await t.open();
    await t.prompt("task", "Add the second migration step");
    await until(() => t.created[0]?.sent.length === 1);
    t.created[0]!.emit({ type: "turn_started", turnId: "a" });
    t.created[0]!.emit({ type: "turn_failed", turnId: "a", error: "Claude run failed", code: "overloaded" });
    await until(() => t.created[1]?.sent.length === 1);
    expect(t.created[1]!.config.provider).toBe("claude/sonnet");
  });

  it("fails and says why when the tier has no other model, and still offers to try again", async () => {
    const alone = [{ id: "medium", name: "Medium", entries: [{ id: "m1", provider: "codex", model: "gpt" }, { id: "m2", provider: "missing", model: "x" }] }, { id: "other", name: "Other", entries: [{ id: "o", provider: "claude", model: "opus" }] }];
    const auto = await begin("auto", alone);
    auto.original.emit({ type: "turn_failed", turnId: "original", ...OVERLOAD });
    await until(() => auto.turnState("task").includes("failed"));
    expect(auto.turns().at(-1)![2]).toBe("Codex turn failed Medium has no other model that can take over (missing/x: provider not found).");
    expect(auto.created).toHaveLength(1);
    const ask = await begin("ask", alone);
    ask.original.emit({ type: "turn_failed", turnId: "original", ...OVERLOAD });
    await until(() => ask.cards().length === 1);
    expect(ask.cards()[0]!.actions!.map(({ id }) => id)).toEqual(["retry", "dismiss"]);
    expect(ask.cards()[0]!.description).toContain("Medium has no other model");
  });

  it.each([
    ["off", OVERLOAD.error, "serverOverloaded"],
    ["ask", "Please log in again", "authentication_failed"],
    ["auto", "stream disconnected before completion", "responseStreamDisconnected"],
    ["auto", "HTTP 429: Server is temporarily limiting requests (not your usage limit)", undefined],
    ["off", "You've hit your 5-hour limit", undefined],
  ] as const)("only fails (%s, %s)", async (mode, error, code) => {
    const t = await begin(mode);
    t.original.emit({ type: "turn_failed", turnId: "original", error, ...(code ? { code } : {}) });
    await t.settle();
    expect(t.turns()).toEqual([["task", "started", ""], ["task", "failed", error]]);
    expect(t.cards()).toEqual([]);
    expect(t.created).toHaveLength(1);
  });

  it("puts the provider last for new chats, until it completes a turn", async () => {
    const outages = new Outages();
    const values = RoutingValuesSchema.parse({ tiers: three, defaultTierId: "medium", onOutage: "auto" });
    const t = await setup({ values, outages });
    outages.add("codex");
    await t.open();
    await t.prompt("one", "Hello");
    await until(() => t.created[0]?.sent.length === 1);
    expect(t.created[0]!.config.provider).toBe("claude/opus");
    expect(t.notes()[0]).toContain("Codex had an outage in the last 10 minutes, so its models go last.");
    complete(t.created[0]!);
    expect(outages.recent()).toEqual(["codex"]);
    await t.prompt("two", "/", { input: { type: "command", name: "reroute", arguments: "codex/gpt Say hello" } });
    await until(() => t.created[1]?.sent.length === 1);
    complete(t.created[1]!);
    expect(outages.recent()).toEqual([]);
  });

  it("has a plan that was approved before the outage built, not planned again", async () => {
    const t = await begin("auto");
    t.original.emit({ type: "permission_requested", request: { id: "plan", name: "ExitPlanMode", kind: "plan", input: { plan: "1. Build it" }, actions: [{ id: "implement", label: "Implement", behavior: "allow" }] } });
    await until(() => t.cards().length === 1);
    await t.answer("implement");
    await until(() => t.original.answers.length === 1);
    t.original.emit({ type: "turn_failed", turnId: "original", ...OVERLOAD });
    await until(() => t.created[1]?.sent.length === 1);
    expect(JSON.stringify(t.created[1]!.sent[0]!.options)).toContain("approved the plan for this, which is in the chat. Build it.");
  });

  it("shares the one move with a resume after quota exhaustion", async () => {
    const values = RoutingValuesSchema.parse({ tiers: three, defaultTierId: "medium", onOutage: "auto", resumeOnQuota: true });
    const t = await setup({ values, usage: [{ providerId: "claude", windows: [{ id: "5h", label: "Session", usedPct: 10 }] }] });
    await t.open();
    await t.prompt("task", "Add the second migration step");
    await until(() => t.created[0]?.sent.length === 1);
    t.created[0]!.emit({ type: "turn_started", turnId: "a" });
    t.created[0]!.emit({ type: "turn_failed", turnId: "a", error: "You've hit your usage limit" });
    await until(() => t.created[1]?.sent.length === 1);
    t.created[1]!.emit({ type: "turn_started", turnId: "b" });
    t.created[1]!.emit({ type: "turn_failed", turnId: "b", error: "Claude run failed", code: "overloaded" });
    await new Promise((done) => setTimeout(done, 15));
    expect(t.turnState("task")).toEqual(["started", "failed"]);
    expect(t.created).toHaveLength(2);
    expect(t.events.filter((event) => event.type === "session.turn").at(-1)).toMatchObject({ error: { message: "codex/gpt ran out of quota, and claude/opus, which took over, failed too: Claude run failed" } });
  });
});

describe("an easier tier after a pause", () => {
  const HOUR = 3_600_000;
  const SHORT = "Fix the typo in the readme";
  const easier = '{"easier":"Medium","why":"a typo"}';
  const levels = [{ id: "medium" }, { id: "high" }];
  const MODELS = PROVIDERS.map((provider) => (provider.provider === "claude" ? { ...provider, models: [{ id: "opus", isDefault: true, thinkingOptions: levels }, { id: "sonnet", thinkingOptions: levels }] } : provider));

  async function chat({ keyword = false, reply = easier, idle = 2 * HOUR, state = {}, medium = "claude", escalate = "auto", modern = true, usage = [] }: { keyword?: boolean; reply?: string; idle?: number; state?: object; medium?: string; escalate?: string; modern?: boolean; usage?: UsageInfo[] } = {}) {
    const values = RoutingValuesSchema.parse({
      escalate, classifier: { mode: "model", provider: "codex", model: "gpt" }, defaultTierId: keyword ? "complex" : "medium",
      tiers: [
        { id: "complex", name: "Complex", keywords: ["plan"], entries: [{ id: "c1", provider: "claude", model: "opus" }] },
        { id: "medium", name: "Medium", keywords: keyword ? ["typo"] : [], entries: [{ id: "m1", provider: medium, model: medium === "claude" ? "sonnet" : "gpt" }] },
      ],
    });
    const t = await setup({ values, classifierReply: reply, modern, snapshot: () => MODELS, usage });
    const delegate = new FakeAgent("existing", { provider: "claude/opus", modeId: "default", thinkingOptionId: "high" });
    delegate.modern = modern;
    t.agents.set(delegate.id, delegate);
    await t.open({
      key: "chat", binding: { target: "claude/opus", reason: "harder message", delegateId: delegate.id, tierId: "complex", entryId: "c1" },
      choice: { tierId: "complex", tier: "Complex", method: "classifier", messages: 9 },
      lastActivityAt: Date.now() - idle, firstRequest: "Design the sync engine", lastRequest: "Test it", ...state,
    });
    await new Promise((done) => setTimeout(done, 5));
    const card = () => t.events.flatMap((event) => (event.type === "session.permission" ? [event.request] : [])).at(-1);
    const choose = (selectedActionId: string) => t.send({ type: "session.permission", sessionId: "s1", permissionId: card()!.id, response: { behavior: "allow", selectedActionId } });
    return { ...t, delegate, card, choose, data: () => t.persisted()!.persistence.data };
  }

  it("remembers the manual move after an automatic upgrade", async () => {
    const t = await chat();
    await t.command("m1", "reroute", "medium go on");
    await until(() => t.delegate.sent.length === 1);
    expect(t.data().named).toBe(true);
    t.delegate.emit({ type: "turn_started", turnId: "t1" });
    t.delegate.emit({ type: "turn_completed", turnId: "t1" });
    await new Promise((done) => setTimeout(done, 5));
    t.helpers.forEach((h) => (h.reply = '{"escalate":true,"tier":"Complex","why":"migration"}'));
    await t.prompt("m2", "plan the migration");
    await until(() => t.delegate.sent.length === 2);
    expect(t.data().binding.tierId).toBe("complex");
    t.delegate.emit({ type: "turn_started", turnId: "t2" });
    t.delegate.emit({ type: "turn_completed", turnId: "t2" });
    await new Promise((done) => setTimeout(done, 5));
    later(HOUR * 2);
    await t.prompt("m3", SHORT);
    await until(() => !!t.card() || t.delegate.sent.length === 3);
    expect(t.card()).toBeUndefined();
  });

  it("may lower a tier again that Auto proposed and the user accepted", async () => {
    const t = await chat({ escalate: "ask" });
    await t.command("m1", "reroute", "medium go on");
    await until(() => t.delegate.sent.length === 1);
    t.delegate.emit({ type: "turn_started", turnId: "t1" });
    t.delegate.emit({ type: "turn_completed", turnId: "t1" });
    await new Promise((done) => setTimeout(done, 5));
    t.helpers.forEach((h) => (h.reply = '{"escalate":true,"tier":"Complex","why":"migration"}'));
    await t.prompt("m2", "plan the migration");
    await until(() => !!t.card());
    await t.choose("switch");
    await until(() => t.delegate.sent.length === 2);
    expect(t.data().binding.tierId).toBe("complex");
    expect(t.data().named).toBeUndefined();
  });

  it.each([true, false])("checks a compatible model (incompatible entry first = %s)", async (first) => {
    const values = RoutingValuesSchema.parse({
      escalate: "auto",
      classifier: { mode: "model", provider: "codex", model: "gpt" },
      defaultTierId: "medium",
      tiers: [
        { id: "complex", name: "Complex", keywords: ["plan"], entries: [{ id: "c1", provider: "claude", model: "opus" }] },
        {
          id: "medium",
          name: "Medium",
          pick: "order",
          entries: [
            ...(first ? [{ id: "m1", provider: "claude", model: "haiku", readsImages: false }] : []),
            { id: "m2", provider: "claude", model: "sonnet", readsImages: true },
          ],
        },
      ],
    });
    const models = PROVIDERS.map((p) =>
      p.provider === "claude" ? { ...p, models: [{ id: "opus", isDefault: true }, { id: "haiku" }, { id: "sonnet" }] } : p,
    );
    const t = await setup({ values, modern: true, snapshot: () => models, classifierReply: '{"easier":"Medium","why":"typo"}' });
    const delegate = new FakeAgent("old", { provider: "claude/opus", modeId: "default" });
    delegate.modern = true;
    t.agents.set(delegate.id, delegate);
    await t.open({
      key: "old",
      binding: { target: "claude/opus", reason: "harder message", delegateId: "old", tierId: "complex", entryId: "c1" },
      lastActivityAt: Date.now() - 2 * 3_600_000,
      hasImages: true,
    });
    await new Promise((done) => setTimeout(done, 5));
    await t.prompt("p1", "Fix the typo in the readme");
    const card = () => t.events.flatMap((e) => (e.type === "session.permission" ? [e.request] : [])).at(-1);
    await until(() => delegate.sent.length === 1 || !!card());
    expect(card()?.description).toContain("claude/sonnet");
  });

  it("asks, also in automatic mode, and moves down with the whole conversation", async () => {
    const t = await chat();
    await t.prompt("next", SHORT);
    await until(() => Boolean(t.card()));
    expect(t.card()).toMatchObject({ title: "This looks like Medium work", description: expect.stringContaining("with the whole conversation") });
    expect(t.delegate.sent).toEqual([]);
    await t.choose("switch");
    await until(() => t.delegate.sent.length === 1);
    expect(t.created).toEqual([]);
    expect(t.delegate.config.provider).toBe("claude/sonnet");
    expect(t.data().binding).toMatchObject({ target: "claude/sonnet", tierId: "medium" });
    expect(t.recorded).toContainEqual(expect.objectContaining({ type: "choice", about: "easier-tier", choice: "switch" }));
    expect(t.recorded).toContainEqual(expect.objectContaining({ type: "route", cause: "easier-tier", tier: "Medium", kept: true }));
  });

  it("does not ask about that tier again once the user stays", async () => {
    const t = await chat({ keyword: true });
    await t.prompt("one", SHORT);
    await until(() => Boolean(t.card()));
    await t.choose("keep");
    await until(() => t.delegate.sent.length === 1);
    expect(t.data().escalationDeclined).toEqual(["easier:medium"]);
    t.delegate.emit({ type: "turn_started", turnId: "t1" });
    t.delegate.emit({ type: "turn_completed", turnId: "t1" });
    later(2 * HOUR);
    await t.prompt("two", SHORT);
    await until(() => t.delegate.sent.length === 2);
    expect(t.events.filter((event) => event.type === "session.permission")).toHaveLength(1);
    expect(t.notes().join("")).not.toContain("/reroute Medium");
  });

  it("asks after the model summed up the conversation, once", async () => {
    const t = await chat({ idle: 0 });
    await t.prompt("one", SHORT);
    await until(() => t.delegate.sent.length === 1);
    expect(t.card()).toBeUndefined();
    t.delegate.emit({ type: "turn_started", turnId: "t1" });
    t.delegate.emit({ type: "timeline", turnId: "t1", item: { type: "compaction", status: "completed", trigger: "auto" } });
    t.delegate.emit({ type: "turn_completed", turnId: "t1" });
    await until(() => t.data().compacted === true);
    await t.prompt("two", SHORT);
    await until(() => Boolean(t.card()));
    await t.choose("keep");
    await until(() => t.delegate.sent.length === 2 && t.data().compacted === undefined);
  });

  it.each([
    ["the chat was not idle", { idle: 60_000 }, SHORT],
    ["the message is an approval", {}, "Yes, go ahead"],
    ["the classifier says stay", { reply: '{"escalate":false}' }, SHORT],
    ["the user named the tier", { state: { named: true } }, SHORT],
    ["the tier has no model of the same provider", { medium: "codex" }, SHORT],
    ["the conversation could not be kept", { modern: false }, SHORT],
    ["moves are off", { escalate: "off" }, SHORT],
  ] as const)("stays without asking when %s", async (_, options, text) => {
    const t = await chat(options as Parameters<typeof chat>[0]);
    await t.prompt("next", text);
    await until(() => t.delegate.sent.length === 1);
    expect(t.card()).toBeUndefined();
    expect(t.delegate.config.provider).toBe("claude/opus");
  });

  it("remembers that the user named a tier, but not one that Auto proposed", async () => {
    const t = await chat();
    await t.command("move", "reroute", "medium go on");
    await until(() => t.delegate.sent.length === 1);
    expect(t.data().named).toBe(true);
    const offered = await chat();
    await offered.prompt("next", SHORT);
    await until(() => Boolean(offered.card()));
    await offered.choose("switch");
    await until(() => offered.delegate.sent.length === 1);
    expect(offered.data().named).toBeUndefined();
  });

  it("asks another model when the classifier's quota is used up", async () => {
    const t = await chat({ usage: [{ providerId: "codex", windows: [{ id: "5h", label: "5-hour", usedPct: 99 }] }] });
    await t.prompt("next", SHORT);
    await until(() => Boolean(t.card()));
    expect(t.recorded.find((event) => event.type === "classify")).toMatchObject({ outcome: "answered", model: "claude/sonnet" });
  });
});

describe("thinking before a harder tier", () => {
  const LONG = "Design the multi-node storage migration and review every consumer of the old format";
  const up = (tier: string) => JSON.stringify({ escalate: true, tier, why: "needs design" });
  const deeper = '{"escalate":true,"why":"needs design"}';
  const controls = { mode: "ask", thinking: "auto", speed: "normal" };

  async function chat({ escalate = "auto", reply = up("Complex"), tier = "medium", thinking = "medium", modern = true, chosen = "auto", state = {}, idleRouteHours = 0 }: { escalate?: "ask" | "auto"; reply?: string; tier?: string; thinking?: string; modern?: boolean; chosen?: string; state?: Record<string, unknown>; idleRouteHours?: number } = {}) {
    const values = RoutingValuesSchema.parse({
      escalate, idleRouteHours, classifier: { mode: "model", provider: "claude", model: "opus" }, defaultTierId: "medium",
      tiers: [
        { id: "complex", name: "Complex", keywords: ["plan"], entries: [{ id: "c1", provider: "claude", model: "opus" }] },
        { id: "medium", name: "Medium", entries: [{ id: "m1", provider: "codex", model: "gpt" }] },
        { id: "simple", name: "Simple", entries: [{ id: "s1", provider: "codex", model: "gpt" }] },
      ],
    });
    const t = await setup({ values, classifierReply: reply, modern });
    const target = tier === "complex" ? "claude/opus" : "codex/gpt";
    const delegate = new FakeAgent("existing", { provider: target, modeId: "auto", thinkingOptionId: thinking });
    delegate.modern = modern;
    t.agents.set(delegate.id, delegate);
    await t.open({
      key: "chat", binding: { target, reason: "no keywords matched", delegateId: delegate.id, tierId: tier, entryId: `${tier[0]}1`, thinking },
      controls: { ...controls, thinking: chosen }, lastActivityAt: Date.now(), firstRequest: "Add a filter", lastRequest: "Test it", ...state,
    });
    await new Promise((done) => setTimeout(done, 5));
    let sent = 0;
    const say = async (text: string) => {
      await new Promise((done) => setTimeout(done, 5));
      const id = `p${++sent}`;
      await t.prompt(id, text);
      return id;
    };
    const done = (agent: FakeAgent) => {
      agent.emit({ type: "turn_started", turnId: `t${sent}` });
      agent.emit({ type: "turn_completed", turnId: `t${sent}` });
    };
    const card = () => t.events.flatMap((event) => (event.type === "session.permission" ? [event.request] : [])).at(-1);
    const answer = (selectedActionId: string) => t.send({ type: "session.permission", sessionId: "s1", permissionId: card()!.id, response: { behavior: "allow", selectedActionId } });
    return { ...t, delegate, say, done, card, answer, data: () => t.persisted()!.persistence.data };
  }

  it("raises thinking one level first, and changes tier only for a later message", async () => {
    const t = await chat();
    await t.say(LONG);
    await until(() => t.delegate.sent.length === 1);
    expect(t.created).toEqual([]);
    expect(t.delegate.config.thinkingOptionId).toBe("high");
    expect(t.delegate.sent[0]).toMatchObject({ text: LONG });
    expect(t.delegate.sent[0]!.options.attachments).toBeUndefined();
    expect(t.notes().at(-1)).toMatch(/^Auto → Medium · codex\/gpt \(thinking: high\) · harder message · needs design\. Thinking stays there/);
    expect(t.data()).toMatchObject({ binding: { target: "codex/gpt", thinking: "high", tierId: "medium", reason: "no keywords matched" }, raised: true });
    expect(t.recorded.find((event) => event.type === "route")).toMatchObject({ cause: "more-thinking", kept: true });
    expect(t.recorded.find((event) => event.type === "route")).not.toHaveProperty("chosenBy");
    t.done(t.delegate);
    await t.say(`${LONG} again`);
    await until(() => t.created[0]?.sent.length === 1);
    expect(t.created[0]!.config).toMatchObject({ provider: "claude/opus", thinkingOptionId: "medium" });
    expect(t.data().raised).toBeUndefined();
    expect(t.data().parked).toMatchObject([{ model: "codex/gpt", thinking: "high", raised: true }]);
  });

  it("changes tier at once when the message needs more than one tier up, or thinking is at High", async () => {
    const two = await chat({ tier: "simple" });
    await two.say(LONG);
    await until(() => two.created[0]?.sent.length === 1);
    expect(two.created[0]!.config.provider).toBe("claude/opus");
    const high = await chat({ thinking: "high" });
    await high.say(LONG);
    await until(() => high.created[0]?.sent.length === 1);
    expect(high.delegate.configs).toEqual([]);
  });

  it("lets a chat on the top tier think harder up to High, and then stops checking", async () => {
    const t = await chat({ tier: "complex", thinking: "low", reply: deeper });
    const questions = () => t.helpers.flatMap((helper) => helper.asked).filter((prompt) => prompt.includes("strongest model tier"));
    for (const [index, level] of ["medium", "high", "high"].entries()) {
      await t.say(LONG);
      await until(() => t.delegate.sent.length === index + 1);
      expect(t.delegate.config.thinkingOptionId).toBe(level);
      t.done(t.delegate);
    }
    expect(questions()).toHaveLength(2);
    expect(t.created).toEqual([]);
  });

  it("asks first when set to, and does not ask again after a no", async () => {
    const t = await chat({ escalate: "ask", tier: "complex", reply: deeper });
    await t.say(LONG);
    await until(() => Boolean(t.card()));
    expect(t.card()).toMatchObject({ title: "This message may need more thinking", actions: [{ label: "Stay on medium" }, { label: "Use high" }, { label: "Cancel message" }] });
    expect(t.delegate.configs).toEqual([]);
    await t.answer("keep");
    await until(() => t.delegate.sent.length === 1);
    expect(t.delegate.configs).toEqual([]);
    expect(t.recorded.find((event) => event.type === "choice")).toMatchObject({ about: "more-thinking", choice: "keep" });
    t.done(t.delegate);
    await t.say(LONG);
    await until(() => t.delegate.sent.length === 2);
    expect(t.events.filter((event) => event.type === "session.permission")).toHaveLength(1);
  });

  it("raises after a yes", async () => {
    const t = await chat({ escalate: "ask" });
    await t.say(LONG);
    await until(() => Boolean(t.card()));
    await t.answer("switch");
    await until(() => t.delegate.sent.length === 1);
    expect(t.delegate.config.thinkingOptionId).toBe("high");
  });

  it.each([
    ["the user picked a level", { chosen: "medium" }],
    ["Paseo cannot change a running session", { modern: false }],
  ])("skips the thinking step when %s", async (_why, options) => {
    const middle = await chat(options);
    await middle.say(LONG);
    await until(() => middle.created[0]?.sent.length === 1);
    expect(middle.delegate.configs).toEqual([]);
    const top = await chat({ ...options, tier: "complex", reply: deeper });
    await top.say(LONG);
    await until(() => top.delegate.sent.length === 1);
    expect(top.recorded.filter((event) => event.type === "classify")).toEqual([]);
  });

  it("puts thinking back, and sends the message, when the raise does not hold or the message is not taken", async () => {
    const refused = await chat();
    refused.delegate.configFails = 1;
    await refused.say(LONG);
    await until(() => refused.delegate.sent.length === 1);
    expect(refused.delegate.config.thinkingOptionId).toBe("medium");
    expect(refused.notes().join()).toContain("Thinking could not be raised to high");
    const lost = await chat();
    lost.delegate.sendError = new Error("gone");
    const id = await lost.say(LONG);
    await until(() => lost.turnState(id).includes("failed"));
    await until(() => lost.delegate.config.thinkingOptionId === "medium");
    expect(lost.recorded.filter((event) => event.type === "route")).toEqual([]);
  });

  it("goes back to the tier's level for a new task, and forgets the raise when the user picks a level", async () => {
    const fresh = await chat({ thinking: "high", reply: '{"decision":"new-task","tier":"Medium"}', idleRouteHours: 1, state: { raised: true, lastActivityAt: Date.now() - 2 * 3_600_000 } });
    await fresh.say("Write a short note");
    await until(() => fresh.delegate.sent.length === 1);
    expect(fresh.delegate.config.thinkingOptionId).toBe("medium");
    expect(fresh.notes().join()).toContain("This is a new task, so thinking is back to medium.");
    expect(fresh.data()).toMatchObject({ binding: { thinking: "medium" } });
    expect(fresh.data().raised).toBeUndefined();
    const picked = await chat({ thinking: "high", state: { raised: true } });
    await picked.send({ type: "session.configure", sessionId: "s1", requestId: "c", changes: { thinkingOption: "low" } });
    await until(() => picked.delegate.config.thinkingOptionId === "low");
    await until(() => picked.data().binding.thinking === "low");
    expect(picked.data().raised).toBeUndefined();
  });

  it("goes back to an earlier session that thought harder, at the tier's level", async () => {
    const t = await chat({ tier: "complex" });
    const earlier = new FakeAgent("earlier", { provider: "codex/gpt", modeId: "auto", thinkingOptionId: "high" });
    earlier.modern = true;
    earlier.archived = true;
    t.agents.set(earlier.id, earlier);
    await t.send({ type: "session.close", sessionId: "s1", requestId: "x" });
    await t.open({ key: "chat", binding: { target: "claude/opus", reason: "x", delegateId: "existing", tierId: "complex", entryId: "c1", thinking: "medium" }, controls, parked: [{ model: "codex/gpt", thinking: "high", delegateId: "earlier", leftAt: Date.now() - 1_000, raised: true }] });
    await t.command("back", "reroute", "medium Go on");
    await until(() => earlier.sent.length === 1);
    expect(earlier.config.thinkingOptionId).toBe("medium");
    expect(t.created).toEqual([]);
  });

  it("replaces a lost model at the level it had", async () => {
    const t = await chat({ thinking: "high", state: { raised: true } });
    t.delegate.archived = true;
    await t.say("Go on");
    await until(() => t.created[0]?.sent.length === 1);
    expect(t.created[0]!.config).toMatchObject({ provider: "codex/gpt", thinkingOptionId: "high" });
    expect(t.data().raised).toBe(true);
  });
});

describe("Auto provider", () => {
  it("tries the next candidate when a delegate will not open as Auto", async () => {
    const t = await setup({
      create: async (agent) => {
        if (agent.config.provider === "codex/gpt") throw new Error("Auto cannot be the delegate of an Auto chat.");
      },
    });
    await t.open();
    await t.prompt("m1", "Hello");
    await until(() => t.created[1]?.sent.length === 1);
    expect(t.created[1]!.config.provider).toBe("claude/opus");
  });

  it("routes, relays the reply, and ends the turn with the delegate's usage and Auto's metrics", async () => {
    const t = await setup();
    await t.open();
    await t.prompt("m1", "Plan the migration");
    await until(() => t.created[0]?.sent.length === 1, "send");
    const delegate = t.created[0]!;
    expect(delegate.config).toMatchObject({ provider: "claude/opus", modeId: "default", thinkingOptionId: "high" });
    delegate.emit({ type: "turn_started", turnId: "t1" });
    delegate.emit({ type: "timeline", item: { type: "assistant_message", text: "Done" } });
    delegate.emit({ type: "turn_completed", turnId: "t1", usage: { inputTokens: 10, outputTokens: 5, bogus: 1 }, metrics: [{ label: "Cost", value: "$0.01" }] });
    expect(t.turnState("m1")).toEqual(["started", "completed"]);
    const done = t.events.find((event) => event.type === "session.turn" && event.state === "completed") as { metrics?: unknown };
    expect(done.metrics).toEqual([
      { label: "Model", value: "claude/opus (thinking: high)" },
      { label: "Tier", value: "Complex" },
      { label: "Cost", value: "$0.01" },
    ]);
    expect(t.events.find((event) => event.type === "session.usage")).toMatchObject({ turnId: "m1", usage: { inputTokens: 10, outputTokens: 5 } });
    expect(t.notes()[0]).toMatch(/^Auto → Complex · claude\/opus/);
    expect(t.persisted()?.persistence.data.binding).toMatchObject({ delegateId: "d1", tierId: "complex" });
    await until(() => t.events.some((event) => event.type === "session.commands" && event.commands.some((item) => item.name === "compact")), "delegate commands");
  });

  it("leaves the chat unbound and archives the new delegate when Stop comes while it starts", async () => {
    const hold = gate();
    const t = await setup({ create: () => hold.promise });
    await t.open();
    await t.prompt("m1", "Plan it");
    await until(() => t.created.length === 1, "create to begin");
    await t.send({ type: "session.interrupt", sessionId: "s1", requestId: t.nextId() });
    await until(() => t.turnState("m1").includes("canceled"));
    hold.release();
    await until(() => t.created[0]?.archived === true, "archive");
    expect(t.created[0]!.sent).toEqual([]);
    expect(t.persisted()?.persistence.data.binding).toBeUndefined();
    expect(t.notes().some((message) => message.startsWith("Auto →"))).toBe(false);

    // The next message routes afresh rather than reusing the stopped turn's delegate.
    await t.prompt("m2", "Plan again");
    await until(() => t.created[1]?.sent.length === 1, "second send");
    expect(t.persisted()?.persistence.data.binding.delegateId).toBe("d2");
  });

  it("holds a control change until a starting turn has its model, then applies it there", async () => {
    const hold = gate();
    const t = await setup({ create: () => hold.promise });
    await t.open();
    await t.prompt("m1", "Hello");
    await until(() => t.turnState("m1").length === 1);
    await t.send({ type: "session.configure", sessionId: "s1", requestId: "cfg", changes: { providerOptions: { speed: "fast" } } });
    await new Promise((done) => setTimeout(done, 10));
    expect(t.events.some((event) => event.type === "request.completed" && event.requestId === "cfg")).toBe(false);
    hold.release();
    await until(() => t.events.some((event) => event.type === "request.completed" && event.requestId === "cfg"), "configure");
    // Codex was routed with Normal, and the later Fast reached it as its service tier.
    expect(t.created[0]!.config).toMatchObject({ provider: "codex/gpt", options: { service_tier: "default" } });
    expect(t.created[0]!.options).toMatchObject({ service_tier: "priority" });
  });

  it("will not let Paseo stop the runtime while a turn is routing", async () => {
    const hold = gate();
    const t = await setup({ create: () => hold.promise });
    await t.open();
    await t.prompt("m1", "Hello");
    await t.send({ type: "session.can_stop_runtime", sessionId: "s1", requestId: "can" });
    await until(() => t.events.some((event) => event.type === "session.can_stop_runtime"));
    expect(t.events.find((event) => event.type === "session.can_stop_runtime")).toMatchObject({ canStop: false });
    hold.release();
  });

  it("ignores the end of a turn the delegate was already running and waits for its own", async () => {
    const t = await setup();
    await t.open();
    await t.prompt("m1", "Hello");
    await until(() => t.created[0]?.sent.length === 1);
    const delegate = t.created[0]!;
    delegate.emit({ type: "turn_started", turnId: "t1" });
    delegate.emit({ type: "turn_completed", turnId: "t1" });
    delegate.activeTurn = { turnId: "old" };
    await t.prompt("m2", "Again");
    await until(() => delegate.sent.length === 2);
    delegate.emit({ type: "turn_completed", turnId: "old" });
    delegate.emit({ type: "turn_failed", turnId: "old", error: "old failure" });
    expect(t.turnState("m2")).toEqual(["started"]);
    delegate.emit({ type: "turn_started", turnId: "t2" });
    delegate.emit({ type: "turn_completed", turnId: "t2" });
    expect(t.turnState("m2")).toEqual(["started", "completed"]);
  });

  it("finishes the turn after a reconnect when the delegate already stopped", async () => {
    const t = await setup();
    await t.open();
    await t.prompt("m1", "Hello");
    await until(() => t.created[0]?.sent.length === 1);
    t.created[0]!.emit({ type: "turn_started", turnId: "t1" });
    t.created[0]!.emit({ type: "subscription_restored" });
    await until(() => t.turnState("m1").includes("completed"), "recovered completion");
  });

  it("stops the delegate when its stream fails", async () => {
    const t = await setup();
    await t.open();
    await t.prompt("m1", "Hello");
    await until(() => t.created[0]?.sent.length === 1);
    t.created[0]!.emit({ type: "error", error: "socket closed" });
    expect(t.turnState("m1")).toEqual(["started", "failed"]);
    await until(() => t.created[0]!.reloads === 1, "reload");
  });

  it("sends an approval to the delegate that asked, and clears a card it cannot deliver", async () => {
    const t = await setup();
    await t.open();
    await t.prompt("m1", "Hello");
    await until(() => t.created[0]?.sent.length === 1);
    const delegate = t.created[0]!;
    delegate.emit({ type: "turn_started", turnId: "t1" });
    delegate.emit({ type: "permission_requested", request: { id: "p1", name: "Bash", kind: "tool", title: "Run ls?" } });
    expect(t.events.some((event) => event.type === "session.permission")).toBe(true);
    await t.send({ type: "session.permission", sessionId: "s1", requestId: t.nextId(), permissionId: "p1", response: { behavior: "allow" } });
    await until(() => delegate.answers.length === 1);
    await t.send({ type: "session.permission", sessionId: "s1", requestId: t.nextId(), permissionId: "gone", response: { behavior: "allow" } });
    await until(() => t.events.some((event) => event.type === "session.permission_resolved" && event.permissionId === "gone"));
    expect(t.notes().at(-1)).toMatch(/no longer pending/);
  });

  it("steers a message into the running turn", async () => {
    const t = await setup();
    await t.open();
    await t.prompt("m1", "Hello");
    await until(() => t.created[0]?.sent.length === 1);
    await t.send({ type: "session.prompt", sessionId: "s1", prompt: { clientMessageId: "m2", delivery: "steer", input: { type: "message", content: [{ type: "text", text: "Also this" }] } } });
    await until(() => t.created[0]!.sent.length === 2);
    expect(t.created[0]!.sent[1]).toMatchObject({ text: "Also this", options: { activeTurnBehavior: "steer", messageId: "m2" } });
    expect(t.events.find((event) => event.type === "session.prompt_result" && event.clientMessageId === "m2")).toMatchObject({ result: { type: "steer", turnId: "m1" } });
  });

  it("reroutes to Antigravity and applies later permissions without sending Codex options", async () => {
    const t = await setup();
    await t.open();
    await t.prompt("m1", "Hello");
    await until(() => t.created[0]?.sent.length === 1);
    expect(t.created[0]!.config.options).toEqual({ plan_mode: false, service_tier: "default" });
    t.created[0]!.emit({ type: "turn_started", turnId: "t1" });
    t.created[0]!.emit({ type: "turn_completed", turnId: "t1" });

    await t.command("m2", "reroute", "antigravity/gemini-4-neon");
    await until(() => t.created[1]?.sent.length === 1, "Antigravity reroute");
    const delegate = t.created[1]!;
    expect(delegate.config).toEqual({
      provider: "antigravity/gemini-4-neon",
      modeId: "default",
      thinkingOptionId: "medium",
    });
    delegate.emit({ type: "turn_started", turnId: "t2" });
    delegate.emit({ type: "turn_completed", turnId: "t2" });

    await t.send({ type: "session.configure", sessionId: "s1", requestId: "cfg", changes: { mode: "accept-edits", providerOptions: { speed: "fast" } } });
    await until(() => t.events.some((event) => event.type === "request.completed" && event.requestId === "cfg"));
    expect(delegate.options).toEqual({});
    expect(t.persisted()?.persistence.data).toMatchObject({
      binding: { target: "antigravity/gemini-4-neon", delegateId: delegate.id },
      controls: { mode: "accept-edits", speed: "fast" },
    });

    await t.prompt("m3", "Continue");
    await until(() => delegate.sent.length === 2);
    expect(delegate.sent[1]!.options).toMatchObject({ sessionMode: "accept-edits" });
    expect(t.created).toHaveLength(2);
  });

  it("reroutes with a handoff, archives the old delegate, and forwards the new model's commands", async () => {
    const t = await setup();
    await t.open();
    await t.prompt("m1", "Hello");
    await until(() => t.created[0]?.sent.length === 1);
    t.created[0]!.emit({ type: "turn_started", turnId: "t1" });
    t.created[0]!.emit({ type: "turn_completed", turnId: "t1" });
    await t.command("m2", "reroute", "complx");
    await until(() => t.created[1]?.sent.length === 1, "rerouted send");
    expect(t.notes().some((message) => /“complx” is not a tier or a provider.*Tiers: Complex, Medium/.test(message))).toBe(true);
    expect(t.created[1]!.sent[0]!.options.attachments).toEqual([expect.objectContaining({ title: "Auto handoff" })]);
    await until(() => t.created[0]!.archived, "old delegate archived");
    t.created[1]!.emit({ type: "turn_started", turnId: "t2" });
    t.created[1]!.emit({ type: "turn_completed", turnId: "t2" });
    await t.command("m3", "compact");
    await until(() => t.created[1]!.sent.length === 2, "command forwarded");
    expect(t.created[1]!.sent[1]!.text).toBe("/compact");
  });

  it("rejects a delegate command before the chat has a model", async () => {
    const t = await setup();
    await t.open();
    await t.command("m1", "compact");
    expect(t.events.find((event) => event.type === "session.prompt_result")).toMatchObject({ result: { type: "failed" } });
  });

  it("suggests a better tier once and keeps the chat where it is", async () => {
    const t = await setup();
    await t.open();
    await t.prompt("m1", "Hello");
    await until(() => t.created[0]?.sent.length === 1);
    for (const [id, text] of [["m2", "plan it"], ["m3", "plan more"]] as const) {
      const turn = t.created[0]!.sent.length;
      t.created[0]!.emit({ type: "turn_started", turnId: `t${turn}` });
      t.created[0]!.emit({ type: "turn_completed", turnId: `t${turn}` });
      await t.prompt(id, text);
      await until(() => t.created[0]!.sent.length === turn + 1);
    }
    expect(t.notes().filter((message) => message.startsWith("This message fits Complex"))).toHaveLength(1);
    expect(t.created).toHaveLength(1);
  });

  it("keeps the old binding and archives the new delegate when it refuses the message", async () => {
    const t = await setup({
      create: async (agent) => {
        agent.sendError = new Error("model overloaded");
      },
    });
    await t.open();
    await t.prompt("m1", "Hello");
    await until(() => t.turnState("m1").includes("failed"));
    await until(() => t.created[0]!.archived);
    expect(t.persisted()?.persistence.data.binding).toBeUndefined();
  });

  it("restarts on a thinking change with a warning that the history is summarised", async () => {
    const t = await setup();
    await t.open();
    await t.prompt("m1", "Hello");
    await until(() => t.created[0]?.sent.length === 1);
    t.created[0]!.emit({ type: "turn_started", turnId: "t1" });
    t.created[0]!.emit({ type: "turn_completed", turnId: "t1" });
    await t.send({ type: "session.configure", sessionId: "s1", requestId: "cfg", changes: { thinkingOption: "high" } });
    await until(() => t.events.some((event) => event.type === "request.completed" && event.requestId === "cfg"));
    expect(t.notes().at(-1)).toMatch(/summary of this chat, not the full history/);
  });

  it("notes that Speed does nothing on a non-Codex model", async () => {
    const t = await setup();
    await t.open();
    await t.prompt("m1", "Plan it");
    await until(() => t.created[0]?.sent.length === 1);
    t.created[0]!.emit({ type: "turn_started", turnId: "t1" });
    t.created[0]!.emit({ type: "turn_completed", turnId: "t1" });
    await t.send({ type: "session.configure", sessionId: "s1", requestId: "cfg", changes: { providerOptions: { speed: "fast" } } });
    await until(() => t.events.some((event) => event.type === "request.completed" && event.requestId === "cfg"));
    expect(t.notes().at(-1)).toMatch(/Speed applies to Codex models only/);
  });

  it("falls back to the default tier when a lost delegate's tier was removed", async () => {
    const t = await setup({ values: RoutingValuesSchema.parse({ tiers: [VALUES.tiers[1]], defaultTierId: "medium" }) });
    await t.open({ key: "k", binding: { target: "claude/opus", reason: "matched", delegateId: "missing", tierId: "complex", entryId: "c1" } });
    await t.prompt("m1", "Hello again");
    await until(() => t.created[0]?.sent.length === 1);
    expect(t.notes().some((message) => /this chat's tier was removed/.test(message))).toBe(true);
  });

  it("shows a failure to read the delegate instead of replacing it", async () => {
    const t = await setup({ refreshError: new Error("host busy") });
    await t.open({ key: "k", binding: { target: "claude/opus", reason: "matched", delegateId: "missing", tierId: "medium", entryId: "m2" } });
    await t.prompt("m1", "Hello again");
    await until(() => t.turnState("m1").includes("failed"));
    expect(t.created).toHaveLength(0);
    expect(t.events.some((event) => event.type === "session.turn" && (event as { error?: { message: string } }).error?.message === "host busy")).toBe(true);
  });

  it("ends a turn whose delegate was deleted while it worked, so the next message starts a new one", async () => {
    const t = await setup({ watchIntervalMs: 15 });
    await t.open();
    await t.prompt("m1", "Hello");
    await until(() => t.created[0]?.sent.length === 1);
    t.created[0]!.emit({ type: "turn_started", turnId: "t1" });
    t.created[0]!.activeTurn = { turnId: "t1" };
    t.created[0]!.deleted = true;
    await until(() => t.turnState("m1").includes("failed"), "the failed turn");
    const failed = t.events.find((event) => event.type === "session.turn" && event.turnId === "m1" && (event as { state: string }).state === "failed") as { error: { message: string } };
    expect(failed.error.message).toMatch(/^The codex\/gpt delegate was deleted while it worked\. Send your message again/);
    await t.prompt("m2", "Again");
    await until(() => t.created[1]?.sent.length === 1, "a new delegate");
    expect(t.notes().some((message) => /no longer available\. Auto is starting a new one/.test(message))).toBe(true);
  });

  it("ends a turn whose end it missed once the delegate is idle twice in a row, and leaves a busy one alone", async () => {
    const t = await setup({ watchIntervalMs: 15 });
    await t.open();
    await t.prompt("m1", "Hello");
    await until(() => t.created[0]?.sent.length === 1);
    const delegate = t.created[0]!;
    delegate.emit({ type: "turn_started", turnId: "t1" });
    delegate.activeTurn = { turnId: "t1" };
    await new Promise((done) => setTimeout(done, 80));
    expect(t.turnState("m1")).toEqual(["started"]);
    // The delegate finished, but its turn_completed never reached Auto.
    delegate.activeTurn = null;
    await until(() => t.turnState("m1").includes("completed"), "the recovered turn");
    expect(t.notes().at(-1)).toMatch(/^Auto missed the end of this turn from the delegate/);
  });

  it("tags each delegate with its route for the subagent instruction", async () => {
    const t = await setup();
    await t.open();
    await t.prompt("m1", "Plan it");
    await until(() => t.created[0]?.sent.length === 1);
    expect(t.created[0]!.metadata[DELEGATE_METADATA_KEY]).toEqual({ target: "claude/opus", tierId: "complex" });
    expect(delegateRoute(t.created[0]!.metadata[DELEGATE_METADATA_KEY], "Auto · claude/opus")).toEqual({ target: "claude/opus", tierId: "complex" });
    expect(delegateRoute({}, "Auto · codex/gpt")).toEqual({ target: "codex/gpt" });
    expect(delegateRoute({}, "My chat")).toBeNull();
  });

  it("asks the classifier about a first message no keyword matched, and keeps keywords first", async () => {
    const values = RoutingValuesSchema.parse({ ...VALUES, classifier: { mode: "model", provider: "claude", model: "opus" } });
    const t = await setup({ values, classifierReply: '{"tier": "Complex"}' });
    await t.open();
    await t.prompt("m1", "Rework how sessions sync");
    await until(() => t.created[0]?.sent.length === 1);
    // The helper that answered is archived; the second waits, unasked, for the next chat.
    expect(t.helpers.map((helper) => helper.archived)).toEqual([true, false]);
    expect(t.created[0]!.config).toMatchObject({ provider: "claude/opus" });
    expect(t.notes()[0]).toMatch(/^Auto → Complex · claude\/opus .*· classified by claude\/opus in \d+\.\d s/);

    const keyword = await setup({ values, classifierReply: '{"tier": "Medium"}' });
    await keyword.open();
    await keyword.prompt("m1", "Plan the release");
    await until(() => keyword.created[0]?.sent.length === 1);
    expect(keyword.helpers).toHaveLength(0);
    expect(keyword.notes()[0]).toMatch(/matched “plan”/);
  });

  it("lets the classifier decide when several tiers match, and uses the first match without an answer", async () => {
    const values = RoutingValuesSchema.parse({
      ...VALUES,
      tiers: [...VALUES.tiers, { id: "simple", name: "Simple", keywords: ["typo"], entries: [{ id: "s1", provider: "codex", model: "gpt" }] }],
      classifier: { mode: "model", provider: "claude", model: "opus" },
    });
    const text = "Fix the typo in the release plan";
    const t = await setup({ values, classifierReply: '{"tier": "Simple"}' });
    await t.open();
    await t.prompt("m1", text);
    await until(() => t.created[0]?.sent.length === 1);
    expect(t.notes()[0]).toMatch(/^Auto → Simple · codex\/gpt .*· classified by claude\/opus/);

    closeClassifiers();
    const failed = await setup({ values, classifierReply: "no idea" });
    await failed.open();
    await failed.prompt("m1", text);
    await until(() => failed.created[0]?.sent.length === 1);
    expect(failed.notes()[0]).toMatch(/^Auto → Complex · .*gave no tier name, so it used the first match, Complex/);
  });

  it("uses the default tier and says why when the classifier answers badly", async () => {
    const values = RoutingValuesSchema.parse({ ...VALUES, classifier: { mode: "model", provider: "claude", model: "opus" } });
    const t = await setup({ values, classifierReply: "no idea" });
    await t.open();
    await t.prompt("m1", "Hello there");
    await until(() => t.created[0]?.sent.length === 1);
    expect(t.notes()[0]).toMatch(/^Auto → Medium · codex\/gpt .*classifier claude\/opus gave no tier name, so it used the default tier/);
  });
});

describe("a provider that has not reported its modes yet", () => {
  // Right after the daemon starts, a provider is listed as loading, without modes.
  const loading = () => PROVIDERS.map((entry) => ({ provider: entry.provider, label: entry.label, status: "loading", enabled: true }));
  const fullAccess = { mode: "full-access" };

  it("waits for them, so a full-access chat never starts in the provider's default mode", async () => {
    let reads = 0;
    const t = await setup({ snapshot: () => (++reads < 4 ? loading() : PROVIDERS) });
    await t.open(undefined, fullAccess);
    await t.prompt("m1", "Plan it");
    await until(() => t.created[0]?.sent.length === 1);
    expect(t.created[0]!.config).toMatchObject({ provider: "claude/opus", modeId: "bypassPermissions" });
  });

  it("fails the message instead of starting with fewer permissions when they never come", async () => {
    const t = await setup({ snapshot: loading, modesWaitMs: 20 });
    await t.open(undefined, fullAccess);
    await t.prompt("m1", "Plan it");
    await until(() => t.turnState("m1").includes("failed"), "the failed turn");
    expect(t.created).toHaveLength(0);
    const failed = t.events.find((event) => event.type === "session.turn" && (event as { state: string }).state === "failed") as { error: { message: string } };
    expect(failed.error.message).toMatch(/has not reported its permission modes yet/);
  });

  it("gives an Ask chat its thinking level too", async () => {
    let reads = 0;
    const t = await setup({ snapshot: () => (++reads < 4 ? loading() : PROVIDERS) });
    await t.open();
    await t.prompt("m1", "Hello");
    await until(() => t.created[0]?.sent.length === 1);
    expect(reads).toBeGreaterThanOrEqual(4);
    expect(t.created[0]!.config).toHaveProperty("thinkingOptionId");
  });

  it("starts an Ask chat as before when the modes never arrive", async () => {
    const t = await setup({ snapshot: loading, modesWaitMs: 20 });
    await t.open();
    await t.prompt("m1", "Plan it");
    await until(() => t.created[0]?.sent.length === 1);
    expect(t.created[0]!.config).not.toHaveProperty("modeId");
  });

  const reason = (t: Awaited<ReturnType<typeof setup>>) => {
    const failed = t.events.find((event) => event.type === "session.turn" && (event as { state: string }).state === "failed") as { error: { message: string } };
    return failed.error.message;
  };
  /** Runs one message to its end and returns the chat. */
  const attempt = async (mode: string, options: Parameters<typeof setup>[0]) => {
    const t = await setup(options);
    await t.open(undefined, { mode });
    await t.prompt("m1", "Plan it");
    await until(() => t.created[0]?.sent.length === 1 || t.turnState("m1").includes("failed"), "the end of the attempt");
    return t;
  };

  it("waits once for all the candidates, not once for each", async () => {
    const started = Date.now();
    const t = await setup({ snapshot: loading, modesWaitMs: 250 });
    await t.open(undefined, fullAccess);
    await t.prompt("m1", "Hello");
    await until(() => t.turnState("m1").includes("failed") || Date.now() - started > 390, "the failed turn");
    expect(t.turnState("m1")).toContain("failed");
    expect(reason(t)).toContain("codex/gpt");
    expect(reason(t)).toContain("claude/opus");
  });

  it("keeps to the deadline when reading the providers hangs", async () => {
    let reads = 0;
    const t = await setup({ snapshot: () => (++reads < 2 ? loading() : new Promise<never>(() => undefined)), modesWaitMs: 150 });
    await t.open(undefined, fullAccess);
    await t.prompt("m1", "Plan it");
    await until(() => t.turnState("m1").includes("failed"), "the failed turn");
    expect(t.created).toHaveLength(0);
    expect(reads).toBeGreaterThanOrEqual(2);
  });

  it("skips a provider that turns out unavailable once it has loaded", async () => {
    let reads = 0;
    const broken = () => PROVIDERS.map((entry) => (entry.provider === "claude" ? { ...entry, status: "unavailable" } : entry));
    const t = await attempt("full-access", { snapshot: () => (++reads < 3 ? loading() : broken()) });
    expect(t.created).toHaveLength(0);
    expect(reason(t)).toContain("unavailable");
  });

  it("skips a later candidate that the catalog read during the wait shows as disabled", async () => {
    let reads = 0;
    const off = () => PROVIDERS.map((entry) => (entry.provider === "claude" ? { ...entry, enabled: false } : entry));
    const t = await setup({
      snapshot: () => (++reads < 3 ? loading() : off()),
      create: async (agent) => {
        if (String(agent.config.provider).startsWith("codex")) throw new Error("boom");
      },
    });
    await t.open(undefined, fullAccess);
    await t.prompt("m1", "Hello");
    await until(() => t.turnState("m1").includes("failed") || t.created.some((agent) => agent.sent.length === 1), "the end of the attempt");
    expect(t.created.map((agent) => agent.config.provider)).not.toContain("claude/opus");
    expect(reason(t)).toContain("provider disabled");
  });

  it("checks the next candidate against what was read while an earlier one never loaded", async () => {
    let reads = 0;
    const map = (claudeOn: boolean) =>
      PROVIDERS.map((entry) =>
        entry.provider === "codex" ? { provider: "codex", label: entry.label, status: "loading", enabled: true } : { ...entry, ...(entry.provider === "claude" ? { enabled: claudeOn } : {}) },
      );
    const t = await setup({ snapshot: () => map(++reads < 3), modesWaitMs: 250 });
    await t.open(undefined, fullAccess);
    await t.prompt("m1", "Hello");
    await until(() => t.turnState("m1").includes("failed") || t.created.length > 0, "the end of the attempt");
    expect(t.created).toHaveLength(0);
    expect(reason(t)).toContain("provider disabled");
  });

  it("does not start a Plan chat when the modes never arrive", async () => {
    const t = await attempt("plan", { snapshot: loading, modesWaitMs: 20 });
    expect(t.created).toHaveLength(0);
    expect(reason(t)).toContain("Plan cannot be applied");
  });

  it("starts an Accept edits chat as before when the modes never arrive", async () => {
    const t = await attempt("accept-edits", { snapshot: loading, modesWaitMs: 20 });
    expect(t.created).toHaveLength(1);
    expect(t.created[0]!.config).not.toHaveProperty("modeId");
  });

  const only = (entry: Record<string, unknown>) => () => [{ provider: "claude", status: "ready", enabled: true, models: PROVIDERS[0]!.models, ...entry }];
  for (const [chosen, offers, entry] of [
    ["plan", "no Plan mode", { modes: [{ id: "default" }, { id: "bypassPermissions" }], defaultModeId: "default" }],
    ["accept-edits", "no modes at all", { modes: [] }],
  ] as const) {
    it(`starts a ${chosen} chat on a loaded provider with ${offers}, as before`, async () => {
      const t = await attempt(chosen, { snapshot: only(entry) });
      expect(t.created).toHaveLength(1);
    });
  }

  it("still steps down to a stricter mode the provider has", async () => {
    const t = await attempt("accept-edits", { snapshot: only({ modes: [{ id: "default" }], defaultModeId: "default" }) });
    expect(t.created[0]!.config).toMatchObject({ modeId: "default" });
  });
});

/** What the plugin's hooks hand the provider for a chat created with `config`, opened as `opened`. */
async function launchEnv(created: Record<string, unknown> | null, opened: { env?: Record<string, string> } = {}) {
  type Hook = (input: { request: Record<string, unknown> }, context: { paseo: unknown }) => Promise<Record<string, any> | undefined>;
  const hooks = new Map<string, Hook>();
  const dispose = contribute({
    registerSettings: () => ({ read: async () => ({ status: "invalid", error: "unused" }), subscribe: () => () => undefined }),
    addHook: (name: string, handler: Hook) => {
      hooks.set(name, handler);
      return () => undefined;
    },
    handle: () => undefined,
    registerProvider: () => undefined,
  } as never);
  const paseo = { agents: { list: async () => ({ entries: [] }) } };
  let metadata: unknown = {};
  if (created) {
    const request = { config: { provider: "auto-router", cwd: "/tmp/x", ...created }, metadata: {} };
    metadata = (await hooks.get("agent.create.before")?.({ request }, { paseo }))?.metadata ?? {};
  }
  const request = { agentId: "auto-1", provider: "auto-router", purpose: "interactive", title: null, env: opened.env ?? {}, metadata };
  const launched = await hooks.get("agent.open.before")!({ request }, { paseo });
  dispose();
  return launched!.env as Record<string, string>;
}

it("records a chat the user moves from Auto to another provider, also after a restart", async () => {
  const home = mkdtempSync(join(tmpdir(), "auto-router-home-"));
  const before = process.env.PASEO_HOME;
  process.env.PASEO_HOME = home;
  try {
    const path = join(home, "plugin-data", "auto-router", "routing.jsonl");
    mkdirSync(dirname(path), { recursive: true });
    writeFileSync(path, `${JSON.stringify({ at: new Date().toISOString(), type: "route", cause: "first-message", chat: "old", to: "claude/opus" })}\n`);
    type Hook = (input: { request: object }, context: object) => Promise<unknown>;
    const hooks = new Map<string, Hook>();
    const dispose = contribute({
      registerSettings: () => ({ read: async () => ({ status: "invalid", error: "unused" }), subscribe: () => () => undefined }),
      addHook: (name: string, handler: Hook) => (hooks.set(name, handler), () => undefined),
      handle: () => undefined,
      registerProvider: () => undefined,
    } as never);
    const open = (agentId: string, provider: string, purpose = "interactive") =>
      hooks.get("agent.open.before")!({ request: { agentId, provider, purpose, title: null, env: {}, metadata: {}, labels: {} } }, { paseo: { agents: { list: async () => ({ entries: [] }) } } });
    await open("new", "auto-router");
    await open("new", "codex");
    await open("new", "codex");
    await open("old", "claude");
    await open("never", "codex");
    const left = () => readFileSync(path, "utf8").trim().split("\n").map((line) => JSON.parse(line)).filter((event) => event.type === "left").map(({ chat, to }) => [chat, to]);
    await until(() => left().length >= 2);
    expect(left()).toEqual([["new", "codex"], ["old", "claude"]]);
    dispose();
  } finally {
    if (before === undefined) delete process.env.PASEO_HOME;
    else process.env.PASEO_HOME = before;
  }
});

it("records each model's part of a turn that moved", async () => {
  const t = await setup({ values: RoutingValuesSchema.parse({ ...VALUES, resumeOnQuota: true }), usage: [{ providerId: "claude", windows: [{ id: "5h", label: "Session", usedPct: 10 }] }] });
  await t.open();
  await t.prompt("task", "Add the second migration step");
  await until(() => t.created[0]?.sent.length === 1);
  t.created[0]!.emit({ type: "turn_started", turnId: "one" });
  t.created[0]!.emit({ type: "turn_failed", turnId: "one", error: "You've hit your usage limit" });
  await until(() => t.created[1]?.sent.length === 1);
  t.created[1]!.emit({ type: "turn_started", turnId: "two" });
  t.created[1]!.emit({ type: "turn_completed", turnId: "two" });
  await until(() => t.recorded.some((event) => event.type === "turn"));
  expect(t.recorded.find((event) => event.type === "turn")).toMatchObject({
    outcome: "completed", model: "claude/opus", models: [{ model: "codex/gpt", ms: expect.any(Number) }, { model: "claude/opus", ms: expect.any(Number) }],
  });
});

describe("the chat's own instructions and tools", () => {
  const NOTES = { type: "stdio", command: "notes-mcp", args: [] };
  const OWN = { systemPrompt: "You are the release bot.", mcpServers: { notes: NOTES } };
  type T = Awaited<ReturnType<typeof setup>>;
  /** Opens a chat created with `created`, to which the host adds its own prompt and server. */
  const openChat = async (t: T, created: typeof OWN | null, extra: { systemPrompt?: string; mcpServers?: Record<string, unknown> } = {}) => {
    const env = await launchEnv(created);
    await t.open(undefined, {
      env,
      systemPrompt: [created?.systemPrompt, extra.systemPrompt].filter(Boolean).join("\n\n") || undefined,
      mcpServers: { ...created?.mcpServers, ...extra.mcpServers },
    });
  };
  const firstDelegate = async (t: T) => {
    await t.prompt("m1", "Hello");
    await until(() => t.created.at(-1)?.sent.length === 1 || t.turnState("m1").includes("failed"), "the first turn");
    return t.created.at(-1)!;
  };
  const PASEO = { type: "http", url: "http://127.0.0.1:6767/mcp/agents", headers: {} };

  it("gives the delegate what the chat was created with, and nothing the host added", async () => {
    const t = await setup();
    await openChat(t, OWN, { systemPrompt: "Daemon rules.", mcpServers: { paseo: PASEO } });
    expect((await firstDelegate(t)).config).toMatchObject(OWN);
    expect(Object.keys(t.created[0]!.config.mcpServers as object)).toEqual(["notes"]);
  });

  it("passes on a server of the chat's own whatever its name and address", async () => {
    const t = await setup();
    const mine = { type: "http", url: "https://example.invalid/mcp/agents", headers: {} };
    await openChat(t, { systemPrompt: "Mine.", mcpServers: { paseo: mine } } as never);
    expect((await firstDelegate(t)).config.mcpServers).toEqual({ paseo: mine });
  });

  it("passes nothing on for a chat that was not created on Auto", async () => {
    const t = await setup();
    await openChat(t, null, { systemPrompt: "Instructions\n\nDaemon rules.", mcpServers: { notes: NOTES } });
    const delegate = await firstDelegate(t);
    expect(delegate.config).not.toHaveProperty("systemPrompt");
    expect(delegate.config).not.toHaveProperty("mcpServers");
  });

  it("passes nothing on when the text or a server is no longer what the chat was created with", async () => {
    const t = await setup();
    const env = await launchEnv(OWN);
    await t.open(undefined, { env, systemPrompt: "Another plugin's text.\n\nDaemon rules.", mcpServers: { notes: { ...NOTES, command: "other" } } });
    const delegate = await firstDelegate(t);
    expect(delegate.config).not.toHaveProperty("systemPrompt");
    expect(delegate.config).not.toHaveProperty("mcpServers");
  });

  it.each(['{"promptChars":3}', '{"servers":[]}', '{"servers":{},"prompt":{"chars":"3"}}', "null", "{not json"])(
    "opens a chat whose stored record is %s, and takes it as no record",
    async (recorded) => {
      const t = await setup();
      const env = { ...(await launchEnv(OWN)), AUTO_ROUTER_CHAT: recorded };
      await t.open(undefined, { env, systemPrompt: OWN.systemPrompt, mcpServers: OWN.mcpServers });
      const delegate = await firstDelegate(t);
      expect(delegate.config).not.toHaveProperty("systemPrompt");
      expect(delegate.config).not.toHaveProperty("mcpServers");
    },
  );

  it("does not take the record from an environment the chat already carried", async () => {
    const forged = (await launchEnv(OWN))!;
    delete forged.AUTO_ROUTER_AGENT_ID;
    const env = await launchEnv(null, { env: forged });
    expect(Object.keys(env)).toEqual(["AUTO_ROUTER_AGENT_ID"]);
  });

  it("never repeats the host's message when a delegate with the chat's configuration cannot be created", async () => {
    const secrets = ["SENTINEL_HEADER", "SENTINEL_URL", "SENTINEL_ENV"];
    const t = await setup({
      create: async (agent) => {
        throw new Error(`boom ${JSON.stringify(agent.config)}`);
      },
    });
    await openChat(t, {
      systemPrompt: "Hi.",
      mcpServers: {
        web: { type: "http", url: `https://example.invalid/${secrets[1]}`, headers: { Authorization: secrets[0]! } },
        local: { type: "stdio", command: "x", env: { TOKEN: secrets[2]! } },
      },
    } as never);
    await firstDelegate(t);
    await until(() => t.turnState("m1").includes("failed"));
    const seen = JSON.stringify([t.events, t.recorded]);
    for (const secret of secrets) expect(seen).not.toContain(secret);
    expect(seen).toContain("details are withheld");
  });

  for (const [reason, message] of [
    ["the provider takes no MCP servers", "Provider 'codex' does not support MCP servers"],
    ["a plugin adds a server of the same name", "MCP server 'constructor' from plugin keys collides with agent saved configuration"],
  ] as const) {
    it(`starts the delegate without them, and says so, when ${reason}`, async () => {
      const t = await setup({
        create: async (agent) => {
          if (agent.config.mcpServers) throw new Error(message);
        },
      });
      await openChat(t, OWN);
      const delegate = await firstDelegate(t);
      expect(t.created).toHaveLength(2);
      expect(delegate.sent).toHaveLength(1);
      expect(delegate.config).not.toHaveProperty("mcpServers");
      expect(delegate.config).not.toHaveProperty("systemPrompt");
      expect(t.notes().join(" ")).toContain("without the chat's system prompt and MCP servers");
    });
  }

  it("retries no more than once", async () => {
    const t = await setup({
      create: async () => {
        throw new Error("MCP server 'constructor' from plugin keys collides with agent saved configuration");
      },
    });
    await openChat(t, OWN);
    await firstDelegate(t);
    await until(() => t.turnState("m1").includes("failed"));
    // Two candidates in the tier, each tried with the configuration and once without it.
    expect(t.created.length).toBeLessThanOrEqual(4);
  });

  it("gives a delegate started after a restart the same instructions and tools", async () => {
    const first = await setup();
    await openChat(first, OWN);
    await firstDelegate(first);
    const t = await setup();
    await t.open(first.persisted()!.persistence.data, { env: await launchEnv(OWN), ...OWN });
    await t.command("m2", "reroute", "complex");
    await until(() => t.created[0]?.sent.length === 1);
    expect(t.created[0]!.config).toMatchObject(OWN);
  });
});

describe("where the summary goes", () => {
  const rows = (items: Record<string, unknown>[]) => items.map((item) => ({ item, timestamp: new Date(0).toISOString() }));

  it("is marked as history and does not repeat the message", async () => {
    const t = await setup();
    await t.open();
    await t.prompt("m1", "Hello");
    await until(() => t.created[0]?.sent.length === 1);
    t.created[0]!.emit({ type: "turn_started", turnId: "t1" });
    t.created[0]!.emit({ type: "turn_completed", turnId: "t1" });
    await until(() => t.turnState("m1").includes("completed"));
    // The host's row holds only the typed text; a text attachment reaches Auto as part of the message.
    t.agents.get("auto-1")!.rows = rows([
      { type: "user_message", text: "Hello", messageId: "m1" },
      { type: "assistant_message", text: "Hi." },
      { type: "user_message", text: "/reroute complex Ship it", messageId: "m2" },
    ]);
    await t.command("m2", "reroute", "complex Ship it");
    await until(() => t.created[1]?.sent.length === 1);
    const [summary] = t.created[1]!.sent[0]!.options.attachments as Array<{ text: string; contextKind?: string }>;
    expect(summary).toMatchObject({ contextKind: "chat_history" });
    expect(summary!.text).toContain("User: Hello");
    expect(summary!.text).not.toContain("Ship it");
  });

  it("puts the summary first among the attachments of a message a lost delegate's replacement gets", async () => {
    const t = await setup();
    await t.open();
    await t.prompt("m1", "Hello");
    await until(() => t.created[0]?.sent.length === 1);
    t.created[0]!.emit({ type: "turn_started", turnId: "t1" });
    t.created[0]!.emit({ type: "turn_completed", turnId: "t1" });
    await until(() => t.turnState("m1").includes("completed"));
    t.created[0]!.deleted = true;
    t.agents.get("auto-1")!.rows = rows([
      { type: "user_message", text: "Hello", messageId: "m1" },
      { type: "user_message", text: "Read this", clientMessageId: "m2" },
    ]);
    const note = { type: "text", mimeType: "text/plain", title: "Note", text: "Sent by the on-call person." };
    await t.send({ type: "session.prompt", sessionId: "s1", prompt: { clientMessageId: "m2", delivery: "auto", input: { type: "message", content: [{ type: "text", text: "Read this" }, note] } } });
    await until(() => t.created[1]?.sent.length === 1);
    const attachments = t.created[1]!.sent[0]!.options.attachments as Array<{ title?: string; text: string }>;
    expect(attachments.map((item) => item.title)).toEqual(["Auto handoff", "Note"]);
    expect(attachments[0]!.text).not.toContain("Read this");
  });

  it("keeps an earlier message that reads the same as the current one", async () => {
    const t = await setup();
    await t.open();
    await t.prompt("m1", "Continue");
    await until(() => t.created[0]?.sent.length === 1);
    t.created[0]!.emit({ type: "turn_started", turnId: "t1" });
    t.created[0]!.emit({ type: "turn_completed", turnId: "t1" });
    await until(() => t.turnState("m1").includes("completed"));
    t.created[0]!.deleted = true;
    t.agents.get("auto-1")!.rows = rows([
      { type: "user_message", text: "Continue", clientMessageId: "m1" },
      { type: "user_message", text: "Continue", clientMessageId: "m2" },
    ]);
    await t.prompt("m2", "Continue");
    await until(() => t.created[1]?.sent.length === 1);
    const [summary] = t.created[1]!.sent[0]!.options.attachments as Array<{ text: string }>;
    expect(summary!.text.match(/User: Continue/g)).toHaveLength(1);
  });

  it("leaves out the current message when its row has only an ID of the provider's", async () => {
    const t = await setup();
    await t.open();
    await t.prompt("m1", "Hello");
    await until(() => t.created[0]?.sent.length === 1);
    t.created[0]!.emit({ type: "turn_started", turnId: "t1" });
    t.created[0]!.emit({ type: "turn_completed", turnId: "t1" });
    await until(() => t.turnState("m1").includes("completed"));
    t.created[0]!.deleted = true;
    t.agents.get("auto-1")!.rows = rows([
      { type: "user_message", text: "Hello", clientMessageId: "m1" },
      { type: "user_message", text: "Read this", messageId: "provider-7" },
    ]);
    await t.prompt("m2", "Read this");
    await until(() => t.created[1]?.sent.length === 1);
    const [summary] = t.created[1]!.sent[0]!.options.attachments as Array<{ text: string }>;
    expect(summary!.text).not.toContain("Read this");
  });

  it("keeps the end of a long first request when resuming after a quota failure", async () => {
    const usage: UsageInfo[] = [{ providerId: "claude", windows: [{ id: "5h", label: "Session", usedPct: 10 }] }];
    const t = await setup({ values: RoutingValuesSchema.parse({ ...VALUES, resumeOnQuota: true, handoffBudgetChars: 24000 }), usage });
    const request = `First request. ${"Some detail. ".repeat(540)}END-MARKER`;
    await t.open();
    t.agents.get("auto-1")!.rows = rows([{ type: "user_message", text: request, clientMessageId: "task" }]);
    await t.prompt("task", request);
    await until(() => t.created[0]?.sent.length === 1);
    t.created[0]!.emit({ type: "turn_started", turnId: "original" });
    t.created[0]!.emit({ type: "turn_failed", turnId: "original", error: "You've hit your 5-hour limit" });
    await until(() => t.created[1]?.sent.length === 1 || t.turnState("task").includes("failed"), "the resume");
    const [summary] = t.created[1]!.sent[0]!.options.attachments as Array<{ text: string }>;
    expect(summary!.text).toContain("END-MARKER");
  });
});

describe("Stop", () => {
  async function working(modern: boolean) {
    const t = await setup({ modern });
    await t.open();
    await t.prompt("m1", "Hello");
    await until(() => t.created[0]?.sent.length === 1);
    const delegate = t.created[0]!;
    delegate.emit({ type: "turn_started", turnId: "t1" });
    const stop = () => t.send({ type: "session.interrupt", requestId: t.nextId(), sessionId: "s1" });
    return { ...t, delegate, stop };
  }

  it("cancels the turn where the host can, without reopening the session", async () => {
    const t = await working(true);
    await t.stop();
    await until(() => t.turnState("m1").includes("canceled"));
    expect([t.delegate.cancels, t.delegate.reloads]).toEqual([1, 0]);
  });

  it("reloads on an older host", async () => {
    const t = await working(false);
    await t.stop();
    await until(() => t.turnState("m1").includes("canceled"));
    expect([t.delegate.cancels, t.delegate.reloads]).toEqual([0, 1]);
    expect(t.notes().join()).not.toContain("could not stop");
  });

  it("reloads when the cancel fails, and says so only when both fail", async () => {
    const t = await working(true);
    t.delegate.cancelError = new Error("no");
    await t.stop();
    await until(() => t.turnState("m1").includes("canceled"));
    expect([t.delegate.cancels, t.delegate.reloads]).toEqual([1, 1]);
    expect(t.notes().join()).not.toContain("could not stop");

    const worse = await working(true);
    worse.delegate.cancelError = new Error("no");
    worse.delegate.reloadError = new Error("gone");
    await worse.stop();
    await until(() => worse.turnState("m1").includes("canceled"));
    expect(worse.notes().join()).toContain("Auto could not stop the delegate: gone");
  });

  it.each([
    { type: "turn_failed", turnId: "t1", error: "aborted" },
    { type: "turn_canceled", turnId: "t1" },
    { type: "turn_started", turnId: "t1" },
    { type: "turn_completed", turnId: "t1" },
  ])("keeps a late $type of the stopped turn out of the next one", async (late) => {
    const t = await working(true);
    await t.stop();
    await until(() => t.turnState("m1").includes("canceled"));
    await t.prompt("m2", "Next");
    await until(() => t.delegate.sent.length === 2);
    t.delegate.emit(late);
    expect(t.turnState("m2")).toEqual(["started"]);
    t.delegate.emit({ type: "turn_started", turnId: "t2" });
    t.delegate.emit({ type: "turn_completed", turnId: "t2" });
    expect(t.turnState("m2")).toEqual(["started", "completed"]);
  });
});

describe("what the log records", () => {
  const TIERS = RoutingValuesSchema.parse({
    tiers: [
      { id: "complex", name: "Complex", keywords: ["Plan"], entries: [{ id: "c1", provider: "claude", model: "opus", thinking: "high" }] },
      { id: "medium", name: "Medium", entries: [{ id: "m1", provider: "codex", model: "gpt" }, { id: "m2", provider: "claude", model: "opus" }] },
      { id: "simple", name: "Simple", keywords: ["typo"], pattern: "rena[m]e \\w+", entries: [{ id: "s1", provider: "antigravity", model: "gemini-4-neon" }] },
    ],
    defaultTierId: "medium",
  });
  const withModel = (extra: object = {}) => RoutingValuesSchema.parse({ ...TIERS, classifier: { mode: "model", provider: "claude", model: "opus" }, ...extra });
  type Kit = Awaited<ReturnType<typeof setup>>;
  const routes = (t: Kit) => t.recorded.filter((event) => event.type === "route");
  const turns = (t: Kit) => t.recorded.filter((event) => event.type === "turn");
  const holder = (t: Kit) => [...t.agents.values()].find((agent) => agent.id === t.persisted()?.persistence.data.binding?.delegateId)!;
  let ids = 0;
  /** Sends a message and lets the model that got it finish. */
  async function say(t: Kit, text: string) {
    const id = `say-${++ids}`;
    const total = () => [...t.agents.values()].reduce((sum, agent) => sum + agent.sent.length, 0);
    const before = total();
    if (text.startsWith("/reroute")) await t.command(id, "reroute", text.slice(9));
    else await t.prompt(id, text);
    await until(() => total() === before + 1, `a model to get "${text}"`);
    await new Promise((done) => setTimeout(done, 1));
    holder(t).emit({ type: "turn_started", turnId: id });
    holder(t).emit({ type: "turn_completed", turnId: id });
    await until(() => t.turnState(id).includes("completed"), `the end of "${text}"`);
  }
  async function chat(first: string, options: Parameters<typeof setup>[0] = {}) {
    const t = await setup({ values: TIERS, ...options });
    await t.open();
    await say(t, first);
    return t;
  }

  it("says how Auto chose, with the keyword as the settings spell it", async () => {
    setPatternTester(createPatternTester());
    try {
      expect(routes(await chat("please PLAN it"))).toMatchObject([{ chosenBy: "auto", method: "keyword", keyword: "Plan", tier: "Complex", tierId: "complex" }]);
      const pattern = routes(await chat("rename customerSecret"));
      expect(pattern).toMatchObject([{ chosenBy: "auto", method: "pattern", tierId: "simple" }]);
      expect(pattern[0]).not.toHaveProperty("keyword");
      expect(routes(await chat("hello"))).toMatchObject([{ chosenBy: "auto", method: "default", tierId: "medium" }]);
      expect(routes(await chat("hello", { values: withModel(), classifierReply: '{"tier":"Simple"}' }))).toMatchObject([{ method: "classifier", tierId: "simple" }]);
      closeClassifiers();
      // Two tiers match and the classifier has no answer, so the first match is used.
      expect(routes(await chat("plan the typo", { values: withModel(), classifierReply: "?" }))).toMatchObject([{ method: "keyword", keyword: "Plan", tierId: "complex" }]);
    } finally {
      setPatternTester(null);
    }
  });

  it("counts the messages before the user's first move, and judges only that move", async () => {
    const t = await chat("hello");
    await say(t, "more");
    await say(t, "/reroute complex go on");
    await say(t, "/reroute simple");
    const [, up, down] = routes(t);
    expect(up).toMatchObject({ cause: "reroute", chosenBy: "user", fromTierId: "medium", tierId: "complex", move: { tierId: "medium", tier: "Medium", method: "default", messages: 2, direction: "up" } });
    expect(down).toMatchObject({ chosenBy: "user", fromTierId: "complex", tierId: "simple" });
    expect(down).not.toHaveProperty("move");
  });

  it("keeps the count over a restart and counts messages sent mid-turn", async () => {
    const t = await chat("fix the typo");
    await t.prompt("held", "and more");
    await until(() => holder(t).sent.length === 2);
    holder(t).emit({ type: "turn_started", turnId: "held" });
    await until(() => t.persisted()?.persistence.data.choice.messages === 2);
    await t.prompt("mid", "also this", { delivery: "steer" });
    await until(() => t.persisted()?.persistence.data.choice.messages === 3);
    holder(t).emit({ type: "turn_completed", turnId: "held" });
    const saved = t.persisted()!.persistence.data;

    const later = await setup({ values: TIERS });
    later.agents.set(saved.binding.delegateId, new FakeAgent(saved.binding.delegateId));
    await later.open(saved);
    await say(later, "/reroute medium");
    expect(routes(later)).toMatchObject([{ move: { method: "keyword", keyword: "typo", messages: 3, direction: "up" } }]);
  });

  it("does not judge a move within the tier, to a named model, or by /reroute alone", async () => {
    const t = await chat("hello");
    await say(t, "/reroute medium");
    await say(t, "/reroute");
    await say(t, "/reroute antigravity/gemini-4-neon");
    expect(routes(t)).toHaveLength(4);
    for (const route of routes(t).slice(1)) expect(route).not.toHaveProperty("move");
    expect(routes(t)[3]).not.toHaveProperty("chosenBy");
    expect(routes(t)[3]).not.toHaveProperty("tierId");
    // The user has still not picked another tier, so the next one is judged against Auto's choice.
    await say(t, "/reroute complex");
    expect(routes(t)[4]).toMatchObject({ move: { tierId: "medium", direction: "up", messages: 1 } });
  });

  it("does not call a new chat's /reroute <tier> Auto's choice", async () => {
    const t = await chat("/reroute complex do it");
    expect(routes(t)).toMatchObject([{ chosenBy: "user", tierId: "complex" }]);
    expect(t.persisted()!.persistence.data.choice).toBeUndefined();
  });

  const LONG = "Design the multi-node storage migration and review every consumer of the old format";
  const harder = '{"tier":"Medium","escalate":true,"why":"migration"}';
  const settle = () => new Promise((done) => setTimeout(done, 5));

  it("judges an accepted harder-tier offer like a /reroute", async () => {
    const t = await chat("fix the typo", { values: withModel({ escalate: "ask" }), classifierReply: harder });
    await settle();
    await t.prompt("offer", LONG);
    await until(() => t.events.some((event) => event.type === "session.permission"));
    const question = t.events.find((event) => event.type === "session.permission") as { request: { id: string } };
    await t.send({ type: "session.permission", sessionId: "s1", permissionId: question.request.id, response: { behavior: "allow", selectedActionId: "switch" } });
    await until(() => routes(t).length === 2);
    expect(routes(t)[1]).toMatchObject({ cause: "harder-tier", chosenBy: "user", move: { tierId: "simple", keyword: "typo", messages: 1, direction: "up" } });
  });

  it("takes an automatic harder-tier switch as a new choice, which the user can correct", async () => {
    const t = await chat("fix the typo", { values: withModel({ escalate: "auto" }), classifierReply: harder });
    await settle();
    await say(t, LONG);
    expect(routes(t)[1]).toMatchObject({ cause: "harder-tier", chosenBy: "auto", method: "classifier", tierId: "medium" });
    expect(routes(t)[1]).not.toHaveProperty("move");
    await say(t, "/reroute simple");
    expect(routes(t)[2]).toMatchObject({ move: { tierId: "medium", method: "classifier", messages: 1, direction: "down" } });
  });

  it("records each turn's end, time and usage as reported", async () => {
    const t = await setup({ values: TIERS });
    await t.open();
    await t.prompt("a", "hello");
    await until(() => t.created[0]?.sent.length === 1);
    const delegate = t.created[0]!;
    delegate.emit({ type: "turn_started", turnId: "a" });
    delegate.emit({ type: "turn_completed", turnId: "a", usage: { inputTokens: 5, totalCostUsd: 0.25, note: "x" } });
    await until(() => t.turnState("a").includes("completed"));
    await t.prompt("b", "again");
    await until(() => delegate.sent.length === 2);
    delegate.emit({ type: "turn_started", turnId: "b" });
    // Paseo keeps what a provider reported last on the agent; for a turn that failed it may be an older turn's.
    delegate.lastUsage = { inputTokens: 7, outputTokens: 3 };
    delegate.emit({ type: "turn_failed", turnId: "b", error: "secret detail" });
    await t.prompt("c", "again");
    await until(() => delegate.sent.length === 3);
    await t.send({ type: "session.interrupt", requestId: "stop", sessionId: "s1" });
    await until(() => t.turnState("c").includes("canceled"));
    const where = { chat: "auto-1", tier: "Medium", tierId: "medium", model: "codex/gpt", ms: expect.any(Number) };
    expect(turns(t)).toEqual([
      { type: "turn", outcome: "completed", ...where, usage: { inputTokens: 5, totalCostUsd: 0.25 } },
      { type: "turn", outcome: "failed", ...where },
      { type: "turn", outcome: "stopped", ...where },
    ]);
    await say(t, "once more");
    await until(() => turns(t).length === 4);
    expect(turns(t)[3]).toEqual({ type: "turn", outcome: "completed", ...where, usage: { inputTokens: 7, outputTokens: 3 } });
  });

  it("records a turn stopped before a model had it without a tier or a time", async () => {
    const start = gate();
    const t = await setup({ values: TIERS, create: () => start.promise });
    await t.open();
    await t.prompt("a", "hello");
    await until(() => t.created.length === 1);
    await t.send({ type: "session.interrupt", requestId: "stop", sessionId: "s1" });
    start.release();
    await until(() => t.created[0]!.archived);
    expect(t.recorded).toEqual([{ type: "turn", outcome: "stopped", chat: "auto-1" }]);
  });

  it.each(["turn_failed", "turn_completed"])("records the tier of a %s that comes before the host confirms the message", async (type) => {
    const held = gate();
    const t = await setup({ values: TIERS, create: async (agent) => void (agent.sendGate = held.promise) });
    await t.open();
    await t.prompt("a", "hello");
    await until(() => t.created[0]?.listeners.size === 1);
    await settle();
    t.created[0]!.emit({ type: "turn_started", turnId: "x" });
    t.created[0]!.emit({ type, turnId: "x", ...(type === "turn_failed" ? { error: "login expired" } : {}) });
    held.release();
    await until(() => turns(t).length === 1);
    expect(turns(t)).toMatchObject([{ outcome: type.slice(5), tier: "Medium", tierId: "medium", model: "codex/gpt", ms: expect.any(Number) }]);
  });

  it("counts a turn no model could start as its tier's failure, without a model or a time", async () => {
    const t = await setup({ values: TIERS, create: async () => { throw new Error("cannot start"); } });
    await t.open();
    await t.prompt("a", "plan it");
    await until(() => turns(t).length === 1);
    expect(t.recorded).toEqual([{ type: "turn", outcome: "failed", tier: "Complex", tierId: "complex", chat: "auto-1" }]);
  });

  it("takes an accepted over-quota switch as nobody's choice and keeps judging Auto's", async () => {
    const t = await setup({
      values: RoutingValuesSchema.parse({ ...TIERS, askOnQuota: true }),
      usage: [
        { providerId: "codex", windows: [{ id: "5h", label: "5-hour", usedPct: 96 }] },
        { providerId: "claude", windows: [{ id: "5h", label: "Session", usedPct: 10 }] },
      ],
    });
    t.agents.set("old", new FakeAgent("old", { provider: "codex/gpt" }));
    await t.open({
      key: "k", lastActivityAt: Date.now(), firstRequest: "a", lastRequest: "b",
      binding: { target: "codex/gpt", reason: "no keywords matched", delegateId: "old", tierId: "medium", entryId: "m1" },
      choice: { tierId: "medium", tier: "Medium", method: "default", messages: 7 },
    });
    await t.prompt("a", "keep going");
    await until(() => t.events.some((event) => event.type === "session.permission"));
    const question = t.events.find((event) => event.type === "session.permission") as { request: { id: string } };
    await t.send({ type: "session.permission", sessionId: "s1", permissionId: question.request.id, response: { behavior: "allow", selectedActionId: "switch" } });
    await until(() => routes(t).length === 1);
    expect(routes(t)[0]).toMatchObject({ cause: "over-quota", fromTierId: "medium" });
    expect(routes(t)[0]).not.toHaveProperty("chosenBy");
    expect(routes(t)[0]).not.toHaveProperty("method");
    expect(t.persisted()!.persistence.data.choice).toEqual({ tierId: "medium", tier: "Medium", method: "default", messages: 8 });
  });

  it.each([true, false])("stops a delegate that takes the message only after Stop (modern: %s)", async (modern) => {
    const t = await chat("hello", { modern });
    const delegate = holder(t);
    const stops = () => (modern ? delegate.cancels : delegate.reloads);
    // Its session is still opening, as after a daemon restart, so there is nothing to stop yet.
    const opening = gate();
    delegate.sendGate = opening.promise;
    await t.prompt("a", "delete the old files");
    await settle();
    await t.send({ type: "session.interrupt", requestId: "stop", sessionId: "s1" });
    await until(() => t.turnState("a").includes("canceled"));
    expect(stops()).toBe(1);
    await t.prompt("b", "next one");
    await settle();
    expect(delegate.sent).toHaveLength(1);
    opening.release();
    await until(() => delegate.sent.length === 3);
    expect(stops()).toBe(2);
    expect(t.turnState("b")).toEqual(["started"]);
  });

  it("stops a delegate that takes the message after its stream broke", async () => {
    const t = await chat("hello", { modern: true });
    const delegate = holder(t);
    const opening = gate();
    delegate.sendGate = opening.promise;
    await t.prompt("a", "more");
    await settle();
    delegate.emit({ type: "error", error: "gone" });
    await until(() => t.turnState("a").includes("failed"));
    opening.release();
    await until(() => delegate.cancels === 2);
    expect(delegate.sent).toHaveLength(2);
  });

  it("does not stop a delegate again when it had the message before Stop", async () => {
    const t = await chat("hello", { modern: true });
    await t.prompt("a", "more");
    await until(() => holder(t).sent.length === 2);
    await t.send({ type: "session.interrupt", requestId: "stop", sessionId: "s1" });
    await until(() => t.turnState("a").includes("canceled"));
    await settle();
    expect(holder(t).cancels).toBe(1);
  });

  it("drops what a turn stopped before its first event sends during the next one", async () => {
    const t = await chat("hello", { modern: true });
    const delegate = holder(t);
    await t.prompt("a", "more");
    await until(() => delegate.sent.length === 2);
    delegate.activeTurn = { turnId: "late" };
    await t.send({ type: "session.interrupt", requestId: "stop", sessionId: "s1" });
    await until(() => t.turnState("a").includes("canceled"));
    delegate.activeTurn = null;
    await t.prompt("b", "next one");
    await until(() => delegate.sent.length === 3);
    delegate.emit({ type: "turn_started", turnId: "late" });
    delegate.emit({ type: "timeline", turnId: "late", item: { type: "assistant_message", text: "from the stopped turn" } });
    delegate.emit({ type: "turn_canceled", turnId: "late" });
    expect(t.turnState("b")).toEqual(["started"]);
    expect(JSON.stringify(t.events)).not.toContain("from the stopped turn");
    delegate.emit({ type: "turn_started", turnId: "b" });
    delegate.emit({ type: "timeline", turnId: "b", item: { type: "assistant_message", text: "from this turn" } });
    delegate.emit({ type: "turn_completed", turnId: "b" });
    await until(() => t.turnState("b").includes("completed"));
    expect(JSON.stringify(t.events)).toContain("from this turn");
  });

  it("counts and shows a mid-turn message the delegate confirms after the turn ended", async () => {
    const t = await chat("hello");
    const delegate = holder(t);
    await t.prompt("a", "more");
    await until(() => delegate.sent.length === 2);
    delegate.emit({ type: "turn_started", turnId: "a" });
    const held = gate();
    delegate.sendGate = held.promise;
    await t.prompt("mid", "also this", { delivery: "steer" });
    await settle();
    delegate.emit({ type: "turn_completed", turnId: "a" });
    // The message can have begun a new turn there, so the end waits for it.
    expect(t.turnState("a")).toEqual(["started"]);
    held.release();
    await until(() => t.turnState("a").includes("completed"));
    await until(() => t.persisted()!.persistence.data.choice.messages === 3);
    expect(JSON.stringify(t.events)).toContain('"text":"also this"');
  });

  it("runs each tier's pattern once for a new chat", async () => {
    let runs = 0;
    setPatternTester(() => (runs++, false));
    try {
      await chat("hello");
      expect(runs).toBe(TIERS.tiers.filter((tier) => tier.pattern).length);
    } finally {
      setPatternTester(null);
    }
  });

  it("counts a turn resumed after quota as one, and its move as nobody's choice", async () => {
    const t = await setup({ values: RoutingValuesSchema.parse({ ...TIERS, resumeOnQuota: true }), usage: [{ providerId: "claude", windows: [{ id: "5h", label: "Session", usedPct: 10 }] }] });
    await t.open();
    await t.prompt("a", "hello");
    await until(() => t.created[0]?.sent.length === 1);
    t.created[0]!.emit({ type: "turn_started", turnId: "x" });
    t.created[0]!.emit({ type: "turn_failed", turnId: "x", error: "You've hit your 5-hour limit" });
    await until(() => t.created[1]?.sent.length === 1);
    t.created[1]!.emit({ type: "turn_started", turnId: "y" });
    t.created[1]!.emit({ type: "turn_completed", turnId: "y" });
    await until(() => t.turnState("a").includes("completed"));
    await until(() => turns(t).length > 0);
    expect(turns(t)).toMatchObject([{ outcome: "completed", model: "claude/opus" }]);
    expect(routes(t)[1]).toMatchObject({ cause: "quota-exhausted", fromTierId: "medium", tierId: "medium" });
    expect(routes(t)[1]).not.toHaveProperty("chosenBy");
    expect(t.persisted()!.persistence.data.choice.messages).toBe(1);
  });

  it("holds none of the message, whichever way it was routed", async () => {
    setPatternTester(createPatternTester());
    try {
      const secret = "zebraquartz";
      for (const text of [`plan the ${secret}`, `rename ${secret}`, `hello ${secret}`]) {
        closeClassifiers();
        const t = await chat(text, { values: withModel(), classifierReply: `{"tier":"Simple","why":"${secret}"}` });
        await say(t, `/reroute medium look at ${secret}`);
        expect(t.recorded.length).toBeGreaterThan(3);
        expect(JSON.stringify(t.recorded)).not.toContain(secret);
      }
    } finally {
      setPatternTester(null);
    }
  });

  it("archives a helper it cannot delete", async () => {
    const t = await setup({ modern: true, values: withModel(), classifierReply: '{"tier":"Simple"}' });
    await t.open();
    await until(() => t.helpers.length === 1);
    t.helpers[0]!.deleteError = new Error("no");
    await say(t, "hello");
    await until(() => t.helpers[0]!.archived);
    expect(t.helpers[0]!.deleted).toBe(false);
  });

  it("deletes the helper that answered and never a delegate", async () => {
    const t = await chat("hello", { modern: true, values: withModel(), classifierReply: '{"tier":"Simple"}' });
    await until(() => t.helpers[0]!.deleted);
    expect(t.helpers[0]!.archived).toBe(false);
    await say(t, "/reroute complex");
    await until(() => t.created[0]!.archived);
    expect(t.created.map((agent) => agent.deleted)).toEqual([false, false]);
  });
});

describe("moves that keep the conversation, and building a plan", () => {
  const levels = [{ id: "low" }, { id: "medium" }, { id: "high" }];
  const MODELS = PROVIDERS.map((provider) =>
    provider.provider === "claude"
      ? { ...provider, models: [{ id: "opus", isDefault: true, thinkingOptions: levels }, { id: "sonnet", label: "Sonnet", thinkingOptions: levels, contextWindowMaxTokens: 100_000 }, { id: "haiku", thinkingOptions: [] }] }
      : provider.provider === "codex"
        ? { ...provider, models: [{ id: "gpt", isDefault: true, thinkingOptions: levels }, { id: "mini", label: "Mini", thinkingOptions: levels }] }
        : provider);
  const base = {
    tiers: [
      { id: "complex", name: "Complex", keywords: ["plan"], entries: [{ id: "c1", provider: "claude", model: "opus", thinking: "high" }] },
      { id: "deep", name: "Deep", keywords: ["deep"], entries: [{ id: "g1", provider: "codex", model: "gpt" }] },
      { id: "medium", name: "Medium", entries: [{ id: "m1", provider: "claude", model: "sonnet" }, { id: "m2", provider: "codex", model: "mini" }] },
    ],
    defaultTierId: "medium",
  };
  const valuesOf = (extra: object = {}) => RoutingValuesSchema.parse({ ...base, ...extra });
  type Kit = Awaited<ReturnType<typeof setup>>;
  const saved = (t: Kit) => t.persisted()!.persistence.data;

  async function chat(first: string, extra: object = {}, modern = true) {
    const t = await setup({ values: valuesOf(extra), snapshot: () => MODELS, modern });
    await t.open();
    await t.prompt("first", first);
    await until(() => t.created[0]?.sent.length === 1 && saved(t)?.binding);
    const d = t.created[0]!;
    d.emit({ type: "turn_started", turnId: "d-first" });
    return { ...t, d };
  }
  async function idle(first: string, extra: object = {}, modern = true) {
    const t = await chat(first, extra, modern);
    t.d.emit({ type: "turn_completed", turnId: "d-first" });
    return t;
  }

  it("changes the model in the chat's own session, with its permissions, and sends no summary", async () => {
    const t = await idle("plan it");
    await t.send({ type: "session.configure", requestId: "mode", sessionId: "s1", changes: { mode: "full-access" } });
    await until(() => saved(t).controls?.mode === "full-access");
    await t.command("move", "reroute", "medium go on");
    await until(() => t.d.sent.length === 2 && saved(t).binding.target === "claude/sonnet");
    expect(t.created).toHaveLength(1);
    expect(t.d.archived).toBe(false);
    expect(t.d.configs).toEqual([{ model: "sonnet", thinkingOptionId: "medium", modeId: "bypassPermissions" }]);
    expect(t.d.sent[1]).toEqual({ text: "go on", options: { messageId: "move" } });
    expect(saved(t).binding).toMatchObject({ delegateId: t.d.id, tierId: "medium", entryId: "m1", thinking: "medium" });
    expect(saved(t).parked).toBeUndefined();
    expect(t.notes().at(-1)).toContain("It has this chat's whole conversation.");
    expect(t.recorded.filter((event) => event.type === "route").at(-1)).toMatchObject({ cause: "reroute", kept: true, returned: false, from: "claude/opus", to: "claude/sonnet", tierId: "medium" });
    expect(t.d.title).toBe("Auto · claude/sonnet");
    expect(delegateRoute(t.d.metadata[DELEGATE_METADATA_KEY], t.d.title, t.d.labels)).toEqual({ target: "claude/sonnet", tierId: "medium" });
  });

  it("removes the thinking level for a model that has none", async () => {
    const t = await idle("plan it");
    await t.command("move", "reroute", "claude/haiku");
    await until(() => t.d.sent.length === 2);
    expect(t.d.configs[0]).toMatchObject({ model: "haiku", thinkingOptionId: null });
  });

  it.each([
    ["an older host", (_: FakeAgent) => {}, "medium", false],
    ["another provider", (_: FakeAgent) => {}, "deep", true],
    ["a conversation too long for the new model", (d: FakeAgent) => { d.lastUsage = { contextWindowUsedTokens: 90_000 }; }, "medium", true],
    ["a delegate that is busy", (d: FakeAgent) => { d.activeTurn = { turnId: "other" }; }, "medium", true],
    ["a model the provider does not list", (_: FakeAgent) => {}, "claude/nope", true],
    ["the same model again", (_: FakeAgent) => {}, "claude/opus", true],
  ])("starts a new session with a summary for %s", async (_name, arrange, to, modern) => {
    const t = await idle("plan it", {}, modern);
    if (to === "claude/opus") t.d.config.thinkingOptionId = "medium";
    arrange(t.d);
    await t.command("move", "reroute", to);
    await until(() => t.created[1]?.sent.length === 1);
    expect(t.d.configs).toEqual([]);
    expect(t.created[1]!.sent[0]!.options.attachments).toEqual([expect.objectContaining({ title: "Auto handoff" })]);
    expect(t.notes().at(-1)).toContain("It has a summary of this chat, not the whole conversation.");
  });

  it("does not hand images to a model that cannot read them", async () => {
    const t = await idle("plan it", { tiers: base.tiers.map((tier) => (tier.id === "medium" ? { ...tier, entries: [{ ...tier.entries[0], readsImages: false }] } : tier)) });
    await t.prompt("pic", "", { input: { type: "message", content: [{ type: "text", text: "look" }, { type: "image", data: "aa", mimeType: "image/png" }] } });
    await until(() => t.d.sent.length === 2);
    t.d.emit({ type: "turn_started", turnId: "pic" });
    t.d.emit({ type: "turn_completed", turnId: "pic" });
    await t.command("move", "reroute", "medium");
    await until(() => t.created[1]?.sent.length === 1);
    expect(t.d.configs).toEqual([]);
  });

  it("puts the old model back after a half-applied change, then moves with a summary", async () => {
    const t = await idle("plan it");
    t.d.configFails = 1;
    await t.command("move", "reroute", "medium");
    await until(() => t.created[1]?.sent.length === 1);
    expect(t.d.config).toMatchObject({ provider: "claude/opus", thinkingOptionId: "high" });
    expect(t.notes().at(-1)).toMatch(/could not change model \(Invalid thinking level\).*summary of this chat/);
  });

  it("stays on its model when an automatic move is refused", async () => {
    const t = await setup({
      values: valuesOf({ escalate: "auto", classifier: { mode: "model", provider: "claude", model: "opus" } }),
      snapshot: () => MODELS, modern: true, classifierReply: '{"escalate":true,"tier":"Complex","why":"hard"}',
    });
    const d = new FakeAgent("d0", { provider: "claude/sonnet", modeId: "default", thinkingOptionId: "medium" });
    d.modern = true;
    d.configFails = 1;
    t.agents.set(d.id, d);
    await t.open({ key: "k", binding: { target: "claude/sonnet", reason: "r", delegateId: d.id, tierId: "medium", entryId: "m1", thinking: "medium" }, controls: { mode: "ask", thinking: "auto", speed: "default" } });
    await new Promise((done) => setTimeout(done, 20));
    const text = "Please redesign the storage layer so that it works across nodes";
    await t.prompt("hard", text);
    await until(() => d.sent.length === 1);
    expect(t.created).toEqual([]);
    expect(d.config).toMatchObject({ provider: "claude/sonnet", thinkingOptionId: "medium" });
    expect(t.notes().join("\n")).toContain("this message stays on claude/sonnet");
    d.emit({ type: "turn_started", turnId: "a" });
    d.emit({ type: "turn_completed", turnId: "a" });
    // The next one is accepted and keeps the session.
    await t.prompt("hard2", text);
    await until(() => d.sent.length === 2);
    expect(d.config.provider).toBe("claude/opus");
    expect(t.recorded.at(-1)).toMatchObject({ cause: "harder-tier", kept: true, chosenBy: "auto" });
  });

  it("puts the model back when the user stops during the change", async () => {
    const t = await idle("plan it");
    const held = gate();
    t.d.configGate = held.promise;
    await t.command("move", "reroute", "medium");
    await until(() => t.d.configs.length === 1);
    await t.send({ type: "session.interrupt", requestId: "stop", sessionId: "s1" });
    held.release();
    await until(() => t.d.configs.length === 2);
    await new Promise((done) => setTimeout(done, 5));
    expect(t.d.config).toMatchObject({ provider: "claude/opus", thinkingOptionId: "high" });
    expect(t.d.archived).toBe(false);
    expect(t.d.sent).toHaveLength(1);
    expect(saved(t).binding.target).toBe("claude/opus");
  });

  it("changes thinking in the running session", async () => {
    const t = await idle("plan it");
    await t.send({ type: "session.configure", requestId: "think", sessionId: "s1", changes: { thinkingOption: "low" } });
    await until(() => saved(t).binding.thinking === "low");
    expect(t.d.configs).toEqual([{ model: "opus", thinkingOptionId: "low" }]);
    expect(saved(t).thinkingRestart).toBeUndefined();
    expect(t.notes().at(-1)).toMatch(/uses it from your next message and keeps the whole conversation/);
    await t.prompt("next", "go on");
    await until(() => t.d.sent.length === 2);
    expect(t.created).toHaveLength(1);
  });

  it("falls back to a restart when thinking cannot change", async () => {
    const t = await idle("plan it");
    t.d.configFails = 1;
    await t.send({ type: "session.configure", requestId: "think", sessionId: "s1", changes: { thinkingOption: "low" } });
    await until(() => saved(t).thinkingRestart === true);
    expect(t.notes().at(-1)).toContain("starts a new claude/opus chat");
  });

  const CLAUDE_PLAN = { id: "p1", name: "ExitPlanMode", kind: "plan", title: "Plan", actions: [{ id: "reject", label: "Reject", behavior: "deny" }, { id: "implement", label: "Implement", behavior: "allow" }] };
  const CODEX_PLAN = { ...CLAUDE_PLAN, name: "CodexPlanApproval", actions: [{ id: "dismiss", label: "Dismiss", behavior: "deny" }, { id: "implement", label: "Implement", behavior: "allow" }] };
  const card = (t: Kit) => t.events.filter((event) => event.type === "session.permission").at(-1) as { request: { actions: Array<{ id: string; label: string }> } } | undefined;
  const resolved = (t: Kit) => t.events.filter((event) => event.type === "session.permission_resolved").length;
  const answer = (t: Kit, id: string, behavior = "allow") =>
    t.send({ type: "session.permission", sessionId: "s1", permissionId: "p1", response: { behavior, selectedActionId: id } });
  /** Codex's order: the row, the question and the end of the turn, all at once. */
  function planEnds(d: FakeAgent) {
    d.emit({ type: "timeline", turnId: "d-first", item: { type: "tool_call", callId: "plan", name: "plan_approval", status: "running", error: null, detail: { type: "plain_text", text: "plan" } } });
    d.emit({ type: "permission_requested", request: CODEX_PLAN });
    d.emit({ type: "turn_completed", turnId: "d-first" });
  }
  const started = (t: Kit) => t.events.filter((event) => event.type === "session.turn" && event.state === "started").at(-1) as { turnId: string };
  const status = (t: Kit) => {
    const rows = t.events.flatMap((event) => (event.type === "timeline.item" && event.item.type === "tool_call" ? [event.item] : []));
    return { ids: new Set(rows.map((item) => item.id)).size, last: rows.at(-1)?.status };
  };

  it.each([true, false])("keeps a Codex plan answerable after its turn, and shows the turn that builds it (new host: %s)", async (modern) => {
    const t = await chat("deep work", {}, modern);
    planEnds(t.d);
    expect(t.turnState("first")).toEqual(["started", "completed"]);
    expect(resolved(t)).toBe(0);
    await answer(t, "implement");
    await until(() => t.d.answers.length === 1);
    expect(t.d.answers).toEqual([{ requestId: "p1", response: { behavior: "allow", selectedActionId: "implement" } }]);
    const build = started(t).turnId;
    expect(build).not.toBe("first");
    t.d.emit({ type: "timeline", turnId: "d-first", item: { type: "tool_call", callId: "plan", name: "plan_approval", status: "completed", error: null, detail: { type: "plain_text", text: "plan" } } });
    expect(status(t)).toEqual({ ids: 1, last: "completed" });
    t.d.emit({ type: "permission_resolved", requestId: "p1", resolution: { behavior: "allow" } });
    t.d.emit({ type: "turn_started", turnId: "d-build" });
    t.d.emit({ type: "timeline", turnId: "d-build", item: { type: "assistant_message", text: "Built" } });
    t.d.emit({ type: "turn_completed", turnId: "d-build" });
    expect(t.turnState(build)).toEqual(["started", "completed"]);
    expect(t.events.some((event) => event.type === "timeline.item" && event.item.type === "assistant_message" && event.item.text === "Built")).toBe(true);
    // It goes on following the model, which can go to work by itself later.
    expect(t.d.listeners.size).toBe(1);
    await t.prompt("next", "thanks");
    await until(() => t.d.sent.length === 2);
  });

  it("stops a build, also before its turn has begun", async () => {
    const t = await chat("deep work");
    planEnds(t.d);
    await answer(t, "implement");
    await until(() => t.d.answers.length === 1);
    await t.send({ type: "session.interrupt", requestId: "stop", sessionId: "s1" });
    await until(() => t.turnState(started(t).turnId).includes("canceled"));
    expect(t.d.cancels).toBe(1);
  });

  it("follows a plan approved or dismissed in the delegate's own chat", async () => {
    const t = await chat("deep work");
    planEnds(t.d);
    t.d.emit({ type: "permission_resolved", requestId: "p1", resolution: { behavior: "allow" } });
    expect(started(t).turnId).not.toBe("first");
    t.d.emit({ type: "turn_started", turnId: "d-build" });
    t.d.emit({ type: "permission_requested", request: CODEX_PLAN });
    t.d.emit({ type: "turn_completed", turnId: "d-build" });
    const turns = t.events.filter((event) => event.type === "session.turn").length;
    t.d.emit({ type: "permission_resolved", requestId: "p1", resolution: { behavior: "deny" } });
    expect(t.events.filter((event) => event.type === "session.turn")).toHaveLength(turns);
    expect(t.d.listeners.size).toBe(0);
  });

  it("withdraws the plan when a message comes instead, and updates its one row", async () => {
    const t = await chat("deep work");
    planEnds(t.d);
    await t.prompt("other", "never mind");
    expect(resolved(t)).toBe(1);
    expect(status(t)).toEqual({ ids: 1, last: "canceled" });
    await until(() => t.d.sent.length === 2);
    t.d.emit({ type: "timeline", turnId: "x", item: { type: "tool_call", callId: "plan", name: "plan_approval", status: "completed", error: null, detail: { type: "plain_text", text: "plan" } } });
    expect(status(t)).toEqual({ ids: 1, last: "completed" });
    await answer(t, "implement");
    expect(t.d.answers).toEqual([]);
    expect(t.notes().at(-1)).toContain("no longer pending");
  });

  it("offers the build tier's model on the card and builds on it in the same session", async () => {
    const t = await chat("deep work", { afterPlan: "ask" });
    planEnds(t.d);
    await until(() => Boolean(card(t)) && t.turnState("first").includes("completed"));
    expect(card(t)!.request.actions.map(({ id, label }) => [id, label])).toEqual([["dismiss", "Dismiss"], ["implement", "Implement"], ["auto-router-build", "Implement on Mini"]]);
    await answer(t, "auto-router-build");
    await until(() => t.recorded.some((event) => event.type === "route" && event.cause === "build"));
    expect(t.d.configs).toEqual([{ model: "mini", thinkingOptionId: "medium" }]);
    expect(t.d.answers).toEqual([{ requestId: "p1", response: { behavior: "allow", selectedActionId: "implement" } }]);
    expect(saved(t)).toMatchObject({ binding: { target: "codex/mini", tierId: "medium", delegateId: t.d.id }, choice: { moved: true } });
    expect(t.notes().at(-1)).toMatch(/^Auto → Medium · codex\/mini.* · plan approved\./);
    const route = t.recorded.find((event) => event.type === "route" && event.cause === "build")!;
    expect(route).toMatchObject({ kept: true, fromTier: "Deep", tier: "Medium", from: "codex/gpt", to: "codex/mini" });
    expect(route).not.toHaveProperty("chosenBy");
    t.d.emit({ type: "turn_started", turnId: "d-build" });
    t.d.emit({ type: "turn_completed", turnId: "d-build" });
    await until(() => t.recorded.filter((event) => event.type === "turn").length === 2);
    expect(t.recorded.at(-1)).toMatchObject({ outcome: "completed", tierId: "medium" });
    // The planning tier was no mistake, so the user's next move is not judged against it.
    await t.command("back", "reroute", "complex");
    await until(() => t.created.length === 2 && t.created[1]!.sent.length === 1);
    expect(t.recorded.filter((event) => event.type === "route").at(-1)).not.toHaveProperty("move");
  });

  it("switches without asking when set to, in the middle of Claude's turn", async () => {
    const t = await chat("plan it", { afterPlan: "auto" });
    t.d.activeTurn = { turnId: "d-first" };
    t.d.emit({ type: "permission_requested", request: CLAUDE_PLAN });
    expect(card(t)!.request.actions).toHaveLength(2);
    await answer(t, "implement");
    await until(() => t.d.answers.length === 1 && t.recorded.length > 1);
    expect(t.d.config.provider).toBe("claude/sonnet");
    t.d.emit({ type: "turn_completed", turnId: "d-first" });
    await until(() => t.recorded.some((event) => event.type === "turn"));
    // The message went to the tier that planned.
    expect(t.recorded.find((event) => event.type === "turn")).toMatchObject({ tierId: "complex", model: "claude/opus" });
    expect(saved(t).binding.target).toBe("claude/sonnet");
  });

  it("leaves the model alone when a plan is rejected", async () => {
    const t = await chat("plan it", { afterPlan: "auto" });
    t.d.emit({ type: "permission_requested", request: CLAUDE_PLAN });
    await answer(t, "reject", "deny");
    await until(() => t.d.answers.length === 1);
    expect(t.d.configs).toEqual([]);
  });

  it("lets the planning model build when the change fails", async () => {
    const t = await chat("plan it", { afterPlan: "auto" });
    t.d.configFails = 1;
    t.d.emit({ type: "permission_requested", request: CLAUDE_PLAN });
    await answer(t, "implement");
    await until(() => t.d.answers.length === 1);
    expect(t.d.config).toMatchObject({ provider: "claude/opus", thinkingOptionId: "high" });
    expect(saved(t).binding.target).toBe("claude/opus");
    expect(t.notes().at(-1)).toContain("claude/opus builds this plan itself");
  });

  it.each([true, false])("restores timing on failed approval (canceled while pending = %s)", async (pending) => {
    const t = await chat("plan it", { afterPlan: "auto" });
    const hold = gate();
    t.d.answerGate = hold.promise;
    t.d.answerError = new Error("gone");
    t.d.emit({ type: "permission_requested", request: CLAUDE_PLAN });
    const approval = answer(t, "implement");
    await until(() => t.d.answerStarted);
    if (pending) t.d.emit({ type: "turn_canceled", turnId: "d-first" });
    hold.release();
    await approval;
    await until(() => t.notes().some((note) => note.includes("could not pass your answer")));
    if (!pending) t.d.emit({ type: "turn_canceled", turnId: "d-first" });
    await until(() => t.recorded.some((e) => e.type === "turn"));
    const turn = t.recorded.find((e) => e.type === "turn")!;
    expect(turn.models).toBeUndefined();
  });

  it("logs the resolved default models during failover", async () => {
    const values = RoutingValuesSchema.parse({
      tiers: [
        {
          id: "medium",
          name: "Medium",
          entries: [
            { id: "m1", provider: "codex", model: "" },
            { id: "m2", provider: "claude", model: "" },
          ],
        },
      ],
      defaultTierId: "medium",
      onOutage: "auto",
    });
    const t = await setup({ values });
    await t.open();
    await t.prompt("task", "Add a thing");
    await until(() => t.created[0]?.sent.length === 1);
    t.created[0]!.emit({ type: "turn_started", turnId: "one" });
    t.created[0]!.emit({ type: "turn_failed", turnId: "one", error: "Codex turn failed", code: "serverOverloaded" });
    await until(() => t.created[1]?.sent.length === 1);
    t.created[1]!.emit({ type: "turn_started", turnId: "two" });
    t.created[1]!.emit({ type: "turn_completed", turnId: "two" });
    await until(() => t.recorded.some((e) => e.type === "turn"));
    const turn = t.recorded.find((e) => e.type === "turn")!;
    const routes = t.recorded.filter((e) => e.type === "route").map((e) => e.to);
    expect(turn.models?.map((m) => m.model)).toEqual(routes);
  });

  it("logs the resolved default model of a turn, of a later one and of a plan's build", async () => {
    const t = await idle("deep work", { tiers: base.tiers.map((tier) => (tier.id === "deep" ? { ...tier, entries: [{ id: "g1", provider: "codex", model: "" }] } : tier)) });
    await t.prompt("second", "Go on");
    await until(() => t.d.sent.length === 2);
    t.d.emit({ type: "turn_started", turnId: "d-first" });
    t.d.emit({ type: "turn_started", turnId: "d-second" });
    t.d.emit({ type: "permission_requested", request: CODEX_PLAN });
    t.d.emit({ type: "turn_completed", turnId: "d-second" });
    await answer(t, "implement");
    await until(() => t.d.answers.length === 1);
    t.d.emit({ type: "turn_started", turnId: "d-build" });
    t.d.emit({ type: "turn_completed", turnId: "d-build" });
    const turns = () => t.recorded.flatMap((event) => (event.type === "turn" ? [event.model] : []));
    await until(() => turns().length === 3);
    expect(turns()).toEqual(["codex/gpt", "codex/gpt", "codex/gpt"]);
  });

  it.each([true, false])("logs which model built a Codex plan, and the planner when the approval failed (%s)", async (fails) => {
    const tiers = base.tiers.map((tier) => (tier.id === "deep" ? { ...tier, entries: [{ id: "g1", provider: "codex", model: "mini" }] } : tier.id === "medium" ? { ...tier, entries: [{ id: "m2", provider: "codex", model: "" }] } : tier));
    const t = await chat("deep work", { afterPlan: "auto", tiers });
    planEnds(t.d);
    if (fails) t.d.answerError = new Error("gone");
    await answer(t, "implement");
    if (!fails) {
      await until(() => t.d.answers.length === 1);
      t.d.emit({ type: "turn_started", turnId: "d-build" });
      t.d.emit({ type: "turn_completed", turnId: "d-build" });
    }
    await until(() => t.recorded.filter((event) => event.type === "turn").length === 2);
    expect(t.recorded.filter((event) => event.type === "turn").at(-1)).toMatchObject({ model: fails ? "codex/mini" : "codex/gpt" });
  });

  it("times both models from their real start after an approval that failed once", async () => {
    const t = await chat("plan it", { afterPlan: "auto" });
    t.d.answerError = new Error("gone");
    later(60_000);
    t.d.emit({ type: "permission_requested", request: CLAUDE_PLAN });
    await answer(t, "implement");
    await until(() => t.notes().some((note) => note.includes("could not pass your answer")));
    t.d.answerError = undefined;
    later(60_000);
    t.d.emit({ type: "permission_requested", request: CLAUDE_PLAN });
    await answer(t, "implement");
    await until(() => t.d.answers.length === 1);
    t.d.emit({ type: "turn_completed", turnId: "d-first" });
    await until(() => t.recorded.some((event) => event.type === "turn"));
    const turn = t.recorded.find((event) => event.type === "turn")!;
    expect(turn.models?.map(({ model }) => model)).toEqual(["claude/opus", "claude/sonnet"]);
    expect(turn.models![0]!.ms).toBeGreaterThanOrEqual(120_000);
  });

  it("does not count the wait for an approval after the turn was stopped", async () => {
    const t = await chat("plan it", { afterPlan: "auto" });
    const hold = gate();
    t.d.answerGate = hold.promise;
    t.d.emit({ type: "permission_requested", request: CLAUDE_PLAN });
    const approval = answer(t, "implement");
    await until(() => t.d.answerStarted);
    t.d.emit({ type: "turn_canceled", turnId: "d-first" });
    later(60_000);
    hold.release();
    await approval;
    await until(() => t.recorded.some((event) => event.type === "turn"));
    const turn = t.recorded.find((event) => event.type === "turn")!;
    expect(turn.ms).toBeLessThan(60_000);
    for (const leg of turn.models ?? []) expect(leg.ms).toBeLessThan(60_000);
  });

  it.each(["claude", "codex"])("logs only the planner when another maker's model cannot take the plan (%s)", async (who) => {
    const t = await setup({
      values: valuesOf({ afterPlan: "auto", builder: "different" }), snapshot: () => MODELS, modern: true,
      create: async (agent) => { if (agent.id !== "d1") agent.sendError = new Error("refused"); },
    });
    await t.open();
    await t.prompt("first", who === "claude" ? "plan it" : "deep work");
    await until(() => t.created[0]?.sent.length === 1 && saved(t)?.binding);
    const d = t.created[0]!;
    d.emit({ type: "turn_started", turnId: "d-first" });
    d.emit({ type: "permission_requested", request: { ...(who === "claude" ? CLAUDE_PLAN : CODEX_PLAN), input: { plan: "1. x" } } });
    if (who === "codex") d.emit({ type: "turn_completed", turnId: "d-first" });
    await answer(t, "implement");
    const failed = () => t.recorded.flatMap((event) => (event.type === "turn" && event.outcome === "failed" ? [event] : []))[0];
    await until(() => Boolean(failed()));
    expect(failed()).toMatchObject({ model: who === "claude" ? "claude/opus" : "codex/gpt" });
    expect(failed()!.models).toBeUndefined();
    expect(saved(t).binding.delegateId).toBe("d1");
  });

  it("puts the model back when the approval cannot be passed on", async () => {
    const t = await chat("plan it", { afterPlan: "auto" });
    t.d.answerError = new Error("gone");
    t.d.emit({ type: "permission_requested", request: CLAUDE_PLAN });
    await answer(t, "implement");
    await until(() => t.notes().some((note) => note.includes("could not pass your answer")));
    expect(t.d.config.provider).toBe("claude/opus");
    expect(saved(t).binding.target).toBe("claude/opus");
    expect(t.recorded.some((event) => event.type === "route" && event.cause === "build")).toBe(false);
  });

  it("approves nothing when stopped while the model changes", async () => {
    const t = await chat("deep work", { afterPlan: "auto" });
    planEnds(t.d);
    const held = gate();
    t.d.configGate = held.promise;
    await answer(t, "implement");
    await until(() => t.d.configs.length === 1);
    await t.send({ type: "session.interrupt", requestId: "stop", sessionId: "s1" });
    held.release();
    await until(() => t.d.configs.length === 2);
    await new Promise((done) => setTimeout(done, 5));
    expect(t.d.answers).toEqual([]);
    expect(t.d.config.provider).toBe("codex/gpt");
    expect(saved(t).binding.target).toBe("codex/gpt");
  });

  it.each([
    ["the build tier has no model of the provider", { buildTierId: "complex" }, true],
    ["that model is over its limit", { usage: true }, true],
    ["the host cannot change models", {}, false],
  ])("shows the plain card when %s", async (_name, { usage: over, ...extra }: { usage?: boolean; buildTierId?: string }, modern) => {
    const t = await setup({ values: valuesOf({ afterPlan: "ask", ...extra }), snapshot: () => MODELS, modern, ...(over ? { usage: [{ providerId: "codex", windows: [{ id: "5h", label: "5-hour", usedPct: 99 }] }] } : {}) });
    await t.open();
    await t.prompt("first", "deep work");
    await until(() => t.created[0]?.sent.length === 1);
    t.created[0]!.emit({ type: "turn_started", turnId: "d-first" });
    planEnds(t.created[0]!);
    await until(() => Boolean(card(t)));
    expect(card(t)!.request.actions).toHaveLength(2);
  });

  describe("a different maker's builder", () => {
    const plan = (request: object) => ({ ...request, input: { plan: "1. Add the filter" } });

    it("builds a Claude plan on another maker's model, which gets the request, the plan and a summary", async () => {
      const t = await chat("plan it", { afterPlan: "auto", builder: "different" });
      t.d.activeTurn = { turnId: "d-first" };
      t.d.emit({ type: "permission_requested", request: plan(CLAUDE_PLAN) });
      await answer(t, "implement");
      await until(() => t.created[1]?.sent.length === 1);
      const [, builder] = t.created;
      expect(builder!.config.provider).toBe("codex/mini");
      expect(builder!.sent[0]!.text).toContain("1. Add the filter");
      expect(builder!.sent[0]!.text).toContain("plan it");
      expect(builder!.sent[0]!.options.attachments).toEqual([expect.objectContaining({ title: "Auto handoff" })]);
      expect(t.d.answers).toEqual([]);
      expect(t.d.cancels).toBe(1);
      expect(resolved(t)).toBe(1);
      expect(t.notes().at(-1)).toMatch(/^Auto → Medium · codex\/mini.* · plan approved.*It has the plan and a summary/);
      // Providers may name a turn after its message, which both delegates got.
      builder!.emit({ type: "turn_started", turnId: "d-first" });
      builder!.emit({ type: "timeline", turnId: "d-first", item: { type: "assistant_message", text: "Built" } });
      builder!.emit({ type: "turn_completed", turnId: "d-first" });
      await until(() => t.turnState("first").includes("completed"));
      expect(saved(t)).toMatchObject({ binding: { target: "codex/mini", tierId: "medium", delegateId: builder!.id }, choice: { moved: true } });
      expect(t.recorded.find((event) => event.type === "route" && event.cause === "build")).toMatchObject({ from: "claude/opus", to: "codex/mini" });
    });

    it("offers it on a Codex plan's card and builds in a turn of its own", async () => {
      const t = await chat("deep work", { afterPlan: "ask", builder: "different" });
      t.d.emit({ type: "permission_requested", request: plan(CODEX_PLAN) });
      t.d.emit({ type: "turn_completed", turnId: "d-first" });
      await until(() => Boolean(card(t)) && t.turnState("first").includes("completed"));
      expect(card(t)!.request.actions.map(({ label }) => label)).toEqual(["Dismiss", "Implement", "Implement on Sonnet"]);
      await answer(t, "auto-router-build");
      await until(() => t.created[1]?.sent.length === 1);
      expect(t.created[1]!.config.provider).toBe("claude/sonnet");
      const build = started(t).turnId;
      expect(build).not.toBe("first");
      t.created[1]!.emit({ type: "turn_started", turnId: "b" });
      t.created[1]!.emit({ type: "turn_completed", turnId: "b" });
      await until(() => t.turnState(build).includes("completed"));
    });

    it("leaves Plan mode for a builder, as an approval does", async () => {
      const t = await setup({ values: valuesOf({ afterPlan: "auto", builder: "different" }), snapshot: () => MODELS, modern: true });
      await t.open(undefined, { mode: "plan" });
      await t.prompt("first", "deep work");
      await until(() => t.created[0]?.sent.length === 1);
      const d = t.created[0]!;
      d.emit({ type: "turn_started", turnId: "d-first" });
      d.emit({ type: "permission_requested", request: plan(CODEX_PLAN) });
      d.emit({ type: "turn_completed", turnId: "d-first" });
      await answer(t as never, "implement");
      await until(() => t.created[1]?.sent.length === 1);
      expect(t.created[1]!.config.modeId).toBe("acceptEdits");
    });

    it.each([
      ["no other maker's model is in the build tier", { buildTierId: "complex" }, undefined],
      ["none of them starts", {}, async (agent: FakeAgent) => { if (agent.id !== "d1") throw new Error("no login"); }],
    ])("lets the plan's own provider build, and says so, when %s", async (_name, extra, create) => {
      const t = await setup({ values: valuesOf({ afterPlan: "auto", builder: "different", ...extra }), snapshot: () => MODELS, modern: true, ...(create ? { create } : {}) });
      await t.open();
      await t.prompt("first", "plan it");
      await until(() => t.created[0]?.sent.length === 1);
      const d = t.created[0]!;
      d.emit({ type: "turn_started", turnId: "d-first" });
      d.emit({ type: "permission_requested", request: plan(CLAUDE_PLAN) });
      await answer(t as never, "implement");
      await until(() => d.answers.length === 1);
      expect(d.archived).toBe(false);
      expect(t.notes().join("\n")).toMatch(/so claude builds this plan\./);
      expect(saved(t as never).binding.delegateId).toBe(d.id);
    });

    it("starts nothing when stopped while the builder starts", async () => {
      const held = gate();
      const t = await setup({ values: valuesOf({ afterPlan: "auto", builder: "different" }), snapshot: () => MODELS, modern: true, create: async (agent) => { if (agent.id !== "d1") await held.promise; } });
      await t.open();
      await t.prompt("first", "plan it");
      await until(() => t.created[0]?.sent.length === 1);
      const d = t.created[0]!;
      d.emit({ type: "turn_started", turnId: "d-first" });
      d.emit({ type: "permission_requested", request: plan(CLAUDE_PLAN) });
      await answer(t as never, "implement");
      await until(() => t.created.length === 2);
      await t.send({ type: "session.interrupt", requestId: "stop", sessionId: "s1" });
      held.release();
      await until(() => t.created[1]!.archived);
      expect(t.created[1]!.sent).toEqual([]);
      expect(d.answers).toEqual([]);
      expect(saved(t as never).binding.delegateId).toBe(d.id);
    });
  });

  describe("reviews by another maker", () => {
    const FOUND = '{"findings":[{"severity":"high","file":"new.txt","line":1,"problem":"It is wrong.","why":"Always."}]}';
    function workspace() {
      const dir = mkdtempSync(join(tmpdir(), "auto-router-review-"));
      const git = (...args: string[]) => execFileSync("git", ["-c", "user.name=T", "-c", "user.email=t@example.invalid", ...args], { cwd: dir });
      git("init", "-q", "-b", "main");
      writeFileSync(join(dir, "old.txt"), "old\n");
      git("add", "-A");
      git("commit", "-qm", "first");
      return dir;
    }
    async function reviewed(extra: object = {}, { reply = FOUND, prepare, cwd = workspace(), usage, models = MODELS }: { reply?: string; prepare?: (agent: FakeAgent) => void; cwd?: string; usage?: UsageInfo[]; models?: unknown[] } = {}) {
      const reviewsDir = mkdtempSync(join(tmpdir(), "auto-router-reviews-"));
      const seen: string[][] = [];
      const opened: object[] = [];
      const settings = valuesOf({ reviewTierId: "deep", ...extra });
      const t: Kit = await setup({
        values: settings, snapshot: () => models, modern: true, reviewsDir, ...(usage ? { usage } : {}),
        reviewer: (agent) => {
          agent.reply = reply;
          seen.push(readdirSync(String(agent.config.cwd)).sort());
          prepare?.(agent);
          opened.push(...[...t.workspaces.values()].map(({ source, background }) => ({ projectId: source.projectId, background })));
        },
      });
      await t.open(undefined, { cwd });
      await t.prompt("first", "plan it");
      await until(() => t.created[0]?.sent.length === 1 && Boolean(saved(t)?.binding));
      const d = t.created[0]!;
      d.emit({ type: "turn_started", turnId: "d-first" });
      const write = (name: string, text = "new\n") => writeFileSync(join(cwd, name), text);
      /** Approves a plan, which the same session then builds. */
      const build = async (change = () => write("new.txt")) => {
        d.emit({ type: "permission_requested", request: { ...CLAUDE_PLAN, input: { plan: "1. Add the filter" } } });
        await answer(t, "implement");
        await until(() => d.answers.length === 1);
        d.emit({ type: "permission_resolved", requestId: "p1", resolution: { behavior: "allow" } });
        change();
        d.emit({ type: "turn_completed", turnId: "d-first" });
      };
      const said = () => t.events.flatMap((event) => (event.type === "timeline.item" && event.item.type === "assistant_message" ? [event.item.text] : [])).join("\n");
      const own = () => t.events.filter((event) => event.type === "session.permission" && event.request.id.startsWith("card-")).at(-1) as { request: { id: string; title: string; description: string; actions: Array<{ id: string }> } } | undefined;
      const choose = (id: string) => t.send({ type: "session.permission", sessionId: "s1", permissionId: own()!.request.id, response: { behavior: id === "dismiss" ? "deny" : "allow", selectedActionId: id } });
      const reviews = () => t.recorded.filter((event) => event.type === "review");
      return { ...t, d, settings, cwd, reviewsDir, seen, opened, write, build, said, own, choose, reviews };
    }

    /** A turn that runs `ms` and edits files with its tools, without a plan. */
    async function long(t: Awaited<ReturnType<typeof reviewed>>, { ms = 11 * 60_000, files = 5, dir = t.cwd } = {}) {
      for (let index = 0; index < files; index++) {
        t.write(`edit${index}.txt`);
        t.d.emit({ type: "timeline", turnId: "d-first", item: { type: "tool_call", callId: `c${index}`, name: "Edit", status: "completed", error: null, detail: { type: "edit", filePath: join(dir, `edit${index}.txt`) } } });
      }
      later(ms);
      t.d.emit({ type: "turn_completed", turnId: "d-first" });
      await until(() => t.turnState("first").includes("completed"));
    }

    it.each([true, false])("excludes delayed edits from an older turn (before start = %s)", async (beforeStart) => {
      const t = await reviewed({ review: "ask" });
      for (let index = 0; index < 5; index++) t.write("old" + index + ".txt");
      t.d.emit({ type: "turn_completed", turnId: "d-first" });
      await t.prompt("second", "Read only, explain the project");
      await until(() => t.d.sent.length === 2);
      t.d.emit({ type: "turn_started", turnId: "d-second" });
      if (beforeStart) {
        t.d.emit({ type: "turn_completed", turnId: "d-second" });
        await t.prompt("third", "Read only, explain again");
        await until(() => t.d.sent.length === 3);
      }
      const scan = vi.spyOn(changes, "pendingChanges");
      for (let index = 0; index < 5; index++) {
        t.d.emit({
          type: "timeline",
          turnId: "d-first",
          item: {
            type: "tool_call",
            callId: "late" + index,
            name: "Edit",
            status: "completed",
            error: null,
            detail: { type: "edit", filePath: join(t.cwd, "old" + index + ".txt") },
          },
        });
      }
      if (beforeStart) t.d.emit({ type: "turn_started", turnId: "d-third" });
      later(11 * 60_000);
      t.d.emit({ type: "turn_completed", turnId: beforeStart ? "d-third" : "d-second" });
      await until(() => t.turnState(beforeStart ? "third" : "second").includes("completed"));
      await new Promise((done) => setTimeout(done, 50));
      expect(scan).not.toHaveBeenCalled();
      expect(t.own()).toBeUndefined();
    });

    it("reviews the offered snapshot and request even when the next message arrives", async () => {
      let reviewedText = "";
      const t = await reviewed({ review: "ask" }, {
        prepare: (agent) => { reviewedText = readFileSync(join(String(agent.config.cwd), "edit0.txt"), "utf8"); },
      });
      await long(t);
      await until(() => Boolean(t.own()));
      t.write("edit0.txt", "unrelated change");
      await t.choose("review");
      await t.prompt("next", "Unrelated private next request");
      await until(() => Boolean(t.reviewers[0]?.asked[0]));
      const prompt = t.reviewers[0]!.asked[0]!;
      expect(reviewedText).toBe("new\n");
      expect(prompt).toContain("plan it");
      expect(prompt).not.toContain("Unrelated private next request");
    });

    it("skips the review instead of switching recipients when the approved quota fills", async () => {
      const usage: UsageInfo[] = [];
      const tiers = base.tiers.map((t) =>
        t.id !== "deep" ? t : { ...t, entries: [...t.entries, { id: "g2", provider: "antigravity", model: "gemini-4-neon" }] },
      );
      const t = await reviewed({ review: "ask", tiers }, { usage });
      usage.push({ providerId: "codex", windows: [{ id: "w", label: "Weekly", usedPct: 99 }] });
      await long(t);
      await until(() => Boolean(t.own()));
      expect(t.own()!.request.description).toContain("go to codex/gpt");
      await t.choose("review");
      await until(() => t.notes().some((note) => note.startsWith("No review")));
      expect(t.reviewers).toEqual([]);
      expect(t.reviews()).toMatchObject([{ outcome: "skipped" }]);
    });

    it("withdraws a pending offer if a later turn has already finished", async () => {
      const t = await reviewed({ review: "ask" });
      const held = gate();
      const scan = changes.pendingChanges;
      const pending = vi.spyOn(changes, "pendingChanges").mockImplementationOnce(async (repository) => {
        await held.promise;
        return scan(repository);
      });
      await long(t);
      await until(() => pending.mock.calls.length === 1);
      await t.prompt("next", "A different request");
      await until(() => t.d.sent.length === 2);
      t.d.emit({ type: "turn_started", turnId: "next" });
      t.d.emit({ type: "turn_completed", turnId: "next" });
      held.release();
      await until(() => readdirSync(t.reviewsDir).length === 0 || Boolean(t.own()));
      expect(t.own()).toBeUndefined();
      expect(readdirSync(t.reviewsDir)).toEqual([]);
    });

    const SECOND = base.tiers.map((tier) => (tier.id === "deep" ? { ...tier, entries: [...tier.entries, { id: "g2", provider: "antigravity", model: "gemini-4-neon" }] } : tier));

    it("does not offer a build's review, with a later turn's edits in it, once that turn has finished", async () => {
      const t = await reviewed({ review: "ask" });
      const held = gate();
      const compare = changes.changesBetween;
      const comparing = vi.spyOn(changes, "changesBetween").mockImplementationOnce(async (...input) => {
        await held.promise;
        return compare(...input);
      });
      await t.build();
      await until(() => comparing.mock.calls.length === 1);
      await t.prompt("next", "A different request");
      await until(() => t.d.sent.length === 2);
      t.d.emit({ type: "turn_started", turnId: "next" });
      t.d.emit({ type: "turn_completed", turnId: "next" });
      held.release();
      await new Promise((done) => setTimeout(done, 150));
      expect(t.own()).toBeUndefined();
    });

    it.each(["turn", "build"])("offers only a reviewer that has a Plan mode (%s)", async (kind) => {
      const models = MODELS.map((provider) => (provider.provider === "antigravity" ? { ...provider, modes: [{ id: "default" }] } : provider));
      const tiers = SECOND.map((tier) => (tier.id === "deep" ? { ...tier, pick: "order", entries: [...tier.entries].reverse() } : tier));
      const t = await reviewed({ review: "ask", tiers }, { models });
      await (kind === "turn" ? long(t) : t.build());
      await until(() => Boolean(t.own()));
      expect(t.own()!.request.description).toContain("go to codex/gpt");
      await t.choose("review");
      await until(() => t.reviews().length === 1);
      expect(t.reviews()).toMatchObject([{ model: "codex/gpt", outcome: "findings" }]);
    });

    it.each([
      ["turn", "quota"], ["build", "quota"], ["turn", "off"], ["build", "off"],
    ])("checks again that the reviewer may still review when a %s card is answered (%s)", async (kind, change) => {
      const usage: UsageInfo[] = [];
      const t = await reviewed({ review: "ask", tiers: SECOND }, { usage });
      await (kind === "turn" ? long(t) : t.build());
      await until(() => Boolean(t.own()));
      if (change === "off") t.settings.review = "off";
      else usage.push({ providerId: "codex", windows: [{ id: "w", label: "Weekly", usedPct: 99 }] });
      later(60_000);
      await t.choose("review");
      await until(() => t.notes().some((note) => note.startsWith("No review")));
      expect(t.reviewers).toEqual([]);
      expect(t.reviews()).toMatchObject([{ outcome: "skipped" }]);
    });

    it("does not pass an approved review on to another model when the approved one runs out", async () => {
      const t = await reviewed({ review: "ask", tiers: SECOND }, { prepare: (agent) => void (agent.runResult = { status: "error", error: "You've hit your usage limit" }) });
      await long(t);
      await until(() => Boolean(t.own()));
      await t.choose("review");
      await until(() => t.notes().some((note) => /No review|The review/.test(note)));
      expect(t.reviewers).toHaveLength(1);
    });

    it("offers a review when a reconnect hid the start of the turn", async () => {
      const t = await reviewed({ review: "ask" });
      t.d.emit({ type: "turn_completed", turnId: "d-first" });
      await t.prompt("two", "edit lots");
      await until(() => t.d.sent.length === 2);
      await new Promise((done) => setTimeout(done, 5));
      t.d.activeTurn = { turnId: "d-two" };
      t.d.emit({ type: "subscription_restored" });
      await new Promise((done) => setTimeout(done, 5));
      for (let index = 0; index < 5; index++) {
        t.write(`edit${index}.txt`);
        t.d.emit({ type: "timeline", turnId: "d-two", item: { type: "tool_call", callId: `e${index}`, name: "Edit", status: "completed", error: null, detail: { type: "edit", filePath: join(t.cwd, `edit${index}.txt`) } } });
      }
      later(11 * 60_000);
      t.d.emit({ type: "turn_completed", turnId: "d-two" });
      await until(() => Boolean(t.own()));
    });

    it.each(["close", "disconnect", "message"])("drops an offer's snapshot when it is withdrawn (%s)", async (how) => {
      const t = await reviewed({ review: "ask" });
      await long(t);
      await until(() => Boolean(t.own()));
      expect(readdirSync(t.reviewsDir)).toHaveLength(1);
      if (how === "close") await t.send({ type: "session.close", requestId: "bye", sessionId: "s1" });
      else if (how === "disconnect") await t.connection.close();
      else await t.prompt("next", "go on");
      await until(() => readdirSync(t.reviewsDir).length === 0);
    });

    it.each(["ask", "auto"])("offers a review after a long turn that edited many files, and starts it only when asked (%s)", async (review) => {
      const t = await reviewed({ review });
      await long(t);
      await until(() => Boolean(t.own()));
      expect(t.own()!.request.description).toContain("5 files changed");
      expect(t.reviewers).toEqual([]);
      await t.choose("review");
      await until(() => t.said().includes("It is wrong."));
      expect(t.reviews()).toEqual([expect.objectContaining({ trigger: "turn", outcome: "findings", files: 5 })]);
    });

    it("does not offer one again in a chat where the user skipped it", async () => {
      const t = await reviewed({ review: "ask" });
      await long(t);
      await until(() => Boolean(t.own()));
      await t.choose("dismiss");
      await until(() => saved(t).reviewDeclined === true && readdirSync(t.reviewsDir).length === 0);
      expect(t.reviewers).toEqual([]);
    });

    it.each([
      ["reviews are off", { review: "off" }, {}],
      ["the turn was short", { review: "ask" }, { ms: 60_000 }],
      ["few files were edited", { review: "ask" }, { files: 4 }],
      ["the files are outside the workspace", { review: "ask" }, { dir: "/tmp/elsewhere" }],
    ])("offers nothing after a turn when %s", async (_, settings, turn) => {
      const t = await reviewed(settings);
      await long(t, turn);
      await new Promise((done) => setTimeout(done, 150));
      expect(t.own()).toBeUndefined();
      expect(t.reviews()).toEqual([]);
    });

    it("reviews a build in a copy, shows the findings and sends them to the builder when asked", async () => {
      const t = await reviewed({ review: "auto" }, { prepare: (agent) => writeFileSync(join(String(agent.config.cwd), "old.txt"), "the reviewer's edit") });
      t.write("mine.txt", "there before\n");
      await t.build();
      await until(() => t.said().includes("It is wrong."));
      const [reviewer] = t.reviewers;
      expect(reviewer!.config).toMatchObject({ provider: "codex/gpt", parent: "auto-1", toolPolicy: { preapproved: [], unmatched: "deny" } });
      expect(String(reviewer!.config.cwd).startsWith(t.reviewsDir)).toBe(true);
      expect(t.seen).toEqual([["mine.txt", "new.txt", "old.txt"]]);
      expect(readFileSync(join(t.cwd, "old.txt"), "utf8")).toBe("old\n");
      expect(reviewer!.asked[0]).toContain("1. Add the filter");
      expect(reviewer!.asked[0]).toContain("<changed_files>\nnew.txt\n</changed_files>");
      expect(reviewer!.asked[0]).not.toContain("there before");
      expect(reviewer!.archived).toBe(true);
      expect(t.opened).toEqual([{ projectId: "project", background: true }]);
      expect(t.workspaces.size).toBe(0);
      expect(existsSync(String(reviewer!.config.cwd))).toBe(false);
      expect(t.said()).toMatch(/Review by .* \(OpenAI\):\*\* 1 finding\./);
      expect(t.reviews()).toEqual([expect.objectContaining({ trigger: "build", maker: "OpenAI", outcome: "findings", findings: 1, files: 1 })]);
      expect(JSON.stringify(t.recorded)).not.toContain("wrong");

      await t.choose("send");
      await until(() => t.d.sent.length === 2);
      expect(t.d.sent[1]!.text).toContain("It is wrong.");
      expect(t.recorded.at(-1)).toMatchObject({ type: "review-answer", maker: "OpenAI", choice: "sent" });
      // The fixes are not a build, so no second review follows.
      t.d.emit({ type: "turn_started", turnId: "fix" });
      t.d.emit({ type: "turn_completed", turnId: "fix" });
      await new Promise((done) => setTimeout(done, 100));
      expect(t.reviewers).toHaveLength(1);
    });

    it("asks first when set to, and does nothing when skipped", async () => {
      const t = await reviewed({ review: "ask" });
      await t.build();
      await until(() => Boolean(t.own()));
      expect(t.own()!.request.description).toContain("1 file changed. The changes, your request and the plan go to codex/gpt");
      expect(t.reviewers).toEqual([]);
      await t.choose("dismiss");
      await new Promise((done) => setTimeout(done, 20));
      expect(t.reviewers).toEqual([]);
      // The build can still be reviewed later.
      await t.command("later", "cross-review", "races");
      await until(() => t.said().includes("It is wrong."));
      expect(t.reviewers[0]!.asked[0]).toContain("races");
      expect(t.reviewers[0]!.asked[0]).toContain("1. Add the filter");
      expect(t.turnState("later")).toEqual(["started", "completed"]);
    });

    it("starts the review from the card, and withdraws the card for a message", async () => {
      const t = await reviewed({ review: "ask" }, { reply: '{"findings":[]}' });
      await t.build();
      await until(() => Boolean(t.own()));
      const { id } = t.own()!.request;
      await t.choose("review");
      await until(() => t.said().includes("no problems found"));
      expect(t.own()!.request.id).toBe(id);
      const other = await reviewed({ review: "ask" });
      await other.build();
      await until(() => Boolean(other.own()));
      await other.prompt("next", "go on");
      expect(other.events).toContainEqual({ type: "session.permission_resolved", sessionId: "s1", permissionId: other.own()!.request.id });
      await until(() => other.d.sent.length === 2);
      expect(other.reviewers).toEqual([]);
    });

    it("reviews uncommitted changes on request, without a build and with reviews off", async () => {
      const t = await reviewed();
      t.d.emit({ type: "turn_completed", turnId: "d-first" });
      t.write("new.txt");
      await t.command("ask", "cross-review");
      await until(() => t.said().includes("It is wrong."));
      expect(t.notes().join("\n")).toContain("to review the uncommitted changes (1 file)");
      expect(t.d.sent).toHaveLength(1);
      await until(() => readdirSync(t.reviewsDir).length === 0);
    });

    it("keeps the result until a running turn ends", async () => {
      const held = gate();
      const t = await reviewed({ review: "auto" }, { prepare: (agent) => void (agent.runGate = held.promise) });
      await t.build();
      await until(() => t.reviewers[0]?.asked.length === 1);
      await t.command("again", "cross-review");
      expect(t.notes().at(-1)).toContain("already running");
      await t.prompt("next", "go on");
      await until(() => t.d.sent.length === 2);
      t.write("more.txt");
      held.release();
      await until(() => t.reviews().length === 1);
      await new Promise((done) => setTimeout(done, 100));
      expect(t.said()).not.toContain("It is wrong.");
      t.d.emit({ type: "turn_started", turnId: "n" });
      t.d.emit({ type: "turn_completed", turnId: "n" });
      await until(() => t.said().includes("It is wrong."));
      expect(t.said()).toContain("The code has changed since the review began");
    });

    it.each([
      ["nothing changed", {}, { change: () => {} }, "nothing changed since the plan was approved"],
      ["there is no repository", {}, { cwd: mkdtempSync(join(tmpdir(), "auto-router-plain-")) }, "not a Git repository"],
      ["no other maker is in the review tier", { reviewTierId: "complex" }, {}, "Complex has no model that can start from another maker than Anthropic"],
      ["the others are over their limit", {}, { usage: [{ providerId: "codex", windows: [{ id: "w", label: "Weekly", usedPct: 99 }] }] }, "over its usage limit"],
    ])("says why there is no review when %s", async (_name, extra, { change, ...options }: { change?: () => void; cwd?: string; usage?: UsageInfo[] }, reason) => {
      const t = await reviewed({ review: "auto", reviewTierId: "medium", ...extra }, options);
      await t.build(change);
      await until(() => t.notes().some((message) => message.startsWith("No review:")));
      expect(t.notes().at(-1)).toContain(reason);
      expect(t.reviewers).toEqual([]);
      expect(t.reviews()).toEqual([expect.objectContaining({ outcome: "skipped" })]);
    });

    it("says when a reviewer takes too long, and shows an answer it cannot read as it came", async () => {
      const slow = await reviewed({ review: "auto" }, { prepare: (agent) => void (agent.runResult = { status: "timeout" }) });
      await slow.build();
      await until(() => slow.notes().at(-1)!.includes("took longer than 10 min"));
      expect(slow.reviewers[0]!.archived).toBe(true);
      const prose = await reviewed({ review: "auto" }, { reply: "Looks fine to me." });
      await prose.build();
      await until(() => prose.said().includes("Looks fine to me."));
      expect(prose.reviews()).toEqual([expect.objectContaining({ outcome: "unclear" })]);
      expect(prose.own()).toBeUndefined();
    });

    it("never lets a reviewer work outside its copy", async () => {
      const t = await reviewed({ review: "auto" }, { prepare: (agent) => void (agent.config.cwd = tmpdir()) });
      await t.build();
      await until(() => t.notes().at(-1)!.startsWith("No review:"));
      expect(t.notes().at(-1)).toContain("did not run it in its copy");
      expect(t.reviewers[0]!.asked).toEqual([]);
      expect(t.reviewers[0]!.archived).toBe(true);
      expect(t.workspaces.size).toBe(0);
    });

    it("does not review a build that was stopped", async () => {
      const t = await reviewed({ review: "auto" });
      await t.build(() => {
        t.write("new.txt");
        t.d.emit({ type: "turn_canceled", turnId: "d-first" });
      });
      await new Promise((done) => setTimeout(done, 100));
      expect(t.reviewers).toEqual([]);
    });

    it("ends with the chat", async () => {
      const held = gate();
      const t = await reviewed({ review: "auto" }, { prepare: (agent) => void (agent.runGate = held.promise) });
      await t.build();
      await until(() => t.reviewers[0]?.asked.length === 1);
      await t.send({ type: "session.close", requestId: "bye", sessionId: "s1" });
      await until(() => t.reviewers[0]!.archived);
      held.release();
      await new Promise((done) => setTimeout(done, 50));
      expect(t.said()).toBe("");
    });
  });

  it("spreads chats of a balanced tier, and keeps a harder tier with the chat's provider", async () => {
    const reading = (providerId: string, usedPct: number) => ({ providerId, windows: [{ id: "weekly", label: "Weekly", usedPct, durationSeconds: 604_800, resetsAt: new Date(Date.now() + 3 * 86_400_000).toISOString() }] });
    const values = valuesOf({ tiers: [
      { id: "hard", name: "Hard", keywords: ["hard"], pick: "balance", entries: [{ id: "h1", provider: "codex", model: "gpt" }, { id: "h2", provider: "claude", model: "opus" }] },
      { ...base.tiers[2], pick: "balance" },
    ] });
    const t = await setup({ values, snapshot: () => MODELS, modern: true, usage: [reading("claude", 20), reading("codex", 10)] });
    await t.open();
    await t.prompt("first", "hello");
    await until(() => t.created[0]?.sent.length === 1);
    expect(t.created[0]!.config.provider).toBe("codex/mini");
    expect(t.notes().at(-1)).toContain("balanced: Weekly 10% used, resets in 3 days");
    const other = await setup({ values, snapshot: () => MODELS, modern: true, usage: [reading("claude", 10), reading("codex", 20)] });
    await other.open();
    await other.prompt("first", "hello");
    await until(() => other.created[0]?.sent.length === 1 && Boolean(saved(other)?.binding));
    const d = other.created[0]!;
    d.emit({ type: "turn_started", turnId: "x" });
    d.emit({ type: "turn_completed", turnId: "x" });
    await other.command("up", "reroute", "hard");
    await until(() => saved(other).binding.tierId === "hard");
    expect(saved(other).binding.target).toBe("claude/opus");
    expect(other.created).toHaveLength(1);
  });
});

describe("with no models set up", () => {
  const models = (ids: string[]) => ids.map((id) => ({ id, label: id }));
  const snapshot = () => [
    { provider: "claude", enabled: true, status: "ready", models: models(["claude-opus-5-5", "claude-sonnet-5-5", "claude-haiku-5-5"]) },
    { provider: "codex", enabled: true, status: "ready", models: models(["gpt-6-sol", "gpt-6-terra", "gpt-6-luna"]) },
  ];

  it.each([
    ["Fix the typo in the README", "claude/claude-haiku-5-5"],
    ["Add a button", "claude/claude-sonnet-5-5"],
    ["Review the sync design", "claude/claude-opus-5-5"],
  ])("routes by tier on the first provider (%s)", async (text, target) => {
    const t = await setup({ values: RoutingValuesSchema.parse({}), snapshot });
    await t.open();
    await t.prompt("task", text);
    await until(() => t.created[0]?.sent.length === 1);
    expect(t.created[0]!.config.provider).toBe(target);
    expect(t.notes().join("\n")).toContain("a suggested model, as this tier has none set up");
    expect(t.notes()).toContain("Choose where Auto sends chats in Settings → Plugins → Auto router.");
  });
});

describe("a quota that just ran out", () => {
  const error = "You've hit your usage limit";

  it("sends the next chat to another quota, whatever the readings say", async () => {
    const usage = ["codex", "claude"].map((providerId) => ({ providerId, windows: [{ id: "weekly", label: "Weekly", usedPct: 20 }] }));
    const t = await setup({ usage, values: RoutingValuesSchema.parse({ ...VALUES, resumeOnQuota: false }) });
    await t.open();
    await t.prompt("first", "Sort the imports");
    await until(() => t.created[0]?.sent.length === 1);
    expect(t.created[0]!.config.provider).toBe("codex/gpt");
    t.created[0]!.emit({ type: "turn_started", turnId: "a" });
    t.created[0]!.emit({ type: "turn_failed", turnId: "a", error });
    expect(t.turnState("first")).toEqual(["started", "failed"]);

    t.events.length = 0;
    await t.open();
    await t.prompt("second", "Sort the exports");
    await until(() => t.created[1]?.sent.length === 1);
    expect(t.created[1]!.config.provider).toBe("claude/opus");
    expect(t.notes().join("\n")).toContain("Skipped codex/gpt (ran out of quota)");
  });

  it("plans a first message again when its quota refused the classifier", async () => {
    const values = RoutingValuesSchema.parse({ ...VALUES, classifier: { mode: "model", provider: "codex", model: "gpt" } });
    const t = await setup({ values, classifierReply: error, snapshot: () => PROVIDERS.map((provider) => (provider.provider === "codex" ? { ...provider, modes: [...provider.modes, { id: "plan" }] } : provider)) });
    await t.open();
    await t.prompt("first", "Sort the imports");
    await until(() => t.created[0]?.sent.length === 1);
    expect(t.recorded.find((event) => event.type === "classify")).toMatchObject({ outcome: "failed", failure: "quota" });
    expect(t.created[0]!.config.provider).toBe("claude/opus");
  });

  const pools = RoutingValuesSchema.parse({
    defaultTierId: "medium",
    tiers: [{ id: "medium", name: "Medium", entries: [
      { id: "neon", provider: "antigravity", model: "gemini-4-neon" },
      { id: "opus", provider: "antigravity", model: "claude-opus-5-5" },
    ] }],
  });
  const inMs = (ms: number) => new Date(Date.now() + ms).toISOString();
  const refusal = "Individual quota reached. Please upgrade your subscription to increase your limits. Resets in 59m32s.";
  const minutes = (count: number) => count * 60_000;

  it.each([
    ["its reading shows it used up", 99.3, null, null, "antigravity/claude-opus-5-5"],
    ["the reset it names is Gemini's alone", 60, minutes(59.5), minutes(200), "antigravity/claude-opus-5-5"],
    ["both pools reset then", 60, minutes(59.5), minutes(59.5), null],
    ["the reset it names is the other pool's", 99.3, minutes(200), minutes(59.5), null],
    ["nothing tells which pool it was", 60, minutes(200), minutes(100), null],
  ] as const)("moves from Gemini to Claude on Antigravity only when it is Gemini's limit: %s", async (_why, usedPct, gemini, other, target) => {
    const usage = [{ providerId: "antigravity", fetchedAt: inMs(0), windows: [
      { id: "gemini-5h", label: "Gemini 5-hour", usedPct, ...(gemini ? { resetsAt: inMs(gemini) } : {}) },
      { id: "3p-5h", label: "Claude and GPT 5-hour", usedPct: 46, ...(other ? { resetsAt: inMs(other) } : {}) },
    ] }];
    const values = { ...pools, quotaThreshold: 100, resumeOnQuota: true };
    const t = await setup({ values, usage });
    await t.open();
    await t.prompt("task", "Transfer the first batch");
    await until(() => t.created[0]?.sent.length === 1);
    expect(t.created[0]!.config.provider).toBe("antigravity/gemini-4-neon");
    t.created[0]!.emit({ type: "turn_started", turnId: "agy" });
    t.created[0]!.emit({ type: "turn_failed", turnId: "agy", error: refusal });
    if (target) {
      await until(() => t.created[1]?.sent.length === 1);
      expect(t.created[1]!.config.provider).toBe(target);
    } else {
      await until(() => t.turnState("task").includes("failed"));
      expect(t.created).toHaveLength(1);
    }
  });
});

describe("a plugin reload while a model works", () => {
  const text = (value: string) => ({ type: "assistant_message", text: value });
  const tool = (callId: string, status: string) => ({ type: "tool_call", callId, name: "shell", status, detail: { type: "shell", command: "ls" }, error: null });

  /** A chat cut off after “Half”, with its first tool still running. */
  async function cut(prepare: (delegate: FakeAgent, t: Awaited<ReturnType<typeof setup>>) => void = () => undefined, options: Parameters<typeof setup>[0] = {}) {
    const t = await setup({ modern: true, ...options });
    await t.open();
    await t.prompt("task", "Write the report");
    await until(() => t.persisted()?.persistence.data.running !== undefined);
    const delegate = t.created[0]!;
    const at = () => new Date().toISOString();
    delegate.activeTurn = { turnId: "t1" };
    delegate.emit({ type: "turn_started", turnId: "t1" });
    delegate.emit({ type: "timeline", turnId: "t1", item: text("Half") }, 2);
    delegate.emit({ type: "timeline", turnId: "t1", item: tool("c1", "running") }, 3);
    const message = { type: "user_message", text: "Write the report", messageId: "task" };
    t.agents.get("auto-1")!.rows = [message, text("Half"), tool("c1", "running")].map((item) => ({ item, timestamp: at() }));
    delegate.rows = [message, text("Half"), tool("c1", "completed"), text("And the rest")].map((item, index) => ({ item, timestamp: at(), seqEnd: index + 1 }));
    const saved = await t.disconnect();
    expect(delegate.listeners.size).toBe(0);
    prepare(delegate, t);
    return { ...t, delegate, saved };
  }
  const shown = (events: ProviderEvent[]) => events.flatMap((event) => (event.type === "timeline.item" && event.item.type === "assistant_message" ? [event.item.text] : []));
  const turns = (recorded: RouteEvent[]) => recorded.flatMap((event) => (event.type === "turn" ? [event.outcome] : []));
  const resumed = (events: ProviderEvent[]) => events.flatMap((event) => (event.type === "session.turn" && event.turnId.startsWith("resumed-") ? [event.state] : []));

  it("shows what was missed and follows the model to its end", async () => {
    const t = await cut();
    await t.reconnect(t.saved);
    await until(() => resumed(t.events).length === 1);
    expect(shown(t.events)).toEqual(["And the rest"]);
    // The tool's row goes on under the ID it had.
    expect(t.events.find((event) => event.type === "timeline.item" && event.item.type === "tool_call")).toMatchObject({ item: { id: `delegate:${t.delegate.id}:task:tool:c1`, status: "completed" } });
    t.delegate.emit({ type: "timeline", turnId: "t1", item: text("Done") }, 5);
    t.delegate.emit({ type: "turn_completed", turnId: "t1" });
    expect(shown(t.events)).toEqual(["And the rest", "Done"]);
    expect(resumed(t.events)).toEqual(["started", "completed"]);
    await until(() => turns(t.recorded).length === 1);
    expect(t.recorded.filter((event) => event.type === "turn")).toEqual([expect.objectContaining({ outcome: "completed", tier: "Medium", model: "codex/gpt" })]);
    expect(t.persisted()?.persistence.data.running).toBeUndefined();
    expect(t.delegate.cancels + t.delegate.reloads).toBe(0);
  });

  it("shows nothing twice when events come while it looks", async () => {
    const hold = gate();
    const t = await cut((delegate) => (delegate.refetchGate = hold.promise));
    await t.reconnect(t.saved);
    await until(() => t.delegate.listeners.size === 1);
    t.delegate.emit({ type: "timeline", turnId: "t1", item: text("And the rest") }, 4);
    t.delegate.emit({ type: "timeline", turnId: "t1", item: text("Newer") }, 5);
    hold.release();
    await until(() => shown(t.events).length === 2);
    expect(shown(t.events)).toEqual(["And the rest", "Newer"]);
  });

  it("stops the model again", async () => {
    const t = await cut();
    await t.reconnect(t.saved);
    await until(() => resumed(t.events).length === 1);
    await t.send({ type: "session.interrupt", requestId: "stop", sessionId: "s1" });
    await until(() => resumed(t.events).length === 2);
    expect(t.delegate.cancels).toBe(1);
    await until(() => turns(t.recorded).length === 1);
    expect(turns(t.recorded)).toEqual(["stopped"]);
  });

  it("asks again what the model waits for", async () => {
    const t = await cut((delegate) => (delegate.pendingPermissions = [{ id: "p1", provider: "codex", name: "shell", kind: "tool", title: "Run ls" }]));
    await t.reconnect(t.saved);
    await until(() => t.events.some((event) => event.type === "session.permission"));
    await t.send({ type: "session.permission", sessionId: "s1", permissionId: "p1", response: { behavior: "allow" } });
    await until(() => t.delegate.answers.length === 1);
    expect(t.delegate.answers).toEqual([{ requestId: "p1", response: { behavior: "allow" } }]);
  });

  it("logs a turn that ended meanwhile, with the time the model took", async () => {
    const t = await cut((delegate) => (delegate.activeTurn = null));
    later(60 * 60_000);
    await t.reconnect(t.saved);
    await until(() => turns(t.recorded).length === 1);
    expect(resumed(t.events)).toEqual(["started", "completed"]);
    expect(shown(t.events)).toEqual(["And the rest"]);
    const [turn] = t.recorded.filter((event) => event.type === "turn");
    expect(turn).toMatchObject({ outcome: "completed" });
    expect((turn as { ms: number }).ms).toBeLessThan(60_000);
  });

  it("continues on another model when the quota ran out meanwhile", async () => {
    const usage = ["codex", "claude"].map((providerId) => ({ providerId, windows: [{ id: "weekly", label: "Weekly", usedPct: 20 }] }));
    const t = await cut((delegate) => Object.assign(delegate, { activeTurn: null, lastError: "You've hit your usage limit" }), { usage, values: RoutingValuesSchema.parse({ ...VALUES, resumeOnQuota: true }) });
    await t.reconnect(t.saved);
    await until(() => t.created[1]?.sent.length === 1);
    expect(t.created[1]!.config.provider).toBe("claude/opus");
    expect(JSON.stringify(t.created[1]!.sent[0]!.options)).toContain("Interrupted request (context): Write the report");
  });

  it("adds a message sent right after the reload to the work that goes on", async () => {
    const t = await cut();
    await t.reconnect(t.saved, () => t.prompt("next", "Add a summary"));
    await until(() => t.delegate.sent.length === 2);
    expect(t.delegate.sent[1]).toMatchObject({ text: "Add a summary", options: { messageId: "next", activeTurnBehavior: "steer" } });
    await until(() => t.notes().some((note) => note.includes("joined that work")));
    expect(shown(t.events)).toEqual(["And the rest"]);
    t.delegate.emit({ type: "turn_completed", turnId: "t1" });
    expect(t.turnState("next")).toEqual(["started", "completed"]);
    expect(resumed(t.events)).toEqual([]);
    await until(() => turns(t.recorded).length === 1);
    expect(t.created).toHaveLength(1);
  });

  it("sends the message by itself when the model cannot take it mid-turn", async () => {
    const t = await cut((delegate) => (delegate.sendError = new Error("no steering")));
    await t.reconnect(t.saved, () => t.prompt("next", "Add a summary"));
    await until(() => t.turnState("next").includes("failed"));
    expect(turns(t.recorded)).toContain("interrupted");
    expect(t.delegate.listeners.size).toBe(1);
  });

  it("keeps following when the message is a command that has to wait", async () => {
    const t = await cut();
    await t.reconnect(t.saved, () => t.command("next", "cross-review"));
    await until(() => resumed(t.events).length === 1);
    expect(t.turnState("next")).toEqual(["started", "failed"]);
    t.delegate.emit({ type: "turn_completed", turnId: "t1" });
    expect(resumed(t.events)).toEqual(["started", "completed"]);
  });

  it("says that the work was cut off when Paseo itself stopped", async () => {
    const t = await cut((delegate) => Object.assign(delegate, { activeTurn: null, status: "closed" }));
    await t.reconnect(t.saved);
    await until(() => t.notes().length > 0);
    expect(t.notes().join()).toContain("may be unfinished");
    expect(shown(t.events)).toEqual(["And the rest"]);
    await until(() => turns(t.recorded).length === 1);
    expect(turns(t.recorded)).toEqual(["interrupted"]);
    expect(resumed(t.events)).toEqual([]);
    expect(t.persisted()?.persistence.data.running).toBeUndefined();
  });

  it("goes on with the same model when Paseo stopped before it saved the chat's first turn", async () => {
    const unfinished = new Unfinished(join(mkdtempSync(join(tmpdir(), "auto-unfinished-")), "unfinished.json"));
    const t = await cut((delegate) => Object.assign(delegate, { activeTurn: null, status: "closed" }), { unfinished });
    await t.reconnect({ key: t.saved.key });
    await until(() => turns(t.recorded).length === 1);
    expect(unfinished.get("auto-1")).toBeUndefined();
    await t.prompt("next", "Go on");
    await until(() => t.delegate.sent.length === 2);
    expect(t.created).toHaveLength(1);
    // Another chat's state under the same agent, as after a rewind, is not taken over.
    unfinished.save("auto-1", t.saved);
    await t.reconnect({ key: "other" });
    await t.prompt("new", "Something else");
    await until(() => t.created.length === 2);
  });

  it("logs a turn cut off before any model had the message, and stops a model that is just taking it", async () => {
    const hold = gate();
    const t = await setup({ modern: true, create: async (agent) => void (agent.sendGate = hold.promise) });
    await t.open();
    await t.prompt("task", "Write the report");
    await until(() => t.created[0]?.listeners.size === 1);
    await t.disconnect();
    hold.release();
    await until(() => t.created[0]!.cancels === 1);
    expect(turns(t.recorded)).toEqual(["interrupted"]);
  });

  it("logs a turn that closing the chat cut off once, and says so when it opens again", async () => {
    const t = await cut();
    await t.reconnect(t.saved);
    await until(() => resumed(t.events).length === 1);
    await t.send({ type: "session.close", requestId: "close", sessionId: "s1" });
    await until(() => turns(t.recorded).length === 1);
    const saved = JSON.parse(JSON.stringify(t.persisted()!.persistence.data));
    await t.reconnect(saved);
    await until(() => t.notes().some((note) => note.includes("This chat was closed while")));
    expect(turns(t.recorded)).toEqual(["interrupted"]);
  });

  it("offers a plan that waited for an answer again", async () => {
    const t = await setup({ modern: true });
    await t.open();
    await t.prompt("task", "Write the report");
    await until(() => t.created[0]?.sent.length === 1);
    const delegate = t.created[0]!;
    const plan = { id: "plan-1", provider: "codex", name: "plan", kind: "plan", title: "Plan", input: { plan: "1. Write" }, actions: [{ id: "implement", label: "Implement", behavior: "allow" }] };
    delegate.emit({ type: "turn_started", turnId: "t1" });
    delegate.emit({ type: "permission_requested", request: plan });
    delegate.emit({ type: "turn_completed", turnId: "t1" });
    await until(() => t.persisted()?.persistence.data.running?.plan === true);
    delegate.pendingPermissions = [plan];
    await t.reconnect(await t.disconnect());
    await until(() => resumed(t.events).length === 2);
    await t.send({ type: "session.permission", sessionId: "s1", permissionId: "plan-1", response: { behavior: "allow", selectedActionId: "implement" } });
    await until(() => delegate.answers.length === 1);
    expect(t.events.some((event) => event.type === "session.turn" && event.turnId.startsWith("build-") && event.state === "started")).toBe(true);
    expect(turns(t.recorded)).toEqual(["completed"]);
  });
});

const pause = (ms = 20) => new Promise((done) => setTimeout(done, ms));
const fits = (id: string, provider: string, model: string, extra = {}) => ({ id, provider, model, ...extra });
const room = (provider: string, usedPct: number) => ({ providerId: provider, fetchedAt: new Date().toISOString(), windows: [{ id: "five_hour", label: "5-hour", usedPct }] }) as unknown as UsageInfo;
const MANY = [
  { provider: "claude", label: "Claude", status: "ready", enabled: true, modes: [{ id: "default" }, { id: "plan" }], defaultModeId: "default", models: [{ id: "opus", isDefault: true }, { id: "sonnet" }] },
  ...["codex", "gemini"].map((provider) => ({ provider, label: provider, status: "ready", enabled: true, modes: [{ id: "auto" }], defaultModeId: "auto", models: [{ id: "m", isDefault: true }] })),
];
const said = (events: ProviderEvent[]) => events.flatMap((event) => (event.type === "timeline.item" && event.item.type === "assistant_message" ? [event.item.text] : []));
const cards = (events: ProviderEvent[]) => events.flatMap((event) => (event.type === "session.permission" ? [event.request] : []));
const ownTurns = (events: ProviderEvent[]) => events.flatMap((event) => (event.type === "session.turn" && event.turnId.startsWith("own-") ? [event.state] : []));
const IMAGE = { type: "image", data: "AAAA", mimeType: "image/png" };
const withImage = (text: string) => ({ input: { type: "message", content: [{ type: "text", text }, IMAGE] } });
const row = (id: string, text: string) => ({ item: { type: "user_message", text, clientMessageId: id }, timestamp: new Date().toISOString() });

describe("work a model begins by itself", () => {
  async function idle() {
    const t = await setup();
    await t.open();
    await t.prompt("m1", "hello there");
    await until(() => t.created[0]?.sent.length === 1);
    const model = t.created[0]!;
    model.emit({ type: "turn_started", turnId: "x" });
    model.emit({ type: "turn_completed", turnId: "x" });
    await until(() => t.turnState("m1").includes("completed"));
    return { ...t, model };
  }
  const wake = (model: FakeAgent, turnId = "wake") => {
    model.emit({ type: "turn_started", turnId });
    model.emit({ type: "timeline", turnId, item: { type: "assistant_message", text: "The tests are done." } });
  };

  it("shows it in a turn of its own", async () => {
    const t = await idle();
    wake(t.model);
    expect(ownTurns(t.events)).toEqual(["started"]);
    expect(said(t.events)).toEqual(["The tests are done."]);
    t.model.emit({ type: "turn_completed", turnId: "wake" });
    expect(ownTurns(t.events)).toEqual(["started", "completed"]);
    wake(t.model, "again");
    expect(ownTurns(t.events)).toHaveLength(3);
  });

  it("can be stopped, and shows nothing of it after that", async () => {
    const t = await idle();
    wake(t.model);
    await t.send({ type: "session.interrupt", requestId: "stop", sessionId: "s1" });
    await until(() => ownTurns(t.events).includes("canceled"));
    wake(t.model);
    expect(ownTurns(t.events)).toEqual(["started", "canceled"]);
    expect(said(t.events)).toHaveLength(1);
  });

  it("passes on its questions, inside a turn and outside one", async () => {
    const t = await idle();
    const ask = (id: string) => t.model.emit({ type: "permission_requested", request: { id, provider: "fake", name: "Edit", kind: "tool", title: "Edit orders.ts?" } });
    ask("outside");
    wake(t.model);
    ask("inside");
    expect(cards(t.events).map(({ id }) => id)).toEqual(["outside", "inside"]);
    for (const permissionId of ["outside", "inside"]) await t.send({ type: "session.permission", sessionId: "s1", permissionId, response: { behavior: "allow" } });
    await until(() => t.model.answers.length === 2);
    await t.send({ type: "session.can_stop_runtime", requestId: "q", sessionId: "s1" });
    await until(() => t.events.some((event) => event.type === "session.can_stop_runtime"));
    expect(t.events.find((event) => event.type === "session.can_stop_runtime")).toMatchObject({ canStop: false });
  });

  it("lets the next message join it", async () => {
    const t = await idle();
    wake(t.model);
    await t.prompt("m2", "Fix them", { delivery: "steer" });
    await until(() => t.model.sent.length === 2);
    expect(t.model.sent[1]!.options).toMatchObject({ activeTurnBehavior: "steer" });
  });

  it("leaves out what someone asks for in the model's own chat", async () => {
    const t = await idle();
    t.model.emit({ type: "timeline", item: { type: "user_message", text: "Just between us" } });
    wake(t.model, "theirs");
    t.model.emit({ type: "turn_completed", turnId: "theirs" });
    expect(ownTurns(t.events)).toEqual([]);
    expect(said(t.events)).toEqual([]);
    wake(t.model);
    expect(ownTurns(t.events)).toEqual(["started"]);
  });

  it("shows what it did while the chat was closed", async () => {
    const t = await idle();
    const saved = await t.disconnect();
    saved.lastActivityAt = Date.now() - 60_000;
    t.agents.get("auto-1")!.rows = [row("m1", "hello there")];
    t.model.rows = [{ item: { type: "assistant_message", text: "The tests are done." }, timestamp: new Date().toISOString() }];
    await t.reconnect(saved);
    await until(() => said(t.events).length > 0);
    expect(said(t.events)).toEqual(["The tests are done."]);
    expect(t.notes().join()).toContain("went on by itself");
  });
});

describe("a mid-turn message that begins a new turn", () => {
  const steerInto = async (before: (model: FakeAgent, release: () => void) => void | Promise<void>, error?: Error) => {
    const t = await setup();
    await t.open();
    await t.prompt("m1", "hello there");
    await until(() => t.created[0]?.sent.length === 1);
    const model = t.created[0]!;
    model.emit({ type: "turn_started", turnId: "x" });
    const held = gate();
    model.sendGate = held.promise;
    if (error) model.sendError = error;
    await t.prompt("m2", "Also add an index", { delivery: "steer" });
    await before(model, held.release);
    held.release();
    await pause();
    return { ...t, model };
  };
  const answer = (model: FakeAgent) => {
    model.emit({ type: "timeline", turnId: "y", item: { type: "assistant_message", text: "Index added." } });
    model.emit({ type: "turn_completed", turnId: "y" });
  };

  it("goes on with the turn when the provider replaces its own", async () => {
    const t = await steerInto((model) => {
      model.emit({ type: "turn_canceled", turnId: "x" });
      model.emit({ type: "turn_started", turnId: "y" });
    });
    expect(t.turnState("m1")).toEqual(["started"]);
    answer(t.model);
    expect(said(t.events)).toEqual(["Index added."]);
    await until(() => t.turnState("m1").includes("completed"));
    await until(() => t.recorded.some((event) => event.type === "turn"));
    expect(t.recorded.filter((event) => event.type === "turn").map((event) => event.type === "turn" && event.outcome)).toEqual(["completed"]);
  });

  it("finds the new turn when its start was not heard", async () => {
    const t = await steerInto((model) => {
      model.emit({ type: "turn_completed", turnId: "x" });
      model.activeTurn = { turnId: "y" };
    });
    answer(t.model);
    expect(said(t.events)).toEqual(["Index added."]);
    expect(t.turnState("m1")).toEqual(["started", "completed"]);
  });

  it("ends the turn when nothing follows, also when the message was refused", async () => {
    const t = await steerInto((model) => model.emit({ type: "turn_completed", turnId: "x" }), new Error("no turn"));
    expect(t.turnState("m1")).toEqual(["started", "completed"]);
  });

  it("shows the answer to a refused message that the model took after all", async () => {
    const t = await steerInto((model) => model.emit({ type: "turn_completed", turnId: "x" }), new Error("Active turn changed before steering could be delivered"));
    t.model.emit({ type: "timeline", item: { type: "user_message", text: "Also add an index", messageId: "m2" } });
    t.model.emit({ type: "turn_started", turnId: "y" });
    answer(t.model);
    expect(said(t.events)).toEqual(["Index added."]);
    expect(ownTurns(t.events)).toEqual(["started", "completed"]);
  });
});

describe("messages that no model got", () => {
  const sentTo = (t: { created: FakeAgent[] }) => t.created.filter((agent) => agent.sent.length).at(-1)?.sent[0];

  it("passes on a first message that was stopped while the model started", async () => {
    const held = gate();
    const t = await setup({ create: () => held.promise });
    await t.open();
    t.agents.get("auto-1")!.rows = [row("m1", "Build a CSV importer for orders")];
    await t.prompt("m1", "Build a CSV importer for orders");
    await until(() => t.created.length === 1);
    await t.send({ type: "session.interrupt", requestId: "stop", sessionId: "s1" });
    held.release();
    await t.prompt("m2", "Use semicolons as the separator");
    await until(() => sentTo(t) !== undefined);
    expect(JSON.stringify(sentTo(t)!.options.attachments)).toContain("CSV importer");
    expect(sentTo(t)!.text).toBe("Use semicolons as the separator");
    expect(t.persisted()!.persistence.data.unsent).toBeUndefined();
  });

  const blind = RoutingValuesSchema.parse({ tiers: [{ id: "all", name: "All", entries: [fits("a", "claude", "opus", { readsImages: false })] }], defaultTierId: "all" });

  it("sends the question and its image with a bare /reroute", async () => {
    const t = await setup({ values: blind, snapshot: () => MANY });
    await t.open();
    await t.prompt("m1", "", withImage("What is wrong in this screenshot?"));
    await until(() => t.turnState("m1").includes("failed"));
    await t.command("m2", "reroute", "codex/m");
    await until(() => sentTo(t) !== undefined);
    expect(sentTo(t)).toMatchObject({ text: "What is wrong in this screenshot?", options: { images: [{ data: "AAAA" }] } });
  });

  it("goes on without the image, and says so, when no model reads images", async () => {
    const t = await setup({ values: blind, snapshot: () => MANY });
    await t.open();
    await t.prompt("m1", "", withImage("What is wrong in this screenshot?"));
    await until(() => t.turnState("m1").includes("failed"));
    await t.prompt("m2", "It is the order form");
    await until(() => sentTo(t) !== undefined);
    expect(sentTo(t)!.options.images).toBeUndefined();
    expect(t.notes().join()).toContain("The image from your earlier message was left out");
  });

  it("keeps the history of a chat that was switched to Auto", async () => {
    let broken = true;
    const t = await setup({ create: async () => { if (broken) throw new Error("no login"); } });
    await t.open();
    await t.prompt("m1", "<chat-history-summary>\nThe launch code name is Bluebird\n</chat-history-summary>\n\nWrite the launch notes");
    await until(() => t.turnState("m1").includes("failed"));
    broken = false;
    await t.prompt("m2", "Try again");
    await until(() => sentTo(t) !== undefined);
    const attached = JSON.stringify(sentTo(t)!.options.attachments);
    expect(attached).toContain("Bluebird");
    expect(attached).toContain("Write the launch notes");
  });
});

describe("recovery from the 1.10.2 review", () => {
  beforeEach(() => spentQuotas.clear());
  const recovery = (onOutage: "ask" | "auto") => RoutingValuesSchema.parse({
    tiers: [{ id: "all", name: "All", entries: [fits("a", "claude", "opus"), fits("b", "codex", "m"), fits("c", "gemini", "m", { readsImages: false })] }],
    defaultTierId: "all", onOutage, resumeOnQuota: onOutage === "auto", askOnQuota: true,
  });
  const usage = [room("claude", 10), room("codex", 10), room("gemini", 20)];
  const LIMIT = "You've hit your 5-hour limit · resets 1:20pm (America/Los_Angeles)";
  const OVERLOADED = "API Error: Repeated 529 Overloaded errors";
  async function working(values: RoutingValues, options: Parameters<typeof setup>[0] = {}) {
    const t = await setup({ values, snapshot: () => MANY, usage, ...options });
    await t.open();
    await t.prompt("m1", "hello there");
    await until(() => t.created[0]?.sent.length === 1);
    t.created[0]!.emit({ type: "turn_started", turnId: "x" });
    return { ...t, fails: (error: string, code?: string) => t.created[0]!.emit({ type: "turn_failed", turnId: "x", error, ...(code ? { code } : {}) }) };
  }

  it("asks again when the model the user agreed to can no longer take over", async () => {
    const values = recovery("ask");
    const t = await working(values);
    t.fails(LIMIT);
    await until(() => cards(t.events).length === 1);
    values.tiers[0]!.entries[1]!.enabled = false;
    await t.send({ type: "session.permission", sessionId: "s1", permissionId: cards(t.events)[0]!.id, response: { behavior: "allow", selectedActionId: "continue" } });
    await until(() => cards(t.events).length === 2);
    expect(t.created).toHaveLength(1);
    expect(JSON.stringify(cards(t.events)[1])).toContain("gemini");
  });

  it("asks when the setting changed to Ask first during the turn", async () => {
    const values = recovery("auto");
    const t = await working(values);
    Object.assign(values, recovery("ask"), { tiers: values.tiers });
    t.fails(OVERLOADED);
    await until(() => cards(t.events).length === 1);
    expect(t.created).toHaveLength(1);
  });

  it("takes an image sent mid-turn along, past models that cannot read it", async () => {
    const values = recovery("auto");
    values.tiers[0]!.entries.reverse();
    values.tiers[0]!.entries = [values.tiers[0]!.entries[2]!, values.tiers[0]!.entries[0]!, values.tiers[0]!.entries[1]!];
    const t = await working(values);
    await t.prompt("m2", "", { delivery: "steer", ...withImage("Match this screenshot") });
    await until(() => t.created[0]!.sent.length === 2);
    await pause();
    t.fails(OVERLOADED);
    await until(() => t.created[1]?.sent.length === 1);
    expect(t.created[1]!.config.provider).toBe("codex/m");
    expect(t.created[1]!.sent[0]!.options.images).toHaveLength(1);
  });

  it("moves to the provider's other model when only one model's own limit ran out", async () => {
    const values = RoutingValuesSchema.parse({
      tiers: [{ id: "all", name: "All", entries: [fits("a", "claude", "opus"), fits("b", "claude", "sonnet")] }], defaultTierId: "all", onOutage: "auto", resumeOnQuota: true,
    });
    const t = await working(values);
    t.fails("You've hit your Opus weekly limit");
    await until(() => t.created[1]?.sent.length === 1);
    expect(t.created[1]!.config.provider).toBe("claude/sonnet");
    expect(spentQuotas.recent()).toEqual(["claude#Opus"]);
  });

  it("knows a used-up quota by its code", async () => {
    const t = await working(recovery("auto"));
    t.fails("Something changed the words", "usageLimitExceeded");
    await until(() => t.created[1]?.sent.length === 1);
    expect(t.notes().join()).toContain("exhausted its quota");
  });

  it("asks its question again after a reload, and the answer works", async () => {
    const path = join(mkdtempSync(join(tmpdir(), "auto-asked-")), "unfinished.json");
    const unfinished = new Unfinished(path);
    /** The chats that Auto would open again if it started now. */
    const asking = async () => {
      await unfinished.flush();
      return new Unfinished(path).asking();
    };
    const t = await working(recovery("ask"), { unfinished });
    t.fails(OVERLOADED);
    await until(() => cards(t.events).length === 1);
    expect(await asking()).toEqual(["auto-1"]);
    await t.reconnect(await t.disconnect());
    await until(() => cards(t.events).length === 1);
    await t.send({ type: "session.permission", sessionId: "s1", permissionId: cards(t.events)[0]!.id, response: { behavior: "allow", selectedActionId: "continue" } });
    await until(() => t.created[1]?.sent.length === 1);
    expect(JSON.stringify(t.created[1]!.sent[0])).toContain("hello there");
    expect(await asking()).toEqual([]);
  });

  it("says that a question and a review are gone when they cannot come back", async () => {
    const t = await working(recovery("ask"));
    const saved = { ...(await t.disconnect()), running: undefined, asked: { kind: "findings" }, reviewing: { trigger: "command", files: 2 } };
    await t.reconnect(saved);
    await until(() => t.notes().length === 2);
    expect(t.notes()[0]).toContain("ended the review");
    expect(t.notes()[1]).toContain("sending the review's findings");
    expect(t.recorded.at(-1)).toEqual(expect.objectContaining({ type: "review", trigger: "command", outcome: "failed", files: 2 }));
    expect(t.persisted()!.persistence.data).not.toHaveProperty("reviewing.trigger");
  });

  it("does not say that a model finished when it failed during a reload", async () => {
    const t = await working(recovery("ask"));
    await until(() => Boolean(t.persisted()?.persistence.data.running));
    const saved = await t.disconnect();
    t.created[0]!.lastError = "Login expired";
    await t.reconnect(saved);
    await until(() => t.events.some((event) => event.type === "session.turn" && event.state === "failed"));
    expect(t.notes().join()).toContain("stopped with an error while Auto was reloaded");
    expect(t.notes().join()).not.toContain("finished while");
  });
});
