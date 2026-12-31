import { describe, expect, it } from "vitest";
import { recoveryOf, RoutingValuesSchema, withRecovery } from "./settings";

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
