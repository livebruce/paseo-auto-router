import { describe, expect, it } from "vitest";
import { antigravityQuotaWarning, isAntigravityThirdPartyLimit, isQuotaExhaustion } from "./convert";

const thirdPartyLimit = "5-hour third-party usage limit reached. Switch to Gemini models or wait for your limit to reset. Resets in 4h48m20s.";

describe("isQuotaExhaustion", () => {
  it.each([
    "You've hit your 5-hour limit · resets 1:20pm (America/Los_Angeles)",
    "You've hit your 5-hour limit · resets 1:20pm (America/Los_Angeles)\n\ncode: rate_limit",
    "You’ve hit your usage limit. Upgrade to Pro (https://chatgpt.com/explore/pro) or try again at 9:00 PM.",
    "You've hit your limit · resets 3pm",
    "You've hit your session limit",
    "You've hit your weekly limit · resets Monday",
    "You've hit your Opus weekly limit",
    "You've hit your monthly spend limit · /usage-credits to raise it",
    "You've hit your channel's monthly spend limit.",
    "You've hit your org's monthly usage limit",
    "You're out of extra usage · resets 3pm",
    "You're out of usage credits. Run /usage-credits to continue",
    "Your org is out of usage · contact your admin",
    "5-hour limit reached ∙ resets 3pm",
    thirdPartyLimit,
    `⚠ ${thirdPartyLimit}`,
    "API Error: Usage limit reached",
    "usage_limit_reached",
    "RESOURCE_EXHAUSTED: Model quota limit exceeded",
    "RESOURCE_EXHAUSTED (code 429): Model quota limit exceeded",
    "⚠ RESOURCE_EXHAUSTED (code 429): Individual quota reached. Please upgrade your subscription.",
    "Individual quota reached. Please upgrade your subscription.",
    "Your AI credits balance is too low to continue",
    "Your workspace is out of credits. Add credits to continue.",
    "You hit your spend cap set in your workspace. Increase your spend cap to continue.",
    "You hit your spend cap set by the owner of your workspace. Ask an owner to increase your spend cap to continue.",
    "Credit balance is too low",
  ])("accepts %j", (error) => expect(isQuotaExhaustion(error)).toBe(true));

  it("goes by Codex's code, whatever the words are", () => {
    expect(isQuotaExhaustion("Something new", "usageLimitExceeded")).toBe(true);
    expect(isQuotaExhaustion("Something new", "serverOverloaded")).toBe(false);
  });

  it.each([
    undefined,
    "",
    "HTTP 429: Server is temporarily limiting requests (not your usage limit)",
    "API Error: 429 rate_limit_error",
    "RESOURCE_EXHAUSTED: The model is overloaded",
    "RESOURCE_EXHAUSTED (code 429): The model is overloaded",
    "RESOURCE_EXHAUSTED (code 429): HTTP 429: temporarily limiting requests",
    "You've hit your rate limit. Please slow down.",
    "You've hit your API request rate limit",
    "You've hit your fast limit",
    "You've reached your context window limit",
    "You've reached your maximum output token limit",
    "Context limit reached · /compact to continue",
    "Subagent nesting limit reached",
    "The tool printed: You've hit your 5-hour limit",
  ])("rejects %j", (error) => expect(isQuotaExhaustion(error)).toBe(false));
});

describe("isAntigravityThirdPartyLimit", () => {
  it("recognizes third-party limit errors with an ACP status-code prefix", () => {
    expect(isAntigravityThirdPartyLimit("RESOURCE_EXHAUSTED (code 429): 5-hour third-party usage limit reached. Switch to Gemini models.")).toBe(true);
  });
});

describe("antigravityQuotaWarning", () => {
  it("recognizes an individual quota warning returned as the reply", () => {
    const limit = "Individual quota reached. Please upgrade your subscription to increase your limits. Resets in 4h30m30s.";
    expect(antigravityQuotaWarning(`⚠ ${limit}`)).toBe(limit);
  });

  it.each([
    `⚠ ${thirdPartyLimit}`,
    `Updated the routing settings.\r\n⚠️ ${thirdPartyLimit}\r\n`,
  ])("recognizes the final CLI warning in %j", (text) => {
    expect(antigravityQuotaWarning(text)).toBe(thirdPartyLimit);
  });

  it.each([
    thirdPartyLimit,
    `> ⚠ ${thirdPartyLimit}`,
    `\`\`\`\n⚠ ${thirdPartyLimit}\n\`\`\``,
    `⚠ ${thirdPartyLimit}\nThe build finished successfully.`,
    "⚠ HTTP 429: temporarily limiting requests",
  ])("leaves %j as ordinary assistant text", (text) => {
    expect(antigravityQuotaWarning(text)).toBeUndefined();
  });
});
