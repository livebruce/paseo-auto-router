import { useState } from "react";
import { Text, View } from "react-native";
import { SettingsAction, SettingsCard, SettingsInput, SettingsRow, SettingsSection, SettingsSelect, SettingsSwitch } from "@getpaseo/plugin/client/ui";
import { describeEntry, modelChoices, modelOf, providerLabel, providerProblem, quotaState, thinkingChoices, thresholdOf } from "../shared/catalog";
import { defaultTier, parseKeywords } from "../shared/routing";
import { AUTO_THINKING_FALLBACK } from "../shared/controls";
import { DEFAULT_DESCRIPTIONS, isRiskyPattern, MAX_ENTRIES, type Entry, type Tier } from "../shared/settings";
import { tierLevel } from "../shared/subagents";
import { withSuggestions } from "../shared/suggest";
import { Button, Buttons, focusSoon, move, THRESHOLDS, tierProblem, Toggle, useConfirm, type SharedProps } from "./parts";
import { ModelPicker } from "./model-picker";

const LEVEL_NAMES = { 0: "none", 1: "Simple", 2: "Medium", 3: "Complex" } as const;

export interface TierTabProps extends SharedProps {
  tier: Tier;
  index: number;
  advancedOpen: boolean;
  onToggleAdvanced(): void;
  onRemoved(): void;
}

export function TierTab(props: TierTabProps) {
  const { tier, index, values, errors, theme, providers, advancedOpen, onToggleAdvanced, change, changeTier, onRemoved } = props;
  const [picking, setPicking] = useState(false);
  const [editing, setEditing] = useState<string | null>(null);
  const { confirming: confirmRemove, press: pressRemove } = useConfirm();
  const isDefault = tier.id === values.defaultTierId;
  const id = `auto-router-tier-${index}`;
  const path = `tiers.${index}`;
  const warning = tierProblem(tier, values, providers, props.usage);
  /** The level of work the name gives, which subagent routing needs. */
  const namedLevel = tierLevel({ ...tier, level: "auto" }, values);
  const hasAdvanced = !isDefault || values.routeSubagents;
  // A setting that needs a look is not left folded away. Decided when the tab opens, so that
  // choosing a level or clearing a pattern does not fold the field away under the user.
  const [needsAdvanced] = useState(() => (!isDefault && tier.pattern !== "") || (values.routeSubagents && tier.level === "auto" && namedLevel === null));
  // A wrong pattern is never folded away.
  const wrong = errors.has(`${path}.pattern`);
  const unfolded = advancedOpen || needsAdvanced || wrong;
  const suggestions = tier.entries.length || !providers ? undefined : withSuggestions(values, [...providers.values()])?.tiers[index]?.entries;

  return (
    <>
      <SettingsSection
        title={isDefault ? `${tier.name} · default` : tier.name}
        info={isDefault ? "Chats that match no other tier come here." : "Tiers are checked top to bottom on Overview (left to right here). The first whose keywords match wins."}
        testID={id}
      >
        <SettingsCard>
          <SettingsInput
            label="Name"
            initialValue={tier.name}
            onChangeText={(name) => changeTier(tier.id, () => ({ name }), true)}
            error={errors.get(`${path}.name`)}
            testID={`${id}-name`}
          />
          {isDefault ? (
            <SettingsRow label="Keywords" hint="Catches everything else." testID={`${id}-keywords`} />
          ) : (
            <SettingsInput
              label="Keywords"
              hint="Separate with commas. Each matches as a whole word or phrase, in any case; Chinese, Japanese, Korean and Thai match anywhere in a sentence. Text in code blocks and `inline code` is ignored."
              placeholder="plan, review, architecture"
              initialValue={tier.keywords.join(", ")}
              onChangeText={(value) => changeTier(tier.id, () => ({ keywords: parseKeywords(value) }), true)}
              error={errors.get(`${path}.keywords`)}
              testID={`${id}-keywords`}
            />
          )}
          {values.classifier.mode === "model" ? (
            <SettingsInput
              label="Description"
              hint="What this tier is for. Only the classifier model reads it."
              placeholder={DEFAULT_DESCRIPTIONS[tier.id] ?? "Bug fixes in the payment service"}
              initialValue={tier.description}
              onChangeText={(description) => changeTier(tier.id, () => ({ description }), true)}
              error={errors.get(`${path}.description`)}
              testID={`${id}-description`}
            />
          ) : null}
          <SettingsSelect
            label="Choose a model"
            hint={
              tier.pick === "balance"
                ? "Each new chat goes to the quota with the most left per day until it resets. Quotas with unknown usage take turns."
                : "Each new chat goes to the first model that can start."
            }
            value={tier.pick}
            options={[
              { label: "First that can start", value: "order" },
              { label: "Balance quotas", value: "balance" },
            ]}
            onValueChange={(pick) => changeTier(tier.id, () => ({ pick }))}
            testID={`${id}-pick`}
          />
          {hasAdvanced && !needsAdvanced && !wrong ? (
            <SettingsAction
              label="Advanced"
              hint={isDefault ? "Level of work." : values.routeSubagents ? "Pattern and level of work." : "Pattern."}
              actionLabel={unfolded ? "Hide" : "Show"}
              onPress={onToggleAdvanced}
              testID={`${id}-advanced-toggle`}
            />
          ) : null}
          {!isDefault && unfolded ? (
            <SettingsInput
              label="Regular expression"
              placeholder={"\\b(plan|review)\\b"}
              initialValue={tier.pattern}
              hint={
                tier.pattern && isRiskyPattern(tier.pattern)
                  ? "This pattern repeats a repeated group, which can take very long on some messages, so Auto skips it. Simplify it, for example (ab)+ instead of (a+)+."
                  : "Runs on the daemon with a 50 ms limit per message. A pattern that takes longer counts as no match, and the chat says so."
              }
              onChangeText={(pattern) => changeTier(tier.id, () => ({ pattern }), true)}
              error={errors.get(`${path}.pattern`)}
              testID={`${id}-pattern`}
            />
          ) : null}
          {values.routeSubagents && unfolded ? (
            <SettingsSelect
              label="Level of work"
              hint="Which subagent work this tier's Codex and Muse models are offered for. Set it when the name does not say, such as Frontier."
              value={tier.level}
              options={[
                { label: `From the name (${LEVEL_NAMES[namedLevel ?? 0]})`, value: "auto" },
                { label: "Simple", value: "simple" },
                { label: "Medium", value: "medium" },
                { label: "Complex", value: "complex" },
              ]}
              onValueChange={(level) => changeTier(tier.id, () => ({ level }))}
              testID={`${id}-level`}
            />
          ) : null}
          <SettingsRow label="Tier" hint={warning ? undefined : "Order decides which tier matches first. Reorder tiers on Overview."} error={warning}>
            <Buttons>
              <Button
                label={confirmRemove ? `Remove ${tier.name} and its ${tier.entries.length} model${tier.entries.length === 1 ? "" : "s"}?` : "Remove tier"}
                tone="danger"
                theme={theme}
                disabled={isDefault || values.tiers.length === 1}
                onPress={() => {
                  const remove = () => {
                    onRemoved();
                    change((current) => ({ ...current, tiers: current.tiers.filter((candidate) => candidate.id !== tier.id) }));
                  };
                  if (tier.entries.length > 0) pressRemove(remove);
                  else remove();
                }}
                testID={`${id}-remove`}
              />
            </Buttons>
          </SettingsRow>
        </SettingsCard>
      </SettingsSection>

      <SettingsSection
        title={`Models · ${tier.entries.length} of ${MAX_ENTRIES}`}
        info={tier.pick === "balance" ? "The order is used for ties and between models on the same quota. Any of these models can get a chat, so turn off ones that are not good enough for this tier." : "Tried top to bottom. Later models are fallbacks when earlier ones cannot start, cannot read an image, or are over their usage limit."}
        testID={`${id}-models`}
      >
        <SettingsCard>
          {tier.entries.length === 0 ? (
            <SettingsRow label="No models yet" hint={suggestions?.length ? `Until you add one, chats here use suggested models: ${suggestions.map((entry) => describeEntry(entry, providers)).join(", ")}.` : isDefault ? "Add a model so chats have somewhere to go." : `Matching chats go to ${defaultTier(values).name} until you add one.`} />
          ) : null}
          {tier.entries.map((entry, entryIndex) => (
            <ModelRow
              key={entry.id}
              {...props}
              entry={entry}
              entryIndex={entryIndex}
              editing={editing === entry.id}
              onToggleEdit={() => setEditing((current) => (current === entry.id ? null : entry.id))}
            />
          ))}
          <SettingsAction
            label="Add models"
            hint={tier.entries.length >= MAX_ENTRIES ? `A tier holds up to ${MAX_ENTRIES} models.` : "Tick several at once from your enabled providers."}
            actionLabel="Add models"
            disabled={!providers}
            onPress={() => setPicking(true)}
            testID={`${id}-add-models`}
          />
        </SettingsCard>
      </SettingsSection>
      <ModelPicker open={picking} onClose={() => setPicking(false)} tier={tier} theme={theme} providers={providers} changeTier={changeTier} />
    </>
  );
}

/** Below this row width the ↑/↓ buttons move into the edit panel, so the model's name keeps its room. */
const NARROW_ROW_PX = 520;

function ModelRow({ tier, index, entry, entryIndex, values, theme, providers, usage, changeTier, changeEntry, editing, onToggleEdit, compact }: TierTabProps & {
  entry: Entry;
  entryIndex: number;
  editing: boolean;
  onToggleEdit(): void;
}) {
  const [width, setWidth] = useState(0);
  const id = `auto-router-tier-${index}-entry-${entryIndex}`;
  const provider = providers?.get(entry.provider);
  const problem = providerProblem(providers, entry.provider);
  const quota = quotaState(usage, entry, thresholdOf(entry, values.quotaThreshold), { providers });
  const { models } = modelChoices(provider);
  const modelOptions = [{ label: "Provider default", value: "" }, ...models.map((model) => ({ label: model.label ?? model.id, value: model.id }))];
  if (entry.model && !models.some((model) => model.id === entry.model)) {
    modelOptions.push({ label: `${modelOf(provider, entry.model)?.label ?? entry.model} (not in your list)`, value: entry.model });
  }
  const thinking = thinkingChoices(provider, entry.model);
  const last = tier.entries.length - 1;
  const name = describeEntry(entry, providers);
  // Phones, and rows squeezed by a narrow window, keep only the switch and Edit beside the name.
  const narrow = compact || (width > 0 && width < NARROW_ROW_PX);

  const fallbackModel = entry.model ? undefined : modelOf(provider, "");
  const title = entry.model
    ? (modelOf(provider, entry.model)?.label ?? entry.model)
    : `Provider default${fallbackModel ? ` (${fallbackModel.label ?? fallbackModel.id})` : ""}`;
  const details = [providerLabel(providers, entry.provider), entry.thinking ? `Thinking: ${thinkingLabel(thinking, entry.thinking)}` : null].filter(Boolean).join(" · ");
  const usageText = [quota.summary, quota.age].filter(Boolean).join(", ");
  const extras = [entry.readsImages ? null : "no images", entry.enabled ? null : "off"].filter(Boolean);
  const muted = theme.colors.foregroundMuted;
  /** A model that is off is greyed out, but still easy to read. */
  const strong = entry.enabled ? theme.colors.foreground : muted;
  const reorder = (by: -1 | 1) => {
    changeTier(tier.id, (current) => ({ entries: move(current.entries, entryIndex, by) }));
    const to = `auto-router-tier-${index}-entry-${entryIndex + by}`;
    focusSoon(`${to}-${by < 0 ? "up" : "down"}`, `${to}-${by < 0 ? "down" : "up"}`);
  };

  const order = (
    <>
      <Button label="↑" a11y={`Move ${name} up`} theme={theme} disabled={entryIndex === 0} onPress={() => reorder(-1)} testID={`${id}-up`} />
      <Button label="↓" a11y={`Move ${name} down`} theme={theme} disabled={entryIndex === last} onPress={() => reorder(1)} testID={`${id}-down`} />
    </>
  );

  return (
    <View onLayout={(event) => setWidth(event.nativeEvent.layout.width)}>
      <View testID={id} style={{ flexDirection: "row", alignItems: "center", gap: 12, padding: 16, minHeight: 52 }}>
        <View
          accessibilityLabel={entryIndex === 0 ? "Main model" : `Fallback ${entryIndex}`}
          style={{ width: 24, height: 24, borderRadius: 12, borderWidth: 1, borderColor: theme.colors.border, alignItems: "center", justifyContent: "center" }}
        >
          <Text style={{ color: muted, fontSize: 12, fontWeight: "600" }}>{entryIndex + 1}</Text>
        </View>
        <View style={{ flex: 1, minWidth: 0, gap: 2 }}>
          <Text numberOfLines={2} style={{ color: strong, fontSize: 14, fontWeight: "500" }}>{title}</Text>
          <Text numberOfLines={2} style={{ color: muted, fontSize: 12 }}>
            {entryIndex === 0 ? <Text style={{ color: strong, fontWeight: "600" }}>Main · </Text> : null}
            {details}
          </Text>
          {problem ? (
            <Text style={{ color: theme.colors.statusDanger, fontSize: 12 }}>{`${providerLabel(providers, entry.provider)}: ${problem}. Auto will skip this model.`}</Text>
          ) : (
            <Text style={{ color: muted, fontSize: 12 }}>
              {usageText}
              {quota.level === "over" ? <Text style={{ color: theme.colors.statusWarning, fontWeight: "600" }}> · over the limit</Text> : null}
              {extras.length ? ` · ${extras.join(" · ")}` : ""}
            </Text>
          )}
        </View>
        <View style={{ flexDirection: "row", alignItems: "center", gap: 6, flexShrink: 0 }}>
          <Toggle
            value={entry.enabled}
            onValueChange={(enabled) => changeEntry(tier.id, entry.id, { enabled })}
            label={`Use ${name}`}
            theme={theme}
            testID={`${id}-enabled`}
          />
          <Button label={editing ? "Done" : "Edit"} a11y={editing ? `Done editing ${name}` : `Edit ${name}`} theme={theme} onPress={onToggleEdit} testID={`${id}-edit`} />
          {narrow ? null : order}
        </View>
      </View>
      {editing ? (
        <View style={{ marginLeft: narrow ? 0 : 52, borderTopWidth: 1, borderColor: theme.colors.border }}>
          {narrow ? (
            <SettingsRow label="Order" hint={entryIndex === 0 ? "Main model" : `Fallback ${entryIndex}`}>
              <Buttons>{order}</Buttons>
            </SettingsRow>
          ) : null}
          <SettingsSelect
            label="Model"
            value={entry.model}
            options={modelOptions}
            onValueChange={(value) => changeEntry(tier.id, entry.id, { model: value, thinking: "" })}
            testID={`${id}-model`}
          />
          {thinking.length > 0 ? (
            <SettingsSelect
              label="Thinking"
              hint="Default uses Medium, or the nearest lower level this model has. A chat's own Thinking control overrides it."
              value={entry.thinking}
              options={[{ label: `Default (${thinkingLabel(thinking, AUTO_THINKING_FALLBACK)})`, value: "" }, ...thinking.map((option) => ({ label: option.label ?? option.id, value: option.id }))]}
              onValueChange={(value) => changeEntry(tier.id, entry.id, { thinking: value })}
              testID={`${id}-thinking`}
            />
          ) : null}
          <SettingsSwitch
            label="Can read images"
            hint={entry.readsImages ? undefined : "Skipped for messages with images."}
            value={entry.readsImages}
            onValueChange={(readsImages) => changeEntry(tier.id, entry.id, { readsImages })}
            testID={`${id}-images`}
          />
          <SettingsSelect
            label="Skip when usage is above"
            value={entry.quotaThreshold === null ? "" : String(entry.quotaThreshold)}
            options={[
              { label: `Routing setting (${values.quotaThreshold === 100 ? "never skip" : `${values.quotaThreshold}%`})`, value: "" },
              ...THRESHOLDS.map((value) => ({ label: value === 100 ? "Never skip" : `${value}%`, value: String(value) })),
            ]}
            onValueChange={(value) => changeEntry(tier.id, entry.id, { quotaThreshold: value === "" ? null : Number(value) })}
            testID={`${id}-quota`}
          />
          <SettingsRow label="Remove from this tier" hint="Other tiers keep their own copy of this model.">
            <Buttons>
              <Button
                label="Remove"
                a11y={`Remove ${name}`}
                tone="danger"
                theme={theme}
                onPress={() => {
                  changeTier(tier.id, (current) => ({ entries: current.entries.filter((candidate) => candidate.id !== entry.id) }));
                  focusSoon(`${id}-edit`, `auto-router-tier-${index}-entry-${entryIndex - 1}-edit`, `auto-router-tier-${index}-add-models`);
                }}
                testID={`${id}-remove`}
              />
            </Buttons>
          </SettingsRow>
        </View>
      ) : null}
    </View>
  );
}

/** The model's name for a thinking level, e.g. "Medium". */
function thinkingLabel(options: ReadonlyArray<{ id: string; label?: string }>, id: string): string {
  return options.find((option) => option.id === id)?.label ?? id.charAt(0).toUpperCase() + id.slice(1);
}
