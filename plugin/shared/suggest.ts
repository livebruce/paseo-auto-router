/** Which of a provider's models suits each level of work, so that Auto can route before anything is set up. */
import { modelChoices, providerProblem, type ProviderInfo } from "./catalog";
import { AUTO_PROVIDER_ID, MAX_ENTRIES, type RoutingValues, type Tier } from "./settings";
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
