// Usage: node test/e2e/cli.test.mjs /absolute/npm-prefix-with-@getpaseo/cli [--serve-ui]
import assert from "node:assert/strict";
import { writeFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { createScratch, ROUTING } from "./harness.mjs";

const prefix = process.argv[2] && resolve(process.argv[2]);
assert(prefix, "Pass an npm prefix that contains @getpaseo/cli");
const serveUi = process.argv.includes("--serve-ui");
const scratch = await createScratch({ prefix, web: serveUi });
const { json, command, eventually, workspace, image, notes } = scratch;
console.log(`Paseo ${scratch.version}. Scratch directory: ${scratch.root}`);

const AUTO = "auto-router/auto";
const logs = (id) => command(["agent", "logs", id]);
const inspect = (id) => json("agent", "inspect", id);
const run = (text, extra = []) => json("run", "--workspace", workspace, "--provider", AUTO, "--wait-timeout", "15s", ...extra, text);
const send = (id, text, extra = []) => json("send", id, ...extra, text);
const agents = () => json("agent", "ls", "--global");
const idOf = (agent) => agent.id ?? agent.Id;

/** Returns the session key of the fixture that answered `text`, asserting the whole streamed reply arrived. */
function answeredBy(log, provider, text) {
  const line = log.split("\n").find((entry) => entry.includes(`]: ${text}`) && entry.includes(" received "));
  assert(line, `No reply to "${text}" in:\n${log}`);
  const match = line.match(new RegExp(`${provider} ([0-9a-f-]{36}) received (\\d+) image\\(s\\), attachments \\[([^\\]]*)\\]`));
  assert(match, `Expected ${provider} to answer "${text}", got: ${line}`);
  return { key: match[1], images: Number(match[2]), attachments: match[3] };
}

function delegatesOf(autoId) {
  return agents().filter((agent) => inspect(idOf(agent)).ParentAgentId === autoId);
}

async function scenarios() {
  // The settings store reads its file on every read, so a test can change routes while the daemon runs.
  const setRouting = (values) =>
    writeFileSync(join(scratch.home, "plugin-settings/auto-router/routing.json"), JSON.stringify({ version: 1, values }));
  // First, on a fresh daemon: providers still report `loading` until their catalogue is probed.
  setRouting({});
  const fresh = run("Write a summary");
  assert.equal(fresh.status, "completed");
  assert.match(await notes(fresh.agentId), /Auto has no routes yet, so it used the first available provider/);
  assert.match(await notes(fresh.agentId), /Choose where Auto sends chats in Settings → Plugins → Auto router/);
  assert.match(logs(fresh.agentId), /fixture-(planner|builder) [0-9a-f-]+ received/);
  console.log("PASS: with no routes, Auto used an available provider and pointed to its settings");
  setRouting(ROUTING);

  const first = run("Plan a verification task");
  assert.equal(first.status, "completed");
  const autoId = first.agentId;
  let log = logs(autoId);
  const planner = answeredBy(log, "fixture-planner", "Plan a verification task");
  assert.match(await notes(autoId), /Auto → fixture-planner\/fixture · matched rule “Planning”/);
  // The reply streams as three growing snapshots; a broken merge would duplicate or cut it.
  assert.equal(log.split("received 0 image(s), attachments []: Plan a verification task").length, 2);
  assert.match(log, /inspect/i, "the delegate's tool call should reach the Auto chat");
  console.log("PASS: first message routed by rule, streamed reply merged, tool call relayed");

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
  assert.match(logs(autoId) + JSON.stringify(inspect(autoId)), /set as text-only/);
  console.log("PASS: an image for a chat bound to a text-only target failed before dispatch with guidance");

  const withImage = run("Plan with the supplied pixel", ["--image", image]);
  assert.equal(withImage.status, "completed");
  log = logs(withImage.agentId);
  assert.equal(answeredBy(log, "fixture-builder", "Plan with the supplied pixel").images, 1);
  assert.match(await notes(withImage.agentId), /Skipped fixture-planner\/fixture \(cannot read images\)/);
  console.log("PASS: a text-only target was skipped for an image, and the image reached the delegate");

  const fallback = run("Plan a fallback [fail-start]");
  assert.equal(fallback.status, "completed");
  log = logs(fallback.agentId);
  answeredBy(log, "fixture-planner", "Plan a fallback [fail-start]");
  assert.match(await notes(fallback.agentId), /Skipped fixture-broken\/fixture \(failed to start/);
  console.log("PASS: a target that failed to start fell through to the next candidate");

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
  assert.match(await notes(autoId), /Auto → fixture-builder\/fixture · chosen with \/reroute/);
  assert.equal(send(autoId, "Keep going").status, "completed");
  assert.equal(answeredBy(logs(autoId), "fixture-builder", "Keep going").key, builder.key);
  console.log("PASS: /reroute moved the chat with a handoff summary, and follow-ups stay on the new delegate");

  const builderDelegate = delegatesOf(autoId).find((agent) => agent.provider.startsWith("fixture-builder"));
  command(["agent", "archive", idOf(builderDelegate)]);
  assert.equal(send(autoId, "Plan after the delegate was archived").status, "completed");
  log = logs(autoId);
  assert.match(await notes(autoId), /delegate is no longer available/);
  const replacement = answeredBy(log, "fixture-planner", "Plan after the delegate was archived");
  assert.equal(replacement.attachments, "handoff-summary");
  assert.notEqual(replacement.key, planner.key);
  console.log("PASS: an archived delegate was replaced with a handoff summary");

  setRouting({ defaultTarget: "fixture-broken/fixture" });
  const unstartable = run("Write a summary", ["--no-wait"]);
  await eventually(() => inspect(unstartable.agentId).Status.toLowerCase().includes("error"), "the start failure");
  assert.match(logs(unstartable.agentId), /\[System Error\] No route could start\. fixture-broken\/fixture: failed to start: fixture-broken cannot start/);
  console.log("PASS: when no route can start, the chat shows why");


  command(["agent", "archive", autoId]);
  await eventually(
    () => agents().filter((agent) => inspect(idOf(agent)).ParentAgentId === autoId).length === 0,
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
    await scenarios();
  }
} catch (error) {
  console.error(error);
  console.error(scratch.failureContext());
  process.exitCode = 1;
} finally {
  await scratch.stop();
}
