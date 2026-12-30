/**
 * Who made a model. A provider can offer several makers' models, as Antigravity does with Claude, so
 * the provider alone does not say whether two models are independent of each other.
 */
import { modelIdOf, modelOf, type ProviderMap } from "./catalog";

const MAKERS: ReadonlyArray<readonly [RegExp, string]> = [
  [/claude|\b(?:opus|sonnet|haiku|fable)\b/, "Anthropic"],
  [/gemini|gemma/, "Google"],
  [/deepseek/, "DeepSeek"],
  [/qwen|qwq/, "Alibaba"],
  [/kimi|moonshot/, "Moonshot AI"],
  [/\bglm\b/, "Z.ai"],
  [/mistral|devstral|codestral|magistral/, "Mistral"],
  [/grok/, "xAI"],
  [/minimax/, "MiniMax"],
  [/llama/, "Meta"],
  [/\bgpt\b|codex|\bo[1-9]\b/, "OpenAI"],
];
/** Providers that run only their own maker's models, for a model whose name does not say. */
const OWN: Readonly<Record<string, string>> = { claude: "Anthropic", codex: "OpenAI", muse: "Meta" };

/** The maker of `provider/model`, or null when Auto cannot tell. */
export function makerOf(target: string, providers?: ProviderMap | null): string | null {
  const provider = target.split("/", 1)[0]!;
  const model = (modelIdOf(target) || modelOf(providers?.get(provider), "")?.id || "").toLowerCase();
  // An ID such as `anthropic/claude-x` or `deepseek-r1-distill-llama` names the model in its last part, first.
  const name = model.split("/").at(-1)!;
  let best: { at: number; maker: string } | undefined;
  for (const [pattern, maker] of MAKERS) {
    const at = name.search(pattern);
    if (at >= 0 && (!best || at < best.at)) best = { at, maker };
  }
  return best?.maker ?? OWN[provider] ?? null;
}
