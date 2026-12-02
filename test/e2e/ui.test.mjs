// Usage: node test/e2e/ui.test.mjs /absolute/npm-prefix-with-@getpaseo/cli-and-playwright-core
// Drives the daemon's bundled web UI in headless Chrome. Set PASEO_E2E_CHROME for another browser path.
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { pathToFileURL } from "node:url";
import { createScratch } from "./harness.mjs";

const prefix = process.argv[2] && resolve(process.argv[2]);
assert(prefix, "Pass an npm prefix that contains @getpaseo/cli and playwright-core");
const { chromium } = await import(pathToFileURL(join(prefix, "node_modules/playwright-core/index.mjs")));
const scratch = await createScratch({ prefix, web: true });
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

  const serverId = JSON.stringify(scratch.json("daemon", "status")).match(/srv_[A-Za-z0-9]+/)?.[0];
  assert(serverId, "daemon status should report a server ID");
  await page.goto(`${url}settings/hosts/${serverId}/plugins/auto-router/routing`);
  await page.getByTestId("auto-router-settings").waitFor();
  assert.equal(await (await field("auto-router-tier-2-name")).inputValue(), "Planning");
  await page.getByTestId("auto-router-tier-1-entry-0-usage").getByText(/5-hour 60%\. Over the limit/).waitFor();
  await (await field("auto-router-preview-input")).fill("Please review this");
  await page.getByTestId("auto-router-preview-result").getByText("Planning · fixture-planner/fixture (thinking: High) · matched “review”").waitFor();
  console.log("PASS UI: the screen showed the tiers and live usage, and Try it previewed a route");

  await page.getByTestId("auto-router-add-tier").getByRole("button").first().click();
  await (await field("auto-router-tier-4-name")).fill("Docs");
  await (await field("auto-router-tier-4-keywords")).fill("docs, readme");
  await page.getByTestId("auto-router-tier-4-add-entry").getByRole("button").first().click();
  await choose("auto-router-tier-4-entry-0-provider", "fixture-planner (test)");
  await choose("auto-router-tier-4-entry-0-thinking", "High");
  await page.getByTestId("auto-router-tier-4-pattern-toggle").getByRole("button").first().click();
  await (await field("auto-router-tier-4-pattern")).fill("(");
  await page.getByText("Enter a valid regular expression").first().waitFor();
  await page.getByText("Fix the highlighted fields to save").waitFor();
  await (await field("auto-router-tier-4-pattern")).fill("\\bchangelog\\b");
  await page.getByTestId("auto-router-tier-4-up").click();
  await page.getByText("Saved. Changes apply to new chats.").waitFor();
  const stored = await scratch.eventually(() => {
    const values = JSON.parse(readFileSync(join(scratch.home, "plugin-settings/auto-router/routing.json"), "utf8")).values;
    return values.tiers[3]?.name === "Docs" && values.tiers[3].pattern === "\\bchangelog\\b" ? values : false;
  }, "the Docs tier to be saved");
  assert.deepEqual(stored.tiers.map((tier) => tier.name), ["Broken first", "Quota", "Planning", "Docs", "Default"]);
  assert.deepEqual(stored.tiers[3].keywords, ["docs", "readme"]);
  assert.deepEqual(
    { provider: stored.tiers[3].entries[0].provider, model: stored.tiers[3].entries[0].model, thinking: stored.tiers[3].entries[0].thinking },
    { provider: "fixture-planner", model: "", thinking: "high" },
  );
  await page.screenshot({ path: join(scratch.root, "settings.png"), fullPage: true });
  console.log("PASS UI: a new tier was named, given keywords, a model and thinking from dropdowns, rejected a bad pattern, moved up, and saved itself");

  assert.equal((await page.goto(url))?.status(), 200);
  await openWorkspace();
  await openDraft();
  await chooseModel("auto-router", "auto");
  await send("Update the docs");
  const planner = await reply("fixture-planner", "Update the docs");
  // The timeline folds tool, reasoning and notification rows into one group until it is opened.
  await page.getByRole("button", { name: /^Used \d+ other tools?$/ }).last().click();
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

  await scratch.restart();
  await page.reload();
  await page.getByRole("button", { name: "Update the docs", exact: true }).click();
  await reply("fixture-planner", "Continue after Stop");
  await send("Continue after the restart");
  assert.equal(await reply("fixture-planner", "Continue after the restart"), planner);
  console.log("PASS UI: after a daemon restart the chat kept its history and its delegate");

  await composer.fill("/rer");
  await page.getByText("Move this chat to the next model in its tier, another tier, or a provider, with a handoff summary").first().waitFor();
  await send("/reroute fixture-builder/fixture Finish with the builder.");
  const builder = await reply("fixture-builder", "Finish with the builder.", { attachments: "handoff-summary" });
  await page.getByRole("button", { name: /^Used \d+ other tools?$/ }).last().click();
  await page.getByText(/Auto → fixture-builder\/fixture · chosen with \/reroute/).waitFor();
  await send("Keep going");
  assert.equal(await reply("fixture-builder", "Keep going"), builder);
  await page.screenshot({ path: join(scratch.root, "auto-chat.png") });
  console.log("PASS UI: /reroute appeared in the composer, moved the chat with a handoff, and the next message stayed");

  await page.goto(`${url}settings/hosts/${serverId}/plugins/auto-router/routing`);
  await page.getByTestId("auto-router-advanced").getByRole("button").first().click();
  await page.getByTestId("auto-router-reset").getByRole("button").first().click();
  await page.getByText("Reset every tier and setting?").waitFor();
  await page.getByTestId("auto-router-reset").getByRole("button", { name: "Confirm reset" }).click();
  await scratch.eventually(() => !readFileSync(join(scratch.home, "plugin-settings/auto-router/routing.json"), "utf8").includes("Docs"), "the reset");
  await page.reload();
  await page.getByTestId("auto-router-banner").getByText("Auto put every chat on Medium.").waitFor();
  const prefilled = await scratch.eventually(() => {
    const values = JSON.parse(readFileSync(join(scratch.home, "plugin-settings/auto-router/routing.json"), "utf8")).values;
    return values.tiers?.find((tier) => tier.id === "medium")?.entries.length === 1 ? values : false;
  }, "the prefilled Medium tier");
  assert.match(prefilled.tiers.find((tier) => tier.id === "medium").entries[0].provider, /^fixture-/, "a ready provider, never one that is still loading or unavailable");
  await page.getByTestId("auto-router-banner-dismiss").getByRole("button").first().click();
  await page.getByTestId("auto-router-banner").waitFor({ state: "detached" });
  await page.screenshot({ path: join(scratch.root, "settings-fresh.png"), fullPage: true });
  console.log("PASS UI: Reset asked for confirmation; a fresh screen put Medium on a ready provider and showed a dismissible banner");
} catch (error) {
  await page.screenshot({ path: join(scratch.root, "ui-failure.png") }).catch(() => undefined);
  console.error(error);
  console.error((await page.locator("body").ariaSnapshot().catch(() => "")).slice(-5000));
  console.error(scratch.failureContext());
  process.exitCode = 1;
} finally {
  await browser.close();
  await scratch.stop();
}
