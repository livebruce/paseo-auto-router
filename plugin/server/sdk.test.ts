import { afterEach, describe, expect, it, vi } from "vitest";
import { stopTurn } from "./sdk";
import type { AgentHandle } from "./types";

afterEach(() => vi.useRealTimers());

/** Stops an agent whose cancel takes `ms`, and says how often it was reloaded. */
async function reloadsAfter(ms: number, fails = false) {
  vi.useFakeTimers();
  const reload = vi.fn(async () => null);
  const cancel = () => new Promise<void>((done, reject) => setTimeout(() => (fails ? reject(new Error("no")) : done()), ms));
  const stopped = stopTurn({ cancel, reload } as unknown as AgentHandle);
  await vi.advanceTimersByTimeAsync(ms);
  await stopped;
  return reload.mock.calls.length;
}

describe("stopTurn", () => {
  it("leaves the session open after a cancel that ended the turn", async () => {
    expect(await reloadsAfter(700)).toBe(0);
  });

  it("reloads when the host gave up waiting for the turn to end, or the cancel failed", async () => {
    expect(await reloadsAfter(2_000)).toBe(1);
    expect(await reloadsAfter(5, true)).toBe(1);
  });
});
