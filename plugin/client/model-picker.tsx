import { Pressable, Text, View } from "react-native";
import { Modal } from "@getpaseo/plugin/client/ui";
import { modelChoices, providerProblem, type ProviderMap } from "../shared/catalog";
import { MAX_ENTRIES, type Tier } from "../shared/settings";
import { Button, Buttons, newId, type SharedProps, type Theme } from "./parts";

const pickKey = (provider: string, model: string) => `auto-router-pick-${provider}-${model || "default"}`;

/** A checklist of every provider's models; ticking adds to the end of the tier, unticking removes. */
export function ModelPicker({ open, onClose, tier, theme, providers, changeTier }: {
  open: boolean;
  onClose(): void;
  tier: Tier;
  theme: Theme;
  providers: ProviderMap | null;
  changeTier: SharedProps["changeTier"];
}) {
  // Disabled providers are left out unless this tier already uses them, so their models can be unticked.
  const all = [...(providers?.values() ?? [])];
  const groups = all.filter((provider) => provider.enabled !== false || tier.entries.some((entry) => entry.provider === provider.provider));
  const hidden = all.length - groups.length;
  const full = tier.entries.length >= MAX_ENTRIES;
  const toggle = (provider: string, model: string, ticked: boolean) =>
    changeTier(tier.id, (current) => ({
      entries: ticked
        ? current.entries.filter((entry) => !(entry.provider === provider && entry.model === model))
        : current.entries.length >= MAX_ENTRIES
          ? current.entries
          : [...current.entries, { id: newId("entry"), provider, model, thinking: "", readsImages: true, enabled: true, quotaThreshold: null }],
    }));
  return (
    <Modal title={`Models for ${tier.name}`} open={open} onOpenChange={(next) => !next && onClose()}>
      <Modal.Content>
        <View testID="auto-router-picker" style={{ gap: 18 }}>
          <Text style={{ color: theme.colors.foregroundMuted, fontSize: 13 }}>
            {`${tier.entries.length} of ${MAX_ENTRIES} chosen. New picks go to the end of the list. Lists show the models you selected in Settings → Providers, or every current model when you selected none.${hidden ? ` ${hidden} disabled provider${hidden === 1 ? " is" : "s are"} hidden; enable it in Settings → Providers to use it.` : ""}`}
          </Text>
          {groups.map((provider) => {
            const problem = providerProblem(providers, provider.provider);
            const { models } = modelChoices(provider);
            const options = [{ id: "", label: `${provider.label ?? provider.provider} default` }, ...models.map((model) => ({ id: model.id, label: model.label ?? model.id }))];
            return (
              <View key={provider.provider} style={{ gap: 4, opacity: problem ? 0.5 : 1 }}>
                <Text style={{ color: theme.colors.foreground, fontWeight: "600", fontSize: 14 }}>
                  {provider.label ?? provider.provider}
                  {problem ? <Text style={{ color: theme.colors.foregroundMuted, fontWeight: "400" }}>{` · ${problem}`}</Text> : null}
                </Text>
                {options.map((option) => {
                  const ticked = tier.entries.some((entry) => entry.provider === provider.provider && entry.model === option.id);
                  const disabled = problem !== null || (!ticked && full);
                  return (
                    <Pressable
                      key={option.id || "default"}
                      role="checkbox"
                      aria-checked={ticked}
                      aria-disabled={disabled}
                      accessibilityLabel={option.label}
                      disabled={disabled}
                      onPress={() => toggle(provider.provider, option.id, ticked)}
                      testID={pickKey(provider.provider, option.id)}
                      style={{ flexDirection: "row", alignItems: "center", gap: 10, paddingVertical: 6, opacity: disabled && !problem ? 0.5 : 1 }}
                    >
                      <View
                        style={{
                          width: 16,
                          height: 16,
                          borderRadius: 4,
                          borderWidth: 1.5,
                          borderColor: ticked ? theme.colors.accent : theme.colors.border,
                          backgroundColor: ticked ? theme.colors.accent : "transparent",
                          alignItems: "center",
                          justifyContent: "center",
                        }}
                      >
                        {ticked ? <Text style={{ color: theme.colors.accentForeground, fontSize: 11, lineHeight: 12 }}>✓</Text> : null}
                      </View>
                      <Text style={{ color: theme.colors.foreground, fontSize: 14 }}>{option.label}</Text>
                    </Pressable>
                  );
                })}
              </View>
            );
          })}
          <Buttons>
            <Button label="Done" theme={theme} onPress={onClose} testID="auto-router-picker-done" />
          </Buttons>
        </View>
      </Modal.Content>
    </Modal>
  );
}
