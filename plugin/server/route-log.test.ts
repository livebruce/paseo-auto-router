import { existsSync, mkdirSync, mkdtempSync, readFileSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { describe, expect, it } from "vitest";
import { chatsOnAuto, parseLog, rises, summarize } from "../shared/activity";
import { RoutingValuesSchema } from "../shared/settings";
import { createRouteLog, type RouteEvent } from "./route-log";

const file = () => join(mkdtempSync(join(tmpdir(), "auto-router-log-")), "nested", "routing.jsonl");
const event = (ms: number) => ({ type: "classify", purpose: "harder-tier", outcome: "stay", ms }) as const;

describe("createRouteLog", () => {
  it("appends one line per event, in order, readable by the user only", async () => {
    const path = file();
    const log = createRouteLog(path);
    for (let ms = 0; ms < 20; ms++) log.record(event(ms));
    await log.flush();
    const lines = readFileSync(path, "utf8").trim().split("\n").map((line) => JSON.parse(line));
    expect(lines.map((line) => line.ms)).toEqual(Array.from({ length: 20 }, (_, ms) => ms));
    expect(Date.parse(lines[0].at)).not.toBeNaN();
    expect(statSync(path).mode & 0o777).toBe(0o600);
  });

  it("starts a new file when full and keeps one old one", async () => {
    const path = file();
    const log = createRouteLog(path, 500);
    for (let ms = 0; ms < 30; ms++) log.record(event(ms));
    await log.flush();
    expect(statSync(path).size).toBeLessThanOrEqual(500);
    expect(statSync(`${path}.1`).size).toBeLessThanOrEqual(500);
    expect(readFileSync(path, "utf8")).toContain('"ms":29');
  });

  it("never fails a turn when it cannot write", async () => {
    const log = createRouteLog("/dev/null/nope/routing.jsonl");
    log.record(event(1));
    await expect(log.flush()).resolves.toBeUndefined();
  });
});

describe("Activity from the log", () => {
  const values = RoutingValuesSchema.parse({
    tiers: [
      { id: "c", name: "Complex", entries: [] },
      { id: "m", name: "Medium", entries: [] },
      { id: "s", name: "Simple", entries: [] },
    ],
    defaultTierId: "m",
    classifier: { mode: "model", provider: "claude", model: "haiku" },
  });
  const NOW = Date.parse("2026-12-30T12:00:00Z");
  const DAY = 24 * 3_600_000;
  const before = (days: number) => new Date(NOW - days * DAY).toISOString();
  const lines = (...entries: object[]) => entries.map((entry) => `${JSON.stringify(entry)}\n`).join("");
  /** Summarizes a log file with these contents. */
  async function activity(current: string, old?: string, settings = values) {
    const path = file();
    mkdirSync(dirname(path), { recursive: true });
    writeFileSync(path, current);
    if (old !== undefined) writeFileSync(`${path}.1`, old);
    return summarize(await createRouteLog(path).read(), settings, NOW);
  }
  const chosen = (days: number, tierId = "s", tier = "Simple", method = "keyword") => ({ at: before(days), type: "route", cause: "first-message", to: "x/y", returned: false, skipped: 0, tier, tierId, chosenBy: "auto", method });
  const moved = (messages: number, direction: "up" | "down" = "up", days = 1) => ({
    at: before(days), type: "route", cause: "reroute", to: "x/y", returned: false, skipped: 0, chosenBy: "user",
    ...(direction === "up" ? { tier: "Complex", tierId: "c" } : { tier: "Simple", tierId: "s" }),
    move: { tier: "Medium", tierId: "m", method: "keyword", keyword: "design", messages, direction },
  });
  const tier = (result: Awaited<ReturnType<typeof activity>>, name: string) => result.tiers.find((item) => item.name === name)!;

  it("reads back what was recorded", async () => {
    const log = createRouteLog(file());
    const event: RouteEvent = { type: "route", cause: "first-message", to: "a/b", returned: false, skipped: 0, tier: "Simple", tierId: "s", chosenBy: "auto", method: "default" };
    log.record(event);
    log.record({ type: "turn", outcome: "completed", tier: "Simple", tierId: "s", model: "a/b", ms: 4_000 });
    const result = summarize(await log.read(), values);
    expect(tier(result, "Simple")).toMatchObject({ chosen: 1, typicalMs: 4_000 });
    expect(result.empty).toBe(false);
  });

  it("counts interrupted turns apart from failed and stopped ones", async () => {
    const turn = (outcome: string) => ({ at: before(1), type: "turn", outcome, tier: "Simple", tierId: "s", ms: 5_000 });
    const result = await activity(lines(turn("interrupted"), turn("interrupted"), turn("stopped"), turn("completed")));
    expect(tier(result, "Simple")).toMatchObject({ interrupted: 2, stopped: 1, failed: 0, typicalMs: 5_000 });
  });

  it("is empty without a log", async () => {
    const result = summarize(await createRouteLog(file()).read(), values, NOW);
    expect(result).toMatchObject({ empty: true, since: null, corrections: [] });
    expect(result.tiers.map((item) => item.name)).toEqual(["Complex", "Medium", "Simple"]);
  });

  it("takes a move within 3 messages as a correction and a later one up as work that grew", async () => {
    const result = await activity(lines(moved(1), moved(3), moved(4), moved(3, "down"), moved(4, "down")));
    expect(tier(result, "Medium")).toMatchObject({ up: 2, down: 1, grew: 1 });
    expect(result.methods.find((item) => item.method === "keyword")).toMatchObject({ up: 2, down: 1 });
    expect(result.corrections).toHaveLength(3);
    expect(result.corrections[0]).toMatchObject({ from: "Medium", to: "Simple", direction: "down", keyword: "design" });
  });

  it("does not count moves without a message count, a direction or a tier", async () => {
    const { move, ...plain } = moved(1);
    const { direction: _direction, ...unplaced } = move;
    const { tier: _tier, tierId: _tierId, ...named } = moved(1);
    const result = await activity(lines(plain, { ...plain, move: unplaced }, named));
    expect(result.corrections).toEqual([]);
    expect(tier(result, "Medium")).toMatchObject({ up: 0, down: 0, grew: 0 });
  });

  it("lists the last 10 corrections, newest first", async () => {
    const result = await activity(lines(...Array.from({ length: 12 }, (_, index) => moved(1, "up", 12 - index))));
    expect(result.corrections.map((item) => item.at)).toEqual(Array.from({ length: 10 }, (_, index) => before(index + 1)));
    expect(tier(result, "Medium").up).toBe(12);
  });

  it("covers 30 days over both files, and says when the data starts later than that", async () => {
    const full = await activity(lines(chosen(1)), lines(chosen(31), chosen(29.9)));
    expect([tier(full, "Simple").chosen, full.since]).toEqual([2, null]);
    const short = await activity(lines(chosen(1)), lines(chosen(5)));
    expect([tier(short, "Simple").chosen, short.since]).toEqual([2, before(5)]);
  });

  it("counts entries from 1.3 and shows what they lack as not recorded", async () => {
    const old = { at: before(2), type: "route", cause: "first-message", tier: "Simple", to: "x/y", returned: false, skipped: 0 };
    const result = await activity(lines(old, { ...old, cause: "reroute", tier: "Complex" }, { ...old, cause: "harder-tier", tier: "Complex" }, chosen(1)));
    expect(tier(result, "Simple")).toMatchObject({ chosen: 2, typicalMs: null });
    expect(tier(result, "Complex").chosen).toBe(0);
    expect(result.methods.map((item) => [item.method, item.chosen])).toEqual([["keyword", 1], ["pattern", 0], ["classifier", 0], ["default", 0], ["unrecorded", 1]]);
  });

  it("skips damaged lines and kinds it does not know", async () => {
    const result = await activity(`{"at":"2026\n\nnull\n${lines({ at: "never", type: "route", cause: "first-message", tier: "Simple" }, { at: before(1), type: "later" }, chosen(1))}{"type":"rou`);
    expect(tier(result, "Simple").chosen).toBe(1);
  });

  it("keeps tiers in their order under their current names, then removed ones under their last", async () => {
    const result = await activity(lines(chosen(4, "gone", "Old"), chosen(3, "gone", "Older"), chosen(2, "m", "Was Medium")));
    expect(result.tiers.map((item) => [item.name, item.removed, item.chosen])).toEqual([["Complex", false, 0], ["Medium", false, 1], ["Simple", false, 0], ["Older", true, 2]]);
  });

  it("keeps a removed tier in one row, with entries from 1.3 and an older name in a move", async () => {
    const old = { at: before(5), type: "route", cause: "first-message", tier: "Docs", to: "x/y", returned: false, skipped: 0 };
    const leaves = { ...moved(1), move: { tier: "Docs", tierId: "gone", method: "keyword", messages: 1, direction: "up" } };
    const result = await activity(lines(old, chosen(4, "gone", "Docs"), chosen(3, "gone", "Guides"), leaves));
    expect(result.tiers.filter((item) => item.removed)).toMatchObject([{ key: "gone", name: "Guides", chosen: 3, up: 1 }]);
    expect(result.corrections[0]).toMatchObject({ from: "Guides", to: "Complex" });
    // One that was only renamed since is no removed tier.
    const renamed = await activity(lines({ ...old, tier: "Easy" }, chosen(4, "s", "Easy")));
    expect(renamed.tiers.map((item) => [item.name, item.chosen])).toEqual([["Complex", 0], ["Medium", 0], ["Simple", 2]]);
  });

  it("does not call a log empty when all of it is older than the period", async () => {
    expect(await activity(lines(chosen(45)))).toMatchObject({ empty: false, since: null });
  });

  it("counts turn ends, with the median time of the completed ones", async () => {
    const turn = (outcome: string, ms?: number) => ({ at: before(1), type: "turn", outcome, tier: "Simple", tierId: "s", ...(ms ? { ms } : {}) });
    const result = await activity(lines(turn("completed", 1_000), turn("completed", 90_000), turn("completed", 3_000), turn("failed", 500), turn("stopped", 9), turn("stopped"), { at: before(1), type: "turn", outcome: "stopped" }));
    expect(tier(result, "Simple")).toMatchObject({ failed: 1, stopped: 2, typicalMs: 3_000 });
  });

  it("counts the classifier's answers, failures and skipped checks, and the offers", async () => {
    const check = (outcome: string, ms?: number) => ({ at: before(1), type: "classify", purpose: "harder-tier", outcome, ...(ms ? { ms } : {}) });
    const offer = (choice: string, about = "harder-tier") => ({ at: before(1), type: "choice", about, choice });
    const log = lines(check("answered", 1_000), check("stay", 2_000), check("failed", 8_000), check("slow"), check("paused"), check("not-ready"), offer("switch"), offer("keep"), offer("keep"), offer("cancel"), offer("switch", "over-quota"));
    expect((await activity(log)).classifier).toEqual({ on: true, answered: 2, failed: 1, skipped: 3, typicalMs: 1_500, accepted: 1, declined: 2, easierAccepted: 0, easierDeclined: 0, failures: [] });
    expect((await activity("", undefined, RoutingValuesSchema.parse({ ...values, classifier: { mode: "keywords" } }))).classifier.on).toBe(false);
  });

  it("says why checks failed, and counts offers of an easier tier on their own", async () => {
    const failed = (failure: string) => ({ at: before(1), type: "classify", purpose: "harder-tier", outcome: "failed", failure });
    const offer = (choice: string) => ({ at: before(1), type: "choice", about: "easier-tier", choice });
    const { classifier } = await activity(lines(failed("timeout"), failed("quota"), failed("quota"), offer("switch"), offer("keep"), offer("keep")));
    expect(classifier).toMatchObject({ failed: 3, accepted: 0, declined: 0, easierAccepted: 1, easierDeclined: 2 });
    expect(classifier.failures).toEqual([{ failure: "quota", times: 2 }, { failure: "timeout", times: 1 }]);
  });

  it("counts chats that left Auto, and those that came back", async () => {
    const route = (chat: string) => ({ at: before(1), type: "route", cause: "first-message", chat, to: "claude/opus" });
    const left = (chat: string, to: string) => ({ at: before(1), type: "left", chat, to });
    const log = lines(route("a"), route("b"), route("c"), left("a", "codex"), left("b", "codex"), left("c", "claude"), route("a"));
    expect((await activity(log)).left).toEqual([{ provider: "codex", chats: 2, returned: 1 }, { provider: "claude", chats: 1, returned: 0 }]);
    expect([...chatsOnAuto(parseLog(log))]).toEqual(["a"]);
  });

  it("does not count usage readings as activity", async () => {
    const at = before(1);
    const log = lines({ at, type: "usage", quota: "claude", window: "five_hour", rose: 12, ms: 300_000 });
    expect((await activity(log)).empty).toBe(true);
    expect(rises(parseLog(log), 0)).toEqual([{ quota: "claude", window: "five_hour", rose: 12, ms: 300_000, at: Date.parse(at) }]);
  });

  it("counts a build move on its own, as neither a choice nor a correction", async () => {
    const log = lines({ at: before(1), type: "route", cause: "build", fromTier: "Complex", fromTierId: "complex", tier: "Medium", tierId: "medium", to: "claude/sonnet", kept: true });
    const seen = await activity(log);
    expect(seen.builds).toBe(1);
    expect(seen.tiers.every((tier) => tier.chosen + tier.up + tier.down + tier.grew === 0)).toBe(true);
    expect(seen.corrections).toEqual([]);
  });

  it("clears both files, after writes already asked for and before later ones", async () => {
    const path = file();
    const log = createRouteLog(path, 500);
    for (let ms = 0; ms < 30; ms++) log.record(event(ms));
    const cleared = log.clear();
    log.record(event(99));
    await cleared;
    await log.flush();
    expect(existsSync(`${path}.1`)).toBe(false);
    expect(readFileSync(path, "utf8").trim().split("\n").map((line) => JSON.parse(line).ms)).toEqual([99]);
    await log.clear();
    await log.clear();
    expect(await log.read()).toEqual([]);
  });

  it("reports a log it cannot read, and keeps recording after that", async () => {
    const path = file();
    mkdirSync(path, { recursive: true });
    const log = createRouteLog(path);
    await expect(log.read()).rejects.toThrow();
    log.record(event(1));
    await expect(log.flush()).resolves.toBeUndefined();
  });

  it("counts chats per quota, and reviews by maker without skipped ones", async () => {
    const at = before(1);
    const shown = await activity(lines(
      { at, type: "route", cause: "first-message", to: "claude/opus" },
      { at, type: "route", cause: "thinking", from: "claude/opus", to: "claude/sonnet" },
      { at, type: "route", cause: "build", from: "claude/opus", to: "antigravity/gemini-4-neon" },
      { at, type: "route", cause: "reroute", from: "antigravity/gemini-4-neon", to: "antigravity/claude-opus-5-5" },
      { at, type: "review", trigger: "build", outcome: "findings", model: "codex/gpt", maker: "OpenAI", findings: 2, ms: 60_000 },
      { at, type: "review", trigger: "build", outcome: "failed", model: "codex/gpt", maker: "OpenAI", ms: 600_000 },
      { at, type: "review", trigger: "command", outcome: "skipped" },
      { at, type: "review-answer", maker: "OpenAI", choice: "sent" },
    ));
    expect(shown.quotas).toEqual([{ quota: "claude", chats: 1 }, { quota: "antigravity:gemini", chats: 1 }, { quota: "antigravity:3p", chats: 1 }]);
    expect(shown.reviews).toEqual([{ maker: "OpenAI", findings: 1, clean: 0, unclear: 0, failed: 1, sent: 1, dismissed: 0, typicalMs: 60_000 }]);
    expect(shown.reviewsSkipped).toBe(1);
  });
});
