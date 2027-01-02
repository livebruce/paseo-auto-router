import { SettingsSelect } from "@getpaseo/plugin/client/ui";
import { modelChoices, providerChoices, providerProblem, type ProviderMap } from "../shared/catalog";
import { type RoutingValues } from "../shared/settings";
import { canClassify } from "../shared/controls";
import { modelForLevel } from "../shared/suggest";
import { type SharedProps } from "./parts";

/** The providers whose models can classify, which takes a Plan mode. */
const classifiers = (providers: ProviderMap | null) => (providers ? providerChoices(providers).filter(canClassify) : []);

/** The first model that looks fast. */
function fastModel(providers: ProviderMap | null): { provider: string; model: string } | null {
  const choices = classifiers(providers);
  for (const provider of choices) {
    const model = modelForLevel(provider, 1);
    if (model) return { provider: provider.provider, model };
  }
  const first = choices.find((choice) => choice.status === "ready") ?? choices[0];
  return first ? { provider: first.provider, model: "" } : null;
}

/** The classifier as one choice: none, or a provider's model. */
export function ClassifierSelect({ values, providers, errors, change }: Pick<SharedProps, "values" | "providers" | "errors" | "change">) {
  const { classifier } = values;
  const choices = classifiers(providers);
  const options = choices.flatMap((choice) => {
    const name = choice.label ?? choice.provider;
    return [
      { label: `${name} · Provider default`, value: choice.provider },
      ...modelChoices(choice).models.map((model) => ({ label: `${name} · ${model.label ?? model.id}`, value: `${choice.provider}/${model.id}` })),
    ];
  });
  const fast = fastModel(providers);
  const suggested = fast ? options.findIndex((option) => option.value === (fast.model ? `${fast.provider}/${fast.model}` : fast.provider)) : -1;
  if (suggested >= 0) {
    const [option] = options.splice(suggested, 1);
    options.unshift({ ...option!, label: `${option!.label} (suggested)` });
  }
  const value = classifier.mode !== "model" ? "" : classifier.model ? `${classifier.provider}/${classifier.model}` : classifier.provider;
  if (value && !options.some((option) => option.value === value)) {
    const chosen = providers?.get(classifier.provider);
    const problem = providerProblem(providers, classifier.provider) ?? (chosen && !canClassify(chosen) ? "has no Plan mode, so it cannot classify" : null);
    options.push({ label: `${value} (${problem ?? "not in your list"})`, value });
  }
  return (
    <SettingsSelect
      label="Classifier model"
      hint={
        value
          ? "Sorts a new chat's first message when it matches no keywords, or those of several tiers. That message's text (up to 2,000 characters, no images or attachments) goes to this model through your login, in a fresh session each time. It adds about a second; after 8 s (15 s while a session warms up) the chat uses the first tier that matched, or the default tier. A small, fast model works best."
          : "Messages that match no keywords go to the default tier. When several tiers match, the first wins. Pick a model to have it sort those."
      }
      value={value}
      options={[{ label: "None (keywords only)", value: "" }, ...options]}
      onValueChange={(next) => {
        const [provider = "", ...model] = next.split("/");
        change((current) => ({
          ...current,
          // Turning it off keeps the model, for the settings' Try it box and for turning it on again.
          classifier: next ? { mode: "model", provider, model: model.join("/") } : { ...current.classifier, mode: "keywords" },
        }));
      }}
      error={errors.get("classifier.provider")}
      testID="auto-router-classifier"
    />
  );
}
