import { useCallback, useMemo, useState } from "react";
import { Text } from "react-native";
import { useSettings, type PluginSurfaceProps, type SettingsState } from "@getpaseo/plugin/client";
import {
  SettingsAction,
  SettingsCard,
  SettingsInput,
  SettingsRow,
  SettingsSection,
} from "@getpaseo/plugin/client/ui";
import { routingSettings, RoutingValuesSchema, type RoutingValues } from "../shared/settings";

type Ready = Extract<SettingsState<typeof routingSettings.schema>, { status: "ready" }>;
type Theme = PluginSurfaceProps["theme"];

const list = (text: string) =>
  text
    .split(",")
    .map((item) => item.trim())
    .filter(Boolean);

function newRuleId() {
  return `rule-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 7)}`;
}

function issuesOf(values: RoutingValues): string | null {
  const parsed = RoutingValuesSchema.safeParse(values);
  if (parsed.success) return null;
  return parsed.error.issues
    .map((issue) => {
      const [first, index, field] = issue.path;
      if (first === "rules" && typeof index === "number") return `Rule ${index + 1} ${String(field ?? "")}: ${issue.message}`;
      return `${String(first ?? "settings")}: ${issue.message}`;
    })
    .join("\n");
}

function RoutingEditor({ settings, theme, onDiscard }: { settings: Ready; theme: Theme; onDiscard(): void }) {
  // The draft keeps the revision it started from, so another client's save becomes a conflict.
  const [draft, setDraft] = useState(() => ({ values: settings.values, revision: settings.revision }));
  const [saved, setSaved] = useState(false);
  const muted = useMemo(() => ({ color: theme.colors.foregroundMuted }), [theme]);
  const text = useMemo(() => ({ color: theme.colors.foreground }), [theme]);

  const update = useCallback((patch: Partial<RoutingValues>) => {
    setSaved(false);
    setDraft((current) => ({ ...current, values: { ...current.values, ...patch } }));
  }, []);
  const updateRule = useCallback((id: string, patch: Partial<RoutingValues["rules"][number]>) => {
    setSaved(false);
    setDraft((current) => ({
      ...current,
      values: {
        ...current.values,
        rules: current.values.rules.map((rule) => (rule.id === id ? { ...rule, ...patch } : rule)),
      },
    }));
  }, []);
  const removeRule = useCallback((id: string) => {
    setSaved(false);
    setDraft((current) => ({
      ...current,
      values: { ...current.values, rules: current.values.rules.filter((rule) => rule.id !== id) },
    }));
  }, []);
  const addRule = useCallback(() => {
    setSaved(false);
    setDraft((current) => ({
      ...current,
      values: {
        ...current.values,
        rules: [...current.values.rules, { id: newRuleId(), label: "", pattern: "", target: "" }],
      },
    }));
  }, []);

  const problems = issuesOf(draft.values);
  const save = useCallback(async () => {
    if (problems) return;
    const values = RoutingValuesSchema.parse(draft.values);
    if (await settings.save(values, draft.revision)) setSaved(true);
  }, [draft, problems, settings]);

  const budget = String(draft.values.handoffBudgetChars);
  return (
    <>
      <SettingsSection title="Routes" testID="auto-router-settings">
        <SettingsCard>
          <SettingsInput
            label="Default target"
            hint="Used when no rule matches. provider or provider/model, such as codex or claude/sonnet."
            placeholder="codex"
            initialValue={draft.values.defaultTarget}
            onChangeText={(value) => update({ defaultTarget: value.trim() })}
            testID="auto-router-default-target"
          />
          <SettingsInput
            label="Fallbacks"
            hint="Tried in order when earlier targets cannot start. Separate with commas."
            initialValue={draft.values.fallbacks.join(", ")}
            onChangeText={(value) => update({ fallbacks: list(value) })}
            testID="auto-router-fallbacks"
          />
          <SettingsInput
            label="Text-only targets"
            hint="Skipped for messages with images. Separate with commas."
            initialValue={draft.values.textOnlyTargets.join(", ")}
            onChangeText={(value) => update({ textOnlyTargets: list(value) })}
            testID="auto-router-text-only"
          />
          <SettingsInput
            label="Handoff size"
            hint="Characters of chat history a replacement delegate receives (2,000–100,000)."
            initialValue={budget}
            onChangeText={(value) => update({ handoffBudgetChars: Number(value.replace(/[^0-9]/g, "")) })}
            testID="auto-router-handoff-budget"
          />
        </SettingsCard>
      </SettingsSection>

      <SettingsSection title="Rules" info="Each rule is a case-insensitive regular expression checked against the first message. Matching rules are tried in order, then the default, then the fallbacks.">
        {draft.values.rules.length === 0 ? (
          <Text style={muted}>No rules. Every new chat uses the default target.</Text>
        ) : null}
        {draft.values.rules.map((rule, index) => (
          <SettingsCard key={rule.id} testID={`auto-router-rule-${index}`}>
            <SettingsInput
              label="Name"
              initialValue={rule.label}
              placeholder="Planning"
              onChangeText={(label) => updateRule(rule.id, { label })}
              testID={`auto-router-rule-${index}-label`}
            />
            <SettingsInput
              label="Pattern"
              initialValue={rule.pattern}
              placeholder={"\\b(plan|review)\\b"}
              onChangeText={(pattern) => updateRule(rule.id, { pattern })}
              testID={`auto-router-rule-${index}-pattern`}
            />
            <SettingsInput
              label="Target"
              initialValue={rule.target}
              placeholder="claude/opus"
              onChangeText={(target) => updateRule(rule.id, { target: target.trim() })}
              testID={`auto-router-rule-${index}-target`}
            />
            <SettingsAction label={`Rule ${index + 1}`} actionLabel="Remove" onPress={() => removeRule(rule.id)} />
          </SettingsCard>
        ))}
        <SettingsCard>
          <SettingsAction label="New rule" actionLabel="Add rule" onPress={addRule} testID="auto-router-add-rule" />
        </SettingsCard>
      </SettingsSection>

      <SettingsSection title="Save">
        <SettingsCard>
          <SettingsRow label="Status" error={problems ?? settings.saveError} testID="auto-router-status">
            <Text style={text}>{problems ? "Fix the fields above" : saved ? "Saved" : "Unsaved changes are kept until you save or discard"}</Text>
          </SettingsRow>
          <SettingsAction
            label="Apply to new messages"
            actionLabel="Save"
            disabled={settings.saving || problems !== null}
            onPress={save}
            testID="auto-router-save"
          />
          <SettingsAction label="Drop unsaved changes" actionLabel="Discard" disabled={settings.saving} onPress={onDiscard} />
        </SettingsCard>
      </SettingsSection>
    </>
  );
}

export function RoutingSettings({ theme }: PluginSurfaceProps) {
  const settings = useSettings(routingSettings);
  // Remounting the editor after a reload starts a fresh draft from the stored values.
  const [editor, setEditor] = useState(0);
  const discard = useCallback(() => {
    void settings.reload().then(() => setEditor((value) => value + 1));
  }, [settings]);
  const style = useMemo(() => ({ color: theme.colors.foreground }), [theme]);
  if (settings.status === "loading") return <Text style={style}>Loading settings…</Text>;
  if (settings.status !== "ready") {
    return (
      <SettingsSection title="Routes">
        <Text style={style}>{settings.error}</Text>
        <SettingsAction label="Try again" actionLabel="Reload" onPress={settings.reload} />
        {settings.status === "invalid" ? (
          <SettingsAction label="Restore default settings" actionLabel="Reset" onPress={settings.reset} />
        ) : null}
      </SettingsSection>
    );
  }
  return <RoutingEditor key={editor} settings={settings} theme={theme} onDiscard={discard} />;
}
