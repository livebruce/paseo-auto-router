/** What the settings screen's parts share: types, small buttons, validation and tier checks. */
import { type ReactNode } from "react";
import { Pressable, Text, View } from "react-native";
import { type PluginSurfaceProps, type SettingsState } from "@getpaseo/plugin/client";
import { providerProblem, quotaState, thresholdOf, type ProviderMap, type UsageMap } from "../shared/catalog";
import { routingSettings, RoutingValuesSchema, type Entry, type RoutingValues, type Tier } from "../shared/settings";

export type Ready = Extract<SettingsState<typeof routingSettings.schema>, { status: "ready" }>;
export type Theme = PluginSurfaceProps["theme"];
/** Text fields save after a pause in typing; the SDK's input has no blur event to save on. */
export const TEXT_SAVE_DELAY_MS = 700;
export const THRESHOLDS = [50, 60, 70, 75, 80, 85, 90, 95, 99, 100];

export const newId = (prefix: string) => `${prefix}-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 7)}`;

export function move<T>(items: readonly T[], index: number, by: -1 | 1): T[] {
  const next = [...items];
  const target = index + by;
  if (target < 0 || target >= next.length) return next;
  [next[index], next[target]] = [next[target]!, next[index]!];
  return next;
}

/** Validation messages keyed by path, such as `tiers.1.name`. */
export function errorsOf(values: RoutingValues): Map<string, string> {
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

/** A small text button for rows that need more than one action. */
export function Button({ label, a11y, onPress, disabled, theme, testID, tone }: {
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

/**
 * An on/off switch drawn like Paseo's own: a pressable with role "switch", a track and a thumb.
 * React Native's Switch renders an <input type="checkbox"> on web, which theme plugins such as
 * Chat Polish take for a text field and force to 32 px high, collapsing the card row around it.
 */
export function Toggle({ value, onValueChange, label, disabled, theme, testID }: {
  value: boolean;
  onValueChange(value: boolean): void;
  /** What a screen reader says. */
  label: string;
  disabled?: boolean;
  theme: Theme;
  testID?: string;
}) {
  return (
    <Pressable
      role="switch"
      aria-checked={value}
      accessibilityRole="switch"
      accessibilityState={{ checked: value, disabled: !!disabled }}
      accessibilityLabel={label}
      disabled={disabled}
      onPress={() => onValueChange(!value)}
      hitSlop={6}
      testID={testID}
      style={{ opacity: disabled ? 0.4 : 1 }}
    >
      <View
        style={{
          width: 40,
          height: 22,
          borderRadius: 11,
          padding: 2,
          justifyContent: "center",
          alignItems: value ? "flex-end" : "flex-start",
          backgroundColor: value ? theme.colors.statusSuccess : theme.colors.border,
        }}
      >
        <View style={{ width: 18, height: 18, borderRadius: 9, backgroundColor: "#ffffff", shadowColor: "#000", shadowOpacity: 0.2, shadowRadius: 1, shadowOffset: { width: 0, height: 1 } }} />
      </View>
    </Pressable>
  );
}

export function Buttons({ children }: { children: ReactNode }) {
  return <View style={{ flexDirection: "row", gap: 6, flexWrap: "wrap", justifyContent: "flex-end" }}>{children}</View>;
}

/** Why a tier's chats would fail or degrade, for the tab dot and the Overview row; null when fine. */
export function tierProblem(tier: Tier, values: RoutingValues, providers: ProviderMap | null, usage: UsageMap | null): string | null {
  const on = tier.entries.filter((entry) => entry.enabled);
  if (tier.entries.length > 0 && on.every((entry) => providerProblem(providers, entry.provider) !== null)) {
    return "No model in this tier can start.";
  }
  if (on.length > 0 && on.every((entry) => quotaState(usage, entry, thresholdOf(entry, values.quotaThreshold), { providers }).level === "over")) {
    return "Every model is over its usage limit.";
  }
  return null;
}

export interface SharedProps {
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
