import { describe, expect, it } from "vitest";
import { recoveryOf, RoutingValuesSchema, savable, withRecovery } from "./settings";

describe("recovery", () => {
  it.each([
    [{}, "ask"],
    [{ askOnQuota: true }, "ask"],
    [{ onOutage: "off" }, "off"],
    [{ onOutage: "off", askOnQuota: true }, "ask"],
    [{ resumeOnQuota: true, onOutage: "off" }, "auto"],
    [{ onOutage: "auto" }, "auto"],
  ] as const)("is worked out from 1.7's settings %o as %s", (saved, choice) => {
    expect(recoveryOf(RoutingValuesSchema.parse(saved))).toBe(choice);
  });

  it.each(["off", "ask", "auto"] as const)("keeps %s for 1.7, which drops the new value", (choice) => {
    const { recovery: _dropped, ...older } = RoutingValuesSchema.parse(withRecovery(choice));
    expect(recoveryOf(older)).toBe(choice);
  });
});

describe("savable", () => {
  const entry = { id: "e", provider: "claude", model: "opus" };
  const saved = RoutingValuesSchema.parse({
    tiers: [{ id: "a", name: "Docs", keywords: ["docs"], pattern: "docs?", entries: [entry] }, { id: "b", name: "Rest", keywords: [], pattern: "", entries: [] }],
    defaultTierId: "b", handoffBudgetChars: 24_000,
  });
  const edit = (change: Record<string, unknown>, tier: Record<string, unknown> = {}) => ({ ...saved, ...change, tiers: [{ ...saved.tiers[0]!, ...tier }, saved.tiers[1]!] }) as typeof saved;

  it("takes right values as they are", () => {
    expect(savable(edit({ quotaThreshold: 50 }), saved)).toMatchObject({ values: { quotaThreshold: 50 }, problems: [] });
  });

  it("keeps a wrong field as it was saved, names it and takes every other change", () => {
    const { values, problems } = savable(edit({ quotaThreshold: 50, handoffBudgetChars: 1 }, { name: "Writing", pattern: "(" }), saved);
    expect(values).toMatchObject({ quotaThreshold: 50, handoffBudgetChars: 24_000, tiers: [{ name: "Writing", pattern: "docs?" }, { name: "Rest" }] });
    expect(problems.map(({ path, tierId }) => [path, tierId]).sort()).toEqual([["handoffBudgetChars", undefined], ["tiers.0.pattern", "a"]]);
    expect(problems.find(({ tierId }) => tierId)).toMatchObject({ field: "Regular expression", message: "Enter a valid regular expression" });
  });

  it("finds the saved tier by its ID, also after the tiers were put in another order", () => {
    const moved = { ...saved, tiers: [saved.tiers[1]!, { ...saved.tiers[0]!, pattern: "(" }] };
    expect(savable(moved, saved)).toMatchObject({ values: { tiers: [{ id: "b", pattern: "" }, { id: "a", pattern: "docs?" }] }, problems: [{ path: "tiers.1.pattern", tierId: "a" }] });
  });

  it("says how many keywords are too many in plain words", () => {
    const { values, problems } = savable(edit({}, { keywords: Array.from({ length: 41 }, (_, index) => `word${index}`) }), saved);
    expect(values?.tiers[0]!.keywords).toEqual(["docs"]);
    expect(problems.map(({ message }) => message)).toEqual(["Use 40 keywords or fewer"]);
  });

  it("saves nothing when a new tier has a wrong field and was never saved", () => {
    const added = { ...saved, tiers: [...saved.tiers, { ...saved.tiers[1]!, id: "new", name: "New", pattern: "(" }] };
    expect(savable(added, saved)).toMatchObject({ values: null, problems: [{ tierId: "new" }] });
  });
});
