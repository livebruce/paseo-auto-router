import assert from "node:assert/strict";
import test from "node:test";
import { checkAgent, configuredProviders, openBrowser } from "./harness.mjs";

test("a plan wait propagates the terminal provider error without retries", () => {
  assert.throws(() => checkAgent({ status: "error", lastError: "login expired" }, "plan"), { fatal: true, message: "plan: login expired" });
  const waiting = { status: "idle", pendingPermissions: [{ kind: "plan" }] };
  assert.equal(checkAgent(waiting, "plan"), waiting);
});

test("scratch providers follow enabled entries across tiers and the classifier", () => {
  assert.deepEqual(configuredProviders({
    tiers: [
      { entries: [{ provider: "codex" }, { provider: "pi", enabled: false }] },
      { name: "Empty" },
      { entries: [{ provider: "antigravity" }, { provider: "codex" }] },
    ],
    classifier: { mode: "model", provider: "claude" },
  }), ["codex", "antigravity", "claude"]);
});

for (const stage of ["launch", "newPage"]) {
  test(`stops the scratch daemon when ${stage} fails`, async () => {
    const closed = [];
    const scratch = { stop: async () => closed.push("daemon") };
    const fail = async () => { throw new Error("Chrome unavailable"); };
    const browser = { newPage: fail, close: async () => closed.push("browser") };
    await assert.rejects(openBrowser(scratch, { launch: stage === "launch" ? fail : async () => browser }), /Chrome unavailable/);
    assert.deepEqual(closed, stage === "launch" ? ["daemon"] : ["daemon", "browser"]);
  });
}

test("page setup preserves its error and closes Chrome even when daemon cleanup fails", async () => {
  let closed = false;
  const scratch = { stop: async () => { throw new Error("stop failed"); } };
  const browser = { newPage: async () => { throw new Error("page failed"); }, close: async () => { closed = true; } };
  await assert.rejects(openBrowser(scratch, { launch: async () => browser }), /page failed/);
  assert.equal(closed, true);
});
