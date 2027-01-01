import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { z } from "zod";
import type { PluginServerContext } from "@getpaseo/plugin/server";
import { createFixtureProvider } from "./server/fixture-provider";

/** Usage a test sets while the daemon is down: `{ "<provider>": { "usedPct": 92, "resetsAt": "…" } }`. */
function usageOverride(id: string): { usedPct?: number; resetsAt?: string } {
  const path = join(process.env.PASEO_HOME ?? "", "fixture-usage.json");
  return process.env.PASEO_HOME && existsSync(path) ? (JSON.parse(readFileSync(path, "utf8"))[id] ?? {}) : {};
}

export default function contribute(server: PluginServerContext) {
  for (const id of ["fixture-planner", "fixture-builder", "fixture-broken", "fixture-spare"]) {
    server.registerProvider(createFixtureProvider(id));
  }
  // The spare has known headroom when a test puts the builder over its limit.
  for (const [id, usedPct] of [["fixture-builder", 60], ["fixture-spare", 10]] as const) {
    server.registerUsageSource({
      id,
      label: `${id} (test)`,
      providers: [id],
      input: z.object({}),
      async discover() {
        return [{ key: "fixture", label: "Fixture account", provider: id, input: {} }];
      },
      async fetch() {
        const { usedPct: used = usedPct, resetsAt } = usageOverride(id);
        return {
          status: "available",
          planLabel: "Fixture",
          windows: [{ id: "five_hour", label: "5-hour", shortLabel: "5h", usedPct: used, remainingPct: 100 - used, durationSeconds: 18_000, ...(resetsAt ? { resetsAt } : {}) }],
        };
      },
    });
  }
  server.registerUsageSource({
    id: "fixture-planner",
    label: "fixture-planner (manual test)",
    providers: ["fixture-planner"],
    refresh: "manual",
    input: z.object({}),
    async discover() {
      const { usedPct } = usageOverride("fixture-planner");
      return usedPct === undefined ? [] : [{ key: "fixture", label: "Fixture account", provider: "fixture-planner", input: {} }];
    },
    async fetch() {
      const { usedPct = 15, resetsAt } = usageOverride("fixture-planner");
      return {
        status: "available",
        planLabel: "Fixture",
        windows: [{ id: "five_hour", label: "5-hour", shortLabel: "5h", usedPct, remainingPct: 100 - usedPct, durationSeconds: 18_000, ...(resetsAt ? { resetsAt } : {}) }],
      };
    },
  });
  // Stands in for a plugin that rewrites every delegate to Auto while `fixture-rewrite` exists.
  // It stops after a few, so a missing guard fails the test instead of flooding the daemon.
  let rewrites = 0;
  server.addHook("agent.create.before", async ({ request }) => {
    if (!existsSync(join(process.env.PASEO_HOME ?? "", "fixture-rewrite")) || !request.metadata?.["auto-router.delegate"] || rewrites >= 5) return;
    rewrites += 1;
    return { ...request, config: { ...request.config, provider: "auto-router", model: "auto", modeId: undefined, thinkingOptionId: undefined, options: undefined } };
  });
  return () => {};
}
