import assert from "node:assert/strict";
import { execFileSync, spawn } from "node:child_process";
import { once } from "node:events";
import { closeSync, mkdirSync, mkdtempSync, openSync, readFileSync, writeFileSync } from "node:fs";
import { createServer } from "node:net";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { fileURLToPath, pathToFileURL } from "node:url";

const repo = resolve(fileURLToPath(new URL("../..", import.meta.url)));
export const pluginDir = join(repo, "plugin");
export const fixtureDir = join(repo, "test/fixture-providers");

const entry = (id, provider, extra = {}) => ({
  id,
  provider,
  model: "fixture",
  thinking: "",
  readsImages: true,
  enabled: true,
  quotaThreshold: null,
  ...extra,
});

/** Routing settings (schema v2) shared by the scratch-daemon suites. */
export const ROUTING = {
  tiers: [
    { id: "broken", name: "Broken first", keywords: [], pattern: "\\[fail-start\\]", entries: [entry("broken-main", "fixture-broken"), entry("broken-next", "fixture-planner")] },
    // fixture-builder reports 60% usage, which is over this entry's own limit.
    { id: "quota", name: "Quota", keywords: ["quota"], pattern: "", entries: [entry("quota-main", "fixture-builder", { quotaThreshold: 50 }), entry("quota-next", "fixture-planner")] },
    {
      id: "planning",
      name: "Planning",
      keywords: ["plan", "review"],
      pattern: "",
      entries: [entry("planning-main", "fixture-planner", { thinking: "high", readsImages: false }), entry("planning-next", "fixture-builder")],
    },
    // Listed second, but fixture-builder has known usage headroom and fixture-planner has none known.
    { id: "spread", name: "Spread", keywords: ["spread"], pattern: "", pick: "headroom", entries: [entry("spread-main", "fixture-planner"), entry("spread-next", "fixture-builder")] },
    { id: "default", name: "Default", keywords: [], pattern: "", entries: [entry("default-main", "fixture-builder")] },
  ],
  defaultTierId: "default",
  quotaThreshold: 90,
  handoffBudgetChars: 24000,
  setupBannerDismissed: true,
};

/** v0.1 settings, to check that the daemon migrates them. */
export const ROUTING_V1 = {
  rules: [{ id: "planning", label: "Planning", pattern: "\\b(plan|review)\\b", target: "fixture-planner/fixture" }],
  defaultTarget: "fixture-builder/fixture",
  fallbacks: [],
  textOnlyTargets: ["fixture-planner/fixture"],
  handoffBudgetChars: 24000,
};

/** Include every enabled tier entry and any separate classifier used by the saved settings. */
export function configuredProviders(values) {
  const providers = new Set((values.tiers ?? []).flatMap((tier) => (tier.entries ?? []).filter((entry) => entry.enabled !== false).map((entry) => entry.provider)));
  if (values.classifier?.mode === "model") providers.add(values.classifier.provider);
  return [...providers];
}

/** An errored agent will never produce the plan or file the live test is waiting for. */
export function checkAgent(agent, label) {
  if (agent.status === "error") throw Object.assign(new Error(`${label}: ${agent.lastError ?? "agent failed"}`), { fatal: true });
  return agent;
}

/** True when a provider refused work because the login's usage ran out, which says nothing about Auto. */
export const outOfUsage = (error) => /hit your [\w -]*limit|usage limit|quota (?:exceeded|reached|exhausted)|RESOURCE_EXHAUSTED/i.test(String(error?.message ?? error));

/**
 * Runs a live suite's checks. One that fails because a login is out of usage is BLOCKED, and so is
 * every later check that needs the same provider; the others still run. `finish` sets the exit code:
 * 1 when a check failed, 3 when some were only blocked, so a blocked run never passes for a full one.
 */
export function liveChecks({ log = console.log, error: logError = console.error } = {}) {
  const spent = new Set();
  const counts = { failed: 0, blocked: 0 };
  const blocked = (name, why) => {
    counts.blocked += 1;
    log(`BLOCKED: ${name}: ${why}`);
  };
  const report = (name, error, provider) => {
    if (outOfUsage(error)) {
      if (provider) spent.add(provider);
      return blocked(name, error.message.split("\n")[0].slice(0, 200));
    }
    counts.failed += 1;
    log(`FAIL: ${name}: ${error.message.split("\n")[0]}`);
    logError(error);
  };
  return {
    counts,
    report,
    spent: (provider) => spent.has(provider),
    /** Returns whether `run` passed. Name the provider whose usage a check spends last. */
    async check(name, providers, run) {
      const out = providers.find((provider) => spent.has(provider));
      if (out) {
        blocked(name, `${out} is out of usage`);
        return false;
      }
      try {
        await run();
        return true;
      } catch (error) {
        report(name, error, providers.at(-1));
        return false;
      }
    },
    finish() {
      if (counts.failed || counts.blocked) console.error(`\n${counts.failed} failed, ${counts.blocked} blocked by a usage limit`);
      process.exitCode = counts.failed ? 1 : counts.blocked ? 3 : process.exitCode;
    },
  };
}

/** The suite owns cleanup only once both the browser and the page are ready. */
export async function openBrowser(scratch, chromium) {
  const executablePath = process.env.PASEO_E2E_CHROME ?? (process.platform === "darwin"
    ? "/Applications/Google Chrome.app/Contents/MacOS/Google Chrome" : "/usr/bin/google-chrome");
  let browser;
  try {
    browser = await chromium.launch({ executablePath, headless: true });
    const page = await browser.newPage({ viewport: { width: 1440, height: 950 } });
    return { browser, page };
  } catch (error) {
    await Promise.allSettled([scratch.stop(), browser?.close()]);
    throw error;
  }
}

/**
 * Ends a daemon when this process does, also when it is interrupted: a detached one would run on
 * unseen. `current` gives the daemon, which a restart replaces. A suite with signal handlers of its
 * own gets to stop the daemon itself. Nothing can be done when this process is killed outright.
 */
export function endWithProcess(current) {
  const end = () => {
    const child = current();
    if (!child?.pid || child.exitCode !== null || child.signalCode !== null) return;
    try {
      // The whole group, as the daemon runs under a supervisor. SIGTERM lets it end its own processes.
      process.kill(-child.pid, "SIGTERM");
    } catch {
      // It ended meanwhile.
    }
  };
  process.on("exit", end);
  const signals = { SIGHUP: 129, SIGINT: 130, SIGTERM: 143 };
  const handlers = Object.entries(signals).map(([signal, code]) => {
    const handler = () => {
      if (process.listenerCount(signal) === 1) process.exit(code);
    };
    process.on(signal, handler);
    return [signal, handler];
  });
  /** Stops watching, once the daemon has ended. */
  return () => {
    process.off("exit", end);
    for (const [signal, handler] of handlers) process.off(signal, handler);
  };
}

async function loopbackAddress() {
  const server = createServer();
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  const { port } = server.address();
  await new Promise((done, fail) => server.close((error) => (error ? fail(error) : done())));
  return `127.0.0.1:${port}`;
}

/** Starts an isolated daemon from the npm prefix holding @getpaseo/cli, with both plugins installed. */
export async function createScratch({ prefix, web = false, expectedVersion, routing = ROUTING, enable = [], keepsConversation = [] }) {
  const cli = join(prefix, "node_modules/.bin/paseo");
  const root = mkdtempSync(join(tmpdir(), "paseo-auto-router-e2e-"));
  const home = join(root, "daemon");
  const cwd = join(root, "routing-playground");
  const image = join(root, "one-pixel.png");
  const env = Object.fromEntries(Object.entries(process.env).filter(([key]) => !key.startsWith("PASEO_")));
  for (const path of [home, cwd]) mkdirSync(path, { mode: 0o700 });
  execFileSync("git", ["init", "-q", "-b", "main", cwd], { env });
  execFileSync("git", ["-C", cwd, "-c", "user.name=Auto router test", "-c", "user.email=test@example.invalid", "commit", "--quiet", "--allow-empty", "-m", "Initialize fixture"], { env });
  writeFileSync(image, Buffer.from("iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+aS1sAAAAASUVORK5CYII=", "base64"));
  writeFileSync(join(home, "config.json"), JSON.stringify({
    version: 1,
    pluginsEnabled: true,
    daemon: { relay: { enabled: false } },
    agents: {
      skills: { selection: { mode: "custom", skills: [] } },
      providers: Object.fromEntries(["claude", "codex", "pi", "opencode", "copilot", "omp", "antigravity"].filter((id) => !enable.includes(id)).map((id) => [id, { enabled: false }])),
    },
    features: { dictation: { enabled: false }, voiceMode: { enabled: false }, webUi: { enabled: web } },
  }));
  // Host settings live in $PASEO_HOME/plugin-settings/<installation>/<settings id>.json.
  mkdirSync(join(home, "plugin-settings/auto-router"), { recursive: true });
  writeFileSync(join(home, "plugin-settings/auto-router/routing.json"), JSON.stringify({ version: 3, values: routing }));

  const version = execFileSync(cli, ["--version"], { env, encoding: "utf8" }).trim();
  if (expectedVersion) assert.equal(version, expectedVersion);
  const endpoint = web ? await loopbackAddress() : join(home, "paseo.sock");
  let daemon;
  const release = endWithProcess(() => daemon);

  const command = (args, timeout = 20_000) => {
    try {
      return execFileSync(cli, [...args, "--host", endpoint], { env, cwd, encoding: "utf8", timeout, stdio: ["ignore", "pipe", "pipe"] }).trim();
    } catch (error) {
      throw new Error(`paseo ${args.join(" ")} failed: ${error.stdout || ""}\n${error.stderr || error.message}`, { cause: error });
    }
  };
  const json = (...args) => JSON.parse(command([...args, "--json"]));

  async function eventually(check, name, attempts = 60) {
    let last;
    for (let attempt = 0; attempt < attempts; attempt++) {
      try {
        const result = await check();
        if (result) return result;
      } catch (error) {
        if (error?.fatal) throw error;
        last = error;
      }
      await delay(200);
    }
    throw new Error(`Timed out waiting for ${name}`, { cause: last });
  }

  async function start() {
    const log = openSync(join(root, "daemon-console.log"), "a");
    daemon = spawn(cli, ["daemon", "run", "--home", home], {
      cwd,
      env: { ...env, NODE_OPTIONS: `${env.NODE_OPTIONS ?? ""} --import=${new URL("no-provider-usage.mjs", import.meta.url).href}`.trim(), AUTO_ROUTER_BLOCKED_USAGE: join(root, "blocked-usage.log"), PASEO_LISTEN: endpoint, PASEO_RELAY_ENABLED: "false", AUTO_ROUTER_KEEPS_CONVERSATION: keepsConversation.join(",") },
      stdio: ["ignore", log, log],
      // Its own process group, so crash() can kill the daemon and its plugin processes together.
      detached: true,
    });
    closeSync(log);
    await eventually(() => {
      if (daemon.exitCode !== null) throw new Error(`Daemon exited ${daemon.exitCode}`);
      return JSON.stringify(json("daemon", "status")).includes(version);
    }, "the daemon to report ready");
  }

  /** Ends the daemon for good. */
  async function stop() {
    await halt();
    release();
  }

  async function halt() {
    await closeClient();
    if (!daemon || daemon.exitCode !== null || daemon.signalCode !== null) return;
    const exited = once(daemon, "exit");
    try {
      command(["daemon", "stop"]);
    } catch {
      daemon.kill("SIGTERM");
    }
    const done = await Promise.race([exited.then(() => true), delay(8000, false, { ref: false })]);
    if (!done) {
      process.kill(-daemon.pid, "SIGKILL");
      await exited;
    }
  }

  /** Kills the daemon without letting plugins clean up, as a crash would, then starts it again. */
  async function crash() {
    // `paseo daemon run` supervises the daemon process, so kill its whole process group.
    await closeClient();
    const exited = once(daemon, "exit");
    process.kill(-daemon.pid, "SIGKILL");
    await exited;
    await eventually(() => {
      try {
        command(["daemon", "status"]);
        return false;
      } catch {
        return true;
      }
    }, "the daemon to stop answering");
    await start();
  }

  /** `keeps` names providers whose sessions Auto may move to another model, from now on. `between` runs while the daemon is down. */
  async function restart(keeps = keepsConversation, between) {
    keepsConversation = keeps;
    const previous = daemon.pid;
    await halt();
    await between?.();
    await start();
    assert.notEqual(daemon.pid, previous);
  }

  let client;
  let clientUsedAt = 0;
  async function connectedClient() {
    // `command` blocks this process, so its client sends no pings meanwhile and the daemon drops it.
    // After a while without use it is replaced, rather than used on a connection that may be gone.
    if (client && Date.now() - clientUsedAt > 10_000) await closeClient();
    if (!client) {
      const { createHostClient } = await import(pathToFileURL(join(prefix, "node_modules/@getpaseo/client/dist/node/index.js")));
      client = createHostClient(endpoint, { clientId: "auto-router-e2e", clientType: "cli" });
      await client.connect();
    }
    clientUsedAt = Date.now();
    return client;
  }
  /** The daemon client. Every call goes out on a live connection, so a test can keep this. */
  async function hostClient() {
    const current = await connectedClient();
    return new Proxy(current, {
      get(target, name) {
        if (name === "then" || typeof target[name] !== "function") return target[name];
        return async (...args) => {
          const host = await connectedClient();
          // A call on a connection that dropped meanwhile gets no answer. Better a failed check than a suite that hangs.
          let timer;
          const late = new Promise((_, fail) => {
            timer = setTimeout(() => {
              fail(new Error(`The daemon did not answer ${String(name)}`));
              void closeClient();
            }, 15_000);
          });
          const answer = host[name](...args);
          // Closing the client rejects this too, when nobody waits for it any more.
          answer?.catch?.(() => undefined);
          return Promise.race([answer, late]).finally(() => clearTimeout(timer));
        };
      },
    });
  }
  /** Moves an existing chat to another provider, as the app's provider picker does, and sends `text` there. */
  async function switchProvider(agentId, provider, model, text) {
    const host = await hostClient();
    // From Paseo 0.23 the plain switch sends no message.
    const both = (host.switchAgentProviderAndSendLegacy ?? host.switchAgentProvider).bind(host);
    return both(agentId, { provider, model, text });
  }
  /** Reads the agent's stored timeline, notifications included, through the daemon client. */
  async function timeline(agentId) {
    const page = await (await hostClient()).fetchAgentTimeline(agentId, { direction: "tail", limit: 400 });
    return page.entries.map(({ item }) => item);
  }
  async function notes(agentId) {
    return (await timeline(agentId)).filter((item) => item.type === "notification").map((item) => item.message).join("\n");
  }
  async function closeClient() {
    await client?.close().catch(() => undefined);
    client = undefined;
  }

  function failureContext() {
    try {
      return readFileSync(join(root, "daemon-console.log"), "utf8")
        .split("\n")
        .filter((line) => /auto-router|fixture/.test(line) && /fail|error|warn/i.test(line))
        .slice(-10)
        .join("\n");
    } catch {
      return "";
    }
  }

  let workspace;
  try {
    await start();
    for (const dir of [fixtureDir, pluginDir]) assert.equal(json("plugin", "install", dir).status, "running", `install ${dir}`);
    workspace = json("workspace", "create", "--isolation", "local", "--path", cwd, "--title", "Routing playground").workspaceId;
  } catch (error) {
    await stop();
    throw error;
  }
  return { cli, root, home, cwd, image, endpoint, version, workspace, command, json, eventually, restart, crash, stop, failureContext, timeline, notes, switchProvider, hostClient };
}
