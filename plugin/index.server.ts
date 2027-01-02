import { rm } from "node:fs/promises";
import { dirname, join } from "node:path";
import type { PluginServerContext } from "@getpaseo/plugin/server";
import { AUTO_PROVIDER_ID, routingSettings } from "./shared/settings";
import { createAutoProvider } from "./server/auto-provider";
import { AGENT_ID_ENV, chatEnv, DELEGATE_ENV, DELEGATE_METADATA_KEY, delegateRoute, markChat } from "./server/convert";
import { classify, closeClassifiers, sweepClassifiers, warmClassifier } from "./server/classifier";
import { arrivals, chatsOnAuto, rises, summarize } from "./shared/activity";
import { clearActivity, matchRoute, readActivity, tryClassifier } from "./shared/rpc";
import { KEEPS_CONVERSATION, matchTier, setPatternTester, TURNS_FOR_MS, undecidedFallback } from "./shared/routing";
import { createPatternTester } from "./server/pattern";
import { QuotaLedger } from "./server/ledger";
import { QuotaPace } from "./server/pace";
import { Outages } from "./server/outages";
import { spentQuotas } from "./server/spent";
import { sweepReviewers } from "./server/review";
import { reopenChats } from "./server/pickup";
import { Unfinished } from "./server/unfinished";
import { createRouteLog, routeLogPath } from "./server/route-log";
import { providerMap, type ProviderInfo } from "./shared/catalog";
import { subagentInstruction } from "./shared/subagents";
import type { PaseoApi } from "./server/types";

export default function contribute(server: PluginServerContext) {
  // Tier patterns run only with a time limit, so a slow one cannot stall the daemon.
  setPatternTester(createPatternTester());
  const settings = server.registerSettings(routingSettings);
  const log = createRouteLog();
  const ledger = new QuotaLedger(async () => arrivals(await log.read(), Date.now() - TURNS_FOR_MS));
  const pace = new QuotaPace(async () => rises(await log.read(), Date.now() - TURNS_FOR_MS));
  const outages = new Outages();
  const unfinished = new Unfinished(join(dirname(routeLogPath()), "unfinished.json"));
  /** Chats Auto routes, to notice when the user moves one to another provider. */
  const onAuto = new Set<string>();
  const earlierChats = log.read().then((entries) => void chatsOnAuto(entries).forEach((chat) => onAuto.add(chat)), () => undefined);
  // Copies of workspaces for reviews. Any left there are from reviews that a restart ended.
  const reviewsDir = join(dirname(routeLogPath()), "reviews");
  void rm(reviewsDir, { recursive: true, force: true }).catch(() => undefined);
  // Provider connections receive no Paseo API or agent ID, so the open hook supplies both.
  let api: PaseoApi | undefined;
  const providersOf = async (paseo: PaseoApi) => {
    const snapshot = await paseo.providers.snapshot().catch(() => null);
    return snapshot ? providerMap(snapshot.entries as ProviderInfo[]) : null;
  };
  // A classifier helper takes several seconds to start, so it starts before the first chat needs it:
  // when the daemon reopens its agents, and whenever the settings change.
  let stopped = false;
  const warm = async (state: Awaited<ReturnType<typeof settings.read>> | null) => {
    if (!api || !state || state.status === "invalid" || state.values.classifier.mode !== "model") return;
    // At daemon start the providers are still loading; try for up to a minute.
    for (let attempt = 0; attempt < 30 && !stopped; attempt += 1) {
      if (warmClassifier(api, state.values, await providersOf(api))) return;
      await new Promise((done) => setTimeout(done, 2_000));
    }
  };
  // Models work on while the plugin is reloaded, so the chats they belong to follow them again.
  let reopening = false;
  const reopen = async (paseo: PaseoApi) => {
    if (reopening) return;
    reopening = true;
    // Paseo registers the Auto provider only once this plugin has started.
    for (let attempt = 0; attempt < 15 && !stopped; attempt += 1) {
      await new Promise((done) => setTimeout(done, 1_000));
      if (!stopped && (await reopenChats(paseo, unfinished.asking()).catch(() => false))) return;
    }
  };
  // Paseo 0.23 gives plugins its API at once; before that, the first agent that opens brings it.
  const own = (server as { paseo?: PaseoApi }).paseo;
  if (own) void reopen(own);
  const removeSubscription = settings.subscribe((state) => warm(state).catch(() => undefined));
  const removeCreateHook = server.addHook("agent.create.before", async ({ request }) => markChat(request));
  const removeHook = server.addHook("agent.open.before", async ({ request }, context) => {
    if (!api) {
      api = context.paseo;
      const paseo = api;
      void reopen(paseo);
      void sweepReviewers(paseo, reviewsDir).catch(() => undefined);
      void sweepClassifiers(paseo)
        .catch(() => undefined)
        .then(() => settings.read())
        .then(warm)
        .catch(() => undefined);
    }
    await earlierChats;
    if (request.provider === AUTO_PROVIDER_ID) {
      api = context.paseo;
      onAuto.add(request.agentId);
      // Another plugin can change a delegate's provider to Auto after Auto asked for a real one.
      // Only this hook sets the flag, so a value the launch already carried is dropped.
      const { [DELEGATE_ENV]: _carried, ...env } = chatEnv(request.env, request.metadata);
      const delegated: Record<string, string> = delegateRoute(request.metadata[DELEGATE_METADATA_KEY], null) ? { [DELEGATE_ENV]: "1" } : {};
      return { ...request, env: { ...env, ...delegated, [AGENT_ID_ENV]: request.agentId } };
    }
    // An Auto delegate learns how to pick its subagents' models.
    if (request.purpose !== "interactive") return;
    if (onAuto.delete(request.agentId)) log.record({ type: "left", chat: request.agentId, to: request.provider });
    const route = delegateRoute(request.metadata[DELEGATE_METADATA_KEY], request.title, request.labels);
    if (!route) return;
    const state = await settings.read().catch(() => null);
    if (!state || state.status === "invalid") return;
    const instruction = subagentInstruction({ values: state.values, ...route });
    if (!instruction) return;
    return { ...request, appendSystemPrompt: [...(request.appendSystemPrompt ?? []), instruction] };
  });
  // The screen sends its current values, so a model chosen but not yet saved can be tried.
  server.handle(tryClassifier, async ({ text, values }, { paseo }) => {
    const providers = await providersOf(paseo);
    const verdict = await classify({ api: paseo, values: { ...values, classifier: { ...values.classifier, mode: "model" } }, providers, text, purpose: "try", fallback: undecidedFallback(matchTier(values, text)) });
    return { tier: verdict.tier?.name ?? null, reason: verdict.reason, ms: verdict.ms };
  });
  server.handle(matchRoute, async ({ text, values }) => {
    const matched = matchTier(values, text);
    return { tierId: matched.tier.id, reason: matched.reason, alsoMatched: matched.alsoMatched.map((tier) => tier.id), slow: matched.slow.map((tier) => tier.id), arrivals: ledger.list(), paces: pace.list(), troubled: values.onOutage === "off" ? [] : outages.recent(), spent: spentQuotas.recent() };
  });
  server.handle(readActivity, async () => {
    const state = await settings.read();
    if (state.status === "invalid") throw new Error(`Auto settings are invalid: ${state.error}`);
    return summarize(await log.read(), state.values);
  });
  server.handle(clearActivity, async () => {
    await log.clear();
    ledger.clear();
    pace.clear();
    return {};
  });
  server.registerProvider(
    createAutoProvider({
      record: log.record,
      ledger,
      pace,
      outages,
      reviewsDir,
      unfinished,
      // The end-to-end tests name their fixture providers here.
      keepsConversation: new Set([...KEEPS_CONVERSATION, ...(process.env.AUTO_ROUTER_KEEPS_CONVERSATION?.split(",") ?? [])]),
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
  return () => {
    stopped = true;
    removeCreateHook();
    removeHook();
    removeSubscription();
    closeClassifiers();
    setPatternTester(null);
    return Promise.all([log.flush(), unfinished.flush()]).then(() => undefined);
  };
}
