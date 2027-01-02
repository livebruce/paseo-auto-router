import { useEffect, useMemo, useState } from "react";
import { Text, TextInput, View } from "react-native";
import { useRpc } from "@getpaseo/plugin/client";
import { SettingsAction, SettingsCard, SettingsRow, SettingsSection, SettingsSwitch } from "@getpaseo/plugin/client/ui";
import { type Arrival } from "../shared/activity";
import { type ProviderMap, type UsageMap } from "../shared/catalog";
import { withSuggestions } from "../shared/suggest";
import { defaultTier, isUnconfigured, isUndecided, matchTier, planMatched, type RoutePlan, type TierChoice as FullChoice } from "../shared/routing";
import { matchRoute, tryClassifier } from "../shared/rpc";
import { type RoutingValues } from "../shared/settings";
import { type Theme } from "./parts";

/** The daemon answers without `by`, which only the log needs. */
type TierChoice = Omit<FullChoice, "by">;

function describePlan(plan: RoutePlan): string[] {
  if (plan.error) return [plan.error];
  const [first, ...rest] = plan.candidates;
  if (!first) return ["No model can take this message. Add a model to a tier."];
  const lines = [[first.tierName ?? plan.tier?.name ?? "Auto", first.label, plan.reason, first.why].filter(Boolean).join(" · ")];
  if (first.quota && first.quota.level !== "unknown") lines.push(`Usage: ${first.quota.summary}`);
  if (rest.length) lines.push(`Then: ${rest.map((candidate) => candidate.label).join(", ")}`);
  lines.push(...plan.notes);
  if (plan.skipped.length) lines.push(`Skipped: ${plan.skipped.map((item) => `${item.label} (${item.reason})`).join(", ")}`);
  return lines;
}

/** How long the preview waits after typing before asking the daemon to check patterns. */
const MATCH_DELAY_MS = 250;

/**
 * The tier for a message. Keywords match here at once. Patterns run only on the daemon, which can
 * stop a slow one, so when a tier's pattern could decide, the daemon is asked. Null while it answers.
 */
function useTierChoice(values: RoutingValues, message: string): { choice: TierChoice | null; error: string | null } {
  const match = useRpc(matchRoute);
  const local = useMemo(() => (message.trim() ? matchTier(values, message) : null), [values, message]);
  const needsDaemon = Boolean(local && local.unchecked.length > 0);
  const key = needsDaemon ? JSON.stringify([message, values.tiers, values.defaultTierId]) : "";
  const [remote, setRemote] = useState<{ key: string; choice: TierChoice | null; error: string | null } | null>(null);
  useEffect(() => {
    if (!key) return;
    let live = true;
    const timer = setTimeout(() => {
      match({ text: message, values })
        .then((answer) => {
          if (!live) return;
          const byId = (id: string) => values.tiers.find((tier) => tier.id === id);
          const choice: TierChoice = {
            tier: byId(answer.tierId) ?? defaultTier(values),
            reason: answer.reason,
            alsoMatched: answer.alsoMatched.flatMap((id) => byId(id) ?? []),
            slow: answer.slow.flatMap((id) => byId(id) ?? []),
            unchecked: [],
          };
          setRemote({ key, choice, error: null });
        })
        .catch((error: unknown) => live && setRemote({ key, choice: null, error: error instanceof Error ? error.message : String(error) }));
    }, MATCH_DELAY_MS);
    return () => {
      live = false;
      clearTimeout(timer);
    };
    // `key` covers the message and every value the match reads.
  }, [key]);
  if (!local || !needsDaemon) return { choice: local, error: null };
  if (remote?.key !== key) return { choice: null, error: null };
  return remote.error ? { choice: { ...local, unchecked: [] }, error: remote.error } : { choice: remote.choice, error: null };
}

interface Recent {
  /** Which quotas recent chats went to, which decides turns in tiers that balance quotas. */
  arrivals: readonly Arrival[];
  /** How fast quotas' short windows fill. */
  paces: ReadonlyArray<{ quota: string; window: string; perHour: number }>;
  /** Providers that had an outage lately, which go last. */
  troubled: readonly string[];
  /** Quotas that just refused a message. */
  spent: readonly string[];
}

/** What the daemon knows of the last while. Read once, when first needed. */
function useRecent(values: RoutingValues, needed: boolean): Recent {
  const match = useRpc(matchRoute);
  const [recent, setRecent] = useState<Recent>({ arrivals: [], paces: [], troubled: [], spent: [] });
  useEffect(() => {
    if (!needed) return;
    let live = true;
    // Without it the preview goes by usage alone.
    match({ text: "arrivals", values }).then((answer) => live && setRecent(answer), () => undefined);
    return () => {
      live = false;
    };
  }, [needed]);
  return recent;
}

/** What is typed in Try it. The screen keeps it while another tab is open. */
export interface Draft {
  message: string;
  hasImages: boolean;
}

export function Preview({ values: saved, providers, usage, theme, draft, onDraft }: { draft: Draft; onDraft(draft: Draft): void; values: RoutingValues; providers: ProviderMap | null; usage: UsageMap | null; theme: Theme }) {
  // Without models of its own, a tier shows what Auto does then: the suggested ones, in the host's order.
  const values = useMemo(
    () => (providers ? withSuggestions(saved, [...providers.values()]) : null) ?? saved,
    [saved, providers],
  );
  const { message, hasImages } = draft;
  const ask = useRpc(tryClassifier);
  const [asked, setAsked] = useState<{ text: string; line: string } | null>(null);
  const [asking, setAsking] = useState(false);
  const classifierOn = values.classifier.mode === "model";
  const { choice, error: matchError } = useTierChoice(values, message);
  const undecided = choice !== null && isUndecided(choice);
  const { arrivals, paces, troubled, spent } = useRecent(values, message.trim() !== "");
  const lines = useMemo(() => {
    if (!message.trim()) return ["Type a message to see where Auto would send it."];
    if (isUnconfigured(values)) return ["Auto has no models yet, so it would use the first available provider."];
    if (!choice) return ["Checking patterns…"];
    const plan = describePlan(planMatched(values, choice, {
      hasImages, providers, usage, troubled, spent,
      sentSince: (quota, at) => arrivals.filter((item) => item.quota === quota && item.at >= at).length,
      perHour: (quota, window) => paces.find((item) => item.quota === quota && item.window === window)?.perHour,
    }));
    if (matchError) plan.push(`Patterns were not checked: ${matchError}`);
    if (classifierOn && undecided) {
      const why = choice.alsoMatched.length ? "Several tiers matched" : "No keywords matched";
      plan.push(`${why}, so the classifier model decides this one. Press Ask to try it.`);
    }
    return plan;
  }, [message, hasImages, values, providers, usage, classifierOn, undecided, choice, matchError, arrivals, paces, troubled, spent]);
  const runAsk = async () => {
    setAsking(true);
    const text = message.trim();
    try {
      const verdict = await ask({ text, values });
      setAsked({ text, line: verdict.tier ? `${verdict.tier} · ${verdict.reason}` : verdict.reason.replace(/^classifier /, "The classifier ") });
    } catch (error) {
      setAsked({ text, line: `Could not ask the classifier: ${error instanceof Error ? error.message : String(error)}` });
    } finally {
      setAsking(false);
    }
  };
  return (
    <SettingsSection title="Try it" info="Uses the same rules as new chats, with current provider status and usage.">
      <SettingsCard>
        <View style={{ paddingHorizontal: 16, paddingVertical: 12, gap: 6 }}>
          <Text style={{ color: theme.colors.foreground, fontSize: 14 }}>Message</Text>
          <TextInput
            multiline
            accessibilityLabel="Message to try"
            placeholder="Review the payment flow"
            placeholderTextColor={theme.colors.foregroundMuted}
            defaultValue={message}
            onChangeText={(text) => onDraft({ ...draft, message: text })}
            testID="auto-router-preview-input"
            style={{
              minHeight: 64,
              color: theme.colors.foreground,
              borderWidth: 1,
              borderColor: theme.colors.foregroundMuted,
              borderRadius: 6,
              padding: 8,
              fontSize: 14,
              textAlignVertical: "top",
            }}
          />
        </View>
        <SettingsSwitch label="With an image" value={hasImages} onValueChange={(on) => onDraft({ ...draft, hasImages: on })} testID="auto-router-preview-images" />
        <SettingsRow label="Auto would use" testID="auto-router-preview-result">
          <View style={{ gap: 2 }}>
            {lines.map((line, lineIndex) => (
              <Text key={lineIndex} style={{ color: lineIndex === 0 ? theme.colors.foreground : theme.colors.foregroundMuted, fontSize: 13 }}>
                {line}
              </Text>
            ))}
          </View>
        </SettingsRow>
        {classifierOn ? (
          <SettingsAction
            label="Ask the classifier"
            hint={
              asked && asked.text === message.trim()
                ? asked.line
                : "Runs one real call with your chosen model, using a little of its quota, and shows how long it took."
            }
            actionLabel={asking ? "Asking…" : "Ask"}
            disabled={asking || !message.trim()}
            onPress={() => void runAsk()}
            testID="auto-router-classifier-ask"
          />
        ) : null}
      </SettingsCard>
    </SettingsSection>
  );
}
