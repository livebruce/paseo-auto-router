/**
 * Conversions between Auto's provider protocol and its delegates: content, usage, metrics,
 * permissions and composer controls. Pure functions, unit tested on their own.
 */
import { ProviderEventSchema, type ProviderContent, type ProviderMetric, type ProviderPermissionRequest, type ProviderUsage } from "@getpaseo/plugin/server/provider";
import type { ProviderInfo } from "../shared/catalog";
import { DEFAULT_MODE, DEFAULT_SPEED, DEFAULT_THINKING, isMode, isSpeed, isThinking, type Controls, type ProviderModes } from "../shared/controls";
import type { DelegatePermission, SendAttachment } from "./types";

/** Set by the plugin's `agent.open.before` hook so the provider knows which Paseo agent it serves. */
export const AGENT_ID_ENV = "AUTO_ROUTER_AGENT_ID";
/** Delegate metadata naming where Auto routed it, read when the delegate opens. */
export const DELEGATE_METADATA_KEY = "auto-router.delegate";
/** Set by the open hook when Paseo opens Auto for an agent that Auto made as a delegate. */
export const DELEGATE_ENV = "AUTO_ROUTER_IS_DELEGATE";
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
export interface Work {
  text: string;
  images: Array<{ data: string; mimeType: string }>;
  attachments: SendAttachment[];
  /** Present for `/reroute`; `instructions` is filled in once the arguments are parsed. */
  reroute?: { args: string; instructions: string };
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
const QUOTA_FAILURES = [
  /^you['’]ve (?:hit|reached) your (?!(?:[\w'’.-]+ ){0,4}(?:rate|fast|context|tokens?|requests?|concurren\w+|turns?|length) )(?:[\w'’.-]+ ){0,5}limit\b/i,
  /^(?:you['’]re|your org(?:anization)? is) out of (?:extra )?usage\b/i,
  /^(?:\d+-(?:hour|day)|session|weekly) limit reached\b/i,
  /^(?:model |individual )?quota (?:limit )?(?:reached|exceeded|exhausted)\b/i,
  /^usage[_ ]limit[_ ](?:reached|exceeded)\b/i,
  /^your AI credits balance is too low to continue\b/i,
];

/** Only explicit quota failures. An HTTP status or a temporary rate limit is not enough. */
export function isQuotaExhaustion(error: string | undefined): boolean {
  const message = error?.trim().replace(/^(?:(?:API Error|Error|RESOURCE_EXHAUSTED):\s*)+/i, "");
  return !!message && QUOTA_FAILURES.some((pattern) => pattern.test(message));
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

