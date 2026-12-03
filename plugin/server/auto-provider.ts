import { randomUUID } from "node:crypto";
import {
  negotiateProviderCapabilities,
  ProviderEventSchema,
  type ProviderCommand,
  type ProviderContent,
  type ProviderEvent,
  type ProviderInput,
  type ProviderMetric,
  type ProviderPermissionRequest,
  type ProviderPrompt,
  type ProviderRegistration,
  type ProviderTimelineItem,
  type ProviderUsage,
} from "@getpaseo/plugin/server/provider";
import { z } from "zod";
import { modelOf, providerProblem, quotaState, thresholdOf, usageMap, type ProviderInfo, type ProviderMap, type UsageMap } from "../shared/catalog";
import {
  AUTO_MODES,
  AUTO_THINKING,
  DEFAULT_CONTROLS,
  DEFAULT_MODE,
  DEFAULT_SPEED,
  DEFAULT_THINKING,
  isMode,
  isSpeed,
  isThinking,
  modeFromNative,
  modeLabel,
  nativeModeLabel,
  resolveThinking,
  SPEED_CONTROL,
  SPEED_KEY,
  SPEEDS,
  speedApplies,
  speedOptions,
  thinkingFromNative,
  translateMode,
  type Controls,
  type ProviderModes,
} from "../shared/controls";
import {
  defaultTier,
  FIRST_RUN_REASON,
  findTier,
  firstRunCandidates,
  isUnconfigured,
  matchTier,
  NO_MATCH_REASON,
  parseReroute,
  planExplicit,
  planNext,
  planReroute,
  planRoute,
  planTier,
  providerOf,
  routeNote,
  type Candidate,
  type PlanOptions,
  type RoutePlan,
} from "../shared/routing";
import { AUTO_PROVIDER_ID, type Entry, type RoutingValues } from "../shared/settings";
import { classify } from "./classifier";
import { buildHandoff, type HandoffEntry } from "./handoff";
import { TimelineRelay } from "./relay";
import type { AgentHandle, DelegateEvent, DelegatePermission, PaseoApi, SendAttachment } from "./types";

/** Set by the plugin's `agent.open.before` hook so the provider knows which Paseo agent it serves. */
export const AGENT_ID_ENV = "AUTO_ROUTER_AGENT_ID";
/** Delegate metadata naming where Auto routed it, read when the delegate opens. */
export const DELEGATE_METADATA_KEY = "auto-router.delegate";
const DELEGATE_TITLE = /^Auto · (\S+)$/;

/**
 * The route of an Auto delegate from its metadata, or from its `Auto · provider/model` title for
 * delegates made before v0.6. Null for any other agent.
 */
export function delegateRoute(metadata: unknown, title: string | null): { target: string; tierId?: string } | null {
  if (metadata && typeof metadata === "object") {
    const { target, tierId } = metadata as Record<string, unknown>;
    if (typeof target === "string" && target) return { target, ...(typeof tierId === "string" && tierId ? { tierId } : {}) };
  }
  const match = title ? DELEGATE_TITLE.exec(title) : null;
  return match ? { target: match[1]! } : null;
}
const MODEL_ID = "auto";
const MODEL_LABEL = "Auto";
const HANDOFF_TAIL = 80;
const CONTINUE_PROMPT = "Continue the conversation from the handoff summary.";
const THINKING_REASON = "thinking changed";
const FIRST_REQUEST_LIMIT = 4_000;
const REROUTE_COMMAND: ProviderCommand = {
  name: "reroute",
  description: "Move this chat to the next model in its tier, another tier, or a provider, with a handoff summary",
  argumentHint: "[tier | provider/model] [instructions]",
};

const USAGE_TTL_MS = 60_000;
const USAGE_WAIT_MS = 3_000;
/** A usage lookup that has not answered by then counts as failed, so a later one can try again. */
const USAGE_GIVE_UP_MS = 20_000;
/** The provider list changes rarely; a chat's turns reuse one reading for this long. */
const PROVIDERS_TTL_MS = 10_000;

const BindingSchema = z.object({
  target: z.string(),
  reason: z.string(),
  delegateId: z.string(),
  // Absent for chats routed by v0.1, which had no tiers.
  tierId: z.string().optional(),
  entryId: z.string().optional(),
  thinking: z.string().optional(),
});
const PersistedSchema = z.object({
  key: z.string(),
  binding: BindingSchema.optional(),
  /** Usage windows this chat has already warned about, as `provider:window:resetsAt`. */
  quotaWarned: z.array(z.string()).optional(),
  /** The composer controls, once set. Paseo also passes them back when it reopens the chat. */
  controls: z.object({ mode: z.string(), thinking: z.string(), speed: z.string() }).optional(),
  /** Thinking changed on a running model: the next message restarts it with a handoff. */
  thinkingRestart: z.boolean().optional(),
  /** Tiers this chat has already suggested with a note, so each is suggested once. */
  hinted: z.array(z.string()).optional(),
  /** The chat's first message, kept for handoffs once older history no longer fits. */
  firstRequest: z.string().optional(),
});
type Binding = z.infer<typeof BindingSchema>;
type Persisted = z.infer<typeof PersistedSchema>;
type Input<T extends ProviderInput["type"]> = Extract<ProviderInput, { type: T }>;

interface Turn {
  id: string;
  delegate?: AgentHandle;
  binding?: Binding;
  tierName?: string;
  /** Subscribed and about to send: the delegate's events now belong to this turn. */
  dispatched: boolean;
  /** The delegate accepted the message. */
  sent: boolean;
  sawStart: boolean;
  canceled: boolean;
  /** The delegate's own ID for this turn, from its first `turn_started`. */
  delegateTurnId?: string;
  /** A turn the delegate was already running when this one began; its events are not this turn's. */
  staleTurnId?: string;
  permissions: Set<string>;
  unsubscribe?: () => void;
  unshownKinds: Set<string>;
}

interface Session {
  id: string;
  agentId?: string;
  cwd: string;
  title?: string;
  state: Persisted;
  active?: Turn;
  controls: Controls;
  /**
   * False while the controls only mirror a delegate started before Auto had them. Auto then
   * changes nothing on that delegate until the user picks a value.
   */
  controlsChosen: boolean;
  /** Turn routing and control changes run one at a time, in the order they arrived. */
  lock: Promise<void>;
  /** Routing or control changes queued or running. */
  busy: number;
  /** Which delegate asked each pending permission, so the answer reaches it after a reroute. */
  permissionOwners: Map<string, AgentHandle>;
  /** The bound delegate's own slash commands, shown beside /reroute. */
  delegateCommands: ProviderCommand[];
  warnedDisabled: boolean;
}

interface Note {
  key: string;
  level: "info" | "warning";
  message: string;
}

/** Valid controls from Paseo's stored config or Auto's own state; undefined when there are none. */
function controlsFrom(source: { mode?: unknown; thinking?: unknown; speed?: unknown } | undefined): Controls | undefined {
  if (!source || (source.mode === undefined && source.thinking === undefined && source.speed === undefined)) return undefined;
  return {
    mode: isMode(source.mode) ? source.mode : DEFAULT_MODE,
    thinking: isThinking(source.thinking) ? source.thinking : DEFAULT_THINKING,
    speed: isSpeed(source.speed) ? source.speed : DEFAULT_SPEED,
  };
}

export function providerModesOf(info: Pick<ProviderInfo, "modes" | "defaultModeId"> | undefined): ProviderModes {
  return { modes: info?.modes?.map((mode) => mode.id) ?? [], defaultModeId: info?.defaultModeId ?? null };
}

/** The model part of `provider/model`; empty for a bare provider. */
const modelIdOf = (target: string) => (target.includes("/") ? target.slice(target.indexOf("/") + 1) : "");

interface Work {
  text: string;
  images: Array<{ data: string; mimeType: string }>;
  attachments: SendAttachment[];
  /** Present for `/reroute`; `instructions` is filled in once the arguments are parsed. */
  reroute?: { args: string; instructions: string };
  /** Present for one of the delegate's own slash commands, which `text` carries as `/name args`. */
  command?: string;
}

export interface AutoProviderDependencies {
  host(): PaseoApi;
  readSettings(): Promise<RoutingValues>;
}

function agentIdOf(session: Session): string {
  if (!session.agentId) throw new Error("Auto could not identify its Paseo agent");
  return session.agentId;
}

export function describeError(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

/**
 * Maps a delegate permission onto the Auto chat. A request the provider schema rejects still
 * reaches the user in a reduced form, so the delegate never waits on a card nobody can see.
 */
export function mapPermission(request: DelegatePermission): ProviderPermissionRequest {
  const { provider: _provider, ...rest } = request as DelegatePermission & { provider?: unknown };
  const full = ProviderEventSchema.safeParse({
    type: "session.permission",
    sessionId: "mapping",
    request: JSON.parse(JSON.stringify(rest)),
  });
  if (full.success && full.data.type === "session.permission") return full.data.request;
  return {
    id: request.id,
    name: request.name,
    kind: request.kind,
    title: request.title ?? `Allow ${request.name}?`,
    description: [request.description, "Auto could not show every detail. Open the delegate chat for the full request."]
      .filter(Boolean)
      .join("\n\n"),
  };
}

/** Paseo's chat history from switching an existing chat to Auto. It arrives inlined in the prompt text. */
const SWITCH_HISTORY = /<chat-history-summary>[\s\S]*?<\/chat-history-summary>\s*/g;

export function splitContent(content: readonly ProviderContent[]): Omit<Work, "reroute" | "command"> {
  const text: string[] = [];
  const images: Work["images"] = [];
  const attachments: SendAttachment[] = [];
  for (const block of content) {
    // A text attachment shares `type: "text"` with plain text; only the attachment has a MIME type.
    if (block.type === "text" && !("mimeType" in block)) {
      // The history is context for the delegate. Routing and the shown message use only what the user typed.
      for (const history of block.text.match(SWITCH_HISTORY) ?? []) {
        attachments.push({ type: "text", mimeType: "text/plain", title: "Chat history", text: history.trim() } as SendAttachment);
      }
      const typed = block.text.replace(SWITCH_HISTORY, "").trim();
      if (typed) text.push(typed);
    } else if (block.type === "image") images.push({ data: block.data, mimeType: block.mimeType });
    else attachments.push(block as SendAttachment);
  }
  return { text: text.join("\n"), images, attachments };
}

/** The usage fields Paseo knows, from a delegate's turn. Undefined when there are none. */
function usageOf(usage: unknown): ProviderUsage | undefined {
  if (!usage || typeof usage !== "object") return undefined;
  const source = usage as Record<string, unknown>;
  const keys = ["inputTokens", "cachedInputTokens", "outputTokens", "totalCostUsd", "contextWindowMaxTokens", "contextWindowUsedTokens"] as const;
  const picked = Object.fromEntries(keys.filter((key) => typeof source[key] === "number" && Number.isFinite(source[key])).map((key) => [key, source[key]]));
  return Object.keys(picked).length ? (picked as ProviderUsage) : undefined;
}

function metricsOf(metrics: unknown): ProviderMetric[] {
  if (!Array.isArray(metrics)) return [];
  return metrics.flatMap((metric) => {
    if (!metric || typeof metric !== "object") return [];
    const { label, value, tone } = metric as Record<string, unknown>;
    if (typeof label !== "string" || (typeof value !== "string" && typeof value !== "number")) return [];
    const tones = ["default", "ok", "warning", "danger"];
    return [{ label, value: String(value), ...(typeof tone === "string" && tones.includes(tone) ? { tone: tone as ProviderMetric["tone"] } : {}) }];
  });
}

export function createAutoProvider(deps: AutoProviderDependencies): ProviderRegistration {
  return {
    id: AUTO_PROVIDER_ID,
    label: "Auto",
    description: "Sends each chat to a model chosen by your routing tiers and keeps it there.",
    icon: "icon.svg",
    async connect(request) {
      const capabilities = negotiateProviderCapabilities(request.capabilities, [
        "prompt.message",
        "prompt.image",
        "prompt.command",
        "prompt.steer",
        "session.persistence",
        "session.can_stop_runtime",
        "session.configure",
        "session.metrics",
        "permission",
      ]);
      const has = (capability: (typeof capabilities)[number]) => capabilities.includes(capability);
      const sessions = new Map<string, Session>();
      const listeners = new Set<(event: ProviderEvent) => void>();
      const emit = (event: ProviderEvent) => {
        for (const listener of listeners) listener(event);
      };

      /** The turn still owns the chat: it was not stopped, replaced or closed. */
      const current = (session: Session, turn: Turn) => session.active === turn && sessions.get(session.id) === session;

      function serial<T>(session: Session, work: () => Promise<T>): Promise<T> {
        session.busy++;
        const run = session.lock.then(work);
        session.lock = run.then(
          () => undefined,
          () => undefined,
        );
        return run.finally(() => {
          session.busy--;
        });
      }

      function row(session: Session, item: ProviderTimelineItem, turn?: Turn) {
        // Streamed text is checked once per delta otherwise, and plain text always fits the schema.
        if ((item.type === "assistant_message" || item.type === "reasoning") && typeof item.text === "string") {
          emit({ type: "timeline.item", sessionId: session.id, item });
          return;
        }
        const checked = ProviderEventSchema.safeParse({ type: "timeline.item", sessionId: session.id, item });
        if (checked.success) {
          emit(checked.data);
          return;
        }
        if (turn?.unshownKinds.has(item.type)) return;
        turn?.unshownKinds.add(item.type);
        emit({
          type: "timeline.item",
          sessionId: session.id,
          item: {
            id: `${item.id}:unshown`,
            type: "notification",
            level: "warning",
            message: `Auto could not show a ${item.type.replace(/_/g, " ")} row from the delegate. Open the delegate chat to see it.`,
          },
        });
      }

      /** A note in a turn. Nothing shows once the turn was stopped or replaced. */
      function note(session: Session, turn: Turn, key: string, level: "info" | "warning", message: string) {
        if (!current(session, turn)) return;
        row(session, { id: `auto:${turn.id}:${key}`, type: "notification", level, message });
      }

      /** A note outside any turn, such as for a control change. */
      function chatNote(session: Session, level: "info" | "warning", message: string) {
        row(session, { id: `auto:chat:${randomUUID()}`, type: "notification", level, message });
      }

      function publishConfig(session: Session) {
        emit({
          type: "session.config",
          sessionId: session.id,
          config: {
            model: MODEL_ID,
            models: [{ id: MODEL_ID, label: MODEL_LABEL }],
            modes: AUTO_MODES.map((mode) => ({ ...mode })),
            mode: session.controls.mode,
            thinkingOptions: AUTO_THINKING.map((option) => ({ ...option })),
            thinkingOption: session.controls.thinking,
            controls: [SPEED_CONTROL],
            providerOptions: { [SPEED_KEY]: session.controls.speed },
          },
        });
      }

      function publishCommands(session: Session) {
        if (!has("prompt.command")) return;
        emit({ type: "session.commands", sessionId: session.id, commands: [REROUTE_COMMAND, ...session.delegateCommands] });
      }

      /** Lists the bound delegate's own commands beside /reroute. */
      async function refreshCommands(session: Session, delegate: AgentHandle) {
        if (!has("prompt.command")) return;
        try {
          const result = await delegate.commands();
          session.delegateCommands = result.error
            ? []
            : result.commands
                .filter((command) => command.name && command.name !== REROUTE_COMMAND.name)
                .map(({ name, description, argumentHint, kind }) => ({
                  name,
                  description,
                  ...(argumentHint ? { argumentHint } : {}),
                  ...(kind ? { kind } : {}),
                }));
        } catch {
          session.delegateCommands = [];
        }
        if (sessions.get(session.id) === session && session.state.binding?.delegateId === delegate.id) publishCommands(session);
      }

      /** Where the chat runs, shown in the chat's details. */
      async function publishMetrics(session: Session) {
        if (!has("session.metrics")) return;
        const binding = session.state.binding;
        if (!binding) return;
        const values = await deps.readSettings().catch(() => null);
        const tier = values && findTier(values, binding.tierId);
        emit({ type: "session.metrics", sessionId: session.id, metrics: routeMetrics(binding, tier?.name) });
      }

      function routeMetrics(binding: Binding, tierName: string | undefined): ProviderMetric[] {
        return [
          { label: "Model", value: binding.thinking ? `${binding.target} (thinking: ${binding.thinking})` : binding.target },
          ...(tierName ? [{ label: "Tier", value: tierName }] : []),
        ];
      }

      function persist(session: Session) {
        emit({ type: "session.persistence", sessionId: session.id, persistence: { version: 1, data: session.state } });
      }

      function finish(session: Session, turn: Turn, state: "completed" | "canceled" | "failed", message?: string, metrics: ProviderMetric[] = []) {
        if (session.active !== turn) return;
        session.active = undefined;
        turn.unsubscribe?.();
        for (const permissionId of turn.permissions) {
          session.permissionOwners.delete(permissionId);
          emit({ type: "session.permission_resolved", sessionId: session.id, permissionId });
        }
        const footer = state === "completed" && has("session.metrics") && turn.binding ? [...routeMetrics(turn.binding, turn.tierName), ...metrics] : [];
        emit({
          type: "session.turn",
          sessionId: session.id,
          turnId: turn.id,
          state,
          ...(message ? { error: { message } } : {}),
          ...(footer.length ? { metrics: footer } : {}),
        });
      }

      function open(input: Input<"session.open">) {
        // Paseo also opens sessions with no agent, such as to list a draft's composer controls.
        const agentId = input.config.env?.[AGENT_ID_ENV];
        const stored = PersistedSchema.safeParse(input.persistence?.data);
        const state = stored.success ? stored.data : { key: randomUUID() };
        // Paseo stores what the composer last set and passes it back; Auto's own copy covers the rest.
        const fromPaseo = controlsFrom({
          mode: input.config.mode,
          thinking: input.config.thinkingOption,
          speed: input.config.providerOptions?.[SPEED_KEY],
        });
        const controls = fromPaseo ?? controlsFrom(state.controls);
        const session: Session = {
          id: input.sessionId,
          agentId,
          cwd: input.config.cwd,
          title: input.config.title,
          state,
          controls: controls ?? { ...DEFAULT_CONTROLS },
          // A new chat starts from the defaults; a chat routed before Auto had controls mirrors its delegate.
          controlsChosen: controls !== undefined || !state.binding,
          lock: Promise.resolve(),
          busy: 0,
          permissionOwners: new Map(),
          delegateCommands: [],
          warnedDisabled: false,
        };
        sessions.set(input.sessionId, session);
        emit({
          type: "session.opened",
          requestId: input.requestId,
          sessionId: input.sessionId,
          cwd: input.config.cwd,
          capabilities,
          restoration: "core",
          persistence: { version: 1, data: session.state },
        });
        publishConfig(session);
        publishCommands(session);
        if (!session.controlsChosen) void mirrorDelegate(session);
        if (agentId && state.binding) {
          const delegate = safeRef(state.binding.delegateId);
          if (delegate) void refreshCommands(session, delegate);
          void publishMetrics(session);
        }
        // Paseo owns the Auto chat's history, so there is nothing to replay.
        emit({ type: "session.ready", requestId: input.requestId, sessionId: input.sessionId });
      }

      function safeRef(delegateId: string): AgentHandle | null {
        try {
          return deps.host().agents.ref(delegateId);
        } catch {
          return null;
        }
      }

      /** Shows what an existing delegate runs with, mapped onto Auto's controls, without changing it. */
      async function mirrorDelegate(session: Session) {
        const binding = session.state.binding;
        if (!binding) return;
        try {
          const api = deps.host();
          const [refreshed, providers, values] = await Promise.all([api.agents.ref(binding.delegateId).refresh(), knownProviders(api), deps.readSettings()]);
          const agent = refreshed?.agent;
          if (!agent || session.controlsChosen) return;
          const modes = providerModesOf(providers?.get(providerOf(binding.target)));
          const options = (agent.options ?? {}) as Record<string, unknown>;
          const tier = options.service_tier;
          session.controls = {
            mode: modeFromNative(agent.currentModeId, options, modes),
            thinking: thinkingFromNative(agent.thinkingOptionId, boundEntry(values, binding)?.thinking ?? binding.thinking ?? ""),
            speed: tier === "priority" ? "fast" : tier === "flex" ? "flex" : DEFAULT_SPEED,
          };
          publishConfig(session);
        } catch {
          // The defaults stay on show; nothing was changed.
        }
      }

      let providersCache: { at: number; value: ProviderMap } | undefined;
      async function knownProviders(api: PaseoApi): Promise<ProviderMap | null> {
        if (providersCache && Date.now() - providersCache.at < PROVIDERS_TTL_MS) return providersCache.value;
        try {
          const snapshot = await api.providers.snapshot();
          const value: ProviderMap = new Map(snapshot.entries.map((entry) => [entry.provider, entry as ProviderInfo]));
          // A provider still probing its models reports none yet, so that reading is not reused.
          if (!snapshot.entries.some((entry) => entry.status === "loading")) providersCache = { at: Date.now(), value };
          return value;
        } catch {
          return providersCache?.value ?? null;
        }
      }

      // Usage changes slowly and fetching it can be slow. A reading is reused for a minute, and an
      // older one is used while a new one loads, so only the first lookup waits, for at most a few
      // seconds. No reading means usage is unknown, which never blocks a route.
      let usage: { at: number; value: UsageMap | null } | undefined;
      let usageLoad: Promise<UsageMap | null> | undefined;
      function currentUsage(api: PaseoApi): Promise<UsageMap | null> {
        if (usage && Date.now() - usage.at < USAGE_TTL_MS) return Promise.resolve(usage.value);
        usageLoad ??= Promise.race([
          api.providers.listUsage().then((result) => usageMap(result.providers)),
          new Promise<never>((_, fail) => setTimeout(() => fail(new Error("usage lookup timed out")), USAGE_GIVE_UP_MS).unref?.()),
        ])
          .catch(() => usage?.value ?? null)
          .then((value) => {
            usage = { at: Date.now(), value };
            usageLoad = undefined;
            return value;
          });
        if (usage) return Promise.resolve(usage.value);
        return Promise.race([usageLoad, new Promise<null>((done) => setTimeout(() => done(null), USAGE_WAIT_MS).unref?.())]);
      }

      /** Paseo creates agents from `provider/model`; a bare provider target uses its default model. */
      async function resolveModel(
        api: PaseoApi,
        target: string,
        known: ReadonlyArray<{ id: string; isDefault?: boolean; isSelectable?: boolean }> | undefined,
      ): Promise<string> {
        if (target.includes("/")) return target;
        const models = known?.length ? known : ((await api.providers.listModels(target)).models ?? []);
        const selectable = models.filter((model) => model.isSelectable !== false);
        const model = selectable.find((candidate) => candidate.isDefault) ?? selectable[0];
        if (!model) throw new Error(`${target} reports no model to use`);
        return `${target}/${model.id}`;
      }

      /** What a delegate starts with: the chat's controls translated for this provider and model. */
      function delegateConfig(session: Session, candidate: Candidate, provider: string, providers: ProviderMap | null) {
        const info = providers?.get(candidate.provider);
        const modes = providerModesOf(info);
        const mode = translateMode(session.controls.mode, modes);
        const model = info ? modelOf(info, modelIdOf(provider)) : undefined;
        const offered = model ? (model.thinkingOptions ?? []).map((option) => option.id) : null;
        const thinking = resolveThinking(session.controls.thinking, candidate.thinking, offered);
        const thinkingLabel = thinking.id && (model?.thinkingOptions?.find((option) => option.id === thinking.id)?.label ?? thinking.id);
        const label = thinkingLabel ? `${candidate.target} (thinking: ${thinkingLabel}${thinking.stepDown ? `, ${thinking.stepDown}` : ""})` : candidate.target;
        const options = { ...mode.options, ...speedOptions(session.controls.speed, modes) };
        const notes: string[] = [];
        if (mode.fallback) notes.push(`Permissions: ${mode.fallback}.`);
        else if (session.controls.mode !== DEFAULT_MODE) {
          const native = nativeModeLabel(mode, info?.modes ?? []);
          if (native) notes.push(`Permissions: ${modeLabel(mode.effective)}, which ${candidate.provider} runs as ${native}.`);
        }
        if (session.controls.speed !== DEFAULT_SPEED && modes.modes.length && !speedApplies(modes)) {
          notes.push(`Speed: ${SPEEDS.find((speed) => speed.value === session.controls.speed)?.label} applies to Codex models only, so ${candidate.provider} runs at its usual speed.`);
        }
        return {
          candidate: { ...candidate, thinking: thinking.id ?? "", label },
          config: {
            provider,
            ...(mode.modeId ? { modeId: mode.modeId } : {}),
            ...(thinking.id ? { thinkingOptionId: thinking.id } : {}),
            ...(Object.keys(options).length ? { options } : {}),
          },
          notes,
        };
      }

      async function startDelegate(api: PaseoApi, session: Session, turn: Turn, plan: RoutePlan, providers: ProviderMap | null) {
        const failed: RoutePlan["skipped"] = [];
        for (const planned of plan.candidates) {
          if (!current(session, turn)) return null;
          let candidate = planned;
          try {
            const provider = await resolveModel(api, planned.target, providers?.get(planned.provider)?.models);
            const start = delegateConfig(session, planned, provider, providers);
            candidate = start.candidate;
            // No prompt goes with creation, so a failure here cannot have delivered the message.
            const handle = await api.agents.create({
              parent: agentIdOf(session),
              cwd: session.cwd,
              title: `Auto · ${candidate.target}`,
              idempotencyKey: `${session.state.key}:${turn.id}:${candidate.target}:${candidate.thinking}:${session.controls.mode}:${session.controls.speed}`,
              config: start.config,
              metadata: { [DELEGATE_METADATA_KEY]: { target: provider, ...(candidate.tierId ? { tierId: candidate.tierId } : {}) } },
            });
            return { handle, candidate, failed, notes: start.notes };
          } catch (error) {
            failed.push({ label: candidate.label, reason: `failed to start: ${describeError(error)}` });
          }
        }
        if (!current(session, turn)) return null;
        const skipped = [...plan.skipped, ...failed];
        if (skipped.length === 0) {
          throw new Error("Auto has no models to route to. Add one in Settings → Plugins → Auto router.");
        }
        throw new Error(`No route could start. ${skipped.map((item) => `${item.label}: ${item.reason}`).join("; ")}`);
      }

      async function handoffFor(
        api: PaseoApi,
        session: Session,
        values: RoutingValues,
        fromTarget: string | null,
        toTarget: string,
        currentText: string,
      ): Promise<SendAttachment | null> {
        const page = await api.agents.ref(agentIdOf(session)).timeline.refetch({ direction: "tail", limit: HANDOFF_TAIL });
        // Tool rows keep their `detail`, so the summary can say what each tool acted on.
        const entries = page.entries.map(({ item }) => item as HandoffEntry);
        // The current message reaches the delegate as its prompt, not as history.
        const last = entries.at(-1);
        if (last?.type === "user_message" && last.text?.trim() === currentText.trim()) entries.pop();
        const handoff = buildHandoff({
          entries,
          hasOlder: page.hasOlder,
          ...(session.state.firstRequest ? { firstRequest: session.state.firstRequest } : {}),
          fromTarget,
          toTarget,
          title: session.title,
          cwd: session.cwd,
          budgetChars: values.handoffBudgetChars,
        });
        if (!handoff) return null;
        return { type: "text", mimeType: "text/plain", title: "Auto handoff", text: handoff.text } as SendAttachment;
      }

      /** The settings entry a chat is bound to, by ID, or by target for chats routed by v0.1 rules. */
      function boundEntry(values: RoutingValues, binding: Binding): Entry | undefined {
        const entries = values.tiers.flatMap((tier) => tier.entries);
        if (binding.entryId) return entries.find((entry) => entry.id === binding.entryId);
        // A target chosen by name with /reroute belongs to no entry.
        if (binding.tierId || binding.reason === "chosen with /reroute") return undefined;
        return entries.find((entry) => (entry.model ? `${entry.provider}/${entry.model}` : entry.provider) === binding.target);
      }

      /** A chat stays on its model when that model's usage passes the limit; it says so once per window. */
      function quotaNote(session: Session, values: RoutingValues, binding: Binding, usageNow: UsageMap | null): { note: Note; warned: string[] } | null {
        const entry = boundEntry(values, binding);
        const provider = providerOf(binding.target);
        const state = quotaState(usageNow, provider, entry ? thresholdOf(entry, values.quotaThreshold) : values.quotaThreshold);
        if (state.level !== "over" || !state.peak) return null;
        const key = `${provider}:${state.peak.id}:${state.peak.resetsAt ?? ""}`;
        if (session.state.quotaWarned?.includes(key)) return null;
        return {
          warned: [...(session.state.quotaWarned ?? []), key].slice(-20),
          note: {
            key: "quota",
            level: "warning",
            message: `${binding.target} is at ${Math.round(state.peak.usedPct)}% of its ${state.peak.label} limit. This chat stays on it; use /reroute to move to the next model.`,
          },
        };
      }

      /** A later message that matches another tier gets one suggestion per tier; the chat does not move. */
      function tierHint(session: Session, values: RoutingValues, binding: Binding, text: string): { note: Note; hinted: string[] } | null {
        if (!binding.tierId || !text) return null;
        const match = matchTier(values, text);
        if (!match.tier || match.tier.id === binding.tierId || match.tier.id === values.defaultTierId) return null;
        if (session.state.hinted?.includes(match.tier.id)) return null;
        return {
          hinted: [...(session.state.hinted ?? []), match.tier.id].slice(-20),
          note: {
            key: "hint",
            level: "info",
            message: `This message fits ${match.tier.name} (${match.reason}). The chat stays on ${binding.target}; /reroute ${match.tier.name} moves it there.`,
          },
        };
      }

      function planFor(values: RoutingValues, work: Work, previous: Binding | undefined, options: PlanOptions, providers: ProviderMap | null, notes: Note[]): RoutePlan {
        if (work.reroute) {
          const request = parseReroute(work.reroute.args, values, new Set(providers?.keys() ?? []));
          work.reroute.instructions = request.instructions;
          if (request.unrecognized) {
            notes.push({
              key: "unrecognized",
              level: "warning",
              message: `“${request.unrecognized}” is not a tier or a provider, so Auto read it as instructions. Tiers: ${values.tiers.map((tier) => tier.name).join(", ")}. A model is named as provider/model.`,
            });
          }
          if (request.target) return planExplicit(request.target, options);
          if (request.tier) return planReroute(values, request.tier, previous, options);
          if (previous) return planNext(values, previous, options);
          return planRoute(values, request.instructions, options);
        }
        // A replacement for a lost delegate stays in the chat's tier, or the default tier if that one was removed.
        if (previous?.tierId) {
          const tier = findTier(values, previous.tierId);
          if (tier) return planTier(values, tier, "this chat's tier", options);
          if (values.tiers.length) return planTier(values, defaultTier(values), "this chat's tier was removed, so it uses the default tier", options);
        }
        return planRoute(values, work.text, options);
      }

      /** The chat's own model again, for a thinking change that the running model cannot take. */
      function planRestart(values: RoutingValues, previous: Binding, options: PlanOptions): RoutePlan {
        const tier = findTier(values, previous.tierId);
        const entry = boundEntry(values, previous);
        if (tier && entry) {
          const plan = planTier(values, tier, THINKING_REASON, options);
          const same = plan.candidates.filter((candidate) => candidate.entryId === entry.id);
          if (same.length) return { ...plan, candidates: same, skipped: [], notes: [] };
        }
        return { ...planExplicit(previous.target, options), reason: THINKING_REASON };
      }

      interface Resolved {
        handle: AgentHandle;
        binding: Binding;
        tierName?: string;
        /** A new delegate, which is archived again unless it accepts the message. */
        created: boolean;
        previous?: Binding;
        handoff: SendAttachment | null;
        sessionMode?: string;
        staleTurnId?: string;
        notes: Note[];
        /** State to save once the delegate accepts the message. */
        patch: Partial<Persisted>;
      }

      /**
       * Finds the delegate for a turn without changing the chat: the binding is only saved once the
       * delegate accepts the message, so a stopped turn leaves the chat where it was.
       */
      async function resolveDelegate(api: PaseoApi, session: Session, turn: Turn, work: Work): Promise<Resolved | null> {
        const [values, providers, usageNow] = await Promise.all([deps.readSettings(), knownProviders(api), currentUsage(api)]);
        const previous = session.state.binding;
        const notes: Note[] = [];
        const patch: Partial<Persisted> = {};
        if (!session.state.firstRequest && work.text && !work.command) patch.firstRequest = work.text.slice(0, FIRST_REQUEST_LIMIT);
        if (work.command && !previous) {
          throw new Error(`/${work.command} belongs to the model this chat runs on. Send a message first so Auto picks one.`);
        }
        const restart = Boolean(previous && !work.reroute && session.state.thinkingRestart);
        if (previous && !work.reroute && work.images.length > 0 && boundEntry(values, previous)?.readsImages === false) {
          throw new Error(
            `This chat runs on ${previous.target}, which is set not to read images. Remove the image, or use /reroute to move the chat to a model that reads images.`,
          );
        }
        if (previous && !work.reroute && !restart) {
          // Only a missing or archived delegate is replaced; any other failure is shown to the user.
          const gone = (error: unknown) => {
            if (/not found|unknown agent/i.test(describeError(error))) return null;
            throw error;
          };
          let handle: AgentHandle | null = null;
          try {
            handle = api.agents.ref(previous.delegateId);
          } catch (error) {
            gone(error);
          }
          const refreshed = handle ? await handle.refresh().catch(gone) : null;
          if (handle && refreshed && !refreshed.agent.archivedAt) {
            const quota = quotaNote(session, values, previous, usageNow);
            if (quota) {
              notes.push(quota.note);
              patch.quotaWarned = quota.warned;
            }
            const provider = providerOf(previous.target);
            if (!session.warnedDisabled && providerProblem(providers, provider) === "provider disabled") {
              session.warnedDisabled = true;
              notes.push({
                key: "disabled",
                level: "warning",
                message: `${provider} is disabled in Settings → Providers. This chat keeps using its running ${previous.target} chat; /reroute moves it elsewhere.`,
              });
            }
            const hint = work.command ? null : tierHint(session, values, previous, work.text);
            if (hint) {
              notes.push(hint.note);
              patch.hinted = hint.hinted;
            }
            // A permission change reaches the running model with the next message.
            const mode = session.controlsChosen ? translateMode(session.controls.mode, providerModesOf(providers?.get(provider))).modeId : undefined;
            const sessionMode = mode && mode !== refreshed.agent.currentModeId ? mode : undefined;
            const staleTurnId = (refreshed.agent as { activeTurn?: { turnId?: string } | null }).activeTurn?.turnId;
            return {
              handle,
              binding: previous,
              tierName: findTier(values, previous.tierId)?.name,
              created: false,
              handoff: null,
              notes,
              patch,
              ...(sessionMode ? { sessionMode } : {}),
              ...(staleTurnId ? { staleTurnId } : {}),
            };
          }
          notes.push({
            key: "lost",
            level: "warning",
            message: `The ${previous.target} delegate is no longer available. Auto is starting a new one with a handoff summary.`,
          });
        }

        const options: PlanOptions = { hasImages: work.images.length > 0, providers, usage: usageNow };
        let plan = restart && previous ? planRestart(values, previous, options) : planFor(values, work, previous, options, providers, notes);
        // The classifier judges only a new chat's first message that matched no keywords.
        if (
          !previous &&
          !work.reroute &&
          !work.command &&
          values.classifier.mode === "model" &&
          !isUnconfigured(values) &&
          work.text &&
          matchTier(values, work.text).reason === NO_MATCH_REASON
        ) {
          const verdict = await classify({ api, values, providers, text: work.text });
          if (!current(session, turn)) return null;
          plan = verdict.tier ? planTier(values, verdict.tier, verdict.reason, options) : { ...plan, reason: verdict.reason };
        }
        if (plan.error) throw new Error(plan.error);
        const firstRun = isUnconfigured(values) && plan.candidates.length === 0;
        if (firstRun) {
          plan.candidates.push(...firstRunCandidates([...(providers?.values() ?? [])]));
          plan.tier = undefined;
          plan.reason = FIRST_RUN_REASON;
          plan.notes = [];
          if (plan.candidates.length === 0) {
            throw new Error(
              "Auto has no models and no provider is available. Enable a provider in Settings → Providers, then add a model in Settings → Plugins → Auto router.",
            );
          }
        }
        const started = await startDelegate(api, session, turn, plan, providers);
        if (!started) return null;
        const candidate: Candidate = started.candidate;
        const binding: Binding = {
          target: candidate.target,
          // A restart keeps the chat's original reason, which decides how its entry is found.
          reason: restart && previous ? previous.reason : plan.reason,
          delegateId: started.handle.id,
          ...(candidate.tierId ? { tierId: candidate.tierId } : {}),
          ...(candidate.entryId ? { entryId: candidate.entryId } : {}),
          ...(candidate.thinking ? { thinking: candidate.thinking } : {}),
        };
        plan.notes.push(...started.notes);
        notes.push({ key: "route", level: "info", message: routeNote(plan, candidate, started.failed) });
        if (firstRun) notes.push({ key: "setup", level: "warning", message: "Choose where Auto sends chats in Settings → Plugins → Auto router." });

        let handoff: SendAttachment | null = null;
        if (previous) {
          const shown = work.reroute ? `/reroute ${work.reroute.args}` : work.text;
          handoff = await handoffFor(api, session, values, previous.target, binding.target, shown).catch((error: unknown) => {
            notes.push({ key: "handoff", level: "warning", message: `Auto could not build a handoff summary: ${describeError(error)}` });
            return null;
          });
        }
        return {
          handle: started.handle,
          binding,
          tierName: findTier(values, binding.tierId)?.name,
          created: true,
          ...(previous ? { previous } : {}),
          handoff,
          notes,
          patch: { ...patch, binding, thinkingRestart: undefined },
        };
      }

      function onDelegateEvent(session: Session, turn: Turn, delegate: AgentHandle, relay: TimelineRelay, event: DelegateEvent) {
        if (!current(session, turn) || !turn.dispatched) return;
        // Terminal events name their turn. One from a turn the delegate ran before this one is not this turn's.
        const ours = (turnId: string | undefined) => {
          if (!turnId) return true;
          if (turnId === turn.staleTurnId) return false;
          return !turn.delegateTurnId || turnId === turn.delegateTurnId;
        };
        switch (event.type) {
          case "timeline": {
            const item = relay.accept(event.item);
            if (item) row(session, item, turn);
            return;
          }
          case "turn_started":
            if (event.turnId && event.turnId === turn.staleTurnId) return;
            turn.sawStart = true;
            if (event.turnId && !turn.delegateTurnId) turn.delegateTurnId = event.turnId;
            return;
          case "permission_requested": {
            const request = mapPermission(event.request);
            turn.permissions.add(request.id);
            session.permissionOwners.set(request.id, delegate);
            emit({ type: "session.permission", sessionId: session.id, request });
            return;
          }
          case "permission_resolved":
            turn.permissions.delete(event.requestId);
            session.permissionOwners.delete(event.requestId);
            emit({ type: "session.permission_resolved", sessionId: session.id, permissionId: event.requestId });
            return;
          // Without a turn ID, a completion before this turn started belongs to the delegate's previous turn.
          case "turn_completed": {
            if (!turn.sawStart || !ours(event.turnId)) return;
            const used = usageOf(event.usage);
            if (used) emit({ type: "session.usage", sessionId: session.id, turnId: turn.id, usage: used });
            finish(session, turn, "completed", undefined, metricsOf(event.metrics));
            return;
          }
          case "turn_canceled":
            if (turn.sawStart && ours(event.turnId)) finish(session, turn, "canceled");
            return;
          case "turn_failed":
            if (ours(event.turnId)) finish(session, turn, "failed", event.error);
            return;
          case "subscription_restored":
            void recover(session, turn, delegate);
            return;
          case "error":
            // The turn can no longer be followed, so the delegate is stopped rather than left running unseen.
            void delegate.reload().catch(() => undefined);
            finish(session, turn, "failed", `Auto lost the delegate stream and stopped the delegate: ${event.error}`);
            return;
        }
      }

      /** After a reconnect the end of the turn may have been missed; the delegate's state says. */
      async function recover(session: Session, turn: Turn, delegate: AgentHandle) {
        const refreshed = await delegate.refresh().catch(() => null);
        if (!current(session, turn)) return;
        const agent = refreshed?.agent as { activeTurn?: unknown; lastError?: string | null } | undefined;
        if (agent && turn.sent && !agent.activeTurn) {
          finish(session, turn, agent.lastError ? "failed" : "completed", agent.lastError ?? undefined);
          return;
        }
        note(session, turn, `restored:${randomUUID()}`, "warning", "Auto reconnected to the delegate. Some output may be missing here; the delegate chat has all of it.");
      }

      async function runTurn(session: Session, turn: Turn, work: Work) {
        let resolved: Resolved | null = null;
        try {
          const api = deps.host();
          resolved = await resolveDelegate(api, session, turn, work);
          if (!resolved || !current(session, turn)) return;
          const delegate = resolved.handle;
          turn.delegate = delegate;
          turn.binding = resolved.binding;
          turn.tierName = resolved.tierName;
          if (resolved.staleTurnId) turn.staleTurnId = resolved.staleTurnId;
          for (const item of resolved.notes) note(session, turn, item.key, item.level, item.message);
          const relay = new TimelineRelay(`delegate:${turn.id}`);
          const subscription = delegate.timeline.subscribe(({ event }) => onDelegateEvent(session, turn, delegate, relay, event));
          turn.unsubscribe = subscription;
          await subscription.ready;
          if (!current(session, turn)) return;
          const instructions = work.reroute ? work.reroute.instructions || CONTINUE_PROMPT : work.text;
          const attachments = resolved.handoff ? [...work.attachments, resolved.handoff] : work.attachments;
          turn.dispatched = true;
          // From here the delegate may have the message, so no other delegate is tried.
          await delegate.send(instructions, {
            messageId: turn.id,
            ...(resolved.sessionMode ? { sessionMode: resolved.sessionMode } : {}),
            ...(work.images.length ? { images: work.images } : {}),
            ...(attachments.length ? { attachments } : {}),
          });
          turn.sent = true;
          // The delegate has the message, so the chat now runs there, even if the turn was stopped meanwhile.
          session.state = { ...session.state, ...resolved.patch };
          persist(session);
          if (resolved.created) {
            void refreshCommands(session, delegate);
            void publishMetrics(session);
            // The old delegate's work is in the handoff; archiving keeps it readable but out of the way.
            const old = resolved.previous?.delegateId;
            if (old && old !== delegate.id) void api.agents.ref(old).archive().catch(() => undefined);
          }
        } catch (error) {
          finish(session, turn, "failed", describeError(error));
        } finally {
          // A delegate started for a turn that never reached it would sit unused.
          if (resolved?.created && !turn.sent) void resolved.handle.archive().catch(() => undefined);
        }
      }

      function prompt(input: Input<"session.prompt">) {
        const { sessionId, prompt: message } = input;
        const session = sessions.get(sessionId);
        const reject = (reason: string) =>
          emit({
            type: "session.prompt_result",
            sessionId,
            clientMessageId: message.clientMessageId,
            result: { type: "failed", error: { message: reason } },
          });
        if (!session) return reject("Auto session is not open");
        if (!session.agentId) return reject("Auto could not identify its Paseo agent. Reload the auto-router plugin and try again.");
        if (session.active) {
          const turn = session.active;
          if (message.delivery === "steer" && has("prompt.steer") && message.input.type === "message" && turn.sent && turn.delegate) {
            void steer(session, turn, turn.delegate, message);
            return;
          }
          return reject("Auto is still working on the previous message");
        }

        let work: Work;
        let shownText: string;
        if (message.input.type === "command") {
          const { name, arguments: args } = message.input;
          if (name === REROUTE_COMMAND.name) {
            work = { text: "", images: [], attachments: [], reroute: { args, instructions: "" } };
            shownText = `/reroute ${args}`.trim();
          } else {
            if (!session.state.binding) return reject(`Auto has no /${name} command. Send a message first; then the commands of the model it picks are listed here.`);
            shownText = `/${name} ${args}`.trim();
            work = { text: shownText, images: [], attachments: [], command: name };
          }
        } else {
          work = splitContent(message.input.content);
          shownText = work.text;
        }

        const turn: Turn = {
          id: message.clientMessageId,
          dispatched: false,
          sent: false,
          sawStart: false,
          canceled: false,
          permissions: new Set(),
          unshownKinds: new Set(),
        };
        session.active = turn;
        row(session, { id: `user:${turn.id}`, type: "user_message", text: shownText, clientMessageId: turn.id });
        emit({ type: "session.prompt_result", sessionId, clientMessageId: turn.id, result: { type: "turn", turnId: turn.id } });
        emit({ type: "session.turn", sessionId, turnId: turn.id, state: "started" });
        void serial(session, () => runTurn(session, turn, work));
      }

      /** A message sent while the delegate works joins its running turn. */
      async function steer(session: Session, turn: Turn, delegate: AgentHandle, message: ProviderPrompt) {
        const work = splitContent(message.input.type === "message" ? message.input.content : []);
        try {
          await delegate.send(work.text, {
            messageId: message.clientMessageId,
            activeTurnBehavior: "steer",
            ...(work.images.length ? { images: work.images } : {}),
            ...(work.attachments.length ? { attachments: work.attachments } : {}),
          });
          if (current(session, turn)) row(session, { id: `user:${message.clientMessageId}`, type: "user_message", text: work.text, clientMessageId: message.clientMessageId });
          emit({ type: "session.prompt_result", sessionId: session.id, clientMessageId: message.clientMessageId, result: { type: "steer", turnId: turn.id } });
        } catch (error) {
          emit({
            type: "session.prompt_result",
            sessionId: session.id,
            clientMessageId: message.clientMessageId,
            result: { type: "failed", error: { message: `The delegate could not take the message mid-turn: ${describeError(error)}` } },
          });
        }
      }

      /**
       * Pushes a control change to the chat's running model. Option keys (Codex's speed and Plan
       * toggle, OpenCode's Auto-accept) apply now; a mode goes with the next message; a thinking
       * change restarts the model with the next message. Returns the notes to show.
       */
      async function applyToDelegate(session: Session, before: Controls, next: Controls) {
        const binding = session.state.binding;
        const notes: Note[] = [];
        if (!binding || !session.agentId) return { notes, thinkingRestart: session.state.thinkingRestart };
        const api = deps.host();
        const [providers, values] = await Promise.all([knownProviders(api), deps.readSettings()]);
        const provider = providerOf(binding.target);
        const info = providers?.get(provider);
        const modes = providerModesOf(info);
        const optionsOf = (controls: Controls) => ({ ...translateMode(controls.mode, modes).options, ...speedOptions(controls.speed, modes) });
        const was = optionsOf(before) as Record<string, unknown>;
        const patch = Object.fromEntries(Object.entries(optionsOf(next)).filter(([key, value]) => was[key] !== value));
        if (Object.keys(patch).length) await api.agents.ref(binding.delegateId).setOptions(patch);

        if (next.mode !== before.mode) {
          const mode = translateMode(next.mode, modes);
          const native = mode.fallback ? "" : nativeModeLabel(mode, info?.modes ?? []);
          notes.push({
            key: "mode",
            level: mode.fallback ? "warning" : "info",
            message: `Permissions: ${modeLabel(next.mode)}${mode.fallback ? ` (${mode.fallback})` : native ? ` (${native})` : ""}. ${binding.target} uses it from your next message.`,
          });
        }
        if (next.speed !== before.speed && modes.modes.length && !speedApplies(modes)) {
          notes.push({ key: "speed", level: "info", message: `Speed applies to Codex models only, so ${binding.target} keeps its usual speed.` });
        }
        let thinkingRestart = session.state.thinkingRestart;
        if (next.thinking !== before.thinking) {
          const model = info ? modelOf(info, modelIdOf(binding.target)) : undefined;
          const offered = model ? (model.thinkingOptions ?? []).map((option) => option.id) : null;
          const thinking = resolveThinking(next.thinking, boundEntry(values, binding)?.thinking ?? "", offered);
          const label = thinking.id ? (model?.thinkingOptions?.find((option) => option.id === thinking.id)?.label ?? thinking.id) : "the model's default";
          thinkingRestart = (thinking.id ?? "") !== (binding.thinking ?? "");
          notes.push(
            thinkingRestart
              ? {
                  key: "thinking",
                  level: "warning",
                  message: `Thinking: ${label}${thinking.stepDown ? ` (${thinking.stepDown})` : ""}. ${binding.target} cannot change thinking while it runs, so your next message starts a new ${binding.target} chat with ${label}. It gets a summary of this chat, not the full history, so some detail may be lost. Switch back before sending to keep the current one.`,
                }
              : { key: "thinking", level: "info", message: `Thinking: ${label}, which ${binding.target} already uses.` },
          );
        }
        return { notes, thinkingRestart: thinkingRestart || undefined };
      }

      async function configure(input: Input<"session.configure">) {
        const session = sessions.get(input.sessionId);
        if (!session) throw new Error("Auto session is not open");
        const { changes } = input;
        if (changes.model && changes.model !== MODEL_ID) throw new Error("Auto has one model. Use /reroute to choose where this chat runs.");
        const before = session.controls;
        const next: Controls = { ...before };
        if (changes.mode !== undefined) {
          const mode = changes.mode ?? DEFAULT_MODE;
          if (!isMode(mode)) throw new Error(`Auto has no “${mode}” permission mode`);
          next.mode = mode;
        }
        if (changes.thinkingOption !== undefined) {
          const thinking = changes.thinkingOption ?? DEFAULT_THINKING;
          if (!isThinking(thinking)) throw new Error(`Auto has no “${thinking}” thinking level`);
          next.thinking = thinking;
        }
        for (const [key, value] of Object.entries(changes.providerOptions ?? {})) {
          if (key !== SPEED_KEY) throw new Error(`Auto has no “${key}” option`);
          const speed = value ?? DEFAULT_SPEED;
          if (!isSpeed(speed)) throw new Error(`Speed must be one of ${SPEEDS.map((item) => item.label).join(", ")}`);
          next.speed = speed;
        }
        let applied: Awaited<ReturnType<typeof applyToDelegate>>;
        try {
          applied = await applyToDelegate(session, before, next);
        } catch (error) {
          // Nothing changed: the controls keep their values and the chat says why.
          const target = session.state.binding?.target ?? "The model";
          chatNote(session, "warning", `${target} could not change its settings now: ${describeError(error)}`);
          publishConfig(session);
          throw error;
        }
        session.controls = next;
        session.controlsChosen = true;
        session.state = { ...session.state, controls: next, thinkingRestart: applied.thinkingRestart };
        persist(session);
        publishConfig(session);
        for (const item of applied.notes) chatNote(session, item.level, item.message);
      }

      async function interrupt(input: Input<"session.interrupt">) {
        const session = sessions.get(input.sessionId);
        const turn = session?.active;
        if (session && turn) {
          turn.canceled = true;
          if (turn.dispatched && turn.delegate) {
            // The SDK has no interrupt; reload stops the running turn and reopens the delegate.
            await turn.delegate.reload().catch((error: unknown) => {
              note(session, turn, "stop", "warning", `Auto could not stop the delegate: ${describeError(error)}`);
            });
          }
          finish(session, turn, "canceled");
        }
        emit({ type: "request.completed", requestId: input.requestId });
      }

      async function answerPermission(input: Input<"session.permission">) {
        const session = sessions.get(input.sessionId);
        if (!session) return;
        // Every card Auto shows came from a delegate, so an unknown ID is one that already ended.
        const owner = session.permissionOwners.get(input.permissionId);
        const drop = (message: string) => {
          session.permissionOwners.delete(input.permissionId);
          session.active?.permissions.delete(input.permissionId);
          chatNote(session, "warning", message);
          emit({ type: "session.permission_resolved", sessionId: session.id, permissionId: input.permissionId });
        };
        if (!owner) return drop("That approval is no longer pending, so your answer was not sent.");
        try {
          await owner.respondToPermission({ requestId: input.permissionId, response: input.response });
        } catch (error) {
          drop(`Auto could not pass your answer to the delegate: ${describeError(error)}. Open the delegate chat to answer it there.`);
        }
      }

      async function dispatch(input: ProviderInput) {
        switch (input.type) {
          case "catalog":
            emit({
              type: "catalog",
              requestId: input.requestId,
              catalog: {
                models: [
                  {
                    id: MODEL_ID,
                    label: MODEL_LABEL,
                    description: "Routes each chat with your Auto tiers",
                    isDefault: true,
                    thinkingOptions: AUTO_THINKING.map((option) => ({ ...option })),
                    defaultThinkingOptionId: DEFAULT_THINKING,
                  },
                ],
                modes: AUTO_MODES.map((mode) => ({ ...mode })),
                thinkingOptions: AUTO_THINKING.map((option) => ({ ...option })),
                defaultModel: MODEL_ID,
                defaultMode: DEFAULT_MODE,
                defaultThinkingOption: DEFAULT_THINKING,
              },
            });
            return;
          case "sessions":
            emit({ type: "sessions", requestId: input.requestId, sessions: [] });
            return;
          case "session.open":
            open(input);
            return;
          case "session.prompt":
            prompt(input);
            return;
          case "session.permission":
            await answerPermission(input);
            return;
          case "session.interrupt":
            await interrupt(input);
            return;
          case "session.configure": {
            const session = sessions.get(input.sessionId);
            // A change waits for a turn that is still choosing its model, then applies to that model.
            await (session ? serial(session, () => configure(input)) : configure(input));
            emit({ type: "request.completed", requestId: input.requestId });
            return;
          }
          case "session.can_stop_runtime": {
            const session = sessions.get(input.sessionId);
            emit({
              type: "session.can_stop_runtime",
              requestId: input.requestId,
              sessionId: input.sessionId,
              canStop: !session || (!session.active && session.busy === 0),
            });
            return;
          }
          case "session.close": {
            const session = sessions.get(input.sessionId);
            const turn = session?.active;
            if (session && turn) {
              if (turn.dispatched && turn.delegate) void turn.delegate.reload().catch(() => undefined);
              finish(session, turn, "canceled", "Auto closed while the delegate was working");
            }
            sessions.delete(input.sessionId);
            emit({ type: "session.closed", sessionId: input.sessionId });
            emit({ type: "request.completed", requestId: input.requestId });
            return;
          }
          default:
            if ("requestId" in input) {
              emit({ type: "request.failed", requestId: input.requestId, error: { message: `Auto does not support ${input.type}` } });
            }
        }
      }

      return {
        version: 1,
        capabilities,
        async send(input) {
          void dispatch(input).catch((error: unknown) => {
            if ("requestId" in input) {
              emit({ type: "request.failed", requestId: input.requestId, error: { message: describeError(error) } });
            }
          });
        },
        onEvent(listener) {
          listeners.add(listener);
          return () => {
            listeners.delete(listener);
          };
        },
        async close() {
          for (const session of sessions.values()) session.active?.unsubscribe?.();
          sessions.clear();
          listeners.clear();
        },
      };
    },
  };
}
