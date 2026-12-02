import type { PluginServerContext } from "@getpaseo/plugin/server";
import { createFixtureProvider } from "./server/fixture-provider";

export default function contribute(server: PluginServerContext) {
  for (const id of ["fixture-planner", "fixture-builder", "fixture-broken"]) {
    server.registerProvider(createFixtureProvider(id));
  }
  return () => {};
}
