/**
 * Conversions between Auto's provider protocol and its delegates: content, usage, metrics,
 * permissions and composer controls. Pure functions, unit tested on their own.
 */
import { createHash } from "node:crypto";
import { ProviderEventSchema, type ProviderContent, type ProviderMetric, type ProviderPermissionRequest, type ProviderUsage } from "@getpaseo/plugin/server/provider";
import type { ProviderInfo } from "../shared/catalog";
import { AUTO_PROVIDER_ID } from "../shared/settings";
import { DEFAULT_MODE, DEFAULT_SPEED, DEFAULT_THINKING, isMode, isSpeed, isThinking, type Controls, type ProviderModes } from "../shared/controls";
import type { DelegatePermission, SendAttachment } from "./types";

/** Set by the plugin's `agent.open.before` hook so the provider knows which Paseo agent it serves. */
export const AGENT_ID_ENV = "AUTO_ROUTER_AGENT_ID";
/** Delegate metadata naming where Auto routed it, read when the delegate opens. */
export const DELEGATE_METADATA_KEY = "auto-router.delegate";
/** Set by the open hook when Paseo opens Auto for an agent that Auto made as a delegate. */
export const DELEGATE_ENV = "AUTO_ROUTER_IS_DELEGATE";
/** Labels naming where a delegate runs now. Metadata cannot change after creation; these can. */
export const DELEGATE_MODEL_LABEL = "auto-router.model";
export const DELEGATE_TIER_LABEL = "auto-router.tier";
const DELEGATE_TITLE = /^Auto · (\S+)$/;

/** The labels for a delegate moved to `target`. An empty tier says that it left the tiers. */
export const routeLabels = (target: string, tierId: string | undefined): Record<string, string> =>
  ({ [DELEGATE_MODEL_LABEL]: target, [DELEGATE_TIER_LABEL]: tierId ?? "" });

/**
 * The route of an Auto delegate: from its labels once it has changed model, else from its metadata, or from its `Auto · provider/model` title for
 * delegates made before v0.6. Null for any other agent.
 */
export function delegateRoute(metadata: unknown, title: string | null, labels: Readonly<Record<string, string>> = {}): { target: string; tierId?: string } | null {
  const moved = labels[DELEGATE_MODEL_LABEL];
  if (moved) return { target: moved, ...(labels[DELEGATE_TIER_LABEL] ? { tierId: labels[DELEGATE_TIER_LABEL] } : {}) };
  if (metadata && typeof metadata === "object") {
    const { target, tierId } = metadata as Record<string, unknown>;
    if (typeof target === "string" && target) return { target, ...(typeof tierId === "string" && tierId ? { tierId } : {}) };
  }
  const match = title ? DELEGATE_TITLE.exec(title) : null;
  return match ? { target: match[1]! } : null;
}
/** Chat metadata set when it is created on Auto: digests of its own instructions and MCP servers. */
export const CHAT_METADATA_KEY = "auto-router.chat";
/** Carries that record to the provider session, which gets no metadata. */
export const CHAT_ENV = "AUTO_ROUTER_CHAT";

interface ChatRecord {
  prompt?: { chars: number; hash: string };
  servers: Record<string, string>;
}

interface ChatConfig<S> {
  systemPrompt?: string;
  mcpServers?: Readonly<Record<string, S>>;
}

/** Digest of a value whose object keys may arrive in any order. */
function digest(value: unknown): string {
  const sorted = (_key: string, item: unknown) =>
    item && typeof item === "object" && !Array.isArray(item) ? Object.fromEntries(Object.entries(item).sort()) : item;
  return createHash("sha256").update(JSON.stringify(value, sorted)).digest("hex");
}

function isObject(value: unknown): value is Record<string, unknown> {
  return !!value && typeof value === "object" && !Array.isArray(value);
}

/** The stored record, or undefined when it is missing or malformed: metadata may hold anything. */
function chatRecord(recorded: string | undefined): ChatRecord | undefined {
  if (!recorded) return undefined;
  let value: unknown;
  try {
    value = JSON.parse(recorded);
  } catch {
    return undefined;
  }
  if (!isObject(value) || !isObject(value.servers)) return undefined;
  const { prompt } = value;
  const validPrompt = prompt === undefined || (isObject(prompt) && typeof prompt.chars === "number" && typeof prompt.hash === "string");
  return validPrompt ? (value as unknown as ChatRecord) : undefined;
}

export function markChat<R extends { config: ChatConfig<unknown> & { provider: string }; metadata?: Record<string, unknown> }>(request: R) {
  if (request.config.provider !== AUTO_PROVIDER_ID) return undefined;
  const { systemPrompt, mcpServers } = request.config;
  const record: ChatRecord = {
    ...(systemPrompt?.trim() ? { prompt: { chars: systemPrompt.length, hash: digest(systemPrompt) } } : {}),
    servers: Object.fromEntries(Object.entries(mcpServers ?? {}).map(([name, server]) => [name, digest(server)])),
  };
  return { ...request, metadata: { ...request.metadata, [CHAT_METADATA_KEY]: record } };
}

/** The launch environment with the chat's record, and no other value under its name. */
export function chatEnv(env: Record<string, string>, metadata: Record<string, unknown>): Record<string, string> {
  const { [CHAT_ENV]: _replaced, ...rest } = env;
  const record = metadata[CHAT_METADATA_KEY];
  return record ? { ...rest, [CHAT_ENV]: JSON.stringify(record) } : rest;
}

/**
 * The part of an opened chat's configuration that it was created with. Paseo adds the daemon's and
 * plugins' text and servers to it, and gives a delegate those itself. Only what still matches the
 * record is returned, so a chat with no record, such as one switched to Auto, gets nothing.
 */
export function ownConfig<S>(opened: ChatConfig<S>, recorded: string | undefined): { systemPrompt?: string; mcpServers?: Record<string, S> } {
  const record = chatRecord(recorded);
  if (!record) return {};
  const { prompt, servers } = record;
  const text = prompt && opened.systemPrompt?.slice(0, prompt.chars);
  const ends = prompt && (opened.systemPrompt?.length === prompt.chars || opened.systemPrompt?.startsWith("\n\n", prompt.chars));
  const own = Object.entries(opened.mcpServers ?? {}).filter(([name, server]) => Object.hasOwn(servers, name) && servers[name] === digest(server));
  return {
    ...(text && ends && digest(text) === prompt.hash ? { systemPrompt: text } : {}),
    ...(own.length ? { mcpServers: Object.fromEntries(own) } : {}),
  };
}

export interface Work {
  text: string;
  images: Array<{ data: string; mimeType: string }>;
  attachments: SendAttachment[];
  /** Present for `/reroute`; the rest is filled in once the arguments are parsed: what they name, if anything. */
  reroute?: { args: string; instructions: string; names?: "tier" | "target" };
  /** Present for `/cross-review`. */
  review?: { focus: string };
  /** The request itself, when Auto wrote `text` to have it tried again. */
  interrupted?: string;
  /** Auto wrote the message itself, so it says nothing about the task or its tier. */
  quiet?: boolean;
  /** Present for one of the delegate's own slash commands, which `text` carries as `/name args`. */
  command?: string;
}

/** Valid controls from Paseo's stored config or Auto's own state; undefined when there are none. */
export function controlsFrom(source: { mode?: unknown; thinking?: unknown; speed?: unknown } | undefined): Controls | undefined {
  if (!source || (source.mode === undefined && source.thinking === undefined && source.speed === undefined)) return undefined;
  return {
    mode: isMode(source.mode) ? source.mode : DEFAULT_MODE,
    thinking: isThinking(source.thinking) ? source.thinking : DEFAULT_THINKING,
    speed: isSpeed(source.speed) ? source.speed : DEFAULT_SPEED,
  };
}

export function providerModesOf(providerId: string, info: Pick<ProviderInfo, "modes" | "defaultModeId"> | undefined): ProviderModes {
  return {
    providerId,
    modes: info?.modes?.map((mode) => mode.id) ?? [],
    defaultModeId: info?.defaultModeId ?? null,
  };
}

export function describeError(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

/**
 * What providers say when a plan's quota is used up. Claude names the limit that was hit and changes
 * those names ("session", then "5-hour"), so any name is accepted except the limits that are not a
 * plan's: a rate, one request's size, or fast mode.
 */
const ANTIGRAVITY_THIRD_PARTY_LIMIT = /^(?:\d+-hour|weekly) third-party usage limit reached\b/i;
const QUOTA_FAILURES = [
  /^you['’]ve (?:hit|reached) your (?!(?:[\w'’.-]+ ){0,4}(?:rate|fast|context|tokens?|requests?|concurren\w+|turns?|length) )(?:[\w'’.-]+ ){0,5}limit\b/i,
  /^(?:you['’]re|your org(?:anization)? is) out of (?:extra )?usage\b/i,
  /^(?:\d+-(?:hour|day)|session|weekly) limit reached\b/i,
  ANTIGRAVITY_THIRD_PARTY_LIMIT,
  /^(?:model |individual )?quota (?:limit )?(?:reached|exceeded|exhausted)\b/i,
  /^usage[_ ]limit[_ ](?:reached|exceeded)\b/i,
  /^your AI credits balance is too low to continue\b/i,
];

/** Only explicit quota failures. An HTTP status or a temporary rate limit is not enough. */
export function isQuotaExhaustion(error: string | undefined): boolean {
  const message = error && quotaMessage(error);
  return !!message && QUOTA_FAILURES.some((pattern) => pattern.test(message));
}

function quotaMessage(error: string): string {
  return error.trim().replace(/^(?:(?:API Error|Error|RESOURCE_EXHAUSTED):\s*|⚠\ufe0f?\s*)+/i, "");
}

export function isAntigravityThirdPartyLimit(error: string): boolean {
  return ANTIGRAVITY_THIRD_PARTY_LIMIT.test(quotaMessage(error));
}

/** Antigravity can end the turn successfully with this CLI warning as its last line. */
export function antigravityQuotaWarning(text: string): string | undefined {
  return /(?:^|\n)⚠\ufe0f?[ \t]*((?:(?:\d+-hour|weekly) third-party usage limit reached\. Switch to Gemini models or wait for your limit to reset\.|Individual quota reached\. Please upgrade your subscription to increase your limits\.)(?: Resets in [^\r\n]+)?)\s*$/i.exec(text)?.[1];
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
export function usageOf(usage: unknown): ProviderUsage | undefined {
  if (!usage || typeof usage !== "object") return undefined;
  const source = usage as Record<string, unknown>;
  const keys = ["inputTokens", "cachedInputTokens", "outputTokens", "totalCostUsd", "contextWindowMaxTokens", "contextWindowUsedTokens"] as const;
  const picked = Object.fromEntries(keys.filter((key) => typeof source[key] === "number" && Number.isFinite(source[key])).map((key) => [key, source[key]]));
  return Object.keys(picked).length ? (picked as ProviderUsage) : undefined;
}

export function metricsOf(metrics: unknown): ProviderMetric[] {
  if (!Array.isArray(metrics)) return [];
  return metrics.flatMap((metric) => {
    if (!metric || typeof metric !== "object") return [];
    const { label, value, tone } = metric as Record<string, unknown>;
    if (typeof label !== "string" || (typeof value !== "string" && typeof value !== "number")) return [];
    const tones = ["default", "ok", "warning", "danger"];
    return [{ label, value: String(value), ...(typeof tone === "string" && tones.includes(tone) ? { tone: tone as ProviderMetric["tone"] } : {}) }];
  });
}

