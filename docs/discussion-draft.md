# Discussion draft: routing chats to providers, and two plugin extension points

*Draft for GitHub Discussions. Fill in the examples from users before posting.*

## The workflow

I want one model choice, **Auto**, that sends a chat to the provider best suited to it, then stays there. Planning and review chats go to one provider, implementation to another, and anything with images skips text-only models. When a chat should move, `/reroute` hands it to another provider with a summary, like the native provider switch does.

## How I do it today

The [Auto router plugin](https://github.com/livebruce/paseo-auto-router) does this with the public plugin SDK on 0.19.0-beta.1. It registers a provider that creates a child agent per chat and relays its stream, permissions and Stop. End-to-end tests cover fixture providers, the web UI, and a live Claude Code → Codex reroute.

## Where Paseo gets in the way

1. **A provider connection cannot reach the Paseo API or its own agent ID.** `ProviderConnectRequest` carries `launch`, `clientInfo`, `versions` and `capabilities`. The plugin captures `context.paseo` from an `agent.open.before` hook into a module variable and passes the agent ID through launch `env`. Passing `paseo` to `connect()` and `agentId` to `session.open` would remove both workarounds.
2. **The SDK cannot interrupt an agent's turn.** `PaseoAgentHandle` has `reload()`, but no `interrupt()`. Stopping a delegate therefore closes and reopens its provider session. Paseo's MCP server already offers `cancel_agent`, so the daemon can do it.

Both are small, reusable capabilities. Orchestrators, review bots and any plugin that drives another agent would use them.
