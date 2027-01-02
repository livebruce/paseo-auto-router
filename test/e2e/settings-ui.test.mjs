// Usage: node test/e2e/settings-ui.test.mjs /absolute/npm-prefix-with-@getpaseo/cli-and-playwright-core
// What goes wrong on the settings screen, and using it without a mouse, in headless Chrome. Two scratch
// daemons run side by side: one with tiers set up and one as after a fresh install.
import assert from "node:assert/strict";
import { chmodSync, readFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { pathToFileURL } from "node:url";
import { createScratch, openBrowser, ROUTING } from "./harness.mjs";

const prefix = process.argv[2] && resolve(process.argv[2]);
assert(prefix, "Pass an npm prefix that contains @getpaseo/cli and playwright-core");
const { chromium } = await import(pathToFileURL(join(prefix, "node_modules/playwright-core/index.mjs")));

async function start(routing) {
  const scratch = await createScratch({ prefix, web: true, routing });
  const { browser, page } = await openBrowser(scratch, chromium);
  page.setDefaultTimeout(15_000);
  const at = (id) => page.getByTestId(id);
  const file = join(scratch.home, "plugin-settings/auto-router/routing.json");
  const serverId = await scratch.eventually(() => scratch.json("daemon", "status").serverId, "the daemon's server ID");
  const allow = page.getByRole("button", { name: "Allow", exact: true });
  await page.addLocatorHandler(page.getByText("Allow plugin in this app?"), () => allow.click());
  const screen = {
    scratch, browser, page, at, file,
    saved: () => JSON.parse(readFileSync(file, "utf8")).values,
    async field(id) {
      await at(id).waitFor();
      const inner = at(id).locator("input, textarea");
      return (await inner.count()) ? inner.first() : at(id);
    },
    async choose(id, option) {
      await at(id).getByRole("button").first().click();
      await page.getByRole("menuitem", { name: option, exact: true }).click();
    },
    open: () => scratch.eventually(async () => {
      await page.goto(`http://${scratch.endpoint}/settings/hosts/${serverId}/plugins/auto-router/routing`);
      return at("auto-router-settings").waitFor({ timeout: 10_000 }).then(() => true, () => false);
    }, "the Auto router settings screen", 6),
    status: () => at("auto-router-status").innerText(),
    /** The test ID of what has keyboard focus. */
    focused: (id) => scratch.eventually(() => page.evaluate((wanted) => document.activeElement?.closest("[data-testid]")?.dataset.testid === wanted, id), `focus on ${id}`),
    press: async (id, key) => {
      const found = at(id);
      await ((await found.getAttribute("role")) ? found : found.getByRole("button").first()).focus();
      await page.keyboard.press(key);
    },
    /** How much a color stands out against what is behind it. Opacity counts. */
    contrast: (locator, property) => locator.evaluate((element, name) => {
      const parse = (color) => { const [r, g, b, a = 1] = color.match(/[\d.]+/g).map(Number); return [r, g, b, a]; };
      const over = (top, under) => [0, 1, 2].map((i) => top[i] * top[3] + under[i] * (1 - top[3]));
      const light = (color) => { const [r, g, b] = color.map((v) => ((v /= 255) <= 0.03928 ? v / 12.92 : ((v + 0.055) / 1.055) ** 2.4)); return 0.2126 * r + 0.7152 * g + 0.0722 * b; };
      const parents = [];
      let opacity = 1;
      for (let node = element; node; node = node.parentElement) opacity *= Number(getComputedStyle(node).opacity);
      for (let node = element.parentElement; node; node = node.parentElement) parents.unshift(parse(getComputedStyle(node).backgroundColor));
      const behind = parents.reduce((under, top) => over(top, under), matchMedia("(prefers-color-scheme: dark)").matches ? [0, 0, 0] : [255, 255, 255]);
      const color = parse(getComputedStyle(element)[name]);
      color[3] *= opacity;
      const [a, b] = [light(over(color, behind)), light(behind)];
      return (Math.max(a, b) + 0.05) / (Math.min(a, b) + 0.05);
    }, property),
    async close() {
      await Promise.race([browser.close(), new Promise((done) => setTimeout(done, 10_000))]);
      await scratch.stop();
    },
  };
  await screen.open();
  return screen;
}

async function fresh(s) {
  const { at, page } = s;
  for (const index of [0, 1, 2]) await at(`auto-router-overview-tier-${index}`).getByText(/^Suggested: /).waitFor();
  const tries = async (message, expected) => {
    await (await s.field("auto-router-preview-input")).fill(message);
    await at("auto-router-preview-result").getByText(expected).first().waitFor();
  };
  await tries("Hello there", /^Medium · /);
  await at("auto-router-tab-tier-0").click();
  await at("auto-router-tier-0-models").getByText(/^Until you add one, chats here use suggested models: /).waitFor();
  await at("auto-router-tier-0-add-models").getByRole("button").click();
  await at("auto-router-pick-fixture-planner-fixture").click();
  await at("auto-router-picker-done").click();
  await s.scratch.eventually(() => s.saved().tiers[0].entries.length === 1, "the first model to be saved");
  await at("auto-router-tab-overview").click();
  await at("auto-router-overview-tier-1").getByText(/^Suggested: /).waitFor();
  await at("auto-router-starter").getByText("Suggested models still fill in for Medium, Simple.").waitFor();
  await tries("fix a typo", /^Simple · /);
  await s.scratch.eventually(() => {
    const chat = s.scratch.json("run", "--workspace", s.scratch.workspace, "--provider", "auto-router/auto", "--wait-timeout", "20s", "Hello there");
    return chat.status === "completed";
  }, "a chat on the default tier, which has no model of its own", 2);
  await at("auto-router-starter-use").getByRole("button").click();
  await s.scratch.eventually(() => s.saved().tiers.every((tier) => tier.entries.length > 0), "the suggestions in the other tiers");
  assert.deepEqual(s.saved().tiers[0].entries.map(({ provider }) => provider), ["fixture-planner"], "the tier set up by hand stays as it was");
  console.log("PASS settings: on a fresh install each tier names its suggested models, and the first model added to one tier takes nothing from the others");
}

async function mistakes(s) {
  const { at, page } = s;
  const names = () => s.saved().tiers.map(({ name, entries }) => `${name}:${entries.length}`).join();
  const before = names();
  await at("auto-router-tab-tier-1").click();
  await at("auto-router-tier-1-remove").dblclick();
  await at("auto-router-tab-overview").click();
  await at("auto-router-advanced").getByRole("button").click();
  await at("auto-router-reset").getByRole("button").dblclick();
  await page.waitForTimeout(1_200);
  assert.equal(names(), before, "a double-click confirms nothing");
  await at("auto-router-tab-tier-1").click();
  await at("auto-router-tier-1-remove").click();
  await page.waitForTimeout(900);
  await at("auto-router-tier-1-remove").click();
  await s.scratch.eventually(() => !names().includes("Quota"), "the tier to be removed once confirmed");
  await s.focused("auto-router-tab-overview");
  console.log("PASS settings: a double-click on Remove tier or Reset deletes nothing; a second press after a moment does");

  await at("auto-router-tab-tier-1").click();
  await at("auto-router-tier-1-advanced-toggle").getByRole("button").click();
  await (await s.field("auto-router-tier-1-pattern")).fill("(");
  await at("auto-router-status").getByText(/^Planning · Regular expression: Enter a valid regular expression\. This field is not saved/).waitFor();
  assert.equal(await at("auto-router-tier-1-advanced-toggle").count(), 0, "a wrong field cannot be folded away");
  await at("auto-router-tab-overview").click();
  await at("auto-router-overview-tier-1").getByText(/Regular expression: Enter a valid regular expression/).waitFor();
  await s.choose("auto-router-quota", "50%");
  await s.scratch.eventually(() => s.saved().quotaThreshold === 50, "a right field to be saved beside a wrong one");
  assert.equal(s.saved().tiers[1].pattern, "");
  await at("auto-router-advanced").scrollIntoViewIfNeeded();
  const box = await at("auto-router-status").boundingBox();
  assert(box.y >= 0 && box.y < page.viewportSize().height, `the problem stays in view, at ${box.y}`);
  await at("auto-router-open-problem").click();
  await (await s.field("auto-router-tier-1-pattern")).fill("\\bdraft\\b");
  await s.scratch.eventually(() => s.saved().tiers[1].pattern === "\\bdraft\\b", "the corrected field");
  await page.getByText("Saved. Changes apply to new chats.").waitFor();
  await (await s.field("auto-router-tier-1-keywords")).fill(Array.from({ length: 41 }, (_, index) => `word${index}`).join(", "));
  await at("auto-router-tier-1-keywords").getByText("Use 40 keywords or fewer").waitFor();
  await (await s.field("auto-router-tier-1-keywords")).fill("plan, review");
  console.log("PASS settings: a wrong field is named with its tier, stays in view, and holds up no other change");

  await at("auto-router-tab-overview").click();
  await (await s.field("auto-router-preview-input")).fill("Please review the seating plan");
  await at("auto-router-tab-activity").click();
  await at("auto-router-tab-overview").click();
  assert.equal(await (await s.field("auto-router-preview-input")).inputValue(), "Please review the seating plan");
  if (!(await at("auto-router-handoff-budget").count())) await at("auto-router-advanced").getByRole("button").click();
  await (await s.field("auto-router-handoff-budget")).fill("5000.5");
  await at("auto-router-handoff-budget").getByText("Enter a whole number from 2,000 to 100,000").waitFor();
  await page.waitForTimeout(900);
  assert.equal(s.saved().handoffBudgetChars, 24_000);
  await (await s.field("auto-router-handoff-budget")).fill("30,000");
  await s.scratch.eventually(() => s.saved().handoffBudgetChars === 30_000, "a number with a comma");
  console.log("PASS settings: Try it keeps its message on another tab, and a handoff size that is no whole number is refused");

  chmodSync(dirname(s.file), 0o500);
  try {
    await s.choose("auto-router-quota", "60%");
    await at("auto-router-status").getByText(/^Not saved: /).waitFor();
  } finally {
    chmodSync(dirname(s.file), 0o700);
  }
  assert.equal(s.saved().quotaThreshold, 50);
  await at("auto-router-save-again").click();
  await s.scratch.eventually(() => s.saved().quotaThreshold === 60, "the save to work once tried again");
  await page.getByText("Saved. Changes apply to new chats.").waitFor();
  chmodSync(dirname(s.file), 0o500);
  try {
    await s.choose("auto-router-quota", "70%");
    await at("auto-router-status").getByText(/^Not saved: /).waitFor();
  } finally {
    chmodSync(dirname(s.file), 0o700);
  }
  await s.scratch.eventually(() => s.saved().quotaThreshold === 70, "the save to be tried again by itself", 60);
  console.log("PASS settings: a failed save says so, and is tried again on request and by itself");
}

async function keyboard(s) {
  const { at, page } = s;
  await s.press("auto-router-tab-overview", "ArrowRight");
  await s.focused("auto-router-tab-activity");
  await page.keyboard.press("End");
  await s.focused("auto-router-tab-tier-3");
  await page.keyboard.press("Home");
  await s.focused("auto-router-tab-overview");
  assert.equal(await page.getByRole("tabpanel").count(), 1);
  assert.equal(await at("auto-router-status").getAttribute("role"), "status");
  await s.press("auto-router-overview-tier-1-open", "Enter");
  await s.focused("auto-router-tab-tier-1");
  await s.press("auto-router-tier-1-entry-1-up", "Enter");
  await s.focused("auto-router-tier-1-entry-0-down");
  await page.keyboard.press("Enter");
  await s.focused("auto-router-tier-1-entry-1-up");
  const toggle = at("auto-router-tier-1-entry-0-enabled");
  await toggle.focus();
  await page.keyboard.press("Space");
  await s.scratch.eventually(async () => (await toggle.getAttribute("aria-checked")) === "false", "Space to turn a model off");
  await s.scratch.eventually(() => s.saved().tiers[1].entries[0].enabled === false, "the switch to be saved");

  const own = s.saved().tiers[1].entries[0];
  assert.equal(own.quotaThreshold, 50, "the test needs a model with a limit of its own");
  await at("auto-router-tier-1-add-models").getByRole("button").click();
  const box = at(`auto-router-pick-${own.provider}-${own.model}`);
  assert.match(await box.getAttribute("aria-label"), /, fixture-builder/, "a model is named with its provider");
  assert((await at("auto-router-picker").getByRole("group").count()) > 1, "models are grouped by provider");
  await box.focus();
  await page.keyboard.press("Space");
  await s.scratch.eventually(() => !s.saved().tiers[1].entries.some(({ id }) => id === own.id), "Space to untick it");
  await page.keyboard.press("Space");
  await s.scratch.eventually(() => s.saved().tiers[1].entries[0]?.id === own.id, "the model back in its place");
  assert.deepEqual(s.saved().tiers[1].entries[0], own, "with its own settings");
  // Undone as soon as the file is written, when the screen may not have heard yet that it was saved.
  const has = () => s.saved().tiers[1].entries.some(({ id }) => id === own.id);
  for (let round = 0; round < 8; round += 1) {
    await page.keyboard.press("Space");
    for (const end = Date.now() + 15_000; has() && Date.now() < end; ) await new Promise((done) => setTimeout(done, 1));
    await page.keyboard.press("Space");
    await s.scratch.eventually(has, `a change undone during its save to be saved, in round ${round}`, 60);
    await page.getByText("Saved. Changes apply to new chats.").waitFor();
  }
  await at("auto-router-picker-done").click();

  await at("auto-router-tab-overview").click();
  await s.press("auto-router-overview-tier-1-up", "Enter");
  await s.focused("auto-router-overview-tier-0-down");
  await page.keyboard.press("Enter");
  await s.focused("auto-router-overview-tier-1-down");
  console.log("PASS settings: tabs, switches and checkboxes work from the keyboard, and focus stays where the work is");

  for (const colorScheme of ["light", "dark"]) {
    await page.emulateMedia({ colorScheme });
    await page.waitForTimeout(400);
    const stands = async (what, locator, property, least) => {
      const ratio = await s.contrast(locator, property);
      assert(ratio >= least, `${colorScheme}: ${what} has a contrast of ${ratio.toFixed(2)}, and needs ${least}`);
    };
    await stands("the Try it box", at("auto-router-preview-input"), "borderTopColor", 3);
    await at("auto-router-tab-tier-1").click();
    const texts = at("auto-router-tier-1-entry-0").locator("> div").nth(1).locator("> div");
    await stands("the name of a model that is off", texts.nth(0), "color", 4.5);
    await stands("its provider", texts.nth(1), "color", 4.5);
    await stands("its switch", toggle.locator("> div"), "borderTopColor", 3);
    await at("auto-router-tier-1-add-models").getByRole("button").click();
    await page.waitForTimeout(500); // The dialog fades in.
    await stands("an unticked box", at("auto-router-pick-fixture-spare-default").locator("> div").first(), "borderTopColor", 3);
    await at("auto-router-picker-done").click();
    await at("auto-router-tab-overview").click();
  }
  console.log("PASS settings: what can be pressed stands out in light and dark");
}

const four = { ...ROUTING, tiers: ROUTING.tiers.filter((tier) => tier.id !== "spread") };
const runs = await Promise.all([
  [{}, fresh],
  [four, mistakes],
  [four, keyboard],
].map(async ([routing, check]) => {
  let screen;
  try {
    screen = await start(routing);
    await check(screen);
    return true;
  } catch (error) {
    console.error(`FAIL ${check.name}:`, error);
    console.error((await screen?.page.locator("body").ariaSnapshot().catch(() => ""))?.slice(-3000));
    console.error(screen?.scratch.failureContext());
    return false;
  } finally {
    await screen?.close();
  }
}));
// Some Chrome and playwright-core pairs never answer close(), which would leave the process running.
process.exit(runs.every(Boolean) ? 0 : 1);
