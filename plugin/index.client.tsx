import type { PluginClientContext } from "@getpaseo/plugin/client";
import { RoutingSettings } from "./client/routing-settings";

export default function contribute(client: PluginClientContext) {
  const removeScreen = client.addSettingsScreen({
    id: "routing",
    title: "Routing",
    icon: "Route",
    Component: RoutingSettings,
  });
  const removeCommand = client.addCommandCenterItem({
    id: "configure-auto",
    title: "Configure Auto routing",
    icon: "Route",
    context: "global",
    onSelect({ openSettings }) {
      openSettings("routing");
    },
  });
  return () => {
    removeCommand();
    removeScreen();
  };
}
