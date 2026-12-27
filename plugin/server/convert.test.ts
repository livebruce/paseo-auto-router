import { describe, expect, it } from "vitest";
import { isQuotaExhaustion } from "./convert";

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
    "API Error: Usage limit reached",
    "usage_limit_reached",
    "RESOURCE_EXHAUSTED: Model quota limit exceeded",
    "Individual quota reached. Please upgrade your subscription.",
    "Your AI credits balance is too low to continue",
  ])("accepts %j", (error) => expect(isQuotaExhaustion(error)).toBe(true));

  it.each([
    undefined,
    "",
    "HTTP 429: Server is temporarily limiting requests (not your usage limit)",
    "API Error: 429 rate_limit_error",
    "RESOURCE_EXHAUSTED: The model is overloaded",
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
