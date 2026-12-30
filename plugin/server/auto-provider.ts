import { randomUUID } from "node:crypto";
import {
  negotiateProviderCapabilities,
  ProviderEventSchema,
  type ProviderCommand,
  type ProviderEvent,
  type ProviderInput,
  type ProviderMetric,
  type ProviderPrompt,
  type ProviderRegistration,
  type ProviderTimelineItem,
  type ProviderUsage,
} from "@getpaseo/plugin/server/provider";
import { z } from "zod";
import { antigravityQuotaPool, modelIdOf, modelOf, providerMap, providerProblem, quotaState, thresholdOf, type ProviderInfo, type ProviderMap, type UsageMap } from "../shared/catalog";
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
} from "../shared/controls";
import {
  defaultTier,
  FIRST_RUN_REASON,
  findTier,
  firstRunCandidates,
  isUnconfigured,
  isUndecided,
  matchTier,
  messageSize,
  parseReroute,
  planExplicit,
  planNext,
  planReroute,
  planMatched,
  planTier,
  providerOf,
  routeNote,
  tierMatches,
  undecidedFallback,
  type Candidate,
  type ChosenBy,
  type PlanOptions,
  type RoutePlan,
  type TierChoice,
} from "../shared/routing";
import { AUTO_PROVIDER_ID, type Entry, type RoutingValues, type Tier } from "../shared/settings";
import { classifierReady, classifierSlow, classifierTiers, classify, warmClassifier, type Verdict } from "./classifier";
import {
  AGENT_ID_ENV,
  CHAT_ENV,
  controlsFrom,
  DELEGATE_ENV,
  DELEGATE_METADATA_KEY,
  describeError,
  isQuotaExhaustion,
  mapPermission,
  metricsOf,
  ownConfig,
  providerModesOf,
  splitContent,
  usageOf,
  type Work,
} from "./convert";
import { buildHandoff, handoffIsFull, type HandoffEntry } from "./handoff";
import { HostReadings } from "./readings";
import { TimelineRelay } from "./relay";
import type { RecordEvent, RouteEvent } from "./route-log";
import { stopTurn } from "./sdk";
import type { AgentHandle, DelegateEvent, PaseoApi, SendAttachment } from "./types";

export { AGENT_ID_ENV, DELEGATE_METADATA_KEY, delegateRoute } from "./convert";

const MODEL_ID = "auto";
const MODEL_LABEL = "Auto";
/** Timeline rows read at a time for a handoff summary, and how many reads one summary may take. */
const HANDOFF_PAGE = 200;
const HANDOFF_PAGES = 10;
/** Earlier model sessions a chat can go back to, and for how long. */
const PARKED_LIMIT = 5;
const PARKED_FOR_MS = 24 * 60 * 60 * 1_000;
const CONTINUE_PROMPT = "Continue the conversation from the handoff summary.";
const QUOTA_RESUME_PROMPT = "The previous delegate stopped after exhausting its quota. Read the chat summary and interrupted request. First inspect the current workspace and existing changes, then continue only the work that remains. Verify what already ran before repeating any action.";
const THINKING_REASON = "thinking changed";
const FIRST_REQUEST_LIMIT = 4_000;
const HOUR_MS = 60 * 60 * 1_000;
/** How long a chat waits for a provider that is still loading, and how often it looks. */
const MODES_WAIT_MS = 30_000;
const MODES_POLL_MS = 100;
/** An Ask chat only needs the provider's thinking levels and earlier sessions, so it waits less and then goes on. */
const ASK_WAIT_MS = 10_000;
/** Messages shorter than this skip the escalation check: "ok", "continue", "run the tests". */
const ESCALATE_MIN_CHARS = 40;
const ESCALATE_MIN_WORDS = 6;
/** The check waits this long at most; past it the chat keeps its model. */
const ESCALATE_TIMEOUT_MS = 4_000;
/** After this many checks in a row that changed nothing, only every few messages are checked. */
const ESCALATE_STAYS = 3;
const ESCALATE_PAUSE = 5;
const REROUTE_COMMAND: ProviderCommand = {
  name: "reroute",
  description: "Move this chat to the next model in its tier, another tier, or a provider, with a handoff summary",
  argumentHint: "[tier | provider/model] [instructions]",
};

const BindingSchema = z.object({
  target: z.string(),
  reason: z.string(),
  delegateId: z.string(),
  // Absent for chats routed by v0.1, which had no tiers.
  tierId: z.string().optional(),
  entryId: z.string().optional(),
  thinking: z.string().optional(),
});
const ParkedSchema = z.object({
  /** `provider/model`, never a bare provider. */
  model: z.string(),
  thinking: z.string(),
  delegateId: z.string(),
  /** What happened in the chat from this time on is news to the delegate. */
  leftAt: z.number(),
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
  lastActivityAt: z.number().optional(),
  taskRequest: z.string().optional(),
  lastRequest: z.string().optional(),
  /** Tiers whose escalation the user declined, so Auto does not ask again for them. */
  escalationDeclined: z.array(z.string()).optional(),
  /** Harder-tier checks in a row that kept the model, and messages left to pass unchecked. */
  escalationPace: z.object({ stays: z.number(), skip: z.number() }).optional(),
  /** Archived delegates this chat ran on before, newest first, so a move back keeps their history. */
  parked: z.array(ParkedSchema).optional(),
  /** The last tier Auto picked itself, to tell the user's first move away from it. */
  choice: z
    .object({
      tierId: z.string(),
      tier: z.string(),
      method: z.enum(["keyword", "pattern", "classifier", "default"]),
      keyword: z.string().optional(),
      /** Messages sent since, counting the one Auto picked it for. */
      messages: z.number(),
      /** The user has moved to another tier since, so later moves say nothing about this choice. */
      moved: z.boolean().optional(),
    })
    .optional(),
});
type Binding = z.infer<typeof BindingSchema>;
type Parked = z.infer<typeof ParkedSchema>;
type Persisted = z.infer<typeof PersistedSchema>;
type Input<T extends ProviderInput["type"]> = Extract<ProviderInput, { type: T }>;

type RouteChoice = "keep" | "switch" | "cancel";

interface Turn {
  id: string;
  startedAt: number;
  delegate?: AgentHandle;
  binding?: Binding;
  tierName?: string;
  /** The tier picked for the message, before any of its models had started. */
  planned?: Tier;
  /** Subscribed and about to send: the delegate's events now belong to this turn. */
  dispatched: boolean;
  /** The delegate accepted the message. */
  sent: boolean;
  /** When a model first had the message: it accepted it, or its first event for the turn came sooner. */
  sentAt?: number;
  usage?: ProviderUsage;
  sawStart: boolean;
  /** Stopped, by the user or because nothing follows it any more: a delegate that takes the message later is stopped too. */
  canceled: boolean;
  /** Ended because Paseo closed the session, which says nothing about the turn. */
  closed?: boolean;
  /** The last stop asked for, so that two never overlap: one may reload the session. */
  stopping?: Promise<void>;
  /** The delegate's own ID for this turn, from its first `turn_started`. */
  delegateTurnId?: string;
  /** A turn the delegate was already running when this one began; its events are not this turn's. */
  staleTurnId?: string;
  permissions: Set<string>;
  routeChoice?: { id: string; resolve(choice: RouteChoice): void };
  resumeOnQuota?: boolean;
  recoveryAttempted?: boolean;
  unsubscribe?: () => void;
  unshownKinds: Set<string>;
  /** When the delegate last sent this turn an event; the watchdog looks only after a quiet spell. */
  lastEventAt: number;
  /** Checks in a row that found the delegate idle while this turn waited for its end. */
  idleChecks: number;
  watchdog?: ReturnType<typeof setInterval>;
}

interface Session {
  id: string;
  agentId?: string;
  cwd: string;
  title?: string;
  /** The instructions and MCP servers the chat was created with, which new delegates get too. */
  own: ReturnType<typeof ownConfig<NonNullable<Input<"session.open">["config"]["mcpServers"]>[string]>>;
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
  /** The delegate's ID for the last turn that ended, so an event of it that comes late is dropped. */
  endedTurnId?: string;
  /** The delegate's IDs for turns that were stopped. Nothing more of them is shown. */
  stoppedTurnIds: Set<string>;
}

interface Note {
  key: string;
  level: "info" | "warning";
  message: string;
}

export interface AutoProviderDependencies {
  host(): PaseoApi;
  readSettings(): Promise<RoutingValues>;
  /** How often a running turn with no delegate events checks on its delegate. */
  watchIntervalMs?: number;
  /** How long to wait for a loading provider's modes. */
  modesWaitMs?: number;
  /** Records routing decisions, without message text. */
  record?: RecordEvent;
}

/** A delegate ready for a message, new or one the chat used before. */
interface Started {
  handle: AgentHandle;
  candidate: Candidate;
  /** `provider/model`, also when the candidate names only a provider. */
  model: string;
  failed: RoutePlan["skipped"];
  notes: string[];
  /** Set when this is an earlier delegate: when it last had the whole chat. */
  leftAt?: number;
  sessionMode?: string;
}

interface Handoff {
  attachment: SendAttachment;
  chars: number;
  userMessages: number;
}
type RouteCause = Extract<RouteEvent, { type: "route" }>["cause"];

/** Long enough that a busy delegate is never checked, short enough that a stuck chat is noticed. */
export const WATCH_INTERVAL_MS = 20_000;
/** Idle readings in a row before Auto decides it missed the end of a turn. */
const IDLE_CHECKS = 2;

function agentIdOf(session: Session): string {
  if (!session.agentId) throw new Error("Auto could not identify its Paseo agent");
  return session.agentId;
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

      function releaseDelegateEvents(session: Session, turn: Turn) {
        clearInterval(turn.watchdog);
        turn.watchdog = undefined;
        turn.unsubscribe?.();
        turn.unsubscribe = undefined;
        for (const permissionId of turn.permissions) {
          session.permissionOwners.delete(permissionId);
          emit({ type: "session.permission_resolved", sessionId: session.id, permissionId });
        }
        turn.permissions.clear();
      }

      async function recordTurn(session: Session, turn: Turn, outcome: "completed" | "failed" | "stopped") {
        const { binding, sentAt, tierName, delegate, planned } = turn;
        const event: RouteEvent = {
          type: "turn",
          outcome,
          ...(binding && sentAt !== undefined
            ? { ...(tierName && binding.tierId ? { tier: tierName, tierId: binding.tierId } : {}), model: binding.target, ms: Date.now() - sentAt }
            // None of the tier's models could take the message, which is that tier's failure.
            : outcome === "failed" && planned ? { tier: planned.name, tierId: planned.id } : {}),
        };
        let { usage } = turn;
        // Codex, ACP agents and plugin providers report usage apart from the turn's end, and Paseo keeps
        // it on the agent. After a failed or stopped turn it could be an earlier turn's, so it is left out.
        if (!usage && outcome === "completed" && delegate) {
          usage = usageOf((await delegate.refresh().catch(() => null))?.agent.lastUsage);
        }
        record(session, { ...event, ...(usage ? { usage } : {}) });
      }

      function finish(session: Session, turn: Turn, state: "completed" | "canceled" | "failed", message?: string, metrics: ProviderMetric[] = []) {
        if (session.active !== turn) return;
        session.active = undefined;
        if (turn.delegateTurnId) {
          session.endedTurnId = turn.delegateTurnId;
          if (state === "canceled") session.stoppedTurnIds.add(turn.delegateTurnId);
        }
        turn.routeChoice?.resolve("cancel");
        turn.routeChoice = undefined;
        if (turn.sent && session.state.binding?.delegateId === turn.binding?.delegateId) {
          session.state = { ...session.state, lastActivityAt: Date.now() };
          persist(session);
        }
        releaseDelegateEvents(session, turn);
        if (!turn.closed) void recordTurn(session, turn, state === "canceled" ? "stopped" : state);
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
        // Each such delegate would make another, without end.
        if (input.config.env?.[DELEGATE_ENV] === "1") throw new Error("Auto cannot be the delegate of an Auto chat. Pick a real model for this route.");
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
          own: ownConfig(input.config, input.config.env?.[CHAT_ENV]),
          state,
          controls: controls ?? { ...DEFAULT_CONTROLS },
          // A new chat starts from the defaults; a chat routed before Auto had controls mirrors its delegate.
          controlsChosen: controls !== undefined || !state.binding,
          lock: Promise.resolve(),
          busy: 0,
          permissionOwners: new Map(),
          delegateCommands: [],
          warnedDisabled: false,
          stoppedTurnIds: new Set(),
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
        void prewarm();
        if (agentId && state.binding) {
          const delegate = safeRef(state.binding.delegateId);
          if (delegate) void refreshCommands(session, delegate);
          void publishMetrics(session);
        }
        // Paseo owns the Auto chat's history, so there is nothing to replay.
        emit({ type: "session.ready", requestId: input.requestId, sessionId: input.sessionId });
      }

      /** A chat on screen may soon ask the classifier; a helper that waited too long is replaced now. */
      async function prewarm() {
        try {
          const api = deps.host();
          const values = await deps.readSettings();
          if (values.classifier.mode === "model") warmClassifier(api, values, await knownProviders(api));
        } catch {
          // The question starts a helper itself.
        }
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
          const provider = providerOf(binding.target);
          const modes = providerModesOf(provider, providers?.get(provider));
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

      const readings = new HostReadings();
      const knownProviders = (api: PaseoApi) => readings.providers(api);
      const currentUsage = (api: PaseoApi) => readings.usageNow(api);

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
        const modes = providerModesOf(candidate.provider, info);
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

      /** Archives a delegate that was started for a turn which no longer wants it. */
      const discard = (started: Started | null) => void started?.handle.archive().catch(() => undefined);

      /**
       * An earlier delegate of this chat on the same model and thinking, reopened with its history.
       * No message goes with reopening, so any problem here just means a new delegate is started.
       */
      async function reopenParked(api: PaseoApi, session: Session, start: ReturnType<typeof delegateConfig>, provider: string): Promise<Pick<Started, "handle" | "leftAt" | "sessionMode" | "candidate"> | null> {
        // A session started before the provider's thinking levels were known runs at the model's own
        // default, which is fine unless the user has asked for a level.
        const fits = (thinking: string) =>
          thinking === start.candidate.thinking || (thinking === "" && session.controls.thinking === DEFAULT_THINKING);
        const parked = session.state.parked?.find((item) =>
          item.model === provider && fits(item.thinking) && Date.now() - item.leftAt < PARKED_FOR_MS);
        // Without a mode to ask for, the delegate could run with permissions the chat no longer has.
        const mode = start.config.modeId;
        if (!parked || !mode) return null;
        let handle: AgentHandle | undefined;
        try {
          handle = api.agents.ref(parked.delegateId);
          const before = await handle.refresh();
          // Not archived means someone reopened it for themselves; it is no longer this chat's to use.
          if (!before?.agent.archivedAt) return null;
        } catch {
          return null;
        }
        try {
          const agent = (await handle.reload())?.agent;
          if (!agent || agent.archivedAt || (agent.model && agent.model !== modelIdOf(provider))) throw new Error("not usable");
          const options = start.config.options as Record<string, unknown> | undefined;
          const now = (agent.options ?? {}) as Record<string, unknown>;
          const patch = Object.fromEntries(Object.entries(options ?? {}).filter(([key, value]) => now[key] !== value));
          if (Object.keys(patch).length) await handle.setOptions(patch);
          const candidate = parked.thinking === start.candidate.thinking
            ? start.candidate
            : { ...start.candidate, thinking: parked.thinking, label: start.candidate.target };
          return { handle, candidate, leftAt: parked.leftAt, ...(mode !== agent.currentModeId ? { sessionMode: mode } : {}) };
        } catch {
          void handle.archive().catch(() => undefined);
          return null;
        }
      }

      /**
       * The host's providers once `provider` has reported its modes. Right after the daemon starts
       * they are still loading, and a delegate created then runs in the provider's default mode,
       * whatever the chat's permissions say, without the thinking level a chat should have, and cannot
       * return to an earlier session. Ask is the default mode, so it waits less and is never refused.
       */
      async function providersWithModes(api: PaseoApi, session: Session, turn: Turn, provider: string, providers: ProviderMap | null, until: number): Promise<{ providers: ProviderMap | null; blocked?: string }> {
        const mode = session.controls.mode;
        const loading = (map: ProviderMap | null) => {
          const info = map?.get(provider);
          // An Ask chat loses nothing certain when the provider is not listed at all.
          if (!info) return mode !== DEFAULT_MODE;
          return info.status === "loading" && !info.modes?.length;
        };
        if (!loading(providers)) return { providers };
        if (mode === DEFAULT_MODE) until = Math.min(until, Date.now() + ASK_WAIT_MS);
        const pause = () => new Promise<undefined>((done) => setTimeout(() => done(undefined), Math.max(0, Math.min(MODES_POLL_MS, until - Date.now()))));
        let read: Promise<Awaited<ReturnType<typeof api.providers.snapshot>> | null> | undefined;
        while (loading(providers) && Date.now() < until && current(session, turn)) {
          read ??= api.providers.snapshot().catch(() => null);
          // A read that hangs must not outlast the deadline or a canceled turn.
          const snapshot = await Promise.race([read, pause()]);
          if (snapshot === undefined) continue;
          read = undefined;
          if (snapshot) providers = providerMap(snapshot.entries as ProviderInfo[]);
          if (loading(providers)) await pause();
        }
        // Full access and Plan would not be what was asked for without the modes.
        if (loading(providers) && (mode === "full-access" || mode === "plan")) {
          // Returned, not thrown: the next candidate is checked against what was read here.
          return { providers, blocked: `${provider} has not reported its permission modes yet, so ${modeLabel(mode)} cannot be applied. Send your message again in a moment.` };
        }
        return { providers };
      }

      /**
       * Creates a delegate with the chat's instructions and MCP servers. When the host says it cannot
       * take the servers, it is created once more without the chat's configuration. Any other error
       * may quote that configuration, secrets included, so its message is not passed on.
       */
      async function createDelegate(api: PaseoApi, session: Session, turn: Turn, options: Parameters<PaseoApi["agents"]["create"]>[0]) {
        if (!session.own.systemPrompt && !session.own.mcpServers) return { handle: await api.agents.create(options), notes: [] as string[] };
        let reason: string;
        try {
          return { handle: await api.agents.create({ ...options, config: { ...options.config!, ...session.own } }), notes: [] as string[] };
        } catch (error) {
          const message = describeError(error);
          if (/does not support MCP servers/.test(message)) reason = "this provider takes no MCP servers";
          else if (/MCP server '.+' from plugin .+ collides with/.test(message)) reason = "a plugin adds an MCP server with the same name as one of them";
          else reason = "";
          if (!reason || !current(session, turn)) {
            throw new Error("Paseo could not create it with the chat's system prompt and MCP servers (details are withheld, as they can repeat their secrets)");
          }
        }
        return {
          handle: await api.agents.create({ ...options, idempotencyKey: `${options.idempotencyKey}:plain` }),
          notes: [`It started without the chat's system prompt and MCP servers: ${reason}.`],
        };
      }

      async function startDelegate(api: PaseoApi, session: Session, turn: Turn, plan: RoutePlan, providers: ProviderMap | null): Promise<Started | null> {
        const failed: RoutePlan["skipped"] = [];
        // One wait for the whole attempt, however many candidates are still loading.
        const modesDeadline = Date.now() + (deps.modesWaitMs ?? MODES_WAIT_MS);
        const providersAtPlan = providers;
        for (const planned of plan.candidates) {
          if (!current(session, turn)) return null;
          let candidate = planned;
          try {
            const waited = await providersWithModes(api, session, turn, planned.provider, providers, modesDeadline);
            providers = waited.providers;
            if (!current(session, turn)) return null;
            if (waited.blocked) throw new Error(waited.blocked);
            // A wait reads the providers again, and any candidate may be unavailable by now.
            const problem = providers === providersAtPlan ? null : providerProblem(providers, planned.provider);
            if (problem) throw new Error(problem);
            const provider = await resolveModel(api, planned.target, providers?.get(planned.provider)?.models);
            const start = delegateConfig(session, planned, provider, providers);
            candidate = start.candidate;
            const parked = await reopenParked(api, session, start, provider);
            if (parked) {
              return { ...parked, model: provider, failed, notes: [...start.notes, "It continues its earlier session in this chat, with a summary of what happened since."] };
            }
            if (!current(session, turn)) return null;
            // No prompt goes with creation, so a failure here cannot have delivered the message.
            const { handle, notes } = await createDelegate(api, session, turn, {
              parent: agentIdOf(session),
              cwd: session.cwd,
              title: `Auto · ${candidate.target}`,
              idempotencyKey: `${session.state.key}:${turn.id}:${candidate.target}:${candidate.thinking}:${session.controls.mode}:${session.controls.speed}`,
              config: start.config,
              metadata: { [DELEGATE_METADATA_KEY]: { target: provider, ...(candidate.tierId ? { tierId: candidate.tierId } : {}) } },
            });
            return { handle, candidate, model: provider, failed, notes: [...start.notes, ...notes] };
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

      /**
       * The chat's rows for a summary, oldest first: page by page until the summary would be full,
       * or back to `since`. One page can be nothing but tool calls, so its size alone never decides.
       */
      async function chatHistory(api: PaseoApi, session: Session, budgetChars: number, since?: number): Promise<{ entries: HandoffEntry[]; hasOlder: boolean }> {
        const timeline = api.agents.ref(agentIdOf(session)).timeline;
        let page = await timeline.refetch({ direction: "tail", limit: HANDOFF_PAGE });
        let rows = page.entries;
        const reached = () => since !== undefined && rows.length > 0 && Date.parse(rows[0]!.timestamp) < since;
        for (let read = 1; read < HANDOFF_PAGES && page.hasOlder && page.startCursor && !reached(); read++) {
          // Tool rows keep their `detail`, so the summary can say what each tool acted on.
          if (handoffIsFull(rows.map(({ item }) => item as HandoffEntry), budgetChars)) break;
          // Newer rows are already a usable summary, so an older page that cannot be read is left out.
          const older = await timeline.refetch({ direction: "before", cursor: page.startCursor, limit: HANDOFF_PAGE }).catch(() => null);
          if (!older || older.entries.length === 0) break;
          page = older;
          rows = [...older.entries, ...rows];
        }
        if (since === undefined) return { entries: rows.map(({ item }) => item as HandoffEntry), hasOlder: page.hasOlder };
        return {
          entries: rows.filter((row) => Date.parse(row.timestamp) >= since).map(({ item }) => item as HandoffEntry),
          hasOlder: page.hasOlder && !reached(),
        };
      }

      async function handoffFor(
        api: PaseoApi,
        session: Session,
        values: RoutingValues,
        fromTarget: string | null,
        toTarget: string,
        currentText: string,
        { turnId, interruptedRequest, since }: { turnId?: string; interruptedRequest?: string; since?: number } = {},
      ): Promise<Handoff | null> {
        const { entries, hasOlder } = await chatHistory(api, session, values.handoffBudgetChars, since);
        // The current message reaches the delegate as its prompt, not as history. Its row is known by
        // its ID: the text Auto gets can hold more than the row, such as inlined text attachments.
        const sent = entries.findIndex((entry) => entry.type === "user_message" && turnId !== undefined && (entry.messageId === turnId || entry.clientMessageId === turnId));
        if (sent >= 0) entries.splice(sent, 1);
        else {
          // A row with no client ID, which is what the turn ID would match, can only be known by its text.
          const last = entries.at(-1);
          if (last?.type === "user_message" && !last.clientMessageId && last.text?.trim() === currentText.trim()) entries.pop();
        }
        const handoff = buildHandoff({
          entries,
          hasOlder,
          returning: since !== undefined,
          ...(session.state.firstRequest ? { firstRequest: session.state.firstRequest } : {}),
          fromTarget,
          toTarget,
          title: session.title,
          cwd: session.cwd,
          budgetChars: values.handoffBudgetChars,
          interruptedRequest,
        });
        if (!handoff) return null;
        return {
          // Paseo puts chat history ahead of the message; other attachments follow it.
          attachment: { type: "text", mimeType: "text/plain", title: "Auto handoff", contextKind: "chat_history", text: handoff.text } as SendAttachment,
          chars: handoff.text.length,
          userMessages: handoff.userMessages,
        };
      }

      /** The settings entry a chat is bound to, by ID, or by target for chats routed by v0.1 rules. */
      function boundEntry(values: RoutingValues, binding: Binding): Entry | undefined {
        const entries = values.tiers.flatMap((tier) => tier.entries);
        if (binding.entryId) return entries.find((entry) => entry.id === binding.entryId);
        // A target chosen by name with /reroute belongs to no entry.
        if (binding.tierId || binding.reason === "chosen with /reroute") return undefined;
        return entries.find((entry) => (entry.model ? `${entry.provider}/${entry.model}` : entry.provider) === binding.target);
      }

      /** Describe a quota warning once per window. */
      function quotaNote(session: Session, values: RoutingValues, binding: Binding, model: string, usageNow: UsageMap | null): { detail: string; note: Note; warned: string[]; stay: boolean; usedPct: number; resetsAt?: string } | null {
        const entry = boundEntry(values, binding);
        const provider = providerOf(binding.target);
        const state = quotaState(usageNow, { provider, model }, entry ? thresholdOf(entry, values.quotaThreshold) : values.quotaThreshold);
        if (state.level !== "over" || !state.peak) return null;
        const stay = state.resetsSoon === true;
        // Staying for a reset does not use up the warning, in case the limit gets close before then.
        const key = `${provider}:${state.peak.id}:${state.peak.resetsAt ?? ""}${stay ? ":stay" : ""}`;
        if (session.state.quotaWarned?.includes(key)) return null;
        const detail = `${binding.target} is at ${Math.round(state.peak.usedPct)}% of its ${state.peak.label} limit${state.resets ? `, which ${state.resets}` : ""}.`;
        return {
          detail,
          stay,
          usedPct: Math.round(state.peak.usedPct),
          ...(state.peak.resetsAt ? { resetsAt: state.peak.resetsAt } : {}),
          warned: [...(session.state.quotaWarned ?? []), key].slice(-20),
          note: {
            key: "quota",
            level: "warning",
            message: `${detail} This chat stays on it${stay ? " until then" : ""}; use /reroute to move to the next model.`,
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

      function planFor(values: RoutingValues, work: Work, previous: Binding | undefined, options: PlanOptions, providers: ProviderMap | null, notes: Note[], match: (text: string) => TierChoice): RoutePlan {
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
          work.reroute.names = request.target ? "target" : request.tier ? "tier" : undefined;
          if (request.target) return planExplicit(request.target, options);
          if (request.tier) return planReroute(values, request.tier, previous, options);
          if (previous) return planNext(values, previous, options);
          return planMatched(values, match(request.instructions), options);
        }
        // A replacement for a lost delegate stays in the chat's tier, or the default tier if that one was removed.
        if (previous?.tierId) {
          const tier = findTier(values, previous.tierId);
          if (tier) return planTier(values, tier, "this chat's tier", options);
          if (values.tiers.length) return planTier(values, defaultTier(values), "this chat's tier was removed, so it uses the default tier", options);
        }
        return planMatched(values, match(work.text), options);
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

      function askRouteChoice(
        session: Session,
        turn: Turn,
        from: string,
        to: string,
        reason: string,
        copy?: { title: string; description: string; keep: string; switchLabel: string },
      ): Promise<RouteChoice> {
        return new Promise((resolve) => {
          const id = `route-${randomUUID()}`;
          turn.routeChoice = { id, resolve };
          turn.permissions.add(id);
          emit({
            type: "session.permission",
            sessionId: session.id,
            request: {
              id,
              name: "Auto Router",
              kind: "other",
              title: copy?.title ?? "Keep the model or switch?",
              description: copy?.description ?? `${reason} Keep ${from} or send this message to ${to} with a chat summary.`,
              actions: [
                { id: "keep", label: copy?.keep ?? "Keep current model", behavior: "allow", variant: "primary" },
                { id: "switch", label: copy?.switchLabel ?? "Switch model", behavior: "allow", variant: "secondary" },
                { id: "cancel", label: "Cancel message", behavior: "deny", variant: "secondary" },
              ],
            },
          });
        });
      }

      async function proposeRoute(
        api: PaseoApi,
        session: Session,
        turn: Turn,
        work: Work,
        values: RoutingValues,
        options: PlanOptions,
        binding: Binding,
        currentModel: string,
        quota: ReturnType<typeof quotaNote>,
        patch: Partial<Persisted>,
      ): Promise<{ plan: RoutePlan; reason: string; about: "new-task" | "harder-tier" | "over-quota"; escalation?: { tier: Tier; why: string; automatic: boolean } } | undefined> {
        if (!work.text || work.command) return;
        const asks = has("permission");
        if (!asks && values.escalate !== "auto" ) return;
        const isCurrent = (candidate: Candidate) => candidate.target === binding.target ||
          (candidate.provider === providerOf(binding.target) && (
            modelIdOf(candidate.target) || modelOf(options.providers?.get(candidate.provider), "")?.id
          ) === currentModel);
        const { lastActivityAt, lastRequest, taskRequest, firstRequest } = session.state;
        if (
          asks && values.idleRouteHours > 0 && values.classifier.mode === "model" && lastRequest &&
          lastActivityAt !== undefined && Date.now() - lastActivityAt >= values.idleRouteHours * HOUR_MS &&
          !skipSlow(session, values, "new-task")
        ) {
          const verdict = await classify({
            api, values, providers: options.providers ?? null, text: work.text,
            resume: { task: taskRequest ?? firstRequest ?? lastRequest, lastRequest },
          });
          recordVerdict(session, values, "new-task", verdict);
          if (!current(session, turn)) return;
          if (verdict.tier) {
            patch.taskRequest = work.text.slice(0, FIRST_REQUEST_LIMIT);
            const plan = planTier(values, verdict.tier, `new task after inactivity · ${verdict.reason}`, options);
            const best = plan.candidates[0];
            if (best && best.quota?.level !== "over" && !isCurrent(best)) {
              return { plan: { ...plan, candidates: [best] }, about: "new-task", reason: `The classifier identified a new task for ${verdict.tier.name}.` };
            }
          }
        }
        const tier = findTier(values, binding.tierId);
        const escalation = await proposeEscalation(api, session, turn, work, values, options, binding, tier, asks, patch);
        if (escalation) return escalation;
        if (!current(session, turn)) return;
        // Within the hour the model has room again, and a move would cost the chat its context.
        if (!asks || !values.askOnQuota || !quota || quota.stay || !tier) return;
        const plan = planTier(values, tier, "current model is over its usage limit", options);
        const alternative = plan.candidates.find((candidate) => candidate.tierId === tier.id && candidate.quota?.level === "ok" && !isCurrent(candidate));
        if (alternative) return { plan: { ...plan, candidates: [alternative] }, about: "over-quota", reason: quota.detail };
      }

      /**
       * A strict, per-message check: when the classifier is clearly sure the message needs a tier
       * ranked above the chat's own, propose it. Short messages, chats already on the top tier and
       * tiers the user declined skip the classifier call. So does a message that would have to wait
       * for a helper to start, and, after several checks in a row that changed nothing, most messages
       * unless they match a harder tier's own keywords.
       */
      async function proposeEscalation(
        api: PaseoApi,
        session: Session,
        turn: Turn,
        work: Work,
        values: RoutingValues,
        options: PlanOptions,
        binding: Binding,
        tier: Tier | undefined,
        asks: boolean,
        patch: Partial<Persisted>,
      ): Promise<{ plan: RoutePlan; reason: string; about: "harder-tier"; escalation: { tier: Tier; why: string; automatic: boolean } } | undefined> {
        if (values.escalate === "off" || values.classifier.mode !== "model" || !tier) return;
        if (values.escalate === "ask" && !asks) return;
        const text = work.text.trim();
        const size = messageSize(text);
        if (size.chars < ESCALATE_MIN_CHARS || size.words < ESCALATE_MIN_WORDS) return;
        const rank = values.tiers.findIndex((candidate) => candidate.id === tier.id);
        const usable = new Set(classifierTiers(values).map((candidate) => candidate.id));
        const declined = new Set(session.state.escalationDeclined ?? []);
        // Tiers are listed hardest first, so the ones above this chat's tier are the harder ones.
        const harder = values.tiers.slice(0, rank).filter((candidate) => usable.has(candidate.id) && !declined.has(candidate.id));
        if (harder.length === 0) return;
        const pace = session.state.escalationPace ?? { stays: 0, skip: 0 };
        if (pace.skip > 0 && !harder.some((candidate) => tierMatches(values, candidate, text))) {
          patch.escalationPace = { ...pace, skip: pace.skip - 1 };
          record(session, { type: "classify", purpose: "harder-tier", outcome: "paused" });
          return;
        }
        if (skipSlow(session, values, "harder-tier")) return;
        if (!classifierReady(api, values, options.providers ?? null)) {
          record(session, { type: "classify", purpose: "harder-tier", outcome: "not-ready" });
          return;
        }
        const { lastRequest } = session.state;
        const verdict = await classify({
          api, values, providers: options.providers ?? null, text,
          escalate: { current: tier, harder, ...(lastRequest ? { previousRequest: lastRequest } : {}) },
          timeoutMs: ESCALATE_TIMEOUT_MS, coldTimeoutMs: ESCALATE_TIMEOUT_MS,
        });
        recordVerdict(session, values, "harder-tier", verdict);
        if (!current(session, turn)) return;
        if (!verdict.tier) {
          const stays = pace.stays + 1;
          patch.escalationPace = { stays, skip: stays >= ESCALATE_STAYS ? ESCALATE_PAUSE : 0 };
          return;
        }
        patch.escalationPace = undefined;
        const target = verdict.tier;
        const plan = planTier(values, target, `harder task · ${verdict.why || verdict.reason}`, options);
        const best = plan.candidates[0];
        if (!best || best.quota?.level === "over" || best.target === binding.target) return;
        const why = verdict.why ? ` (${verdict.why})` : "";
        return {
          plan: { ...plan, candidates: [best] },
          about: "harder-tier",
          reason: `This message looks like ${target.name} work${why}.`,
          escalation: { tier: target, why: verdict.why ?? "", automatic: values.escalate === "auto" },
        };
      }

      const record = (session: Session, event: RouteEvent) =>
        deps.record?.({ ...event, ...(session.agentId ? { chat: session.agentId } : {}) });

      /** True when the classifier keeps timing out, so a check the chat can do without is skipped. */
      function skipSlow(session: Session, values: RoutingValues, purpose: "new-task" | "harder-tier"): boolean {
        if (!classifierSlow(values)) return false;
        record(session, { type: "classify", purpose, outcome: "slow" });
        return true;
      }

      function recordVerdict(session: Session, values: RoutingValues, purpose: "first-message" | "new-task" | "harder-tier", verdict: Verdict) {
        const { provider, model } = values.classifier;
        record(session, {
          type: "classify",
          purpose,
          outcome: verdict.tier ? "answered" : verdict.answered ? "stay" : "failed",
          model: model ? `${provider}/${model}` : provider,
          ...(verdict.tier ? { tier: verdict.tier.name } : {}),
          ms: verdict.ms,
          cold: verdict.cold,
        });
      }

      interface Resolved {
        handle: AgentHandle;
        binding: Binding;
        tierName?: string;
        /** A new delegate, which is archived again unless it accepts the message. */
        created: boolean;
        previous?: Binding;
        /** When `previous` last had the whole chat, if the chat can go back to it. */
        previousLeftAt?: number;
        /** Its `provider/model`, since a binding may name only the provider. */
        previousModel?: string;
        started?: Started;
        cause?: RouteCause;
        /** Who picked the tier with this message, and how, for the log. */
        chosen?: Pick<Extract<RouteEvent, { type: "route" }>, "fromTier" | "fromTierId" | "chosenBy" | "method" | "keyword" | "move">;
        /** Models passed over before this one. */
        skipped?: number;
        handoff: Handoff | null;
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
        turn.resumeOnQuota = values.resumeOnQuota && !work.command && !work.reroute;
        const previous = session.state.binding;
        const options: PlanOptions = { hasImages: work.images.length > 0, providers, usage: usageNow };
        let approved: { plan: RoutePlan; started: Started; handoff: Handoff | null; cause: RouteCause; by?: "auto" | "user" } | undefined;
        /** The chat's current model, once its delegate is known to be there. */
        let previousModel: string | undefined;
        const modelNow = (binding: Binding, model: string | null | undefined) => (model ? `${providerOf(binding.target)}/${model}` : binding.target);
        const notes: Note[] = [];
        const patch: Partial<Persisted> = {};
        // A bare /reroute sends no message of the user's.
        const countMessage = () => {
          const { choice } = session.state;
          if (choice && (!work.reroute || work.reroute.instructions)) patch.choice = { ...choice, messages: choice.messages + 1 };
        };
        countMessage();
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
        if (previous && (work.reroute || restart)) {
          const agent = (await api.agents.ref(previous.delegateId).refresh().catch(() => null))?.agent;
          if (agent && !agent.archivedAt) previousModel = modelNow(previous, agent.model);
        }
        if (previous && !work.reroute && !restart) {
          // A missing delegate can be replaced automatically. An available one requires approval
          // before an optional switch.
          const handle = api.agents.ref(previous.delegateId);
          const refreshed = await handle.refresh();
          if (refreshed && !refreshed.agent.archivedAt) {
            const currentModel = refreshed.agent.model || modelIdOf(previous.target);
            const quota = quotaNote(session, values, previous, currentModel, usageNow);
            previousModel = modelNow(previous, refreshed.agent.model);
            const staleTurnId = refreshed.agent.activeTurn?.turnId;
            const proposal = staleTurnId ? undefined : await proposeRoute(api, session, turn, work, values, options, previous, currentModel, quota, patch);
            if (!current(session, turn)) return null;
            if (proposal) {
              const target = proposal.plan.candidates[0]!.target;
              const esc = proposal.escalation;
              const choice: RouteChoice = esc?.automatic
                ? "switch"
                : await askRouteChoice(
                    session, turn, previous.target, target, proposal.reason,
                    esc && {
                      title: `This task looks harder than ${findTier(values, previous.tierId)?.name ?? "this tier"}`,
                      description: `${proposal.reason} Switch to ${esc.tier.name} (${target}) with a chat summary, or send it to ${previous.target}.`,
                      keep: `Stay on ${findTier(values, previous.tierId)?.name ?? previous.target}`,
                      switchLabel: `Switch to ${esc.tier.name}`,
                    },
                  );
              if (!current(session, turn)) return null;
              if (!esc?.automatic) record(session, { type: "choice", about: proposal.about, choice });
              if (choice === "keep" && esc) patch.escalationDeclined = [...(session.state.escalationDeclined ?? []), esc.tier.id].slice(-10);
              if (choice === "cancel") {
                finish(session, turn, "canceled");
                return null;
              }
              if (choice === "switch") {
                // The current model still works, so a switch that cannot start keeps the chat there.
                const started = await startDelegate(api, session, turn, proposal.plan, providers).catch((error: unknown) => {
                  notes.push({ key: "switch", level: "warning", message: `The switch failed, so this message stays on ${previous.target}. ${describeError(error)}` });
                  return null;
                });
                if (!current(session, turn)) {
                  discard(started);
                  return null;
                }
                if (started) {
                  // As with /reroute, a missing summary is a warning, not a reason to drop the message.
                  const handoff = await handoffFor(api, session, values, previous.target, target, work.text, { turnId: turn.id, since: started.leftAt }).catch((error: unknown) => {
                    notes.push({ key: "handoff", level: "warning", message: `Auto could not build a handoff summary: ${describeError(error)}` });
                    return null;
                  });
                  if (!current(session, turn)) {
                    discard(started);
                    return null;
                  }
                  approved = { plan: proposal.plan, started, handoff, cause: proposal.about,
                    // A move away from a used-up limit says nothing about the tier, so nobody chose it.
                    ...(proposal.about === "over-quota" ? {} : { by: esc && !esc.automatic ? "user" as const : "auto" as const }) };
                }
              }
            }
            if (!approved) {
              if (quota) {
                notes.push(quota.note);
                patch.quotaWarned = quota.warned;
                record(session, {
                  type: "quota", model: previousModel, usedPct: quota.usedPct,
                  ...(quota.resetsAt ? { resetsAt: quota.resetsAt } : {}),
                  outcome: quota.stay ? "stay-reset-soon" : proposal?.about === "over-quota" ? "asked" : "warned",
                });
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
              const mode = session.controlsChosen ? translateMode(session.controls.mode, providerModesOf(provider, providers?.get(provider))).modeId : undefined;
              const sessionMode = mode && mode !== refreshed.agent.currentModeId ? mode : undefined;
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
          } else notes.push({
            key: "lost",
            level: "warning",
            message: `The ${previous.target} delegate is no longer available. Auto is starting a new one with a handoff summary.`,
          });
        }

        // Set when the message's own words pick the tier. A tier's pattern can be slow, so it runs once.
        let matched: TierChoice | undefined;
        const match = (text: string) => (matched = matchTier(values, text));
        let plan = approved?.plan ?? (restart && previous ? planRestart(values, previous, options) : planFor(values, work, previous, options, providers, notes, match));
        let by: ChosenBy = matched?.by ?? { method: "default" };
        // The classifier judges only a new chat's first message, when keywords left its tier open.
        if (
          !previous &&
          !work.reroute &&
          !work.command &&
          values.classifier.mode === "model" &&
          !isUnconfigured(values) &&
          work.text &&
          matched &&
          isUndecided(matched)
        ) {
          const verdict = await classify({ api, values, providers, text: work.text, fallback: undecidedFallback(matched) });
          recordVerdict(session, values, "first-message", verdict);
          if (!current(session, turn)) return null;
          if (verdict.tier) by = { method: "classifier" };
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
        turn.planned = plan.tier;
        const started = approved?.started ?? await startDelegate(api, session, turn, plan, providers);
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
        // The instructions of a /reroute are known only now that it was read.
        if (work.reroute) countMessage();
        const chosen = chosenBy(session, values, binding, patch, previous, {
          auto: approved ? approved.by === "auto" : !previous && !work.reroute?.names,
          user: approved ? approved.by === "user" : work.reroute?.names === "tier",
          by: approved ? { method: "classifier" } : by,
        });
        notes.push({ key: "route", level: "info", message: routeNote(plan, candidate, started.failed) });
        if (firstRun) notes.push({ key: "setup", level: "warning", message: "Choose where Auto sends chats in Settings → Plugins → Auto router." });

        let handoff: Handoff | null = approved?.handoff ?? null;
        if (previous && !approved) {
          const shown = work.reroute ? `/reroute ${work.reroute.args}` : work.text;
          handoff = await handoffFor(api, session, values, previous.target, binding.target, shown, { turnId: turn.id, since: started.leftAt }).catch((error: unknown) => {
            notes.push({ key: "handoff", level: "warning", message: `Auto could not build a handoff summary: ${describeError(error)}` });
            return null;
          });
        }
        return {
          handle: started.handle,
          binding,
          tierName: findTier(values, binding.tierId)?.name,
          created: true,
          started,
          cause: approved?.cause ?? (work.reroute ? "reroute" : restart ? "thinking" : previous ? "lost" : "first-message"),
          chosen,
          skipped: plan.skipped.length + started.failed.length,
          ...(previous ? { previous } : {}),
          ...(previousModel ? { previousModel, previousLeftAt: turn.startedAt } : {}),
          ...(started.sessionMode ? { sessionMode: started.sessionMode } : {}),
          handoff,
          notes,
          patch: { ...patch, binding, thinkingRestart: undefined, escalationPace: undefined },
        };
      }

      /**
       * What the log says about who picked this tier. Auto's own choice starts a new count of
       * messages in `patch`; the user's first move to another tier is judged against it.
       */
      function chosenBy(
        session: Session,
        values: RoutingValues,
        binding: Binding,
        patch: Partial<Persisted>,
        previous: Binding | undefined,
        { auto, user, by }: { auto: boolean; user: boolean; by: ChosenBy },
      ): Resolved["chosen"] {
        const tier = findTier(values, binding.tierId);
        const before = findTier(values, previous?.tierId);
        const from = before ? { fromTier: before.name, fromTierId: before.id } : {};
        if (auto) {
          patch.choice = tier && { tierId: tier.id, tier: tier.name, ...by, messages: 1 };
          return tier ? { ...from, chosenBy: "auto", ...by } : from;
        }
        if (!user || !tier) return from;
        const { choice } = session.state;
        if (!choice || choice.moved || choice.tierId === tier.id) return { ...from, chosenBy: "user" };
        const { moved: _moved, ...left } = choice;
        patch.choice = { ...(patch.choice ?? choice), moved: true };
        // Tiers are listed hardest first. A tier removed since has no place to compare.
        const rank = values.tiers.findIndex((item) => item.id === choice.tierId);
        const direction = rank === -1 ? undefined : values.tiers.indexOf(tier) < rank ? "up" : "down";
        return { ...from, chosenBy: "user", move: { ...left, ...(direction ? { direction } : {}) } };
      }

      function onDelegateEvent(session: Session, turn: Turn, delegate: AgentHandle, relay: TimelineRelay, work: Work, event: DelegateEvent) {
        if (!current(session, turn) || !turn.dispatched || turn.delegate !== delegate) return;
        turn.lastEventAt = Date.now();
        const stopped = (turnId: string | undefined) => turnId !== undefined && session.stoppedTurnIds.has(turnId);
        const stale = (turnId: string | undefined) => stopped(turnId) || (turnId !== undefined && (turnId === turn.staleTurnId || turnId === session.endedTurnId));
        // Terminal events name their turn. One from a turn the delegate ran before this one is not this turn's.
        const ours = (turnId: string | undefined) => {
          if (!turnId) return true;
          if (stale(turnId)) return false;
          return !turn.delegateTurnId || turnId === turn.delegateTurnId;
        };
        switch (event.type) {
          case "timeline": {
            // Late output of a turn that completed still belongs in the chat; that of a stopped one does not.
            if (stopped(event.turnId)) return;
            const item = relay.accept(event.item);
            if (item) row(session, item, turn);
            return;
          }
          case "turn_started":
            if (stale(event.turnId)) return;
            turn.sawStart = true;
            turn.sentAt ??= Date.now();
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
            turn.usage = used;
            if (used) emit({ type: "session.usage", sessionId: session.id, turnId: turn.id, usage: used });
            finish(session, turn, "completed", undefined, metricsOf(event.metrics));
            return;
          }
          case "turn_canceled":
            if (turn.sawStart && ours(event.turnId)) finish(session, turn, "canceled");
            return;
          case "turn_failed":
            if (!ours(event.turnId)) return;
            turn.sentAt ??= Date.now();
            fail(session, turn, work, event.error);
            return;
          case "subscription_restored":
            void recover(session, turn, delegate, work);
            return;
          case "error":
            // The turn can no longer be followed, so the delegate is stopped rather than left running unseen.
            turn.canceled = true;
            void stopDelegate(session, turn, delegate).catch(() => undefined);
            finish(session, turn, "failed", `Auto lost the delegate stream and stopped the delegate: ${event.error}`);
            return;
        }
      }

      /**
       * Stops the delegate's work on a turn, and notes the host's ID for that work: the turn can be
       * stopped before its first event, and its late events must not reach the next one.
       */
      function stopDelegate(session: Session, turn: Turn, delegate: AgentHandle): Promise<void> {
        const stop = () => stopNow(session, turn, delegate);
        turn.stopping = turn.stopping ? turn.stopping.then(stop, stop) : stop();
        return turn.stopping;
      }

      async function stopNow(session: Session, turn: Turn, delegate: AgentHandle) {
        // Asked before the stop, since afterwards no turn is active.
        const seen = delegate.refresh().catch(() => null);
        try {
          await stopTurn(delegate);
        } finally {
          const turnId = turn.delegateTurnId ?? (await seen)?.agent.activeTurn?.turnId;
          if (turnId) session.stoppedTurnIds.add(turnId);
        }
      }

      /** Ends a turn the delegate failed, or continues it on another model when its quota ran out. */
      function fail(session: Session, turn: Turn, work: Work, error: string | undefined) {
        if (error && turn.resumeOnQuota && !turn.recoveryAttempted && turn.binding?.tierId &&
            (turn.sawStart || turn.sent) && isQuotaExhaustion(error)) {
          turn.recoveryAttempted = true;
          turn.dispatched = false;
          releaseDelegateEvents(session, turn);
          // A failure can arrive before send() resolves. Wait for its binding to be persisted.
          void serial(session, () => resumeAfterQuota(session, turn, work, error));
        } else {
          finish(session, turn, "failed", error);
        }
      }

      /** After a reconnect the end of the turn may have been missed; the delegate's state says. */
      async function recover(session: Session, turn: Turn, delegate: AgentHandle, work: Work) {
        const refreshed = await delegate.refresh().catch(() => null);
        if (!current(session, turn) || !turn.dispatched || turn.delegate !== delegate) return;
        const agent = refreshed?.agent as { activeTurn?: unknown; lastError?: string | null } | undefined;
        if (agent && turn.sent && !agent.activeTurn) {
          if (agent.lastError) fail(session, turn, work, agent.lastError);
          else finish(session, turn, "completed");
          return;
        }
        note(session, turn, `restored:${randomUUID()}`, "warning", "Auto reconnected to the delegate. Some output may be missing here; the delegate chat has all of it.");
      }

      /**
       * Notices a turn whose end Auto will never hear about: the delegate was deleted or archived
       * while it worked, or its stream went quiet after the delegate stopped. Without this, the chat
       * would show it is working until the user pressed Stop, and refuse every new message.
       */
      function watch(session: Session, turn: Turn, delegate: AgentHandle, work: Work) {
        const interval = deps.watchIntervalMs ?? WATCH_INTERVAL_MS;
        turn.lastEventAt = Date.now();
        turn.watchdog = setInterval(() => void checkDelegate(session, turn, delegate, work, interval), interval);
        turn.watchdog.unref?.();
      }

      async function checkDelegate(session: Session, turn: Turn, delegate: AgentHandle, work: Work, interval: number) {
        if (!current(session, turn) || !turn.dispatched || turn.delegate !== delegate) return;
        if (Date.now() - turn.lastEventAt < interval) {
          turn.idleChecks = 0;
          return;
        }
        // A host that does not answer is tried again at the next check.
        const refreshed = await delegate.refresh().catch(() => undefined);
        if (refreshed === undefined || !current(session, turn) || !turn.dispatched || turn.delegate !== delegate) return;
        const target = turn.binding?.target ?? "the";
        if (refreshed === null || refreshed.agent.archivedAt) {
          const what = refreshed === null ? "deleted" : "archived";
          finish(session, turn, "failed", `The ${target} delegate was ${what} while it worked. Send your message again and Auto starts a new one with a summary of this chat.`);
          return;
        }
        const agent = refreshed.agent as { activeTurn?: unknown; pendingPermissions?: unknown[] | null; lastError?: string | null };
        // A long tool call or a question waiting for an answer is quiet but still working.
        if (agent.activeTurn || (agent.pendingPermissions?.length ?? 0) > 0) {
          turn.idleChecks = 0;
          return;
        }
        turn.idleChecks += 1;
        if (turn.idleChecks < IDLE_CHECKS) return;
        note(session, turn, "missed-end", "warning", "Auto missed the end of this turn from the delegate, so some output may be missing here. The delegate chat has all of it.");
        if (agent.lastError) fail(session, turn, work, agent.lastError);
        else finish(session, turn, "completed");
      }

      async function resumeAfterQuota(session: Session, turn: Turn, work: Work, error: string) {
        const previous = turn.binding;
        if (!current(session, turn) || !previous) return;
        // The exhausted model saw this turn up to here.
        const leftAt = Date.now();
        try {
          const api = deps.host();
          const [values, providers, usage] = await Promise.all([deps.readSettings(), knownProviders(api), readings.usageFresh(api)]);
          if (!current(session, turn)) return;
          const tier = findTier(values, previous.tierId);
          if (!values.resumeOnQuota || !tier) {
            finish(session, turn, "failed", error);
            return;
          }

          const options = { providers, usage, hasImages: work.images.length > 0 };
          const plan = planTier(values, tier, "resuming after quota exhaustion", options);
          const failedProvider = providerOf(previous.target);
          const failedModel = modelIdOf(previous.target) || modelOf(providers?.get(failedProvider), "")?.id || "";
          // Account-wide or unspecified quota failures may affect both Antigravity pools.
          const failedPool = failedProvider === "antigravity" && /\bmodel quota\b/i.test(error)
            ? antigravityQuotaPool(failedModel) : undefined;
          const candidate = plan.candidates.find((entry) => {
            if (entry.tierId !== tier.id || entry.quota?.level !== "ok" || entry.quota.age) return false;
            if (entry.provider !== failedProvider) return true;
            // Another Antigravity model can resume only on a verified, different quota pool.
            const model = modelIdOf(entry.target) || modelOf(providers?.get(entry.provider), "")?.id || "";
            const pool = antigravityQuotaPool(model);
            return failedPool && pool && pool !== failedPool && entry.quota.peak?.id.startsWith(`${pool}-`);
          });
          if (!candidate) {
            finish(session, turn, "failed", `${error} Auto found no other model in ${tier.name} with known quota available.`);
            return;
          }

          const exhausted = (await api.agents.ref(previous.delegateId).refresh().catch(() => null))?.agent;
          if (!current(session, turn)) return;
          const started = await startDelegate(api, session, turn, { ...plan, candidates: [candidate] }, providers);
          if (!started) return;
          const handoff = await handoffFor(api, session, values, previous.target, candidate.target, "", { interruptedRequest: work.text, since: started.leftAt })
            .catch((failure: unknown) => {
              discard(started);
              throw failure;
            });
          if (!current(session, turn)) return discard(started);
          if (!handoff) {
            discard(started);
            finish(session, turn, "failed", `${error} Auto could not prepare the chat history for a safe resume.`);
            return;
          }

          const binding: Binding = {
            ...previous,
            target: started.candidate.target,
            delegateId: started.handle.id,
            entryId: started.candidate.entryId,
            thinking: started.candidate.thinking || undefined,
          };
          await sendResolved(session, turn, work, {
            handle: started.handle, binding, tierName: tier.name, created: true, previous, handoff,
            started, cause: "quota-exhausted", chosen: { fromTier: tier.name, fromTierId: tier.id }, skipped: plan.skipped.length,
            ...(exhausted && !exhausted.archivedAt
              ? { previousModel: exhausted.model ? `${failedProvider}/${exhausted.model}` : previous.target, previousLeftAt: leftAt }
              : {}),
            ...(started.sessionMode ? { sessionMode: started.sessionMode } : {}),
            notes: [{ key: "quota-resume", level: "warning", message: `${previous.target} exhausted its quota. Resuming on ${binding.target} with a chat summary.` },
              ...started.notes.map((message, index) => ({ key: `resume-controls-${index}`, level: "info" as const, message }))],
            patch: { binding, thinkingRestart: undefined, escalationPace: undefined },
          }, QUOTA_RESUME_PROMPT, false);
        } catch (failure) {
          finish(session, turn, "failed", `${error} Automatic resume failed: ${describeError(failure)}`);
        }
      }

      /** The delegates the chat can go back to once it leaves the previous one for this one. */
      function parkedAfter(parked: Parked[] = [], resolved: Resolved): Parked[] | undefined {
        const { previous, previousModel, previousLeftAt, handle } = resolved;
        const left = previous && previousModel?.includes("/") && previousLeftAt !== undefined
          ? [{ model: previousModel, thinking: previous.thinking ?? "", delegateId: previous.delegateId, leftAt: previousLeftAt }]
          : [];
        const rest = parked.filter((item) =>
          item.delegateId !== handle.id && !left.some((other) => other.delegateId === item.delegateId || (other.model === item.model && other.thinking === item.thinking)));
        const kept = [...left, ...rest].slice(0, PARKED_LIMIT);
        return kept.length ? kept : undefined;
      }

      async function sendResolved(session: Session, turn: Turn, work: Work, resolved: Resolved, instructions: string, recordRequest: boolean) {
        const delegate = resolved.handle;
        let accepted = false;
        try {
          if (!current(session, turn)) return;
          turn.delegate = delegate;
          turn.binding = resolved.binding;
          turn.tierName = resolved.tierName;
          turn.staleTurnId = resolved.staleTurnId;
          turn.delegateTurnId = undefined;
          turn.sawStart = false;
          turn.sent = false;
          turn.idleChecks = 0;
          for (const item of resolved.notes) note(session, turn, item.key, item.level, item.message);
          const relay = new TimelineRelay(`delegate:${delegate.id}:${turn.id}`);
          const subscription = delegate.timeline.subscribe(({ event }) => onDelegateEvent(session, turn, delegate, relay, work, event));
          turn.unsubscribe = subscription;
          await subscription.ready;
          if (!current(session, turn)) return;
          // A command must stay the first thing the model reads, so its summary does not go ahead of it.
          const summary = resolved.handoff && (work.command ? ({ ...resolved.handoff.attachment, contextKind: undefined } as SendAttachment) : resolved.handoff.attachment);
          const attachments = !summary ? work.attachments : work.command ? [...work.attachments, summary] : [summary, ...work.attachments];
          turn.dispatched = true;
          await delegate.send(instructions, {
            messageId: turn.id,
            ...(resolved.sessionMode ? { sessionMode: resolved.sessionMode } : {}),
            ...(work.images.length ? { images: work.images } : {}),
            ...(attachments.length ? { attachments } : {}),
          });
          accepted = true;
          turn.sent = true;
          turn.sentAt ??= Date.now();
          if (current(session, turn) && turn.dispatched) watch(session, turn, delegate, work);
          // Keep the accepted binding even when the user stopped the turn during send().
          session.state = {
            ...session.state,
            ...resolved.patch,
            ...(resolved.created ? { parked: parkedAfter(session.state.parked, resolved) } : {}),
            lastActivityAt: Date.now(),
            ...(recordRequest ? { lastRequest: instructions.slice(0, FIRST_REQUEST_LIMIT) } : {}),
          };
          persist(session);
          if (resolved.created) {
            record(session, {
              type: "route",
              cause: resolved.cause ?? "first-message",
              ...(resolved.tierName ? { tier: resolved.tierName } : {}),
              ...(resolved.tierName && resolved.binding.tierId ? { tierId: resolved.binding.tierId } : {}),
              ...resolved.chosen,
              ...(resolved.previous ? { from: resolved.previousModel ?? resolved.previous.target } : {}),
              to: resolved.started?.model ?? resolved.binding.target,
              returned: resolved.started?.leftAt !== undefined,
              skipped: resolved.skipped ?? 0,
              ...(resolved.handoff ? { handoffChars: resolved.handoff.chars, handoffUserMessages: resolved.handoff.userMessages } : {}),
            });
            void refreshCommands(session, delegate);
            void publishMetrics(session);
            const old = resolved.previous?.delegateId;
            if (old && old !== delegate.id) void deps.host().agents.ref(old).archive().catch(() => undefined);
          }
          // A delegate that was still opening its session had nothing to stop yet, and starts now. The
          // next message waits here, so this never stops that one.
          if (turn.canceled) await stopDelegate(session, turn, delegate).catch(() => undefined);
        } finally {
          if (resolved.created && !accepted) void delegate.archive().catch(() => undefined);
        }
      }

      async function runTurn(session: Session, turn: Turn, work: Work) {
        try {
          const resolved = await resolveDelegate(deps.host(), session, turn, work);
          if (!resolved) return;
          const instructions = work.reroute ? work.reroute.instructions || CONTINUE_PROMPT : work.text;
          const recordRequest = !work.command && Boolean(work.reroute ? work.reroute.instructions : work.text);
          await sendResolved(session, turn, work, resolved, instructions, recordRequest);
        } catch (error) {
          finish(session, turn, "failed", describeError(error));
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
          // Not while a resume after quota exhaustion moves the turn: the exhausted delegate would get the message.
          if (message.delivery === "steer" && has("prompt.steer") && message.input.type === "message" && turn.sent && turn.dispatched && turn.delegate) {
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
          startedAt: Date.now(),
          dispatched: false,
          sent: false,
          sawStart: false,
          canceled: false,
          permissions: new Set(),
          unshownKinds: new Set(),
          lastEventAt: Date.now(),
          idleChecks: 0,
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
          // The turn can end before this resolves; the delegate has the message all the same.
          if (sessions.get(session.id) === session) {
            row(session, { id: `user:${message.clientMessageId}`, type: "user_message", text: work.text, clientMessageId: message.clientMessageId });
            const { choice } = session.state;
            session.state = {
              ...session.state,
              ...(work.text ? { lastRequest: work.text.slice(0, FIRST_REQUEST_LIMIT) } : {}),
              ...(choice ? { choice: { ...choice, messages: choice.messages + 1 } } : {}),
            };
            persist(session);
          }
          // Taken after Stop, it would start the delegate again with nobody following.
          if (turn.canceled && !session.active) void stopDelegate(session, turn, delegate).catch(() => undefined);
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
        const modes = providerModesOf(provider, info);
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
            await stopDelegate(session, turn, turn.delegate).catch((error: unknown) => {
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
        const turn = session.active;
        const choice = turn?.routeChoice;
        if (turn && choice?.id === input.permissionId) {
          turn.routeChoice = undefined;
          turn.permissions.delete(choice.id);
          emit({ type: "session.permission_resolved", sessionId: session.id, permissionId: choice.id });
          choice.resolve(input.response.behavior === "deny" ? "cancel" : input.response.selectedActionId === "switch" ? "switch" : "keep");
          return;
        }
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
              turn.closed = true;
              turn.canceled = true;
              if (turn.dispatched && turn.delegate) void stopDelegate(session, turn, turn.delegate).catch(() => undefined);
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
          for (const session of sessions.values()) {
            session.active?.routeChoice?.resolve("cancel");
            clearInterval(session.active?.watchdog);
            session.active?.unsubscribe?.();
          }
          sessions.clear();
          listeners.clear();
        },
      };
    },
  };
}
