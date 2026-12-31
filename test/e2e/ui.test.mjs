// Usage: node test/e2e/ui.test.mjs /absolute/npm-prefix-with-@getpaseo/cli-and-playwright-core
// Drives the daemon's bundled web UI in headless Chrome. Set PASEO_E2E_CHROME for another browser path.
import assert from "node:assert/strict";
import { existsSync, mkdirSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { pathToFileURL } from "node:url";
import { createScratch, ROUTING } from "./harness.mjs";

const prefix = process.argv[2] && resolve(process.argv[2]);
assert(prefix, "Pass an npm prefix that contains @getpaseo/cli and playwright-core");
const { chromium } = await import(pathToFileURL(join(prefix, "node_modules/playwright-core/index.mjs")));
// Four tiers, so the test can add a fifth.
const scratch = await createScratch({ prefix, web: true, keepsConversation: ["fixture-planner", "fixture-builder"], routing: { ...ROUTING, tiers: ROUTING.tiers.filter((tier) => tier.id !== "spread") } });
console.log(`Paseo ${scratch.version}. Scratch directory: ${scratch.root}`);
const url = `http://${scratch.endpoint}/`;
const browser = await chromium.launch({ executablePath: process.env.PASEO_E2E_CHROME ?? "/usr/bin/google-chrome", headless: true });
const page = await browser.newPage({ viewport: { width: 1440, height: 950 } });
page.setDefaultTimeout(15_000);

const composer = page.getByRole("textbox", { name: "Message agent..." }).first();
const picker = page.getByTestId("combobox-desktop-container");
const stop = page.getByRole("button", { name: "Stop agent", exact: true });

async function field(testId) {
  const container = page.getByTestId(testId);
  await container.waitFor();
  const inner = container.locator("input, textarea");
  return (await inner.count()) > 0 ? inner.first() : container;
}

/** Picks `option` in the SettingsSelect with this test ID. */
async function choose(testId, option) {
  await page.getByTestId(testId).getByRole("button").first().click();
  await page.getByRole("menuitem", { name: option, exact: true }).click();
}

// Paseo 0.19.0 asks once per app before it loads a plugin's client code. Allow it as a user would.
const allowPrompt = page.getByRole("button", { name: "Allow", exact: true });
await page.addLocatorHandler(page.getByText("Allow plugin in this app?"), () => allowPrompt.click());
async function allowPlugins() {
  for (let i = 0; i < 5 && (await allowPrompt.isVisible()); i += 1) await allowPrompt.click();
}

async function openWorkspace() {
  await page.getByRole("button", { name: /^Routing playground(?:,|$)/ }).click();
  const tip = page.getByRole("alert").filter({ hasText: "Set up worktree scripts" }).getByRole("button", { name: "Dismiss" });
  if (await tip.isVisible()) await tip.click();
}

async function openDraft() {
  const agentButton = page.getByTestId("workspace-new-tab-agent");
  if (await agentButton.isVisible()) await agentButton.click();
  else {
    await page.getByTestId("workspace-new-tab-button").filter({ visible: true }).first().click();
    await page.getByRole("menuitem", { name: /^Agent\b/ }).click();
  }
  await composer.waitFor();
}

async function chooseModel(provider, model) {
  await page.getByTestId("combined-model-selector").filter({ visible: true }).first().click();
  await picker.waitFor();
  const back = picker.getByTestId("sheet-header-back");
  if (await back.isVisible()) await back.click();
  await picker.getByTestId(`model-provider-${provider}`).click();
  await picker.getByTestId(`model-row-${provider}-${model}`).click();
  await picker.waitFor({ state: "hidden" });
}

async function send(text) {
  await composer.fill(text);
  await page.getByRole("button", { name: "Send message", exact: true }).click();
}

async function reply(provider, prompt, { images = 0, attachments = "" } = {}) {
  const row = page.getByText(`received ${images} image(s), attachments [${attachments}]: ${prompt}`, { exact: false }).last();
  await row.waitFor();
  const match = (await row.innerText()).match(new RegExp(`${provider} ([0-9a-f-]{36}) received`));
  assert(match, `Expected ${provider} to answer ${prompt}`);
  return match[1];
}

try {
  assert.equal((await page.goto(url))?.status(), 200);
  await openWorkspace();

  // Server IDs may contain "_" and "-", so read the field rather than matching a pattern.
  const serverId = await scratch.eventually(() => scratch.json("daemon", "status").serverId, "the daemon's server ID");
  const openSettings = () =>
    scratch.eventually(async () => {
      await page.goto(`${url}settings/hosts/${serverId}/plugins/auto-router/routing`);
      await allowPlugins();
      return page.getByTestId("auto-router-settings").waitFor({ timeout: 10_000 }).then(() => true, () => false);
    }, "the Auto router settings screen", 6);
  await openSettings();
  await page.getByTestId("auto-router-settings").waitFor();
  const tabs = page.getByRole("tab");
  assert.deepEqual(await tabs.allInnerTexts(), ["Overview", "Activity", "Broken first", "Quota", "Planning", "Default"]);
  // Nothing has been routed yet.
  await page.getByTestId("auto-router-tab-activity").click();
  await page.getByTestId("auto-router-activity-period").getByText("Nothing recorded yet").waitFor();
  assert.equal(await page.getByTestId("auto-router-activity-clear").count(), 0, "nothing to clear");
  await page.getByTestId("auto-router-tab-overview").click();
  await page.getByTestId("auto-router-recovery").getByText("Ask first").waitFor();
  await page.getByTestId("auto-router-overview-tier-2").getByText(/Main: fixture-planner\/fixture \(thinking: High\) \+ 1 more · 2 keywords · in order/).waitFor();
  await (await field("auto-router-preview-input")).fill("Please review this");
  await page.getByTestId("auto-router-preview-result").getByText("Planning · fixture-planner/fixture (thinking: High) · matched “review”").waitFor();
  await page.getByTestId("auto-router-tab-tier-1").click();
  await page.getByTestId("auto-router-tier-1-entry-0").getByText(/5-hour 60% · over the limit/).waitFor();
  // Model rows hold no <input>: theme plugins such as Chat Polish restyle any input's box as a 32 px text field.
  assert.equal(await page.locator('[data-testid^="auto-router-tier-1-entry-"] input').count(), 0, "model rows draw their switch without an <input>");
  const useModel = page.getByTestId("auto-router-tier-1-entry-0-enabled");
  assert.equal(await useModel.getAttribute("aria-checked"), "true");
  const savedEnabled = () => JSON.parse(readFileSync(join(scratch.home, "plugin-settings/auto-router/routing.json"), "utf8")).values.tiers[1].entries[0].enabled;
  await useModel.click();
  await scratch.eventually(() => savedEnabled() === false, "the model to be turned off");
  assert.equal(await useModel.getAttribute("aria-checked"), "false");
  await useModel.click();
  await scratch.eventually(() => savedEnabled() === true, "the model to be turned on again");
  console.log("PASS UI: Overview summarised each tier and previewed a route; a tier tab showed live usage on compact rows, and its switch turned a model off and on");

  await page.getByTestId("auto-router-tab-add").click();
  assert.equal(await (await field("auto-router-tier-4-name")).inputValue(), "Tier 5");
  assert.equal(await page.getByTestId("auto-router-tab-add").count(), 0, "a sixth tier cannot be added");
  await (await field("auto-router-tier-4-name")).fill("Docs");
  await (await field("auto-router-tier-4-keywords")).fill("docs, readme");
  await page.getByTestId("auto-router-tier-4-add-models").getByRole("button").first().click();
  await page.getByTestId("auto-router-picker").waitFor();
  await page.getByTestId("auto-router-pick-fixture-planner-default").click();
  await page.getByTestId("auto-router-pick-fixture-builder-fixture").click();
  await page.getByTestId("auto-router-pick-fixture-broken-default").click();
  await page.getByTestId("auto-router-pick-fixture-broken-default").click();
  assert.equal(await page.getByTestId("auto-router-pick-fixture-builder-fixture").getAttribute("aria-checked"), "true");
  await page.getByTestId("auto-router-picker-done").click();
  await page.getByTestId("auto-router-picker").waitFor({ state: "detached" });
  await page.getByTestId("auto-router-tier-4-entry-0-edit").click();
  await choose("auto-router-tier-4-entry-0-thinking", "High");
  await page.getByTestId("auto-router-tier-4-entry-0-edit").click();
  await choose("auto-router-tier-4-pick", "Balance quotas");
  // "Tier 5" says nothing about its level of work, so its Advanced fields are already open.
  await (await field("auto-router-tier-4-pattern")).fill("(");
  await page.getByText("Enter a valid regular expression").first().waitFor();
  await page.getByText("Fix the highlighted fields to save").waitFor();
  await (await field("auto-router-tier-4-pattern")).fill("\\bchangelog\\b");
  await page.getByTestId("auto-router-tab-overview").click();
  await page.getByTestId("auto-router-overview-tier-4-up").click();
  assert.deepEqual(await tabs.allInnerTexts(), ["Overview", "Activity", "Broken first", "Quota", "Planning", "Docs", "Default"]);

  await page.getByTestId("auto-router-tab-overview").click();
  await (await field("auto-router-preview-input")).fill("Update the docs");
  await page.getByTestId("auto-router-preview-result").getByText("Docs · fixture-builder/fixture · matched “docs” · balanced: 5-hour 60% used").waitFor();
  // Patterns run only on the daemon; Try it asks it and shows the answer.
  await (await field("auto-router-preview-input")).fill("Write the changelog");
  await page.getByTestId("auto-router-preview-result").getByText(/^Docs · fixture-builder\/fixture · matched its pattern/).waitFor();
  await page.getByTestId("auto-router-overview-tier-3-open").click();
  await choose("auto-router-tier-3-pick", "First that can start");
  await page.getByText("Saved. Changes apply to new chats.").waitFor();
  const stored = await scratch.eventually(() => {
    const values = JSON.parse(readFileSync(join(scratch.home, "plugin-settings/auto-router/routing.json"), "utf8")).values;
    return values.tiers[3]?.name === "Docs" && values.tiers[3].pattern === "\\bchangelog\\b" && values.tiers[3].pick === "order" ? values : false;
  }, "the Docs tier to be saved");
  assert.deepEqual(stored.tiers.map((tier) => tier.name), ["Broken first", "Quota", "Planning", "Docs", "Default"]);
  assert.deepEqual(stored.tiers[3].keywords, ["docs", "readme"]);
  assert.deepEqual(
    stored.tiers[3].entries.map(({ provider, model, thinking }) => ({ provider, model, thinking })),
    [
      { provider: "fixture-planner", model: "", thinking: "high" },
      { provider: "fixture-builder", model: "fixture", thinking: "" },
    ],
  );
  await page.screenshot({ path: join(scratch.root, "settings.png") });
  console.log("PASS UI: ＋ added a tier; the picker added two models at once; thinking, the choice of model, a bad pattern and reordering worked; Try it showed the balanced pick and the daemon's pattern match; it all saved itself");

  // The classifier: off by default; with a model chosen, tiers get a Description and Try it can ask it.
  await page.getByTestId("auto-router-tab-overview").click();
  assert.equal(await page.getByTestId("auto-router-classifier-ask").count(), 0, "no Ask button with keywords only");
  const idleCheck = page.getByTestId("auto-router-idle-route-hours");
  assert(await idleCheck.getByRole("button").first().isDisabled(), "the inactivity check needs a model classifier");
  await idleCheck.getByText("Needs a classifier model. Pick one above to use this.").waitFor();
  const escalate = page.getByTestId("auto-router-escalate");
  assert(await escalate.getByRole("button").first().isDisabled(), "moving to a harder tier needs a model classifier");
  await choose("auto-router-classifier", "fixture-planner (test) · Provider default");
  // One matching tier settles it; two leave it to the classifier, as does none.
  await (await field("auto-router-preview-input")).fill("Plan the docs");
  await page.getByText("Several tiers matched, so the classifier model decides this one. Press Ask to try it.").waitFor();
  await (await field("auto-router-preview-input")).fill("Write the docs [classify:Planning]");
  await page.getByText("Several tiers matched").waitFor({ state: "detached" });
  await (await field("auto-router-preview-input")).fill("Tidy the notes [classify:Planning]");
  await page.getByText("No keywords matched, so the classifier model decides this one. Press Ask to try it.").waitFor();
  await page.getByTestId("auto-router-classifier-ask").getByRole("button").first().click();
  await page.getByTestId("auto-router-classifier-ask").getByText(/^Planning · classified by fixture-planner\/fixture in \d+\.\d s while it started$/).waitFor({ timeout: 20_000 });
  await page.getByTestId("auto-router-tab-tier-2").click();
  await page.getByTestId("auto-router-tier-2-description").waitFor();
  await page.getByTestId("auto-router-tier-2-advanced-toggle").getByRole("button").first().click();
  await page.getByTestId("auto-router-tier-2-level").getByText("From the name (Complex)").waitFor();
  await choose("auto-router-tier-2-level", "Medium");
  await scratch.eventually(() => JSON.parse(readFileSync(join(scratch.home, "plugin-settings/auto-router/routing.json"), "utf8")).values.tiers[2].level === "medium", "the tier's level to be saved");
  await page.getByTestId("auto-router-tab-overview").click();
  // The inactivity check opens up with a model classifier.
  assert(!(await idleCheck.getByRole("button").first().isDisabled()), "the inactivity check is available with a model classifier");
  assert(!(await escalate.getByRole("button").first().isDisabled()), "moving to a harder tier is available with a model classifier");
  await choose("auto-router-idle-route-hours", "1 day");
  await choose("auto-router-recovery", "Switch automatically");
  await choose("auto-router-classifier", "None (keywords only)");
  await scratch.eventually(() => {
    const values = JSON.parse(readFileSync(join(scratch.home, "plugin-settings/auto-router/routing.json"), "utf8")).values;
    return values.classifier?.mode === "keywords" && values.classifier.provider === "fixture-planner" && values.idleRouteHours === 24 && values.recovery === "auto" && values.resumeOnQuota === true && values.onOutage === "auto";
  }, "the classifier, inactivity and recovery settings to be saved");
  assert(await idleCheck.getByRole("button").first().isDisabled(), "back to keywords only, the inactivity check is off but keeps its value");
  await idleCheck.getByText("1 day").waitFor();
  // Later chats here should not be asked or moved, so recovery goes off.
  await choose("auto-router-recovery", "Off");
  await scratch.eventually(() => JSON.parse(readFileSync(join(scratch.home, "plugin-settings/auto-router/routing.json"), "utf8")).values.askOnQuota === false, "recovery to be turned off");
  console.log("PASS UI: choosing a classifier model showed tier descriptions and an Ask button that ran the model and named its tier; the inactivity check needs that model and the inactivity and recovery settings saved");

  assert.equal((await page.goto(url))?.status(), 200);
  await openWorkspace();
  await openDraft();
  await chooseModel("auto-router", "auto");
  // Auto's own controls: thinking, permissions and speed, with Auto, Ask and Normal by default.
  const control = (id) => page.getByTestId(id).filter({ visible: true }).first();
  const shows = async (id, text) => assert.equal((await control(id).innerText()).trim(), text, `${id} should show ${text}`);
  await shows("agent-thinking-selector", "Auto");
  await shows("mode-control", "Ask");
  await shows("agent-feature-speed", "Normal");
  await control("mode-control").click();
  for (const name of ["Ask", "Accept edits", "Auto-review", "Full access", "Plan"]) await picker.getByText(name, { exact: true }).waitFor();
  await picker.getByText("Plan", { exact: true }).click();
  await control("agent-feature-speed").click();
  await picker.getByText("Fast", { exact: true }).click();
  await shows("mode-control", "Plan");
  await shows("agent-feature-speed", "Fast");
  await send("Update the docs");
  const planner = await reply("fixture-planner", "Update the docs");
  await shows("mode-control", "Plan");
  await shows("agent-feature-speed", "Fast");
  const plannerDelegate = scratch.json("agent", "ls", "--global").find((agent) => (agent.name ?? agent.Name ?? "").startsWith("Auto · fixture-planner"));
  assert.match(scratch.command(["agent", "logs", plannerDelegate.id ?? plannerDelegate.Id]), /Running in plan mode/, "Plan should reach the Claude-style delegate as its Plan mode");
  console.log("PASS UI: an Auto chat showed Thinking, Permissions and Speed; Plan and Fast chosen in the composer reached the delegate");
  // The timeline folds tool, reasoning and notification rows into one group until it is opened.
  await page.getByRole("button", { name: /^(Used \d+ other tools?|Ran \d+ commands?)$/ }).last().click();
  await page.getByText(/Auto → Docs · fixture-planner \(thinking: High\) · matched “docs”/).waitFor();
  await send("Implement the follow-up");
  assert.equal(await reply("fixture-planner", "Implement the follow-up"), planner);
  console.log("PASS UI: Auto used the tier saved in the UI, showed the route, streamed the reply, and kept the delegate");

  await send("Check the approval [approve]");
  await page.getByTestId("permission-request-question").waitFor();
  await page.getByTestId("permission-request-accept").click();
  assert.equal(await reply("fixture-planner", "Check the approval [approve]"), planner);
  console.log("PASS UI: the delegate's approval card appeared in Auto and Allow resumed it");

  await send("Wait for Stop [slow]");
  await stop.waitFor();
  await stop.click();
  await stop.waitFor({ state: "hidden" });
  await send("Continue after Stop");
  assert.equal(await reply("fixture-planner", "Continue after Stop"), planner);
  assert.equal(await page.getByText(/attachments \[\]: Wait for Stop/).count(), 0);
  console.log("PASS UI: Stop ended the turn and the next message reused the delegate");

  // After planning: the setting, then the extra action on a plan's card.
  await openSettings();
  assert.equal(await page.getByTestId("auto-router-build-tier").count(), 0, "off by default, with no build tier to choose");
  await choose("auto-router-after-plan", "Ask on the plan");
  await choose("auto-router-build-tier", "Quota");
  await page.getByTestId("auto-router-build-tier").getByText("No tier has a Claude or Codex model, so this changes nothing.").waitFor();
  // The builder is over this tier's own limit, so give the planner a second model there.
  const settingsNow = () => JSON.parse(readFileSync(join(scratch.home, "plugin-settings/auto-router/routing.json"), "utf8"));
  const withLite = await scratch.eventually(() => {
    const now = settingsNow();
    return now.values.afterPlan === "ask" && now.values.buildTierId === "quota" ? now : false;
  }, "After planning to be saved");
  withLite.values.tiers[1].entries.unshift({ id: "lite", provider: "fixture-planner", model: "fixture-lite", thinking: "", readsImages: true, enabled: true, quotaThreshold: null });
  writeFileSync(join(scratch.home, "plugin-settings/auto-router/routing.json"), JSON.stringify(withLite));
  await page.goto(url);
  await openWorkspace();
  await page.getByRole("button", { name: "Update the docs", exact: true }).click();
  await send("Outline the docs [ask-plan]");
  const keeps = Number(scratch.version.split(".")[1]) >= 23;
  const buildButton = page.getByRole("button", { name: "Implement on Fixture Lite", exact: true });
  const plainButton = page.getByRole("button", { name: "Implement", exact: true });
  await plainButton.waitFor();
  assert.equal(await buildButton.count(), keeps ? 1 : 0);
  await page.screenshot({ path: join(scratch.root, "plan-card.png") });
  await (keeps ? buildButton : plainButton).click();
  await page.getByText(`built the plan on ${keeps ? "fixture-lite" : "fixture"}`).waitFor();
  await stop.waitFor({ state: "hidden" });
  console.log(`PASS UI: After planning saved its build tier, and the plan's card ${keeps ? "offered that tier's model, which built it" : "stayed plain on this host"}`);

  await scratch.restart();
  await page.reload();
  await page.getByRole("button", { name: "Update the docs", exact: true }).click();
  await reply("fixture-planner", "Continue after Stop");
  await send("Continue after the restart");
  assert.equal(await reply("fixture-planner", "Continue after the restart"), planner);
  console.log("PASS UI: after a daemon restart the chat kept its history and its delegate");

  await composer.fill("/rer");
  await page.getByText("Move this chat to the next model in its tier, another tier, or a model you name").first().waitFor();
  await send("/reroute fixture-builder/fixture Finish with the builder.");
  const builder = await reply("fixture-builder", "Finish with the builder.", { attachments: "handoff-summary" });
  await page.getByRole("button", { name: /^(Used \d+ other tools?|Ran \d+ commands?)$/ }).last().click();
  await page.getByText(/Auto → fixture-builder\/fixture \(thinking: Medium\) · chosen with \/reroute/).waitFor();
  await send("Keep going");
  assert.equal(await reply("fixture-builder", "Keep going"), builder);
  await page.screenshot({ path: join(scratch.root, "auto-chat.png") });
  console.log("PASS UI: /reroute appeared in the composer, moved the chat with a handoff, and the next message stayed");

  // Activity: a chat moved to another tier right after Auto's choice shows as a correction.
  await page.goto(url);
  await openWorkspace();
  await openDraft();
  await chooseModel("auto-router", "auto");
  await send("Review the seating");
  await reply("fixture-planner", "Review the seating");
  await send("/reroute default Do it there.");
  await reply("fixture-builder", "Do it there.", { attachments: "handoff-summary" });
  await stop.waitFor({ state: "hidden" });
  await openSettings();
  await page.getByTestId("auto-router-tab-activity").click();
  const row = (id) => page.getByTestId(`auto-router-activity-${id}`);
  await row("period").getByText(/^Since .+, when the log starts$/).waitFor();
  await row("tier-2").getByText(/Chosen 1 · Corrected up 0, down 1 · Work grew 0 · Failed turns 0 · Stopped turns 0 · Typical turn [\d.]+ s/).waitFor();
  // The Docs chat was also stopped once and then moved to a named model, which corrects nothing.
  await row("tier-3").getByText(/Chosen 1 · Corrected up 0, down 0 · Work grew 0 · Failed turns 0 · Stopped turns 1 · Typical turn/).waitFor();
  await row("method-keyword").getByText("Chosen 2 · Corrected up 0, down 1").waitFor();
  await row("classifier").getByText("Pick a classifier model on Overview to use one.").waitFor();
  await row("correction-0").getByText("Planning → Default").waitFor();
  await row("correction-0").getByText("Down · Auto chose Planning by the keyword “review”").waitFor();
  await page.screenshot({ path: join(scratch.root, "activity.png"), fullPage: true });
  await page.setViewportSize({ width: 390, height: 844 });
  const narrow = page.getByTestId("auto-router-activity-tier-2");
  if (await narrow.isVisible()) {
    const box = await narrow.boundingBox();
    assert(box.x >= 0 && box.x + box.width <= 390, `a tier's row fits a phone: ${JSON.stringify(box)}`);
  }
  await page.screenshot({ path: join(scratch.root, "activity-phone.png"), fullPage: true });
  await page.setViewportSize({ width: 1440, height: 950 });
  // A tier renamed just before the tab opens has its new name, once saved, without a Refresh.
  const rename = async (name) => {
    await page.getByTestId("auto-router-tab-tier-2").click();
    await (await field("auto-router-tier-2-name")).fill(name);
    await page.getByTestId("auto-router-tab-activity").click();
    await row("tier-2").getByText(name, { exact: true }).waitFor();
  };
  await rename("Hard work");
  await rename("Planning");
  const logFile = join(scratch.home, "plugin-data/auto-router/routing.jsonl");
  const button = (name) => row("clear").getByRole("button", { name, exact: true });
  const clear = async () => {
    // A double-click only asks; the answer counts once the question could be read.
    await button("Clear").dblclick();
    await page.getByText("Clear all recorded activity?").waitFor();
    await new Promise((done) => setTimeout(done, 1_000));
    assert(existsSync(logFile), "a double-click clears nothing");
    await button("Confirm clear").click();
  };
  // A log that cannot be deleted says so, and what was shown stays.
  renameSync(logFile, `${logFile}.kept`);
  mkdirSync(logFile);
  await clear();
  await row("period").getByText(/^Could not clear the routing log: /).waitFor();
  await row("tier-2").getByText(/Chosen 1/).waitFor();
  rmSync(logFile, { recursive: true });
  renameSync(`${logFile}.kept`, logFile);
  await clear();
  await row("period").getByText("Nothing recorded yet").waitFor();
  assert(!existsSync(logFile), "the log is gone");
  // Entries older than the period are not shown, but can be cleared.
  writeFileSync(logFile, `${JSON.stringify({ at: new Date(Date.now() - 45 * 86_400_000).toISOString(), type: "route", cause: "first-message", tier: "Planning", to: "a/b" })}\n`);
  await row("period").getByRole("button", { name: "Refresh", exact: true }).click();
  await row("period").getByText("The last 30 days").waitFor();
  await clear();
  await row("period").getByText("Nothing recorded yet").waitFor();
  assert(!existsSync(logFile), "the old log is gone");
  console.log("PASS UI: Activity was empty at first, then counted choices, a stopped turn and a correction with its keyword, and followed a rename; Clear asked first, ignored a double-click, said when it failed and deleted the log");

  // A builder and a reviewer by other makers, from the settings to the findings.
  await page.getByTestId("auto-router-tab-overview").click();
  assert(await page.getByTestId("auto-router-balance-tip").isVisible(), "tiers in order over several quotas get the tip");
  await page.getByTestId("auto-router-balance-all").click();
  await page.getByTestId("auto-router-balance-tip").waitFor({ state: "detached" });
  await scratch.eventually(() => settingsNow().values.tiers.filter((tier) => tier.entries.length > 1).every((tier) => tier.pick === "balance"), "every tier to balance");
  await choose("auto-router-builder", "Different maker");
  await page.getByTestId("auto-router-review").getByText(/\/cross-review asks for one at any time/).waitFor();
  await choose("auto-router-review", "Ask first");
  await page.getByTestId("auto-router-review").getByText(/Sends your request, the plan and the changed code to another provider/).waitFor();
  await choose("auto-router-review-tier", "Default");
  await page.getByTestId("auto-router-review-tier").getByText(/Your tiers have fewer than two/).waitFor();
  const chosen = await scratch.eventually(() => {
    const now = settingsNow();
    return now.values.builder === "different" && now.values.review === "ask" && now.values.reviewTierId === "default" ? now : false;
  }, "the builder and review settings to be saved");
  const made = (id, provider, model) => ({ id, provider, model, thinking: "", readsImages: true, enabled: true, quotaThreshold: null });
  const tierNamed = (id) => chosen.values.tiers.find((tier) => tier.id === id);
  tierNamed("planning").entries = [made("p", "fixture-planner", "claude-fixture")];
  tierNamed("quota").entries = [made("q", "fixture-builder", "gpt-fixture")];
  tierNamed("default").entries = [made("d", "fixture-spare", "gemini-fixture")];
  writeFileSync(join(scratch.home, "plugin-settings/auto-router/routing.json"), JSON.stringify(chosen));
  await openSettings();
  await page.getByTestId("auto-router-build-tier").getByText(/Anthropic plans: .*gpt-fixture/i).waitFor();
  await page.getByTestId("auto-router-review-tier").getByText(/OpenAI work: fixture-spare\/gemini-fixture\./).waitFor();
  await page.screenshot({ path: join(scratch.root, "settings-review.png"), fullPage: true });
  await page.goto(url);
  await openWorkspace();
  await openDraft();
  await chooseModel("auto-router", "auto");
  await send("Plan the garden [ask-plan] [writes]");
  await page.getByRole("button", { name: "Implement on GPT Fixture", exact: true }).click();
  await page.getByText("took over the plan on gpt-fixture").waitFor();
  await page.screenshot({ path: join(scratch.root, "review-offer.png") });
  await page.getByRole("button", { name: "Review with Gemini Fixture", exact: true }).click();
  await page.waitForTimeout(400);
  await page.screenshot({ path: join(scratch.root, "review-running.png") });
  const sendFindings = page.getByRole("button", { name: "Send to builder", exact: true });
  await sendFindings.waitFor();
  await page.getByText("changed [built-by-fixture-builder.txt]").first().waitFor();
  await page.screenshot({ path: join(scratch.root, "review.png") });
  await sendFindings.click();
  await page.getByText(/fixture-builder [0-9a-f-]+ received .*Gemini Fixture reviewed your changes/).waitFor();
  await stop.waitFor({ state: "hidden" });
  await openSettings();
  await page.getByTestId("auto-router-tab-activity").click();
  await row("quota-fixture-planner").getByText("1 chat · 50%").waitFor();
  await row("review-Google").getByText(/^With findings 1 · None found 0 · Failed 0 · Sent to builder 1 · Dismissed 0 · Typical review/).waitFor();
  await page.screenshot({ path: join(scratch.root, "activity-reviews.png"), fullPage: true });
  console.log("PASS UI: the tip balanced every tier; a plan was built by another maker, reviewed by a third on request, and its findings sent to the builder; Activity counted them");

  await page.getByTestId("auto-router-tab-overview").click();
  await page.getByTestId("auto-router-advanced").getByRole("button").first().click();
  await page.getByTestId("auto-router-reset").getByRole("button").first().click();
  await page.getByText("Reset every tier and setting?").waitFor();
  await page.getByTestId("auto-router-reset").getByRole("button", { name: "Confirm reset" }).click();
  await scratch.eventually(() => !readFileSync(join(scratch.home, "plugin-settings/auto-router/routing.json"), "utf8").includes("Docs"), "the reset");
  await page.reload();
  // Opening the screen saves nothing; it offers a ready provider for the default tier.
  const settingsPath = join(scratch.home, "plugin-settings/auto-router/routing.json");
  await page.getByTestId("auto-router-starter").getByText(/^Auto sends every chat to fixture-\w+ \(test\) until you add models\.$/).waitFor();
  await new Promise((done) => setTimeout(done, 1_500));
  assert(JSON.parse(readFileSync(settingsPath, "utf8")).values.tiers.every((tier) => tier.entries.length === 0), "opening the screen should not change the settings");
  await page.getByTestId("auto-router-starter-use").getByRole("button").first().click();
  const started = await scratch.eventually(() => {
    const values = JSON.parse(readFileSync(settingsPath, "utf8")).values;
    return values.tiers?.find((tier) => tier.id === "medium")?.entries.length === 1 ? values : false;
  }, "the chosen provider on Medium");
  assert.match(started.tiers.find((tier) => tier.id === "medium").entries[0].provider, /^fixture-/, "a ready provider, never one that is still loading or unavailable");
  await page.getByTestId("auto-router-starter").waitFor({ state: "detached" });
  await page.getByTestId("auto-router-banner").getByText("Auto put every chat on Medium.").waitFor();
  await page.getByTestId("auto-router-banner-dismiss").getByRole("button").first().click();
  await page.getByTestId("auto-router-banner").waitFor({ state: "detached" });
  await page.screenshot({ path: join(scratch.root, "settings-fresh.png"), fullPage: true });
  console.log("PASS UI: Reset asked for confirmation; a fresh screen saved nothing until its provider was chosen, then showed a dismissible banner");
} catch (error) {
  await page.screenshot({ path: join(scratch.root, "ui-failure.png") }).catch(() => undefined);
  console.error(error);
  console.error((await page.locator("body").ariaSnapshot().catch(() => "")).slice(-5000));
  console.error(scratch.failureContext());
  process.exitCode = 1;
} finally {
  // Some Chrome and playwright-core pairs never answer close(), which left the suite running for ever.
  const closed = await Promise.race([browser.close().then(() => true), new Promise((done) => setTimeout(done, 10_000, false))]);
  await scratch.stop();
  if (!closed) process.exit();
}
