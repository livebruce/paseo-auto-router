import { mkdtempSync, readFileSync, statSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { createRouteLog } from "./route-log";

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
