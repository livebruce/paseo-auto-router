import { describe, expect, it } from "vitest";
import { describeFindings, parseFindings, reviewPrompt, runReview } from "./review";
import type { AgentHandle } from "./types";

const one = '{"findings":[{"severity":"high","file":"a.ts","line":3,"problem":"It crashes.","why":"On empty input."}]}';

describe("a reviewer's answer", () => {
  it.each([
    ["bare", one], ["in a code block after prose", `I looked at {things}.\n\`\`\`json\n${one}\n\`\`\``],
    ["after quoting the form", `The form is {"findings":[]}. My answer: ${one}`], ["with text after it", `${one}\nThat is all {really}.`],
  ])("is read %s", (_name, text) => {
    expect(parseFindings(text)).toEqual([{ severity: "high", file: "a.ts", line: 3, problem: "It crashes.", why: "On empty input." }]);
  });

  it("puts the most serious first, keeps ten and copes with loose values", () => {
    const list = [{ severity: "LOW", problem: "c" }, { severity: "critical", problem: "b", line: "x" }, ...Array.from({ length: 12 }, () => ({ severity: "High", file: "f", line: "7", problem: "a" }))];
    const findings = parseFindings(JSON.stringify({ findings: list }))!;
    expect(findings).toHaveLength(10);
    expect(findings[0]).toMatchObject({ severity: "high", line: 7 });
    expect(parseFindings(JSON.stringify({ findings: list.slice(0, 2) }))!.map(({ severity }) => severity)).toEqual(["medium", "low"]);
  });

  it("tells none found from an answer it cannot read", () => {
    expect(parseFindings('{"findings": []}')).toEqual([]);
    expect(parseFindings("Looks good to me.")).toBeNull();
    expect(parseFindings('{"findings":[{"note":"odd"}]}')).toBeNull();
    expect(parseFindings('{"findings":[{"problem":"cut o')).toBeNull();
  });

  it("is shown with its place", () => {
    expect(describeFindings(parseFindings(one)!)).toBe("1. **High** · `a.ts:3`: It crashes. On empty input.");
  });
});

it("tells the reviewer the request, plan, focus and files, and which diffs are missing", () => {
  const prompt = reviewPrompt({ changes: { from: "a", to: "b", files: ["x.ts", "big.ts"], diff: "+code", left: ["big.ts"] }, request: "Add it", plan: "1. Do", focus: "races" });
  for (const part of ["Add it", "1. Do", "races", "x.ts\nbig.ts", "+code", "too long to include these files. Read them in your working directory: big.ts"]) expect(prompt).toContain(part);
});

describe("running a reviewer", () => {
  const agent = (...results: object[]) => {
    const calls: unknown[] = [];
    const next = async () => results.shift();
    return { calls, handle: { run: next, waitForFinish: next, respondToPermission: async (answer: unknown) => void calls.push(answer), cancel: async () => void calls.push("cancel"), reload: async () => void calls.push("reload") } as unknown as AgentHandle };
  };
  it("returns an Antigravity quota failure without asking it to format the warning", async () => {
    const limit = "Individual quota reached. Please upgrade your subscription to increase your limits. Resets in 4h30m30s.";
    const t = agent({ status: "idle", lastMessage: `⚠ ${limit}` }, { status: "idle", lastMessage: one });
    expect(await runReview(t.handle, "x", 60_000, "antigravity")).toEqual({ error: `failed: ${limit}`, quota: true });
  });
  it("asks once more when there is no answer to read, and keeps the first one if that does not help", async () => {
    const ran = (...texts: string[]) => runReview(agent(...texts.map((lastMessage) => ({ status: "idle", lastMessage }))).handle, "x", 60_000);
    expect(await ran("", one)).toEqual({ text: one });
    expect(await ran("Looks fine.", "Still fine.")).toEqual({ text: "Looks fine." });
    expect(await runReview(agent({ status: "idle", lastMessage: "Looks fine." }, { status: "error" }).handle, "x", 60_000)).toEqual({ text: "Looks fine." });
  });
  it("refuses what it asks for and lets it finish", async () => {
    const t = agent({ status: "permission", final: { pendingPermissions: [{ id: "p" }] } }, { status: "idle", lastMessage: one });
    expect(await runReview(t.handle, "x", 1_000)).toEqual({ text: one });
    expect(t.calls).toEqual([{ requestId: "p", response: expect.objectContaining({ behavior: "deny" }) }]);
  });
  it("stops one that takes too long, and reports a failure", async () => {
    const t = agent({ status: "timeout" });
    expect(await runReview(t.handle, "x", 600_000)).toEqual({ error: "took longer than 10 min and was stopped" });
    expect(t.calls).toEqual(["cancel"]);
    expect(await runReview(agent({ status: "error", error: "no login" }).handle, "x", 1_000)).toEqual({ error: "failed: no login" });
    expect(await runReview(agent({ status: "error", error: "You've hit your 5-hour limit" }).handle, "x", 1_000))
      .toEqual({ error: "failed: You've hit your 5-hour limit", quota: true });
  });
});
