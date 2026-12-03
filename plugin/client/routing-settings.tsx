import { useCallback, useEffect, useMemo, useRef, useState, type ReactNode } from "react";
import { Pressable, Switch, Text, TextInput, View } from "react-native";
import { usePaseo, useRpc, useSettings, type PluginSurfaceProps, type SettingsState } from "@getpaseo/plugin/client";
import {
  Modal,
  ScrollView,
  SettingsAction,
  SettingsCard,
  SettingsInput,
  SettingsRow,
  SettingsSection,
  SettingsSelect,
  SettingsSwitch,
} from "@getpaseo/plugin/client/ui";
import {
  describeEntry,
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
import { defaultTier, isUnconfigured, matchTier, NO_MATCH_REASON, parseKeywords, planRoute, type RoutePlan } from "../shared/routing";
import { tryClassifier } from "../shared/rpc";
import { AUTO_THINKING_FALLBACK } from "../shared/controls";
import {
  DEFAULT_DESCRIPTIONS,
  isRiskyPattern,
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
function Button({ label, a11y, onPress, disabled, theme, testID, tone }: {
  label: string;
  /** What a screen reader says, when the visible label is a symbol such as ↑. */
  a11y?: string;
  onPress(): void;
  disabled?: boolean;
  theme: Theme;
  testID?: string;
  tone?: "danger";
}) {
  return (
    <Pressable
      accessibilityRole="button"
      accessibilityLabel={a11y ?? label}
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
  compact: boolean;
}

function RoutingEditor({ settings, theme, providers, usage, catalogError, compact }: EditorProps) {
  const [values, setValues] = useState(settings.values);
  // Bumped to remount uncontrolled text inputs when values change from outside them.
  const [generation, setGeneration] = useState(0);
  const [pending, setPending] = useState(false);
  const [showAdvanced, setShowAdvanced] = useState(false);
  const [openPatterns, setOpenPatterns] = useState<ReadonlySet<string>>(new Set());
  const [confirmReset, setConfirmReset] = useState(false);
  /** "overview" or a tier ID. Kept only while the screen is open; the screen opens on Overview. */
  const [tab, setTab] = useState("overview");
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

  // Leaving the screen while a typed change waits saves it now rather than dropping it.
  const settingsRef = useRef(settings);
  settingsRef.current = settings;
  useEffect(
    () => () => {
      if (!timer.current) return;
      clearTimeout(timer.current);
      timer.current = undefined;
      const next = latest.current;
      if (errorsOf(next).size > 0) return;
      void settingsRef.current.save(RoutingValuesSchema.parse(next), settingsRef.current.revision);
    },
    [],
  );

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
  const tierIndex = values.tiers.findIndex((tier) => tier.id === tab);
  const openTier = tierIndex === -1 ? undefined : values.tiers[tierIndex];

  const addTier = () => {
    const id = newId("tier");
    change((current) => {
      const taken = new Set(current.tiers.map((tier) => tier.name.toLowerCase()));
      let number = current.tiers.length + 1;
      while (taken.has(`tier ${number}`)) number += 1;
      return { ...current, tiers: [...current.tiers, { id, name: `Tier ${number}`, keywords: [], pattern: "", entries: [], pick: "order", description: "" }] };
    });
    setTab(id);
  };
  const moveTier = (index: number, by: -1 | 1) => change((current) => ({ ...current, tiers: move(current.tiers, index, by) }));
  const shared = { values, errors, theme, providers, usage, change, changeTier, changeEntry, moveTier, compact };

  return (
    <View key={generation} style={{ gap: 20 }} testID="auto-router-settings">
      <TabBar
        theme={theme}
        tabs={[
          { id: "overview", label: "Overview", testID: "auto-router-tab-overview" },
          ...values.tiers.map((tier, index) => ({
            id: tier.id,
            label: tier.name || `Tier ${index + 1}`,
            warning: tierProblem(tier, values, providers, usage),
            testID: `auto-router-tab-tier-${index}`,
          })),
        ]}
        active={openTier ? openTier.id : "overview"}
        onSelect={setTab}
        onAdd={values.tiers.length < MAX_TIERS ? addTier : undefined}
      />
      <View testID="auto-router-status" style={{ gap: 2, marginTop: -8 }}>
        <Text style={errors.size > 0 ? { color: theme.colors.statusDanger, fontSize: 13 } : muted}>{status}</Text>
        {settings.saveError ? <Text style={{ color: theme.colors.statusDanger, fontSize: 13 }}>{settings.saveError}</Text> : null}
      </View>
      {openTier ? (
        <TierTab key={openTier.id} {...shared} tier={openTier} index={tierIndex} onRemoved={() => setTab("overview")} patternOpen={openPatterns.has(openTier.id) || openTier.pattern !== ""} onTogglePattern={() =>
          setOpenPatterns((current) => {
            const next = new Set(current);
            if (next.has(openTier.id)) next.delete(openTier.id);
            else next.add(openTier.id);
            return next;
          })
        } />
      ) : (
        <>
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
            title="Tiers"
            info="Auto reads a chat's first message and uses the first tier, top to bottom, whose keywords match. The chat stays on that tier's model; use /reroute to move it."
          >
            <SettingsCard>
              {values.tiers.map((tier, index) => {
                const warning = tierProblem(tier, values, providers, usage);
                return (
                  <SettingsRow
                    key={tier.id}
                    label={tier.id === values.defaultTierId ? `${tier.name} · default` : tier.name}
                    hint={warning ? undefined : tierSummary(tier, values, providers)}
                    error={warning ? `${tierSummary(tier, values, providers)}. ${warning}` : null}
                    testID={`auto-router-overview-tier-${index}`}
                  >
                    <Buttons>
                      <Button label="↑" a11y={`Move ${tier.name} up`} theme={theme} disabled={index === 0} onPress={() => moveTier(index, -1)} testID={`auto-router-overview-tier-${index}-up`} />
                      <Button label="↓" a11y={`Move ${tier.name} down`} theme={theme} disabled={index === values.tiers.length - 1} onPress={() => moveTier(index, 1)} testID={`auto-router-overview-tier-${index}-down`} />
                      <Button label="Open" a11y={`Open ${tier.name}`} theme={theme} onPress={() => setTab(tier.id)} testID={`auto-router-overview-tier-${index}-open`} />
                    </Buttons>
                  </SettingsRow>
                );
              })}
              <SettingsAction
                label="Add a tier"
                hint={values.tiers.length >= MAX_TIERS ? `Auto supports up to ${MAX_TIERS} tiers.` : "New tiers are checked after the existing ones. Checked top to bottom."}
                actionLabel="Add tier"
                disabled={values.tiers.length >= MAX_TIERS}
                onPress={addTier}
                testID="auto-router-add-tier"
              />
            </SettingsCard>
          </SettingsSection>

          <SettingsSection title="Routing">
            <SettingsCard>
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

          <ClassifierSection values={values} providers={providers} errors={errors} change={change} />

          <SettingsSection
            title="Subagents"
            info="Claude, Codex and Muse chats pick a model for each subagent by its subtask, never stronger than the chat's own model. Other providers' subagents use the chat's model."
          >
            <SettingsCard>
              <SettingsSwitch
                label="Route subagents by task"
                hint="Applies when a chat's model starts, so a running chat picks it up after a restart or /reroute."
                value={values.routeSubagents}
                onValueChange={(routeSubagents) => change((current) => ({ ...current, routeSubagents }))}
                testID="auto-router-subagents"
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
        </>
      )}
    </View>
  );
}

/** Why a tier's chats would fail or degrade, for the tab dot and the Overview row; null when fine. */
function tierProblem(tier: Tier, values: RoutingValues, providers: ProviderMap | null, usage: UsageMap | null): string | null {
  const on = tier.entries.filter((entry) => entry.enabled);
  if (tier.entries.length > 0 && on.every((entry) => providerProblem(providers, entry.provider) !== null)) {
    return "No model in this tier can start.";
  }
  if (on.length > 0 && on.every((entry) => quotaState(usage, entry.provider, thresholdOf(entry, values.quotaThreshold)).level === "over")) {
    return "Every model is over its usage limit.";
  }
  return null;
}

function tierSummary(tier: Tier, values: RoutingValues, providers: ProviderMap | null): string {
  const on = tier.entries.filter((entry) => entry.enabled);
  const main = on[0] ? describeEntry(on[0], providers) : `no models, so chats go to ${defaultTier(values).name}`;
  const keywords = tier.id === values.defaultTierId ? "catches everything else" : `${tier.keywords.length} keyword${tier.keywords.length === 1 ? "" : "s"}${tier.pattern ? " + pattern" : ""}`;
  const more = on.length > 1 ? ` + ${on.length - 1} more` : "";
  return [`${on[0] ? "Main: " : ""}${main}${more}`, keywords, tier.pick === "headroom" ? "most usage headroom" : "in order"].join(" · ");
}

interface TabSpec {
  id: string;
  label: string;
  warning?: string | null;
  testID: string;
}

/** The SDK has no tab component and tier tabs follow your tiers, so the bar is drawn here. */
function TabBar({ tabs, active, onSelect, onAdd, theme }: { tabs: TabSpec[]; active: string; onSelect(id: string): void; onAdd?: () => void; theme: Theme }) {
  return (
    <ScrollView horizontal showsHorizontalScrollIndicator={false} contentContainerStyle={{ gap: 4, paddingVertical: 2 }}>
      <View role="tablist" style={{ flexDirection: "row", gap: 4, borderBottomWidth: 1, borderColor: theme.colors.border }}>
        {tabs.map((tab) => {
          const selected = tab.id === active;
          return (
            <Pressable
              key={tab.id}
              role="tab"
              aria-selected={selected}
              accessibilityLabel={tab.warning ? `${tab.label}, needs attention` : tab.label}
              onPress={() => onSelect(tab.id)}
              testID={tab.testID}
              style={{
                flexDirection: "row",
                alignItems: "center",
                gap: 6,
                paddingHorizontal: 14,
                paddingVertical: 8,
                borderBottomWidth: 2,
                borderColor: selected ? theme.colors.accent : "transparent",
                marginBottom: -1,
              }}
            >
              <Text style={{ color: selected ? theme.colors.foreground : theme.colors.foregroundMuted, fontSize: 14, fontWeight: selected ? "600" : "400" }}>
                {tab.label}
              </Text>
              {tab.warning ? <View style={{ width: 7, height: 7, borderRadius: 4, backgroundColor: theme.colors.statusWarning }} /> : null}
            </Pressable>
          );
        })}
        {onAdd ? (
          <Pressable
            accessibilityRole="button"
            accessibilityLabel="Add a tier"
            onPress={onAdd}
            testID="auto-router-tab-add"
            style={{ paddingHorizontal: 12, paddingVertical: 8 }}
          >
            <Text style={{ color: theme.colors.foregroundMuted, fontSize: 15 }}>＋</Text>
          </Pressable>
        ) : null}
      </View>
    </ScrollView>
  );
}

interface SharedProps {
  values: RoutingValues;
  errors: Map<string, string>;
  theme: Theme;
  providers: ProviderMap | null;
  usage: UsageMap | null;
  change(update: (current: RoutingValues) => RoutingValues, typed?: boolean): void;
  changeTier(tierId: string, patch: (tier: Tier) => Partial<Tier>, typed?: boolean): void;
  changeEntry(tierId: string, entryId: string, patch: Partial<Entry>): void;
  moveTier(index: number, by: -1 | 1): void;
  /** Phones and narrow windows: row actions move into the row's edit panel. */
  compact: boolean;
}

interface TierTabProps extends SharedProps {
  tier: Tier;
  index: number;
  patternOpen: boolean;
  onTogglePattern(): void;
  onRemoved(): void;
}

function TierTab(props: TierTabProps) {
  const { tier, index, values, errors, theme, providers, patternOpen, onTogglePattern, change, changeTier, moveTier, onRemoved } = props;
  const [picking, setPicking] = useState(false);
  const [editing, setEditing] = useState<string | null>(null);
  const [confirmRemove, setConfirmRemove] = useState(false);
  useEffect(() => {
    if (!confirmRemove) return;
    const done = setTimeout(() => setConfirmRemove(false), 6000);
    return () => clearTimeout(done);
  }, [confirmRemove]);
  const isDefault = tier.id === values.defaultTierId;
  const id = `auto-router-tier-${index}`;
  const path = `tiers.${index}`;
  const warning = tierProblem(tier, values, providers, props.usage);

  return (
    <>
      <SettingsSection
        title={isDefault ? `${tier.name} · default` : tier.name}
        info={isDefault ? "Chats that match no other tier come here." : "Tiers are checked top to bottom (left to right here). The first whose keywords match wins."}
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
              hint={
                tier.pattern && isRiskyPattern(tier.pattern)
                  ? "This pattern repeats a repeated group, which can take very long on some messages, so Auto skips it. Simplify it, for example (ab)+ instead of (a+)+."
                  : undefined
              }
              onChangeText={(pattern) => changeTier(tier.id, () => ({ pattern }), true)}
              error={errors.get(`${path}.pattern`)}
              testID={`${id}-pattern`}
            />
          ) : null}
          <SettingsSelect
            label="Pick"
            hint={
              tier.pick === "headroom"
                ? "Each new chat goes to the model whose provider has the most usage headroom. Models with unknown usage come after those with known room."
                : "Each new chat goes to the first model that can start."
            }
            value={tier.pick}
            options={[
              { label: "In order", value: "order" },
              { label: "Most usage headroom", value: "headroom" },
            ]}
            onValueChange={(pick) => changeTier(tier.id, () => ({ pick }))}
            testID={`${id}-pick`}
          />
          <SettingsRow label="Tier" hint={warning ? undefined : "Order decides which tier matches first."} error={warning}>
            <Buttons>
              <Button label="Move left" theme={theme} disabled={index === 0} onPress={() => moveTier(index, -1)} testID={`${id}-left`} />
              <Button label="Move right" theme={theme} disabled={index === values.tiers.length - 1} onPress={() => moveTier(index, 1)} testID={`${id}-right`} />
              <Button
                label={confirmRemove ? `Remove ${tier.name} and its ${tier.entries.length} model${tier.entries.length === 1 ? "" : "s"}?` : "Remove tier"}
                tone="danger"
                theme={theme}
                disabled={isDefault || values.tiers.length === 1}
                onPress={() => {
                  if (!confirmRemove && tier.entries.length > 0) {
                    setConfirmRemove(true);
                    return;
                  }
                  onRemoved();
                  change((current) => ({ ...current, tiers: current.tiers.filter((candidate) => candidate.id !== tier.id) }));
                }}
                testID={`${id}-remove`}
              />
            </Buttons>
          </SettingsRow>
        </SettingsCard>
      </SettingsSection>

      <SettingsSection
        title={`Models · ${tier.entries.length} of ${MAX_ENTRIES}`}
        info={tier.pick === "headroom" ? "The order is used for ties and for models with unknown usage." : "Tried top to bottom. Later models are fallbacks when earlier ones cannot start, cannot read an image, or are over their usage limit."}
        testID={`${id}-models`}
      >
        <SettingsCard>
          {tier.entries.length === 0 ? (
            <SettingsRow label="No models yet" hint={isDefault ? "Add a model so chats have somewhere to go." : `Matching chats go to ${defaultTier(values).name} until you add one.`} />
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

function ModelRow({ tier, index, entry, entryIndex, values, theme, providers, usage, changeTier, changeEntry, editing, onToggleEdit, compact }: TierTabProps & {
  entry: Entry;
  entryIndex: number;
  editing: boolean;
  onToggleEdit(): void;
}) {
  const id = `auto-router-tier-${index}-entry-${entryIndex}`;
  const provider = providers?.get(entry.provider);
  const problem = providerProblem(providers, entry.provider);
  const quota = quotaState(usage, entry.provider, thresholdOf(entry, values.quotaThreshold));
  const { models } = modelChoices(provider);
  const modelOptions = [{ label: "Provider default", value: "" }, ...models.map((model) => ({ label: model.label ?? model.id, value: model.id }))];
  if (entry.model && !models.some((model) => model.id === entry.model)) {
    modelOptions.push({ label: `${modelOf(provider, entry.model)?.label ?? entry.model} (not in your list)`, value: entry.model });
  }
  const thinking = thinkingChoices(provider, entry.model);
  const facts = [
    [quota.summary, quota.age].filter(Boolean).join(", ") + (quota.level === "over" ? " · over the limit" : ""),
    entry.readsImages ? null : "no images",
    entry.enabled ? null : "off",
  ].filter(Boolean);
  const last = tier.entries.length - 1;
  const position = entryIndex === 0 ? "Main" : String(entryIndex + 1);
  const name = describeEntry(entry, providers);
  const order = (
    <>
      <Button label="↑" a11y={`Move ${name} up`} theme={theme} disabled={entryIndex === 0} onPress={() => changeTier(tier.id, (current) => ({ entries: move(current.entries, entryIndex, -1) }))} testID={`${id}-up`} />
      <Button label="↓" a11y={`Move ${name} down`} theme={theme} disabled={entryIndex === last} onPress={() => changeTier(tier.id, (current) => ({ entries: move(current.entries, entryIndex, 1) }))} testID={`${id}-down`} />
      <Button
        label="Remove"
        a11y={`Remove ${name}`}
        tone="danger"
        theme={theme}
        onPress={() => changeTier(tier.id, (current) => ({ entries: current.entries.filter((candidate) => candidate.id !== entry.id) }))}
        testID={`${id}-remove`}
      />
    </>
  );

  return (
    <>
      <SettingsRow
        label={`${position} · ${describeEntry(entry, providers)}`}
        hint={problem ? undefined : facts.join(" · ")}
        error={problem ? `${providerLabel(providers, entry.provider)}: ${problem}. Auto will skip this model.` : null}
        testID={id}
      >
        <Buttons>
          {quota.level === "over" && !problem ? <Text style={{ color: theme.colors.statusWarning, fontSize: 12, alignSelf: "center" }}>over limit</Text> : null}
          <Switch
            value={entry.enabled}
            onValueChange={(enabled) => changeEntry(tier.id, entry.id, { enabled })}
            accessibilityLabel={`Use ${describeEntry(entry, providers)}`}
            testID={`${id}-enabled`}
            trackColor={{ true: theme.colors.statusSuccess, false: theme.colors.border }}
            thumbColor="#ffffff"
            // react-native-web colours the "on" thumb separately.
            {...({ activeThumbColor: "#ffffff" } as object)}
          />
          <Button label={editing ? "Done" : "Edit"} a11y={editing ? `Done editing ${name}` : `Edit ${name}`} theme={theme} onPress={onToggleEdit} testID={`${id}-edit`} />
          {compact ? null : order}
        </Buttons>
      </SettingsRow>
      {editing ? (
        <View style={{ paddingLeft: compact ? 0 : 16 }}>
          {compact ? (
            <SettingsRow label="Order">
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
        </View>
      ) : null}
    </>
  );
}

/** The model's name for a thinking level, e.g. "Medium". */
function thinkingLabel(options: ReadonlyArray<{ id: string; label?: string }>, id: string): string {
  return options.find((option) => option.id === id)?.label ?? id.charAt(0).toUpperCase() + id.slice(1);
}

const pickKey = (provider: string, model: string) => `auto-router-pick-${provider}-${model || "default"}`;

/** A checklist of every provider's models; ticking adds to the end of the tier, unticking removes. */
function ModelPicker({ open, onClose, tier, theme, providers, changeTier }: {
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

/** The first model that looks fast, in the order Paseo picks its own helper model. */
function fastModel(providers: ProviderMap | null): { provider: string; model: string } | null {
  const choices = providers ? providerChoices(providers) : [];
  for (const hint of ["haiku", "mini", "flash", "fast"]) {
    for (const provider of choices) {
      const model = modelChoices(provider).models.find((candidate) => candidate.id.toLowerCase().includes(hint));
      if (model) return { provider: provider.provider, model: model.id };
    }
  }
  const first = choices.find((choice) => choice.status === "ready") ?? choices[0];
  return first ? { provider: first.provider, model: "" } : null;
}

function ClassifierSection({ values, providers, errors, change }: Pick<SharedProps, "values" | "providers" | "errors" | "change">) {
  const { classifier } = values;
  const provider = providers?.get(classifier.provider);
  const { models } = modelChoices(provider);
  const modelOptions = [{ label: "Provider default", value: "" }, ...models.map((model) => ({ label: model.label ?? model.id, value: model.id }))];
  if (classifier.model && !models.some((model) => model.id === classifier.model)) modelOptions.push({ label: `${classifier.model} (not in your list)`, value: classifier.model });
  const providerOptions = (providers ? providerChoices(providers) : []).map((choice) => ({ label: choice.label ?? choice.provider, value: choice.provider }));
  if (classifier.provider && !providerOptions.some((option) => option.value === classifier.provider)) {
    providerOptions.push({ label: `${classifier.provider} (${providerProblem(providers, classifier.provider) ?? "unavailable"})`, value: classifier.provider });
  }
  const set = (patch: Partial<RoutingValues["classifier"]>) => change((current) => ({ ...current, classifier: { ...current.classifier, ...patch } }));
  return (
    <SettingsSection
      title="Classifier"
      info="Keywords decide first. With a model chosen, a new chat's first message that matches no keywords is sorted by that model instead of going straight to the default tier."
    >
      <SettingsCard>
        <SettingsSelect
          label="Sort unmatched messages with"
          hint={
            classifier.mode === "model"
              ? "The first message's text (up to 2,000 characters, no images or attachments) goes to this model through your login. It adds a few seconds to that message; after 8 s the chat uses the default tier."
              : "Messages that match no keywords go to the default tier."
          }
          value={classifier.mode}
          options={[
            { label: "Keywords only", value: "keywords" },
            { label: "A model", value: "model" },
          ]}
          onValueChange={(mode) => {
            if (mode === "model" && !classifier.provider) {
              const pick = fastModel(providers);
              set({ mode, ...(pick ?? {}) });
            } else set({ mode });
          }}
          testID="auto-router-classifier-mode"
        />
        {classifier.mode === "model" ? (
          <>
            <SettingsSelect
              label="Provider"
              value={classifier.provider}
              options={providerOptions}
              onValueChange={(value) => set({ provider: value, model: "" })}
              error={errors.get("classifier.provider")}
              testID="auto-router-classifier-provider"
            />
            <SettingsSelect
              label="Model"
              hint="A small, fast model works best. It runs in Plan mode at its lowest thinking level."
              value={classifier.model}
              options={modelOptions}
              onValueChange={(model) => set({ model })}
              testID="auto-router-classifier-model"
            />
          </>
        ) : null}
      </SettingsCard>
    </SettingsSection>
  );
}

function Preview({ values, providers, usage, theme }: { values: RoutingValues; providers: ProviderMap | null; usage: UsageMap | null; theme: Theme }) {
  const [message, setMessage] = useState("");
  const [hasImages, setHasImages] = useState(false);
  const ask = useRpc(tryClassifier);
  const [asked, setAsked] = useState<{ text: string; line: string } | null>(null);
  const [asking, setAsking] = useState(false);
  const classifierOn = values.classifier.mode === "model";
  const unmatched = message.trim() !== "" && matchTier(values, message).reason === NO_MATCH_REASON;
  const lines = useMemo(() => {
    if (!message.trim()) return ["Type a message to see where Auto would send it."];
    if (isUnconfigured(values)) return ["Auto has no models yet, so it would use the first available provider."];
    const plan = describePlan(planRoute(values, message, { hasImages, providers, usage }));
    if (classifierOn && unmatched) plan.push("No keywords matched, so the classifier model decides this one. Press Ask to try it.");
    return plan;
  }, [message, hasImages, values, providers, usage, classifierOn, unmatched]);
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
            onChangeText={setMessage}
            testID="auto-router-preview-input"
            style={{
              minHeight: 64,
              color: theme.colors.foreground,
              borderWidth: 1,
              borderColor: theme.colors.border,
              borderRadius: 6,
              padding: 8,
              fontSize: 14,
              textAlignVertical: "top",
            }}
          />
        </View>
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

export function RoutingSettings({ theme, layout }: PluginSurfaceProps) {
  const settings = useSettings(routingSettings);
  const [confirmReset, setConfirmReset] = useState(false);
  const { providers, usage, loadError } = useCatalog();
  const style = useMemo(() => ({ color: theme.colors.foreground }), [theme]);
  if (settings.status === "loading") return <Text style={style}>Loading settings…</Text>;
  if (settings.status !== "ready") {
    return (
      <SettingsSection title="Routing">
        <Text style={style}>{settings.error}</Text>
        <SettingsAction label="Try again" actionLabel="Reload" onPress={settings.reload} />
        {settings.status === "invalid" ? (
          <SettingsAction
            label={confirmReset ? "Replace the saved settings with the defaults?" : "Restore default settings"}
            hint={confirmReset ? "Your tiers and models are lost. Press again to confirm." : undefined}
            actionLabel={confirmReset ? "Confirm reset" : "Reset"}
            onPress={() => (confirmReset ? void settings.reset() : setConfirmReset(true))}
          />
        ) : null}
      </SettingsSection>
    );
  }
  return <RoutingEditor settings={settings} theme={theme} providers={providers} usage={usage} catalogError={loadError} compact={layout?.compact ?? false} />;
}
