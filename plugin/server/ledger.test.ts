import { expect, it } from "vitest";
import { QuotaLedger } from "./ledger";

it("counts chats from the log, new ones and ones that are starting", async () => {
  const now = Date.now();
  const ledger = new QuotaLedger(async () => [{ quota: "claude", at: now - 1_000 }]);
  await ledger.ready;
  const release = ledger.hold("claude");
  ledger.add("codex");
  expect([ledger.sentSince("claude", now - 5_000), ledger.sentSince("claude", now), ledger.sentSince("codex", now)]).toEqual([2, 1, 1]);
  release();
  ledger.clear();
  expect(ledger.list()).toEqual([]);
});

it("counts from nothing when the log cannot be read, and forgets chats after a week", async () => {
  const ledger = new QuotaLedger(async () => { throw new Error("no"); });
  await ledger.ready;
  ledger.add("claude", Date.now() - 8 * 86_400_000);
  ledger.add("codex");
  expect(ledger.list().map(({ quota }) => quota)).toEqual(["codex"]);
});
