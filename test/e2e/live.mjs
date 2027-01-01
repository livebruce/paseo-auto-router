// Usage: node test/e2e/live.mjs /absolute/npm-prefix-with-@getpaseo/cli
// Uses your installed Claude Code and Codex logins. Sends about a dozen short prompts, two of them stopped early; it costs real usage.
import assert from "node:assert/strict";
import { existsSync, readFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { checkAgent, createScratch, liveChecks } from "./harness.mjs";

const prefix = process.argv[2] && resolve(process.argv[2]);
assert(prefix, "Pass an npm prefix that contains @getpaseo/cli");
const scratch = await createScratch({
  prefix,
  enable: ["claude", "codex"],
  routing: {
    tiers: [
      { id: "review", name: "Review", keywords: ["review"], pattern: "", entries: [{ id: "claude", provider: "claude", model: "" }] },
      { id: "default", name: "Default", keywords: [], pattern: "", entries: [{ id: "codex", provider: "codex", model: "" }] },
    ],
    defaultTierId: "default",
    setupBannerDismissed: true,
  },
});
const { json, command, eventually, workspace, timeline } = scratch;
console.log(`Paseo ${scratch.version}. Scratch directory: ${scratch.root}`);

const host = await scratch.hostClient();
const checks = liveChecks();
const inspect = (id) => json("agent", "inspect", id);
const allowed = [];
async function settle(id, label) {
  // Allow any permission the delegate asks for, then wait for the turn to end.
  return eventually(async () => {
    const agent = inspect(id);
    if (agent.PendingPermissions?.length) {
      allowed.push(...agent.PendingPermissions);
      console.log(`  ${label}: allowing ${agent.PendingPermissions.map((item) => item.tool ?? item.name).join(", ")}`);
      json("permit", "allow", id, "--all");
      return false;
    }
    const status = agent.Status.toLowerCase();
    if (status.includes("error")) checkAgent({ status: "error", lastError: (await host.fetchAgent({ agentId: id })).agent.lastError }, label);
    return status === "idle" ? agent : false;
  }, label, 600);
}
const turnsLogged = () =>
  readFileSync(join(scratch.home, "plugin-data/auto-router/routing.jsonl"), "utf8").trim().split("\n").map((line) => JSON.parse(line)).filter((event) => event.type === "turn");
const delegateOf = (autoId) => json("agent", "ls", "--global").map((agent) => agent.id ?? agent.Id).find((id) => inspect(id).ParentAgentId === autoId);
/** Stops a long answer, then checks that the same delegate takes the next message. */
async function stopAndGoOn(autoId, name, recall, expected) {
  const delegate = delegateOf(autoId);
  json("send", autoId, "--no-wait", "Without using tools, write a 1,500-word story about a lighthouse.");
  await eventually(() => inspect(delegate).Status.toLowerCase() === "running", `${name} to start`, 150);
  await new Promise((done) => setTimeout(done, 4_000));
  const began = Date.now();
  command(["agent", "stop", autoId]);
  await eventually(() => inspect(delegate).Status.toLowerCase() !== "running" && inspect(autoId).Status.toLowerCase() !== "running", `${name} to stop`, 100);
  const took = Date.now() - began;
  json("send", autoId, "--no-wait", recall);
  await settle(autoId, `${name} after Stop`);
  const all = await timeline(autoId);
  const reply = all.slice(all.findLastIndex((item) => item.type === "user_message")).filter((item) => item.type === "assistant_message").map((item) => item.text).join(" ");
  assert.match(reply, expected, `${name} should remember the earlier completed turn: ${reply}`);
  assert.equal(delegateOf(autoId), delegate, "the same delegate goes on");
  const [stopped, next] = turnsLogged().slice(-2);
  assert.deepEqual([stopped.outcome, next.outcome], ["stopped", "completed"]);
  assert(next.usage?.outputTokens > 0, `${name}'s usage should be logged: ${JSON.stringify(next)}`);
  console.log(`PASS LIVE: Stop ended ${name}'s answer in ${took} ms; the same session answered next, and the log has both turns: ${JSON.stringify(next.usage)}`);
}
const summary = (items) =>
  items.map((item) =>
    item.type === "assistant_message" ? `assistant(${item.text.length} chars): ${item.text.slice(0, 160).replace(/\n/g, " ")}`
      : item.type === "tool_call" ? `tool ${item.name} ${item.status}`
      : item.type === "notification" ? `note: ${item.message}`
      : item.type === "user_message" ? `user: ${item.text.slice(0, 80)}`
      : item.type,
  );

try {
  let autoId;
  // Back to each model. The question is answerable only from its own earlier session: the summary
  // it gets now starts after it left.
  const ask = async (label, text) => {
    json("send", autoId, "--no-wait", text);
    await settle(autoId, label);
    const all = await timeline(autoId);
    const turn = all.slice(all.findLastIndex((item) => item.type === "user_message"));
    console.log(summary(turn).join("\n"));
    return {
      notes: turn.filter((item) => item.type === "notification").map((item) => item.message).join("\n"),
      answer: turn.filter((item) => item.type === "assistant_message").map((item) => item.text).join("\n"),
    };
  };

  // Each check builds on the ones before it, so a real failure ends the run.
  const steps = [
    ["Claude by rule", ["claude"], async () => {
      const prompt = "Use your shell tool to run `ls -a` in the current directory, then reply in one short sentence with how many entries it printed.";
      const started = json("run", "--workspace", workspace, "--provider", "auto-router/auto", "--no-wait", `Please review this: ${prompt} Also remember the codeword PELICAN-42 for later, and do not repeat it now.`);
      autoId = started.agentId;
      await settle(autoId, "claude turn");
      const items = await timeline(autoId);
      console.log(summary(items).join("\n"));
      assert(items.some((item) => item.type === "notification" && /Auto → Review · claude( \(thinking: [^)]+\))? · matched “review”/.test(item.message)));
      assert(items.some((item) => item.type === "tool_call"), "Claude's tool call should appear in the Auto chat");
      const answer = items.filter((item) => item.type === "assistant_message").at(-1);
      assert(answer && answer.text.length > 10, "Claude's streamed answer should arrive whole");
      console.log("PASS LIVE: Auto routed to Claude Code by rule; tool call and streamed answer reached the Auto chat");
    }],
    ["Claude's permission request", ["claude"], async () => {
      // Paseo starts Claude in "auto" mode, where a classifier approves tools. "default" asks the user.
      const delegate = json("agent", "ls", "--global").find((agent) => inspect(agent.id ?? agent.Id).ParentAgentId === autoId);
      command(["agent", "mode", delegate.id ?? delegate.Id, "default"]);
      const marker = "auto-router-permission-check.txt";
      json("send", autoId, "--no-wait", `Use your shell tool to run \`touch ${marker}\` in the current directory, then reply "done".`);
      await eventually(() => inspect(autoId).PendingPermissions?.length, "Claude's permission request on Auto", 600);
      const pending = inspect(autoId).PendingPermissions;
      console.log("  pending on Auto:", JSON.stringify(pending).slice(0, 200));
      assert.equal(existsSync(join(scratch.cwd, marker)), false, "nothing may run before approval");
      await settle(autoId, "claude permission turn");
      assert(existsSync(join(scratch.cwd, marker)), "the approved command should have run");
      console.log("PASS LIVE: Claude's permission request appeared on Auto, and Allow let the command run");
    }],
    ["Stop on Claude", ["claude"], async () => {
      await stopAndGoOn(autoId, "Claude", "What codeword did I ask you to remember? Reply with only the codeword.", /PELICAN-42/);
    }],
    ["/reroute to Codex", ["claude", "codex"], async () => {
      json("send", autoId, "--no-wait", "/reroute codex In one sentence, what did the previous assistant say the entry count was? Also remember the colour TURQUOISE-7 for later, and do not repeat it now.");
      await settle(autoId, "codex turn");
      const items = await timeline(autoId);
      const after = items.slice(items.findIndex((item) => item.type === "user_message" && item.text.startsWith("/reroute")));
      console.log(summary(after).join("\n"));
      assert(after.some((item) => item.type === "notification" && /Auto → codex( \(thinking: [^)]+\))? · chosen with \/reroute/.test(item.message)));
      const codexAnswer = after.filter((item) => item.type === "assistant_message").at(-1);
      assert(codexAnswer && /\d/.test(codexAnswer.text), "Codex should answer from the handoff with the count");
      console.log("PASS LIVE: /reroute moved the chat to Codex, which answered from the handoff summary");
    }],
    ["Stop on Codex", ["codex"], async () => {
      await stopAndGoOn(autoId, "Codex", "What colour and number did I ask you to remember? Reply with only that value.", /TURQUOISE-7/);
    }],
    ["back to Claude", ["codex", "claude"], async () => {
      await ask("codex follow-up", "Reply with only the word OK.");
      const claudeAgain = await ask("claude again", "/reroute claude Without using tools, which codeword did I ask you to remember at the start? Reply with only the codeword.");
      assert.match(claudeAgain.notes, /continues its earlier session in this chat/);
      assert.match(claudeAgain.answer, /PELICAN-42/, "the summary for a returning model leaves out the first request");
      console.log("PASS LIVE: moving back to Claude reopened its archived session, which still knew the codeword");
    }],
    ["back to Codex", ["claude", "codex"], async () => {
      await ask("claude follow-up", "Reply with only the word OK.");
      const codexAgain = await ask("codex again", "/reroute codex Without using tools, which colour did I ask you to remember? Reply with only the colour and its number.");
      assert.match(codexAgain.notes, /continues its earlier session in this chat/);
      assert.match(codexAgain.answer, /TURQUOISE-7/);
      console.log("PASS LIVE: moving back to Codex reopened its archived session, which still knew the colour");
    }],
  ];
  for (const [name, providers, run] of steps) {
    await checks.check(name, providers, run);
    if (checks.counts.failed) break;
  }
  if (checks.counts.failed) console.error(scratch.failureContext());
} catch (error) {
  checks.report("live suite", error);
} finally {
  checks.finish();
  await scratch.stop();
}
