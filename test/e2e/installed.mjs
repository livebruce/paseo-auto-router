// End-to-end test against an existing Paseo daemon where auto-router is already installed.
// Usage: node test/e2e/installed.mjs /npm-prefix-with-@getpaseo/cli [--host 127.0.0.1:6767] [--home ~/.paseo]
//
// Uses real providers (Claude Code and Codex with small models) and costs real usage. It works in
// a throwaway workspace, replaces the plugin's routing settings for the run, and on exit archives
// its chats and workspace and restores the settings file as it found it. It never restarts the
// daemon; the scratch-daemon suites cover restarts.
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { homedir, tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { pathToFileURL } from "node:url";
import { deflateSync } from "node:zlib";
import { checkAgent, liveChecks } from "./harness.mjs";

const args = process.argv.slice(2);
const option = (name, fallback) => (args.includes(name) ? args[args.indexOf(name) + 1] : fallback);
const prefix = args[0] && resolve(args[0]);
assert(prefix, "Pass an npm prefix that contains @getpaseo/cli");
const host = option("--host", "127.0.0.1:6767");
const home = option("--home", join(homedir(), ".paseo"));
const CLAUDE = "claude/claude-haiku-5-5";
const CODEX = "codex/gpt-6-luna";

const cli = join(prefix, "node_modules/.bin/paseo");
// Inherited PASEO_* variables would make the CLI act as the calling agent; drop them.
const env = Object.fromEntries(Object.entries(process.env).filter(([key]) => !key.startsWith("PASEO_")));
const root = mkdtempSync(join(tmpdir(), "auto-router-installed-"));
const cwd = join(root, "auto-router-check");
mkdirSync(cwd);
execFileSync("git", ["init", "-q", "-b", "main", cwd]);
execFileSync("git", ["-C", cwd, "-c", "user.name=Auto router check", "-c", "user.email=check@example.invalid", "commit", "-q", "--allow-empty", "-m", "init"]);

const command = (list) => {
  try {
    return execFileSync(cli, [...list, "--host", host], { env, cwd, encoding: "utf8", timeout: 60_000, stdio: ["ignore", "pipe", "pipe"] }).trim();
  } catch (error) {
    throw new Error(`paseo ${list.join(" ")} failed: ${error.stdout || ""}\n${error.stderr || error.message}`, { cause: error });
  }
};
const json = (...list) => JSON.parse(command([...list, "--json"]));
const inspect = (id) => json("agent", "inspect", id);
const idOf = (agent) => agent.id ?? agent.Id;

async function eventually(check, name, seconds = 180) {
  let last;
  for (const end = Date.now() + seconds * 1000; Date.now() < end; ) {
    try {
      const result = await check();
      if (result) return result;
    } catch (error) {
      if (error?.fatal) throw error;
      last = error;
    }
    await delay(1000);
  }
  throw new Error(`Timed out waiting for ${name}`, { cause: last });
}

const { createHostClient } = await import(pathToFileURL(join(prefix, "node_modules/@getpaseo/client/dist/node/index.js")));
const client = createHostClient(host, { clientId: "auto-router-installed-e2e", clientType: "cli" });
await client.connect();
const timeline = async (id) => (await client.fetchAgentTimeline(id, { direction: "tail", limit: 400 })).entries.map(({ item }) => item);
const notes = async (id) => (await timeline(id)).filter((item) => item.type === "notification").map((item) => item.message).join("\n");

const settingsFile = join(home, "plugin-settings/auto-router/routing.json");
const originalSettings = existsSync(settingsFile) ? readFileSync(settingsFile, "utf8") : null;
const setRouting = (values) => {
  mkdirSync(join(home, "plugin-settings/auto-router"), { recursive: true });
  writeFileSync(settingsFile, JSON.stringify({ version: 3, values }));
};
const clearRouting = () => rmSync(settingsFile, { force: true });

const checks = liveChecks();
const created = [];
let workspace;

/** Waits for Auto to go idle, allowing any permission when `allow` is set. A turn error is fatal. */
async function settle(id, label, { allow = false } = {}) {
  return eventually(async () => {
    const agent = inspect(id);
    if (agent.PendingPermissions?.length) {
      if (!allow) throw Object.assign(new Error(`${label}: unexpected permission ${JSON.stringify(agent.PendingPermissions)}`), { fatal: true });
      json("permit", "allow", id, "--all");
      return false;
    }
    const status = agent.Status.toLowerCase();
    if (status.includes("error")) checkAgent({ status: "error", lastError: (await client.fetchAgent({ agentId: id })).agent.lastError }, label);
    return status === "idle" ? agent : false;
  }, label);
}
/** Sends `text` and waits until that message has an answer after it, then returns the answer's text. */
async function turn(id, text, { extra = [], allow = false, label = text.slice(0, 40), fresh = false } = {}) {
  if (!fresh) send(id, text, extra);
  return eventually(async () => {
    const items = await timeline(id);
    const start = items.findLastIndex((item) => item.type === "user_message" && item.text.trim() === text.trim());
    if (start === -1) return false;
    await settle(id, label, { allow });
    const after = (await timeline(id)).slice(start + 1);
    const reply = after.filter((item) => item.type === "assistant_message").map((item) => item.text).join("");
    return reply.length > 0 ? reply : false;
  }, label);
}
function run(text, extra = []) {
  const result = json("run", "--workspace", workspace, "--provider", "auto-router/auto", "--no-wait", ...extra, text);
  created.push(result.agentId);
  return result.agentId;
}
const send = (id, text, extra = []) => json("send", id, "--no-wait", ...extra, text);
const delegatesOf = (autoId) => json("agent", "ls", "--global").filter((agent) => inspect(idOf(agent)).ParentAgentId === autoId);

/** A 16×16 solid red PNG. */
function redPng() {
  const crcTable = Array.from({ length: 256 }, (_, n) => {
    let c = n;
    for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
    return c >>> 0;
  });
  const crc = (buffer) => {
    let c = 0xffffffff;
    for (const byte of buffer) c = crcTable[(c ^ byte) & 0xff] ^ (c >>> 8);
    return (c ^ 0xffffffff) >>> 0;
  };
  const chunk = (type, data) => {
    const body = Buffer.concat([Buffer.from(type), data]);
    const out = Buffer.alloc(body.length + 8);
    out.writeUInt32BE(data.length, 0);
    body.copy(out, 4);
    out.writeUInt32BE(crc(body), body.length + 4);
    return out;
  };
  const header = Buffer.alloc(13);
  header.writeUInt32BE(16, 0);
  header.writeUInt32BE(16, 4);
  header.set([8, 2, 0, 0, 0], 8);
  const rows = Buffer.concat(Array.from({ length: 16 }, () => Buffer.from([0, ...Array.from({ length: 16 }, () => [255, 0, 0]).flat()])));
  return Buffer.concat([Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]), chunk("IHDR", header), chunk("IDAT", deflateSync(rows)), chunk("IEND", Buffer.alloc(0))]);
}

// With no level of its own, an entry runs at Auto's thinking, Medium, wherever the model offers levels.
const THINKING = String.raw`(?: \(thinking: [^)]+\))?`;

async function scenarios() {
  const plugin = json("plugin", "ls").find((item) => (item.id ?? item.Id ?? item.PLUGIN) === "auto-router" || JSON.stringify(item).includes('"auto-router"'));
  assert(plugin && JSON.stringify(plugin).includes("running"), `auto-router is not running: ${JSON.stringify(plugin)}`);
  workspace = json("workspace", "create", "--isolation", "local", "--path", cwd, "--title", "Auto router check").workspaceId;
  console.log(`Daemon ${host}. Workspace ${workspace} at ${cwd}`);

  clearRouting();
  const freshText = "Reply with exactly the word: ready";
  const fresh = run(freshText);
  assert.match(await turn(fresh, freshText, { fresh: true }), /ready/i);
  assert.match(await notes(fresh), /a suggested model, as this tier has none set up/);
  console.log(`PASS: with no settings, Auto answered through ${(await notes(fresh)).match(/Auto → (\S+)/)?.[1]} and pointed to its settings`);

  const entry = (id, target) => ({ id, provider: target.split("/")[0], model: target.split("/").slice(1).join("/") });
  setRouting({
    tiers: [
      { id: "review", name: "Review", keywords: ["review"], pattern: "", entries: [entry("review-main", CLAUDE), entry("review-next", CODEX)] },
      { id: "default", name: "Default", keywords: [], pattern: "", entries: [entry("default-main", CODEX), entry("default-next", CLAUDE)] },
    ],
    defaultTierId: "default",
    setupBannerDismissed: true,
  });

  const reviewText = "Please review this and reply with exactly the word: OK";
  const reviewer = run(reviewText);
  assert.match(await turn(reviewer, reviewText, { fresh: true }), /OK/);
  assert.match(await notes(reviewer), new RegExp(`Auto → Review · ${CLAUDE}${THINKING} · matched “review”`));
  assert.match(await turn(reviewer, "Reply with exactly the word: AGAIN"), /AGAIN/);
  const reviewerDelegates = delegatesOf(reviewer);
  assert.equal(reviewerDelegates.length, 1, "the follow-up must reuse the delegate");
  assert.equal(reviewerDelegates[0].workspaceId, workspace);
  console.log("PASS: the Review tier sent the chat to Claude Haiku, and the follow-up reused that delegate in the same workspace");

  await checks.check("the default tier on Codex", ["codex"], async () => {
    const builderText = "Use your shell tool to run `ls -a` in the current directory, then reply in one short sentence with how many entries it printed.";
    const builder = run(builderText);
    const answer = (await turn(builder, builderText, { fresh: true, allow: true })).trim();
    assert.match(await notes(builder), new RegExp(`Auto → Default · ${CODEX}${THINKING} · no keywords matched`));
    assert((await timeline(builder)).some((item) => item.type === "tool_call"), "Codex's tool call should reach the Auto chat");
    assert.match(answer, /\d|three|four|two/i);
    console.log(`PASS: the default tier used Codex; its tool call and streamed answer arrived: "${answer.slice(0, 80)}"`);
  });

  const image = join(root, "red.png");
  writeFileSync(image, redPng());
  assert.match(await turn(reviewer, "What single color fills this image? Reply with one word.", { extra: ["--image", image] }), /red/i);
  console.log("PASS: an image reached the Claude delegate, which named its color");

  const claudeDelegate = idOf(reviewerDelegates[0]);
  command(["agent", "mode", claudeDelegate, "default"]);
  const marker = "auto-router-permission-check.txt";
  const touchText = `Use your shell tool to run \`touch ${marker}\` in the current directory, then reply with exactly the word: done`;
  send(reviewer, touchText);
  await eventually(() => inspect(reviewer).PendingPermissions?.length, "Claude's permission request on Auto");
  assert.equal(existsSync(join(cwd, marker)), false, "nothing may run before approval");
  await turn(reviewer, touchText, { fresh: true, allow: true });
  assert(existsSync(join(cwd, marker)), "the approved command should have run");
  console.log("PASS: Claude's permission request appeared on Auto, and Allow let the command run");

  command(["agent", "mode", claudeDelegate, "bypassPermissions"]);
  // Claude Code refuses a foreground `sleep`, so the slow step is a Python sleep.
  send(reviewer, "Use your shell tool to run this exact command in the foreground and wait for it: python3 -c \"import time, pathlib; time.sleep(60); pathlib.Path('slept.txt').touch()\" — then reply with exactly the word: finished");
  await eventually(async () => inspect(claudeDelegate).Status.toLowerCase() === "running" && (await timeline(reviewer)).at(-1)?.type === "tool_call", "the delegate to be running the slow command", 90);
  await delay(3000);
  command(["agent", "stop", reviewer]);
  await eventually(() => inspect(reviewer).Status.toLowerCase() !== "running" && inspect(claudeDelegate).Status.toLowerCase() !== "running", "Stop to end both turns", 60);
  assert.match(await turn(reviewer, "Reply with exactly the word: RESUMED"), /RESUMED/);
  assert.equal(delegatesOf(reviewer).length, 1);
  assert.equal(existsSync(join(cwd, "slept.txt")), false, "the stopped command must not have finished");
  console.log("PASS: Stop ended the delegate's turn, and the next message reused the same delegate");

  await checks.check("/reroute to Codex", ["claude", "codex"], async () => {
    const rerouted = await turn(reviewer, `/reroute ${CODEX} Which exact word did the assistant reply with first in this chat? Answer with that word only.`, { allow: true });
    assert.match(await notes(reviewer), new RegExp(`Auto → ${CODEX}${THINKING} · chosen with /reroute`));
    assert.match(rerouted, /\bOK\b/i, `Codex should answer from the handoff: ${rerouted}`);
    assert.match(await turn(reviewer, "Reply with exactly the word: STILL"), /STILL/);
    // The old delegate is archived once the new one has the message, so only the Codex one is listed.
    const afterReroute = delegatesOf(reviewer);
    assert.equal(afterReroute.length, 1);
    assert.notEqual(idOf(afterReroute[0]), claudeDelegate);
    console.log("PASS: /reroute moved the chat to Codex, which answered from the handoff summary, archived the Claude delegate, and later messages stayed there");
  });

  for (const id of [...created]) command(["agent", "archive", id]);
  await eventually(() => created.every((id) => delegatesOf(id).length === 0), "delegates to be archived with their Auto chats", 60);
  console.log("PASS: archiving the Auto chats archived all of their delegates");
}

try {
  await scenarios();
} catch (error) {
  checks.report("installed suite", error);
} finally {
  checks.finish();
  for (const id of created) {
    try {
      command(["agent", "archive", id]);
    } catch {}
  }
  if (workspace) {
    try {
      command(["workspace", "archive", workspace]);
    } catch (error) {
      console.error(`Could not archive workspace ${workspace}: ${error.message.split("\n")[0]}`);
    }
  }
  if (originalSettings === null) clearRouting();
  else writeFileSync(settingsFile, originalSettings);
  await client.close().catch(() => undefined);
  console.log(`Cleaned up. Files from this run: ${root}`);
}
