// Usage: node test/e2e/cli.test.mjs /absolute/npm-prefix-with-@getpaseo/cli [--part=main|makers|reload|between] [--serve-ui]
import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import { existsSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { createScratch, ROUTING, ROUTING_V1 } from "./harness.mjs";

const prefix = process.argv[2] && resolve(process.argv[2]);
assert(prefix, "Pass an npm prefix that contains @getpaseo/cli");
const serveUi = process.argv.includes("--serve-ui");
const PARTS = ["main", "makers", "reload", "between"];
const part = process.argv.find((arg) => arg.startsWith("--part="))?.slice(7);
assert(!part || PARTS.includes(part), `--part is one of ${PARTS.join(", ")}`);
if (!part && !serveUi) {
  // Each part gets a daemon of its own: balancing counts the chats that another part would leave behind.
  const failed = PARTS.filter((name) => spawnSync(process.execPath, [fileURLToPath(import.meta.url), prefix, `--part=${name}`], { stdio: "inherit" }).status !== 0);
  process.exit(failed.length ? 1 : 0);
}
const scratch = await createScratch({ prefix, web: serveUi });
const { json, command, eventually, workspace, image, notes, switchProvider, hostClient } = scratch;
console.log(`Paseo ${scratch.version}. Scratch directory: ${scratch.root}`);

const AUTO = "auto-router/auto";
const logs = (id) => command(["agent", "logs", id]);
const inspect = (id) => json("agent", "inspect", id);
const run = (text, extra = []) => json("run", "--workspace", workspace, "--provider", AUTO, "--wait-timeout", "15s", ...extra, text);
const send = (id, text, extra = []) => json("send", id, ...extra, text);
const agents = () => json("agent", "ls", "--global");
const idOf = (agent) => agent.id ?? agent.Id;
/** Paseo 0.23 lets a plugin cancel a turn and delete an agent; Auto falls back on older hosts. */
const [major, minor] = scratch.version.split(".").map(Number);
const modern = major > 0 || minor >= 23;
const routingLog = () => readFileSync(join(scratch.home, "plugin-data/auto-router/routing.jsonl"), "utf8").trim().split("\n").map((line) => JSON.parse(line));
const logged = (chat, type) => routingLog().filter((event) => event.chat === chat && event.type === type);

/** Returns the session key of the fixture that answered `text`, asserting the whole streamed reply arrived. */
function answeredBy(log, provider, text) {
  const line = log.split("\n").find((entry) => entry.includes(`]: ${text}`) && entry.includes(" received "));
  assert(line, `No reply to "${text}" in:\n${log}`);
  const match = line.match(new RegExp(`${provider} ([0-9a-f-]{36}) received (\\d+) image\\(s\\), attachments \\[([^\\]]*)\\]`));
  assert(match, `Expected ${provider} to answer "${text}", got: ${line}`);
  return { key: match[1], images: Number(match[2]), attachments: match[3] };
}

// The settings store reads its file on every read, so a test can change routes while the daemon runs.
const settingsFile = join(scratch.home, "plugin-settings/auto-router/routing.json");
const setRouting = (values, version = 3) => writeFileSync(settingsFile, JSON.stringify({ version, values }));

/** One call, since inspecting every agent takes longer than a slow turn once the suite has made many. */
const delegatesOf = (autoId) => json("agent", "ls", "--global", "--label", `paseo.parent-agent-id=${autoId}`);

/** The plugin reloaded, and Paseo restarted, while models work. Also what other chats learn of a used-up quota. */
async function reloads() {
  const live = async (id) => (await (await hostClient()).fetchAgent({ agentId: id })).agent;
  const of = (id, provider) => ({ id, provider, model: "fixture", thinking: "", readsImages: true, enabled: true, quotaThreshold: null });
  setRouting({ tiers: [{ id: "all", name: "All", keywords: [], pattern: "", entries: [of("a", "fixture-builder"), of("b", "fixture-spare")] }], defaultTierId: "all", onOutage: "auto", resumeOnQuota: true }, 4);
  const begin = (text) => run(text, ["--no-wait"]).agentId;
  const delegate = (chat) => eventually(() => delegatesOf(chat).map(idOf)[0], "the chat's model");
  const working = async (id) => Boolean((await live(id)).activeTurn) || (await live(id)).status === "running";
  const replies = async (id) => (await scratch.timeline(id)).filter((item) => item.type === "assistant_message").map((item) => item.text).join("");
  const outcomes = (chat) => logged(chat, "turn").map(({ outcome }) => outcome);

  // All at once, since one reload tests them all.
  const chats = {
    finishes: begin("Write a long report [slow]"), stopped: begin("Write a second report [slow]"),
    asks: begin("Remove the old files [approve]"), joined: begin("Write a third report [slow]"), archived: begin("Write a fourth report [slow]"),
  };
  const models = {};
  for (const [name, chat] of Object.entries(chats)) {
    models[name] = await delegate(chat);
    await eventually(async () => working(models[name]), `${name}'s model to work`);
  }
  const question = await eventually(async () => (await live(chats.asks)).pendingPermissions?.[0], "the question");
  await eventually(() => Object.values(chats).every((chat) => logged(chat, "route").length === 1), "every model to have its message");
  json("plugin", "reload", "auto-router");
  // Sent at once, so that Auto may not have picked the turn up yet.
  const follow = json("send", chats.joined, "--no-wait", "Mention the budget too");
  assert(follow, "the follow-up was taken");
  command(["agent", "archive", chats.archived]);

  for (const name of ["finishes", "stopped", "asks", "joined"]) {
    await eventually(() => working(chats[name]), `the chat that ${name} to follow its model again`);
    assert(await working(models[name]), `${name}'s model was left to work`);
  }
  assert.match(await notes(chats.finishes), /Auto was reloaded while fixture-builder\/fixture worked\. It follows the model again/);
  console.log("PASS: after a plugin reload, open chats followed the models that had worked on");

  command(["agent", "stop", chats.stopped]);
  await eventually(async () => !(await working(models.stopped)), "the model to stop");
  await eventually(() => outcomes(chats.stopped).length === 1, "the stopped turn in the log");
  assert.deepEqual(outcomes(chats.stopped), ["stopped"]);
  console.log("PASS: Stop still reached a model after the reload");

  const again = await eventually(async () => (await live(chats.asks)).pendingPermissions?.[0], "the question to be back");
  assert.equal(again.id, question.id);
  await (await hostClient()).respondToPermission(chats.asks, again.id, { behavior: "allow" });
  await eventually(async () => !(await working(chats.asks)), "the approved work to end");
  assert.match(await replies(chats.asks), /Remove the old files/);
  assert.deepEqual(outcomes(chats.asks), ["completed"]);
  console.log("PASS: an approval asked before the reload could still be given");

  await eventually(async () => !(await working(chats.finishes)) && !(await working(chats.joined)), "the long reports to end", 220);
  // Paseo writes its own line about the lost connection as if the model had said it.
  const report = (await replies(chats.finishes)).replace("[System Error] Provider connection closed", "");
  assert.equal(report, await replies(models.finishes), "the chat has all the model said, once");
  assert.match(report, /Write a long report/);
  await eventually(() => outcomes(chats.finishes).length === 1, "the long turn in the log");
  const [turn] = logged(chats.finishes, "turn");
  assert(turn.outcome === "completed" && turn.ms > 25_000, `the whole turn is logged: ${JSON.stringify(turn)}`);
  console.log("PASS: a turn that a reload cut in two was shown and logged as one");

  assert.equal(delegatesOf(chats.joined).length, 1);
  assert.match(await notes(chats.joined), /your message joined that work|It follows the model again/);
  const heard = (await scratch.timeline(models.joined)).filter((item) => item.type === "user_message").map((item) => item.text);
  assert.deepEqual(heard, ["Write a third report [slow]", "Mention the budget too"]);
  assert.match(await replies(chats.joined), /Write a third report/, "the first request was finished, not interrupted");
  assert((await live(chats.archived)).archivedAt, "an archived chat stays archived");
  console.log("PASS: a message sent right after the reload joined the running work, and an archived chat stayed archived");

  const used = begin("Write a summary [exhaust-after-send]");
  await eventually(() => logged(used, "route").some(({ cause }) => cause === "quota-exhausted"), "the move to another quota");
  const next = run("Write a title");
  assert.deepEqual(logged(next.agentId, "route").map(({ to }) => to), ["fixture-spare/fixture"]);
  assert.match(await notes(next.agentId), /fixture-builder\/fixture \(ran out of quota\)/);
  console.log("PASS: a new chat avoided the quota that had just run out in another");

  const cut = begin("Write an epilogue [slow]");
  await eventually(() => logged(cut, "route").length === 1, "its model");
  // Paseo saves a chat's state only when a turn ends, so after either of these Auto's own copy must do.
  const first = await delegate(cut);
  await scratch.crash();
  assert.equal(send(cut, "Go on").status, "completed");
  assert.deepEqual(delegatesOf(cut).map(idOf), [first], "the chat went on with the model it had");
  assert.match(await notes(cut), /so that work may be unfinished/);
  await eventually(() => outcomes(cut).length === 2, "both turns in the log");
  assert.deepEqual(outcomes(cut).sort(), ["completed", "interrupted"]);
  const updated = begin("Write an index [slow]");
  await eventually(() => logged(updated, "route").length === 1, "its model");
  await scratch.restart();
  assert.equal(send(updated, "Go on").status, "completed");
  assert.equal((await notes(updated)).match(/may be unfinished/g)?.length, 1);
  await eventually(() => outcomes(updated).length === 2, "both turns in the log");
  assert.deepEqual(outcomes(updated).sort(), ["completed", "interrupted"]);
  const kept = JSON.parse(readFileSync(join(scratch.home, "plugin-data/auto-router/unfinished.json"), "utf8"));
  assert.deepEqual(Object.keys(kept), [chats.archived], "only the chat archived in the middle of its turn is kept, in case it comes back");
  console.log("PASS: turns that a crash and a restart of Paseo cut off were said to be unfinished, logged as interrupted, and went on with the same model");
}

/** What happens between an Auto chat's own turns: work its model begins by itself, messages no model got, and what a reload finds open. */
async function betweenTurns() {
  const host = async () => hostClient();
  const live = async (id) => (await (await host()).fetchAgent({ agentId: id })).agent;
  const of = (id, provider, extra = {}) => ({ id, provider, model: "fixture", thinking: "", readsImages: true, enabled: true, quotaThreshold: null, ...extra });
  const tier = (id, entries) => ({ id, name: id, keywords: [id], pattern: "", entries });
  setRouting({
    tiers: [
      tier("rest", [of("a", "fixture-spare")]), tier("screenshot", [of("b", "fixture-builder", { readsImages: false })]),
      tier("replaced", [of("c", "fixture-planner")]), tier("overload", [of("d", "fixture-builder"), of("e", "fixture-spare")]),
      tier("reviewed", [of("f", "fixture-builder", { model: "gpt-fixture" }), of("g", "fixture-spare", { model: "gemini-fixture" })]),
    ],
    defaultTierId: "rest", recovery: "ask", askOnQuota: true, resumeOnQuota: false, onOutage: "ask", review: "ask",
  }, 4);
  writeFileSync(join(scratch.home, "fixture-no-steer"), "");
  await scratch.restart();
  const begin = (text, extra = []) => run(text, ["--no-wait", ...extra]).agentId;
  const delegate = (chat) => eventually(() => delegatesOf(chat).map(idOf)[0], "the chat's model");
  const said = async (id) => (await scratch.timeline(id)).filter((item) => item.type === "assistant_message").map((item) => item.text).filter((text) => !text.startsWith("[System Error]"));
  const idle = (id) => eventually(async () => ["idle", "error"].includes((await live(id)).status), "the chat to be idle");
  const outcomes = (chat) => logged(chat, "turn").map(({ outcome }) => outcome);

  const wakes = begin("Run the tests in the background [wakes]");
  const asks = begin("Run the tests in the background [wakes-asks]");
  const waker = await delegate(wakes);
  await eventually(async () => (await said(wakes)).length === 1 && (await live(waker)).status === "running" && (await live(wakes)).status === "running", "the chat to be busy while its model works by itself");
  const question = await eventually(async () => (await live(asks)).pendingPermissions?.[0], "the question of a turn nobody asked for");
  assert.equal(question.title, "Edit orders.ts?");
  await (await host()).respondToPermission(asks, question.id, { behavior: "allow" });
  for (const chat of [wakes, asks]) {
    await eventually(() => outcomes(chat).length === 2, "both turns in the log");
    await idle(chat);
    assert.deepEqual(await said(chat), ["The tests run in the background.", "The background tests are done: 3 failures."]);
    assert.deepEqual(outcomes(chat), ["completed", "completed"]);
  }
  console.log("PASS: work that a model began by itself was shown as a turn of the Auto chat, and its question could be answered there");

  const replaced = begin("The replaced report [slow]");
  const replacing = await delegate(replaced);
  await eventually(async () => (await scratch.timeline(replacing)).some((item) => item.type === "user_message"), "the model to have the message");
  await (await host()).sendAgentMessage(replaced, "Also add an index", { activeTurnBehavior: "steer" });
  await eventually(async () => (await said(replaced)).some((text) => text.endsWith("]: Also add an index")), "the answer to the message that replaced the turn");
  await idle(replaced);
  assert.deepEqual(await said(replaced), await said(replacing));
  assert.deepEqual(outcomes(replaced), ["completed"]);
  console.log("PASS: a message that replaced its model's turn, where a provider takes none mid-turn, was answered in the Auto chat");

  const unsent = begin("What is wrong in this screenshot?", ["--image", image]);
  await eventually(async () => (await live(unsent)).lastError, "the message that no model could take");
  assert.match((await live(unsent)).lastError, /can read images/);
  send(unsent, "/reroute fixture-spare/fixture", ["--no-wait"]);
  const reader = await eventually(async () => (await said(unsent))[0], "the answer after the move");
  assert.match(reader, /^fixture-spare \S+ received 1 image\(s\).*What is wrong in this screenshot\?/);
  assert.match(await notes(unsent), /It also gets your earlier messages, which no model had/);
  console.log("PASS: /reroute sent on a message, with its image, that no model had got");

  const card = begin("An overload [overload-after-send]");
  const offer = await eventually(async () => (await live(card)).pendingPermissions?.[0], "the recovery card");
  const reviewed = begin("The reviewed title");
  const repeats = begin("Fix the parser [repeats]");
  await eventually(() => outcomes(reviewed).length === 1, "the work to review");
  await idle(reviewed);
  writeFileSync(join(scratch.cwd, "changed.txt"), "x\n");
  send(reviewed, "/cross-review [review-slow]", ["--no-wait"]);
  await eventually(async () => /Asking .* to review/.test(await notes(reviewed)), "the review to start");
  const repeating = await delegate(repeats);
  await eventually(async () => (await said(repeats)).length === 1, "the first line");
  assert.equal((await live(card)).pendingPermissions?.[0]?.id, offer.id, "the card is left as it is while other chats open");
  json("plugin", "reload", "auto-router");
  // Before Paseo 0.23, Auto gets to its chats only once some chat opens.
  if (!modern) begin("Write a title");
  writeFileSync(join(scratch.home, "fixture-go"), "");
  await eventually(async () => /Auto was reloaded while/.test(await notes(repeats)), "the chat to follow again");
  writeFileSync(join(scratch.home, "fixture-end"), "");
  await eventually(() => outcomes(repeats).length === 1, "the turn in the log");
  assert.deepEqual(await said(repeats), ["All tests pass.", "I changed the parser.", "All tests pass."]);
  assert.deepEqual(await said(repeating), await said(repeats));
  console.log("PASS: a line the model said twice, once before a reload and once after, was shown twice");

  await eventually(async () => /Auto was reloaded, which ended the review/.test(await notes(reviewed)), "the note on the review");
  assert.deepEqual(logged(reviewed, "review").map(({ outcome }) => outcome), ["failed"]);
  const again = await eventually(async () => (await live(card)).pendingPermissions?.[0], "the card to be back");
  assert.equal(again.title, offer.title);
  const other = again.actions.find(({ label }) => label.startsWith("Continue on"));
  await (await host()).respondToPermission(card, again.id, { behavior: "allow", selectedActionId: other.id });
  await eventually(() => logged(card, "route").some(({ to }) => to === "fixture-spare/fixture"), "the move that the card offered");
  await idle(card);
  assert.equal((await said(card)).at(-1).split(" ")[0], "fixture-spare");
  console.log("PASS: after a reload a recovery card was back and worked, and a review that it ended was said to be over");
}

/** Builders and reviewers by other makers, and balancing. Part of its own, on its own daemon. */
async function makersAndBalance() {
  const live = async (id) => (await (await hostClient()).fetchAgent({ agentId: id })).agent;
  // Another maker builds the plan and a third reviews it. The fixtures' models have names that tell their makers.
  const of = (id, provider, model) => ({ id, provider, model, thinking: "", readsImages: true, enabled: true, quotaThreshold: null });
  // Balance, before anything else has used a quota: both read the same, so chats started together must take turns.
  writeFileSync(join(scratch.home, "fixture-usage.json"), JSON.stringify({ "fixture-builder": { usedPct: 20 }, "fixture-spare": { usedPct: 20 } }));
  setRouting({ tiers: [{ id: "all", name: "All", pick: "balance", entries: [of("a", "fixture-builder", "gpt-fixture"), of("b", "fixture-spare", "gemini-fixture")] }], defaultTierId: "all" }, 4);
  await scratch.restart();
  const several = [1, 2, 3, 4].map((number) => run(`Write chapter ${number}`, ["--no-wait"]));
  const went = [];
  for (const { agentId } of several) went.push(await eventually(() => logged(agentId, "route")[0]?.to, "a chat's route"));
  assert.deepEqual([...went].sort(), ["fixture-builder/gpt-fixture", "fixture-builder/gpt-fixture", "fixture-spare/gemini-fixture", "fixture-spare/gemini-fixture"], `turns: ${went}`);
  assert.match(await notes(several[0].agentId), /balanced: 5-hour \d+% used/);
  rmSync(join(scratch.home, "fixture-usage.json"));
  console.log("PASS: chats in a balanced tier spread over quotas with the same usage");

  const values = {
    ...ROUTING, afterPlan: "auto", buildTierId: "lite", builder: "different", review: "auto", reviewTierId: "critics", defaultTierId: "lite",
    tiers: [
      { id: "claudish", name: "Claudish", keywords: ["novel"], entries: [of("cl", "fixture-planner", "claude-fixture")] },
      { id: "codish", name: "Codish", keywords: ["poem"], entries: [of("co", "fixture-builder", "gpt-fixture")] },
      { id: "critics", name: "Critics", entries: [of("k1", "fixture-spare", "gpt-fixture"), of("k2", "fixture-spare", "gemini-fixture")] },
      { id: "lite", name: "Lite", entries: [of("lp", "fixture-planner", "claude-fixture"), of("lb", "fixture-builder", "gpt-fixture")] },
    ],
  };
  setRouting(values, 4);
  const pending = async (chat, find) => (await live(chat)).pendingPermissions?.find(find);
  const isPlan = (item) => item.kind === "plan";
  const isCard = (item) => item.name === "Auto Router";
  const respond = async (chat, id, selectedActionId, behavior = "allow") => (await scratch.hostClient()).respondToPermission(chat, id, { behavior, selectedActionId });
  const reviewers = async () => (await (await scratch.hostClient()).fetchAgents({ includeBackground: true, filter: { labels: { "auto-router.review": "1" }, includeArchived: true } })).entries.map(({ agent }) => agent);
  const before = readdirSync(scratch.cwd);
  writeFileSync(join(scratch.cwd, "mine.txt"), "there before the build\n");

  const author = run("Outline a novel [ask-plan] [writes]", ["--no-wait"]);
  const plan = await eventually(() => pending(author.agentId, isPlan), "the plan");
  await respond(author.agentId, plan.id, "implement");
  await eventually(() => logs(author.agentId).includes("took over the plan on gpt-fixture in auto mode: 1. Build it"), "another maker's build");
  const card = await eventually(() => pending(author.agentId, isCard), "the review's findings");
  const shown = logs(author.agentId);
  assert.match(shown, /\*\*Review by Gemini Fixture \(Google\):\*\* 1 finding\./);
  assert.match(shown, /In plan mode, changed \[built-by-fixture-builder\.txt\] among \[built-by-fixture-builder\.txt mine\.txt\], and asking got deny\./);
  assert.match(await notes(author.agentId), /Auto → Lite · fixture-builder\/gpt-fixture.*It has the plan and a summary of this chat[\s\S]*Asking Gemini Fixture to review what changed since the plan was approved \(1 file\)/);
  assert.deepEqual(readdirSync(scratch.cwd).sort(), [...before, "built-by-fixture-builder.txt", "mine.txt"].sort(), "the reviewer changed only its copy");
  const [reviewer] = await reviewers();
  assert(reviewer.cwd.includes("plugin-data/auto-router/reviews"), `the reviewer worked in ${reviewer.cwd}`);
  const listed = async (extra = {}) => (await (await scratch.hostClient()).fetchWorkspaces(extra)).entries.map((item) => item.workspaceDirectory ?? item.cwd);
  assert(!JSON.stringify([await listed(), await listed({ filter: { includeBackground: true } })]).includes("auto-router/reviews"), "no workspace of a review is left");
  assert.equal(reviewer.parentAgentId ?? reviewer.labels["paseo.parent-agent-id"], author.agentId, "the reviewer is the chat's subagent");
  await eventually(async () => (await reviewers()).every((agent) => agent.archivedAt), "the reviewer to be archived");
  assert.deepEqual(readdirSync(join(scratch.home, "plugin-data/auto-router/reviews")).length, 1, "only the build's starting point is kept");
  assert.deepEqual(readdirSync(join(scratch.home, "plugin-data/auto-router/reviews", readdirSync(join(scratch.home, "plugin-data/auto-router/reviews"))[0])).filter((name) => /copy|index/.test(name)), []);
  await respond(author.agentId, card.id, "send");
  await eventually(() => /fixture-builder [0-9a-f-]+ received .*Gemini Fixture reviewed your changes/.test(logs(author.agentId)), "the builder to get the findings");
  await eventually(async () => (await live(author.agentId)).status === "idle", "the fixes to end");
  await eventually(() => delegatesOf(author.agentId).length === 1, "only the builder to be left");
  assert.deepEqual(logged(author.agentId, "review").map(({ trigger, maker, outcome, findings, files }) => [trigger, maker, outcome, findings, files]), [["build", "Google", "findings", 1, 1]]);
  assert.deepEqual(logged(author.agentId, "review-answer").map(({ maker, choice }) => [maker, choice]), [["Google", "sent"]]);
  console.log("PASS: another maker's model built an approved plan, a third maker's reviewed only that build in a copy and was refused more, and its findings went to the builder on request");

  setRouting({ ...values, afterPlan: "ask", review: "ask" }, 4);
  const poet = run("Outline a poem [ask-plan] [writes]", ["--no-wait"]);
  const own = await eventually(() => pending(poet.agentId, isPlan), "the second plan");
  assert.deepEqual(own.actions.map(({ label }) => label), ["Dismiss", "Implement", "Implement on Claude Fixture"]);
  await respond(poet.agentId, own.id, "auto-router-build");
  await eventually(() => logs(poet.agentId).includes("took over the plan on claude-fixture"), "the second build");
  const offer = await eventually(() => pending(poet.agentId, isCard), "the offer to review");
  assert.match(offer.title, /Have Gemini Fixture review this build\?/);
  await respond(poet.agentId, offer.id, "dismiss", "deny");
  await eventually(async () => !(await pending(poet.agentId, isCard)), "the offer to go");
  assert.equal((await reviewers()).length, 1);
  assert.equal(send(poet.agentId, "/cross-review the ending [review-clean]").status, "completed");
  await eventually(() => logs(poet.agentId).includes("Review by Gemini Fixture (Google):** no problems found"), "the review asked for");
  console.log("PASS: a card offered another maker's builder, a skipped review started nothing, and /cross-review still reviewed that build");

  setRouting({ ...values, review: "off" }, 4);
  const plain = run("Write a title");
  writeFileSync(join(scratch.cwd, ".env"), "TOKEN=fixture-only\n");
  execFileSync("git", ["add", ".env"], { cwd: scratch.cwd });
  send(plain.agentId, "/cross-review");
  await eventually(() => pending(plain.agentId, isCard), "the findings");
  assert.match(await notes(plain.agentId), /to review the uncommitted changes \(3 files\)/);
  assert.doesNotMatch(logs(plain.agentId), /\.env|fixture-only/);
  execFileSync("git", ["rm", "--cached", ".env"], { cwd: scratch.cwd });
  assert.equal(send(plain.agentId, "Never mind").status, "completed");
  assert.equal(await pending(plain.agentId, isCard), undefined, "a message withdraws the findings' card");
  // A restart in the middle of a review ends it: nothing of it stays behind.
  send(plain.agentId, "/cross-review");
  await scratch.crash();
  await eventually(async () => (await live(plain.agentId)) && true, "the chat after the crash");
  assert.equal(send(plain.agentId, "Go on").status, "completed");
  await eventually(async () => (await reviewers()).every((agent) => agent.archivedAt), "the cut-off reviewer to be archived");
  await eventually(() => !existsSync(join(scratch.home, "plugin-data/auto-router/reviews")), "the copies to be removed");
  assert.doesNotMatch(readFileSync(join(scratch.home, "plugin-data/auto-router/routing.jsonl"), "utf8"), /built-by|Build it|the ending|asking got/);
  for (const name of readdirSync(scratch.cwd)) if (!before.includes(name)) rmSync(join(scratch.cwd, name));
  console.log("PASS: /cross-review took uncommitted changes, a crash in the middle of a review left nothing behind, and the log holds none of what a review said");

  if (modern) {
    writeFileSync(join(scratch.home, "fixture-usage.json"), JSON.stringify({ "fixture-builder": { usedPct: 20 }, "fixture-spare": { usedPct: 95 }, "fixture-planner": { usedPct: 15 } }));
    await scratch.restart();
    setRouting({ tiers: [{ id: "manual", name: "Manual", entries: [of("mb", "fixture-builder", "gpt-fixture"), of("ms", "fixture-spare", "gpt-fixture"), of("mp", "fixture-planner", "gemini-fixture")] }], defaultTierId: "manual", resumeOnQuota: true }, 4);
    const manualResume = run("Finish the manual check [exhaust-after-send]");
    assert.equal(manualResume.status, "completed");
    assert.match(await notes(manualResume.agentId), /fixture-builder\/gpt-fixture exhausted its quota\. Resuming on fixture-planner\/gemini-fixture/);
    rmSync(join(scratch.home, "fixture-usage.json"), { force: true });
    console.log("PASS: quota recovery refreshed a manual usage source that had not been fetched yet");
  }
}

async function scenarios() {
  // First, on a fresh daemon: providers still report `loading` until their catalogue is probed.
  setRouting({});
  const fresh = run("Write a summary");
  assert.equal(fresh.status, "completed");
  assert.match(await notes(fresh.agentId), /Auto → Medium · fixture-(planner|builder).* · a suggested model, as this tier has none set up/);
  assert.match(await notes(fresh.agentId), /Choose where Auto sends chats in Settings → Plugins → Auto router/);
  assert.match(logs(fresh.agentId), /fixture-(planner|builder) [0-9a-f-]+ received/);
  console.log("PASS: with no routes, Auto used an available provider and pointed to its settings");
  setRouting(ROUTING);

  const first = run("Plan a verification task");
  assert.equal(first.status, "completed");
  const autoId = first.agentId;
  let log = logs(autoId);
  const planner = answeredBy(log, "fixture-planner", "Plan a verification task");
  assert.match(await notes(autoId), /Auto → Planning · fixture-planner\/fixture \(thinking: High\) · matched “plan”/);
  assert.match(log, /Reading the request with high thinking\./, "the entry's thinking level should reach the delegate");
  // The reply streams as three growing snapshots; a broken merge would duplicate or cut it.
  assert.equal(log.split("received 0 image(s), attachments []: Plan a verification task").length, 2);
  assert.match(log, /inspect|ls fixtures/i, "the delegate's tool call should reach the Auto chat");
  console.log("PASS: first message routed by tier keyword with its thinking level, streamed reply merged, tool call relayed");

  assert.equal(send(autoId, "Implement the follow-up").status, "completed");
  assert.equal(answeredBy(logs(autoId), "fixture-planner", "Implement the follow-up").key, planner.key);
  const children = delegatesOf(autoId);
  assert.equal(children.length, 1);
  assert.equal(children[0].workspaceId, workspace);
  console.log("PASS: follow-up reused the same delegate, which is a child of Auto in the same workspace");

  assert.equal(send(autoId, "Plan more [two-messages]").status, "completed");
  log = logs(autoId);
  answeredBy(log, "fixture-planner", "Plan more [two-messages]");
  assert.match(log, /Second message from fixture-planner\./);
  console.log("PASS: two assistant messages in one turn both reached the Auto chat");

  const blocked = send(autoId, "Plan around this pixel", ["--image", image]);
  assert.notEqual(blocked.status, "completed");
  assert.match(logs(autoId) + JSON.stringify(inspect(autoId)), /set not to read images/);
  console.log("PASS: an image for a chat bound to a model that cannot read images failed before dispatch with guidance");

  const withImage = run("Plan with the supplied pixel", ["--image", image]);
  assert.equal(withImage.status, "completed");
  log = logs(withImage.agentId);
  assert.equal(answeredBy(log, "fixture-builder", "Plan with the supplied pixel").images, 1);
  assert.match(await notes(withImage.agentId), /Auto → Planning · fixture-builder\/fixture \(thinking: Medium\) · matched “plan”\. Skipped fixture-planner\/fixture \(thinking: High\) \(cannot read images\)/);
  console.log("PASS: a model that cannot read images was skipped for the tier's fallback, and the image reached it");

  const fallback = run("Plan a fallback [fail-start]");
  assert.equal(fallback.status, "completed");
  log = logs(fallback.agentId);
  answeredBy(log, "fixture-planner", "Plan a fallback [fail-start]");
  assert.match(await notes(fallback.agentId), /Auto → Broken first · fixture-planner\/fixture \(thinking: Low, Medium not offered\) · matched its pattern\. Also matched Planning; \/reroute planning moves the chat there\. Skipped fixture-broken\/fixture \(thinking: Low, Medium not offered\) \(failed to start/);
  console.log("PASS: a model that failed to start fell through to the next model in its tier");

  const failing = run("Plan then fail [fail-after-send]", ["--no-wait"]);
  await eventually(() => inspect(failing.agentId).Status.toLowerCase().includes("error"), "the post-dispatch failure");
  log = logs(failing.agentId);
  assert.match(log, /Fixture failed after receiving the prompt/);
  assert.doesNotMatch(log, /fixture-builder [0-9a-f-]+ received/);
  assert.equal(delegatesOf(failing.agentId).length, 1);
  console.log("PASS: a failure after dispatch was reported and nothing was sent to a second delegate");

  send(autoId, "Plan an approval [approve]", ["--no-wait"]);
  await eventually(() => inspect(autoId).PendingPermissions?.length, "the relayed permission");
  json("permit", "allow", autoId, "--all");
  await eventually(() => logs(autoId).includes("]: Plan an approval [approve]"), "the approved reply");
  console.log("PASS: the delegate's permission appeared on Auto and Allow resumed it");

  send(autoId, "Plan a long task [slow]", ["--no-wait"]);
  await eventually(() => inspect(autoId).Status.toLowerCase() === "running", "Auto running");
  await eventually(() => inspect(idOf(children[0])).Status.toLowerCase() === "running", "the delegate running");
  command(["agent", "stop", autoId]);
  await eventually(() => inspect(idOf(children[0])).Status.toLowerCase() !== "running", "the delegate to stop");
  assert.equal(send(autoId, "Plan after Stop").status, "completed");
  log = logs(autoId);
  assert.equal(answeredBy(log, "fixture-planner", "Plan after Stop").key, planner.key);
  assert.doesNotMatch(log, /]: Plan a long task \[slow\]/);
  console.log("PASS: Stop ended the delegate's turn and the next message reused it");

  const ends = await eventually(() => {
    const turns = logged(autoId, "turn");
    return turns.at(-1)?.outcome === "completed" && turns.some((turn) => turn.outcome === "stopped") ? turns : false;
  }, "the turns to be logged");
  assert.deepEqual(ends.filter((turn) => turn.outcome === "stopped").map(({ tier, model }) => [tier, model]), [["Planning", "fixture-planner/fixture"]]);
  assert.deepEqual(ends[0].usage, { inputTokens: 12, outputTokens: 7 });
  assert(ends[0].ms >= 0);
  assert.equal(logged(failing.agentId, "turn").at(-1).outcome, "failed");
  const [firstRoute] = logged(autoId, "route");
  assert.deepEqual([firstRoute.chosenBy, firstRoute.method, firstRoute.keyword, firstRoute.tierId], ["auto", "keyword", "plan", "planning"]);
  assert.doesNotMatch(readFileSync(join(scratch.home, "plugin-data/auto-router/routing.jsonl"), "utf8"), /verification task|long task/, "the log holds no message text");
  console.log("PASS: the log says how the tier was chosen and how each turn ended, without message text");

  // A quick move to another tier is recorded against Auto's choice, and only the first one.
  const wrong = run("Plan the seating");
  assert.equal(send(wrong.agentId, "/reroute default Do it there").status, "completed");
  assert.equal(send(wrong.agentId, "/reroute planning Go back").status, "completed");
  const moves = await eventually(() => {
    const found = logged(wrong.agentId, "route");
    return found.length === 3 ? found : false;
  }, "the moves to be logged");
  assert.deepEqual(moves[1].move, { tierId: "planning", tier: "Planning", method: "keyword", keyword: "plan", messages: 1, direction: "down" });
  assert.equal(moves[2].move, undefined);
  console.log("PASS: an early /reroute to another tier was logged as a move away from Auto's choice");

  await scratch.restart();
  assert.equal(send(autoId, "Plan after restart").status, "completed");
  log = logs(autoId);
  assert.equal(answeredBy(log, "fixture-planner", "Plan after restart").key, planner.key);
  assert(log.includes("]: Plan a verification task"), "history from before the restart is still shown");
  console.log("PASS: after a daemon restart Auto kept its history and its delegate");

  const rerouted = send(autoId, "/reroute fixture-builder/fixture Finish the task with the builder.");
  if (rerouted.status !== "completed") console.error(JSON.stringify(rerouted), JSON.stringify(inspect(autoId).PendingPermissions), await scratch.timeline(autoId).then((items) => JSON.stringify(items.slice(-6))));
  assert.equal(rerouted.status, "completed");
  log = logs(autoId);
  const builder = answeredBy(log, "fixture-builder", "Finish the task with the builder.");
  assert.equal(builder.attachments, "handoff-summary");
  assert.match(await notes(autoId), /Auto → fixture-builder\/fixture \(thinking: Medium\) · chosen with \/reroute/);
  assert.equal(send(autoId, "Keep going").status, "completed");
  assert.equal(answeredBy(logs(autoId), "fixture-builder", "Keep going").key, builder.key);
  await eventually(() => delegatesOf(autoId).length === 1, "the old delegate to be archived after /reroute");
  console.log("PASS: /reroute moved the chat with a handoff summary, archived the old delegate, and follow-ups stay on the new delegate");

  // The bound model's own commands are listed beside /reroute and reach it as commands.
  await eventually(async () => (await (await hostClient()).listCommands(autoId)).commands?.some((item) => item.name === "tidy"), "the delegate's /tidy in Auto's commands");
  assert.equal(send(autoId, "/tidy the notes").status, "completed");
  assert.match(logs(autoId), new RegExp(`fixture-builder ${builder.key} ran /tidy the notes`));
  console.log("PASS: the delegate's own /tidy command was listed on Auto and ran on the delegate");

  const builderDelegate = delegatesOf(autoId).find((agent) => agent.provider.startsWith("fixture-builder"));
  command(["agent", "archive", idOf(builderDelegate)]);
  assert.equal(send(autoId, "Plan after the delegate was archived").status, "completed");
  log = logs(autoId);
  assert.match(await notes(autoId), /delegate is no longer available/);
  const replacement = answeredBy(log, "fixture-planner", "Plan after the delegate was archived");
  assert.equal(replacement.attachments, "handoff-summary");
  // The chat ran on this model before, so its earlier session comes back rather than a blank one.
  assert.equal(replacement.key, planner.key);
  assert.match(log, /Summary \(since I left\) with requests: .*Finish the task with the builder\..*Keep going/);
  assert.doesNotMatch(log, /Summary \(since I left\) with requests: .*Plan a verification task/);
  assert.match(await notes(autoId), /continues its earlier session in this chat/);
  console.log("PASS: an archived delegate was replaced by the chat's earlier session, with a summary of only what it missed");

  const quota = run("Check the quota");
  assert.equal(quota.status, "completed");
  answeredBy(logs(quota.agentId), "fixture-planner", "Check the quota");
  assert.match(await notes(quota.agentId), /Auto → Quota · fixture-planner\/fixture \(thinking: Low, Medium not offered\) · matched “quota”\. Skipped fixture-builder\/fixture \(5-hour usage at 60%\)/);
  console.log("PASS: a model over its usage limit was skipped for the next model in its tier");

  assert.equal(send(quota.agentId, "/reroute Carry on elsewhere.").status, "completed");
  assert.equal(answeredBy(logs(quota.agentId), "fixture-builder", "Carry on elsewhere.").attachments, "handoff-summary");
  assert.match(await notes(quota.agentId), /Auto → Default · fixture-builder\/fixture \(thinking: Medium\) · chosen with \/reroute/);
  assert.equal(send(quota.agentId, "/reroute planning Plan it properly.").status, "completed");
  assert.match(logs(quota.agentId), /Reading the request with high thinking\./);
  answeredBy(logs(quota.agentId), "fixture-planner", "Plan it properly.");
  assert.match(await notes(quota.agentId), /Auto → Planning · fixture-planner\/fixture \(thinking: High\) · chosen with \/reroute/);
  console.log("PASS: /reroute with no target moved to the next model, then to the default tier; /reroute <tier> chose a tier");

  assert.equal(send(quota.agentId, "/reroute default Back to the builder.").status, "completed");
  setRouting({ ...ROUTING, quotaThreshold: 50 });
  for (const text of ["Over the limit", "Still over the limit"]) {
    assert.equal(send(quota.agentId, text).status, "completed");
    answeredBy(logs(quota.agentId), "fixture-builder", text);
  }
  const warnings = (await notes(quota.agentId)).match(/fixture-builder\/fixture is at 60% of its 5-hour limit\. This chat stays on it; use \/reroute/g) ?? [];
  assert.equal(warnings.length, 1, "the usage warning appears once per window");
  setRouting(ROUTING);
  console.log("PASS: a running chat over its limit stayed put and warned once");

  const review = run("Start the approval check");
  assert.equal(review.status, "completed");
  const defaultTier = ROUTING.tiers.find((tier) => tier.id === ROUTING.defaultTierId);
  const withSpare = {
    ...ROUTING,
    tiers: ROUTING.tiers.map((tier) => tier === defaultTier ? {
      ...tier,
      entries: [...tier.entries, { ...tier.entries[0], id: "default-spare", provider: "fixture-spare" }],
    } : tier),
  };
  setRouting({ ...withSpare, quotaThreshold: 50, askOnQuota: true });
  const heldText = "Continue with an approved route change";
  send(review.agentId, heldText, ["--no-wait"]);
  const reviewClient = await hostClient();
  const choice = await eventually(async () => (await reviewClient.fetchAgent({ agentId: review.agentId })).agent?.pendingPermissions?.[0], "the route choice");
  assert.match(choice.description, /60%.*fixture-spare/);
  assert.deepEqual(choice.actions.map((action) => action.id), ["keep", "switch", "cancel"]);
  assert.doesNotMatch(logs(review.agentId), /received .*approved route change/);
  await reviewClient.respondToPermission(review.agentId, choice.id, { behavior: "allow", selectedActionId: "switch" });
  await eventually(() => logs(review.agentId).includes(`]: ${heldText}`), "the approved route change");
  assert.equal(answeredBy(logs(review.agentId), "fixture-spare", heldText).attachments, "handoff-summary");
  setRouting(ROUTING);
  console.log("PASS: the quota choice held the message and switched only after approval");

  setRouting({ ...withSpare, resumeOnQuota: true });
  const interruptedRequest = "Continue the original work [exhaust-after-send]";
  const resumed = run(interruptedRequest);
  assert.equal(resumed.status, "completed");
  const resumedLog = logs(resumed.agentId);
  answeredBy(resumedLog, "fixture-builder", interruptedRequest);
  assert.match(resumedLog, /fixture-spare .*attachments \[[^\]]*handoff-summary[^\]]*\]: The previous delegate stopped after exhausting its quota/);
  assert.doesNotMatch(resumedLog, /fixture-spare .*\]: Continue the original work/);
  assert.match(await notes(resumed.agentId), /fixture-builder\/fixture exhausted its quota\. Resuming on fixture-spare\/fixture/);
  setRouting(ROUTING);
  console.log("PASS: an explicit quota failure resumed once on a model with headroom without resending the original message");

  // Usage readings lag behind, so a refusal alone keeps new chats away, until a turn on that model completes.
  setRouting(withSpare);
  const afterRefusal = run("Sort the old receipts");
  assert.equal(afterRefusal.status, "completed");
  answeredBy(logs(afterRefusal.agentId), "fixture-spare", "Sort the old receipts");
  assert.match(await notes(afterRefusal.agentId), /fixture-builder\/fixture[^.]*ran out of quota/);
  assert.equal(send(quota.agentId, "Check whether there is room again").status, "completed");
  answeredBy(logs(quota.agentId), "fixture-builder", "Check whether there is room again");
  const afterRoom = run("Sort the new receipts");
  assert.equal(afterRoom.status, "completed");
  answeredBy(logs(afterRoom.agentId), "fixture-builder", "Sort the new receipts");
  setRouting(ROUTING);
  console.log("PASS: new chats avoided a model that had just run out of quota, and returned once it worked again");

  // An overload asks first by default. Trying again keeps the whole conversation, and a completed turn clears the outage.
  setRouting(withSpare);
  const overloadedText = "Draft the outline [overload-once]";
  const overloaded = run(overloadedText, ["--no-wait"]);
  const outageClient = await hostClient();
  const outageCard = await eventually(async () => (await outageClient.fetchAgent({ agentId: overloaded.agentId })).agent?.pendingPermissions?.[0], "the outage card");
  assert.match(outageCard.title, /is overloaded/);
  assert.match(outageCard.description, /fixture-spare\/fixture can continue with a summary of this chat, or fixture-builder\/fixture can try again/);
  assert.deepEqual(outageCard.actions.map((action) => action.id), ["continue", "retry", "dismiss"]);
  const overloadedKey = answeredBy(logs(overloaded.agentId), "fixture-builder", overloadedText).key;
  await outageClient.respondToPermission(overloaded.agentId, outageCard.id, { behavior: "allow", selectedActionId: "retry" });
  const retried = await eventually(() => {
    const line = logs(overloaded.agentId).includes("]: Your last turn stopped early because the provider had an outage");
    return line && /idle/i.test(inspect(overloaded.agentId).Status) && answeredBy(logs(overloaded.agentId), "fixture-builder", "Your last turn stopped early");
  }, "the retry on the same model");
  assert.equal(retried.key, overloadedKey, "trying again keeps the same session");
  assert.equal(retried.attachments, "");
  assert.doesNotMatch(logs(overloaded.agentId), /fixture-spare .* received /);
  console.log("PASS: an overload asked first, and trying again kept the same model and conversation");

  // Switch automatically: the message moves once to another provider, which then goes first for new chats.
  setRouting({ ...withSpare, onOutage: "auto" });
  const outageText = "Continue the outage work [overload-after-send]";
  const outageMoved = run(outageText);
  assert.equal(outageMoved.status, "completed");
  const outageLog = logs(outageMoved.agentId);
  answeredBy(outageLog, "fixture-builder", outageText);
  assert.match(outageLog, /fixture-spare .*attachments \[[^\]]*handoff-summary[^\]]*\]: The previous delegate stopped because its provider had an outage/);
  assert.doesNotMatch(outageLog, /fixture-spare .*\]: Continue the outage work/);
  assert.match(await notes(outageMoved.agentId), /fixture-builder\/fixture was overloaded\. Continuing on fixture-spare\/fixture with a chat summary/);
  const afterOutage = run("Write the follow-up notes");
  assert.equal(afterOutage.status, "completed");
  answeredBy(logs(afterOutage.agentId), "fixture-spare", "Write the follow-up notes");
  assert.match(await notes(afterOutage.agentId), /had an outage in the last 10 minutes, so its models go last/);
  setRouting(ROUTING);
  console.log("PASS: an overload moved the message once to another provider, which then went first for new chats");

  // A long run of tool calls does not push the user's requests out of the summary.
  const busy = run("Only use the paper account");
  assert.equal(send(busy.agentId, "Sort the shelves [many-tools]").status, "completed");
  assert.equal(send(busy.agentId, "/reroute fixture-spare/fixture Take it from here.").status, "completed");
  assert.match(logs(busy.agentId), /Summary \(whole chat\) with requests: User: Only use the paper account \| User: Sort the shelves \[many-tools\]/);
  console.log("PASS: after 450 tool calls the handoff summary still held every request");

  // Away and back: the first model's session and history are used again, across a daemon restart.
  const firstKey = answeredBy(logs(busy.agentId), "fixture-builder", "Only use the paper account").key;
  await scratch.restart();
  await (await hostClient()).setAgentMode(busy.agentId, "full-access");
  assert.equal(send(busy.agentId, "/reroute fixture-builder/fixture Back to you.").status, "completed");
  const back = answeredBy(logs(busy.agentId), "fixture-builder", "Back to you.");
  assert.equal(back.key, firstKey);
  assert.equal(back.attachments, "handoff-summary");
  await eventually(() => delegatesOf(busy.agentId).length === 1, "the other delegate to be archived");
  const returned = idOf(delegatesOf(busy.agentId)[0]);
  assert.equal(inspect(returned).Mode, "full-access", "an earlier session takes the chat's current permissions");
  assert.equal(send(busy.agentId, "And one more").status, "completed");
  assert.equal(answeredBy(logs(busy.agentId), "fixture-builder", "And one more").key, firstKey);
  console.log("PASS: moving back to a model reopened its earlier session after a restart, with the chat's current permissions");

  // Right after a restart the providers are still loading. An Ask chat still gets its thinking level and earlier session.
  const away = run("Label the boxes");
  const awayKey = answeredBy(logs(away.agentId), "fixture-builder", "Label the boxes").key;
  assert.equal(send(away.agentId, "/reroute fixture-spare/fixture Hold on.").status, "completed");
  assert.match(logs(away.agentId), /with requests: User: Label the boxes\. It came before the message/);
  await scratch.restart();
  assert.equal(send(away.agentId, "/reroute fixture-builder/fixture Carry on.").status, "completed");
  assert.equal(answeredBy(logs(away.agentId), "fixture-builder", "Carry on.").key, awayKey);
  await scratch.restart();
  const early = run("Plan at once", ["--mode", "full-access"]);
  assert.equal(early.status, "completed");
  assert.match(logs(early.agentId), /Running in bypassPermissions mode/);
  console.log("PASS: right after a restart, chats kept their session, thinking level and Full access, and summaries came before the message");

  // The user picks another provider for a chat, before and after a restart. The log says where it went.
  const leaver = run("Count the crates");
  const departures = () => logged(leaver.agentId, "left").map(({ to }) => to);
  await switchProvider(leaver.agentId, "fixture-spare", "fixture", "Count them again");
  await eventually(() => departures().length === 1, "the move off Auto in the log");
  await eventually(() => inspect(leaver.agentId).Status.toLowerCase() === "idle", "the other provider to finish");
  await switchProvider(leaver.agentId, "auto-router", "auto", "And once more");
  await eventually(() => logged(leaver.agentId, "route").length === 2, "the chat's return to Auto");
  await eventually(() => inspect(leaver.agentId).Status.toLowerCase() === "idle", "Auto to finish");
  await scratch.restart();
  await switchProvider(leaver.agentId, "fixture-builder", "fixture", "Count the lids");
  await eventually(() => departures().length === 2, "the second move off Auto in the log");
  assert.deepEqual(departures(), ["fixture-spare", "fixture-builder"]);
  console.log("PASS: the log noted each time a chat was moved off Auto, also after a restart");

  const own = await (await hostClient()).createAgent({
    config: { provider: "auto-router", model: "auto", cwd: scratch.cwd, systemPrompt: "Be the release bot", mcpServers: { notes: { type: "stdio", command: "true", args: [], env: { TOKEN: "sentinel-secret" } } } },
    workspaceId: workspace,
    initialPrompt: "Write the notes",
  });
  await eventually(() => /Own setup: Be the release bot with servers notes/.test(logs(own.id)) && inspect(own.id).Status.toLowerCase() === "idle", "the chat's own setup on the delegate");
  assert.equal(send(own.id, "/reroute fixture-spare/fixture Take the notes over.").status, "completed");
  assert.equal(logs(own.id).split("Own setup: Be the release bot with servers notes").length, 3, "the next model gets the setup too");
  assert.doesNotMatch(JSON.stringify(await scratch.timeline(own.id)), /sentinel-secret/);
  console.log("PASS: a chat's own instructions and MCP servers reached each delegate, and no secret appeared in the chat");

  const rewriteFlag = join(scratch.home, "fixture-rewrite");
  writeFileSync(rewriteFlag, "");
  const agentsBefore = agents().length;
  const looped = run("Write in circles", ["--no-wait"]);
  await eventually(() => /Auto cannot be the delegate of an Auto chat/.test(logs(looped.agentId) + JSON.stringify(inspect(looped.agentId))), "the refused delegate");
  rmSync(rewriteFlag);
  assert.equal(agents().length, agentsBefore + 1, "only the chat itself was added");
  console.log("PASS: a delegate rewritten to Auto was refused instead of starting a chain");

  const spread = run("Spread the load");
  assert.equal(spread.status, "completed");
  // fixture-builder had most of the chats so far, so the planner, whose usage is unknown, has its turn.
  answeredBy(logs(spread.agentId), "fixture-planner", "Spread the load");
  assert.match(await notes(spread.agentId), /Auto → Spread · fixture-planner\/fixture \(thinking: Low, Medium not offered\) · matched “spread” · balanced: its turn, usage unknown\./);
  assert.equal(send(spread.agentId, "/reroute Take over.").status, "completed");
  answeredBy(logs(spread.agentId), "fixture-builder", "Take over.");
  assert.match(await notes(spread.agentId), /Auto → Spread · fixture-builder\/fixture \(thinking: Medium\) · chosen with \/reroute/);
  console.log("PASS: a tier saved as most usage headroom now balances: the quota with unknown usage had its turn, and /reroute moved to the other");

  // Auto's own composer controls, translated per provider. fixture-builder names its modes like
  // Codex and has its speed and Plan options; fixture-planner names them like Claude Code.
  const client = await hostClient();
  const live = async (id) => (await client.fetchAgent({ agentId: id })).agent;
  /** The chat's newest delegate. */
  const onlyDelegate = (autoId) =>
    delegatesOf(autoId)
      .map((agent) => inspect(idOf(agent)))
      .sort((a, b) => a.CreatedAt.localeCompare(b.CreatedAt))
      .at(-1).Id;
  const plain = run("Write the release notes");
  const plainAuto = inspect(plain.agentId);
  assert.deepEqual(plainAuto.AvailableModes.map((mode) => mode.id), ["ask", "accept-edits", "auto-review", "full-access", "plan"]);
  assert.equal(plainAuto.Mode, "ask");
  assert.equal(plainAuto.Thinking, "auto");
  assert.deepEqual((await live(plain.agentId)).options, { speed: "normal" });
  let delegate = await live(onlyDelegate(plain.agentId));
  assert.equal(delegate.currentModeId, "auto", "Ask is Codex's Default Permissions");
  assert.equal(delegate.thinkingOptionId, "medium", "Auto thinking with a blank entry is Medium");
  assert.deepEqual(delegate.options, { service_tier: "default", plan_mode: false });
  assert.match(await notes(plain.agentId), /Auto → Default · fixture-builder\/fixture \(thinking: Medium\) · no keywords matched/);
  console.log("PASS: a new Auto chat offers Ask…Plan, Auto thinking and Speed, and starts a Codex-style model on its default mode with Medium");

  const planned = run("Write the plan outline [two-messages]", ["--mode", "plan", "--thinking", "max"]);
  assert.match(await notes(planned.agentId), /fixture-planner\/fixture \(thinking: High, Max not offered\)/);
  delegate = await live(onlyDelegate(planned.agentId));
  assert.equal(delegate.currentModeId, "plan");
  assert.equal(delegate.thinkingOptionId, "high");
  const careful = run("Write the changelog entry", ["--mode", "accept-edits"]);
  assert.match(await notes(careful.agentId), /Permissions: Accept edits is not offered here, so it runs with Ask\./);
  assert.equal((await live(onlyDelegate(careful.agentId))).currentModeId, "auto");
  const editor = run("Plan the edit", ["--mode", "accept-edits"]);
  assert.equal((await live(onlyDelegate(editor.agentId))).currentModeId, "acceptEdits");
  console.log("PASS: chosen modes map to each provider's own, Max steps down to High, and Accept edits falls back to Ask where it has no equivalent");

  const plainDelegate = onlyDelegate(plain.agentId);
  await client.setAgentOptions(plain.agentId, { speed: "fast" });
  assert.equal((await live(plainDelegate)).options.service_tier, "priority", "Speed applies to the running model at once");
  await assert.rejects(client.setAgentOptions(plain.agentId, { speed: "flex" }), /flex/);
  assert.equal((await live(plain.agentId)).options.speed, "fast", "a refused change keeps the old value");
  assert.equal((await live(plainDelegate)).options.service_tier, "priority");
  await eventually(async () => /fixture-builder\/fixture could not change its settings now: .*fixture-builder has no flex tier/.test(await notes(plain.agentId)), "the refusal note");
  console.log("PASS: Speed reached the running model straight away, and a refused Speed kept the old value with a note saying why");

  await client.setAgentMode(plain.agentId, "full-access");
  assert.equal((await live(plainDelegate)).currentModeId, "auto", "a mode waits for the next message");
  await eventually(async () => /Permissions: Full access \(“Full Access”\)\. fixture-builder\/fixture uses it from your next message\./.test(await notes(plain.agentId)), "the mode note");
  send(plain.agentId, "Write the next section");
  assert.equal((await live(plainDelegate)).currentModeId, "full-access");
  assert.match(logs(plainDelegate), /Running in full-access mode with options \{"service_tier":"priority","plan_mode":false\}/);
  await client.setAgentMode(plain.agentId, "plan");
  assert.equal((await live(plainDelegate)).options.plan_mode, true, "Codex plans through its toggle, applied at once");
  console.log("PASS: a permission change reached the running model with the next message, and Plan set Codex's Plan toggle");

  await client.setAgentThinkingOption(plain.agentId, "high");
  await eventually(async () => /Thinking: High\. fixture-builder\/fixture cannot change thinking while it runs, so your next message starts a new fixture-builder\/fixture chat with High\. It gets a summary of this chat, not the full history/.test(await notes(plain.agentId)), "the restart note");
  assert.equal(delegatesOf(plain.agentId).length, 1, "nothing restarts before the next message");
  send(plain.agentId, "Write the summary again");
  const restarted = onlyDelegate(plain.agentId);
  assert.notEqual(restarted, plainDelegate);
  // The old model's work is in the handoff, so its chat is archived once the new one has the message.
  await eventually(() => delegatesOf(plain.agentId).length === 1, "the replaced delegate to be archived");
  delegate = await live(restarted);
  assert.equal(delegate.thinkingOptionId, "high");
  assert.equal(delegate.currentModeId, "auto");
  assert.deepEqual(delegate.options, { service_tier: "priority", plan_mode: true }, "the restart keeps the other settings");
  assert.match(await notes(plain.agentId), /Auto → Default · fixture-builder\/fixture \(thinking: High\) · thinking changed/);
  assert.equal(answeredBy(logs(plain.agentId), "fixture-builder", "Write the summary again").attachments, "handoff-summary");
  console.log("PASS: a thinking change restarted the same model with the new level, its other settings and a handoff summary");

  send(plain.agentId, "/reroute planning");
  delegate = await live(onlyDelegate(plain.agentId));
  assert.equal(delegate.currentModeId, "plan", "Plan carries over to a Claude-style model as its Plan mode");
  assert.equal(delegate.thinkingOptionId, "high");
  console.log("PASS: /reroute carried the chat's permissions and thinking to the next model");

  // Switching a chat to Auto prepends its history; only the new message decides the tier.
  const existing = json("run", "--workspace", workspace, "--provider", "fixture-builder/fixture", "--wait-timeout", "15s", "Plan and review the release");
  assert.equal(existing.status, "completed");
  await switchProvider(existing.agentId, "auto-router", "auto", "Write a summary");
  await eventually(async () => inspect(existing.agentId).Status.toLowerCase() === "idle" && /Auto →/.test(await notes(existing.agentId)), "the switched chat's reply");
  assert.match(await notes(existing.agentId), /Auto → Default · fixture-builder\/fixture \(thinking: Medium\) · no keywords matched/);
  const switched = answeredBy(logs(existing.agentId), "fixture-builder", "Write a summary");
  assert.equal(switched.attachments, "handoff-summary", "the delegate should still get the chat history");
  console.log("PASS: a chat switched to Auto routed on the new message, not its history, and passed the history on");

  const v2 = { ...ROUTING, tiers: ROUTING.tiers.filter((tier) => tier.id !== "spread").map(({ pick: _pick, ...tier }) => tier) };
  setRouting(v2, 2);
  const fromV2 = run("Plan from v2 settings");
  assert.equal(fromV2.status, "completed");
  assert.match(await notes(fromV2.agentId), /Auto → Planning · fixture-planner\/fixture \(thinking: High\) · matched “plan”\./);
  console.log("PASS: v2 settings were migrated to v3 and route in order as before");

  // The classifier, on fixture-planner: keywords still win, a named tier routes, and a slow answer falls back.
  setRouting({ ...ROUTING, classifier: { mode: "model", provider: "fixture-planner", model: "fixture" } });
  const helpers = () => json("agent", "ls", "-a", "-g", "--label", "auto-router.classifier=1");
  const running = (list) => list.filter((agent) => !agent.archivedAt && agent.status !== "archived");
  const helpersBefore = helpers().length;
  const classified = run("Write the docs [classify:Planning]");
  assert.equal(classified.status, "completed");
  assert.match(await notes(classified.agentId), /Auto → Planning · fixture-planner\/fixture \(thinking: High\) · classified by fixture-planner\/fixture in \d+\.\d s/);
  answeredBy(logs(classified.agentId), "fixture-planner", "Write the docs [classify:Planning]");
  const keyworded = run("Plan the docs [classify:Default]");
  assert.match(await notes(keyworded.agentId), /Auto → Planning · .* · matched “plan”/);
  const slow = run("Write the notes [classify-slow]");
  assert.equal(slow.status, "completed");
  assert.match(await notes(slow.agentId), /Auto → Default · fixture-builder\/fixture .*· classifier fixture-planner\/fixture took longer than 8\.0 s, so it used the default tier/);
  answeredBy(logs(slow.agentId), "fixture-builder", "Write the notes [classify-slow]");
  console.log("PASS: the classifier routed an unmatched message, keywords still won, and a slow classifier fell back to the default tier with a note");

  // The harder-tier check: it moves a chat up when told to, and stays otherwise.
  setRouting({ ...ROUTING, escalate: "auto", classifier: { mode: "model", provider: "fixture-planner", model: "fixture" } });
  const rising = run("Write the glossary [classify:Default]");
  assert.match(await notes(rising.agentId), /Auto → Default · fixture-builder\/fixture/);
  const warmHelper = () => eventually(() => {
    const waiting = running(helpers());
    return waiting.length === 1 && /idle/i.test(inspect(waiting[0].id).Status) && logs(waiting[0].id).includes("Reply with only the word ready") && logs(waiting[0].id).includes(" received ");
  }, "a warmed-up classifier helper");
  await warmHelper();
  assert.equal(send(rising.agentId, "Add three more entries to the glossary please").status, "completed");
  answeredBy(logs(rising.agentId), "fixture-builder", "Add three more entries to the glossary please");
  await warmHelper();
  const harder = "Restructure the glossary around the new domain model [harder:Planning]";
  assert.equal(send(rising.agentId, harder).status, "completed");
  assert.equal(answeredBy(logs(rising.agentId), "fixture-planner", harder).attachments, "handoff-summary");
  assert.match(await notes(rising.agentId), /Auto → Planning · fixture-planner\/fixture \(thinking: High\) · harder task · needs planning/);
  setRouting({ ...ROUTING, classifier: { mode: "model", provider: "fixture-planner", model: "fixture" } });
  console.log("PASS: the harder-tier check kept an ordinary follow-up in place and moved a harder one up");

  // Each question had a helper of its own, removed after its answer; one started helper waits for the next.
  assert.match(await notes(run("Write the readme [classify:Planning]").agentId), /classified by fixture-planner\/fixture/);
  const before = await eventually(() => {
    const now = running(helpers());
    return now.length === 1 ? now : false;
  }, "one waiting classifier helper");
  if (modern) await eventually(() => helpers().length === 1, "the helpers that answered to be deleted");
  else assert(helpers().length >= helpersBefore + 4, `three questions should use three helpers, plus the waiting one: ${JSON.stringify(helpers().map(({ id, archivedAt }) => ({ id, archivedAt })))}`);
  console.log(`PASS: every classified chat had a classifier session of its own, ${modern ? "deleted" : "archived"} after it answered, and one started helper waits for the next`);

  // Helpers left by a daemon that died, or that an earlier Auto archived, go once the plugin starts again.
  // More than one batch of them, and an ordinary agent beside them that must stay.
  const host = await hostClient();
  const leave = async (labels) => {
    const agent = await host.createAgent({ provider: "fixture-planner", model: "fixture", cwd: scratch.cwd, workspaceId: workspace, labels });
    await host.archiveAgent(agent.id);
    return agent.id;
  };
  const leftovers = [];
  for (let batch = 0; batch < 6; batch++) leftovers.push(...(await Promise.all(Array.from({ length: 10 }, () => leave({ "auto-router.classifier": "1" })))));
  const bystander = await leave({ "someone.else": "1" });
  const delegatesBefore = delegatesOf(classified.agentId).map(idOf);
  await scratch.crash();
  const after = run("Write the changelog [classify:Planning]");
  assert.match(await notes(after.agentId), /classified by fixture-planner\/fixture/);
  await eventually(() => {
    const now = running(helpers());
    return now.length === 1 && now[0].id !== before[0].id && (!modern || helpers().length === 1);
  }, "the leftover classifier helpers to be removed").catch((error) => {
    throw new Error(`${error.message}: ${JSON.stringify(helpers().map(({ id, status, archivedAt, createdAt }) => ({ id, status, archivedAt, createdAt })))} (before: ${before[0].id})`);
  });
  if (!modern) assert(leftovers.every((id) => inspect(id)), "an older host keeps archived helpers");
  assert.equal(idOf(inspect(bystander)), bystander, "an agent without the helper label stays");
  assert.deepEqual(delegatesOf(classified.agentId).map(idOf), delegatesBefore, "delegates stay");
  console.log(`PASS: after a crash, ${modern ? "all 61 leftover classifier helpers were deleted, archived ones included," : "the leftover classifier helper was archived"} and a new one answered`);

  // A full model that resets within the hour keeps its chat, even with a spare model and the question on.
  writeFileSync(join(scratch.home, "fixture-usage.json"), JSON.stringify({ "fixture-builder": { usedPct: 92, resetsAt: new Date(Date.now() + 40 * 60_000).toISOString() } }));
  setRouting({ ...withSpare, quotaThreshold: 100 });
  const patient = run("Write the footnotes");
  answeredBy(logs(patient.agentId), "fixture-builder", "Write the footnotes");
  await scratch.restart();
  setRouting({ ...withSpare, quotaThreshold: 90, askOnQuota: true });
  assert.equal(send(patient.agentId, "Write more footnotes").status, "completed");
  answeredBy(logs(patient.agentId), "fixture-builder", "Write more footnotes");
  assert.match(await notes(patient.agentId), /fixture-builder\/fixture is at 92% of its 5-hour limit, which resets in \d+ min\. This chat stays on it until then/);
  console.log("PASS: a chat whose model has room again within the hour stayed on it and said when");

  setRouting(ROUTING_V1, 1);
  const migrated = run("Review the migration");
  assert.equal(migrated.status, "completed");
  answeredBy(logs(migrated.agentId), "fixture-planner", "Review the migration");
  assert.match(await notes(migrated.agentId), /Auto → Planning · fixture-planner\/fixture \(thinking: Low, Medium not offered\) · matched its pattern/);
  const unmatched = run("Write the changelog");
  assert.equal(unmatched.status, "completed");
  answeredBy(logs(unmatched.agentId), "fixture-builder", "Write the changelog");
  assert.match(await notes(unmatched.agentId), /Auto → Default · fixture-builder\/fixture \(thinking: Medium\) · no keywords matched/);
  console.log("PASS: v0.1 settings were migrated to tiers and routed the same way");

  // A pattern that would take minutes on this message is stopped, and the chat says so.
  setRouting({ ...ROUTING, tiers: ROUTING.tiers.map((tier) => (tier.id === "broken" ? { ...tier, pattern: "(x|x)*$" } : tier)) });
  const started = Date.now();
  const slowPattern = run(`Write ${"x".repeat(40)}!`);
  assert.equal(slowPattern.status, "completed");
  assert(Date.now() - started < 15_000, "the daemon should not stall on the pattern");
  assert.match(await notes(slowPattern.agentId), /Auto → Default · .*The pattern for Broken first took too long on this message, so it did not count\./);
  console.log("PASS: a pattern that runs too long was stopped and counted as no match, with a note");

  // Keywords in a code block or inline code do not pick the tier.
  setRouting(ROUTING);
  const pasted = run("Why does this fail?\n```\nERROR: plan review failed\n```\nand what is `review()`?");
  assert.match(await notes(pasted.agentId), /Auto → Default · fixture-builder\/fixture .*· no keywords matched/);
  console.log("PASS: keywords inside code blocks and inline code were ignored");

  // A delegate deleted mid-turn ends the turn instead of leaving the chat working forever.
  const doomed = run("Plan a long job [slow]", ["--no-wait"]);
  const doomedDelegate = await eventually(() => {
    const child = delegatesOf(doomed.agentId)[0];
    return child && inspect(idOf(child)).Status?.toLowerCase().includes("running") ? idOf(child) : false;
  }, "the slow delegate to start");
  command(["agent", "delete", doomedDelegate]);
  await eventually(() => !/running/i.test(inspect(doomed.agentId).Status ?? ""), "the Auto turn to end", 250);
  const again = send(doomed.agentId, "Plan it again");
  assert.equal(again.status, "completed");
  assert.match(await notes(doomed.agentId), /no longer available\. Auto is starting a new one with a handoff summary/);
  answeredBy(logs(doomed.agentId), "fixture-planner", "Plan it again");
  console.log("PASS: a delegate deleted mid-turn ended the Auto turn, and the next message started a new delegate");

  // A model that fails at once can fail before the host confirms the message; its tier is on record anyway.
  for (const round of [1, 2, 3]) {
    const failing = run(`Write part ${round} [fail-now]`, ["--no-wait"]);
    const [turn] = await eventually(() => {
      const turns = logged(failing.agentId, "turn");
      return turns.length > 0 && turns;
    }, "the failed turn in the log");
    assert.deepEqual([turn.outcome, turn.tierId, turn.model], ["failed", "default", "fixture-builder/fixture"]);
  }
  console.log("PASS: turns that failed at once were logged with their tier and model");

  // A provider can acknowledge Stop and work on. Paseo 0.23 then calls the turn canceled after 2 s.
  const stubborn = run("Plan the stubborn job");
  const [stubbornDelegate] = delegatesOf(stubborn.agentId).map(idOf);
  const stubbornClient = await hostClient();
  void stubbornClient.sendAgentMessage(stubborn.agentId, "Change the files [ignore-stop]").catch(() => undefined);
  await new Promise((done) => setTimeout(done, 700));
  await stubbornClient.cancelAgent(stubborn.agentId);
  assert.equal(send(stubborn.agentId, "Plan the calmer job").status, "completed");
  answeredBy(logs(stubborn.agentId), "fixture-planner", "Plan the calmer job");
  assert.deepEqual(delegatesOf(stubborn.agentId).map(idOf), [stubbornDelegate], "the chat keeps its delegate");
  await new Promise((done) => setTimeout(done, 6_000));
  assert(!existsSync(join(scratch.home, "fixture-worked.log")), "the model must not work on after Stop");
  console.log("PASS: Stop also stopped a provider that acknowledged it and worked on, and the next message was answered");

  // Stop while the delegate's session is still opening, as right after a restart.
  const reopening = run("Plan the reopening");
  const [reopened] = delegatesOf(reopening.agentId).map(idOf);
  await scratch.restart();
  const slowOpen = join(scratch.home, "fixture-slow-open");
  writeFileSync(slowOpen, "");
  const stopClient = await hostClient();
  void stopClient.sendAgentMessage(reopening.agentId, "Delete the old plans [slow]").catch(() => undefined);
  await new Promise((done) => setTimeout(done, 700));
  await stopClient.cancelAgent(reopening.agentId);
  // Its session needs 3 s to open, twice where Stop reloads it. The [slow] reply would run for 30 s.
  await eventually(() => logs(reopened).includes("Delete the old plans"), "the stopped message to reach the delegate");
  await eventually(() => !/running/i.test(inspect(reopened).Status), "the reopened delegate to stop", 60);
  rmSync(slowOpen);
  assert.doesNotMatch(logs(reopened), /received .*Delete the old plans/, "the delegate must not answer a stopped message");
  assert.equal(send(reopening.agentId, "Plan the next step").status, "completed");
  answeredBy(logs(reopening.agentId), "fixture-planner", "Plan the next step");
  assert.deepEqual(delegatesOf(reopening.agentId).map(idOf), [reopened], "the chat keeps its delegate");
  console.log("PASS: Stop while the delegate's session was still opening stopped it, and the next message went to the same delegate");

  {
    // Moves inside one provider, and plans. From here both fixtures count as providers that can keep a conversation.
    const lite = (id, provider) => ({ id, provider, model: "fixture-lite", thinking: "", readsImages: true, enabled: true, quotaThreshold: null });
    const building = {
      ...ROUTING,
      afterPlan: "ask",
      buildTierId: "lite",
      tiers: [
        { id: "claudish", name: "Claudish", keywords: ["novel"], entries: [{ ...lite("cl", "fixture-planner"), model: "fixture" }] },
        { id: "codish", name: "Codish", keywords: ["poem"], entries: [{ ...lite("co", "fixture-builder"), model: "fixture" }] },
        { id: "lite", name: "Lite", keywords: [], entries: [lite("lp", "fixture-planner"), lite("lb", "fixture-builder")] },
      ],
      defaultTierId: "lite",
    };
    setRouting(building);
    // Earlier tests put the builder over its limit, and a build tier passes over such a model.
    rmSync(join(scratch.home, "fixture-usage.json"), { force: true });
    await scratch.restart(["fixture-planner", "fixture-builder"]);
    const mover = run("Write a novel");
    const before = onlyDelegate(mover.agentId);
    const { key: novelKey } = answeredBy(logs(mover.agentId), "fixture-planner", "Write a novel");
    send(mover.agentId, "/reroute lite Shorten it");
    const after = answeredBy(logs(mover.agentId), "fixture-planner", "Shorten it");
    await eventually(() => delegatesOf(mover.agentId).length === 1, "one delegate");
    const moveNotes = await notes(mover.agentId);
    if (modern) {
      assert.deepEqual([after.key, after.attachments], [novelKey, ""], "the same session has the message, with no summary");
      assert.equal(onlyDelegate(mover.agentId), before);
      assert.match(moveNotes, /Auto → Lite · fixture-planner\/fixture-lite.*It has this chat's whole conversation\./);
      const moved = await live(before);
      assert.equal(moved.model, "fixture-lite");
      await eventually(async () => (await live(before)).title === "Auto · fixture-planner/fixture-lite", "the delegate's new title");
      assert.deepEqual([(await live(before)).labels["auto-router.model"], (await live(before)).labels["auto-router.tier"]], ["fixture-planner/fixture-lite", "lite"]);
      await client.setAgentThinkingOption(mover.agentId, "high");
      await eventually(async () => (await live(before)).thinkingOptionId === "high", "the thinking change");
      assert.match(await notes(mover.agentId), /uses it from your next message and keeps the whole conversation/);
      await scratch.restart();
      send(mover.agentId, "Shorten it again");
      const again = answeredBy(logs(mover.agentId), "fixture-planner", "Shorten it again");
      assert.deepEqual([again.key, again.attachments], [novelKey, ""]);
      assert.match(logs(before), /Reading the request with high thinking\.[\s\S]*Running on fixture-lite/);
      console.log("PASS: a move inside a provider and a thinking change kept the session, its conversation and its delegate, also after a restart");
    } else {
      assert.notEqual(after.key, novelKey);
      assert.equal(after.attachments, "handoff-summary");
      assert.match(moveNotes, /It has a summary of this chat, not the whole conversation\./);
      console.log("PASS: on this host a move inside a provider still passes a summary to a new session");
    }

    const planOf = async (chat) => (await live(chat)).pendingPermissions?.find((item) => item.kind === "plan");
    for (const [word, provider, tier] of [["novel", "fixture-planner", "Claudish"], ["poem", "fixture-builder", "Codish"]]) {
      const author = run(`Outline a ${word} [ask-plan]`, ["--no-wait"]);
      const plan = await eventually(() => planOf(author.agentId), `${provider}'s plan`);
      await new Promise((done) => setTimeout(done, 1_000));
      assert((await planOf(author.agentId))?.id === plan.id, "the plan stays open, also once its turn has ended");
      const offered = plan.actions.find((action) => action.id === "auto-router-build");
      assert.equal(offered?.label, modern ? "Implement on Fixture Lite" : undefined);
      const host = await scratch.hostClient();
      await host.respondToPermission(author.agentId, plan.id, { behavior: "allow", selectedActionId: offered?.id ?? "implement" });
      const model = modern ? "fixture-lite" : "fixture";
      await eventually(() => logs(author.agentId).includes(`built the plan on ${model}`), `${provider}'s build`);
      await eventually(async () => (await live(author.agentId)).status === "idle", "the build's turn to end");
      assert.equal(await planOf(author.agentId), undefined);
      assert.equal(send(author.agentId, "Add a title").status, "completed");
      answeredBy(logs(author.agentId), provider, "Add a title");
      const builds = logged(author.agentId, "route").filter((event) => event.cause === "build");
      assert.deepEqual(builds.map((event) => [event.fromTier, event.tier, event.kept, event.chosenBy]), modern ? [[tier, "Lite", true, undefined]] : []);
    }
    console.log(`PASS: plans approved through Auto were built ${modern ? "on the build tier's model in the same session" : "by the model that planned"}, whether the build joins the turn or starts one`);

    const poet = run("Outline a poem [ask-plan]", ["--no-wait"]);
    await eventually(() => planOf(poet.agentId), "the plan");
    assert.equal(send(poet.agentId, "Make it shorter").status, "completed");
    answeredBy(logs(poet.agentId), "fixture-builder", "Make it shorter");
    assert.equal(await planOf(poet.agentId), undefined, "a message instead of an answer withdraws the plan");
    send(poet.agentId, "Outline it again [ask-plan]", ["--no-wait"]);
    const second = await eventually(() => planOf(poet.agentId), "the second plan");
    await (await scratch.hostClient()).respondToPermission(poet.agentId, second.id, { behavior: "deny", selectedActionId: "dismiss" });
    await eventually(async () => !(await planOf(poet.agentId)), "the plan to be dismissed");
    assert.equal((await live(onlyDelegate(poet.agentId))).model, "fixture");
    assert.doesNotMatch(logs(poet.agentId), /built the plan/);
    console.log("PASS: a plan answered with a message or dismissed was withdrawn, and the chat stayed on its model");
  }

  setRouting({ tiers: [{ id: "only", name: "Only", entries: [{ id: "x", provider: "fixture-broken", model: "fixture" }] }], defaultTierId: "only" });
  const unstartable = run("Write a summary", ["--no-wait"]);
  await eventually(() => inspect(unstartable.agentId).Status.toLowerCase().includes("error"), "the start failure");
  assert.match(logs(unstartable.agentId), /\[System Error\] No route could start\. fixture-broken\/fixture \(thinking: Low, Medium not offered\): failed to start: fixture-broken cannot start/);
  await eventually(() => logged(unstartable.agentId, "turn").length === 1, "the start failure in the log");
  assert.deepEqual(logged(unstartable.agentId, "turn").map(({ outcome, tierId, model }) => [outcome, tierId, model]), [["failed", "only", undefined]]);
  console.log("PASS: when no model can start, the chat shows why and the tier's failure is logged");

  // Every decision above is in the local log, and nothing anyone typed is.
  const logFile = join(scratch.home, "plugin-data/auto-router/routing.jsonl");
  const events = readFileSync(logFile, "utf8").trim().split("\n").map((line) => JSON.parse(line));
  const has = (match) => assert(events.some((event) => Object.entries(match).every(([key, value]) => event[key] === value)), `no ${JSON.stringify(match)} in the routing log`);
  has({ type: "route", cause: "first-message", chat: autoId, tier: "Planning", to: "fixture-planner/fixture" });
  has({ type: "route", cause: "reroute", chat: busy.agentId, returned: true, to: "fixture-builder/fixture" });
  has({ type: "route", cause: "lost", chat: autoId, returned: true });
  has({ type: "route", cause: "quota-exhausted", chat: resumed.agentId });
  has({ type: "outage", kind: "overloaded", chat: overloaded.agentId, model: "fixture-builder/fixture" });
  has({ type: "outage-retry", chat: overloaded.agentId });
  has({ type: "route", cause: "outage", chat: outageMoved.agentId, to: "fixture-spare/fixture" });
  has({ type: "route", cause: "harder-tier", chat: rising.agentId, tier: "Planning" });
  has({ type: "classify", purpose: "harder-tier", outcome: "stay", chat: rising.agentId });
  has({ type: "classify", purpose: "first-message", outcome: "answered", chat: classified.agentId, tier: "Planning" });
  has({ type: "classify", purpose: "first-message", outcome: "failed", chat: slow.agentId });
  has({ type: "choice", about: "over-quota", choice: "switch", chat: review.agentId });
  has({ type: "quota", outcome: "stay-reset-soon", chat: patient.agentId });
  const quotaMove = events.find((event) => event.chat === review.agentId && event.cause === "over-quota");
  assert(quotaMove && !("chosenBy" in quotaMove) && !("method" in quotaMove), `a move off a used-up limit is nobody's choice of tier: ${JSON.stringify(quotaMove)}`);
  assert.doesNotMatch(readFileSync(logFile, "utf8"), /verification task|paper account|glossary|footnotes|needs planning|at capacity|Overloaded errors/);
  assert.equal(statSync(logFile).mode & 0o777, 0o600);
  console.log("PASS: the routing log held every decision, no message text, and is private to the user");

  command(["agent", "archive", autoId]);
  await eventually(
    () => delegatesOf(autoId).length === 0,
    "Auto's delegates to be archived with it",
  );
  console.log("PASS: archiving Auto archived its delegates");
}

try {
  if (serveUi) {
    console.log(`Open http://${scratch.endpoint}/ in a browser on this machine. Press Ctrl+C to stop.`);
    await new Promise((done) => {
      process.once("SIGINT", done);
      process.once("SIGTERM", done);
    });
  } else {
    await (part === "makers" ? makersAndBalance() : part === "reload" ? reloads() : part === "between" ? betweenTurns() : scenarios());
  }
} catch (error) {
  console.error(error);
  console.error(scratch.failureContext());
  process.exitCode = 1;
} finally {
  await scratch.stop();
}
