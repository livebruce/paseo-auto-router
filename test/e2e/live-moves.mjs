// Usage: node test/e2e/live-moves.mjs /absolute/npm-prefix-with-@getpaseo/cli
// Uses your installed Claude Code and Codex logins; it costs real usage (about a dozen short prompts).
// Checks moves inside one provider and plans approved through Auto. On Paseo before 0.23 a move
// passes on a summary, and the model that planned builds.
import assert from "node:assert/strict";
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { createScratch } from "./harness.mjs";

const prefix = process.argv[2] && resolve(process.argv[2]);
assert(prefix, "Pass an npm prefix that contains @getpaseo/cli");
const MODELS = { claude: ["claude-opus-5-6", "claude-sonnet-5-6"], codex: ["gpt-6.2-sol", "gpt-6-luna"] };
const entry = (provider, model) => ({ id: model, provider, model, thinking: "low" });
const scratch = await createScratch({
  prefix,
  enable: ["claude", "codex"],
  routing: {
    tiers: [
      { id: "claude", name: "Hard Claude", keywords: ["claudely"], entries: [entry("claude", MODELS.claude[0])] },
      { id: "codex", name: "Hard Codex", keywords: ["codexly"], entries: [entry("codex", MODELS.codex[0])] },
      { id: "build", name: "Build", keywords: [], entries: [entry("claude", MODELS.claude[1]), entry("codex", MODELS.codex[1])] },
    ],
    defaultTierId: "build",
    afterPlan: "ask",
    setupBannerDismissed: true,
  },
});
const { json, eventually, workspace, timeline } = scratch;
const keeps = Number(scratch.version.split(".")[1]) >= 23;
console.log(`Paseo ${scratch.version}. Scratch directory: ${scratch.root}`);
const host = await scratch.hostClient();
const agentOf = async (id) => (await host.fetchAgent({ agentId: id })).agent;
const childOf = (autoId) => json("agent", "ls", "--global").map((agent) => agent.id ?? agent.Id).find((id) => json("agent", "inspect", id).ParentAgentId === autoId);
const lastTurn = async (id) => {
  const all = await timeline(id);
  const turn = all.slice(all.findLastIndex((item) => item.type === "user_message"));
  const text = (type, key) => turn.filter((item) => item.type === type).map((item) => item[key]).join("\n");
  return { notes: text("notification", "message"), answer: text("assistant_message", "text") };
};
const idle = (id, label) =>
  eventually(async () => {
    const agent = await agentOf(id);
    if (agent.status === "error") throw Object.assign(new Error(`${label}: ${agent.lastError}`), { fatal: true });
    if (agent.pendingPermissions?.length) await host.respondToPermission(id, agent.pendingPermissions[0].id, { behavior: "allow" });
    return agent.status === "idle" && !agent.pendingPermissions?.length;
  }, label, 600);
const run = (word, text, mode) =>
  json("run", "--workspace", workspace, "--provider", "auto-router/auto", ...(mode ? ["--mode", mode] : []), "--no-wait", `(${word}) ${text}`).agentId;

async function movesInside(provider) {
  const secret = `HERON-${Math.floor(Math.random() * 9000 + 1000)}`;
  writeFileSync(join(scratch.cwd, `${provider}-notes.txt`), `${secret}\n`);
  const id = run(`${provider}ly`, `Run \`cat ${provider}-notes.txt\` with your shell tool and print its whole output so that you read it yourself. Then reply with only the last digit. Do not repeat the rest unless I ask.`);
  await idle(id, `${provider}'s first turn`);
  // Codex can run a command in a script that keeps the output from the model, so it is asked to read it.
  assert.match((await lastTurn(id)).answer, new RegExp(`${secret.at(-1)}\\D*$`), `${provider} should have read the file`);
  const delegate = childOf(id);
  json("send", id, "--no-wait", `/reroute ${provider}/${MODELS[provider][1]} Without using tools: what exactly did \`cat ${provider}-notes.txt\` print? Reply with only that.`);
  await idle(id, `${provider}'s move`);
  const moved = await lastTurn(id);
  if (!keeps) {
    assert.match(moved.notes, /summary of this chat/);
    return console.log(`PASS LIVE: ${provider} moved with a summary on this host`);
  }
  const agent = await agentOf(delegate);
  assert.match(moved.notes, /whole conversation/, moved.notes);
  assert.equal(agent.model, MODELS[provider][1]);
  assert(!agent.archivedAt);
  assert.match(moved.answer, new RegExp(secret), `${provider} should know what only a tool printed: ${moved.answer}`);
  await host.setAgentThinkingOption(id, "medium");
  await eventually(async () => (await agentOf(delegate)).thinkingOptionId === "medium", `${provider}'s thinking to change`);
  json("send", id, "--no-wait", `Without using tools: what did \`cat ${provider}-notes.txt\` print? Reply with only that.`);
  await idle(id, `${provider} after the thinking change`);
  assert.match((await lastTurn(id)).answer, new RegExp(secret));
  assert.equal((await agentOf(delegate)).thinkingOptionId, "medium");
  console.log(`PASS LIVE: ${provider} changed model, then thinking, in one session and still knew what only a tool had printed`);
}

async function buildsAPlan(provider) {
  const file = join(scratch.cwd, `${provider}-plan.txt`);
  const id = run(`${provider}ly`, `Plan, very briefly, creating ${provider}-plan.txt containing hi. Present the plan for approval, then create the file.`, "plan");
  const plan = await eventually(async () => (await agentOf(id)).pendingPermissions?.find((item) => item.kind === "plan"), `${provider}'s plan`, 600);
  // Long enough that a plan withdrawn with its turn would be gone.
  await new Promise((done) => setTimeout(done, 2_000));
  assert((await agentOf(id)).pendingPermissions.some((item) => item.id === plan.id), "the plan stays open");
  assert(!existsSync(file));
  const offer = plan.actions.find((action) => action.id === "auto-router-build");
  assert.equal(Boolean(offer), keeps, JSON.stringify(plan.actions));
  await host.respondToPermission(id, plan.id, { behavior: "allow", selectedActionId: offer?.id ?? "implement" });
  let seen;
  await eventually(async () => {
    if (existsSync(file)) return true;
    // Some hosts ask again before the build writes its file.
    const agent = await agentOf(id);
    const state = JSON.stringify([agent.status, agent.pendingPermissions?.map((item) => [item.kind, item.name])]);
    if (state !== seen) console.log(`  ${provider}'s build: ${(seen = state)}`);
    const next = agent.pendingPermissions?.find((item) => item.id !== plan.id);
    if (next) await host.respondToPermission(id, next.id, { behavior: "allow", ...(next.kind === "plan" ? { selectedActionId: "implement" } : {}) });
    return false;
  }, `${provider} to build the plan`, 400);
  await idle(id, `${provider}'s build`);
  const agent = await agentOf(childOf(id));
  assert.equal(agent.model, MODELS[provider][keeps ? 1 : 0]);
  assert.equal(agent.status, "idle");
  const { notes, answer } = await lastTurn(id);
  if (keeps) assert.match(notes, /Auto → Build · .* · plan approved/);
  assert(answer.length > 0, "the build's output reaches the Auto chat");
  // The chat takes messages afterwards.
  json("send", id, "--no-wait", "Reply with only the word OK.");
  await idle(id, `${provider} after the build`);
  assert.match((await lastTurn(id)).answer, /OK/i);
  console.log(`PASS LIVE: ${provider}'s plan was approved through Auto and built by ${agent.model}`);
}

try {
  const results = await Promise.allSettled(["claude", "codex"].flatMap((provider) => [movesInside(provider), buildsAPlan(provider)]));
  for (const { reason } of results.filter((result) => result.status === "rejected")) {
    console.error(reason);
    process.exitCode = 1;
  }
  const log = readFileSync(join(scratch.home, "plugin-data/auto-router/routing.jsonl"), "utf8").trim().split("\n").map((line) => JSON.parse(line));
  console.log(log.filter((event) => event.type === "route").map((event) => `${event.cause} ${event.from ?? "-"} → ${event.to}${event.kept ? " kept" : ""}`).join("\n"));
  if (process.exitCode) console.error(scratch.failureContext());
} finally {
  await scratch.stop();
}
