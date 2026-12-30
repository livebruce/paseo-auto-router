/**
 * Subagent routing: an instruction added to a delegate's system prompt so it picks a model for each
 * subagent by the subtask, never above the chat's own model. Only providers whose parent agent can
 * name a model per subagent, and to which Paseo passes a plugin's appended prompt, get one. See the
 * README's subagent table for the others and why.
 */
import type { Entry, RoutingValues, Tier } from "./settings";

export type Level = 1 | 2 | 3;
const LEVEL_WORK: Record<Level, string> = {
  1: "finding files, searching, reading and summarising, simple lookups",
  2: "ordinary code edits, writing tests, routine fixes",
  3: "design, architecture, hard debugging and reviews",
};

/**
 * How each provider takes a per-subagent model.
 * - alias: Claude Code's Agent tool takes `model: haiku | sonnet | opus` only.
 * - id: Codex and Muse take an exact model ID named when the subagent is started.
 */
const PROVIDERS: Record<string, { kind: "alias" | "id"; tool: string }> = {
  claude: { kind: "alias", tool: "the Agent tool's `model` parameter" },
  codex: { kind: "id", tool: "the spawn request (name the exact model ID)" },
  muse: { kind: "id", tool: "the spawn request (name the exact model ID)" },
};

export const routesSubagents = (provider: string) => provider in PROVIDERS;

const CLAUDE_ALIASES: Record<Level, string> = { 1: "haiku", 2: "sonnet", 3: "opus" };

/** The Claude alias level of a model ID, or null for a model outside Haiku, Sonnet and Opus. */
export function claudeLevel(modelId: string): Level | null {
  const id = modelId.toLowerCase();
  if (id.includes("haiku")) return 1;
  if (id.includes("sonnet")) return 2;
  if (id.includes("opus")) return 3;
  return null;
}

const SET_LEVELS: Record<Exclude<Tier["level"], "auto">, Level> = { simple: 1, medium: 2, complex: 3 };

/**
 * A tier's level: the one set on it, else from its ID or name. Simple-like tiers are 1, Complex-like 3, Medium-like 2.
 * Tiers that say neither have no level and are left out.
 */
export function tierLevel(tier: Pick<Tier, "id" | "name"> & Partial<Pick<Tier, "level">>, values?: Pick<RoutingValues, "defaultTierId">): Level | null {
  if (tier.level && tier.level !== "auto") return SET_LEVELS[tier.level];
  const text = `${tier.id} ${tier.name}`.toLowerCase();
  if (/\b(simple|quick|light|easy|small|fast)\b/.test(text)) return 1;
  if (/\b(complex|hard|heavy|deep|plan|planning|advanced)\b/.test(text)) return 3;
  if (/\b(medium|default|normal|standard|general)\b/.test(text)) return 2;
  return values && tier.id === values.defaultTierId ? 2 : null;
}

const modelOfEntry = (entry: Entry) => entry.model;

export interface SubagentInput {
  values: RoutingValues;
  /** The delegate's `provider/model`. */
  target: string;
  /** The chat's tier, when known; its level caps the subagents for ID providers. */
  tierId?: string;
}

/** The instruction for a delegate, or null when it gets none. */
export function subagentInstruction({ values, target, tierId }: SubagentInput): string | null {
  if (!values.routeSubagents) return null;
  const slash = target.indexOf("/");
  const provider = slash === -1 ? target : target.slice(0, slash);
  const chatModel = slash === -1 ? "" : target.slice(slash + 1);
  const how = PROVIDERS[provider];
  if (!how) return null;

  const choices = new Map<Level, string>();
  let cap: Level;
  if (how.kind === "alias") {
    const level = claudeLevel(chatModel);
    if (!level) return null;
    cap = level;
    for (const step of [1, 2, 3] as const) if (step <= cap) choices.set(step, CLAUDE_ALIASES[step]);
  } else {
    // Each level uses the first enabled model of this provider in a tier of that level.
    const byLevel = new Map<Level, string>();
    for (const tier of values.tiers) {
      const level = tierLevel(tier, values);
      if (!level || byLevel.has(level)) continue;
      const entry = tier.entries.find((candidate) => candidate.enabled && candidate.provider === provider && modelOfEntry(candidate));
      if (entry) byLevel.set(level, entry.model);
    }
    const chatTier = values.tiers.find((tier) => tier.id === tierId);
    const listed = [...byLevel.entries()].find(([, model]) => model === chatModel)?.[0];
    cap = (chatTier && tierLevel(chatTier, values)) || listed || 3;
    // The chat's own model fills its level, so the cap is always a real choice.
    if (chatModel) byLevel.set(cap, chatModel);
    for (const step of [1, 2, 3] as const) {
      if (step > cap) continue;
      // A level with no model of its own uses the next lower one, else the chat's model.
      const lower = ([3, 2, 1] as const).filter((other) => other < step).map((other) => byLevel.get(other)).find(Boolean);
      const model = byLevel.get(step) ?? lower ?? chatModel;
      if (model) choices.set(step, model);
    }
  }
  if (choices.size <= 1) return null;

  const lines = [...choices.entries()].map(([level, model]) => `- \`${model}\`: ${LEVEL_WORK[level]}.`);
  const ceiling = choices.get(cap) ?? chatModel;
  return [
    "Auto router: choosing models for subagents.",
    `When you start a subagent and neither the user nor the subagent's own definition names a model, choose one for the subtask through ${how.tool}:`,
    ...lines,
    `Never choose a model stronger than \`${ceiling}\`, which this chat runs on. If a model is not available, use your own model and say so.`,
  ].join("\n");
}
