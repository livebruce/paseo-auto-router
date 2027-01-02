/** Which of a provider's models suits each level of work, so that Auto can route before anything is set up. */
import { modelChoices, providerProblem, type ProviderInfo } from "./catalog";
import { AUTO_PROVIDER_ID, MAX_ENTRIES, type RoutingValues, type Tier } from "./settings";
import { defaultTier, isUnconfigured } from "./routing";
import { tierLevel, type Level } from "./subagents";

/** A word of its own inside a model ID, so that "mini" does not match "gemini". */
const word = (words: string) => new RegExp(`(^|[^a-z])(${words})($|[^a-z])`, "i");
/** In order of preference. */
const NAMES: Record<Level, readonly string[]> = {
  1: ["haiku", "mini", "nano", "flash", "lite", "fast", "luna"],
  2: ["sonnet", "terra"],
  3: ["opus", "pro", "sol"],
};

/** The provider's model for a level, or "" for its default when no model's name says. */
export function modelForLevel(provider: ProviderInfo, level: Level): string {
  const { models } = modelChoices(provider);
  for (const name of NAMES[level]) {
    const found = models.find((model) => word(name).test(model.id));
    if (found) return found.id;
  }
  return "";
}

/**
 * The tiers with a model of every available provider on each, in the host's order. A tier whose
 * level of work cannot be told gets the medium one.
 */
export function suggestTiers(values: Pick<RoutingValues, "tiers" | "defaultTierId">, providers: readonly ProviderInfo[]): Tier[] {
  const listed = new Map(providers.map((provider) => [provider.provider, provider]));
  const available = providers.filter((provider) => provider.provider !== AUTO_PROVIDER_ID && providerProblem(listed, provider.provider) === null);
  return values.tiers.map((tier) => {
    const level = tierLevel(tier, values) ?? 2;
    return {
      ...tier,
      entries: available.slice(0, MAX_ENTRIES).map((provider) => ({
        id: `suggested-${tier.id}-${provider.provider}`,
        provider: provider.provider,
        model: modelForLevel(provider, level),
        thinking: "",
        readsImages: true,
        enabled: true,
        quotaThreshold: null,
      })),
    };
  });
}

/** An entry that Auto suggested and nobody saved. */
export const isSuggested = (entryId: string | undefined) => entryId?.startsWith("suggested-") === true;

/**
 * The tiers as Auto routes with them while the default tier has no model of its own: each empty tier
 * gets suggested ones, tried in the host's order, so that the first models a user adds to one tier
 * take nothing from the others. Once the default tier has models, an empty tier's chats go there.
 * Null when the saved tiers are used as they are.
 */
export function withSuggestions(values: RoutingValues, providers: readonly ProviderInfo[]): RoutingValues | null {
  const none = isUnconfigured(values);
  if (!none && defaultTier(values).entries.length) return null;
  const suggested = suggestTiers(values, providers);
  if (!suggested.some((tier) => tier.entries.length)) return null;
  return { ...values, tiers: values.tiers.map((tier, index) => (none || !tier.entries.length ? { ...suggested[index]!, pick: "order" as const } : tier)) };
}
