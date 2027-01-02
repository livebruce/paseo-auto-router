import { defineRpc } from "@getpaseo/plugin";
import { z } from "zod";
import { ActivitySchema } from "./activity";
import { RoutingValuesSchema } from "./settings";

/** Runs the classifier once on a message from the settings screen's Try it box. */
export const tryClassifier = defineRpc({
  name: "classifier.try",
  input: z.object({ text: z.string().min(1).max(4_000), values: RoutingValuesSchema }),
  output: z.object({ tier: z.string().nullable(), reason: z.string(), ms: z.number() }),
});

/**
 * Matches a message against the tiers on the daemon, for the settings screen's Try it box. Only the
 * daemon runs tier patterns, because only it can stop one that runs too long. It also says which
 * quotas recent chats went to and how fast they fill, which a tier that balances quotas goes by, and
 * which providers had an outage lately, which go last.
 */
export const matchRoute = defineRpc({
  name: "routing.match",
  input: z.object({ text: z.string().min(1).max(20_000), values: RoutingValuesSchema }),
  output: z.object({ tierId: z.string(), reason: z.string(), alsoMatched: z.array(z.string()), slow: z.array(z.string()), arrivals: z.array(z.object({ quota: z.string(), at: z.number() })), paces: z.array(z.object({ quota: z.string(), window: z.string(), perHour: z.number() })), troubled: z.array(z.string()), spent: z.array(z.string()) }),
});

/** The routing log's last 30 days, counted on the daemon. The entries themselves stay there. */
export const readActivity = defineRpc({ name: "activity.read", input: z.object({}), output: ActivitySchema });

/** Deletes the routing log. */
export const clearActivity = defineRpc({ name: "activity.clear", input: z.object({}), output: z.object({}) });
