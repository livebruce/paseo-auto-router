import { mkdtempSync, readFileSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { Unfinished } from "./unfinished";

describe("chats whose turn is not over", () => {
  const file = () => join(mkdtempSync(join(tmpdir(), "auto-unfinished-")), "data", "unfinished.json");

  it("outlast a restart until their turn ends, and only the user can read them", async () => {
    const path = file();
    const first = new Unfinished(path);
    first.save("a", { key: "1" });
    first.save("b", { key: "2" });
    first.save("b", undefined);
    await first.flush();
    expect(statSync(path).mode & 0o777).toBe(0o600);
    const second = new Unfinished(path);
    expect([second.get("a"), second.get("b")]).toEqual([{ key: "1" }, undefined]);
    second.save("a", undefined);
    await second.flush();
    expect(readFileSync(path, "utf8")).toBe("{}");
  });

  it("are dropped after a month, and a damaged file counts as none", async () => {
    const path = file();
    const store = new Unfinished(path);
    store.save("a", {});
    await store.flush();
    writeFileSync(path, JSON.stringify({ old: { at: Date.now() - 31 * 24 * 3_600_000, state: {} } }));
    expect(new Unfinished(path).get("old")).toBeUndefined();
    writeFileSync(path, "{");
    expect(new Unfinished(path).get("a")).toBeUndefined();
  });

  it("are opened again for a question or review only when an earlier run of Auto left them", async () => {
    const path = file();
    const before = new Unfinished(path);
    before.save("card", { asked: { kind: "quota" } });
    before.save("review", { reviewing: true });
    before.save("turn", { running: { turn: "1" } });
    expect(before.asking(), "its own chats are open already").toEqual([]);
    await before.flush();
    const after = new Unfinished(path);
    expect(after.asking()).toEqual(["card", "review"]);
    after.save("card", { asked: { kind: "quota" } });
    expect(after.asking(), "one that is open again needs no more").toEqual(["review"]);
  });
});
