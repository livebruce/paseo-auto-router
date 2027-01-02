import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { once } from "node:events";
import test from "node:test";
import { checkAgent, configuredProviders, liveChecks, openBrowser, outOfUsage } from "./harness.mjs";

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

test("only a usage limit counts as out of usage", () => {
  for (const text of ["You’ve hit your usage limit. Try again at 1:39 PM.", "You've hit your 5-hour limit", "RESOURCE_EXHAUSTED: quota"]) assert(outOfUsage(new Error(text)), text);
  for (const text of ["Timed out waiting for codex's plan", "expected a move to codex/gpt", "login expired"]) assert(!outOfUsage(new Error(text)), text);
});

test("a provider out of usage blocks its checks, and the others still run", async () => {
  const before = process.exitCode;
  const lines = [];
  const checks = liveChecks({ log: (line) => lines.push(line), error: () => undefined });
  const ran = [];
  const run = (name, error) => async () => {
    ran.push(name);
    if (error) throw new Error(error);
  };
  try {
    assert.equal(await checks.check("first", ["codex"], run("first", "You’ve hit your usage limit")), false);
    assert.equal(await checks.check("second", ["claude", "codex"], run("second")), false);
    assert.equal(await checks.check("third", ["claude"], run("third")), true);
    checks.finish();
    assert.equal(process.exitCode, 3, "a blocked run is not a pass");
    await checks.check("fourth", ["claude"], run("fourth", "wrong answer"));
    checks.finish();
    assert.equal(process.exitCode, 1);
  } finally {
    process.exitCode = before;
  }
  assert.deepEqual(ran, ["first", "third", "fourth"]);
  assert.deepEqual(lines.map((line) => line.split(":")[0]), ["BLOCKED", "BLOCKED", "FAIL"]);
});

for (const signal of ["SIGINT", "SIGTERM", "SIGHUP"]) {
  test(`${signal} ends the scratch daemon with the suite`, async () => {
    const harness = new URL("harness.mjs", import.meta.url).href;
    const script = `
      import { spawn } from "node:child_process";
      import { endWithProcess } from ${JSON.stringify(harness)};
      const daemon = spawn(process.execPath, ["-e", "setInterval(() => {}, 1000)"], { detached: true, stdio: "ignore" });
      endWithProcess(() => daemon);
      console.log(daemon.pid);
      setInterval(() => {}, 1000);`;
    const suite = spawn(process.execPath, ["--input-type=module", "-e", script], { stdio: ["ignore", "pipe", "inherit"] });
    const pid = Number(String((await once(suite.stdout, "data"))[0]));
    const alive = () => {
      try {
        return process.kill(pid, 0);
      } catch {
        return false;
      }
    };
    assert(alive());
    suite.kill(signal);
    await once(suite, "exit");
    for (let wait = 0; wait < 100 && alive(); wait += 1) await new Promise((done) => setTimeout(done, 50));
    assert(!alive(), "the daemon is gone");
  });
}
