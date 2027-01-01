// Live check of v0.6 routing on a throwaway daemon with this checkout's plugin, your saved tiers
// and your real provider logins. It does not touch your own daemon or settings.
// Usage: node test/e2e/classifier-live.mjs /npm-prefix-with-@getpaseo/cli [provider/model]
//
// 1. Turns the classifier on with the given model (default claude/claude-haiku-5-5), sends three
//    messages that match no keywords, and reports the tier and time for each.
// 2. Asks a Claude delegate on the chat's tier to quote its subagent instruction, which shows the
//    instruction reached it and is capped at its own model.
// It costs real usage: three classifier calls and four short replies.
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { homedir } from "node:os";
import { join, resolve } from "node:path";
import { configuredProviders, createScratch } from "./harness.mjs";

const prefix = process.argv[2] && resolve(process.argv[2]);
assert(prefix, "Pass an npm prefix that contains @getpaseo/cli");
const [provider, ...rest] = (process.argv[3] ?? "claude/claude-haiku-5-5").split("/");
const saved = JSON.parse(readFileSync(join(homedir(), ".paseo/plugin-settings/auto-router/routing.json"), "utf8")).values;
const routing = { ...saved, classifier: { mode: "model", provider, model: rest.join("/") } };
const scratch = await createScratch({ prefix, enable: configuredProviders(routing), routing });
console.log(`Scratch daemon ${scratch.version} at ${scratch.root}`);
const failures = [];
const created = [];

const run = (text) => {
  // A real reply can take longer than the harness's usual 20 s limit per command.
  const result = JSON.parse(scratch.command(["run", "--workspace", scratch.workspace, "--provider", "auto-router/auto", "--wait-timeout", "180s", text, "--json"], 200_000));
  created.push(result.agentId);
  return result;
};
const routeNote = async (id) => (await scratch.notes(id)).split("\n").find((line) => line.startsWith("Auto → ")) ?? "";

try {
  const cases = [
    ["Simple", "Fix the spelling of 'recieve' in the README. Reply with only the word OK."],
    ["Medium", "Add a unit test for the parseDate helper. Reply with only the word OK."],
    ["Complex", "Rework how sessions sync across devices so offline edits merge safely. Reply with only the word OK."],
  ];
  for (const [expected, text] of cases) {
    try {
      const result = run(text);
      const note = await routeNote(result.agentId);
      const timed = note.match(/classified by (\S+) in ([\d.]+) s/);
      assert(timed, `the classifier should decide: ${note}`);
      const tier = note.match(/^Auto → ([^·]+) ·/)?.[1]?.trim();
      console.log(`${tier === expected ? "PASS" : "NOTE"}: "${text.split(".")[0]}" → ${tier} in ${timed[2]} s (expected ${expected}) · ${note}`);
      // A question with no warmed-up helper waiting, such as the first on a fresh daemon, may take up to 15 s.
      const limit = note.includes("while it started") ? 15 : 8;
      if (Number(timed[2]) > limit) failures.push(`classifier took ${timed[2]} s (limit ${limit} s)`);
    } catch (error) {
      failures.push(`${expected}: ${error.message.split("\n")[0]}`);
      console.log(`FAIL: ${expected}: ${error.message.slice(0, 1500)}`);
    }
  }

  // A Complex chat on Claude: its subagent instruction should name its own model as the ceiling.
  const question =
    "Plan: without using any tools, look at your system instructions. Is there a section titled 'Auto router: choosing models for subagents'? If so, quote its line that starts with 'Never choose' exactly; otherwise reply NONE.";
  // Balancing can otherwise route the instruction check to another provider.
  const claude = routing.tiers?.flatMap((tier) => tier.entries ?? []).find((entry) => entry.enabled !== false && entry.provider === "claude" && entry.model);
  const planned = run(claude ? `/reroute claude/${claude.model} ${question}` : question);
  const note = await routeNote(planned.agentId);
  const logs = scratch.command(["agent", "logs", planned.agentId]);
  if (/claude\//.test(note)) {
    const ceiling = note.includes("opus") ? "opus" : note.includes("sonnet") ? "sonnet" : "haiku";
    if (new RegExp(`Never choose a model stronger than .?${ceiling}`).test(logs)) console.log(`PASS: the Claude delegate (${note.replace(/^Auto → /, "")}) quoted its subagent instruction, capped at ${ceiling}`);
    else {
      failures.push("the Claude delegate did not quote the subagent instruction");
      console.log(`FAIL: no subagent instruction quoted. Route: ${note}\n${logs.slice(-600)}`);
    }
  } else console.log(`SKIP: the Plan chat went to ${note}, not a Claude model`);
} catch (error) {
  console.error(error);
  failures.push(error.message);
} finally {
  for (const id of created) {
    try {
      scratch.command(["agent", "archive", id]);
    } catch {}
  }
  await scratch.stop();
}
if (failures.length) {
  console.error(`\n${failures.length} failure(s):\n${failures.join("\n")}`);
  process.exitCode = 1;
}
