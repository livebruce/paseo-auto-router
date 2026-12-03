import { defineRpc } from "@getpaseo/plugin";
import { z } from "zod";
import { RoutingValuesSchema } from "./settings";

/** Runs the classifier once on a message from the settings screen's Try it box. */
export const tryClassifier = defineRpc({
  name: "classifier.try",
  input: z.object({ text: z.string().min(1).max(4_000), values: RoutingValuesSchema }),
  output: z.object({ tier: z.string().nullable(), reason: z.string(), ms: z.number() }),
});
