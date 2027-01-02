/** What the settings screen's parts share: types, small buttons, validation and tier checks. */
import { type ReactNode, useCallback, useEffect, useRef, useState } from "react";
import { Pressable, Text, View } from "react-native";
import { type PluginSurfaceProps, type SettingsState } from "@getpaseo/plugin/client";
import { withSuggestions } from "../shared/suggest";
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

/** A second press this soon is a double-click on the first button, not an answer to the question it brought up. */
const CONFIRM_AFTER_MS = 800;
const CONFIRM_FOR_MS = 6_000;

/** For a button that deletes: the first press asks, and a later one within a few seconds does it. */
export function useConfirm(): { confirming: boolean; press(act: () => void): void } {
  const [confirming, setConfirming] = useState(false);
  const askedAt = useRef(0);
  useEffect(() => {
    if (!confirming) return;
    const done = setTimeout(() => setConfirming(false), CONFIRM_FOR_MS);
    return () => clearTimeout(done);
  }, [confirming]);
  const press = useCallback((act: () => void) => {
    if (!confirming) {
      askedAt.current = Date.now();
      setConfirming(true);
    } else if (Date.now() - askedAt.current >= CONFIRM_AFTER_MS) {
      setConfirming(false);
      act();
    }
  }, [confirming]);
  return { confirming, press };
}

interface WebElement {
  focus(): void;
  matches(selector: string): boolean;
  querySelector(selector: string): WebElement | null;
}
const FOCUSABLE = 'button:not([disabled]), input, textarea, [tabindex="0"]:not([aria-disabled="true"]):not([disabled])';

/**
 * Puts keyboard focus on the first of these parts that is there and can take it, once the screen has
 * changed. On the web, focus is lost when the control that had it goes away, moves or is disabled.
 */
export function focusSoon(...testIDs: string[]) {
  const { document } = globalThis as { document?: { querySelector(selector: string): WebElement | null } };
  if (!document) return;
  setTimeout(() => {
    for (const id of testIDs) {
      const found = document.querySelector(`[data-testid="${id}"]`);
      const target = found?.matches(FOCUSABLE) ? found : found?.querySelector(FOCUSABLE);
      if (target) return target.focus();
    }
  }, 0);
}

/** What keys do on the web in a view around a pressable, which itself knows only Enter unless it is a button. */
export const onKeys = (act: (key: string, testID: string | undefined) => (() => void) | undefined) => ({
  onKeyDown: (event: { key: string; target?: { dataset?: { testid?: string } }; preventDefault(): void }) => {
    const run = act(event.key, event.target?.dataset?.testid);
    if (!run) return;
    event.preventDefault();
    run();
  },
}) as object;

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
    <View {...onKeys((key) => (key === " " && !disabled ? () => onValueChange(!value) : undefined))}>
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
          // The border color is too faint to tell an off switch from the card.
          borderWidth: value ? 0 : 1.5,
          borderColor: theme.colors.foregroundMuted,
          paddingHorizontal: value ? 2 : 1.5,
          backgroundColor: value ? theme.colors.statusSuccess : "transparent",
        }}
      >
        <View style={value
          ? { width: 18, height: 18, borderRadius: 9, backgroundColor: "#ffffff", shadowColor: "#000", shadowOpacity: 0.2, shadowRadius: 1, shadowOffset: { width: 0, height: 1 } }
          : { width: 14, height: 14, borderRadius: 7, marginLeft: 1, backgroundColor: theme.colors.foregroundMuted }} />
      </View>
    </Pressable>
    </View>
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
  if (!tier.entries.length && tier.id === values.defaultTierId && providers?.size && !withSuggestions(values, [...providers.values()])) {
    return "Add a model, so chats have somewhere to go.";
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
  /** Phones and narrow windows: row actions move into the row's edit panel. */
  compact: boolean;
}
