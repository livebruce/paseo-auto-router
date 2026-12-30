import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { Pressable, Text, View } from "react-native";
import { useSettings, type PluginSurfaceProps } from "@getpaseo/plugin/client";
import { ScrollView, SettingsAction, SettingsCard, SettingsInput, SettingsRow, SettingsSection, SettingsSelect, SettingsSwitch } from "@getpaseo/plugin/client/ui";
import { describeEntry, providerChoices, providerLabel, targetOf, type ProviderMap, type UsageMap } from "../shared/catalog";
import { makerOf } from "../shared/makers";
import { buildTier, defaultTier, findTier, isUnconfigured, KEEPS_CONVERSATION, planBuild, planBuildElsewhere, planReview, quotaOf } from "../shared/routing";
import { MAX_TIERS, routingSettings, RoutingValuesSchema, type Entry, type RoutingValues, type Tier } from "../shared/settings";
import { Button, Buttons, errorsOf, move, newId, TEXT_SAVE_DELAY_MS, THRESHOLDS, tierProblem, type Theme, type Ready } from "./parts";
import { ActivityTab } from "./activity-tab";
import { ClassifierSection } from "./classifier-section";
import { Preview } from "./preview";
import { TierTab } from "./tier-tab";
import { useCatalog } from "./use-catalog";

interface EditorProps {
  settings: Ready;
  theme: Theme;
  providers: ProviderMap | null;
  usage: UsageMap | null;
  catalogError: string | null;
  compact: boolean;
}

/** Not a tier ID: those are the built-in names or start with "tier-". */
const ACTIVITY_TAB = ":activity";

function RoutingEditor({ settings, theme, providers, usage, catalogError, compact }: EditorProps) {
  const [values, setValues] = useState(settings.values);
  // Bumped to remount uncontrolled text inputs when values change from outside them.
  const [generation, setGeneration] = useState(0);
  const [pending, setPending] = useState(false);
  const [showAdvanced, setShowAdvanced] = useState(false);
  const [openPatterns, setOpenPatterns] = useState<ReadonlySet<string>>(new Set());
  const [confirmReset, setConfirmReset] = useState(false);
  /** "overview", ACTIVITY_TAB or a tier ID. Kept only while the screen is open; the screen opens on Overview. */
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

  // A fresh install routes every chat to the first available provider without any settings. The
  // screen offers to put that provider on the default tier, and saves nothing until asked.
  const starter = isUnconfigured(values) ? firstChoice(true) : null;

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
  /** Tiers kept in order whose models draw on more than one quota, so that balancing would spread their chats. */
  const unbalanced = values.balanceTipDismissed ? [] : values.tiers.filter((tier) =>
    tier.pick === "order" && new Set(tier.entries.filter((entry) => entry.enabled).map((entry) => quotaOf(targetOf(entry), providers))).size > 1);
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
      return { ...current, tiers: [...current.tiers, { id, name: `Tier ${number}`, keywords: [], pattern: "", entries: [], pick: "balance", description: "", level: "auto" }] };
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
          { id: ACTIVITY_TAB, label: "Activity", testID: "auto-router-tab-activity" },
          ...values.tiers.map((tier, index) => ({
            id: tier.id,
            label: tier.name || `Tier ${index + 1}`,
            warning: tierProblem(tier, values, providers, usage),
            testID: `auto-router-tab-tier-${index}`,
          })),
        ]}
        active={openTier ? openTier.id : tab === ACTIVITY_TAB ? tab : "overview"}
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
      ) : tab === ACTIVITY_TAB ? (
        <ActivityTab theme={theme} revision={settings.revision} providers={providers} />
      ) : (
        <>
          {starter ? (
            <SettingsSection title="Getting started" testID="auto-router-starter">
              <SettingsCard>
                <SettingsAction
                  label={`Auto sends every chat to ${providerLabel(providers, starter.provider)} until you add models.`}
                  hint={`Start with ${providerLabel(providers, starter.provider)} on ${fallbackTier.name}, then add models to ${otherTierNames} to route by task.`}
                  actionLabel={`Use ${providerLabel(providers, starter.provider)}`}
                  onPress={() => changeTier(values.defaultTierId, () => ({ entries: [starter] }))}
                  testID="auto-router-starter-use"
                />
              </SettingsCard>
            </SettingsSection>
          ) : null}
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

          {unbalanced.length ? (
            <SettingsSection title="Balance your quotas" testID="auto-router-balance-tip">
              <SettingsCard>
                <SettingsRow
                  label={`${unbalanced.map((tier) => tier.name).join(", ")}: chats always go to the first model.`}
                  hint="Balance quotas sends each new chat to the quota that would otherwise go unused, so the later models get chats too."
                >
                  <Buttons>
                    <Button label="Balance quotas" theme={theme} testID="auto-router-balance-all"
                      onPress={() => change((current) => ({ ...current, tiers: current.tiers.map((tier) => (unbalanced.some(({ id }) => id === tier.id) ? { ...tier, pick: "balance" } : tier)) }))} />
                    <Button label="Keep the order" theme={theme} testID="auto-router-balance-dismiss" onPress={() => change((current) => ({ ...current, balanceTipDismissed: true }))} />
                  </Buttons>
                </SettingsRow>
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

          <SettingsSection title="Existing chats">
            <SettingsCard>
              <SettingsSwitch
                label="Suggest switching when over quota"
                hint="Ask before sending a follow-up if another model in the same tier has quota. Not when the limit resets within the hour."
                value={values.askOnQuota}
                onValueChange={(askOnQuota) => change((current) => ({ ...current, askOnQuota }))}
                testID="auto-router-ask-on-quota"
              />
              <SettingsSwitch
                label="Resume automatically after quota exhaustion"
                hint="Try one model in the same tier with known quota. It gets a history summary and checks what work remains."
                value={values.resumeOnQuota}
                onValueChange={(resumeOnQuota) => change((current) => ({ ...current, resumeOnQuota }))}
                testID="auto-router-resume-on-quota"
              />
              <SettingsSelect
                label="When a provider is overloaded"
                hint={
                  values.onOutage === "off"
                    ? "The message fails, as with any other error."
                    : "Also after a server error. Another model in the same tier can continue from a summary, once per message. The provider then goes last for 10 minutes."
                }
                value={values.onOutage}
                options={[
                  { label: "Off", value: "off" },
                  { label: "Ask first", value: "ask" },
                  { label: "Switch automatically", value: "auto" },
                ]}
                onValueChange={(onOutage) => change((current) => ({ ...current, onOutage: onOutage as RoutingValues["onOutage"] }))}
                testID="auto-router-on-outage"
              />
              <SettingsSelect
                label="Move to a harder tier when a message needs it"
                hint={
                  values.classifier.mode === "model"
                    ? "The classifier checks longer messages and acts only when it is clearly sure. Claude and Codex chats first think harder, up to High, when Thinking is on Auto. Tiers higher in the list count as harder."
                    : "Needs a model classifier. Choose A model under Classifier to use this."
                }
                value={values.escalate}
                options={[
                  { label: "Off", value: "off" },
                  { label: "Ask first", value: "ask" },
                  { label: "Switch automatically", value: "auto" },
                ]}
                onValueChange={(escalate) => change((current) => ({ ...current, escalate: escalate as "off" | "ask" | "auto" }))}
                disabled={values.classifier.mode !== "model"}
                testID="auto-router-escalate"
              />
              <SettingsSelect
                label="After planning"
                hint="When you approve a plan, a model from the build tier can build it."
                value={values.afterPlan}
                options={[
                  { label: "Off", value: "off" },
                  { label: "Ask on the plan", value: "ask" },
                  { label: "Switch automatically", value: "auto" },
                ]}
                onValueChange={(afterPlan) => change((current) => ({ ...current, afterPlan: afterPlan as RoutingValues["afterPlan"] }))}
                testID="auto-router-after-plan"
              />
              {values.afterPlan === "off" ? null : (
                <>
                  <SettingsSelect
                    label="Build tier"
                    hint={buildSummary(values, providers, usage)}
                    value={buildTier(values).id}
                    options={values.tiers.map((tier) => ({ label: tier.name, value: tier.id }))}
                    onValueChange={(buildTierId) => change((current) => ({ ...current, buildTierId }))}
                    testID="auto-router-build-tier"
                  />
                  <SettingsSelect
                    label="Builder"
                    hint={
                      values.builder === "different"
                        ? "A new session gets your request, the plan and a summary of the chat, but not what the planner read. If no other maker's model can start, the plan's own provider builds."
                        : "Claude and Codex plans are built in the same session, with the whole conversation. Needs Paseo 0.23 or later."
                    }
                    value={values.builder}
                    options={[
                      { label: "Same provider", value: "same" },
                      { label: "Different maker", value: "different" },
                    ]}
                    onValueChange={(builder) => change((current) => ({ ...current, builder: builder as RoutingValues["builder"] }))}
                    testID="auto-router-builder"
                  />
                </>
              )}
              <SettingsSelect
                label="Review after building"
                hint={
                  values.review === "off"
                    ? "Have a model from another maker check what an approved plan's build changed. /cross-review asks for one at any time."
                    : "Sends your request, the plan and the changed code to another provider. The reviewer reads a copy, so it cannot change your files, and nothing is fixed until you say so. Each review uses that provider's quota."
                }
                value={values.review}
                options={[
                  { label: "Off", value: "off" },
                  { label: "Ask first", value: "ask" },
                  { label: "Review automatically", value: "auto" },
                ]}
                onValueChange={(review) => change((current) => ({ ...current, review: review as RoutingValues["review"] }))}
                testID="auto-router-review"
              />
              <SettingsSelect
                label="Review tier"
                hint={reviewSummary(values, providers, usage)}
                value={findTier(values, values.reviewTierId)?.id ?? ""}
                options={[{ label: "The tier that planned", value: "" }, ...values.tiers.map((tier) => ({ label: tier.name, value: tier.id }))]}
                onValueChange={(reviewTierId) => change((current) => ({ ...current, reviewTierId }))}
                testID="auto-router-review-tier"
              />
              <SettingsSelect
                label="Check for a new task after inactivity"
                hint={
                  values.classifier.mode === "model"
                    ? "After this long without a message, the classifier compares the next one with the chat's task. Auto asks before switching models."
                    : "Needs a model classifier. Choose A model under Classifier to use this."
                }
                value={String(values.idleRouteHours)}
                options={[...new Set([...IDLE_ROUTE_HOURS, values.idleRouteHours])].sort((a, b) => a - b).map((hours) => ({ label: idleLabel(hours), value: String(hours) }))}
                onValueChange={(value) => change((current) => ({ ...current, idleRouteHours: Number(value) }))}
                disabled={values.classifier.mode !== "model"}
                testID="auto-router-idle-route-hours"
              />
            </SettingsCard>
          </SettingsSection>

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

const IDLE_ROUTE_HOURS = [0, 6, 12, 24, 48, 72, 168];

/** "Off", "6 hours", "1 day", "7 days". A saved value not in the list still gets a label. */
function idleLabel(hours: number): string {
  if (!hours) return "Off";
  if (hours % 24 === 0) return hours === 24 ? "1 day" : `${hours / 24} days`;
  return `${hours} hours`;
}

/** Which model builds each provider's plans, for the providers the tiers use. */
function buildSummary(values: RoutingValues, providers: ProviderMap | null, usage: UsageMap | null): string {
  if (values.builder === "different") {
    const planners = makersOf(values, providers);
    if (planners.length < 2) return "Your tiers have models from one maker only, so the plan's own provider builds.";
    return planners
      .map(({ maker, target }) => {
        const [build] = planBuildElsewhere(values, target, { hasImages: false, providers, usage });
        return build ? `${maker} plans: ${build.label}.` : `${maker} plans: no other maker in ${buildTier(values).name}, so the plan's own provider builds.`;
      })
      .join(" ");
  }
  const used = [...KEEPS_CONVERSATION].filter((id) => values.tiers.some((tier) => tier.entries.some((entry) => entry.enabled && entry.provider === id)));
  if (!used.length) return "No tier has a Claude or Codex model, so this changes nothing.";
  return used
    .map((id) => {
      const build = planBuild(values, id, { hasImages: false, providers, usage });
      const name = providerLabel(providers, id);
      return build ? `${name} plans: ${build.label}.` : `${name} plans: no ${name} model can take them in ${buildTier(values).name}, so the model that planned builds.`;
    })
    .join(" ");
}

/** The makers of the models in use, each with one of its models. */
function makersOf(values: RoutingValues, providers: ProviderMap | null): Array<{ maker: string; target: string }> {
  const found = new Map<string, string>();
  for (const entry of values.tiers.flatMap((tier) => tier.entries.filter((item) => item.enabled))) {
    const maker = makerOf(targetOf(entry), providers);
    if (maker && !found.has(maker)) found.set(maker, targetOf(entry));
  }
  return [...found].map(([maker, target]) => ({ maker, target }));
}

/** Who reviews each maker's work, when the review tier is fixed. */
function reviewSummary(values: RoutingValues, providers: ProviderMap | null, usage: UsageMap | null): string {
  const makers = makersOf(values, providers);
  if (makers.length < 2) return "A reviewer must come from another maker than the builder, such as Anthropic, OpenAI or Google. Your tiers have fewer than two.";
  if (!findTier(values, values.reviewTierId)) return "The reviewer never comes from the builder's maker, even when another provider offers it.";
  return makers
    .map(({ maker, target }) => {
      const { candidates } = planReview(values, { builder: target }, { hasImages: false, providers, usage });
      return `${maker} work: ${candidates[0]?.target ?? "no reviewer"}.`;
    })
    .join(" ");
}

function tierSummary(tier: Tier, values: RoutingValues, providers: ProviderMap | null): string {
  const on = tier.entries.filter((entry) => entry.enabled);
  const main = on[0] ? describeEntry(on[0], providers) : `no models, so chats go to ${defaultTier(values).name}`;
  const keywords = tier.id === values.defaultTierId ? "catches everything else" : `${tier.keywords.length} keyword${tier.keywords.length === 1 ? "" : "s"}${tier.pattern ? " + pattern" : ""}`;
  const more = on.length > 1 ? ` + ${on.length - 1} more` : "";
  return [`${on[0] ? "Main: " : ""}${main}${more}`, keywords, tier.pick === "balance" ? "balances quotas" : "in order"].join(" · ");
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
