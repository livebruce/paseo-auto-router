// Live check of the classifier's questions about a chat that is already running: does a message need a
// harder tier, does it fit an easier one after a pause, and does it start a new task.
// Usage: node test/e2e/live-followups.mjs /npm-prefix-with-@getpaseo/cli [provider/model]
//
// Runs on a throwaway daemon with this checkout's plugin and your Claude Code login. The chats are
// started, the daemon is stopped, and their last activity is moved back, so no one waits for hours.
// The first question after the restart also shows that a message waits for a helper to start.
// It costs real usage: about a dozen short replies and five classifier questions.
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { checkAgent, createScratch, liveChecks } from "./harness.mjs";

const prefix = process.argv[2] && resolve(process.argv[2]);
assert(prefix, "Pass an npm prefix that contains @getpaseo/cli 0.23 or later");
const [provider, ...rest] = (process.argv[3] ?? "claude/claude-haiku-5-5").split("/");
const HOUR = 3_600_000;
const entry = (model) => ({ id: model, provider: "claude", model });
const scratch = await createScratch({
  prefix,
  enable: [...new Set(["claude", provider])],
  routing: {
    tiers: [
      { id: "complex", name: "Complex", keywords: ["blueprint"], entries: [entry("claude-sonnet-5-6")] },
      { id: "simple", name: "Simple", keywords: ["typo"], entries: [entry("claude-haiku-5-5")] },
    ],
    defaultTierId: "simple", escalate: "ask", idleRouteHours: 24, setupBannerDismissed: true,
    classifier: { mode: "model", provider, model: rest.join("/") },
  },
});
console.log(`Paseo ${scratch.version}. Scratch directory: ${scratch.root}`);
const { json, eventually } = scratch;
const host = await scratch.hostClient();
const checks = liveChecks();
const OK = "Use no tools: this only checks routing. Reply with only the word OK.";
const agentOf = async (id, label) => checkAgent((await host.fetchAgent({ agentId: id })).agent, label);
/** Waits for a chat to go idle. The requests are not meant to be carried out, so a model that starts on one is refused. */
const idle = (id, label) => eventually(async () => {
  const agent = await agentOf(id, label);
  for (const item of agent.pendingPermissions ?? []) await host.respondToPermission(id, item.id, { behavior: "deny", message: "Use no tools. Reply with only the word OK." });
  return agent.status === "idle" && !agent.pendingPermissions?.length;
}, label, 300);
const asked = () => {
  const log = readFileSync(join(scratch.home, "plugin-data/auto-router/routing.jsonl"), "utf8");
  return log.trim().split("\n").map((line) => JSON.parse(line)).filter((event) => event.type === "classify" && event.purpose !== "first-message");
};

/** Moves a chat's last activity back, in every place the stopped daemon keeps it. */
function age(db, id, ms) {
  const back = (text) => text.replace(/(lastActivityAt\\*":)(\d+)/g, (_, key, at) => `${key}${Number(at) - ms}`);
  const row = db.prepare("SELECT record_json FROM agents WHERE id = ?").get(id);
  assert(/lastActivityAt\\*":\d/.test(row.record_json), "the chat's state should name its last activity");
  db.prepare("UPDATE agents SET record_json = ? WHERE id = ?").run(back(row.record_json), id);
  for (const { rowid, session_id: session } of db.prepare("SELECT rowid, session_id FROM agent_provider_sessions WHERE agent_id = ?").all(id)) {
    db.prepare("UPDATE agent_provider_sessions SET session_id = ? WHERE rowid = ?").run(back(session), rowid);
  }
}

const SIMPLE = `Fix the typo 'recieve' in the README. ${OK}`;
const COMPLEX = `A blueprint for syncing sessions across devices. ${OK}`;
/** Chats, the message that follows, and what the classifier should make of it. `card`: Auto then asks. */
const cases = [
  { name: "a small follow-up stays", first: SIMPLE, hours: 0, next: `Please also fix the same misspelling in the second paragraph of the README. ${OK}`, purpose: "harder-tier", outcome: "stay" },
  { name: "a hard message needs a harder tier", first: SIMPLE, hours: 0, next: `Now redesign how sessions sync across devices, so that conflicting offline edits merge safely without losing data. ${OK}`, purpose: "harder-tier", outcome: "answered", card: true },
  { name: "a small message after a pause fits an easier tier", first: COMPLEX, hours: 2, next: `Separately, correct the misspelled word 'teh' in the README. ${OK}`, purpose: "harder-tier", outcome: "answered", card: true },
  { name: "an unrelated message after a day is a new task", first: SIMPLE, hours: 30, next: `Design a new billing service with usage metering, invoices and a migration plan for existing customers. ${OK}`, purpose: "new-task", outcome: "answered", card: true },
  { name: "a related message after a day goes on", first: SIMPLE, hours: 30, next: `Did you also check the rest of that README for the same misspelling? ${OK}`, purpose: "new-task", outcome: "stay" },
];

try {
  await Promise.all(cases.map(async (item) => {
    item.id = json("run", "--workspace", scratch.workspace, "--provider", "auto-router/auto", "--no-wait", item.first).agentId;
    await idle(item.id, `the chat for: ${item.name}`);
  }));
  await scratch.restart(undefined, () => {
    const db = new DatabaseSync(join(scratch.home, "paseo.db"));
    try {
      for (const { id, hours } of cases) if (hours) age(db, id, hours * HOUR);
    } finally {
      db.close();
    }
  });
  for (const [index, { name, id, next, purpose, outcome, card }] of cases.entries()) {
    await checks.check(name, [...new Set(["claude", provider])], async () => {
      const before = asked().length;
      json("send", id, "--no-wait", next);
      const event = await eventually(() => asked()[before], `the question: ${name}`, 200);
      assert.equal(event.purpose, purpose, JSON.stringify(event));
      assert.equal(event.outcome, outcome, JSON.stringify(event));
      if (index === 0) assert.equal(event.cold, true, "the first question after a restart waits for its helper");
      const question = card && (await eventually(async () => (await agentOf(id, name)).pendingPermissions?.[0], `Auto's card: ${name}`, 100));
      if (question) await host.respondToPermission(id, question.id, { behavior: "allow", selectedActionId: "keep" });
      await idle(id, name);
      console.log(`PASS LIVE: ${name}: ${event.outcome}${event.tier ? ` ${event.tier}` : ""} in ${(event.ms / 1000).toFixed(1)} s${event.cold ? " while the helper started" : ""}${question ? ` · "${question.title}"` : ""}`);
    });
  }
} catch (error) {
  checks.report("follow-up questions", error);
} finally {
  if (checks.counts.failed) console.error(scratch.failureContext());
  checks.finish();
  await scratch.stop();
}
