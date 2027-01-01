import { describe, expect, it } from "vitest";
import { isQuotaExhaustion } from "./convert";
import { OUTAGE_MS, Outages, outageOf } from "./outages";

describe("outageOf", () => {
  it.each([
    ["Claude run failed", "overloaded", "overloaded"],
    ["Claude run failed", "server_error", "server-error"],
    ["Codex turn failed", "serverOverloaded", "overloaded"],
    ["Codex turn failed", "internalServerError", "server-error"],
    ["API Error: Repeated 529 Overloaded errors", undefined, "overloaded"],
    ['API Error: 529 {"type":"error","error":{"type":"overloaded_error","message":"Overloaded"}}', "1", "overloaded"],
    ['API Error: 500 {"type":"error","error":{"type":"api_error","message":"Internal server error"}}', undefined, "server-error"],
    ["Opus is experiencing high load, please use /model to switch to Sonnet", undefined, "overloaded"],
    ["Selected model is at capacity. Please try a different model.", undefined, "overloaded"],
    ["We’re currently experiencing high demand, which may cause temporary errors.", "other", "overloaded"],
    ["exceeded retry limit, last status: 503 Service Unavailable", "responseTooManyFailedAttempts", "server-error"],
    ["unexpected status 502 Bad Gateway: , url: https://example.com", "httpConnectionFailed", "server-error"],
    ["RESOURCE_EXHAUSTED: The model is overloaded. Please try again later.", undefined, "overloaded"],
    ["RESOURCE_EXHAUSTED (code 429): The model is overloaded. Please try again later.", undefined, "overloaded"],
    ["RESOURCE_EXHAUSTED (code 429): No capacity available for model gemini-4-carbon", undefined, "overloaded"],
    ["UNAVAILABLE (code 503): The model is currently overloaded.", undefined, "overloaded"],
    ["INTERNAL (code 500): Internal server error", undefined, "server-error"],
    ["503 UNAVAILABLE", undefined, "server-error"],
    ["[diagnostic]\nAPI Error: Repeated 529 Overloaded errors", undefined, "overloaded"],
  ])("knows an outage: %s (%s)", (error, code, kind) => {
    expect(outageOf(error, code)).toBe(kind);
    expect(isQuotaExhaustion(error)).toBe(false);
  });

  it.each([
    ["You've hit your 5-hour limit", undefined],
    ["Claude run failed", "rate_limit"],
    ["Claude run failed", "authentication_failed"],
    ["Claude run failed", 1],
    ["API Error: 529 Overloaded", "billing_error"],
    ["Codex turn failed", "usageLimitExceeded"],
    ["stream disconnected before completion", "responseStreamDisconnected"],
    ["exceeded retry limit, last status: 429 Too Many Requests", "responseTooManyFailedAttempts"],
    ["Connection error: getaddrinfo ENOTFOUND", "unknown"],
    ["HTTP 429: Server is temporarily limiting requests (not your usage limit)", undefined],
    ["The function you asked about is overloaded in two files", undefined],
    ["500 files would be changed", undefined],
    ["Fixture failed after receiving the prompt", undefined],
    [undefined, undefined],
  ])("leaves any other failure alone: %s (%s)", (error, code) => {
    expect(outageOf(error, code)).toBeUndefined();
  });
});

describe("Outages", () => {
  it("remembers a provider for ten minutes, or until it works again", () => {
    const outages = new Outages();
    outages.add("claude", 0);
    outages.add("codex", 1_000);
    expect(outages.recent(OUTAGE_MS - 1)).toEqual(["claude", "codex"]);
    expect(outages.recent(OUTAGE_MS)).toEqual(["codex"]);
    outages.clear("codex");
    expect(outages.recent(OUTAGE_MS)).toEqual([]);
  });
});
