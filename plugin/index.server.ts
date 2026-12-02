import type { PluginServerContext } from "@getpaseo/plugin/server";
import { AUTO_PROVIDER_ID, routingSettings } from "./shared/settings";
import { AGENT_ID_ENV, createAutoProvider } from "./server/auto-provider";
import type { PaseoApi } from "./server/types";

export default function contribute(server: PluginServerContext) {
  const settings = server.registerSettings(routingSettings);
  // Provider connections receive no Paseo API or agent ID, so the open hook supplies both.
  let api: PaseoApi | undefined;
  const removeHook = server.addHook("agent.open.before", async ({ request }, context) => {
    if (request.provider !== AUTO_PROVIDER_ID) return;
    api = context.paseo;
    return { ...request, env: { ...request.env, [AGENT_ID_ENV]: request.agentId } };
  });
  server.registerProvider(
    createAutoProvider({
      host() {
        if (!api) throw new Error("Auto has not opened a Paseo agent yet");
        return api;
      },
      async readSettings() {
        const state = await settings.read();
        if (state.status === "invalid") {
          throw new Error(`Auto settings are invalid: ${state.error}. Open Settings → Plugins → Auto router to fix them.`);
        }
        return state.values;
      },
    }),
  );
  return removeHook;
}
