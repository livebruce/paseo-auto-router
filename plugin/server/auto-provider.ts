import { randomUUID } from "node:crypto";
import { existsSync } from "node:fs";
import { mkdir, rm } from "node:fs/promises";
import { join, resolve } from "node:path";
import {
  negotiateProviderCapabilities,
  ProviderEventSchema,
  type ProviderCommand,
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
import { antigravityQuotaPool, modelIdOf, modelOf, namesModel, providerMap, providerProblem, quotaState, refusedPool, thresholdOf, type ModelInfo, type ProviderInfo, type ProviderMap, type UsageMap } from "../shared/catalog";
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
  raisedThinking,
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
  SUGGESTED_REASON,
  findTier,
  firstRunCandidates,
  isUnconfigured,
  isUndecided,
  matchTier,
  messageSize,
  parseReroute,
  KEEPS_CONVERSATION,
  planBuild,
  planBuildElsewhere,
  planExplicit,
  planNext,
  planReroute,
  planMatched,
  planReview,
  planTier,
  quotaOf,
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
import { arrivalOf } from "../shared/activity";
import { makerOf } from "../shared/makers";
import { AUTO_PROVIDER_ID, type Entry, type RoutingValues, type Tier, recoveryOf, type Recovery } from "../shared/settings";
import { isSuggested, withSuggestions } from "../shared/suggest";
import { CLASSIFIER_TIMEOUT_MS, classifierFor, classifierReady, classifierSlow, classifierTiers, classify, warmClassifier, type Verdict } from "./classifier";
import {
  AGENT_ID_ENV,
  antigravityQuotaWarning,
  CHAT_ENV,
  controlsFrom,
  DELEGATE_ENV,
  DELEGATE_METADATA_KEY,
  describeError,
  isAntigravityThirdPartyLimit,
  isQuotaExhaustion,
  refusedQuota,
  mapPermission,
  metricsOf,
  ownConfig,
  providerModesOf,
  routeLabels,
  splitContent,
  SWITCH_HISTORY_TITLE,
  usageOf,
  type Work,
} from "./convert";
import { changesBetween, ChangesError, copyTo, openRepository, pendingChanges, snapshot, type Changes, type Repository } from "./changes";
import { buildHandoff, handoffIsFull, type HandoffEntry } from "./handoff";
import { QuotaLedger } from "./ledger";
import { QuotaPace } from "./pace";
import { describeOutage, outageOf, Outages, type Outage } from "./outages";
import { HostReadings } from "./readings";
import { resetsInMs, spentQuotas } from "./spent";
import { missedRows, rowsSince } from "./pickup";
import { TimelineRelay } from "./relay";
import type { Unfinished } from "./unfinished";
import { buildPrompt, describeFindings, fixPrompt, openReviewer, parseFindings, REVIEW_TIMEOUT_MS, reviewPrompt, runReview, type Finding } from "./review";
import type { RecordEvent, RouteEvent } from "./route-log";
import { canConfigure, reconfigure, relabel, stopTurn, type ConfigPatch } from "./sdk";
import type { AgentHandle, DelegateEvent, DelegateItem, NumberedEvent, PaseoApi, SendAttachment } from "./types";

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
const OUTAGE_RESUME_PROMPT = "The previous delegate stopped because its provider had an outage. Read the chat summary and interrupted request. First inspect the current workspace and existing changes, then continue only the work that remains. Verify what already ran before repeating any action.";
const RETRY_PROMPT = "Your last turn stopped early because the provider had an outage. Look at what you already did, then finish the request below. Do not repeat actions that already ran.";
/** In the declined list with the tiers: the user did not want more thinking. */
const MORE_THINKING = "+thinking";
/** In the declined list with the tiers a chat could move up to: one it could move down to. */
const easierKey = (tier: Tier) => `easier:${tier.id}`;
const THINKING_REASON = "thinking changed";
const KEPT_NOTE = "It has this chat's whole conversation.";
/** The share of a model's context window a conversation may fill and still move there: the rest is for its answer. */
const FITS_WINDOW = 0.85;
/** The action Auto adds to a plan's card. It never reaches the provider. */
const BUILD_ACTION = "auto-router-build";
/** A plan's card waits this long at most for the model Auto would offer. */
const OFFER_WAIT_MS = 3_000;
const FIRST_REQUEST_LIMIT = 4_000;
/** A turn's end waits this long at most for a message on its way to the model. */
const HOLD_END_MS = 5_000;
/** A model's rows dated this long after its last turn are of work it began by itself. */
const OWN_WORK_MS = 5_000;
const HOUR_MS = 60 * 60 * 1_000;
/** How long a chat waits for a provider that is still loading, and how often it looks. */
const MODES_WAIT_MS = 30_000;
const MODES_POLL_MS = 100;
/** A reopened chat looks this often, and at most this many times, whether Paseo lists it as open, and wants to see it so this many times in a row. */
const SHOWN_POLL_MS = 60;
const SHOWN_LOOKS = 80;
const SHOWN_SETTLES = 5;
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
/** Every message is checked again after this long. */
const ESCALATE_PAUSE_MS = 30 * 60_000;
/** After this long the provider has dropped the conversation from its cache, so a move costs no more than staying. */
const PAUSE_MS = HOUR_MS;
/** A message shorter than this, such as "yes, go ahead", says nothing about an easier tier. */
const EASIER_MIN_WORDS = 4;
/** A turn that ran this long and edited this many files is offered a review. */
const REVIEW_MIN_MS = 10 * 60_000;
const REVIEW_MIN_FILES = 5;
const REROUTE_COMMAND: ProviderCommand = {
  name: "reroute",
  description: "Move this chat to the next model in its tier, another tier, or a model you name",
  argumentHint: "[tier | provider/model] [instructions]",
};
const REVIEW_COMMAND: ProviderCommand = {
  name: "cross-review",
  description: "Have a model from another maker review the latest build, or the changes not yet committed",
  argumentHint: "[what to focus on]",
};
const OWN_COMMANDS = [REROUTE_COMMAND, REVIEW_COMMAND];
/** Characters of a plan kept for its reviewer. */
const PLAN_LIMIT = 30_000;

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
  /** Auto had raised its thinking, so it goes back to its tier's level. */
  raised: z.boolean().optional(),
});
const RecoverySchema = z.enum(["auto", "ask", "off"]).optional();
/** A question of Auto's own, or a review, that a reload of the plugin ends. */
const AskedSchema = z.object({
  kind: z.enum(["recovery", "review", "findings"]),
  /** What a question about a failed message needs to be asked again. Without it, as after an image, it cannot be. */
  recovery: z
    .object({
      error: z.string(), outage: z.enum(["overloaded", "server-error"]).optional(), request: z.string(), model: z.string().optional(), tierName: z.string().optional(),
      onQuota: RecoverySchema, onOutage: RecoverySchema, builds: z.boolean().optional(), planApproved: z.boolean().optional(),
    })
    .optional(),
});
/** A turn that a model works on, kept so that Auto can follow it again after the plugin was reloaded. */
const RunningSchema = z.object({
  /** The turn's ID, which its message has in the model's chat too. */
  turn: z.string(),
  delegateId: z.string(),
  sentAt: z.number(),
  /** What the user asked for, in case another model must take over. */
  request: z.string(),
  /** Resolved `provider/model`. */
  model: z.string().optional(),
  tierName: z.string().optional(),
  onQuota: RecoverySchema,
  onOutage: RecoverySchema,
  builds: z.boolean().optional(),
  quiet: z.boolean().optional(),
  moved: z.object({ target: z.string(), why: z.string() }).optional(),
  /** The turn itself is over and logged, and its plan waits for an answer. */
  plan: z.boolean().optional(),
  /** The chat was closed, which stopped the model. The turn is logged. */
  stopped: z.boolean().optional(),
});
const PersistedSchema = z.object({
  key: z.string(),
  binding: BindingSchema.optional(),
  running: RunningSchema.optional().catch(undefined),
  asked: AskedSchema.optional().catch(undefined),
  reviewing: z.object({ trigger: z.enum(["build", "turn", "command"]), files: z.number() }).optional().catch(undefined),
  /** No model got the last messages, which the next one is told of. */
  unsent: z.object({ images: z.boolean().optional() }).optional().catch(undefined),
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
  /** The conversation holds images, so a model that cannot read them must not take it over. */
  hasImages: z.boolean().optional(),
  lastRequest: z.string().optional(),
  /** Tiers whose escalation the user declined, so Auto does not ask again for them. */
  escalationDeclined: z.array(z.string()).optional(),
  /** Auto made the chat's model think harder than its tier says. */
  raised: z.boolean().optional(),
  /** Harder-tier checks in a row that kept the model, and messages left to pass unchecked. */
  escalationPace: z.object({ stays: z.number(), skip: z.number(), until: z.number().optional() }).optional(),
  /** The model summed up its conversation since the last message, so little is left for another model to read. */
  compacted: z.boolean().optional(),
  /** The user named this tier or model with /reroute, so Auto does not offer an easier one. */
  named: z.boolean().optional(),
  /** The user skipped the offer to review a long turn. */
  reviewDeclined: z.boolean().optional(),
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
  /** The last approved plan that was built here, for a review of it. */
  built: z
    .object({
      request: z.string(),
      plan: z.string(),
      /** `provider/model` that planned, and its tier. */
      planner: z.string(),
      tierId: z.string().optional(),
      /** The workspace before the build, and where that is kept until the plugin restarts. */
      tree: z.string().optional(),
      store: z.string().optional(),
    })
    .optional(),
});
type Built = NonNullable<z.infer<typeof PersistedSchema>["built"]>;
type Binding = z.infer<typeof BindingSchema>;
type Parked = z.infer<typeof ParkedSchema>;
type Persisted = z.infer<typeof PersistedSchema>;
type Left = z.infer<typeof RunningSchema>;
type Asked = z.infer<typeof AskedSchema>;
type Found = ReturnType<AgentHandle["refresh"]>;
type Input<T extends ProviderInput["type"]> = Extract<ProviderInput, { type: T }>;

type RouteChoice = "keep" | "switch" | "cancel";
/** Why now is a good time to move a chat down: it was idle, or its conversation was summed up. */
type Pause = "idle" | "compacted";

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
  /** The models that had the turn before the one that has it now. */
  legs?: Array<{ model: string; ms: number }>;
  /** When the model that has it now got it, if another had it before. */
  legSince?: number;
  /** Resolved provider/model, even when the entry uses the provider default. */
  legModel?: string;
  /** A terminal event can arrive before a plan approval commits or rolls back the build model. */
  approval?: Promise<void>;
  /** Files of the workspace the delegate edited with its edit tools. */
  edited: Set<string>;
  /** The classifier judged this message, so a keyword hint would only repeat or contradict it. */
  judged?: boolean;
  sawStart: boolean;
  /** Aborts when the turn ends, so nothing keeps the chat waiting for a stopped message. */
  ended: AbortController;
  /** The classifier was asked about this message, which takes time. */
  asked?: boolean;
  /** A question about this message got no answer in time, so it does not wait for another one. */
  waited?: boolean;
  /** The delegate's stream was restored before the delegate had taken the message. */
  restored?: boolean;
  /** Stopped, by the user or because nothing follows it any more: a delegate that takes the message later is stopped too. */
  canceled: boolean;
  /** Ended because Paseo closed the session, which says nothing about the turn. */
  closed?: boolean;
  /** When the model was done, if that was before Auto found out. */
  endedAt?: number;
  /** The last stop asked for, so that two never overlap: one may reload the session. */
  stopping?: Promise<void>;
  /** The delegate's own ID for this turn, from its first `turn_started`. */
  delegateTurnId?: string;
  /** A turn the delegate was already running when this one began; its events are not this turn's. */
  staleTurnId?: string;
  permissions: Set<string>;
  routeChoice?: { id: string; resolve(choice: RouteChoice): void };
  onQuota?: Recovery;
  quotaWarning?: string;
  afterPlan?: RoutingValues["afterPlan"];
  /** Set until a plan's card is shown; the turn does not end before that. */
  card?: Promise<void>;
  follow?: Follow;
  /** What the log names for this turn, when a plan's approval changed the model during it. */
  tookMessage?: { binding: Binding; tierName?: string; legModel?: string };
  recoveryAttempted?: boolean;
  onOutage?: Recovery;
  /** The model that could not finish this turn, once another one took it over. */
  moved?: { target: string; why: string };
  /** The user's message, until a model has it. */
  work?: Work;
  /** Messages being passed to the model while it works on this turn. */
  joining: number;
  /** The model has taken such a message. */
  joined?: boolean;
  /** Show those messages in the chat, unless they are there already. */
  showJoined: Array<() => void>;
  /** The model's turn is over, but a message may have begun another one that goes on with this turn. */
  heldEnd?: () => void;
  /** The user approved the plan that the message asked for. */
  planApproved?: boolean;
  /** Builds an approved plan, so a review may follow. */
  builds?: boolean;
  /** Only asks for a review, which says nothing about any tier. */
  unlogged?: boolean;
  /** Stops counting this turn's chosen quota before the log does. */
  release?: () => void;
  unsubscribe?: () => void;
  unshownKinds: Set<string>;
  /** When the delegate last sent this turn an event; the watchdog looks only after a quiet spell. */
  lastEventAt: number;
  /** Checks in a row that found the delegate idle while this turn waited for its end. */
  idleChecks: number;
  watchdog?: ReturnType<typeof setInterval>;
}

/** A model still at work on a turn that a reload cut off, when the user's next message came before Auto could follow it. */
interface Unfollowed {
  delegate: AgentHandle;
  left: Left;
  /** The model's own ID for the turn. */
  turnId?: string;
  /** Has the turn follow the model from now on, with everything it did since. */
  adopt(turn: Turn, work: Work, turnId?: string): void;
  /** Follows the model in a turn of its own. */
  resume(): void;
  drop(): void;
}

/** One subscription to a delegate. A turn that starts from an approved plan takes it over. */
interface Follow {
  turn: Turn;
  delegate: AgentHandle;
  relay: TimelineRelay;
  work: Work;
}

/**
 * The chat's model between two turns. It can go to work without a message, such as when a command it
 * left in the background ends, and the chat then shows that in a turn of its own.
 */
interface Idle {
  follow: Follow;
  unsubscribe: () => void;
  /** The model's own ID for a turn that it began while the chat was busy with a new message. */
  turnId?: string;
  /** Someone wrote in the model's own chat. What it does for them stays there. */
  addressed?: boolean;
  /** The model's ID for that turn. */
  elsewhere?: string;
  /** Questions it asked outside any turn. */
  permissions: Set<string>;
}

interface PlanCard {
  approve?: string;
  offer?: Candidate;
  /** The offered model is another maker's, which builds in a new session. */
  elsewhere?: boolean;
  text: string;
}

/** A question of Auto's own that stays open while the chat is idle. */
interface OwnCard {
  id: string;
  answer(actionId: string | undefined): void;
  withdraw?(): void;
}

/** A review in progress. `canceled` once the chat closed. */
interface RunningReview {
  canceled: boolean;
  /** Stops the reviewer and removes its workspace. */
  close?: () => Promise<void>;
}

/** Changes ready for a reviewer, and the models that may review them. */
interface PreparedReview {
  trigger: "build" | "turn" | "command";
  repository: Repository;
  changes: Changes;
  candidates: Candidate[];
  providers: ProviderMap | null;
  built?: Built;
  request?: string;
  approvalContext?: Parameters<typeof planReview>[1];
  focus?: string;
}

/** A plan whose turn has ended. Codex asks for approval last, then builds in a new turn. */
interface OpenPlan {
  id: string;
  follow: Follow;
  binding: Binding;
  tierName?: string;
  unsubscribe?: () => void;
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
  /** Plans waiting for an answer: the provider's own approve action, and the model Auto offered to build with. */
  plans: Map<string, PlanCard>;
  openPlan?: OpenPlan;
  idle?: Idle;
  /** Messages that no model got, with their images and files. */
  unsent: Array<{ id: string; work: Work }>;
  /** IDs of messages passed to a model while it worked. */
  joined: Set<string>;
  unfollowed?: Unfollowed;
  card?: OwnCard;
  review?: RunningReview;
  /** Shows a review's result once the running turn has ended. */
  whenIdle?: () => void;
  /** Tool rows a withdrawn plan left running; the next turn still gets their updates. */
  carriedRows?: ReadonlyMap<string, ProviderTimelineItem>;
  /** The bound delegate's own slash commands, shown beside /reroute. */
  delegateCommands: ProviderCommand[];
  warnedDisabled: boolean;
  /** The delegate's ID for the last turn that ended, so an event of it that comes late is dropped. */
  endedTurnId?: string;
  lastFinished?: string;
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
  /** Providers whose sessions can change model and keep the conversation. */
  keepsConversation?: ReadonlySet<string>;
  /** Records routing decisions, without message text. */
  record?: RecordEvent;
  /** Which quotas chats went to lately. */
  ledger?: QuotaLedger;
  /** How fast quotas' short windows fill. */
  pace?: QuotaPace;
  /** Which providers had an outage lately. */
  outages?: Outages;
  /** Keeps the state of chats whose turn is not over, for when Paseo did not. */
  unfinished?: Unfinished;
  /** Where workspaces are kept for reviews. Without it there are none. */
  reviewsDir?: string;
  reviewTimeoutMs?: number;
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
  /** Set when the chat's own session changed model and kept its conversation. Undoes that. */
  undo?: () => Promise<void>;
}

/** The chat's running delegate, for a move that keeps its session. */
interface Running {
  handle: AgentHandle;
  agent: NonNullable<Awaited<ReturnType<AgentHandle["refresh"]>>>["agent"];
  binding: Binding;
}

/** A move Auto suggests before a message is sent, or makes on its own. */
interface Proposal {
  plan: RoutePlan;
  reason: string;
  about: "new-task" | "harder-tier" | "easier-tier" | "more-thinking" | "over-quota";
  /** Made without asking. */
  automatic?: boolean;
  /** The other tier, for `harder-tier` and `easier-tier`. */
  tier?: Tier;
  /** For `more-thinking`. */
  raise?: MoreThinking;
}

/** The next thinking level for the chat's own model, whose session keeps the conversation. */
interface MoreThinking {
  candidate: Candidate;
  move: { run(): Promise<Started> };
  /** The levels' names. */
  from: string;
  to: string;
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

function newTurn(id: string): Turn {
  return {
    id,
    startedAt: Date.now(),
    dispatched: false,
    sent: false,
    sawStart: false,
    ended: new AbortController(),
    canceled: false,
    permissions: new Set(),
    edited: new Set(),
    unshownKinds: new Set(),
    lastEventAt: Date.now(),
    idleChecks: 0,
    joining: 0,
    showJoined: [],
  };
}

export function createAutoProvider(deps: AutoProviderDependencies): ProviderRegistration {
  const keepers = deps.keepsConversation ?? KEEPS_CONVERSATION;
  const ledger = deps.ledger ?? new QuotaLedger();
  const pace = deps.pace ?? new QuotaPace();
  const outages = deps.outages ?? new Outages();
  /** What a choice between models goes by. */
  const planOptions = (values: RoutingValues, known: Pick<PlanOptions, "hasImages" | "providers" | "usage">): PlanOptions =>
    ({ ...known, sentSince: ledger.sentSince, perHour: pace.perHour, troubled: recoveryOf(values) === "off" ? [] : outages.recent(), spent: spentQuotas.recent() });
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
        emit({ type: "session.commands", sessionId: session.id, commands: [...OWN_COMMANDS, ...session.delegateCommands] });
      }

      /** Lists the bound delegate's own commands beside /reroute. */
      async function refreshCommands(session: Session, delegate: AgentHandle) {
        if (!has("prompt.command")) return;
        try {
          const result = await delegate.commands();
          session.delegateCommands = result.error
            ? []
            : result.commands
                .filter((command) => command.name && !OWN_COMMANDS.some((own) => own.name === command.name))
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
        const values = await readSettings().catch(() => null);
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
        if (session.agentId) {
          const { running, asked, reviewing } = session.state;
          deps.unfinished?.save(session.agentId, running || asked || reviewing ? session.state : undefined);
        }
        emit({ type: "session.persistence", sessionId: session.id, persistence: { version: 1, data: session.state } });
      }

      function releaseDelegateEvents(session: Session, turn: Turn) {
        clearInterval(turn.watchdog);
        turn.watchdog = undefined;
        turn.unsubscribe?.();
        turn.unsubscribe = undefined;
        for (const permissionId of turn.permissions) settlePermission(session, permissionId);
        turn.permissions.clear();
      }

      function settlePermission(session: Session, permissionId: string) {
        session.permissionOwners.delete(permissionId);
        session.plans.delete(permissionId);
        emit({ type: "session.permission_resolved", sessionId: session.id, permissionId });
      }

      /** Keeps a plan answerable after its turn, and goes on following the delegate for the answer. */
      function holdPlan(session: Session, turn: Turn) {
        const id = [...turn.permissions].find((permissionId) => session.plans.has(permissionId));
        if (!id || !turn.follow || !turn.binding) return;
        turn.permissions.delete(id);
        session.openPlan = {
          id, follow: turn.follow, binding: turn.binding,
          ...(turn.tierName ? { tierName: turn.tierName } : {}),
          ...(turn.unsubscribe ? { unsubscribe: turn.unsubscribe } : {}),
        };
        turn.unsubscribe = undefined;
      }

      /** Takes an open plan off the chat: it was answered, or something else happened first. */
      function closePlan(session: Session) {
        const open = session.openPlan;
        if (!open) return;
        session.openPlan = undefined;
        open.unsubscribe?.();
        for (const item of open.follow.relay.running.values()) row(session, { ...item, status: "canceled" } as ProviderTimelineItem);
        session.carriedRows = new Map(open.follow.relay.running);
        forgetRunning(session);
        settlePermission(session, open.id);
      }

      /** Saves that a model works on this turn. The caller persists it. */
      function noteRunning(session: Session, turn: Turn, work: Work) {
        if (!turn.binding || turn.sentAt === undefined) return;
        // Images are not kept, and another model could not do without them.
        const recovery = (choice: Recovery | undefined) => (work.images.length ? "off" : choice);
        const left: Left = {
          turn: turn.id, delegateId: turn.binding.delegateId, sentAt: turn.sentAt, request: requestOf(turn, work).slice(0, FIRST_REQUEST_LIMIT),
          model: turn.legModel, tierName: turn.tierName, onQuota: recovery(turn.onQuota), onOutage: recovery(turn.onOutage),
          builds: turn.builds, quiet: work.quiet, moved: turn.moved,
        };
        session.state = { ...session.state, running: left };
      }

      function forgetRunning(session: Session) {
        if (!session.state.running) return;
        session.state = { ...session.state, running: undefined };
        persist(session);
      }

      function onPlanEvent(session: Session, open: OpenPlan, event: DelegateEvent) {
        if (sessions.get(session.id) !== session) return;
        if (event.type === "timeline") {
          const item = open.follow.relay.accept(event.item);
          if (item) row(session, item);
        } else if (event.type === "permission_resolved" && event.requestId === open.id) {
          // Approved in the delegate's own chat, which starts the build all the same.
          if (event.resolution?.behavior === "allow") startBuildTurn(session, open);
          closePlan(session);
          settlePermission(session, open.id);
        } else if (event.type === "subscription_restored") {
          void open.follow.delegate.refresh().then((refreshed) => {
            const pending = (refreshed?.agent as { pendingPermissions?: Array<{ id: string }> } | undefined)?.pendingPermissions ?? [];
            if (session.openPlan === open && !pending.some((request) => request.id === open.id)) closePlan(session);
          }, () => undefined);
        } else if (event.type === "error") closePlan(session);
      }

      /** Keeps a message that no model got, for the next one. True when there is one. */
      function noteUnsent(session: Session, turn: Turn): boolean {
        const { work } = turn;
        if (!work || turn.sent || turn.sentAt !== undefined) return false;
        const text = work.reroute ? work.reroute.instructions : work.text;
        if (!text && !work.images.length && !work.attachments.length) return false;
        session.unsent.push({ id: turn.id, work: { text, images: work.images, attachments: work.attachments } });
        session.state = { ...session.state, unsent: { ...(work.images.length || session.state.unsent?.images ? { images: true } : {}) } };
        return true;
      }

      /** A message for a new model, with the images and files of the ones before it that no model got. */
      function withUnsent(session: Session, work: Work): Work {
        if (!session.unsent.length || work.command || work.quiet || (session.state.binding && !work.reroute)) return work;
        const earlier = session.unsent.map((item) => item.work);
        return { ...work, carried: earlier.flatMap(({ images }) => images), attachments: [...earlier.flatMap(({ attachments }) => attachments), ...work.attachments] };
      }

      /** Goes on following the model after its turn. The plan it left open, if any, is followed instead. */
      function goIdle(session: Session, turn: Turn) {
        // A model that takes the message after Stop is stopped then, and must not look as if it began by itself.
        if (!turn.follow || !turn.unsubscribe || (turn.canceled && !turn.sent) || [...turn.permissions].some((id) => session.plans.has(id))) return;
        leaveIdle(session);
        session.idle = { follow: turn.follow, unsubscribe: turn.unsubscribe, permissions: new Set() };
        turn.unsubscribe = undefined;
      }

      function leaveIdle(session: Session) {
        const { idle } = session;
        if (!idle) return;
        session.idle = undefined;
        idle.unsubscribe();
        for (const id of idle.permissions) settlePermission(session, id);
      }

      /** Whether a delegate's turn is over for this chat: it ended here, or was stopped. */
      const isOver = (session: Session, delegate: AgentHandle, turnId: string) =>
        session.stoppedTurnIds.has(turnKey(delegate, turnId)) || turnKey(delegate, turnId) === session.endedTurnId;

      function onIdleEvent(session: Session, idle: Idle, event: DelegateEvent) {
        const { delegate, relay } = idle.follow;
        if (sessions.get(session.id) !== session || session.state.binding?.delegateId !== delegate.id) return;
        const turnId = "turnId" in event ? event.turnId : undefined;
        const elsewhere = turnId !== undefined && turnId === idle.elsewhere;
        switch (event.type) {
          case "timeline": {
            const { item } = event;
            if (item.type === "user_message") {
              const ids = [item.messageId, item.clientMessageId];
              if (!ids.some((id) => id !== undefined && (session.joined.has(id) || id === session.lastFinished))) idle.addressed = true;
              return;
            }
            if (idle.addressed || elsewhere || (turnId && session.stoppedTurnIds.has(turnKey(delegate, turnId)))) return;
            const shown = relay.accept(item);
            if (shown) row(session, shown);
            return;
          }
          case "turn_started":
            if (!turnId || isOver(session, delegate, turnId)) return;
            if (idle.follow.turn.canceled && idle.follow.turn.joining > 0) {
              // A message sent just before Stop.
              session.stoppedTurnIds.add(turnKey(delegate, turnId));
              return;
            }
            if (idle.addressed) {
              idle.addressed = false;
              idle.elsewhere = turnId;
            } else if (session.active) idle.turnId = turnId;
            else startOwnTurn(session, idle, turnId);
            return;
          case "turn_completed":
          case "turn_canceled":
          case "turn_failed":
            if (elsewhere) idle.elsewhere = undefined;
            if (turnId === idle.turnId) idle.turnId = undefined;
            return;
          case "permission_requested": {
            if (elsewhere || idle.elsewhere) return;
            const request = mapPermission(event.request);
            idle.permissions.add(request.id);
            session.permissionOwners.set(request.id, delegate);
            emit({ type: "session.permission", sessionId: session.id, request });
            return;
          }
          case "permission_resolved":
            if (idle.permissions.delete(event.requestId)) settlePermission(session, event.requestId);
            return;
          case "subscription_restored":
            void delegate.refresh().then((refreshed) => lookIn(session, idle, refreshed?.agent.activeTurn?.turnId), () => undefined);
            return;
          case "error":
            leaveIdle(session);
            return;
        }
      }

      /** Follows a turn whose start was not heard. */
      function lookIn(session: Session, idle: Idle, turnId: string | undefined) {
        if (session.idle !== idle || sessions.get(session.id) !== session || !turnId || turnId === idle.elsewhere || idle.addressed || isOver(session, idle.follow.delegate, turnId)) return;
        if (session.active) idle.turnId = turnId;
        else startOwnTurn(session, idle, turnId);
      }

      /** The turn for work that the model began by itself. */
      function startOwnTurn(session: Session, idle: Idle, turnId: string) {
        const { follow } = idle;
        const { delegate, turn: last } = follow;
        const id = `own-${randomUUID()}`;
        const turn: Turn = {
          ...newTurn(id), delegate, binding: session.state.binding!, legModel: last.legModel, tierName: last.tierName,
          dispatched: true, sent: true, sentAt: Date.now(), sawStart: true, delegateTurnId: turnId,
          onQuota: last.onQuota, onOutage: last.onOutage, afterPlan: last.afterPlan, planApproved: last.planApproved,
          follow, unsubscribe: idle.unsubscribe, permissions: idle.permissions,
        };
        session.idle = undefined;
        follow.turn = turn;
        // A command left in the background still has its row from before.
        follow.relay = new TimelineRelay(`delegate:${delegate.id}:${id}`, new Map(follow.relay.running));
        follow.work = { ...follow.work, quiet: true };
        session.active = turn;
        emit({ type: "session.turn", sessionId: session.id, turnId: id, state: "started" });
        noteRunning(session, turn, follow.work);
        persist(session);
        watch(session, turn, delegate, follow.work);
      }

      /** Follows the model of a chat that was just opened, and shows what it did by itself while the chat was closed. */
      async function followBound(session: Session) {
        const { binding, lastActivityAt } = session.state;
        const delegate = binding && safeRef(binding.delegateId);
        if (!delegate) return;
        const values = await readSettings();
        const recovery = session.state.hasImages ? "off" : recoveryOf(values);
        const turn: Turn = {
          ...newTurn(`opened-${randomUUID()}`), delegate, binding, tierName: findTier(values, binding.tierId)?.name,
          onQuota: recovery, onOutage: recovery, afterPlan: values.afterPlan,
        };
        const work: Work = { text: session.state.lastRequest ?? "", images: [], attachments: [], quiet: true };
        const follow: Follow = { turn, delegate, relay: new TimelineRelay(`delegate:${delegate.id}:${turn.id}`), work };
        const pass = deliverTo(session, follow);
        let waiting: NumberedEvent[] | undefined = [];
        /** Live events up to this number were shown with what was missed. */
        let end = -1;
        const subscription = delegate.timeline.subscribe((payload) => void (waiting ? waiting.push(payload) : pass(payload.event)));
        const idle: Idle = { follow, unsubscribe: subscription, permissions: new Set() };
        const open = () => sessions.get(session.id) === session && session.state.binding?.delegateId === delegate.id && !session.active && session.idle === idle;
        if (session.active || session.idle || sessions.get(session.id) !== session) return subscription();
        session.idle = idle;
        try {
          await subscription.ready;
          const agent = (await delegate.refresh())?.agent;
          if (!agent || agent.archivedAt || !open()) return;
          if (agent.model) turn.legModel = `${providerOf(binding.target)}/${agent.model}`;
          await untilShown(session, open);
          if (!open()) return;
          if (lastActivityAt !== undefined) {
            const since = { turn: "", sentAt: lastActivityAt };
            const theirs = await rowsSince(delegate, since);
            // Only what came well after the last turn, and not for someone who wrote in the model's own chat.
            if (theirs.lastAt !== undefined && theirs.lastAt > lastActivityAt + OWN_WORK_MS && !theirs.items.some((item) => item.type === "user_message")) {
              const mine = await rowsSince(deps.host().agents.ref(agentIdOf(session)), since);
              const missed = missedRows(mine.items, theirs.items);
              if (open() && missed.some((item) => item.type === "assistant_message")) {
                chatNote(session, "info", `${binding.target} went on by itself while this chat was closed. This is what it did.`);
                for (const item of missed) {
                  follow.relay.break();
                  const shown = follow.relay.accept(item);
                  if (shown) row(session, shown);
                }
                follow.relay.break();
                end = theirs.end;
              }
            }
          }
          if (open()) lookIn(session, idle, agent.activeTurn?.turnId);
        } finally {
          const early = waiting;
          waiting = undefined;
          for (const { event, seq } of early) if (event.type !== "timeline" || seq === undefined || seq > end) pass(event);
        }
      }

      /** The turn in which a delegate builds an approved plan. No message starts it. */
      function startBuildTurn(session: Session, open: OpenPlan): Turn {
        const turn: Turn = {
          ...newTurn(`build-${randomUUID()}`),
          delegate: open.follow.delegate,
          binding: open.binding,
          legModel: open.follow.turn.legModel,
          tierName: open.tierName,
          dispatched: true,
          sent: true,
          sentAt: Date.now(),
          afterPlan: open.follow.turn.afterPlan,
          onOutage: open.follow.turn.onOutage,
          follow: open.follow,
          unsubscribe: open.unsubscribe,
        };
        open.follow.turn = turn;
        session.openPlan = undefined;
        session.active = turn;
        emit({ type: "session.turn", sessionId: session.id, turnId: turn.id, state: "started" });
        noteRunning(session, turn, open.follow.work);
        persist(session);
        watch(session, turn, open.follow.delegate, open.follow.work);
        return turn;
      }

      /** Notes how long the turn's current model had it, when it ends or another model takes over. */
      function endLeg(turn: Turn, now = Date.now()) {
        if (turn.sentAt === undefined || !turn.binding) return;
        turn.legs = [...(turn.legs ?? []), { model: turn.legModel ?? turn.binding.target, ms: now - (turn.legSince ?? turn.sentAt) }];
        turn.legSince = now;
      }

      async function recordTurn(session: Session, turn: Turn, outcome: Extract<RouteEvent, { type: "turn" }>["outcome"]) {
        const endedAt = turn.endedAt ?? Date.now();
        if (turn.approval) await turn.approval;
        const { sentAt, delegate, planned } = turn;
        const { binding, tierName, legModel } = turn.tookMessage ?? turn;
        endLeg(turn, endedAt);
        const event: RouteEvent = {
          type: "turn",
          outcome,
          ...(binding && sentAt !== undefined
            ? { ...(tierName && binding.tierId ? { tier: tierName, tierId: binding.tierId } : {}), model: legModel ?? binding.target, ms: endedAt - sentAt }
            // None of the tier's models could take the message, which is that tier's failure.
            : (outcome === "failed" || outcome === "interrupted") && planned ? { tier: planned.name, tierId: planned.id } : {}),
          ...(turn.legs && turn.legs.length > 1 ? { models: turn.legs } : {}),
        };
        let { usage } = turn;
        // Codex, ACP agents and plugin providers report usage apart from the turn's end, and Paseo keeps
        // it on the agent. After a failed or stopped turn it could be an earlier turn's, so it is left out.
        if (!usage && outcome === "completed" && delegate) {
          usage = usageOf((await delegate.refresh().catch(() => null))?.agent.lastUsage);
        }
        record(session, { ...event, ...(usage ? { usage } : {}) });
      }

      /** Two delegates can use one turn ID, such as the message's own when a plan moves to its builder. */
      const turnKey = (delegate: AgentHandle, turnId: string) => `${delegate.id}:${turnId}`;

      function finish(session: Session, turn: Turn, state: "completed" | "canceled" | "failed", message?: string, metrics: ProviderMetric[] = []) {
        if (session.active !== turn) return;
        session.active = undefined;
        turn.ended.abort();
        session.lastFinished = turn.id;
        if (turn.delegateTurnId && turn.delegate) {
          session.endedTurnId = turnKey(turn.delegate, turn.delegateTurnId);
          if (state === "canceled") session.stoppedTurnIds.add(session.endedTurnId);
        }
        turn.routeChoice?.resolve("cancel");
        turn.routeChoice = undefined;
        turn.release?.();
        if (!turn.closed && turn.dispatched) goIdle(session, turn);
        if (state === "completed") {
          holdPlan(session, turn);
          if (turn.binding) {
            outages.clear(providerOf(turn.binding.target));
            const model = turn.legModel ?? turn.binding.target;
            spentQuotas.worked(quotaOf(model), turn.legSince ?? turn.sentAt ?? turn.startedAt, modelIdOf(model));
          }
        }
        const unsent = state !== "completed" && noteUnsent(session, turn);
        const { running } = session.state;
        const active = turn.sent && session.state.binding?.delegateId === turn.binding?.delegateId;
        if (running || active || unsent) {
          const left = running && (turn.closed ? { ...running, stopped: true } : session.openPlan ? { ...running, plan: true } : undefined);
          session.state = { ...session.state, running: left, ...(active ? { lastActivityAt: Date.now() } : {}) };
          persist(session);
        }
        releaseDelegateEvents(session, turn);
        if (!turn.unlogged) void recordTurn(session, turn, turn.closed ? "interrupted" : state === "canceled" ? "stopped" : state);
        const footer = state === "completed" && has("session.metrics") && turn.binding ? [...routeMetrics(turn.binding, turn.tierName), ...metrics] : [];
        emit({
          type: "session.turn",
          sessionId: session.id,
          turnId: turn.id,
          state,
          ...(message ? { error: { message } } : {}),
          ...(footer.length ? { metrics: footer } : {}),
        });
        if (turn.closed) return;
        const show = session.whenIdle;
        session.whenIdle = undefined;
        show?.();
        if (state !== "completed" || session.openPlan) return;
        if (turn.builds) void afterBuild(session, turn.id);
        else if (turn.sentAt !== undefined && Date.now() - turn.sentAt >= REVIEW_MIN_MS && turn.edited.size >= REVIEW_MIN_FILES && !turn.follow?.work.quiet) void offerReview(session, turn.id);
      }

      function open(input: Input<"session.open">) {
        // Each such delegate would make another, without end.
        if (input.config.env?.[DELEGATE_ENV] === "1") throw new Error("Auto cannot be the delegate of an Auto chat. Pick a real model for this route.");
        // Paseo also opens sessions with no agent, such as to list a draft's composer controls.
        const agentId = input.config.env?.[AGENT_ID_ENV];
        const stored = PersistedSchema.safeParse(input.persistence?.data);
        const own = agentId ? PersistedSchema.safeParse(deps.unfinished?.get(agentId)) : undefined;
        // Auto's own copy is there only while a turn is not over, and is then the newer one.
        const mine = own?.success && (!stored.success || own.data.key === stored.data.key) ? own.data : undefined;
        const state = mine ?? (stored.success ? stored.data : { key: randomUUID() });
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
          plans: new Map(),
          unsent: [],
          joined: new Set(),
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
        const left = agentId ? state.running : undefined;
        /** How the model is found. Asking for its commands wakes it up, and then one that was cut off looks as if it had finished. */
        let found: Found | undefined;
        if (agentId && state.binding) {
          const delegate = safeRef(state.binding.delegateId);
          if (delegate && left) {
            found = delegate.refresh();
            void found.catch(() => undefined).then(() => refreshCommands(session, delegate));
          } else if (delegate) void refreshCommands(session, delegate).then(() => followBound(session)).catch(() => undefined);
          void publishMetrics(session);
        }
        // Paseo owns the Auto chat's history, so there is nothing to replay.
        emit({ type: "session.ready", requestId: input.requestId, sessionId: input.sessionId });
        if (agentId && (state.asked || state.reviewing)) void serial(session, () => restoreAsked(session)).catch(() => undefined);
        if (left) {
          void serial(session, () => pickUp(session, left, found)).catch((error: unknown) => {
            if (sessions.get(session.id) === session) chatNote(session, "warning", `Auto could not look up what ${state.binding?.target ?? "the model"} did since this chat was cut off: ${describeError(error)}. The delegate chat has all of it.`);
          });
        }
      }

      /** A chat on screen may soon ask the classifier; a helper that waited too long is replaced now. */
      async function prewarm() {
        try {
          const api = deps.host();
          const values = await readSettings();
          if (values.classifier.mode !== "model") return;
          const providers = await knownProviders(api);
          // Opening a chat is no reason to ask for usage.
          warmClassifier(api, classifierFor(values, providers, readings.lastUsage), providers);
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
          const [refreshed, providers, values] = await Promise.all([api.agents.ref(binding.delegateId).refresh(), knownProviders(api), readSettings()]);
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

      const readings = new HostReadings((usage) => {
        spentQuotas.read(usage);
        for (const { quota, window, rose, ms } of pace.add(usage)) deps.record?.({ type: "usage", quota, window, rose, ms });
      });
      const knownProviders = (api: PaseoApi) => readings.providers(api);
      /** The saved settings. While the default tier has no model, empty tiers get suggested ones, so that routing works before all is set up. Nothing is saved. */
      const readSettings = async (): Promise<RoutingValues> => {
        const values = await deps.readSettings();
        if (!isUnconfigured(values) && defaultTier(values).entries.length) return values;
        const providers = await readings.providers(deps.host()).catch(() => null);
        return withSuggestions(values, [...(providers?.values() ?? [])]) ?? values;
      };
      const currentUsage = (api: PaseoApi) => readings.usageNow(api);
      /** The usage sources of the providers that the tiers use. */
      const sourcesOf = (values: RoutingValues, providers: ProviderMap | null) =>
        new Set(
          values.tiers
            .flatMap((tier) => tier.entries)
            .filter((entry) => entry.enabled && providerProblem(providers, entry.provider) === null)
            .map((entry) => entry.provider),
        );
      const freshUsage = (api: PaseoApi, values: RoutingValues, providers: ProviderMap | null) => readings.usageFresh(api, sourcesOf(values, providers));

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
      function delegateConfig(session: Session, candidate: Candidate, provider: string, providers: ProviderMap | null, controls = session.controls) {
        const info = providers?.get(candidate.provider);
        const modes = providerModesOf(candidate.provider, info);
        const mode = translateMode(controls.mode, modes);
        const model = info ? modelOf(info, modelIdOf(provider)) : undefined;
        const offered = model ? (model.thinkingOptions ?? []).map((option) => option.id) : null;
        const thinking = resolveThinking(controls.thinking, candidate.thinking, offered);
        const thinkingLabel = thinking.id && (model?.thinkingOptions?.find((option) => option.id === thinking.id)?.label ?? thinking.id);
        const label = thinkingLabel ? `${candidate.target} (thinking: ${thinkingLabel}${thinking.stepDown ? `, ${thinking.stepDown}` : ""})` : candidate.target;
        const options = { ...mode.options, ...speedOptions(controls.speed, modes) };
        const notes: string[] = [];
        if (mode.fallback) notes.push(`Permissions: ${mode.fallback}.`);
        else if (controls.mode !== DEFAULT_MODE) {
          const native = nativeModeLabel(mode, info?.modes ?? []);
          if (native) notes.push(`Permissions: ${modeLabel(mode.effective)}, which ${candidate.provider} runs as ${native}.`);
        }
        if (!thinking.id && thinking.stepDown) notes.push(`Thinking: ${thinking.stepDown}, so ${candidate.target} keeps its default.`);
        if (controls.speed !== DEFAULT_SPEED && modes.modes.length && !speedApplies(modes)) {
          notes.push(`Speed: ${SPEEDS.find((speed) => speed.value === controls.speed)?.label} applies to Codex models only, so ${candidate.provider} runs at its usual speed.`);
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

      /** Archives a delegate that was started for a turn which no longer wants it, or puts the chat's own one back. */
      async function discard(started: Started | null) {
        if (started?.undo) await started.undo();
        else void started?.handle.archive().catch(() => undefined);
      }

      /**
       * How the chat's own session would move to this model and keep its conversation, or null when
       * it cannot, and a new session with a summary is needed. Codex accepts any model and thinking
       * level without an error, so both must be ones the provider lists.
       */
      async function keptMove(api: PaseoApi, session: Session, running: Running, candidate: Candidate, providers: ProviderMap | null, values: RoutingValues, building = false) {
        const { handle, agent, binding } = running;
        if (!canConfigure(handle) || agent.archivedAt || !agent.model) return null;
        if (candidate.provider !== providerOf(binding.target) || !keepers.has(candidate.provider)) return null;
        // A plan is approved during Claude's turn; any other move waits for an idle session.
        if (agent.activeTurn && !building) return null;
        const info = providers?.get(candidate.provider);
        if (!info?.models?.length) return null;
        const target = await resolveModel(api, candidate.target, info.models);
        const model = info.models.find((item) => item.id === modelIdOf(target));
        if (!model) return null;
        const start = delegateConfig(session, candidate, target, providers);
        const thinking = start.config.thinkingOptionId ?? null;
        if (thinking && !model.thinkingOptions?.some((option) => option.id === thinking)) return null;
        // Asking for the same model again is how a user starts it afresh.
        if (agent.model === model.id && (agent.thinkingOptionId ?? null) === thinking) return null;
        const reads = values.tiers.flatMap((tier) => tier.entries).find((entry) => entry.id === candidate.entryId)?.readsImages;
        if (session.state.hasImages && reads === false) return null;
        const used = usageOf(agent.lastUsage)?.contextWindowUsedTokens;
        if (used !== undefined && model.contextWindowMaxTokens && used > model.contextWindowMaxTokens * FITS_WINDOW) return null;

        // The approval sets the mode a plan is built in. Controls that only mirror the delegate change nothing on it.
        const settings = building || !session.controlsChosen ? {} : { modeId: start.config.modeId, options: start.config.options as Record<string, unknown> | undefined };
        const now = (agent.options ?? {}) as Record<string, unknown>;
        const patch = (modeId: string | null | undefined, options: Record<string, unknown> | undefined): Partial<ConfigPatch> => ({
          ...(modeId ? { modeId } : {}),
          ...(options && Object.keys(options).length ? { options } : {}),
        });
        const next: ConfigPatch = { model: model.id, thinkingOptionId: thinking, ...patch(settings.modeId, settings.options) };
        const before: ConfigPatch = {
          model: agent.model,
          thinkingOptionId: agent.thinkingOptionId ?? null,
          ...patch(settings.modeId && agent.currentModeId, settings.options && Object.fromEntries(Object.keys(settings.options).map((key) => [key, now[key] ?? null]))),
        };
        return {
          async run(): Promise<Started> {
            await reconfigure(handle, candidate.provider, next, before);
            return {
              handle,
              candidate: start.candidate,
              model: target,
              failed: [],
              notes: building ? [] : [...start.notes, KEPT_NOTE],
              undo: () => reconfigure(handle, candidate.provider, before, next).catch(() => undefined),
            };
          },
        };
      }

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
          item.model === provider && (item.raised || fits(item.thinking)) && Date.now() - item.leftAt < PARKED_FOR_MS);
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
          const level = start.candidate.thinking || null;
          if (parked.raised && (agent.thinkingOptionId ?? null) !== level) {
            if (!agent.model || !canConfigure(handle)) throw new Error("not usable");
            await reconfigure(handle, start.candidate.provider, { model: agent.model, thinkingOptionId: level }, { model: agent.model, thinkingOptionId: agent.thinkingOptionId ?? null });
          }
          const candidate = parked.raised || parked.thinking === start.candidate.thinking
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
      async function providersWithModes(api: PaseoApi, session: Session, turn: Turn, provider: string, providers: ProviderMap | null, until: number, mode = session.controls.mode): Promise<{ providers: ProviderMap | null; blocked?: string }> {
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

      async function startDelegate(api: PaseoApi, session: Session, turn: Turn, plan: RoutePlan, providers: ProviderMap | null, keep?: { running: Running; values: RoutingValues; optional: boolean }, controls = session.controls): Promise<Started | null> {
        const keepNotes: string[] = [];
        const failed: RoutePlan["skipped"] = [];
        // One wait for the whole attempt, however many candidates are still loading.
        const modesDeadline = Date.now() + (deps.modesWaitMs ?? MODES_WAIT_MS);
        const providersAtPlan = providers;
        for (const planned of plan.candidates) {
          if (!current(session, turn)) return null;
          let candidate = planned;
          try {
            const waited = await providersWithModes(api, session, turn, planned.provider, providers, modesDeadline, controls.mode);
            providers = waited.providers;
            if (!current(session, turn)) return null;
            if (waited.blocked) throw new Error(waited.blocked);
            // A wait reads the providers again, and any candidate may be unavailable by now.
            const problem = providers === providersAtPlan ? null : providerProblem(providers, planned.provider);
            if (problem) throw new Error(problem);
            const kept = keep && await keptMove(api, session, keep.running, planned, providers, keep.values);
            if (kept) {
              try {
                return { ...(await kept.run()), failed };
              } catch (error) {
                // The current model still works, so a move nobody asked for is not worth a new session.
                if (keep.optional) throw error;
                keepNotes.push(`Its session could not change model (${describeError(error)}).`);
              }
              if (!current(session, turn)) return null;
            }
            const provider = await resolveModel(api, planned.target, providers?.get(planned.provider)?.models);
            const start = delegateConfig(session, planned, provider, providers, controls);
            candidate = start.candidate;
            const parked = await reopenParked(api, session, start, provider);
            if (parked) {
              return { ...parked, model: provider, failed, notes: [...start.notes, ...keepNotes, "It continues its earlier session in this chat, with a summary of what happened since."] };
            }
            if (!current(session, turn)) return null;
            // No prompt goes with creation, so a failure here cannot have delivered the message.
            const { handle, notes } = await createDelegate(api, session, turn, {
              parent: agentIdOf(session),
              cwd: session.cwd,
              title: `Auto · ${candidate.target}`,
              idempotencyKey: `${session.state.key}:${turn.id}:${candidate.target}:${candidate.thinking}:${controls.mode}:${controls.speed}`,
              config: start.config,
              metadata: { [DELEGATE_METADATA_KEY]: { target: provider, ...(candidate.tierId ? { tierId: candidate.tierId } : {}) } },
            });
            return { handle, candidate, model: provider, failed, notes: [...start.notes, ...keepNotes, ...notes] };
          } catch (error) {
            failed.push({ label: candidate.label, reason: `failed to start: ${describeError(error)}` });
          }
        }
        if (!current(session, turn)) return null;
        const skipped = [...plan.skipped, ...failed];
        if (skipped.length === 0) {
          throw new Error(`${plan.tier ? `${plan.tier.name} has` : "Auto has"} no model that is turned on. Add one, or turn one on, in Settings → Plugins → Auto router.`);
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

      /** What came before the chat's first model: messages that none got, and any history from before the chat moved to Auto. */
      async function unsentHistory(api: PaseoApi, session: Session, turn: Turn, work: Work, values: RoutingValues, toTarget: string): Promise<Handoff | null> {
        const last = session.unsent.at(-1);
        // A bare /reroute sends the last one as its message.
        const asMessage = work.reroute && !work.reroute.instructions ? last : undefined;
        // Paseo's own summary of an earlier provider's chat goes along as it was, so only the messages since are added.
        const summed = work.attachments.some((item) => "title" in item && item.title === SWITCH_HISTORY_TITLE);
        const entries = summed ? session.unsent.filter((item) => item !== asMessage).map(({ work: { text } }) => ({ type: "user_message", text })) : undefined;
        return handoffFor(api, session, values, null, toTarget, work.text, { turnId: turn.id, unsent: true, entries, ...(asMessage ? { except: asMessage.id } : {}) });
      }

      async function handoffFor(
        api: PaseoApi,
        session: Session,
        values: RoutingValues,
        fromTarget: string | null,
        toTarget: string,
        currentText: string,
        { turnId, interruptedRequest, since, unsent, except, ...known }: { turnId?: string; interruptedRequest?: string; since?: number; unsent?: boolean; except?: string; entries?: HandoffEntry[] } = {},
      ): Promise<Handoff | null> {
        const history = known.entries ? { entries: known.entries, hasOlder: false } : await chatHistory(api, session, values.handoffBudgetChars, since);
        const { hasOlder } = history;
        const entries = history.entries.filter((entry) => except === undefined || (entry.messageId !== except && entry.clientMessageId !== except));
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
          ...(unsent ? { unsent } : {}),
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
        const declined = session.state.escalationDeclined;
        if (session.state.hinted?.includes(match.tier.id) || declined?.includes(match.tier.id) || declined?.includes(easierKey(match.tier))) return null;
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
          if (request.tier) return planReroute(values, request.tier, previous, staying(options, previous));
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

      /** A move the user or a harder task asks for keeps to the provider that can take the conversation along. */
      function staying(options: PlanOptions, binding: Binding | undefined): PlanOptions {
        const provider = binding && providerOf(binding.target);
        const handle = provider && keepers.has(provider) ? safeRef(binding.delegateId) : null;
        return handle && canConfigure(handle) ? { ...options, stayOn: provider } : options;
      }

      /** Counts the turn's chosen quota from now on, so that chats started together spread out. */
      function hold(turn: Turn, candidate: Candidate | undefined, providers: ProviderMap | null) {
        turn.release?.();
        turn.release = candidate && ledger.hold(quotaOf(candidate.target, providers));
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
        how: string,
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
              description: copy?.description ?? `${reason} Keep ${from} or send this message to ${to} ${how}.`,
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
        running: Running,
        currentModel: string,
        quota: ReturnType<typeof quotaNote>,
        patch: Partial<Persisted>,
      ): Promise<Proposal | undefined> {
        const { binding } = running;
        if (!work.text || work.command || work.quiet) return;
        const asks = has("permission");
        if (!asks && values.escalate !== "auto" ) return;
        const isCurrent = (candidate: Candidate) => candidate.target === binding.target ||
          (candidate.provider === providerOf(binding.target) && (
            modelIdOf(candidate.target) || modelOf(options.providers?.get(candidate.provider), "")?.id
          ) === currentModel);
        const judge = classifierFor(values, options.providers ?? null, options.usage ?? null);
        const { lastActivityAt, lastRequest, taskRequest, firstRequest } = session.state;
        let paused: Pause | undefined = lastActivityAt !== undefined && Date.now() - lastActivityAt >= PAUSE_MS ? "idle" : session.state.compacted ? "compacted" : undefined;
        if (session.state.compacted) patch.compacted = undefined;
        if (
          asks && values.idleRouteHours > 0 && values.classifier.mode === "model" && lastRequest &&
          lastActivityAt !== undefined && Date.now() - lastActivityAt >= values.idleRouteHours * HOUR_MS &&
          !skipSlow(session, judge, "new-task")
        ) {
          turn.asked = true;
          const verdict = await classify({
            api, values: judge, providers: options.providers ?? null, text: work.text, signal: turn.ended.signal,
            resume: { task: taskRequest ?? firstRequest ?? lastRequest, lastRequest },
          });
          if (!current(session, turn)) return;
          recordVerdict(session, judge, "new-task", verdict);
          turn.waited = verdict.failure === "timeout" || verdict.failure === "unavailable";
          // One answer about where this message belongs is enough.
          if (verdict.answered) {
            turn.judged = true;
            paused = undefined;
          }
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
        const escalation = await proposeEscalation(api, session, turn, work, values, judge, options, running, tier, asks, paused, patch);
        if (escalation) return escalation;
        if (!current(session, turn)) return;
        if (readings.lastUsage && readings.lastUsage !== options.usage) {
          options = { ...options, usage: readings.lastUsage };
          quota = quotaNote(session, values, binding, currentModel, readings.lastUsage);
        }
        // Within the hour the model has room again, and a move would cost the chat its context.
        if (!asks || recoveryOf(values) === "off" || !quota || quota.stay || !tier) return;
        let plan = planTier(values, tier, "current model is over its usage limit", options);
        let alternative = plan.candidates.find((candidate) => candidate.tierId === tier.id && candidate.quota?.level === "ok" && !isCurrent(candidate));
        if (!alternative && plan.candidates.some((candidate) => candidate.tierId === tier.id && candidate.quota?.level === "unknown" && !isCurrent(candidate))) {
          const fresh = await freshUsage(api, values, options.providers ?? null);
          if (!current(session, turn)) return;
          plan = planTier(values, tier, "current model is over its usage limit", { ...options, usage: fresh });
          alternative = plan.candidates.find((candidate) => candidate.tierId === tier.id && candidate.quota?.level === "ok" && !isCurrent(candidate));
        }
        if (alternative) return { plan: { ...plan, candidates: [alternative] }, about: "over-quota", reason: quota.detail };
      }

      /**
       * The chat's own model one thinking level up, or null when Auto may not or cannot raise it: the
       * user picked a level, it is at High already, or the change would lose the conversation.
       */
      async function moreThinking(api: PaseoApi, session: Session, running: Running, tier: Tier, providers: ProviderMap | null, values: RoutingValues): Promise<MoreThinking | null> {
        const { agent, binding } = running;
        if (session.controls.thinking !== DEFAULT_THINKING || !session.controlsChosen) return null;
        const provider = providerOf(binding.target);
        const model = modelOf(providers?.get(provider), modelIdOf(binding.target));
        if (!model || agent.model !== model.id) return null;
        const offered = model.thinkingOptions ?? [];
        const now = agent.thinkingOptionId ?? model.defaultThinkingOptionId ?? offered.find((option) => option.isDefault)?.id;
        const next = raisedThinking(now, offered.map((option) => option.id));
        if (!next) return null;
        const candidate: Candidate = {
          target: binding.target, provider, thinking: next, label: binding.target, tierId: tier.id, tierName: tier.name,
          ...(binding.entryId ? { entryId: binding.entryId } : {}),
        };
        const move = await keptMove(api, session, running, candidate, providers, values).catch(() => null);
        const label = (id: string | undefined) => offered.find((option) => option.id === id)?.label ?? id ?? "";
        return move && { candidate, move, from: label(now), to: label(next) };
      }

      /**
       * A strict, per-message check: when the classifier is clearly sure the message needs a tier
       * ranked above the chat's own, propose it. One tier up, the chat's model first thinks harder if
       * it can, and only a later message moves the chat; a chat on the top tier can only think harder.
       * Short messages, chats with nowhere to go and what the user declined skip the classifier call.
       * So does a message when the classifier's helper could not start, and, after several checks in a
       * row that changed nothing, most messages for a while. A harder tier's own keywords have even
       * a short message checked.
       *
       * After a pause, when the conversation must be read again in any case or was just summed up, the
       * same question can also name an easier tier. Auto then always asks, and only offers a move that
       * keeps the conversation.
       */
      async function proposeEscalation(
        api: PaseoApi,
        session: Session,
        turn: Turn,
        work: Work,
        values: RoutingValues,
        /** The same settings with the classifier to ask. */
        judge: RoutingValues,
        options: PlanOptions,
        running: Running,
        tier: Tier | undefined,
        asks: boolean,
        paused: Pause | undefined,
        patch: Partial<Persisted>,
      ): Promise<Proposal | undefined> {
        if (values.escalate === "off" || values.classifier.mode !== "model" || !tier) return;
        if (values.escalate === "ask" && !asks) return;
        const { binding } = running;
        const text = work.text.trim();
        const size = messageSize(text);
        const long = size.chars >= ESCALATE_MIN_CHARS && size.words >= ESCALATE_MIN_WORDS;
        const rank = values.tiers.findIndex((candidate) => candidate.id === tier.id);
        const usable = new Set(classifierTiers(values).map((candidate) => candidate.id));
        const declined = new Set(session.state.escalationDeclined ?? []);
        // Tiers are listed hardest first, so the ones above this chat's tier are the harder ones.
        const above = values.tiers.slice(0, rank).filter((candidate) => usable.has(candidate.id));
        const open = above.filter((candidate) => !declined.has(candidate.id));
        const named = open.some((candidate) => tierMatches(values, candidate, text));
        const harder = long || named ? open : [];
        const top = above.length === 0;
        const provider = providerOf(binding.target);
        // A tier the user named is not Auto's to lower. One Auto proposed and the user accepted is.
        const lowers = paused && asks && size.words >= EASIER_MIN_WORDS && !session.state.named && keepers.has(provider) && canConfigure(running.handle);
        const easier = lowers
          ? values.tiers.slice(rank + 1).filter((candidate) => usable.has(candidate.id) && !declined.has(easierKey(candidate)) &&
              candidate.entries.some((entry) => entry.enabled && entry.provider === provider && entry.model !== running.agent.model))
          : [];
        if (!easier.length && (top ? !long : harder.length === 0)) return;
        // Below the top tier, thinking rises once; the next hard message moves the chat.
        const more = (top ? !long : harder.length === 0) || declined.has(MORE_THINKING) || (!top && session.state.raised)
          ? null : await moreThinking(api, session, running, tier, options.providers ?? null, values);
        if (!current(session, turn) || (top && !more && !easier.length)) return;
        // A pause saved before 1.10 has no deadline. Resume checking instead of extending it.
        const pace = session.state.escalationPace;
        const expired = pace?.skip && (!pace.until || Date.now() >= pace.until);
        const checks = pace && !expired ? pace : { stays: 0, skip: 0 };
        const resting = checks.skip > 0;
        if (resting && !easier.length && !(top ? [tier] : harder).some((candidate) => tierMatches(values, candidate, text))) {
          patch.escalationPace = { ...checks, skip: checks.skip - 1 };
          record(session, { type: "classify", purpose: "harder-tier", outcome: "paused" });
          return;
        }
        if (skipSlow(session, judge, "harder-tier")) return;
        // With no helper ready, as after a quiet hour or a restart, the message waits a little for one.
        // After a long pause it is asked in any case, since that is the moment for an easier tier.
        const helper = classifierReady(api, judge, options.providers ?? null);
        const waits = !turn.waited && (helper === "wait" || (paused === "idle" && easier.length > 0));
        if (!waits && helper !== "ready") {
          record(session, { type: "classify", purpose: "harder-tier", outcome: "not-ready" });
          return;
        }
        const { lastRequest } = session.state;
        turn.asked = true;
        const verdict = await classify({
          api, values: judge, providers: options.providers ?? null, text, signal: turn.ended.signal,
          escalate: { current: tier, harder, ...(easier.length ? { easier, thinking: Boolean(more) } : {}), ...(lastRequest ? { previousRequest: lastRequest } : {}) },
          timeoutMs: waits ? CLASSIFIER_TIMEOUT_MS : ESCALATE_TIMEOUT_MS, coldTimeoutMs: waits ? CLASSIFIER_TIMEOUT_MS : ESCALATE_TIMEOUT_MS,
        });
        if (!current(session, turn)) return;
        recordVerdict(session, judge, "harder-tier", verdict);
        turn.judged ||= verdict.answered;
        if (!verdict.tier) {
          // A failure says nothing about the chat's work.
          if (!verdict.answered) return;
          const stays = checks.stays + 1;
          patch.escalationPace = stays >= ESCALATE_STAYS ? { stays, skip: ESCALATE_PAUSE, until: Date.now() + ESCALATE_PAUSE_MS } : { stays, skip: 0 };
          return;
        }
        patch.escalationPace = undefined;
        const target = verdict.tier;
        const automatic = values.escalate === "auto";
        const why = verdict.why ? ` (${verdict.why})` : "";
        if (easier.includes(target)) {
          const plan = planTier(values, target, `easier task · ${verdict.why || verdict.reason}`, staying(options, binding));
          for (const candidate of plan.candidates) {
            if (candidate.tierId !== target.id || candidate.provider !== provider || candidate.quota?.level === "over") continue;
            if (!(await keptMove(api, session, running, candidate, options.providers ?? null, values).catch(() => null))) continue;
            return { plan: { ...plan, candidates: [candidate], skipped: [], notes: [] }, about: "easier-tier", tier: target, reason: `This message looks like ${target.name} work${why}.` };
          }
          return;
        }
        if (more && (top || target === above.at(-1))) {
          return {
            plan: { tier, reason: `harder message · ${verdict.why || verdict.reason}`, candidates: [more.candidate], skipped: [], notes: [] },
            about: "more-thinking", automatic, raise: more,
            reason: top ? `This message looks hard${why}.` : `This message looks harder than ${tier.name} work${why}.`,
          };
        }
        const plan = planTier(values, target, `harder task · ${verdict.why || verdict.reason}`, staying(options, binding));
        const best = plan.candidates[0];
        if (!best || best.quota?.level === "over" || best.target === binding.target) return;
        return { plan: { ...plan, candidates: [best] }, about: "harder-tier", automatic, tier: target, reason: `This message looks like ${target.name} work${why}.` };
      }

      function record(session: Session, event: RouteEvent) {
        if (event.type === "route" || (event.type === "review" && event.model)) {
          if (event.type === "route") session.active?.release?.();
          const quota = arrivalOf(event.type === "route" ? event : { to: event.model });
          if (quota) ledger.add(quota);
        }
        deps.record?.({ ...event, ...(session.agentId ? { chat: session.agentId } : {}) });
      }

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
          ...(verdict.failure ? { failure: verdict.failure } : {}),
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
        /** A new or reopened delegate, which is archived again unless it accepts the message. */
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
        const [values, providers] = await Promise.all([readSettings(), knownProviders(api), ledger.ready]);
        const previous = session.state.binding;
        // A chat that keeps its model needs no new reading.
        const usageNow = await (!previous || work.reroute ? readings.usageToRoute(api, sourcesOf(values, providers)) : currentUsage(api));
        turn.onQuota = work.command || work.reroute ? "off" : recoveryOf(values);
        // Another model may not have the command, and this one would run it twice.
        turn.onOutage = work.command ? "off" : recoveryOf(values);
        const options = planOptions(values, { hasImages: work.images.length > 0, providers, usage: usageNow });
        /** Models that read images come first when an earlier message, which no model got, had one. The chat does without it when there are none. */
        const planWith = (base: PlanOptions, make: (options: PlanOptions) => RoutePlan): RoutePlan => {
          const plan = work.carried?.length && !base.hasImages ? make({ ...base, hasImages: true }) : undefined;
          return plan && !plan.error && plan.candidates.length ? plan : make(base);
        };
        let approved: { plan: RoutePlan; started: Started; handoff: Handoff | null; cause: Proposal["about"]; by?: "auto" | "user" } | undefined;
        /** The chat's current model, once its delegate is known to be there. */
        let previousModel: string | undefined;
        const modelNow = (binding: Binding, model: string | null | undefined) => (model ? `${providerOf(binding.target)}/${model}` : binding.target);
        const notes: Note[] = [];
        const patch: Partial<Persisted> = work.images.length ? { hasImages: true } : {};
        turn.afterPlan = values.afterPlan;
        let running: Running | undefined;
        // A bare /reroute sends no message of the user's.
        const countMessage = () => {
          const { choice } = session.state;
          if (choice && !work.quiet && (!work.reroute || work.reroute.instructions)) patch.choice = { ...choice, messages: choice.messages + 1 };
        };
        countMessage();
        if (!session.state.firstRequest && work.text && !work.command && !work.quiet) patch.firstRequest = work.text.slice(0, FIRST_REQUEST_LIMIT);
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
          const handle = api.agents.ref(previous.delegateId);
          const agent = (await handle.refresh().catch(() => null))?.agent;
          if (agent && !agent.archivedAt) {
            previousModel = modelNow(previous, agent.model);
            running = { handle, agent, binding: previous };
          }
        }
        if (previous && !work.reroute && !restart) {
          // A missing delegate can be replaced automatically. An available one requires approval
          // before an optional switch.
          const handle = api.agents.ref(previous.delegateId);
          const refreshed = await handle.refresh();
          if (refreshed && !refreshed.agent.archivedAt) {
            const currentModel = refreshed.agent.model || modelIdOf(previous.target);
            const usage = readings.lastUsage ?? usageNow;
            let quota = quotaNote(session, values, previous, currentModel, usage);
            previousModel = modelNow(previous, refreshed.agent.model);
            let staleTurnId = refreshed.agent.activeTurn?.turnId;
            const mine: Running = { handle, agent: refreshed.agent, binding: previous };
            const proposal = staleTurnId ? undefined : await proposeRoute(api, session, turn, work, values, { ...options, usage }, mine, currentModel, quota, patch);
            if (!current(session, turn)) return null;
            if (proposal) {
              const target = proposal.plan.candidates[0]!.target;
              const { raise, tier: other, automatic } = proposal;
              const here = findTier(values, previous.tierId)?.name;
              const easier = proposal.about === "easier-tier";
              const keeps = raise ? raise.move : await keptMove(api, session, mine, proposal.plan.candidates[0]!, providers, values).catch(() => null);
              if (!current(session, turn)) return null;
              const how = keeps ? "with the whole conversation" : "with a chat summary";
              const choice: RouteChoice = automatic
                ? "switch"
                : await askRouteChoice(
                    session, turn, previous.target, target, proposal.reason, how,
                    raise ? {
                      title: "This message may need more thinking",
                      description: `${proposal.reason} Raise thinking on ${previous.target} from ${raise.from} to ${raise.to}, or send it as it is. Either way the chat keeps its whole conversation.`,
                      keep: `Stay on ${raise.from}`,
                      switchLabel: `Use ${raise.to}`,
                    } : other && {
                      title: easier ? `This looks like ${other.name} work` : `This task looks harder than ${here ?? "this tier"}`,
                      description: `${proposal.reason} Switch to ${other.name} (${target}) ${how}, or send it to ${previous.target}.${easier ? " Auto does not ask about this tier again in this chat if you stay." : ""}`,
                      keep: `Stay on ${here ?? previous.target}`,
                      switchLabel: `Switch to ${other.name}`,
                    },
                  );
              if (!current(session, turn)) return null;
              if (!automatic) record(session, { type: "choice", about: proposal.about, choice });
              const refused = raise ? MORE_THINKING : other && (easier ? easierKey(other) : other.id);
              if (choice === "keep" && refused) patch.escalationDeclined = [...(session.state.escalationDeclined ?? []), refused].slice(-10);
              // The question was this tier's one suggestion.
              if (choice === "keep" && proposal.about === "new-task") patch.hinted = [...(session.state.hinted ?? []), proposal.plan.candidates[0]!.tierId ?? ""].filter(Boolean).slice(-20);
              if (choice === "cancel") {
                finish(session, turn, "canceled");
                return null;
              }
              if (choice === "switch") {
                // The current model still works, so a switch that cannot start keeps the chat there.
                const started = await (raise
                  ? raise.move.run().then((done) => ({ ...done, notes: ["Thinking stays there until the chat changes model or starts a new task."] }))
                  : startDelegate(api, session, turn, proposal.plan, providers, { running: mine, values, optional: true })
                ).catch((error: unknown) => {
                  notes.push({ key: "switch", level: "warning", message: `${raise ? `Thinking could not be raised to ${raise.to}` : "The switch failed"}, so this message stays on ${previous.target}. ${describeError(error)}` });
                  return null;
                });
                if (!current(session, turn)) {
                  await discard(started);
                  return null;
                }
                if (started) {
                  // As with /reroute, a missing summary is a warning, not a reason to drop the message.
                  const handoff = started.undo ? null : await handoffFor(api, session, values, previous.target, target, work.text, { turnId: turn.id, since: started.leftAt }).catch((error: unknown) => {
                    notes.push({ key: "handoff", level: "warning", message: `Auto could not build a handoff summary: ${describeError(error)}` });
                    return null;
                  });
                  if (!current(session, turn)) {
                    await discard(started);
                    return null;
                  }
                  approved = { plan: proposal.plan, started, handoff, cause: proposal.about,
                    // More thinking and a move away from a used-up limit say nothing about the tier, so nobody chose it.
                    ...(proposal.about === "over-quota" || raise ? {} : { by: other && !automatic ? "user" as const : "auto" as const }) };
                }
              }
            }
            if (!approved) {
              // Something else can have started on the delegate while the classifier thought.
              if (turn.asked) staleTurnId = (await handle.refresh().catch(() => null))?.agent.activeTurn?.turnId;
              if (!current(session, turn)) return null;
              if (readings.lastUsage && readings.lastUsage !== usage) {
                quota = quotaNote(session, values, previous, currentModel, readings.lastUsage);
              }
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
              const hint = work.command || work.quiet || turn.judged ? null : tierHint(session, values, previous, work.text);
              if (hint) {
                notes.push(hint.note);
                patch.hinted = hint.hinted;
              }
              // A permission change reaches the running model with the next message.
              const mode = session.controlsChosen ? translateMode(session.controls.mode, providerModesOf(provider, providers?.get(provider))).modeId : undefined;
              const sessionMode = mode && mode !== refreshed.agent.currentModeId ? mode : undefined;
              let binding = previous;
              if (session.state.raised && patch.taskRequest) {
                // The harder work that thinking was raised for is over.
                const model = modelOf(providers?.get(provider), currentModel);
                const level = resolveThinking(DEFAULT_THINKING, boundEntry(values, previous)?.thinking ?? "", model ? (model.thinkingOptions ?? []).map((option) => option.id) : null).id;
                if (await applyThinking(session, handle, previous, model, level)) {
                  binding = { ...previous, thinking: level };
                  Object.assign(patch, { binding, raised: undefined });
                  notes.push({ key: "thinking", level: "info", message: `This is a new task, so thinking is back to ${model?.thinkingOptions?.find((option) => option.id === level)?.label ?? level ?? "the model's default"}.` });
                }
                if (!current(session, turn)) return null;
              }
              return {
                handle,
                binding,
                tierName: findTier(values, previous.tierId)?.name,
                created: false,
                previousModel,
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
        let plan = approved?.plan ?? (restart && previous ? planRestart(values, previous, options) : planWith(options, (wanted) => planFor(values, work, previous, wanted, providers, notes, match)));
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
          const judge = classifierFor(values, providers, usageNow);
          const verdict = await classify({ api, values: judge, providers, text: work.text, signal: turn.ended.signal, fallback: undecidedFallback(matched) });
          if (!current(session, turn)) return null;
          recordVerdict(session, judge, "first-message", verdict);
          if (verdict.tier) by = { method: "classifier" };
          // The classifier can take seconds. Its own quota, or another chat's, may have run out meanwhile.
          const now = planOptions(values, { hasImages: options.hasImages, providers, usage: readings.lastUsage ?? usageNow });
          const { tier } = verdict;
          const undecided = matched;
          plan = planWith(now, (wanted) => (tier ? planTier(values, tier, verdict.reason, wanted) : { ...planMatched(values, undecided, wanted), reason: verdict.reason }));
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
        if (isSuggested(plan.candidates[0]?.entryId)) plan.reason = `${plan.reason} · ${SUGGESTED_REASON}`;
        // A replacement for a lost delegate thinks as hard as that one did.
        const keepsLevel = (candidate: Candidate) => Boolean(session.state.raised && previous?.entryId && !approved && !work.reroute && !restart && candidate.entryId === previous.entryId);
        plan.candidates = plan.candidates.map((candidate) => (keepsLevel(candidate) ? { ...candidate, thinking: previous?.thinking ?? "" } : candidate));
        turn.planned = plan.tier;
        if (!approved && !restart) hold(turn, plan.candidates[0], providers);
        const started = approved?.started ?? await startDelegate(api, session, turn, plan, providers, running && { running, values, optional: false });
        if (!started) return null;
        const candidate: Candidate = started.candidate;
        const binding: Binding = {
          target: candidate.target,
          // A restart keeps the chat's original reason, which decides how its entry is found.
          reason: (restart || approved?.cause === "more-thinking") && previous ? previous.reason : plan.reason,
          delegateId: started.handle.id,
          ...(candidate.tierId ? { tierId: candidate.tierId } : {}),
          ...(candidate.entryId ? { entryId: candidate.entryId } : {}),
          ...(candidate.thinking ? { thinking: candidate.thinking } : {}),
        };
        plan.notes.push(...started.notes);
        if (work.carried?.length) {
          const reads = values.tiers.flatMap((tier) => tier.entries).find((entry) => entry.id === candidate.entryId)?.readsImages;
          if (reads === false) plan.notes.push("The image from your earlier message was left out, because this model does not read images.");
          else {
            work.images = [...work.carried, ...work.images];
            patch.hasImages = true;
          }
        } else if (session.state.unsent?.images && !previous) plan.notes.push("The image from your earlier message is no longer here, so send it again if it is needed.");
        // The instructions of a /reroute are known only now that it was read.
        if (work.reroute) countMessage();
        const chosen = chosenBy(session, values, binding, patch, previous, {
          auto: approved ? approved.by === "auto" : !previous && !work.reroute?.names,
          user: approved ? approved.by === "user" : work.reroute?.names === "tier",
          by: approved ? { method: "classifier" } : by,
        });
        const route: Note = { key: "route", level: "info", message: "" };
        notes.push(route);
        // Said once, when the chat gets its first model.
        if (firstRun || (isSuggested(candidate.entryId) && !previous)) notes.push({ key: "setup", level: "warning", message: "Choose where Auto sends chats in Settings → Plugins → Auto router." });

        let handoff: Handoff | null = approved?.handoff ?? null;
        if (previous && !approved && !started.undo) {
          const shown = work.reroute ? `/reroute ${work.reroute.args}` : work.text;
          handoff = await handoffFor(api, session, values, previous.target, binding.target, shown, { turnId: turn.id, since: started.leftAt }).catch((error: unknown) => {
            notes.push({ key: "handoff", level: "warning", message: `Auto could not build a handoff summary: ${describeError(error)}` });
            return null;
          });
        }
        if (!previous && session.state.unsent) {
          handoff = await unsentHistory(api, session, turn, work, values, binding.target).catch((error: unknown) => {
            notes.push({ key: "handoff", level: "warning", message: `Auto could not pass on your earlier messages, which no model got: ${describeError(error)}` });
            return null;
          });
          if (handoff) plan.notes.push("It also gets your earlier messages, which no model had.");
        } else if (handoff && started.leftAt === undefined) plan.notes.push("It has a summary of this chat, not the whole conversation.");
        route.message = routeNote(plan, candidate, started.failed);
        return {
          handle: started.handle,
          binding,
          tierName: findTier(values, binding.tierId)?.name,
          created: !started.undo,
          started,
          cause: approved?.cause ?? (work.reroute ? "reroute" : restart ? "thinking" : previous ? "lost" : "first-message"),
          chosen,
          skipped: plan.skipped.length + started.failed.length,
          ...(previous ? { previous } : {}),
          ...(previousModel ? { previousModel, previousLeftAt: turn.startedAt } : {}),
          ...(started.sessionMode ? { sessionMode: started.sessionMode } : {}),
          handoff,
          notes,
          patch: {
            ...patch, binding, thinkingRestart: undefined, escalationPace: undefined,
            raised: approved?.cause === "more-thinking" || keepsLevel(candidate) || undefined,
            // A tier Auto proposed and the user accepted is Auto's to lower again. What moves by itself changes nothing the user said.
            named: work.reroute?.names ? true : approved?.by === "user" || approved?.cause === "new-task" ? undefined : session.state.named,
          },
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

      /** The file of the workspace that a finished tool call edited. */
      function editedFile(session: Session, item: ProviderTimelineItem | DelegateItem): string | undefined {
        if (item.type !== "tool_call" || item.status !== "completed" || (item.detail.type !== "edit" && item.detail.type !== "write")) return undefined;
        const path = resolve(session.cwd, item.detail.filePath);
        return path.startsWith(`${resolve(session.cwd)}/`) ? path : undefined;
      }

      /** Passes a delegate's events to the turn that follows it, or to the plan it left open. */
      const deliverTo = (session: Session, follow: Follow) => (event: DelegateEvent) => {
        const { openPlan: open, idle } = session;
        if (idle?.follow === follow) onIdleEvent(session, idle, event);
        else if (open?.follow === follow) onPlanEvent(session, open, event);
        else onDelegateEvent(session, follow.turn, follow.delegate, follow.relay, follow.work, event);
      };

      function onDelegateEvent(session: Session, turn: Turn, delegate: AgentHandle, relay: TimelineRelay, work: Work, event: DelegateEvent) {
        if (!current(session, turn) || !turn.dispatched || turn.delegate !== delegate) return;
        turn.lastEventAt = Date.now();
        const stopped = (turnId: string | undefined) => turnId !== undefined && session.stoppedTurnIds.has(turnKey(delegate, turnId));
        const stale = (turnId: string | undefined) => stopped(turnId) || (turnId !== undefined && (turnId === turn.staleTurnId || turnKey(delegate, turnId) === session.endedTurnId));
        // Terminal events name their turn. One from a turn the delegate ran before this one is not this turn's.
        const ours = (turnId: string | undefined) => {
          if (!turnId) return true;
          if (stale(turnId)) return false;
          return !turn.delegateTurnId || turnId === turn.delegateTurnId;
        };
        if (event.type === "turn_started" && turn.heldEnd && event.turnId && !stale(event.turnId) && event.turnId !== turn.delegateTurnId) {
          goOn(session, turn, delegate, event.turnId);
          return;
        }
        // A message on its way to the model can begin a new turn there, which belongs to this one.
        if ((event.type === "turn_completed" || event.type === "turn_canceled") && !turn.canceled && turn.sawStart && ours(event.turnId) && !turn.heldEnd
          && (turn.joining > 0 || (event.type === "turn_canceled" && turn.joined))) {
          turn.heldEnd = () => {
            turn.heldEnd = undefined;
            turn.joined = false;
            onDelegateEvent(session, turn, delegate, relay, work, event);
          };
          if (!turn.joining) void settleEnd(session, turn, delegate);
          else setTimeout(() => void settleEnd(session, turn, delegate, true), HOLD_END_MS).unref?.();
          return;
        }
        switch (event.type) {
          case "timeline": {
            // Late output of a turn that completed still belongs in the chat; that of a stopped one does not.
            if (stopped(event.turnId)) return;
            const item = relay.accept(event.item);
            if (item) {
              if (item.type === "compaction" && item.status === "completed") session.state = { ...session.state, compacted: true };
              const edited = editedFile(session, item);
              if (edited && turn.sawStart && ours(event.turnId)) turn.edited.add(edited);
              if (item.type === "assistant_message" && turn.sawStart && ours(event.turnId) && providerOf(turn.binding?.target ?? "") === "antigravity") {
                turn.quotaWarning = antigravityQuotaWarning(item.text);
              }
              row(session, item, turn);
            }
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
            if (request.kind === "plan") showPlan(session, turn, delegate, request);
            else emit({ type: "session.permission", sessionId: session.id, request });
            return;
          }
          case "permission_resolved":
            turn.permissions.delete(event.requestId);
            settlePermission(session, event.requestId);
            return;
          // Without a turn ID, a completion before this turn started belongs to the delegate's previous turn.
          case "turn_completed": {
            if (!turn.sawStart || !ours(event.turnId)) return;
            if (turn.quotaWarning) {
              fail(session, turn, work, turn.quotaWarning);
              return;
            }
            const used = usageOf(event.usage);
            turn.usage = used;
            if (used) emit({ type: "session.usage", sessionId: session.id, turnId: turn.id, usage: used });
            const end = () => finish(session, turn, "completed", undefined, metricsOf(event.metrics));
            if (turn.card) void turn.card.then(end);
            else end();
            return;
          }
          case "turn_canceled":
            if (turn.sawStart && ours(event.turnId)) finish(session, turn, "canceled");
            return;
          case "turn_failed":
            if (!ours(event.turnId)) return;
            turn.sentAt ??= Date.now();
            fail(session, turn, work, event.error, event.code);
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

      /** The model goes on with this turn in a new one of its own, which a message sent meanwhile began. */
      function goOn(session: Session, turn: Turn, delegate: AgentHandle, turnId: string) {
        if (turn.delegateTurnId) session.endedTurnId = turnKey(delegate, turn.delegateTurnId);
        turn.delegateTurnId = turnId;
        turn.heldEnd = undefined;
        for (const show of turn.showJoined) show();
      }

      /** Ends a turn whose end was held, unless the model went on after all. */
      async function settleEnd(session: Session, turn: Turn, delegate: AgentHandle, late = false) {
        const end = turn.heldEnd;
        if (!end) return;
        const turnId = (await delegate.refresh().catch(() => null))?.agent.activeTurn?.turnId;
        if (!current(session, turn) || turn.heldEnd !== end || turn.delegate !== delegate || (turn.joining > 0 && !late)) return;
        if (turnId && turnId !== turn.delegateTurnId && !isOver(session, delegate, turnId)) goOn(session, turn, delegate, turnId);
        else end();
      }

      /** Shows a plan's card. With After planning set to Ask, it also offers the model that would build it. */
      function showPlan(session: Session, turn: Turn, delegate: AgentHandle, request: ProviderPermissionRequest) {
        const approve = (request.actions?.find((action) => action.id === "implement") ?? request.actions?.find((action) => action.behavior === "allow"))?.id;
        const plan = request.input?.plan ?? request.metadata?.planText;
        const card: PlanCard = { ...(approve ? { approve } : {}), text: typeof plan === "string" ? plan.slice(0, PLAN_LIMIT) : "" };
        session.plans.set(request.id, card);
        const show = (shown: ProviderPermissionRequest) => emit({ type: "session.permission", sessionId: session.id, request: shown });
        if (turn.afterPlan !== "ask" || !approve || !turn.binding) return show(request);
        const binding = turn.binding;
        const late = new Promise<null>((done) => setTimeout(() => done(null), OFFER_WAIT_MS).unref?.());
        const shown = Promise.race([findOffer(session, delegate, binding, card).catch(() => null), late]).then((build) => {
          if (turn.card === shown) turn.card = undefined;
          // Answered in the delegate's own chat, or stopped, while Auto was looking.
          if (session.permissionOwners.get(request.id) !== delegate) return;
          if (!build) return show(request);
          card.offer = build.candidate;
          card.elsewhere = build.elsewhere;
          const offer = { id: BUILD_ACTION, label: `Implement on ${build.label}`, behavior: "allow" as const, variant: "secondary" as const };
          show({ ...request, actions: request.actions!.flatMap((action) => (action.id === approve ? [action, offer] : [action])) });
        });
        turn.card = shown;
      }

      /** The model Auto offers on a plan's card: another maker's when set so and there is one, else this provider's. */
      async function findOffer(session: Session, delegate: AgentHandle, binding: Binding, card: PlanCard): Promise<{ candidate: Candidate; label: string; elsewhere: boolean } | null> {
        const values = await readSettings();
        if (values.builder === "different" && card.text) {
          const { candidates, providers } = await buildersElsewhere(session, binding, values);
          const [candidate] = candidates;
          if (candidate) return { candidate, label: modelLabel(providers, candidate.target), elsewhere: true };
        }
        const build = canConfigure(delegate) ? await findBuild(session, delegate, binding) : null;
        return build && { candidate: build.candidate, label: build.label, elsewhere: false };
      }

      const modelLabel = (providers: ProviderMap | null, target: string) => modelOf(providers?.get(providerOf(target)), modelIdOf(target))?.label ?? target;

      async function buildersElsewhere(session: Session, binding: Binding, values: RoutingValues) {
        const api = deps.host();
        const [providers, usage] = await Promise.all([knownProviders(api), currentUsage(api), ledger.ready]);
        return { providers, usage, candidates: planBuildElsewhere(values, binding.target, planOptions(values, { hasImages: session.state.hasImages === true, providers, usage })) };
      }

      /** The model that would build a plan of this delegate, if the build tier has one that can take over. */
      async function findBuild(session: Session, delegate: AgentHandle, binding: Binding, offered?: Candidate) {
        const api = deps.host();
        const [values, providers, usage, refreshed] = await Promise.all([readSettings(), knownProviders(api), currentUsage(api), delegate.refresh()]);
        const candidate = offered ?? planBuild(values, providerOf(binding.target), { hasImages: session.state.hasImages === true, providers, usage });
        if (!candidate || !refreshed) return null;
        const move = await keptMove(api, session, { handle: delegate, agent: refreshed.agent, binding }, candidate, providers, values, true);
        if (!move) return null;
        return { candidate, move, label: modelLabel(providers, candidate.target), values };
      }

      /**
       * Passes a plan's approval on, on the build tier's model when the user chose that. The model
       * changes first, and if it cannot, the model that planned builds.
       */
      async function approvePlan(session: Session, delegate: AgentHandle, input: Input<"session.permission">, card: PlanCard) {
        const { permissionId } = input;
        // A new message, sent while this answer waited its turn, dismissed the plan.
        if (session.permissionOwners.get(permissionId) !== delegate) return;
        const open = session.openPlan?.id === permissionId ? session.openPlan : undefined;
        const turn = open ? startBuildTurn(session, open) : session.active;
        if (!turn) throw new Error("the plan's turn has ended");
        turn.permissions.add(permissionId);
        turn.planApproved = true;
        const picked = input.response.selectedActionId === BUILD_ACTION;
        const response = picked ? { ...input.response, selectedActionId: card.approve } : input.response;
        const timing = { legs: turn.legs, legSince: turn.legSince, legModel: turn.legModel };
        const earlier = { state: session.state, binding: turn.binding!, tierName: turn.tierName, tookMessage: turn.tookMessage };
        const going = () => current(session, turn) && turn.dispatched;
        let started: Started | undefined;
        try {
          const values = await readSettings().catch(() => null);
          const automatic = !picked && values?.afterPlan === "auto";
          if (values && going()) await beginBuild(session, turn, values, earlier.binding, card);
          const elsewhere = values && going() && card.text && (picked ? card.elsewhere : automatic && values.builder === "different");
          if (elsewhere && (await buildElsewhere(session, turn, delegate, values, card, Boolean(open)))) return;
          if (going() && (picked || automatic) && (!elsewhere || canConfigure(delegate))) {
            try {
              const build = await findBuild(session, delegate, earlier.binding, card.elsewhere ? undefined : card.offer);
              if (build && going()) {
                started = await build.move.run();
                if (going()) {
                  // The serial approval job resolves the session lock even on a rejected answer.
                  turn.approval = session.lock;
                  takeOver(session, turn, started, build.values, Boolean(open));
                }
              } else if (picked && !elsewhere) throw new Error("it can no longer take over this chat");
            } catch (error) {
              note(session, turn, "build", "warning", `${earlier.binding.target} builds this plan itself: Auto could not change the model. ${describeError(error)}`);
            }
          }
          // Stopped meanwhile: nothing is approved, and the chat stays on the model it had.
          if (!going()) return void (await started?.undo?.());
          await delegate.respondToPermission({ requestId: permissionId, response });
          // A move to the build model, and that a review follows, must outlast a reload too.
          if (going() && turn.follow) {
            const sent = session.state.running?.turn;
            noteRunning(session, turn, turn.follow.work);
            if (sent && session.state.running) session.state = { ...session.state, running: { ...session.state.running, turn: sent } };
            persist(session);
          }
        } catch (error) {
          turn.builds = false;
          turn.planApproved = false;
          if (started) {
            await started.undo?.();
            session.state = { ...session.state, binding: earlier.state.binding, choice: earlier.state.choice, raised: earlier.state.raised };
            Object.assign(turn, timing, { binding: earlier.binding, tierName: earlier.tierName, tookMessage: earlier.tookMessage });
            persist(session);
          }
          if (open) finish(session, turn, "failed", `Auto could not pass your answer to the delegate: ${describeError(error)}`);
          else throw error;
          return;
        }
        if (!started) return;
        const { binding, tierName } = turn;
        const from = findTier(await readSettings(), earlier.binding.tierId);
        void relabel(delegate, `Auto · ${binding!.target}`, routeLabels(started.model, binding!.tierId));
        void publishMetrics(session);
        record(session, {
          type: "route", cause: "build",
          ...(tierName && binding!.tierId ? { tier: tierName, tierId: binding!.tierId } : {}),
          ...(from ? { fromTier: from.name, fromTierId: from.id } : {}),
          from: earlier.binding.target, to: started.model, returned: false, kept: true, skipped: 0,
        });
      }

      /**
       * Notes what an approved plan is about to change, so that a review can tell it from what was
       * there before. Git runs only when reviews are on.
       */
      async function beginBuild(session: Session, turn: Turn, values: RoutingValues, planner: Binding, card: PlanCard) {
        if (values.review === "off" || !deps.reviewsDir) return;
        turn.builds = true;
        const old = session.state.built?.store;
        const { firstRequest = "", lastRequest = "" } = session.state;
        const built: Built = {
          request: [...new Set([firstRequest, lastRequest])].filter(Boolean).join("\n\n"),
          plan: card.text,
          planner: planner.target,
          ...(planner.tierId ? { tierId: planner.tierId } : {}),
        };
        const store = join(deps.reviewsDir, randomUUID());
        try {
          built.tree = await snapshot(await openRepository(session.cwd, store));
          built.store = store;
        } catch {
          // The review says what is wrong, if it still is by then. It must not hold up the build.
          void rm(store, { recursive: true, force: true }).catch(() => undefined);
        }
        session.state = { ...session.state, built };
        persist(session);
        if (old && !session.review) void rm(old, { recursive: true, force: true }).catch(() => undefined);
      }

      /**
       * Builds an approved plan on another maker's model: a new session that gets the request, the plan
       * and a summary. The planner is stopped only once the builder is ready. False when no other
       * maker's model could take it, so the plan's own provider builds.
       */
      async function buildElsewhere(session: Session, turn: Turn, planner: AgentHandle, values: RoutingValues, card: PlanCard, ownTurn: boolean): Promise<boolean> {
        const api = deps.host();
        const previous = turn.binding!;
        const { follow } = turn;
        const going = () => current(session, turn) && turn.dispatched;
        const refuse = (why: string) => {
          note(session, turn, "build-elsewhere", "warning", `${why}, so ${providerOf(previous.target)} builds this plan.`);
          return false;
        };
        const { candidates, providers } = await buildersElsewhere(session, previous, values);
        const offered = card.offer && candidates.find((candidate) => candidate.entryId === card.offer!.entryId);
        const order = offered ? [offered, ...candidates.filter((candidate) => candidate !== offered)] : candidates;
        if (!order.length || !follow) return refuse(`${findTier(values, values.buildTierId)?.name ?? defaultTier(values).name} has no model from another maker with room`);
        const plan: RoutePlan = { tier: findTier(values, order[0]!.tierId), reason: "plan approved", candidates: order, skipped: [], notes: [] };
        // Plan mode ends with the approval. Claude, too, builds an approved plan with edits accepted.
        const controls: Controls = { ...session.controls, mode: session.controls.mode === "plan" ? "accept-edits" : session.controls.mode };
        hold(turn, order[0], providers);
        let started: Started | null;
        try {
          started = await startDelegate(api, session, turn, plan, providers, undefined, controls);
        } catch (error) {
          turn.release?.();
          return refuse(describeError(error).replace(/\.$/, ""));
        }
        if (!started) return true;
        const { candidate } = started;
        const handoff = await handoffFor(api, session, values, previous.target, candidate.target, "", { since: started.leftAt }).catch(() => null);
        const planned = (await planner.refresh().catch(() => null))?.agent;
        if (!going()) {
          await discard(started);
          return true;
        }
        const leftAt = Date.now();
        for (const item of follow.relay.running.values()) row(session, { ...item, status: "completed" } as ProviderTimelineItem);
        turn.dispatched = false;
        releaseDelegateEvents(session, turn);
        // Two models must not work in one folder at once.
        if (planned?.activeTurn) await stopNow(session, turn, planner).catch(() => undefined);
        if (!current(session, turn)) {
          await discard(started);
          return true;
        }
        const { legs, legSince, legModel, tierName, tookMessage } = turn;
        if (!ownTurn) turn.tookMessage ??= { binding: previous, legModel: turn.legModel, ...(turn.tierName ? { tierName: turn.tierName } : {}) };
        const tier = findTier(values, candidate.tierId);
        const from = findTier(values, previous.tierId);
        const binding: Binding = {
          target: candidate.target, reason: "plan approved", delegateId: started.handle.id,
          ...(candidate.tierId ? { tierId: candidate.tierId } : {}),
          ...(candidate.entryId ? { entryId: candidate.entryId } : {}),
          ...(candidate.thinking ? { thinking: candidate.thinking } : {}),
        };
        const { choice, firstRequest = "", lastRequest = "" } = session.state;
        const request = [...new Set([firstRequest, lastRequest])].filter(Boolean).join("\n\n");
        const message = routeNote({ ...plan, notes: [...started.notes, handoff ? "It has the plan and a summary of this chat, not the whole conversation." : "It has the plan, but no summary of this chat."] }, candidate, started.failed);
        try {
          await sendResolved(session, turn, follow.work, {
            handle: started.handle, binding, tierName: tier?.name, created: true, previous, handoff, started, cause: "build",
            chosen: from ? { fromTier: from.name, fromTierId: from.id } : {},
            skipped: started.failed.length,
            ...(planned && !planned.archivedAt ? { previousModel: planned.model ? `${providerOf(previous.target)}/${planned.model}` : previous.target, previousLeftAt: leftAt } : {}),
            ...(started.sessionMode ? { sessionMode: started.sessionMode } : {}),
            notes: [{ key: "build", level: "info", message }],
            patch: { binding, thinkingRestart: undefined, escalationPace: undefined, raised: undefined, ...(choice ? { choice: { ...choice, moved: true } } : {}) },
          }, buildPrompt(request, card.text), false);
        } catch (error) {
          // The chat stays on the planner, so the log must not say the builder worked on it.
          if (session.state.binding?.delegateId === previous.delegateId) Object.assign(turn, { legs, legSince, legModel, tierName, tookMessage, binding: previous });
          finish(session, turn, "failed", `${candidate.target} could not take the plan: ${describeError(error)} The plan is still in this chat; ask ${previous.target} to build it, or use /reroute.`);
        }
        return true;
      }

      /** Shows a card of Auto's own while the chat is idle. A new message withdraws it. */
      function showCard(session: Session, title: string, description: string, actions: Array<{ id: string; label: string; variant?: "primary" | "secondary" }>, dismiss: string, answer: OwnCard["answer"], asked: Asked, withdraw?: () => void) {
        if (!has("permission")) return;
        closeCard(session);
        session.state = { ...session.state, asked };
        persist(session);
        const id = `card-${randomUUID()}`;
        session.card = { id, answer, withdraw };
        emit({
          type: "session.permission", sessionId: session.id,
          request: {
            id, name: "Auto Router", kind: "other", title, description,
            actions: [...actions.map((action) => ({ variant: "primary" as const, ...action, behavior: "allow" as const })), { id: "dismiss", label: dismiss, behavior: "deny", variant: "secondary" }],
          },
        });
      }

      function closeCard(session: Session, answered = false) {
        const { card } = session;
        if (!card) return;
        session.card = undefined;
        session.state = { ...session.state, asked: undefined };
        persist(session);
        if (!answered) card.withdraw?.();
        emit({ type: "session.permission_resolved", sessionId: session.id, permissionId: card.id });
      }

      /** Asks again what a reload cut off, or says that it is gone. A review that was running ends here. */
      async function restoreAsked(session: Session) {
        const { asked, reviewing } = session.state;
        const { binding } = session.state;
        const open = () => sessions.get(session.id) === session;
        await untilShown(session, open);
        if (!open()) return;
        session.state = { ...session.state, asked: undefined, reviewing: undefined };
        persist(session);
        if (reviewing) {
          record(session, { type: "review", trigger: reviewing.trigger, outcome: "failed", files: reviewing.files });
          chatNote(session, "warning", "Auto was reloaded, which ended the review that was running. /cross-review starts a new one.");
        }
        // A message that is waiting already would have withdrawn the question.
        if (!asked || session.active) return;
        if (asked.recovery && binding) {
          const { error, outage, request, model, ...kept } = asked.recovery;
          const turn: Turn = { ...newTurn(`asked-${randomUUID()}`), ...kept, binding, legModel: model };
          await askToRecover(session, turn, { text: request, images: [], attachments: [] }, error, outage).catch(() => undefined);
          if (session.card || session.active || !open()) return;
        }
        chatNote(session, "warning", asked.kind === "recovery"
          ? `Auto was reloaded, which closed its question about the message that ${binding?.target ?? "the model"} could not finish. Send the message again, or use /reroute to move the chat.`
          : asked.kind === "findings"
          ? "Auto was reloaded, which closed its question about sending the review's findings. Ask for the fixes in a message."
          : "Auto was reloaded, which closed its question about a review. /cross-review starts one.");
      }

      function cancelReview(session: Session) {
        const { review } = session;
        session.whenIdle = undefined;
        if (!review) return;
        review.canceled = true;
        void review.close?.();
      }

      /** A reviewer runs in Plan mode, which keeps it from making changes. */
      const readsOnly = ({ provider }: Candidate, providers: ProviderMap | null) => translateMode("plan", providerModesOf(provider, providers?.get(provider))).effective === "plan";

      /** Finds what to review and who can. Throws a ChangesError, in words for the chat, when there is no review. */
      async function prepareReview(session: Session, values: RoutingValues, trigger: PreparedReview["trigger"], focus?: string): Promise<PreparedReview & { scope: string }> {
        const request = session.state.lastRequest;
        if (!deps.reviewsDir) throw new ChangesError("reviews are not available here");
        const api = deps.host();
        const [providers, usage] = await Promise.all([knownProviders(api), currentUsage(api), ledger.ready]);
        const { binding } = session.state;
        const agent = binding && (await api.agents.ref(binding.delegateId).refresh().catch(() => null))?.agent;
        const builder = binding && (agent?.model ? `${providerOf(binding.target)}/${agent.model}` : binding.target);
        // A long turn is judged by what it left uncommitted, not by an earlier plan.
        const built = trigger !== "turn" && session.state.built?.tree && session.state.built.store && existsSync(session.state.built.store) ? session.state.built : undefined;
        const context = {
          ...(builder ? { builder } : {}),
          ...(built ? { planner: built.planner } : {}),
          ...(built?.tierId ?? binding?.tierId ? { tierId: built?.tierId ?? binding?.tierId } : {}),
        };
        const { candidates: available, problem } = planReview(values, context, planOptions(values, { hasImages: false, providers, usage }));
        if (problem) throw new ChangesError(problem);
        // An explicit approval covers only the exact model named on its card, including on retry.
        const approvalContext = trigger === "turn" || (trigger === "build" && values.review === "ask") ? context : undefined;
        let candidates = available;
        if (approvalContext) {
          candidates = [];
          for (const candidate of available) {
            if (!readsOnly(candidate, providers)) continue;
            const target = await resolveModel(api, candidate.target, providers?.get(candidate.provider)?.models).catch(() => null);
            if (!target) continue;
            candidates = [{ ...candidate, target }];
            break;
          }
          if (!candidates.length) throw new ChangesError("no model in the review tier can review without making changes");
        }
        const store = built?.store ?? join(deps.reviewsDir, randomUUID());
        try {
          const repository = await openRepository(session.cwd, store);
          const changes = built
            ? { ...(await changesBetween(repository, built.tree!, await snapshot(repository))), scope: "what changed since the plan was approved" }
            : await pendingChanges(repository);
          if (!changes.files.length) throw new ChangesError(built ? "nothing changed since the plan was approved" : "there are no changes to review");
          return { trigger, repository, changes, scope: changes.scope, candidates, providers, request, approvalContext, ...(built ? { built } : {}), ...(focus ? { focus } : {}) };
        } catch (error) {
          if (!built) void rm(store, { recursive: true, force: true }).catch(() => undefined);
          throw error;
        }
      }

      const forget = (prepared: PreparedReview) => {
        if (!prepared.built) void rm(prepared.repository.store, { recursive: true, force: true }).catch(() => undefined);
      };

      function skipReview(session: Session, trigger: PreparedReview["trigger"], error: unknown): string {
        record(session, { type: "review", trigger, outcome: "skipped" });
        return `No review: ${describeError(error)}.`;
      }

      const count = (number: number, noun: string) => `${number} ${noun}${number === 1 ? "" : "s"}`;

      /** After an approved plan was built: reviews it, offers to, or does nothing, as the settings say. */
      async function afterBuild(session: Session, turnId: string) {
        const values = await readSettings().catch(() => null);
        if (!values || values.review === "off" || session.review || (values.review === "ask" && !has("permission"))) return;
        let prepared: Awaited<ReturnType<typeof prepareReview>>;
        try {
          prepared = await prepareReview(session, values, "build");
        } catch (error) {
          if (sessions.get(session.id) === session) chatNote(session, "info", skipReview(session, "build", error));
          return;
        }
        if (sessions.get(session.id) !== session || session.review) return;
        if (values.review === "auto") return startReview(session, prepared);
        // A message sent meanwhile moved the chat on, and may have edited files of its own; the command is still there for later.
        if (session.active || session.lastFinished !== turnId) return;
        const target = prepared.candidates[0]!.target;
        const reviewer = modelLabel(prepared.providers, target);
        showCard(
          session, `Have ${reviewer} review this build?`,
          `${count(prepared.changes.files.length, "file")} changed. The changes, your request and the plan go to ${target}, which reads a copy of this workspace and cannot change your files.`,
          [{ id: "review", label: `Review with ${reviewer}` }], "Skip",
          (action) => {
            if (action === "review") startReview(session, prepared);
          },
          { kind: "review" },
        );
      }

      /** After a long turn that edited many files without an approved plan: offers a review, and never starts one. */
      async function offerReview(session: Session, turnId: string) {
        const values = await readSettings().catch(() => null);
        if (!values || values.review === "off" || session.review || session.state.reviewDeclined || !has("permission")) return;
        // No changes left to review, or no one to do it: nobody asked, so nothing is said.
        const prepared = await prepareReview(session, values, "turn").catch(() => null);
        if (!prepared) return;
        // Keep the immutable Git snapshot with the offer until it is used or withdrawn.
        if (sessions.get(session.id) !== session || session.review || session.active || session.card || session.lastFinished !== turnId) return forget(prepared);
        const target = prepared.candidates[0]!.target;
        const reviewer = modelLabel(prepared.providers, target);
        showCard(
          session, `Have ${reviewer} review this work?`,
          `${count(prepared.changes.files.length, "file")} changed in ${prepared.scope}. The changes and your last request go to ${target}, which reads a copy of this workspace and cannot change your files. Skip also stops these offers in this chat.`,
          [{ id: "review", label: `Review with ${reviewer}` }], "Skip",
          (action) => {
            if (action !== "review") {
              forget(prepared);
              session.state = { ...session.state, reviewDeclined: true };
              persist(session);
              return;
            }
            if (session.review) return forget(prepared);
            startReview(session, prepared);
          },
          { kind: "review" },
          () => forget(prepared),
        );
      }

      /** `/cross-review`. The review goes on after this turn, so the chat stays free. */
      async function reviewOnRequest(session: Session, turn: Turn, focus: string) {
        turn.unlogged = true;
        if (session.review) {
          note(session, turn, "review", "info", "A review is already running in this chat. Its findings appear here when it is done.");
          return finish(session, turn, "completed");
        }
        let prepared: Awaited<ReturnType<typeof prepareReview>> | undefined;
        try {
          prepared = await prepareReview(session, await readSettings(), "command", focus);
        } catch (error) {
          if (!(error instanceof ChangesError)) throw error;
          if (current(session, turn)) note(session, turn, "review", "warning", skipReview(session, "command", error));
        }
        if (prepared && current(session, turn)) startReview(session, prepared, turn);
        finish(session, turn, "completed");
      }

      function startReview(session: Session, prepared: PreparedReview & { scope?: string }, turn?: Turn) {
        const review: RunningReview = { canceled: false };
        session.review = review;
        session.state = { ...session.state, reviewing: { trigger: prepared.trigger, files: prepared.changes.files.length } };
        persist(session);
        const open = () => !review.canceled && sessions.get(session.id) === session;
        const say = (message: string) => (turn && current(session, turn) ? note(session, turn, "review", "info", message) : chatNote(session, "info", message));
        const { changes, candidates, providers } = prepared;
        say(`Asking ${modelLabel(providers, candidates[0]!.target)} to review ${prepared.scope ?? "the changes"} (${count(changes.files.length, "file")}). You can keep working; the findings appear here.`);
        void performReview(session, review, prepared)
          .catch((error: unknown): (() => void) => () => chatNote(session, "warning", `The review could not run: ${describeError(error)}.`))
          .then((show) => {
            if (session.review === review) session.review = undefined;
            if (!open()) return;
            session.state = { ...session.state, reviewing: undefined };
            persist(session);
            // Rows of a running turn and a review's must not mix.
            if (session.active) session.whenIdle = show;
            else show();
          });
      }

      /** Runs the review to its end and returns what shows its result. */
      async function performReview(session: Session, review: RunningReview, prepared: PreparedReview): Promise<() => void> {
        const { changes, repository, candidates, trigger, built, focus, approvalContext } = prepared;
        let { providers } = prepared;
        const copy = join(repository.store, `copy-${randomUUID()}`);
        const failures: string[] = [];
        const exhausted = new Set<string>();
        try {
          if (approvalContext) {
            // Refresh eligibility without substituting a different recipient for the approved one.
            const api = deps.host();
            const [values, catalog] = await Promise.all([readSettings(), knownProviders(api)]);
            const usage = await freshUsage(api, values, catalog);
            providers = catalog;
            const eligible = planReview(values, approvalContext, planOptions(values, { hasImages: false, providers, usage }));
            const approved = candidates[0]!;
            const entry = eligible.candidates.find((item) => item.entryId === approved.entryId && item.provider === approved.provider);
            const target = entry && await resolveModel(api, entry.target, providers?.get(entry.provider)?.models).catch(() => null);
            if (values.review === "off" || target !== approved.target) {
              const reason = values.review === "off" ? "reviews are off" : eligible.problem ?? `${approved.target} is no longer eligible. Use /cross-review to request a new review`;
              return () => chatNote(session, "info", skipReview(session, trigger, new ChangesError(reason)));
            }
          }
          await mkdir(copy, { recursive: true, mode: 0o700 });
          await copyTo(repository, changes.to, copy);
          for (const candidate of candidates) {
            if (review.canceled) break;
            if (exhausted.has(candidate.provider)) continue;
            const model = await resolveModel(deps.host(), candidate.target, providers?.get(candidate.provider)?.models).catch(() => candidate.target);
            const maker = makerOf(model, providers) ?? "Unknown";
            const name = modelLabel(providers, model);
            const start = delegateConfig(session, candidate, model, providers, { mode: "plan", thinking: DEFAULT_THINKING, speed: DEFAULT_SPEED });
            if (!readsOnly(candidate, providers)) {
              failures.push(`${name} has no Plan mode to keep it from making changes`);
              continue;
            }
            let reviewer: Awaited<ReturnType<typeof openReviewer>>;
            try {
              reviewer = await openReviewer(deps.host(), { parent: agentIdOf(session), copy, title: `Review · ${candidate.target}`, config: start.config });
            } catch (error) {
              failures.push(`${name} could not start: ${describeError(error)}`);
              continue;
            }
            const { handle } = reviewer;
            review.close = reviewer.close;
            if (review.canceled) {
              await reviewer.close();
              break;
            }
            const began = Date.now();
            const result = await runReview(handle, reviewPrompt({
              changes, ...(built ? { request: built.request, plan: built.plan } : prepared.request ? { request: prepared.request } : {}), ...(focus ? { focus } : {}),
            }), deps.reviewTimeoutMs ?? REVIEW_TIMEOUT_MS, candidate.provider).catch((error: unknown) => ({ error: `failed: ${describeError(error)}` }));
            await reviewer.close();
            if (review.canceled) break;
            const findings = "text" in result ? parseFindings(result.text) : null;
            record(session, {
              type: "review", trigger, model, maker, files: changes.files.length, ms: Date.now() - began,
              outcome: "error" in result ? "failed" : !findings ? "unclear" : findings.length ? "findings" : "clean",
              ...(findings ? { findings: findings.length } : {}),
            });
            if ("error" in result) {
              if (!("quota" in result)) return () => chatNote(session, "warning", `The review by ${name} ${result.error}.`);
              exhausted.add(candidate.provider);
              failures.push(`${name} ${result.error}`);
              continue;
            }
            const moved = await snapshot(repository).then((tree) => tree !== changes.to, () => false);
            return () => showReview(session, { name, maker, findings, text: result.text, moved });
          }
          if (!review.canceled && !exhausted.size) record(session, { type: "review", trigger, outcome: "skipped" });
          return () => chatNote(session, "warning", `No review: ${failures.map((failure) => failure.replace(/\.$/, "")).join("; ")}.`);
        } finally {
          await rm(copy, { recursive: true, force: true }).catch(() => undefined);
          forget(prepared);
        }
      }

      function showReview(session: Session, { name, maker, findings, text, moved }: { name: string; maker: string; findings: Finding[] | null; text: string; moved: boolean }) {
        const later = moved ? " The code has changed since the review began, so some of this may be out of date." : "";
        const say = (message: string) => row(session, { id: `auto:review:${randomUUID()}`, type: "assistant_message", text: message });
        if (!findings) return say(`**Review by ${name} (${maker})**\n\nIt did not answer in the form Auto asked for, so here is its answer as it came.${later}\n\n${text.trim().slice(0, 8_000) || "(no answer)"}`);
        if (!findings.length) return say(`**Review by ${name} (${maker}):** no problems found.${later}`);
        say(`**Review by ${name} (${maker}):** ${count(findings.length, "finding")}.${later}\n\n${describeFindings(findings)}`);
        const target = session.state.binding?.target;
        if (!target) return;
        showCard(
          session, `${name} reported ${count(findings.length, "problem")}`,
          `${target} can check what it found and fix what is real. To send only part of it, dismiss this and say what in a message.`,
          [{ id: "send", label: "Send to builder" }], "Dismiss",
          (action) => {
            record(session, { type: "review-answer", maker, choice: action === "send" ? "sent" : "dismissed" });
            if (action === "send") sendFindings(session, findings, name);
          },
          { kind: "findings" },
        );
      }

      /** Starts a turn in which the chat's model works on a review's findings. */
      function sendFindings(session: Session, findings: Finding[], reviewer: string) {
        if (session.active) return chatNote(session, "warning", "The findings were not sent, because the chat is working on something else. Ask for the fixes in a message.");
        const turn = newTurn(`findings-${randomUUID()}`);
        session.active = turn;
        emit({ type: "session.turn", sessionId: session.id, turnId: turn.id, state: "started" });
        note(session, turn, "findings", "info", `Sent ${count(findings.length, "finding")} by ${reviewer} to ${session.state.binding!.target}.`);
        void serial(session, () => runTurn(session, turn, { text: fixPrompt(findings, reviewer), images: [], attachments: [], quiet: true }));
      }

      /** Binds the chat to the model that builds its plan. */
      function takeOver(session: Session, turn: Turn, started: Started, values: RoutingValues, ownTurn: boolean) {
        const { candidate } = started;
        const tier = findTier(values, candidate.tierId);
        const binding: Binding = {
          target: candidate.target, reason: "plan approved", delegateId: started.handle.id,
          ...(candidate.tierId ? { tierId: candidate.tierId } : {}),
          ...(candidate.entryId ? { entryId: candidate.entryId } : {}),
          ...(candidate.thinking ? { thinking: candidate.thinking } : {}),
        };
        // Claude builds in the turn that planned, whose message went to the planning model.
        if (!ownTurn) {
          turn.tookMessage ??= { binding: turn.binding!, legModel: turn.legModel, ...(turn.tierName ? { tierName: turn.tierName } : {}) };
          endLeg(turn);
        }
        turn.binding = binding;
        turn.legModel = started.model;
        turn.tierName = tier?.name;
        const { choice } = session.state;
        session.state = {
          ...session.state, binding, thinkingRestart: undefined, escalationPace: undefined, raised: undefined,
          // The tier that planned did its work, so a later move by the user says nothing about it.
          ...(choice ? { choice: { ...choice, moved: true } } : {}),
        };
        persist(session);
        note(session, turn, "build", "info", `Auto → ${[tier?.name, candidate.label, "plan approved"].filter(Boolean).join(" · ")}. ${KEPT_NOTE}`);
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
          if (turnId) session.stoppedTurnIds.add(turnKey(delegate, turnId));
        }
      }

      /**
       * Ends a turn the delegate failed, or continues it on another model when its quota ran out or its
       * provider had an outage. One message is moved once. Auto can also ask first.
       */
      function fail(session: Session, turn: Turn, work: Work, error: string, code?: string) {
        if (!current(session, turn)) return;
        const began = turn.sawStart || turn.sent;
        const quota = isQuotaExhaustion(error, code);
        const outage = quota ? undefined : outageOf(error, code);
        const target = turn.binding?.target;
        if (outage && target) {
          outages.add(providerOf(target));
          record(session, { type: "outage", model: target, kind: outage });
        }
        // Readings lag behind, so the next chat would otherwise run into the same limit.
        if (quota && target) spentQuotas.add(refusedQuota(providerOf(target), modelIdOf(turn.legModel ?? target), error), error);
        if (turn.moved && target) {
          finish(session, turn, "failed", `${turn.moved.target} ${turn.moved.why}, and ${target}, which took over, failed too: ${error}`);
          return;
        }
        const choice = quota ? turn.onQuota : outage && turn.onOutage;
        const moves = choice === "auto" && (!quota || turn.binding?.tierId);
        if (moves && target && began && !turn.recoveryAttempted) {
          turn.recoveryAttempted = true;
          turn.dispatched = false;
          releaseDelegateEvents(session, turn);
          // A failure can arrive before send() resolves. Wait for its binding to be persisted.
          void serial(session, () => moveTurn(session, turn, work, error, outage));
          return;
        }
        finish(session, turn, "failed", error);
        if (choice === "ask" && began) void serial(session, () => askToRecover(session, turn, work, error, outage)).catch(() => undefined);
      }

      function finishDelegateTurn(session: Session, turn: Turn, work: Work, error?: string | null) {
        const failure = error || turn.quotaWarning;
        if (failure) fail(session, turn, work, failure);
        else finish(session, turn, "completed");
      }

      /** What the message was about, for a model that takes it over or tries again. */
      function requestOf(turn: Turn, work: Work): string {
        const text = work.interrupted ?? (work.reroute ? work.reroute.instructions || CONTINUE_PROMPT : work.text);
        return turn.planApproved ? `${text}\n\nThe user has since approved the plan for this, which is in the chat. Build it.` : text;
      }

      /**
       * The models that can take a message over after an outage: the rest of the chat's tier, other
       * providers first. When there is none, the reason.
       */
      function planAfterOutage(values: RoutingValues, previous: Binding, options: PlanOptions): RoutePlan | string {
        const tier = findTier(values, previous.tierId);
        if (!tier) return `Auto looks for another model in a chat's tier, and ${previous.target} was not picked from one.`;
        const plan = planTier(values, tier, "continuing after an outage", options);
        const failed = providerOf(previous.target);
        const modelIn = (target: string) => modelIdOf(target) || modelOf(options.providers?.get(providerOf(target)), "")?.id || "";
        const able = plan.candidates.filter((candidate) => candidate.tierId === tier.id && candidate.quota?.level !== "over" &&
          !(candidate.provider === failed && modelIn(candidate.target) === modelIn(previous.target)));
        if (!able.length) {
          const skipped = plan.skipped.map((item) => `${item.label}: ${item.reason}`).join("; ");
          return `${tier.name} has no other model that can take over${skipped ? ` (${skipped})` : ""}.`;
        }
        return { ...plan, candidates: [...able.filter(({ provider }) => provider !== failed), ...able.filter(({ provider }) => provider === failed)] };
      }

      /**
       * Offers what to do about a message that ran out of quota or, when `outage` is set, that an outage
       * ended. Its turn is over, so a new message withdraws the card.
       */
      async function askToRecover(session: Session, turn: Turn, work: Work, error: string, outage?: Outage) {
        const { binding } = turn;
        const idle = () => binding && sessions.get(session.id) === session && !session.active && session.state.binding?.delegateId === binding.delegateId;
        if (!binding || !idle()) return;
        const api = deps.host();
        const [values, providers] = await Promise.all([readSettings(), knownProviders(api), ledger.ready]);
        const usage = await (outage ? currentUsage(api) : freshUsage(api, values, providers));
        const options = planOptions(values, { hasImages: work.images.length > 0, providers, usage });
        const tier = findTier(values, binding.tierId);
        const plan = outage ? planAfterOutage(values, binding, options) : tier ? planAfterQuota(values, tier, binding, error, options) : "";
        // Without quota, the same model cannot try again, so there is nothing to ask.
        if (!idle() || (!outage && typeof plan === "string")) return;
        const next = typeof plan === "string" ? undefined : plan.candidates[0]!.target;
        const name = modelLabel(providers, binding.target);
        const again = (kind: string): Turn => {
          const started: Turn = {
            ...newTurn(`${kind}-${randomUUID()}`), binding, tierName: turn.tierName, onOutage: turn.onOutage, onQuota: turn.onQuota, builds: turn.builds, afterPlan: turn.afterPlan,
          };
          session.active = started;
          emit({ type: "session.turn", sessionId: session.id, turnId: started.id, state: "started" });
          return started;
        };
        showCard(
          session, !outage ? `${name} ran out of quota` : outage === "overloaded" ? `${name} is overloaded` : `${name} had a server error`,
          !outage
            ? `${next} can continue with a summary of this chat. It first checks what was already done.`
            : next
            ? `${next} can continue with a summary of this chat, or ${binding.target} can try again with the whole conversation. Either one first checks what was already done.`
            : `${plan as string} ${binding.target} can try again with the whole conversation, and first checks what was already done.`,
          [
            ...(next ? [{ id: "continue", label: `Continue on ${modelLabel(providers, next)}` }] : []),
            ...(outage ? [{ id: "retry", label: `Try ${name} again`, ...(next ? { variant: "secondary" as const } : {}) }] : []),
          ], "Stop",
          (action) => {
            if (!action) return;
            if (session.active) return chatNote(session, "warning", "Nothing was sent, because the chat is working on something else.");
            if (action === "continue") {
              const moving = again(outage ? "outage" : "quota");
              moving.recoveryAttempted = true;
              moving.planApproved = turn.planApproved;
              void serial(session, () => moveTurn(session, moving, work, error, outage, next));
              return;
            }
            const interrupted = requestOf(turn, work);
            const { reroute: _reroute, ...same } = work;
            const retry = again("retry");
            record(session, { type: "outage-retry", model: binding.target });
            note(session, retry, "retry", "info", `Trying ${binding.target} again.`);
            void serial(session, () => runTurn(session, retry, { ...same, quiet: true, interrupted, text: `${RETRY_PROMPT}\n\n${interrupted}` }));
          },
          {
            kind: "recovery",
            // Images are not kept, and the message could not do without them.
            ...(work.images.length ? {} : { recovery: {
              error, outage, request: requestOf(turn, work).slice(0, FIRST_REQUEST_LIMIT), model: turn.legModel, tierName: turn.tierName,
              onQuota: turn.onQuota, onOutage: turn.onOutage, builds: turn.builds,
            } }),
          },
        );
      }

      /** A gap in the stream can swallow a turn's start. What runs now is this turn, unless it is an earlier one still ending. */
      function adoptStart(session: Session, turn: Turn, delegate: AgentHandle, turnId: string | undefined) {
        if (turn.sawStart || !turnId || turnId === turn.staleTurnId || turnKey(delegate, turnId) === session.endedTurnId || session.stoppedTurnIds.has(turnKey(delegate, turnId))) return;
        turn.sawStart = true;
        turn.delegateTurnId ??= turnId;
      }

      /** After a reconnect the end of the turn may have been missed; the delegate's state says. */
      async function recover(session: Session, turn: Turn, delegate: AgentHandle, work: Work) {
        const refreshed = await delegate.refresh().catch(() => null);
        if (!current(session, turn) || !turn.dispatched || turn.delegate !== delegate) return;
        const agent = refreshed?.agent as { activeTurn?: { turnId?: string } | null; lastError?: string | null } | undefined;
        if (agent && turn.sent && !agent.activeTurn) {
          finishDelegateTurn(session, turn, work, agent.lastError);
          return;
        }
        if (turn.sent) adoptStart(session, turn, delegate, agent?.activeTurn?.turnId);
        else turn.restored = true;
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
        finishDelegateTurn(session, turn, work, agent.lastError);
      }

      /** The one model that can take over a turn whose quota ran out, `offered` if it can: its own quota must be known to have room. */
      function planAfterQuota(values: RoutingValues, tier: Tier, previous: Binding, error: string, options: PlanOptions, offered?: string): RoutePlan | string {
        const { providers } = options;
        const plan = planTier(values, tier, "resuming after quota exhaustion", options);
        const failedProvider = providerOf(previous.target);
        const failedModel = modelIdOf(previous.target) || modelOf(providers?.get(failedProvider), "")?.id || "";
        // Account-wide quota failures may affect both Antigravity pools, so an unnamed pool must show in the readings.
        const failedPool = failedProvider !== "antigravity" ? undefined
          : isAntigravityThirdPartyLimit(error) ? "3p"
          : /\bmodel quota\b/i.test(error) ? antigravityQuotaPool(failedModel)
          : refusedPool(options.usage, failedModel, { resetsInMs: resetsInMs(error) });
        // A limit of one model's own, such as Claude's for Opus, leaves the provider's other models.
        const ownLimit = refusedQuota(failedProvider, failedModel, error).split("#")[1];
        const able = plan.candidates.filter((entry) => {
          if (entry.tierId !== tier.id || entry.quota?.level !== "ok" || entry.quota.age) return false;
          if (entry.provider !== failedProvider) return true;
          // Another Antigravity model can resume only on a verified, different quota pool.
          const model = modelIdOf(entry.target) || modelOf(providers?.get(entry.provider), "")?.id || "";
          if (ownLimit) return Boolean(model) && !namesModel(ownLimit, model);
          const pool = antigravityQuotaPool(model);
          return failedPool && pool && pool !== failedPool && entry.quota.peak?.id.startsWith(`${pool}-`);
        });
        const candidate = able.find(({ target }) => target === offered) ?? able[0];
        return candidate ? { ...plan, candidates: [candidate] } : `Auto found no other model in ${tier.name} with known quota available.`;
      }

      /**
       * Continues a turn on another model of its tier, once its quota ran out or, when `outage` is set,
       * its provider failed. `offered` is the model the user agreed to, and then no other one is used.
       */
      async function moveTurn(session: Session, turn: Turn, work: Work, error: string, outage?: Outage, offered?: string) {
        const previous = turn.binding;
        if (!current(session, turn) || !previous) return;
        // The model that failed saw this turn up to here.
        const leftAt = Date.now();
        try {
          const api = deps.host();
          const [values, providers] = await Promise.all([readSettings(), knownProviders(api)]);
          const usage = await (outage ? currentUsage(api) : freshUsage(api, values, providers));
          if (!current(session, turn)) return;
          const tier = findTier(values, previous.tierId);
          const now = recoveryOf(values);
          if ((offered === undefined && now !== "auto") || (!outage && !tier)) {
            finish(session, turn, "failed", error);
            // The user changed the setting to Ask first while the model worked.
            if (now === "ask") await askToRecover(session, turn, work, error, outage);
            return;
          }

          const options = planOptions(values, { providers, usage, hasImages: work.images.length > 0 });
          const plan = outage ? planAfterOutage(values, previous, options) : planAfterQuota(values, tier!, previous, error, options, offered);
          if (typeof plan === "string") {
            finish(session, turn, "failed", `${error} ${plan}`);
            return;
          }
          if (offered) {
            // The user agreed to this model and no other.
            plan.candidates = plan.candidates.filter(({ target }) => target === offered);
            if (!plan.candidates.length) {
              finish(session, turn, "failed", `${error} ${offered} can no longer take over, so nothing was sent.`);
              await askToRecover(session, turn, work, error, outage);
              return;
            }
          }

          const failedProvider = providerOf(previous.target);
          const failed = (await api.agents.ref(previous.delegateId).refresh().catch(() => null))?.agent;
          if (!current(session, turn)) return;
          const started = await startDelegate(api, session, turn, plan, providers);
          if (!started) return;
          const handoff = await handoffFor(api, session, values, previous.target, started.candidate.target, "", { interruptedRequest: requestOf(turn, work), since: started.leftAt })
            .catch((failure: unknown) => {
              void discard(started);
              throw failure;
            });
          if (!current(session, turn)) return discard(started);
          if (!handoff) {
            void discard(started);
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
          const why = outage ? describeOutage(outage) : "ran out of quota";
          turn.moved = { target: previous.target, why };
          await sendResolved(session, turn, work, {
            handle: started.handle, binding, tierName: tier!.name, created: true, previous, handoff,
            started, cause: outage ? "outage" : "quota-exhausted", chosen: { fromTier: tier!.name, fromTierId: tier!.id }, skipped: plan.skipped.length + started.failed.length,
            ...(failed && !failed.archivedAt
              ? { previousModel: failed.model ? `${failedProvider}/${failed.model}` : previous.target, previousLeftAt: leftAt }
              : {}),
            ...(started.sessionMode ? { sessionMode: started.sessionMode } : {}),
            notes: [
              outage
                ? { key: "outage-move", level: "warning", message: `${previous.target} ${why}. Continuing on ${binding.target} with a chat summary.` }
                : { key: "quota-resume", level: "warning", message: `${previous.target} exhausted its quota. Resuming on ${binding.target} with a chat summary.` },
              ...started.notes.map((message, index) => ({ key: `resume-controls-${index}`, level: "info" as const, message }))],
            patch: { binding, thinkingRestart: undefined, escalationPace: undefined, raised: undefined },
          }, outage ? OUTAGE_RESUME_PROMPT : QUOTA_RESUME_PROMPT, false);
        } catch (failure) {
          finish(session, turn, "failed", `${error} ${outage ? "Auto could not continue on another model" : "Automatic resume failed"}: ${describeError(failure)}`);
        }
      }

      /** The delegates the chat can go back to once it leaves the previous one for this one. */
      function parkedAfter(session: Session, resolved: Resolved): Parked[] | undefined {
        const { previous, previousModel, previousLeftAt, handle } = resolved;
        const left = previous && previousModel?.includes("/") && previousLeftAt !== undefined
          ? [{ model: previousModel, thinking: previous.thinking ?? "", delegateId: previous.delegateId, leftAt: previousLeftAt, ...(session.state.raised ? { raised: true } : {}) }]
          : [];
        const rest = (session.state.parked ?? []).filter((item) =>
          item.delegateId !== handle.id && !left.some((other) => other.delegateId === item.delegateId || (other.model === item.model && other.thinking === item.thinking)));
        const kept = [...left, ...rest].slice(0, PARKED_LIMIT);
        return kept.length ? kept : undefined;
      }

      async function sendResolved(session: Session, turn: Turn, work: Work, resolved: Resolved, instructions: string, recordRequest: boolean) {
        const delegate = resolved.handle;
        let accepted = false;
        try {
          if (!current(session, turn)) return;
          // Another model already had this message: it failed, or planned what this one builds.
          if (turn.moved || turn.tookMessage) endLeg(turn);
          turn.delegate = delegate;
          turn.binding = resolved.binding;
          turn.legModel = resolved.started?.model ?? resolved.previousModel ?? resolved.binding.target;
          turn.tierName = resolved.tierName;
          turn.staleTurnId = resolved.staleTurnId;
          turn.delegateTurnId = undefined;
          turn.sawStart = false;
          turn.sent = false;
          turn.quotaWarning = undefined;
          turn.idleChecks = 0;
          for (const item of resolved.notes) note(session, turn, item.key, item.level, item.message);
          const relay = new TimelineRelay(`delegate:${delegate.id}:${turn.id}`, session.carriedRows);
          session.carriedRows = undefined;
          const follow: Follow = { turn, delegate, relay, work };
          turn.follow = follow;
          const deliver = deliverTo(session, follow);
          const subscription = delegate.timeline.subscribe(({ event }) => deliver(event));
          turn.unsubscribe = subscription;
          await subscription.ready;
          if (!current(session, turn)) return;
          // A command must stay the first thing the model reads, so its summary does not go ahead of it.
          const summary = resolved.handoff && (work.command ? ({ ...resolved.handoff.attachment, contextKind: undefined } as SendAttachment) : resolved.handoff.attachment);
          const attachments = !summary ? work.attachments : work.command ? [...work.attachments, summary] : [summary, ...work.attachments];
          if (session.idle?.follow.delegate.id === delegate.id) turn.staleTurnId ??= session.idle.turnId;
          leaveIdle(session);
          turn.dispatched = true;
          await delegate.send(instructions, {
            messageId: turn.id,
            ...(resolved.sessionMode ? { sessionMode: resolved.sessionMode } : {}),
            ...(work.images.length ? { images: work.images } : {}),
            ...(attachments.length ? { attachments } : {}),
          });
          accepted = true;
          session.unsent = [];
          turn.sent = true;
          turn.sentAt ??= Date.now();
          if (current(session, turn) && turn.dispatched) watch(session, turn, delegate, work);
          if (turn.restored && !turn.sawStart) {
            void delegate.refresh().then((refreshed) => {
              if (current(session, turn) && turn.delegate === delegate) adoptStart(session, turn, delegate, refreshed?.agent.activeTurn?.turnId);
            }, () => undefined);
          }
          // Keep the accepted binding even when the user stopped the turn during send().
          session.state = {
            ...session.state,
            ...resolved.patch,
            ...(resolved.created ? { parked: parkedAfter(session, resolved) } : {}),
            lastActivityAt: Date.now(),
            unsent: undefined,
            ...(recordRequest ? { lastRequest: instructions.slice(0, FIRST_REQUEST_LIMIT) } : {}),
          };
          if (current(session, turn) && turn.dispatched) noteRunning(session, turn, work);
          persist(session);
          const kept = resolved.started?.undo !== undefined;
          if (resolved.created || kept) {
            record(session, {
              type: "route",
              cause: resolved.cause ?? "first-message",
              ...(resolved.tierName ? { tier: resolved.tierName } : {}),
              ...(resolved.tierName && resolved.binding.tierId ? { tierId: resolved.binding.tierId } : {}),
              ...resolved.chosen,
              ...(resolved.previous ? { from: resolved.previousModel ?? resolved.previous.target } : {}),
              to: resolved.started?.model ?? resolved.binding.target,
              returned: resolved.started?.leftAt !== undefined,
              ...(kept ? { kept } : {}),
              skipped: resolved.skipped ?? 0,
              ...(resolved.handoff ? { handoffChars: resolved.handoff.chars, handoffUserMessages: resolved.handoff.userMessages } : {}),
            });
            if (kept) void relabel(delegate, `Auto · ${resolved.binding.target}`, routeLabels(resolved.started!.model, resolved.binding.tierId));
            void refreshCommands(session, delegate);
            void publishMetrics(session);
            const old = resolved.previous?.delegateId;
            if (old && old !== delegate.id) void deps.host().agents.ref(old).archive().catch(() => undefined);
          }
          // A delegate that was still opening its session had nothing to stop yet, and starts now. The
          // next message waits here, so this never stops that one.
          if (turn.canceled) await stopDelegate(session, turn, delegate).catch(() => undefined);
        } finally {
          if (!accepted && resolved.started) {
            if (session.idle?.follow.delegate.id === delegate.id) leaveIdle(session);
            await discard(resolved.started);
          }
        }
      }

      async function runTurn(session: Session, turn: Turn, work: Work) {
        try {
          const { unfollowed } = session;
          session.unfollowed = undefined;
          if (unfollowed && (await takeUp(session, turn, work, unfollowed))) return;
          if (work.review) return await reviewOnRequest(session, turn, work.review.focus);
          if (!work.command && !work.quiet) turn.work = work;
          work = withUnsent(session, work);
          const resolved = await resolveDelegate(deps.host(), session, turn, work);
          if (!resolved) return;
          // A bare /reroute after a message that no model got sends that message.
          if (work.reroute && !work.reroute.instructions) work.reroute = { ...work.reroute, instructions: session.unsent.at(-1)?.work.text ?? "" };
          const instructions = work.reroute ? work.reroute.instructions || CONTINUE_PROMPT : work.text;
          const recordRequest = !work.command && !work.quiet && Boolean(work.reroute ? work.reroute.instructions : work.text);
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
          } else if (name === REVIEW_COMMAND.name) {
            work = { text: "", images: [], attachments: [], review: { focus: args.trim() } };
            shownText = `/${name} ${args}`.trim();
          } else {
            if (!session.state.binding) return reject(`Auto has no /${name} command. Send a message first; then the commands of the model it picks are listed here.`);
            shownText = `/${name} ${args}`.trim();
            work = { text: shownText, images: [], attachments: [], command: name };
          }
        } else {
          work = splitContent(message.input.content);
          shownText = work.text;
        }

        // A message instead of an answer dismisses an open plan, as it does in the provider's own app.
        closePlan(session);
        closeCard(session);
        const turn = newTurn(message.clientMessageId);
        session.active = turn;
        row(session, { id: `user:${turn.id}`, type: "user_message", text: shownText, clientMessageId: turn.id });
        emit({ type: "session.prompt_result", sessionId, clientMessageId: turn.id, result: { type: "turn", turnId: turn.id } });
        emit({ type: "session.turn", sessionId, turnId: turn.id, state: "started" });
        void serial(session, () => runTurn(session, turn, work));
      }

      /** Saves what a message that joined a running turn says about the chat. What came with it goes along if the turn moves. */
      function noteJoined(session: Session, work: Work, turn?: Turn) {
        const { choice } = session.state;
        const joined = turn?.follow?.work;
        if (joined && joined !== work) {
          joined.images = [...joined.images, ...work.images];
          joined.attachments = [...joined.attachments, ...work.attachments];
        }
        session.state = {
          ...session.state,
          ...(work.text ? { lastRequest: work.text.slice(0, FIRST_REQUEST_LIMIT) } : {}),
          ...(work.images.length ? { hasImages: true } : {}),
          ...(choice ? { choice: { ...choice, messages: choice.messages + 1 } } : {}),
        };
        if (turn && joined && current(session, turn) && turn.dispatched) noteRunning(session, turn, joined);
        persist(session);
      }

      /** Waits until Paseo has the reopened chat. What Auto says before that is taken for old history and dropped. */
      async function untilShown(session: Session, open: () => boolean) {
        const chat = deps.host().agents.ref(agentIdOf(session));
        const pause = () => new Promise((done) => setTimeout(done, SHOWN_POLL_MS));
        let listed = 0;
        // Paseo lists a chat as open a moment before it listens to it. A message from the user comes only after both.
        for (let look = 0; look < SHOWN_LOOKS && listed < SHOWN_SETTLES && open() && !session.active; look += 1) {
          const status = (await chat.refresh().catch(() => null))?.agent.status;
          listed = status === "idle" || status === "running" ? listed + 1 : 0;
          await pause();
        }
      }

      /**
       * Goes on with a turn that was cut off when the plugin was reloaded. The model worked on, so the
       * chat shows what it did since. If it still works, or waits for an answer, a new turn follows it
       * to its end, which makes Stop and its questions work again.
       */
      async function pickUp(session: Session, left: Left, found?: Found) {
        const { binding } = session.state;
        const open = () => sessions.get(session.id) === session;
        await untilShown(session, open);
        if (!open()) return;
        if (!binding || binding.delegateId !== left.delegateId) return forgetRunning(session);
        if (left.stopped) {
          forgetRunning(session);
          chatNote(session, "warning", `This chat was closed while ${binding.target} worked on the last message, so that work may be unfinished. Send a message to go on.`);
          return;
        }
        const api = deps.host();
        const delegate = api.agents.ref(left.delegateId);
        const values = await readSettings().catch(() => null);
        /** The turn as the log knows it, when no turn of the chat follows it any more. */
        const log = (outcome: "completed" | "failed" | "interrupted", endedAt?: number) => {
          if (left.plan) return;
          const ended: Turn = { ...newTurn(left.turn), delegate, binding, legModel: left.model, tierName: left.tierName, sentAt: left.sentAt, ...(endedAt ? { endedAt } : {}) };
          void recordTurn(session, ended, outcome);
        };
        const before = (await (found ?? delegate.refresh()))?.agent;
        if (!open()) return;
        const lost = !before || Boolean(before.archivedAt);
        if (lost || before.status === "closed") {
          // Paseo itself was restarted, which ends every model's session.
          const [mine, theirs] = lost ? [] : await Promise.all([rowsSince(api.agents.ref(agentIdOf(session)), left), rowsSince(delegate, left)]).catch(() => []);
          if (!open()) return;
          if (mine && theirs) showMissed(session, left, mine.items, theirs.items);
          forgetRunning(session);
          log("interrupted", theirs?.lastAt);
          if (!left.plan) chatNote(session, "warning", `Paseo stopped while ${binding.target} worked on the last message, so that work may be unfinished. Send a message to go on.`);
          return;
        }

        const waiting: NumberedEvent[] = [];
        let deliver = (payload: NumberedEvent): void => void waiting.push(payload);
        const subscription = delegate.timeline.subscribe((payload) => deliver(payload));
        let kept = false;
        try {
          await subscription.ready;
          // Asked again, since only now is nothing missed between the answer and the events.
          const agent = (await delegate.refresh())?.agent;
          const [mine, theirs] = await Promise.all([rowsSince(api.agents.ref(agentIdOf(session)), left), rowsSince(delegate, left)]);
          if (!open() || !agent) return;
          const relay = showMissed(session, left, mine.items, theirs.items);
          const pending = agent.pendingPermissions ?? [];
          const lastText = theirs.items.filter((item) => item.type === "assistant_message").at(-1)?.text ?? "";

          const adopt = (turn: Turn, work: Work, turnId = agent.activeTurn?.turnId) => {
            const follow: Follow = { turn, delegate, relay, work };
            Object.assign(turn, {
              delegate, binding, follow, unsubscribe: subscription, dispatched: true, sent: true, sawStart: true, sentAt: left.sentAt,
              legModel: left.model, tierName: left.tierName, delegateTurnId: turnId, onQuota: left.onQuota, onOutage: left.onOutage,
              afterPlan: values?.afterPlan, builds: left.builds, moved: left.moved,
              edited: new Set(theirs.items.flatMap((item) => editedFile(session, item) ?? [])),
              ...(turnId !== agent.activeTurn?.turnId ? { staleTurnId: agent.activeTurn?.turnId } : {}),
              ...(providerOf(binding.target) === "antigravity" ? { quotaWarning: antigravityQuotaWarning(lastText) } : {}),
            } satisfies Partial<Turn>);
            session.state = { ...session.state, running: left };
            persist(session);
            const pass = deliverTo(session, follow);
            for (const request of pending) pass({ type: "permission_requested", provider: agent.provider, request } as DelegateEvent);
            deliver = ({ event }) => pass(event);
            for (const { event, seq } of waiting) {
              const shown = event.type === "timeline" ? seq !== undefined && seq <= theirs.end
                : event.type === "permission_requested" && pending.some(({ id }) => id === event.request.id);
              if (!shown) pass(event);
            }
            if (current(session, turn)) watch(session, turn, delegate, work);
          };
          const resume = () => {
            const turn = newTurn(`resumed-${randomUUID()}`);
            const work: Work = { text: left.request, images: [], attachments: [], ...(left.quiet ? { quiet: true } : {}) };
            session.active = turn;
            emit({ type: "session.turn", sessionId: session.id, turnId: turn.id, state: "started" });
            const working = Boolean(agent.activeTurn) || pending.length > 0;
            if (!left.plan) {
              note(session, turn, "resumed", "info", working
                ? `Auto was reloaded while ${binding.target} worked. It follows the model again, and nothing was lost.`
                : agent.lastError ? `${binding.target} stopped with an error while Auto was reloaded. This chat now has all it did before that.`
                : `${binding.target} finished while Auto was reloaded. This chat now has all it did.`);
            }
            if (left.plan && !agent.activeTurn) turn.unlogged = true;
            if (!working && theirs.lastAt) turn.endedAt = theirs.lastAt;
            adopt(turn, work);
            if (agent.activeTurn) return;
            // Codex asks about a plan after its turn, so that one ends here with its card open.
            const end = () => finishDelegateTurn(session, turn, work, pending.length ? null : agent.lastError);
            if (turn.card) void turn.card.then(end);
            else end();
          };

          if (!session.active) {
            if (left.plan && !agent.activeTurn && !pending.length) return forgetRunning(session);
            kept = true;
            return resume();
          }
          // The user's next message is already waiting for this job to end.
          if (agent.activeTurn) {
            kept = true;
            session.unfollowed = { delegate, left, turnId: agent.activeTurn.turnId, adopt, resume, drop: () => void subscription() };
            return;
          }
          forgetRunning(session);
          if (agent.lastError && isQuotaExhaustion(agent.lastError)) spentQuotas.add(refusedQuota(providerOf(binding.target), modelIdOf(left.model ?? binding.target), agent.lastError), agent.lastError);
          log(agent.lastError ? "failed" : "completed", theirs.lastAt);
        } finally {
          if (!kept) subscription();
        }
      }

      /** Adds what the model did unseen to the chat. Returns the relay that goes on from there. */
      function showMissed(session: Session, left: Left, chat: readonly DelegateItem[], model: readonly DelegateItem[]): TimelineRelay {
        const prefix = `delegate:${left.delegateId}:${left.turn}`;
        const tools = new Map(chat.flatMap((item) => (item.type === "tool_call" ? [[item.callId, { ...item, id: `${prefix}:tool:${item.callId}` } as ProviderTimelineItem] as const] : [])));
        const relay = new TimelineRelay(`${prefix}:${randomUUID()}`, tools);
        for (const item of missedRows(chat, model)) {
          relay.break();
          const shown = relay.accept(item);
          if (shown) row(session, shown);
        }
        relay.break();
        return relay;
      }

      /**
       * What the user's message does about a model that still works on a turn from before a reload:
       * it joins that turn, as it would have without the reload. True when nothing is left to do.
       */
      async function takeUp(session: Session, turn: Turn, work: Work, unfollowed: Unfollowed): Promise<boolean> {
        const { delegate, left } = unfollowed;
        const ended: Turn = { ...newTurn(left.turn), delegate, binding: session.state.binding, legModel: left.model, tierName: left.tierName, sentAt: left.sentAt };
        const stop = async () => {
          unfollowed.drop();
          if (turn.closed || !turn.canceled) return;
          // The user pressed Stop, and this is the work they saw.
          await stopDelegate(session, turn, delegate).catch(() => undefined);
          void recordTurn(session, ended, "stopped");
        };
        if (!current(session, turn)) {
          await stop();
          return true;
        }
        // The chat moves to another model, which ends the work on this one.
        if (work.reroute) {
          unfollowed.drop();
          void recordTurn(session, ended, "interrupted");
          return false;
        }
        if (work.review || work.command) {
          turn.unlogged = true;
          finish(session, turn, "failed", `${session.state.binding?.target ?? "The model"} is still working on the message before. Send this again when it is done.`);
          if (sessions.get(session.id) === session && !session.active) unfollowed.resume();
          else unfollowed.drop();
          return true;
        }
        try {
          await delegate.send(work.text, {
            messageId: turn.id,
            activeTurnBehavior: "steer",
            ...(work.images.length ? { images: work.images } : {}),
            ...(work.attachments.length ? { attachments: work.attachments } : {}),
          });
        } catch {
          // Sent as a message of its own, which the host may have interrupt the work.
          unfollowed.drop();
          void recordTurn(session, ended, "interrupted");
          return false;
        }
        // The work can have ended just before, and then the message began a turn of its own.
        const turnId = (await delegate.refresh().catch(() => null))?.agent.activeTurn?.turnId ?? unfollowed.turnId;
        if (!current(session, turn)) {
          await stop();
          return true;
        }
        noteJoined(session, work);
        note(session, turn, "resumed", "info", `Auto was reloaded while ${session.state.binding!.target} worked. It follows the model again, and your message joined that work.`);
        unfollowed.adopt(turn, work, turnId);
        return true;
      }

      /** A message sent while the delegate works joins its running turn. */
      async function steer(session: Session, turn: Turn, delegate: AgentHandle, message: ProviderPrompt) {
        const work = splitContent(message.input.type === "message" ? message.input.content : []);
        let shown = false;
        const show = () => {
          if (shown || sessions.get(session.id) !== session) return;
          shown = true;
          row(session, { id: `user:${message.clientMessageId}`, type: "user_message", text: work.text, clientMessageId: message.clientMessageId });
          noteJoined(session, work, turn);
        };
        session.joined.add(message.clientMessageId);
        turn.showJoined.push(show);
        turn.joining += 1;
        try {
          await delegate.send(work.text, {
            messageId: message.clientMessageId,
            activeTurnBehavior: "steer",
            ...(work.images.length ? { images: work.images } : {}),
            ...(work.attachments.length ? { attachments: work.attachments } : {}),
          });
          turn.joining -= 1;
          turn.joined = true;
          // The turn can end before this resolves; the delegate has the message all the same.
          show();
          // Taken after Stop, it would start the delegate again with nobody following.
          if (turn.canceled && !session.active) void stopDelegate(session, turn, delegate).catch(() => undefined);
          emit({ type: "session.prompt_result", sessionId: session.id, clientMessageId: message.clientMessageId, result: { type: "steer", turnId: turn.id } });
        } catch (error) {
          turn.joining -= 1;
          emit({
            type: "session.prompt_result",
            sessionId: session.id,
            clientMessageId: message.clientMessageId,
            result: { type: "failed", error: { message: `The delegate could not take the message mid-turn: ${describeError(error)}` } },
          });
        } finally {
          turn.showJoined = turn.showJoined.filter((other) => other !== show);
          if (!turn.joining) void settleEnd(session, turn, delegate);
        }
      }

      /**
       * Pushes a control change to the chat's running model. Option keys (Codex's speed and Plan
       * toggle, OpenCode's Auto-accept) apply now; a mode goes with the next message. A thinking
       * change applies to the session where it can, else it restarts the model with the next message.
       * Returns the notes to show.
       */
      async function applyToDelegate(session: Session, before: Controls, next: Controls) {
        const binding = session.state.binding;
        const notes: Note[] = [];
        if (!binding || !session.agentId) return { notes, thinkingRestart: session.state.thinkingRestart, binding };
        const api = deps.host();
        const [providers, values] = await Promise.all([knownProviders(api), readSettings()]);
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
          const differs = (thinking.id ?? "") !== (binding.thinking ?? "");
          const applied = differs && (await applyThinking(session, api.agents.ref(binding.delegateId), binding, model, thinking.id));
          thinkingRestart = differs && !applied;
          notes.push(
            applied
              ? {
                  key: "thinking",
                  level: "info",
                  message: `Thinking: ${label}${thinking.stepDown ? ` (${thinking.stepDown})` : ""}. ${binding.target} uses it from your next message and keeps the whole conversation.`,
                }
              : thinkingRestart
              ? {
                  key: "thinking",
                  level: "warning",
                  message: `Thinking: ${label}${thinking.stepDown ? ` (${thinking.stepDown})` : ""}. ${binding.target} cannot change thinking while it runs, so your next message starts a new ${binding.target} chat with ${label}. It gets a summary of this chat, not the full history, so some detail may be lost. Switch back before sending to keep the current one.`,
                }
              : { key: "thinking", level: "info", message: `Thinking: ${label}${thinking.stepDown ? ` (${thinking.stepDown})` : ""}, which ${binding.target} already uses.` },
          );
          if (applied) return { notes, thinkingRestart: undefined, binding: { ...binding, thinking: thinking.id } };
        }
        return { notes, thinkingRestart: thinkingRestart || undefined, binding };
      }

      /** Changes thinking in the chat's running session. False when that is not possible there. */
      async function applyThinking(session: Session, handle: AgentHandle, binding: Binding, model: ModelInfo | undefined, thinking: string | undefined): Promise<boolean> {
        const provider = providerOf(binding.target);
        if (!canConfigure(handle) || !keepers.has(provider) || !model) return false;
        if (thinking && !model.thinkingOptions?.some((option) => option.id === thinking)) return false;
        const agent = (await handle.refresh().catch(() => null))?.agent;
        if (!agent?.model || agent.archivedAt || agent.model !== model.id) return false;
        try {
          await reconfigure(handle, provider,
            { model: agent.model, thinkingOptionId: thinking ?? null },
            { model: agent.model, thinkingOptionId: agent.thinkingOptionId ?? null });
        } catch {
          return false;
        }
        const to = `${provider}/${agent.model}`;
        record(session, { type: "route", cause: "thinking", from: to, to, returned: false, kept: true, skipped: 0 });
        return true;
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
        session.state = { ...session.state, controls: next, thinkingRestart: applied.thinkingRestart, ...(applied.binding ? { binding: applied.binding } : {}), ...(next.thinking !== before.thinking ? { raised: undefined } : {}) };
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
        const { card } = session;
        if (card?.id === input.permissionId) {
          closeCard(session, true);
          card.answer(input.response.behavior === "allow" ? input.response.selectedActionId : undefined);
          return;
        }
        const owner = session.permissionOwners.get(input.permissionId);
        const drop = (message: string) => {
          session.active?.permissions.delete(input.permissionId);
          chatNote(session, "warning", message);
          if (session.openPlan?.id === input.permissionId) closePlan(session);
          else settlePermission(session, input.permissionId);
        };
        if (!owner) return drop("That approval is no longer pending, so your answer was not sent.");
        const plan = session.plans.get(input.permissionId);
        try {
          if (plan && input.response.behavior === "allow") await serial(session, () => approvePlan(session, owner, input, plan));
          else await owner.respondToPermission({ requestId: input.permissionId, response: input.response });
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
              canStop: !session || (!session.active && !session.openPlan && !session.card && !session.review && !session.idle?.permissions.size && session.busy === 0),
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
            if (session) {
              leaveIdle(session);
              closePlan(session);
              closeCard(session);
              cancelReview(session);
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
            const turn = session.active;
            // No model has the message yet, and nothing can be saved for later any more. One that is
            // just taking it is stopped. Once a model has it, the chat picks the turn up when it opens again.
            if (turn && !turn.sent) {
              turn.canceled = true;
              if (noteUnsent(session, turn) && session.agentId) deps.unfinished?.save(session.agentId, session.state);
              if (!turn.unlogged) void recordTurn(session, turn, "interrupted");
            }
            session.unfollowed?.drop();
            session.active?.routeChoice?.resolve("cancel");
            clearInterval(session.active?.watchdog);
            session.active?.unsubscribe?.();
            session.openPlan?.unsubscribe?.();
            session.idle?.unsubscribe();
            session.card?.withdraw?.();
            cancelReview(session);
          }
          sessions.clear();
          listeners.clear();
        },
      };
    },
  };
}
