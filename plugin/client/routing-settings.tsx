import { useCallback, useEffect, useMemo, useRef, useState, type ReactNode } from "react";
import { Pressable, Text, View } from "react-native";
import { usePaseo, useSettings, type PluginSurfaceProps, type SettingsState } from "@getpaseo/plugin/client";
import {
  SettingsAction,
  SettingsCard,
  SettingsInput,
  SettingsRow,
  SettingsSection,
  SettingsSelect,
  SettingsSwitch,
} from "@getpaseo/plugin/client/ui";
import {
  modelChoices,
  modelOf,
  providerChoices,
  providerLabel,
  providerMap,
  providerProblem,
  quotaState,
  thinkingChoices,
  thresholdOf,
  usageMap,
  type ProviderInfo,
  type ProviderMap,
  type UsageInfo,
  type UsageMap,
} from "../shared/catalog";
import { defaultTier, isUnconfigured, parseKeywords, planRoute, type RoutePlan } from "../shared/routing";
import {
  MAX_ENTRIES,
  MAX_TIERS,
  routingSettings,
  RoutingValuesSchema,
  type Entry,
  type RoutingValues,
  type Tier,
} from "../shared/settings";

type Ready = Extract<SettingsState<typeof routingSettings.schema>, { status: "ready" }>;
type Theme = PluginSurfaceProps["theme"];
/** Text fields save after a pause in typing; the SDK's input has no blur event to save on. */
const TEXT_SAVE_DELAY_MS = 700;
const THRESHOLDS = [50, 60, 70, 75, 80, 85, 90, 95, 99, 100];

const newId = (prefix: string) => `${prefix}-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 7)}`;

function move<T>(items: readonly T[], index: number, by: -1 | 1): T[] {
  const next = [...items];
  const target = index + by;
  if (target < 0 || target >= next.length) return next;
  [next[index], next[target]] = [next[target]!, next[index]!];
  return next;
}

/** Validation messages keyed by path, such as `tiers.1.name`. */
function errorsOf(values: RoutingValues): Map<string, string> {
  const parsed = RoutingValuesSchema.safeParse(values);
  const errors = new Map<string, string>();
  if (!parsed.success) {
    for (const issue of parsed.error.issues) {
      const key = issue.path.join(".");
      if (!errors.has(key)) errors.set(key, issue.message);
    }
  }
  return errors;
}

/** The host's providers and usage, kept current while the screen is open. */
function useCatalog() {
  const paseo = usePaseo();
  const [providers, setProviders] = useState<ProviderMap | null>(null);
  const [usage, setUsage] = useState<UsageMap | null>(null);
  const [loadError, setLoadError] = useState<string | null>(null);
  useEffect(() => {
    let live = true;
    const load = () =>
      paseo.providers
        .snapshot()
        .then((snapshot) => {
          if (!live) return;
          setProviders(providerMap(snapshot.entries as unknown as ProviderInfo[]));
          setLoadError(null);
        })
        .catch((error: unknown) => live && setLoadError(error instanceof Error ? error.message : String(error)));
    void load();
    const unsubscribe = paseo.providers.subscribe(() => void load());
    const readUsage = () =>
      paseo.providers
        .listUsage()
        .then((result) => live && setUsage(usageMap(result.providers as unknown as UsageInfo[])))
        .catch(() => live && setUsage(null));
    void readUsage();
    const timer = setInterval(readUsage, 60_000);
    return () => {
      live = false;
      unsubscribe();
      clearInterval(timer);
    };
  }, [paseo]);
  return { providers, usage, loadError };
}

/** A small text button for rows that need more than one action. */
function Button({ label, onPress, disabled, theme, testID, tone }: {
  label: string;
  onPress(): void;
  disabled?: boolean;
  theme: Theme;
  testID?: string;
  tone?: "danger";
}) {
  return (
    <Pressable
      accessibilityRole="button"
      accessibilityLabel={label}
      disabled={disabled}
      onPress={onPress}
      testID={testID}
      style={{
        paddingHorizontal: 10,
        paddingVertical: 5,
        borderRadius: 6,
        borderWidth: 1,
        borderColor: theme.colors.border,
        opacity: disabled ? 0.4 : 1,
      }}
    >
      <Text style={{ color: tone === "danger" ? theme.colors.statusDanger : theme.colors.foreground, fontSize: 13 }}>{label}</Text>
    </Pressable>
  );
}

function Buttons({ children }: { children: ReactNode }) {
  return <View style={{ flexDirection: "row", gap: 6, flexWrap: "wrap", justifyContent: "flex-end" }}>{children}</View>;
}

interface EditorProps {
  settings: Ready;
  theme: Theme;
  providers: ProviderMap | null;
  usage: UsageMap | null;
  catalogError: string | null;
}

function RoutingEditor({ settings, theme, providers, usage, catalogError }: EditorProps) {
  const [values, setValues] = useState(settings.values);
  // Bumped to remount uncontrolled text inputs when values change from outside them.
  const [generation, setGeneration] = useState(0);
  const [pending, setPending] = useState(false);
  const [showAdvanced, setShowAdvanced] = useState(false);
  const [openPatterns, setOpenPatterns] = useState<ReadonlySet<string>>(new Set());
  const [confirmReset, setConfirmReset] = useState(false);
  const latest = useRef(values);
  /** What this screen last saved, so its own save is not mistaken for another client's. */
  const lastSaved = useRef(JSON.stringify(settings.values));
  const timer = useRef<ReturnType<typeof setTimeout> | undefined>(undefined);
  const errors = useMemo(() => errorsOf(values), [values]);
  const muted = useMemo(() => ({ color: theme.colors.foregroundMuted, fontSize: 13 }), [theme]);

  // Saves run one at a time; a change made during a save is saved against the next revision.
  useEffect(() => {
    if (!pending || settings.saving || timer.current) return;
    const next = latest.current;
    if (errorsOf(next).size > 0) {
      setPending(false);
      return;
    }
    setPending(false);
    const parsed = RoutingValuesSchema.parse(next);
    lastSaved.current = JSON.stringify(parsed);
    void settings.save(parsed, settings.revision);
  }, [pending, settings, settings.saving, settings.revision]);

  // A new revision that is not this screen's own save came from another client. It replaces what
  // is shown unless a change here is still waiting, which then saves over it.
  const seenRevision = useRef(settings.revision);
  useEffect(() => {
    if (settings.revision === seenRevision.current) return;
    seenRevision.current = settings.revision;
    const stored = JSON.stringify(settings.values);
    if (stored === lastSaved.current || pending || timer.current) return;
    lastSaved.current = stored;
    latest.current = settings.values;
    setValues(settings.values);
    setGeneration((value) => value + 1);
  }, [settings.revision, settings.values, pending]);

  useEffect(() => () => clearTimeout(timer.current), []);

  const change = useCallback((update: (current: RoutingValues) => RoutingValues, typed = false) => {
    const next = update(latest.current);
    latest.current = next;
    setValues(next);
    clearTimeout(timer.current);
    timer.current = undefined;
    if (typed) {
      timer.current = setTimeout(() => {
        timer.current = undefined;
        setPending(true);
      }, TEXT_SAVE_DELAY_MS);
    } else {
      setPending(true);
    }
  }, []);

  const changeTier = useCallback(
    (tierId: string, patch: (tier: Tier) => Partial<Tier>, typed = false) =>
      change((current) => ({ ...current, tiers: current.tiers.map((tier) => (tier.id === tierId ? { ...tier, ...patch(tier) } : tier)) }), typed),
    [change],
  );
  const changeEntry = useCallback(
    (tierId: string, entryId: string, patch: Partial<Entry>) =>
      changeTier(tierId, (tier) => ({ entries: tier.entries.map((entry) => (entry.id === entryId ? { ...entry, ...patch } : entry)) })),
    [changeTier],
  );

  /** A new entry on the first ready provider, else the first that may work. */
  const firstChoice = useCallback((readyOnly = false): Entry | null => {
    const choices = providers ? providerChoices(providers) : [];
    const provider = choices.find((choice) => choice.status === "ready") ?? (readyOnly ? undefined : choices[0]);
    if (!provider) return null;
    return { id: newId("entry"), provider: provider.provider, model: "", thinking: "", readsImages: true, enabled: true, quotaThreshold: null };
  }, [providers]);

  // A fresh install starts with every chat on the default tier, using the first available provider.
  const prefilled = useRef(false);
  useEffect(() => {
    if (prefilled.current || !providers || values.setupBannerDismissed) return;
    if (values.tiers.some((tier) => tier.entries.length > 0)) return;
    // Providers report `loading` until probed; wait for one that is known to work.
    const entry = firstChoice(true);
    if (!entry) return;
    prefilled.current = true;
    changeTier(values.defaultTierId, () => ({ entries: [entry] }));
  }, [providers, values, firstChoice, changeTier]);

  const resetAll = useCallback(async () => {
    setConfirmReset(false);
    clearTimeout(timer.current);
    timer.current = undefined;
    if (await settings.reset()) setGeneration((value) => value + 1);
  }, [settings]);
  useEffect(() => {
    if (!confirmReset) return;
    const done = setTimeout(() => setConfirmReset(false), 6000);
    return () => clearTimeout(done);
  }, [confirmReset]);

  const fallbackTier = defaultTier(values);
  const otherTiersEmpty = values.tiers.every((tier) => tier.id === fallbackTier.id || tier.entries.length === 0);
  const others = values.tiers.filter((tier) => tier.id !== fallbackTier.id).map((tier) => tier.name);
  const otherTierNames = others.length > 1 ? `${others.slice(0, -1).join(", ")} and ${others.at(-1)}` : (others[0] ?? "more tiers");
  const showBanner = !values.setupBannerDismissed && fallbackTier.entries.length > 0 && otherTiersEmpty;
  const status =
    errors.size > 0
      ? "Fix the highlighted fields to save"
      : settings.saving || pending || timer.current
        ? "Saving…"
        : "Saved. Changes apply to new chats.";

  return (
    <View key={generation} style={{ gap: 24 }} testID="auto-router-settings">
      {showBanner ? (
        <SettingsSection title="Getting started" testID="auto-router-banner">
          <SettingsCard>
            <SettingsAction
              label={`Auto put every chat on ${fallbackTier.name}.`}
              hint={`Add models to ${otherTierNames} to route by task.`}
              actionLabel="Dismiss"
              onPress={() => change((current) => ({ ...current, setupBannerDismissed: true }))}
              testID="auto-router-banner-dismiss"
            />
          </SettingsCard>
        </SettingsSection>
      ) : null}

      <SettingsSection
        title="Routing"
        info="Auto reads a chat's first message, picks the first tier whose keywords match, and starts that tier's main model. The chat stays on that model; use /reroute to move it."
      >
        <SettingsCard>
          <SettingsRow label="Status" error={settings.saveError} testID="auto-router-status">
            <Text style={errors.size > 0 ? { color: theme.colors.statusDanger } : muted}>{status}</Text>
          </SettingsRow>
          <SettingsSelect
            label="Chats that match no keywords go to"
            value={values.defaultTierId}
            options={values.tiers.map((tier) => ({ label: tier.name, value: tier.id }))}
            onValueChange={(defaultTierId) => change((current) => ({ ...current, defaultTierId }))}
            error={errors.get("defaultTierId")}
            testID="auto-router-default-tier"
          />
          <SettingsSelect
            label="Skip a model when its usage is above"
            hint="Uses the usage windows in Settings → Usage. A model whose usage is unknown is never skipped."
            value={String(values.quotaThreshold)}
            options={THRESHOLDS.map((value) => ({ label: value === 100 ? "Never skip" : `${value}%`, value: String(value) }))}
            onValueChange={(value) => change((current) => ({ ...current, quotaThreshold: Number(value) }))}
            testID="auto-router-quota"
          />
          {catalogError ? <SettingsRow label="Providers" error={`Could not load providers: ${catalogError}`} /> : null}
        </SettingsCard>
      </SettingsSection>

      {values.tiers.map((tier, tierIndex) => (
        <TierSection
          key={tier.id}
          tier={tier}
          index={tierIndex}
          values={values}
          errors={errors}
          theme={theme}
          providers={providers}
          usage={usage}
          patternOpen={openPatterns.has(tier.id) || tier.pattern !== ""}
          onTogglePattern={() =>
            setOpenPatterns((current) => {
              const next = new Set(current);
              if (next.has(tier.id)) next.delete(tier.id);
              else next.add(tier.id);
              return next;
            })
          }
          change={change}
          changeTier={changeTier}
          changeEntry={changeEntry}
          firstChoice={firstChoice}
        />
      ))}

      <SettingsSection title="Tiers">
        <SettingsCard>
          <SettingsAction
            label="Add a tier"
            hint={values.tiers.length >= MAX_TIERS ? `Auto supports up to ${MAX_TIERS} tiers.` : "New tiers are checked after the existing ones."}
            actionLabel="Add tier"
            disabled={values.tiers.length >= MAX_TIERS}
            onPress={() =>
              change((current) => {
                const taken = new Set(current.tiers.map((tier) => tier.name.toLowerCase()));
                let number = current.tiers.length + 1;
                while (taken.has(`tier ${number}`)) number += 1;
                return { ...current, tiers: [...current.tiers, { id: newId("tier"), name: `Tier ${number}`, keywords: [], pattern: "", entries: [] }] };
              })
            }
            testID="auto-router-add-tier"
          />
        </SettingsCard>
      </SettingsSection>

      <Preview values={values} providers={providers} usage={usage} theme={theme} />

      <SettingsSection title="Advanced">
        <SettingsCard>
          <SettingsAction
            label="Handoff size and reset"
            actionLabel={showAdvanced ? "Hide" : "Show"}
            onPress={() => setShowAdvanced((value) => !value)}
            testID="auto-router-advanced"
          />
          {showAdvanced ? (
            <>
              <SettingsInput
                label="Handoff size"
                hint="Characters of chat history a replacement model receives (2,000–100,000)."
                initialValue={String(values.handoffBudgetChars)}
                onChangeText={(value) => change((current) => ({ ...current, handoffBudgetChars: Number(value.replace(/[^0-9]/g, "")) }), true)}
                error={errors.get("handoffBudgetChars") ? "Enter a number from 2,000 to 100,000" : null}
                testID="auto-router-handoff-budget"
              />
              <SettingsAction
                label={confirmReset ? "Reset every tier and setting?" : "Reset to defaults"}
                hint={confirmReset ? "This removes all your tiers and models. Press again to confirm." : "Restores Simple, Medium and Complex with no models."}
                actionLabel={confirmReset ? "Confirm reset" : "Reset"}
                onPress={() => (confirmReset ? void resetAll() : setConfirmReset(true))}
                testID="auto-router-reset"
              />
            </>
          ) : null}
        </SettingsCard>
      </SettingsSection>
    </View>
  );
}

interface TierSectionProps {
  tier: Tier;
  index: number;
  values: RoutingValues;
  errors: Map<string, string>;
  theme: Theme;
  providers: ProviderMap | null;
  usage: UsageMap | null;
  patternOpen: boolean;
  onTogglePattern(): void;
  change(update: (current: RoutingValues) => RoutingValues, typed?: boolean): void;
  changeTier(tierId: string, patch: (tier: Tier) => Partial<Tier>, typed?: boolean): void;
  changeEntry(tierId: string, entryId: string, patch: Partial<Entry>): void;
  firstChoice(readyOnly?: boolean): Entry | null;
}

function TierSection(props: TierSectionProps) {
  const { tier, index, values, errors, theme, providers, patternOpen, onTogglePattern, change, changeTier, firstChoice } = props;
  const isDefault = tier.id === values.defaultTierId;
  const id = `auto-router-tier-${index}`;
  const path = `tiers.${index}`;
  const startable = tier.entries.filter((entry) => entry.enabled && providerProblem(providers, entry.provider) === null);
  const blocked = tier.entries.length > 0 && startable.length === 0;
  const tierWarning =
    blocked
      ? "None of this tier's models can start, so its chats will fail. Turn one on or pick an available provider."
      : !isDefault && tier.entries.length === 0
        ? `No models yet. Matching chats go to ${defaultTier(values).name}.`
        : null;

  return (
    <SettingsSection
      title={isDefault ? `${tier.name} · default` : tier.name}
      info={isDefault ? "Chats that match no other tier come here." : "Checked in the order shown. The first tier whose keywords match wins."}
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
            hint="Separate with commas. Each matches as a whole word or phrase, in any case."
            placeholder="plan, review, architecture"
            initialValue={tier.keywords.join(", ")}
            onChangeText={(value) => changeTier(tier.id, () => ({ keywords: parseKeywords(value) }), true)}
            error={errors.get(`${path}.keywords`)}
            testID={`${id}-keywords`}
          />
        )}
        {!isDefault ? (
          <SettingsAction
            label="Pattern"
            hint="Advanced: a case-insensitive regular expression, checked after the keywords."
            actionLabel={patternOpen ? "Hide" : "Show"}
            onPress={onTogglePattern}
            testID={`${id}-pattern-toggle`}
          />
        ) : null}
        {!isDefault && patternOpen ? (
          <SettingsInput
            label="Regular expression"
            placeholder={"\\b(plan|review)\\b"}
            initialValue={tier.pattern}
            onChangeText={(pattern) => changeTier(tier.id, () => ({ pattern }), true)}
            error={errors.get(`${path}.pattern`)}
            testID={`${id}-pattern`}
          />
        ) : null}
        <SettingsRow label="Tier" hint={blocked ? undefined : (tierWarning ?? undefined)} error={blocked ? tierWarning : null}>
          <Buttons>
            <Button
              label="Move up"
              theme={theme}
              disabled={index === 0}
              onPress={() => change((current) => ({ ...current, tiers: move(current.tiers, index, -1) }))}
              testID={`${id}-up`}
            />
            <Button
              label="Move down"
              theme={theme}
              disabled={index === values.tiers.length - 1}
              onPress={() => change((current) => ({ ...current, tiers: move(current.tiers, index, 1) }))}
              testID={`${id}-down`}
            />
            <Button
              label="Remove tier"
              tone="danger"
              theme={theme}
              disabled={isDefault || values.tiers.length === 1}
              onPress={() => change((current) => ({ ...current, tiers: current.tiers.filter((candidate) => candidate.id !== tier.id) }))}
              testID={`${id}-remove`}
            />
          </Buttons>
        </SettingsRow>
      </SettingsCard>

      {tier.entries.map((entry, entryIndex) => (
        <EntryCard key={entry.id} {...props} entry={entry} entryIndex={entryIndex} />
      ))}

      <SettingsCard>
        <SettingsAction
          label={tier.entries.length === 0 ? "Add the model this tier uses" : "Add a fallback"}
          hint={
            tier.entries.length >= MAX_ENTRIES
              ? `A tier holds up to ${MAX_ENTRIES} models.`
              : tier.entries.length === 0
                ? undefined
                : "Tried in order when the models above cannot start or are over their usage limit."
          }
          actionLabel={tier.entries.length === 0 ? "Add model" : "Add fallback"}
          disabled={tier.entries.length >= MAX_ENTRIES || !providers}
          onPress={() => {
            const entry = firstChoice();
            if (entry) changeTier(tier.id, (current) => ({ entries: [...current.entries, entry] }));
          }}
          testID={`${id}-add-entry`}
        />
      </SettingsCard>
    </SettingsSection>
  );
}

function EntryCard({ tier, index, entry, entryIndex, values, theme, providers, usage, changeTier, changeEntry }: TierSectionProps & { entry: Entry; entryIndex: number }) {
  const id = `auto-router-tier-${index}-entry-${entryIndex}`;
  const provider = providers?.get(entry.provider);
  const problem = providerProblem(providers, entry.provider);
  const choices = providers ? providerChoices(providers) : [];
  const providerOptions = choices.map((choice) => ({ label: choice.label ?? choice.provider, value: choice.provider }));
  if (!choices.some((choice) => choice.provider === entry.provider)) {
    providerOptions.unshift({ label: `${providerLabel(providers, entry.provider)} (${problem ?? "unavailable"})`, value: entry.provider });
  }
  const { models, fromShown } = modelChoices(provider);
  const modelOptions = [
    { label: "Provider default", value: "" },
    ...models.map((model) => ({ label: model.label ?? model.id, value: model.id })),
  ];
  if (entry.model && !models.some((model) => model.id === entry.model)) {
    const known = modelOf(provider, entry.model);
    modelOptions.push({ label: `${known?.label ?? entry.model} (not in your list)`, value: entry.model });
  }
  const thinking = thinkingChoices(provider, entry.model);
  const quota = quotaState(usage, entry.provider, thresholdOf(entry, values.quotaThreshold));
  const usageText = [quota.summary, quota.age].filter(Boolean).join(", ");
  const last = tier.entries.length - 1;

  return (
    <SettingsCard testID={id}>
      <SettingsRow
        label={entryIndex === 0 ? "Main" : `Fallback ${entryIndex}`}
        hint={entry.enabled ? undefined : "Turned off. Auto skips this model."}
        error={problem ? `${providerLabel(providers, entry.provider)}: ${problem}. Auto will skip this model.` : null}
      >
        <Buttons>
          <Button
            label="↑"
            theme={theme}
            disabled={entryIndex === 0}
            onPress={() => changeTier(tier.id, (current) => ({ entries: move(current.entries, entryIndex, -1) }))}
            testID={`${id}-up`}
          />
          <Button
            label="↓"
            theme={theme}
            disabled={entryIndex === last}
            onPress={() => changeTier(tier.id, (current) => ({ entries: move(current.entries, entryIndex, 1) }))}
            testID={`${id}-down`}
          />
          <Button
            label="Remove"
            tone="danger"
            theme={theme}
            onPress={() => changeTier(tier.id, (current) => ({ entries: current.entries.filter((candidate) => candidate.id !== entry.id) }))}
            testID={`${id}-remove`}
          />
        </Buttons>
      </SettingsRow>
      <SettingsSelect
        label="Provider"
        value={entry.provider}
        options={providerOptions}
        onValueChange={(value) => changeEntry(tier.id, entry.id, { provider: value, model: "", thinking: "" })}
        testID={`${id}-provider`}
      />
      <SettingsSelect
        label="Model"
        hint={fromShown ? "Showing the models you selected in Settings → Providers." : provider?.status === "loading" && models.length === 0 ? "Models are still loading." : undefined}
        value={entry.model}
        options={modelOptions}
        onValueChange={(value) => changeEntry(tier.id, entry.id, { model: value, thinking: "" })}
        testID={`${id}-model`}
      />
      {thinking.length > 0 ? (
        <SettingsSelect
          label="Thinking"
          value={entry.thinking}
          options={[{ label: "Model default", value: "" }, ...thinking.map((option) => ({ label: option.label ?? option.id, value: option.id }))]}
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
      <SettingsSwitch
        label="Use this model"
        value={entry.enabled}
        onValueChange={(enabled) => changeEntry(tier.id, entry.id, { enabled })}
        testID={`${id}-enabled`}
      />
      <SettingsRow label="Usage" testID={`${id}-usage`}>
        <Text style={{ color: quota.level === "over" ? theme.colors.statusWarning : theme.colors.foregroundMuted, fontSize: 13 }}>
          {quota.level === "over" ? `${usageText}. Over the limit, so Auto tries the next model.` : usageText}
        </Text>
      </SettingsRow>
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
    </SettingsCard>
  );
}

function describePlan(plan: RoutePlan): string[] {
  if (plan.error) return [plan.error];
  const [first, ...rest] = plan.candidates;
  if (!first) return ["No model can take this message. Add a model to a tier."];
  const lines = [`${plan.tier?.name ?? "Auto"} · ${first.label} · ${plan.reason}`];
  if (first.quota && first.quota.level !== "unknown") lines.push(`Usage: ${first.quota.summary}`);
  if (rest.length) lines.push(`Then: ${rest.map((candidate) => candidate.label).join(", ")}`);
  lines.push(...plan.notes);
  if (plan.skipped.length) lines.push(`Skipped: ${plan.skipped.map((item) => `${item.label} (${item.reason})`).join(", ")}`);
  return lines;
}

function Preview({ values, providers, usage, theme }: { values: RoutingValues; providers: ProviderMap | null; usage: UsageMap | null; theme: Theme }) {
  const [message, setMessage] = useState("");
  const [hasImages, setHasImages] = useState(false);
  const lines = useMemo(() => {
    if (!message.trim()) return ["Type a message to see where Auto would send it."];
    if (isUnconfigured(values)) return ["Auto has no models yet, so it would use the first available provider."];
    return describePlan(planRoute(values, message, { hasImages, providers, usage }));
  }, [message, hasImages, values, providers, usage]);
  return (
    <SettingsSection title="Try it" info="Uses the same rules as new chats, with current provider status and usage.">
      <SettingsCard>
        <SettingsInput label="Message" placeholder="Review the payment flow" onChangeText={setMessage} testID="auto-router-preview-input" />
        <SettingsSwitch label="With an image" value={hasImages} onValueChange={setHasImages} testID="auto-router-preview-images" />
        <SettingsRow label="Auto would use" testID="auto-router-preview-result">
          <View style={{ gap: 2 }}>
            {lines.map((line, lineIndex) => (
              <Text key={lineIndex} style={{ color: lineIndex === 0 ? theme.colors.foreground : theme.colors.foregroundMuted, fontSize: 13 }}>
                {line}
              </Text>
            ))}
          </View>
        </SettingsRow>
      </SettingsCard>
    </SettingsSection>
  );
}

export function RoutingSettings({ theme }: PluginSurfaceProps) {
  const settings = useSettings(routingSettings);
  const { providers, usage, loadError } = useCatalog();
  const style = useMemo(() => ({ color: theme.colors.foreground }), [theme]);
  if (settings.status === "loading") return <Text style={style}>Loading settings…</Text>;
  if (settings.status !== "ready") {
    return (
      <SettingsSection title="Routing">
        <Text style={style}>{settings.error}</Text>
        <SettingsAction label="Try again" actionLabel="Reload" onPress={settings.reload} />
        {settings.status === "invalid" ? (
          <SettingsAction label="Restore default settings" actionLabel="Reset" onPress={settings.reset} />
        ) : null}
      </SettingsSection>
    );
  }
  return <RoutingEditor settings={settings} theme={theme} providers={providers} usage={usage} catalogError={loadError} />;
}
