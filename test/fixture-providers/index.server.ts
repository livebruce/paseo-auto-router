import { z } from "zod";
import type { PluginServerContext } from "@getpaseo/plugin/server";
import { createFixtureProvider } from "./server/fixture-provider";

export default function contribute(server: PluginServerContext) {
  for (const id of ["fixture-planner", "fixture-builder", "fixture-broken"]) {
    server.registerProvider(createFixtureProvider(id));
  }
  // fixture-builder reports a 5-hour window at 60%, so the tests can push it over a limit.
  server.registerUsageSource({
    id: "fixture-builder",
    label: "fixture-builder (test)",
    providers: ["fixture-builder"],
    input: z.object({}),
    async discover() {
      return [{ key: "fixture", label: "Fixture account", provider: "fixture-builder", input: {} }];
    },
    async fetch() {
      return {
        status: "available",
        planLabel: "Fixture",
        windows: [{ id: "five_hour", label: "5-hour", shortLabel: "5h", usedPct: 60, remainingPct: 40, durationSeconds: 18_000 }],
      };
    },
  });
  return () => {};
}
