# Paseo Auto router

[![CI](https://github.com/livebruce/paseo-auto-router/actions/workflows/ci.yml/badge.svg)](https://github.com/livebruce/paseo-auto-router/actions/workflows/ci.yml)

A Paseo plugin that adds an **Auto** provider. Auto picks a provider for each new chat from your routing rules, then keeps the chat on that delegate. See [plugin/OVERVIEW.md](plugin/OVERVIEW.md) for what users see.

Requires Paseo `0.19.0-beta.1` or later.

| Settings | Auto chat after `/reroute` |
| --- | --- |
| ![Routing settings](docs/screenshots/settings.png) | ![Auto chat](docs/screenshots/auto-chat.png) |

## Layout

| Path | What it is |
| --- | --- |
| `plugin/` | The installable plugin. `index.server.ts` registers the provider, settings and the open hook; `index.client.tsx` registers the settings screen. |
| `plugin/server/auto-provider.ts` | The Auto provider: sessions, routing, delegate lifecycle, Stop, permissions. |
| `plugin/server/relay.ts` | Turns the delegate's stream (text deltas, tool states) into complete timeline snapshots. |
| `plugin/server/routing.ts`, `handoff.ts` | Pure routing and handoff logic, unit tested. |
| `plugin/shared/settings.ts` | The routing settings schema shared by server and client. |
| `test/fixture-providers/` | A separate test-only plugin with deterministic providers. Never install it for real use. |
| `test/e2e/` | End-to-end tests against a scratch daemon. |

## Install

```sh
paseo plugin install /absolute/path/to/paseo-auto-router/plugin
# or, from a Git remote:
paseo plugin install git:livebruce/paseo-auto-router:plugin
```

Auto works right away: until you set any route, it sends each new chat to the first ready provider on the host and says so in the chat. To choose routes, open **Settings → Plugins → Auto router** and set a default target, such as `codex` or `claude/sonnet`. A target without a model uses that provider's default model.

## Configure

| Setting | Meaning |
| --- | --- |
| Default target | Used when no rule matches. With no rules, default or fallbacks, Auto uses the first ready provider. |
| Rules | Name, case-insensitive regular expression, target. Every matching rule is tried in order before the default. |
| Fallbacks | Tried in order when earlier targets cannot start. |
| Text-only targets | Skipped for a first message with images. A chat already on one of them refuses images and suggests `/reroute`. |
| Handoff size | Characters of history a replacement delegate receives. |

## How it behaves

- **Sticky delegate.** The first message creates a delegate agent (a child of the Auto chat, in the same workspace). Later messages go to it. The binding lives in Auto's provider persistence, so it survives daemon restarts.
- **Fallback only before sending.** Candidates that are missing, disabled or unavailable are skipped, and a creation failure moves on to the next one. After `send`, a failure is reported and nothing is retried elsewhere.
- **Relayed output.** Assistant text, reasoning, tool calls, todos, errors and notifications from the delegate appear in the Auto chat. Its permission requests appear on Auto and the answer goes back to the delegate.
- **`/reroute [provider/model] [instructions]`.** Starts a new delegate with a `<chat-history-summary>` text attachment. Without a target, Auto applies the rules to the instructions and avoids the current target when another one exists.
- **Lost delegate.** If the delegate was archived or deleted, the next message starts a new one with a handoff summary.
- **Archive.** Archiving the Auto chat archives its delegates (Paseo archives child agents).

## Limits

- **Stop** uses `reload()` on the delegate, because the SDK has no interrupt. That closes and reopens the delegate's provider session.
- **Reload agent** on the Auto chat logs a "diverged" provider-history warning. Paseo owns Auto's history, so Auto replays nothing. The chat is unchanged.
- Auto learns its own agent ID from an `agent.open.before` hook, because provider connections receive neither the Paseo API nor the agent ID.
- Route notes and reasoning appear inside the timeline's collapsed tool group.

## Test

```sh
cd plugin && npm install && npm run typecheck && npm test

# End-to-end tests need an npm prefix with the Paseo CLI (and playwright-core for the UI test).
prefix=$(mktemp -d)
npm install --prefix "$prefix" @getpaseo/cli@0.19.0-beta.1 playwright-core@1.56.1
node test/e2e/cli.test.mjs "$prefix"     # 15 scenarios, fixture providers, no credentials
node test/e2e/ui.test.mjs "$prefix"      # 6 scenarios in the bundled web UI, needs Google Chrome
node test/e2e/live.mjs "$prefix"         # Claude Code and Codex, incl. a real permission prompt; uses your logins and usage
node test/e2e/cli.test.mjs "$prefix" --serve-ui   # starts the scratch daemon for manual testing
```

Each run uses a new scratch directory and stops its own daemon. The UI test saves screenshots there.

CI runs the typecheck, unit tests, and the CLI and UI suites on every push and pull request. The live test stays manual because it needs logins.

## License

Apache License 2.0. See [LICENSE](LICENSE).
