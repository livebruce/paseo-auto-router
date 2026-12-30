import { SettingsCard, SettingsSection, SettingsSelect } from "@getpaseo/plugin/client/ui";
import { modelChoices, providerChoices, providerProblem, type ProviderMap } from "../shared/catalog";
import { type RoutingValues } from "../shared/settings";
import { type SharedProps } from "./parts";

/** The first model that looks fast, in the order Paseo picks its own helper model. */
function fastModel(providers: ProviderMap | null): { provider: string; model: string } | null {
  const choices = providers ? providerChoices(providers) : [];
  for (const hint of ["haiku", "mini", "flash", "fast"]) {
    for (const provider of choices) {
      const model = modelChoices(provider).models.find((candidate) => candidate.id.toLowerCase().includes(hint));
      if (model) return { provider: provider.provider, model: model.id };
    }
  }
  const first = choices.find((choice) => choice.status === "ready") ?? choices[0];
  return first ? { provider: first.provider, model: "" } : null;
}

export function ClassifierSection({ values, providers, errors, change }: Pick<SharedProps, "values" | "providers" | "errors" | "change">) {
  const { classifier } = values;
  const provider = providers?.get(classifier.provider);
  const { models } = modelChoices(provider);
  const modelOptions = [{ label: "Provider default", value: "" }, ...models.map((model) => ({ label: model.label ?? model.id, value: model.id }))];
  if (classifier.model && !models.some((model) => model.id === classifier.model)) modelOptions.push({ label: `${classifier.model} (not in your list)`, value: classifier.model });
  const providerOptions = (providers ? providerChoices(providers) : []).map((choice) => ({ label: choice.label ?? choice.provider, value: choice.provider }));
  if (classifier.provider && !providerOptions.some((option) => option.value === classifier.provider)) {
    providerOptions.push({ label: `${classifier.provider} (${providerProblem(providers, classifier.provider) ?? "unavailable"})`, value: classifier.provider });
  }
  const set = (patch: Partial<RoutingValues["classifier"]>) => change((current) => ({ ...current, classifier: { ...current.classifier, ...patch } }));
  return (
    <SettingsSection
      title="Classifier"
      info="Keywords decide first. With a model chosen, a new chat's first message that matches no keywords, or those of several tiers, is sorted by that model."
    >
      <SettingsCard>
        <SettingsSelect
          label="Sort undecided messages with"
          hint={
            classifier.mode === "model"
              ? "The first message's text (up to 2,000 characters, no images or attachments) goes to this model through your login. Each message gets a fresh session, so the model never sees another chat's message. It adds about a second; after 8 s (15 s while a session warms up) the chat uses the first tier that matched, or the default tier."
              : "Messages that match no keywords go to the default tier. When several tiers match, the first wins."
          }
          value={classifier.mode}
          options={[
            { label: "Keywords only", value: "keywords" },
            { label: "A model", value: "model" },
          ]}
          onValueChange={(mode) => {
            if (mode === "model" && !classifier.provider) {
              const pick = fastModel(providers);
              set({ mode, ...(pick ?? {}) });
            } else set({ mode });
          }}
          testID="auto-router-classifier-mode"
        />
        {classifier.mode === "model" ? (
          <>
            <SettingsSelect
              label="Provider"
              value={classifier.provider}
              options={providerOptions}
              onValueChange={(value) => set({ provider: value, model: "" })}
              error={errors.get("classifier.provider")}
              testID="auto-router-classifier-provider"
            />
            <SettingsSelect
              label="Model"
              hint="A small, fast model works best. It runs in Plan mode at its lowest thinking level."
              value={classifier.model}
              options={modelOptions}
              onValueChange={(model) => set({ model })}
              testID="auto-router-classifier-model"
            />
          </>
        ) : null}
      </SettingsCard>
    </SettingsSection>
  );
}
