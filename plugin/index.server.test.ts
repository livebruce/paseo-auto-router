import type { ProviderEvent, ProviderInput } from "@getpaseo/plugin/server/provider";
import { describe, expect, it } from "vitest";
import contribute from "./index.server";
import { DELEGATE_METADATA_KEY } from "./server/convert";

type Request = { agentId: string; provider: string; purpose: string; title: string | null; env: Record<string, string>; metadata: Record<string, unknown> };

/** The plugin as the daemon loads it, opening one agent through its hook and provider. */
async function openAuto(metadata: Record<string, unknown>, env: Record<string, string> = {}) {
  let hook!: (input: { request: Request }, context: { paseo: unknown }) => Promise<Request | undefined>;
  let definition!: { connect(input: never): Promise<{ send(input: ProviderInput): Promise<void>; onEvent(listener: (event: ProviderEvent) => void): () => void }> };
  const dispose = contribute({
    registerSettings: () => ({ read: async () => ({ status: "invalid", error: "unused" }), subscribe: () => () => undefined }),
    addHook: (name: string, handler: typeof hook) => {
      if (name === "agent.open.before") hook = handler;
      return () => undefined;
    },
    handle: () => undefined,
    registerProvider: (provider: typeof definition) => {
      definition = provider;
    },
  } as never);
  const paseo = { agents: { list: async () => ({ entries: [] }), ref: () => ({ refresh: async () => null }) }, providers: { snapshot: async () => ({ entries: [] }) } };
  const launch = { agentId: "a1", provider: "auto-router", purpose: "interactive", title: null, env, metadata };
  const request = (await hook({ request: launch }, { paseo })) ?? launch;
  const connection = await definition.connect({ capabilities: [] } as never);
  const events: ProviderEvent[] = [];
  connection.onEvent((event) => events.push(event));
  await connection.send({ type: "session.open", requestId: "open-1", sessionId: "s1", config: { cwd: "/tmp/x", env: request.env, persist: true } } as unknown as ProviderInput);
  await new Promise((done) => setTimeout(done, 10));
  dispose();
  return events;
}

describe("Auto as a delegate", () => {
  it("does not open, so an Auto chat cannot delegate to Auto", async () => {
    const events = await openAuto({ [DELEGATE_METADATA_KEY]: { target: "auto-router/auto" } });
    expect(events.map((event) => event.type)).toEqual(["request.failed"]);
    expect(events[0]).toMatchObject({ requestId: "open-1", error: { message: expect.stringContaining("cannot be the delegate") } });
  });

  it("opens an Auto chat of its own", async () => {
    const events = await openAuto({});
    expect(events.map((event) => event.type)).toContain("session.ready");
    expect(events.map((event) => event.type)).not.toContain("request.failed");
  });

  for (const [name, metadata, env] of [
    ["a flag its environment already carried", {}, { AUTO_ROUTER_IS_DELEGATE: "1" }],
    ["a flag set to something else", {}, { AUTO_ROUTER_IS_DELEGATE: "0" }],
    ["delegate metadata that names no model", { [DELEGATE_METADATA_KEY]: {} }, {}],
  ] as const) {
    it(`is not fooled by ${name}`, async () => {
      const events = await openAuto(metadata, env);
      expect(events.map((event) => event.type)).toContain("session.ready");
    });
  }
});
