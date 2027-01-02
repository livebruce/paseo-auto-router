// Live check of the routing settings saved on an existing daemon. It does not change them.
// Usage: node test/e2e/settings-check.mjs /npm-prefix-with-@getpaseo/cli [--host 127.0.0.1:6767] [--home ~/.paseo] [--scratch]
//
// For each tier it sends a message that should land there, checks the route, then uses /reroute to
// reach every other enabled model in the tier and checks that each one answers. Then it opens a chat
// in Plan with High thinking, sets Fast, and /reroutes through the tier again, checking that each
// model was started with Auto's controls translated for its provider. It costs real usage (a few
// short replies per model). Chats and the workspace are archived at the end.
//
// --scratch runs it on a throwaway daemon with this checkout's plugin and the saved settings,
// using your real provider logins, so a new build can be checked before it is installed.
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync } from "node:fs";
import { homedir, tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { pathToFileURL } from "node:url";
import { liveChecks, outOfUsage } from "./harness.mjs";

const args = process.argv.slice(2);
const option = (name, fallback) => (args.includes(name) ? args[args.indexOf(name) + 1] : fallback);
const prefix = args[0] && resolve(args[0]);
assert(prefix, "Pass an npm prefix that contains @getpaseo/cli");
let host = option("--host", "127.0.0.1:6767");
let home = option("--home", join(homedir(), ".paseo"));
const savedSettings = JSON.parse(readFileSync(join(home, "plugin-settings/auto-router/routing.json"), "utf8"));
// Paseo can omit fields with defaults from its saved settings.
const { values } = savedSettings;
values.tiers ??= [];
for (const tier of values.tiers) {
  tier.entries ??= [];
  tier.keywords ??= [];
}
let scratch;
if (args.includes("--scratch")) {
  const { configuredProviders, createScratch } = await import("./harness.mjs");
  scratch = await createScratch({ prefix, enable: configuredProviders(savedSettings.values), routing: savedSettings.values });
  host = scratch.endpoint;
  home = scratch.home;
  console.log(`Scratch daemon ${scratch.version} at ${scratch.root}`);
}

const cli = join(prefix, "node_modules/.bin/paseo");
const env = Object.fromEntries(Object.entries(process.env).filter(([key]) => !key.startsWith("PASEO_")));
const root = mkdtempSync(join(tmpdir(), "auto-router-settings-"));
const cwd = join(root, "auto-router-settings-check");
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

async function eventually(check, name, seconds = 300) {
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
const client = createHostClient(host, { clientId: "auto-router-settings-check", clientType: "cli" });
await client.connect();
const timeline = async (id) => (await client.fetchAgentTimeline(id, { direction: "tail", limit: 400 })).entries.map(({ item }) => item);
const routeNotes = async (id) => (await timeline(id)).filter((item) => item.type === "notification" && /^Auto → /.test(item.message)).map((item) => item.message);

const created = [];
let workspace;
const checks = liveChecks();

async function turn(id, text, { fresh = false } = {}) {
  if (!fresh) json("send", id, "--no-wait", text);
  return eventually(async () => {
    const items = await timeline(id);
    const start = items.findLastIndex((item) => item.type === "user_message" && item.text.trim() === text.trim());
    if (start === -1) return false;
    const agent = inspect(id);
    if (agent.PendingPermissions?.length) throw Object.assign(new Error(`unexpected permission ${JSON.stringify(agent.PendingPermissions)}`), { fatal: true });
    const status = agent.Status.toLowerCase();
    if (status.includes("error")) {
      const said = items.slice(start + 1).filter((item) => (/error/i.test(item.type) || item.level === "error" || item.type === "notification") && !/^Auto → /.test(item.message ?? "")).map((item) => item.message ?? item.text ?? JSON.stringify(item)).join(" | ");
      throw Object.assign(new Error(`turn failed: ${(await client.fetchAgent({ agentId: id })).agent.lastError || said || agent.Status}`), { fatal: true });
    }
    if (status !== "idle") return false;
    // Read again now that the chat is idle: the first read can hold the start of a reply that was still coming.
    const all = await timeline(id);
    const reply = all.slice(all.findLastIndex((item) => item.type === "user_message" && item.text.trim() === text.trim()) + 1).filter((item) => item.type === "assistant_message").map((item) => item.text).join("");
    return reply.length > 0 ? reply : false;
  }, text.slice(0, 50));
}

const targetOf = (entry) => (entry.model ? `${entry.provider}/${entry.model}` : entry.provider);

/**
 * The first message for a tier: its first keyword, or for the default tier plain text. With the
 * classifier on, plain text goes to the classifier, so the default tier is chosen by name instead.
 */
function opening(values, tier, body) {
  const keyword = tier.keywords[0];
  if (keyword) return `${keyword}: ${body.charAt(0).toLowerCase()}${body.slice(1)}`;
  return values.classifier?.mode === "model" ? `/reroute ${tier.name} ${body}` : body;
}

/**
 * Starts a chat on the tier. When the model it got is out of usage, that is reported and the chat is
 * started on another of the tier's models by name, so that the rest of the tier is still checked.
 */
async function openChat(values, tier, entries, body, flags = []) {
  const names = [undefined, ...entries];
  for (const named of names) {
    if (named && checks.spent(named.provider)) continue;
    const text = named ? `/reroute ${targetOf(named)} ${body}` : opening(values, tier, body);
    const id = json("run", "--workspace", workspace, "--provider", "auto-router/auto", ...flags, "--no-wait", text).agentId;
    created.push(id);
    try {
      return { id, text, reply: await turn(id, text, { fresh: true }), byTier: !named };
    } catch (error) {
      if (!outOfUsage(error)) throw error;
      const note = (await routeNotes(id)).at(-1) ?? "";
      const used = named ?? entries.find((entry) => note.includes(` ${targetOf(entry)}`));
      checks.report(`${tier.name}: first message${used ? ` → ${targetOf(used)}` : ""}`, error, used?.provider);
    }
  }
  return null;
}

async function checkTier(values, tier) {
  const entries = tier.entries.filter((entry) => entry.enabled !== false);
  if (!entries.length) return console.log(`SKIP: ${tier.name} has no enabled models`);
  // The first tier in order whose keyword matches wins, so pick this tier's first keyword. The default tier needs none.
  const keyword = tier.keywords[0];
  const isDefault = tier.id === values.defaultTierId;
  if (!keyword && !isDefault) {
    console.log(`SKIP: tier ${tier.name} has no keywords and is not the default, so no message reaches it without /reroute`);
    return;
  }
  const word = `${tier.name.toUpperCase().replace(/[^A-Z]/g, "")}ONE`;
  const chat = await openChat(values, tier, entries, `Reply with exactly the word ${word}`);
  if (!chat) return;
  const { id, text, reply, byTier } = chat;
  const [note] = await routeNotes(id);
  if (byTier) assert.match(note, new RegExp(`^Auto → ${tier.name} · `), `"${text}" should route to ${tier.name}: ${note}`);
  const chosen = entries.find((entry) => note.includes(` ${targetOf(entry)}`));
  assert(chosen, `the route should be one of ${tier.name}'s models: ${note}`);
  assert.match(reply, new RegExp(word, "i"), `${targetOf(chosen)} replied: ${reply}`);
  console.log(`PASS: ${tier.name}: "${text.split(":")[0]}…" → ${targetOf(chosen)} answered (${note.replace(/^Auto → /, "")})`);

  let first = true;
  for (const entry of entries.filter((candidate) => candidate !== chosen)) {
    const target = targetOf(entry);
    // The first move uses a bare /reroute, which should go to the tier's next model.
    const ask = `Which exact word did you reply with in your first answer in this chat? Answer with that word only.`;
    const rerouteText = first && entries.length === 2 ? `/reroute ${ask}` : `/reroute ${target} ${ask}`;
    first = false;
    const passed = await checks.check(`${tier.name} → ${target}`, [entry.provider], async () => {
      const moved = await turn(id, rerouteText);
      const last = (await routeNotes(id)).at(-1);
      assert(last.includes(target), `expected a move to ${target}: ${last}`);
      assert.match(moved, new RegExp(word, "i"), `${target} should answer from the handoff: ${moved}`);
      console.log(`PASS: ${tier.name}: ${rerouteText.startsWith(`/reroute ${target}`) ? "/reroute " + target : "/reroute"} → ${target} answered "${moved.trim().slice(0, 40)}" from the handoff`);
    });
    if (!passed) {
      if (inspect(id).Status.toLowerCase().includes("running")) command(["agent", "stop", id]);
    }
  }
}

/** What each provider should get for Plan, and its speed option for Fast. */
const EXPECTED = {
  claude: { mode: "plan", options: {} },
  codex: { mode: "auto", options: { plan_mode: true, service_tier: "priority" } },
  opencode: { mode: "plan", options: { auto_accept: false } },
};

async function checkControls(values, tier) {
  const entries = tier.entries.filter((entry) => entry.enabled !== false);
  if (!entries.length) return;
  const keyword = tier.keywords[0];
  if (!keyword && tier.id !== values.defaultTierId) return;
  const chat = await openChat(values, tier, entries, "Reply with exactly the word READY", ["--mode", "plan", "--thinking", "high"]);
  if (!chat) return;
  const { id } = chat;
  await client.setAgentOptions(id, { speed: "fast" });
  const checkDelegate = async (target) => {
    const delegates = json("agent", "ls", "--global").map((agent) => inspect(idOf(agent))).filter((agent) => agent.ParentAgentId === id);
    const newest = delegates.sort((a, b) => a.CreatedAt.localeCompare(b.CreatedAt)).at(-1);
    const agent = (await client.fetchAgent({ agentId: newest.Id })).agent;
    const provider = target.split("/")[0];
    const expected = EXPECTED[provider];
    const note = (await routeNotes(id)).at(-1);
    assert(note.includes(target), `expected ${target}: ${note}`);
    if (expected) assert.equal(agent.currentModeId, expected.mode, `${target} mode`);
    for (const [key, value] of Object.entries(expected?.options ?? {})) assert.equal(agent.options?.[key], value, `${target} option ${key}`);
    const offered = (await client.listProviderModels(provider).catch(() => ({ models: [] }))).models?.find((model) => model.id === target.slice(provider.length + 1))?.thinkingOptions?.map((option) => option.id) ?? [];
    const thinking = offered.includes("high") ? "high" : agent.thinkingOptionId;
    assert.equal(agent.thinkingOptionId, thinking, `${target} thinking`);
    console.log(`PASS: ${tier.name} in Plan/High/Fast → ${target} runs mode ${agent.currentModeId}, thinking ${agent.thinkingOptionId}, options ${JSON.stringify(agent.options ?? {})}`);
  };
  const startNote = (await routeNotes(id))[0];
  const chosen = entries.find((entry) => startNote?.includes(` ${targetOf(entry)}`));
  assert(chosen, `the first message did not route to one of its models: ${startNote}`);
  await checks.check(`${tier.name} controls → ${targetOf(chosen)}`, [chosen.provider], () => checkDelegate(targetOf(chosen)));
  for (const entry of entries.filter((candidate) => candidate !== chosen)) {
    const target = targetOf(entry);
    const passed = await checks.check(`${tier.name} controls → ${target}`, [entry.provider], async () => {
      await turn(id, `/reroute ${target} Reply with exactly the word MOVED`);
      await checkDelegate(target);
    });
    if (!passed) {
      if (inspect(id).Status.toLowerCase().includes("running")) command(["agent", "stop", id]);
    }
  }
}

try {
  const settings = savedSettings;
  console.log(`Settings schema v${settings.version}, ${settings.values.tiers.length} tiers, default ${settings.values.defaultTierId}`);
  workspace = json("workspace", "create", "--isolation", "local", "--path", cwd, "--title", "Auto router settings check").workspaceId;
  for (const tier of settings.values.tiers) {
    try {
      await checkTier(settings.values, tier);
    } catch (error) {
      checks.report(tier.name, error);
    }
  }
  if (!args.includes("--skip-controls")) {
    for (const tier of settings.values.tiers) {
      try {
        await checkControls(settings.values, tier);
      } catch (error) {
        checks.report(`${tier.name} controls`, error);
      }
    }
  }
  for (const id of created) command(["agent", "archive", id]);
  const left = await eventually(
    () => created.every((id) => json("agent", "ls", "--global").every((agent) => inspect(idOf(agent)).ParentAgentId !== id)),
    "delegates to be archived with their Auto chats",
    90,
  ).catch(() => false);
  if (left) console.log("PASS: archiving the Auto chats archived their delegates");
  else checks.report("archiving", new Error("delegates were left after archiving their Auto chats"));
} catch (error) {
  checks.report("settings check", error);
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
  await client.close().catch(() => undefined);
  await scratch?.stop();
}
