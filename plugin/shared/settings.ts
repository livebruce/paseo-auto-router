import { defineSettings } from "@getpaseo/plugin";
import { z } from "zod";

export const AUTO_PROVIDER_ID = "auto-router";

/** `provider` or `provider/model`, the same form `paseo run --provider` accepts. */
export const TARGET_PATTERN = /^[a-z][a-z0-9._-]*(\/\S+)?$/;

export function isValidPattern(pattern: string): boolean {
  try {
    new RegExp(pattern, "i");
    return true;
  } catch {
    return false;
  }
}

const target = z
  .string()
  .trim()
  .regex(TARGET_PATTERN, "Use provider or provider/model, for example codex/gpt-5.5")
  .refine((value) => value.split("/")[0] !== AUTO_PROVIDER_ID, "Auto cannot route to itself");

export const RouteRuleSchema = z.object({
  id: z.string().min(1),
  label: z.string().trim().min(1, "Name the rule").max(60),
  pattern: z.string().min(1, "Enter a pattern").refine(isValidPattern, "Enter a valid regular expression"),
  target,
});

export const RoutingValuesSchema = z.object({
  /** Checked in order against the first message; every match is tried before the default. */
  rules: z.array(RouteRuleSchema).max(20).default([]),
  /** Used when no rule matches. Empty means Auto is not configured yet. */
  defaultTarget: z.union([target, z.literal("")]).default(""),
  /** Tried in order when every earlier candidate fails to start. */
  fallbacks: z.array(target).max(5).default([]),
  /** Targets skipped for a message that carries images. */
  textOnlyTargets: z.array(target).max(20).default([]),
  /** Largest handoff summary sent to a replacement delegate. */
  handoffBudgetChars: z.number().int().min(2_000).max(100_000).default(24_000),
});

export type RouteRule = z.infer<typeof RouteRuleSchema>;
export type RoutingValues = z.infer<typeof RoutingValuesSchema>;

export const routingSettings = defineSettings({
  id: "routing",
  scope: "host",
  version: 1,
  schema: RoutingValuesSchema,
});
