import { useEffect, useState } from "react";
import { usePaseo } from "@getpaseo/plugin/client";
import { providerMap, USAGE_TTL_MS, usageMap, type ProviderInfo, type ProviderMap, type UsageInfo, type UsageMap } from "../shared/catalog";

/** The host's providers and usage, kept current while the screen is open. */
export function useCatalog() {
  const paseo = usePaseo();
  const [providers, setProviders] = useState<ProviderMap | null>(null);
  const [usage, setUsage] = useState<UsageMap | null>(null);
  const [loadError, setLoadError] = useState<string | null>(null);
  useEffect(() => {
    let live = true;
    const load = () =>
      paseo.providers
        .snapshot()
        .then((snapshot) => {
          if (!live) return;
          setProviders(providerMap(snapshot.entries as unknown as ProviderInfo[]));
          setLoadError(null);
        })
        .catch((error: unknown) => live && setLoadError(error instanceof Error ? error.message : String(error)));
    void load();
    const unsubscribe = paseo.providers.subscribe(() => void load());
    const readUsage = () =>
      paseo.providers
        .listUsage()
        .then((result) => live && setUsage((last) => usageMap(result.providers as unknown as UsageInfo[], last)))
        // The last reading stays, with its age, until a later one succeeds.
        .catch(() => undefined);
    void readUsage();
    const timer = setInterval(readUsage, USAGE_TTL_MS);
    return () => {
      live = false;
      unsubscribe();
      clearInterval(timer);
    };
  }, [paseo]);
  return { providers, usage, loadError };
}
