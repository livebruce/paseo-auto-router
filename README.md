# Paseo Auto router

[![CI](https://github.com/livebruce/paseo-auto-router/actions/workflows/ci.yml/badge.svg)](https://github.com/livebruce/paseo-auto-router/actions/workflows/ci.yml)

A Paseo plugin that adds an **Auto** provider. Auto sorts each new chat into a tier (Simple, Medium, Complex, or your own) by its first message, starts that tier's model, and keeps the chat on that delegate. See [plugin/OVERVIEW.md](plugin/OVERVIEW.md) for what users see.

Requires Paseo `0.19.0-beta.1` or later.

| A tier's models | Try it, with a model skipped for usage | Auto chat after `/reroute` |
| --- | --- | --- |
| ![A tier with a main model and a fallback](docs/screenshots/settings.png) | ![Try it preview](docs/screenshots/settings-preview.png) | ![Auto chat](docs/screenshots/auto-chat.png) |

## Layout

| Path | What it is |
| --- | --- |
| `plugin/` | The installable plugin. `index.server.ts` registers the provider, settings and the open hook; `index.client.tsx` registers the settings screen. |
| `plugin/server/auto-provider.ts` | The Auto provider: sessions, routing, delegate lifecycle, Stop, permissions. |
| `plugin/server/relay.ts` | Turns the delegate's stream (text deltas, tool states) into complete timeline snapshots. |
| `plugin/server/handoff.ts` | Builds the handoff summary for a replacement delegate. |
| `plugin/shared/settings.ts` | The settings schema (v2, tiers) and the migration from v0.1 rules. |
| `plugin/shared/routing.ts`, `catalog.ts` | Tier matching, fallback order, image and quota checks, and provider, model and usage helpers. The server routes with them and the settings screen's **Try it** preview uses the same code. Unit tested. |
| `plugin/client/routing-settings.tsx` | The settings screen. |
| `test/fixture-providers/` | A separate test-only plugin with deterministic providers. Never install it for real use. |
| `test/e2e/` | End-to-end tests against a scratch daemon. |

## Install

```sh
paseo plugin install /absolute/path/to/paseo-auto-router/plugin
# or, from a Git remote:
paseo plugin install git:livebruce/paseo-auto-router:plugin
```

Auto works right away. Opening **Settings → Plugins → Auto router** for the first time puts the first ready provider on the Medium tier, so every chat goes there until you add models to Simple and Complex. Until any tier has a model, Auto sends each new chat to the first ready provider and says so in the chat.

## Configure

Settings save as you change them. Dropdowns, switches and reordering save at once. Text fields save after you stop typing for a moment, because the SDK's text input has no blur event.

| Setting | Meaning |
| --- | --- |
| Tiers | Up to 5, checked in the order shown. A tier matches when one of its keywords appears in the first message as a whole word or phrase, in any case. An optional regular expression (under **Pattern**) is checked after the keywords. The first match wins. |
| Chats that match no keywords go to | The default tier. It catches everything else, so it has no keywords. |
| Models in a tier | Up to 5. The first is the main model, the rest are fallbacks tried in order. Each has a **Provider** and **Model** dropdown, and **Thinking** when the model has thinking levels. Models come from the ones you ticked in Settings → Providers, or every current model when you ticked none. |
| Can read images | When off, the model is skipped for messages with images. If no model in the tier can read images, the message fails before anything is sent, with guidance. |
| Use this model | Turn a model off without removing it. A tier with no model turned on sends its chats to the default tier. |
| Skip a model when its usage is above | The usage limit, 90% by default, with an optional per-model override. Auto reads the usage windows Paseo shows in Settings → Usage and skips a model whose provider is over the limit while another model in the tier has room. When every model is over, Auto uses the one with the most headroom and says so. Unknown usage never blocks a model. Balances are not counted. |
| Try it | Type a message to see which tier, model and fallbacks Auto would use, with current provider status and usage. |
| Advanced | Handoff size (characters of history a replacement delegate receives) and **Reset to defaults**, which asks for confirmation. |

Settings from v0.1 migrate on first read. Each rule becomes a tier with the rule's regular expression, trying the rule's target, then the old default, then the old fallbacks. The old default and fallbacks become the default tier, and text-only targets have **Can read images** turned off.

## How it behaves

- **Sticky delegate.** The first message picks the tier and creates a delegate agent (a child of the Auto chat, in the same workspace). Later messages go to it, and the tier never changes on its own. The binding lives in Auto's provider persistence, so it survives daemon restarts.
- **Fallback only before sending, within the tier.** Models that are missing, disabled, unavailable, over their usage limit, or unable to read an attached image are skipped, and a creation failure moves on to the next model in the same tier. After `send`, a failure is reported and nothing is retried elsewhere.
- **Route note.** Each new delegate is announced in the chat, for example `Auto → Complex · claude/opus (thinking: High) · matched “review”. Skipped codex/gpt-5.5 (5-hour usage at 93%).`
- **Usage on a running chat.** A chat whose model goes over its limit stays on it. Auto warns once per usage window and suggests `/reroute`.
- **Relayed output.** Assistant text, reasoning, tool calls, todos, errors and notifications from the delegate appear in the Auto chat. Its permission requests appear on Auto and the answer goes back to the delegate.
- **`/reroute [tier | provider/model] [instructions]`.** Starts a new delegate with a `<chat-history-summary>` text attachment. With a tier name, Auto uses that tier. With a target, Auto uses exactly that. With neither, Auto moves to the next model in the chat's tier, then to the default tier.
- **Lost delegate.** If the delegate was archived or deleted, the next message starts a new one in the same tier with a handoff summary.
- **Archive.** Archiving the Auto chat archives its delegates (Paseo archives child agents).

Auto does not classify prompts with a model, weigh providers against each other, escalate a chat between tiers, or retry a sent message. Routing is keyword-based and predictable.

## Limits

- **Stop** uses `reload()` on the delegate, because the SDK has no interrupt. That closes and reopens the delegate's provider session.
- **Reload agent** on the Auto chat logs a "diverged" provider-history warning. Paseo owns Auto's history, so Auto replays nothing. The chat is unchanged.
- Auto learns its own agent ID from an `agent.open.before` hook, because provider connections receive neither the Paseo API nor the agent ID.
- Route notes and reasoning appear inside the timeline's collapsed tool group.
- Usage comes from Paseo's usage sources, which are keyed by source ID. Auto matches a source to the provider with the same ID (for example the `codex` source to the `codex` provider). A provider with no matching source shows "usage unknown".

## Test

```sh
cd plugin && npm install && npm run typecheck && npm test

# End-to-end tests need an npm prefix with the Paseo CLI (and playwright-core for the UI test).
prefix=$(mktemp -d)
npm install --prefix "$prefix" @getpaseo/cli@0.19.0-beta.1 playwright-core@1.56.1
node test/e2e/cli.test.mjs "$prefix"     # 19 scenarios, fixture providers, no credentials
node test/e2e/ui.test.mjs "$prefix"      # 8 scenarios in the bundled web UI, needs Google Chrome
node test/e2e/live.mjs "$prefix"         # Claude Code and Codex, incl. a real permission prompt; uses your logins and usage
node test/e2e/installed.mjs "$prefix"    # 8 scenarios on your running daemon with the plugin installed; real usage
node test/e2e/cli.test.mjs "$prefix" --serve-ui   # starts the scratch daemon for manual testing
```

Each run uses a new scratch directory and stops its own daemon. The UI test saves screenshots there.

CI runs the typecheck, unit tests, and the CLI and UI suites on every push and pull request. The live test stays manual because it needs logins.

## License

Apache License 2.0. See [LICENSE](LICENSE).
