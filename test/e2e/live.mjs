// Usage: node test/e2e/live.mjs /absolute/npm-prefix-with-@getpaseo/cli
// Uses your installed Claude Code and Codex logins. Sends three short prompts; it costs real usage.
import assert from "node:assert/strict";
import { existsSync } from "node:fs";
import { join, resolve } from "node:path";
import { createScratch } from "./harness.mjs";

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
    if (status.includes("error")) throw Object.assign(new Error(`${label} failed: ${agent.LastError ?? JSON.stringify(agent)}`), { fatal: true });
    return status === "idle" ? agent : false;
  }, label, 600);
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
  const prompt = "Use your shell tool to run `ls -a` in the current directory, then reply in one short sentence with how many entries it printed.";
  const started = json("run", "--workspace", workspace, "--provider", "auto-router/auto", "--no-wait", `Please review this: ${prompt}`);
  const autoId = started.agentId;
  await settle(autoId, "claude turn");
  let items = await timeline(autoId);
  console.log(summary(items).join("\n"));
  assert(items.some((item) => item.type === "notification" && /Auto → Review · claude · matched “review”/.test(item.message)));
  assert(items.some((item) => item.type === "tool_call"), "Claude's tool call should appear in the Auto chat");
  const answer = items.filter((item) => item.type === "assistant_message").at(-1);
  assert(answer && answer.text.length > 10, "Claude's streamed answer should arrive whole");
  console.log("PASS LIVE: Auto routed to Claude Code by rule; tool call and streamed answer reached the Auto chat");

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

  json("send", autoId, "--no-wait", "/reroute codex In one sentence, what did the previous assistant say the entry count was?");
  await settle(autoId, "codex turn");
  items = await timeline(autoId);
  const after = items.slice(items.findIndex((item) => item.type === "user_message" && item.text.startsWith("/reroute")));
  console.log(summary(after).join("\n"));
  assert(after.some((item) => item.type === "notification" && /Auto → codex( \(thinking: [^)]+\))? · chosen with \/reroute/.test(item.message)));
  const codexAnswer = after.filter((item) => item.type === "assistant_message").at(-1);
  assert(codexAnswer && /\d/.test(codexAnswer.text), "Codex should answer from the handoff with the count");
  console.log("PASS LIVE: /reroute moved the chat to Codex, which answered from the handoff summary");
} catch (error) {
  console.error(error);
  console.error(scratch.failureContext());
  process.exitCode = 1;
} finally {
  await scratch.stop();
}
