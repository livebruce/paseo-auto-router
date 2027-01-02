# Paseo Auto router

[![CI](https://github.com/livebruce/paseo-auto-router/actions/workflows/ci.yml/badge.svg)](https://github.com/livebruce/paseo-auto-router/actions/workflows/ci.yml)

[Paseo Plugin Directory](https://paseo.sh/plugins/livebruce/auto-router) · English · [简体中文](README.zh-CN.md)

**Make your Claude, Codex, and Antigravity quotas last longer.** A Paseo plugin that adds an **Auto** provider. Auto sorts each new chat into a tier (Simple, Medium, Complex, or your own) by its first message, with keywords or an optional fast classifier model, starts that tier's model, and keeps the chat on that delegate. It works right away with suggested models from your existing logins, runs keyword matching locally on the daemon with no network requests of its own, spreads new chats over every provider's quota, and can have another maker's model build a plan or review the work. See [plugin/OVERVIEW.md](plugin/OVERVIEW.md) for what users see.

| First message or event | Without Auto | With Auto |
| --- | --- | --- |
| "Fix the typo in README.md" | Uses your flagship model quota | Simple tier (fast model), leaving flagship quota untouched |
| "Add unit tests for parseArgs" | Manual model switch per chat | Medium tier, balancing across providers with room |
| "Review src/sync.js for offline race conditions" | Same model as small edits | Complex tier (Opus or GPT flagship) with high thinking |
| Quota exhausted or 529 overload | Turn stops until you move context yourself | Offers or switches to another model in the tier with chat context |

Requires Paseo 0.19 or later (`>=0.19.0`), including 0.19.0-beta.1, since Paseo compares a prerelease by its release number. The range has no upper bound. A weekly CI job runs the CLI end-to-end suite on Paseo's latest and nightly releases, so a Paseo change that breaks Auto shows up there first.

![Auto router: make your quotas last longer](plugin/media/01-hero.png)

[Watch the 80-second demo](plugin/media/demo.mp4): a typo goes to Haiku, a review to Opus, `/reroute` moves a chat to Codex, and the classifier sorts a message with no keywords.

| | |
| --- | --- |
| ![The classifier picks a tier](plugin/media/02-classifier.png) | ![An approval in the Auto chat](plugin/media/03-approvals.png) |
| ![/reroute moves a chat to Codex](plugin/media/04-reroute.png) | ![The tiers in settings](plugin/media/05-tiers.png) |
| ![Try a message before you send it](plugin/media/06-try-it.png) | ![See the quota you saved in Activity](plugin/media/07-activity.png) |

The media come from a scratch daemon with real Claude Code and Codex logins and a small sample project, in the dark theme (the Activity screenshot uses sample local routing-log entries).

## Layout

| Path | What it is |
| --- | --- |
| `plugin/` | The installable plugin. `index.server.ts` registers the provider, settings and the open hook; `index.client.tsx` registers the settings screen. |
| `plugin/server/auto-provider.ts` | The Auto provider: sessions, routing, delegate lifecycle, Stop, permissions, and the watchdog for a running turn. |
| `plugin/server/convert.ts` | Pure conversions between Auto's provider protocol and its delegates: content, usage, metrics, permissions, controls. |
| `plugin/server/readings.ts` | Cached readings of the host's providers and usage. |
| `plugin/server/pattern.ts` | Runs tier patterns with a 50 ms time limit, so a slow one cannot stall the daemon. |
| `plugin/server/classifier.ts` | The optional classifier: its prompt, answer parsing, and its one-question helpers. |
| `plugin/shared/subagents.ts` | The subagent instruction for Claude Code, Codex and Muse delegates. |
| `plugin/shared/rpc.ts` | The settings screen's RPCs: **Ask** tries the classifier, `routing.match` checks tier patterns on the daemon for **Try it**, and `activity.read` and `activity.clear` serve **Activity**. |
| `plugin/server/relay.ts` | Turns the delegate's stream (text deltas, tool states) into complete timeline snapshots. |
| `plugin/server/pickup.ts` | After a plugin reload: which chats to open again, and what their models did meanwhile. |
| `plugin/server/unfinished.ts` | The state of chats whose turn is not over, for when Paseo stops before it saved that. |
| `plugin/server/spent.ts` | Quotas that refused a message lately, which chats and the classifier avoid. |
| `plugin/server/handoff.ts` | Builds the handoff summary for a replacement delegate. |
| `plugin/server/route-log.ts` | The local [routing log](#routing-log): decisions, turn ends and timings, never message text. |
| `plugin/shared/activity.ts` | Counts the routing log for the **Activity** tab, including what is a correction. |
| `plugin/server/sdk.ts` | What Paseo 0.23 added: cancelling a turn, changing a session's model, and renaming and deleting an agent, with the fallbacks for older hosts. |
| `plugin/server/ledger.ts` | Which quotas recent chats went to, for tiers that balance quotas. |
| `plugin/server/changes.ts` | What changed in a workspace, read with Git into a private store outside the repository, and the copy a reviewer reads. |
| `plugin/server/review.ts` | Reviews: the prompt, the reviewer's hidden workspace and time limit, and reading its findings. |
| `plugin/shared/makers.ts` | Who made a model, whichever provider offers it. |
| `plugin/shared/settings.ts` | The settings schema (v4, tiers) and the migrations from earlier ones. |
| `plugin/shared/routing.ts`, `catalog.ts` | Tier matching, fallback order, image and quota checks, and provider, model and usage helpers. The server routes with them and the settings screen's **Try it** preview uses the same code. Unit tested. |
| `plugin/client/` | The settings screen: `routing-settings.tsx` holds the editor and tabs; `activity-tab.tsx`, `tier-tab.tsx`, `model-picker.tsx`, `classifier-section.tsx` and `preview.tsx` hold its parts. |
| `test/fixture-providers/` | A separate test-only plugin with deterministic providers. Never install it for real use. |
| `test/e2e/` | End-to-end tests against a scratch daemon. |

## Install

```sh
paseo plugin add livebruce/auto-router
# or the latest npm release, without Paseo's review:
paseo plugin add paseo-auto-router
# or the newest commit, from GitHub:
paseo plugin add git:livebruce/paseo-auto-router:plugin
# or a local checkout:
paseo plugin add /absolute/path/to/paseo-auto-router/plugin
```

The first installs from the [Paseo registry](https://paseo.sh/plugins/livebruce/auto-router), which reviews each version. `paseo plugin update auto-router` then moves only to a version the registry has approved, so a new release here can take a while to reach it.

The npm package is the early channel: it gets each release as soon as it is published, and Paseo has not reviewed what you install from it. `paseo plugin update auto-router` moves it to the latest version. To change between the registry and npm you have to remove the plugin first, which deletes its settings.

To release, update the version in `plugin/package.json` and `plugin/package-lock.json`, merge that into `main`, then push a matching tag such as `v1.7.2`. The [publish workflow](.github/workflows/publish.yml) runs CI and publishes to npm through [trusted publishing](https://docs.npmjs.com/trusted-publishers/), with no stored token. The `livebruce/auto-router` listing stays on Git, so then [submit](https://github.com/getpaseo/plugins/issues/new?template=submit-plugin.yml) `https://github.com/livebruce/paseo-auto-router/tree/<commit>/plugin` for the tagged commit; registry users get it once that is approved. Do not switch the listing to npm: installs made from Git cannot update across the change. [Paseo publishing guide](https://paseo.sh/docs/plugins/publishing)

Auto works right away: until your default tier has a model, each tier without one uses a suggested one, a fast, medium or strong model by the model's name, from your providers in the order Paseo lists them, so a chat goes to the first that can start. The chat says that the model was suggested. Once the default tier has a model, chats of a tier without one go there. Opening **Settings → Plugins → Auto router** changes nothing on its own; it offers **Use suggested models**, which saves every available provider's model on each tier.

## Quick start

1. Install the plugin and pick **Auto** in the model picker. Chats already work.
2. In **Settings → Plugins → Auto router**, press **Use suggested models**, or open a tier and **Add models**. Put a fast model on Simple and your strongest on Complex.
3. Type a message in **Try it** to see where it would go and why.
4. In a chat, the first line of each new delegate says where it went. `/reroute` moves a chat.
5. With several providers, let tiers [balance their quotas](#balancing-quotas). New setups do. A tier set to **First that can start** stays that way until you press **Balance quotas** on Overview or change its **Choose a model**.

The rest of this page is reference.

## Configure

The settings screen has an **Overview** tab and one tab per tier, plus **＋** to add a tier. Overview groups the settings as **Tiers**, **Choosing a tier**, **Quota and outages**, **Plan and review**, **Try it** and a folded **Advanced**. A tier's tab shows a warning dot when none of its models can start or every one is over its usage limit. The screen opens on Overview each time; the SDK gives settings screens no URL to remember a tab in, and the tier tabs follow your tiers, so the bar is drawn by the plugin rather than the host.

Settings save as you change them. Dropdowns, switches, ticks and reordering save at once. Text fields save after you stop typing for a moment, because the SDK's text input has no blur event. A field with a mistake in it is not saved and keeps its last right value, while every other change is; the line at the top names the field and its tier, and stays in view in the web and desktop apps. A save that fails says so, and Auto tries again every 10 seconds until it works. **Remove tier** and **Reset to defaults** take a second press, at least 0.8 seconds after the first, so a double-click deletes nothing.

| Setting | Meaning |
| --- | --- |
| Tiers | Up to 5, checked top to bottom on Overview (left to right in the tabs); reorder with ↑/↓ there. A tier matches when one of its keywords appears in the first message as a whole word or phrase, in any case. Chinese, Japanese, Korean and Thai keywords match anywhere in a sentence, since those words are not set apart by spaces. An optional regular expression (under the tier's **Advanced**) is checked after the keywords. Both read the typed text only: fenced code blocks and `inline code` are ignored, so a pasted log does not pick the tier. The first match wins, unless you picked a classifier model: then it decides when several tiers match. A pattern runs on the daemon with a 50 ms limit per message; one that takes longer counts as no match, and the route note says so. |
| Chats that match no keywords go to | The default tier. It catches everything else, so it has no keywords. |
| Models in a tier | Up to 10. **Add models** opens a checklist grouped by provider: each provider's default model, then the models you ticked in Settings → Providers (or every current model when you ticked none). Tick several at once; new ones go to the end, unticking removes. Unavailable providers are greyed out with the reason; disabled ones are hidden unless the tier already uses them. Each model is one row: its position, name, provider and thinking level, its usage, an on/off switch, **Edit** and ↑/↓. **Edit** shows its Model, **Thinking** (when the model has levels), Can read images, usage limit and **Remove**. In a narrow window or on a phone, ↑/↓ are under **Edit** too. |
| Choose a model | **Balance quotas** (default for new setups): a new chat goes to the quota with the most left per day until it resets. See [Balancing quotas](#balancing-quotas). **First that can start**: it goes to the tier's first model that can start. Either way the rest are fallbacks. |
| Can read images | When off, the model is skipped for messages with images. If no model in the tier can read images, the message fails before anything is sent, with guidance. |
| Use this model | Turn a model off without removing it. A tier with no model turned on sends its chats to the default tier. |
| Skip a model when its usage is above | The usage limit, 90% by default, with an optional per-model override. Auto reads the usage windows Paseo shows in Settings → Usage and skips a model whose quota is over the limit while another model in the tier has room. For Antigravity, Gemini and Claude/GPT models use separate quota windows. When every model is over, Auto uses the one with the most room and says so. Unknown usage never blocks a model. Balances are not counted. Auto asks Paseo for usage at most every five minutes, or a minute after a quota ran out or when it has no reading, because some providers refuse logins that ask often. |
| Classifier model | **None (keywords only)**, the default, or a provider's model, with your first fast one (Haiku, a mini, Flash or Fast) listed first as suggested. Providers without a Plan mode are left out, because the classifier runs in it. With a model, a first message that matches no keywords, or those of several tiers, is sorted into a tier by it. Keywords of a single tier still decide at once. See [Classifier](#classifier). |
| Description | Shown on a tier's tab when a classifier model is picked. One or two lines, up to 300 characters, telling the classifier what belongs in the tier. Simple, Medium and Complex have defaults. |
| Level of work | Under a tier's **Advanced** while **Route subagents by task** is on; open already when the tier's name does not say. Which subagent work the tier's Codex and Muse models are offered for: from the tier's name (the default), Simple, Medium or Complex. |
| When a model runs out or is overloaded | **Off**, **Ask first** (the default) or **Switch automatically**. See [Recovery](#recovery). |
| Try it | On Overview. Type a message to see which tier, model and fallbacks Auto would use, and why, with current provider status and usage. Keywords are checked in the app; when a pattern could decide, the daemon checks it, since only the daemon runs patterns. When no keywords match and a classifier model is picked, **Ask** sends the message to the classifier on a helper of its own, which never disturbs the one waiting for real chats, and shows its answer and time. |
| Advanced | **Route subagents by task** (on by default; see [Subagents](#subagents)), handoff size (characters of history a replacement delegate receives) and **Reset to defaults**, which asks for confirmation. |

Older settings migrate on first read. A tier set to **Most usage headroom** before 1.6 becomes **Balance quotas**. v0.2 tiers get **Choose a model: First that can start**, so they route exactly as before. From v0.1, each rule becomes a tier with the rule's regular expression, trying the rule's target, then the old default, then the old fallbacks. The old default and fallbacks become the default tier, and text-only targets have **Can read images** turned off. From 1.7 or earlier, the three quota and outage settings become one: **Switch automatically** if resuming after quota or switching on overload was automatic, **Off** if all three were off, and **Ask first** otherwise.

## How it behaves

- **Sticky delegate.** The first message picks the tier and creates a delegate agent (a child of the Auto chat, in the same workspace). Later messages go to it. The model and tier change only through `/reroute` through [recovery](#recovery), or through the options under [Existing chats](#existing-chats), which are off by default. The binding lives in Auto's provider persistence, so it survives daemon restarts.
- **Fallback only before sending, within the tier.** Models that are missing, disabled, unavailable, over their usage limit, or unable to read an attached image are skipped, and a creation failure moves on to the next model in the same tier. After `send`, a failure is reported and nothing is retried elsewhere, except through [recovery](#recovery).
- **Route note.** Each new delegate is announced in the chat, for example `Auto → Complex · claude/opus (thinking: High) · matched “review”. Skipped codex/gpt-5.5 (5-hour usage at 93%).`
- **Composer controls.** An Auto chat has its own Thinking, Permissions and Speed controls, set before the first message or at any time after. Auto translates them for whichever provider the chat runs on, and `/reroute` and a replacement delegate keep them.
  - **Thinking:** Auto (the default) uses the tier entry's thinking, or Medium when the entry has none. Low, Medium, High or Max overrides the entry. A level the model lacks becomes the nearest lower one, and the route note says so: `(thinking: High, Max not offered)`. On a Claude or Codex chat with Paseo 0.23 or later, a change applies to the running session from your next message, and the conversation stays. Elsewhere a change mid-chat restarts the same model with your next message, with a handoff summary. That note is a warning, because the new chat gets a summary, not the full history; switch back before sending to keep the current one.
  - **Permissions:** Ask (the default), Accept edits, Auto-review, Full access and Plan. A mode the provider lacks falls back to the next safer one, with a note. A change reaches the running model with your next message. Route notes name the provider's own mode, for example `Plan, which codex runs as “Default” with Plan mode on`.

    | Auto | Claude Code | Codex | OpenCode |
    | --- | --- | --- | --- |
    | Ask | Always Ask | Default Permissions | Build |
    | Accept edits | Accept File Edits | Default Permissions (fallback) | Build (fallback) |
    | Auto-review | Auto mode | Auto-review | Build (fallback) |
    | Full access | Bypass | Full Access | Build + Auto-accept |
    | Plan | Plan Mode | Default Permissions + Plan | Plan |

    Auto picks the column from the mode IDs a provider reports, so a provider that names its modes like one of these gets the same table. Any other provider keeps its default mode for Ask and gets Plan only if it has a mode called `plan`. If that default never asks, as on Oh My Pi, Ask uses the provider's strictest mode that can still work, and Full access uses the default; a provider with nothing but modes that never ask does not start under Ask. Pi has no permission modes at all, so the note says that it may not ask before it acts.
  - **Speed:** Normal (the default), Flex or Fast. Only Codex has a speed setting, and the change applies at once; other providers ignore it, and the chat says so.
  - **Chats from before v0.4** show the closest values to what their model runs with, and nothing changes until you pick one.
- **Usage on a running chat.** A chat whose model goes over its limit stays on it by default. Auto warns once per usage window and suggests `/reroute`; unless [recovery](#recovery) is Off, it offers another model instead when one has room. The warning says when the limit resets. If that is within the hour and the model is under 97%, the chat stays without a question, since a move would cost it its context. A chat whose provider was disabled keeps its running delegate and warns once.
- **Tier suggestions.** When a later message matches a different tier's keywords, Auto suggests `/reroute <tier>` once per tier. The chat does not move on its own.
- **Steering and commands.** A message sent while the delegate works joins its running turn. Where a provider takes none mid-turn, Paseo replaces the turn, and the Auto chat follows the new one. Once a chat has a model, that model's own slash commands are listed beside `/reroute` and run on it.
- **Work a model begins by itself.** Claude Code, for example, reports back when a command it left in the background ends. The Auto chat shows that as a turn of its own, with its approvals and Stop. If the chat was closed meanwhile, it shows what it missed when you open it.
- **Messages no model got.** When no model could take a message, for example because none reads its image, the next model to start gets it too, and the route note says so. Its images go along as long as Auto was not reloaded in between; if they are gone, the chat says so.
- **Turn details.** Each finished turn shows the model and tier it ran on, the delegate's own metrics, and its token usage.
- **Relayed output.** Assistant text, reasoning, tool calls, todos, errors and notifications from the delegate appear in the Auto chat. Its permission requests appear on Auto and the answer goes back to the delegate.
- **Moves inside a provider keep the conversation.** On Paseo 0.23 or later, a move from one Claude model to another, or one Codex model to another, changes the model of the chat's own session, so the new model has everything, tool output included. This covers `/reroute`, a harder-tier or new-task switch, and a switch for quota. The route note says `It has this chat's whole conversation` or `It has a summary of this chat`. A summary is still used when the conversation would fill over 85% of the new model's context window (where both sizes are known), when it holds images the new model is set not to read, when the session is busy, and when the provider refuses the change; the old settings are then put back first. `/reroute` to the model the chat already runs on, at the same thinking level, starts it afresh with a summary. After a change of model, the provider reads much of the conversation again without its cache, so the first message on a long chat costs more.
- **Plans.** A plan's approval stays open in the Auto chat until you answer it, also for Codex, which ends its turn before it asks and builds in a new one. A message sent instead withdraws the plan.
- **`/reroute [tier | provider/model] [instructions]`.** Moves the chat to another model: in its own session where that is possible (see above), else in a new delegate with a `<chat-history-summary>` text attachment. With a tier name, Auto uses that tier. With a target, Auto uses exactly that. With neither, Auto moves to the next model in the chat's tier (in a tier that balances quotas, the one balancing picks other than the current), then to the default tier. A lone word that names no tier or provider is read as instructions, with a note listing the tier names. Once the new delegate has the message, the old one is archived; its chat stays readable under archived agents.
- **Handoff summary.** Auto reads back through the chat until the summary is full (up to 2,000 rows), not a fixed number of rows. When not everything fits, your own messages are kept first, then replies, then tool calls, newest first.
- **Going back to a model.** When a chat moves back to a model it ran on in the last 24 hours, at the same thinking level, Auto reopens that archived session. The model still has its own history and gets a summary of only what happened since. The session takes the chat's current permissions. If it cannot be reopened, a new one starts with a full summary. A chat remembers its last five sessions.
- **The chat's own setup.** The system prompt and MCP servers a chat was created with on Auto go to each new delegate. If Paseo cannot give a provider those servers, the delegate starts without both and the route note says so. A chat switched to Auto later passes on neither.
- **Loading providers.** Right after Paseo starts, a new delegate waits for its provider to load, for up to 30 s, or 10 s for an Ask chat. After that, Full access and Plan skip the model, and other modes start it with its own defaults.
- **Lost delegate.** If the delegate was archived or deleted, the next message starts a new one in the same tier with a handoff summary, or in the default tier if the chat's tier was removed. Summaries keep the chat's first request and what each tool acted on. Auto replaces a delegate only when Paseo reports it gone; any other error reading it is shown, and nothing new is started.
- **Watchdog.** While a turn runs and the delegate has sent nothing for 20 s, Auto checks on it. A delegate deleted or archived mid-turn ends the turn with a failure that says so, and the next message starts a new one. A delegate found idle twice in a row means Auto missed the end of the turn: the turn ends with a note, and the delegate chat has its full output. A long tool call or a pending approval counts as working.
- **Plugin reload.** A model works on while the plugin reloads. Within a few seconds the chat opens again and follows it: a turn of its own shows what was missed and goes on to the end, with Stop, approvals and recovery. Before Paseo 0.23, this waits until any agent opens. A message sent in the meantime joins the running work; a slash command has to wait for it. A question of Auto's own, such as a recovery card, is asked again. A running review ends, and the chat says so. Paseo's line "Provider connection closed" stays in the chat.
- **Restart of Paseo.** This ends the models' sessions too. The chat's next message goes on with the same model, after a note that the last work may be unfinished.
- **Stop while starting.** Stopping a turn while its model is still starting leaves the chat where it was; the half-started delegate is archived. An existing delegate whose session is still opening, as after a daemon restart, is stopped as soon as it takes the message; your next message waits for that. Routing and control changes in one chat run one at a time.
- **Archive.** Archiving the Auto chat archives its delegates (Paseo archives child agents).

Auto keeps the selected model by default. [Recovery](#recovery) and the options under [Existing chats](#existing-chats) let it offer or make a change. A message that was already sent is continued on another model at most once.

## Existing chats

These options are all off by default; [recovery](#recovery) asks by default. A switch keeps the whole conversation between two Claude or two Codex models on Paseo 0.23 or later, and otherwise sends a history summary ([details](#how-it-behaves)).

**Move to a harder tier when a message needs it** (Off, Ask first, or Switch automatically) lets the classifier check each longer message in a chat. Tiers are ranked top to bottom, so the tiers above the chat's own are the harder ones. The classifier is strict: it names a harder tier only when the request clearly needs it, and any doubt, error or timeout (4 s) keeps the model. It sees the previous request too, so it can tell what "go ahead with that" means. When no classifier helper is waiting, as after a quiet hour or a restart of Paseo, the message waits up to 8 s for one to start. For 10 minutes after a helper could not start, the check is skipped instead. After three answers in a row that changed nothing, the next five messages, or those of the next 30 minutes, are not checked, unless one matches a harder tier's keywords. A check that failed does not count. Messages under 40 characters or 6 words (about 20 Chinese or Japanese characters) skip the check unless they match a harder tier's keywords, and commands always do. With **Ask first**, a declined tier is not suggested again for that chat. It needs a classifier model; `/reroute <tier>` always works.

**After planning** (Off, Ask on the plan, or Switch automatically) builds an approved plan on a model from a **Build tier**, such as a cheaper one. With **Builder: Same provider**, the default, empty tiers and models of other providers do not count, because the plan's own session goes on with the new model. Auto uses the first model of the plan's provider in that tier that is turned on, under its usage limit, and able to read the chat's images. Settings show which model that is for Claude and for Codex. With **Ask on the plan**, the plan's card gets one more button, such as **Implement on Sonnet**; the provider's own **Implement** keeps the model. If no model qualifies, the card is unchanged. If the change fails, the model that planned builds, and the chat says so. The chat stays on the build model afterwards; `/reroute` moves it. Needs Paseo 0.23 or later.

With **Builder: Different maker**, a model from the build tier by another maker than the planner's builds instead. The maker is the company behind a model, not the provider: Claude on Antigravity is still Anthropic. It starts a new session with your request, the approved plan and a summary of the chat, but not what the planner read. A chat in Plan mode builds with edits accepted, as Claude does after an approval. If no other maker's model can start, the plan's own provider builds, and the chat says so. This works from Paseo 0.19.

The same setting lets Auto offer an **easier tier** at a good moment: when the chat was idle for an hour, so the provider must read the conversation again anyway, or when its model has just summed the conversation up. The classifier then gets one question for both directions. Auto always asks before moving down, also with **Switch automatically**, and only when the easier tier has a model of the same provider that can take the whole conversation (Claude or Codex, Paseo 0.23 or later). It offers nothing for messages under 4 words, or in a chat you moved yourself with `/reroute <tier>` or to a model by name, and a tier you decline is not offered again in that chat. After an hour's break the message can wait up to 8 s for the classifier to start.

**Check for a new task after inactivity** uses your classifier model after the selected interval. It compares the new message with short excerpts of the current task and the previous request. It offers a different model only when the classifier identifies a clearly new task and that tier's first candidate differs. Continuations, ambiguous requests and classifier failures stay on the current model. A chat saved before this feature records its first activity on its next turn.

**Thinking first.** On Paseo 0.23 or later, a Claude or Codex chat whose Thinking control is on Auto first thinks harder instead of changing model: when the classifier names the next tier up, Auto raises thinking one level on the same session, up to High, and the chat keeps its whole conversation. It moves to the harder tier only when a later message still needs more, when thinking is already at High, or straight away when the message needs two or more tiers more. A chat on the top tier is checked too, and can only get more thinking. Extra High and Max stay yours to choose, and a level you picked is never changed. The raised level stays until you change it, the chat moves to another model, or Auto recognises a new task. Before Paseo 0.23, and on other providers, a tier move works as described above. Thinking follows the same Off, Ask first or Switch automatically setting.

### Recovery

**When a model runs out or is overloaded** (Off, Ask first, or Switch automatically; Ask first by default) covers three cases:

- **Over the usage limit, before a follow-up.** Auto asks before sending if another model in the same tier has known room, unless the current model's limit resets within the hour: keep using the current model, switch, or cancel the message. On Paseo 0.23.4 or later, if no alternative has a known reading, it refreshes manual-only usage sources (such as Antigravity) once when their reading is missing or over 20 minutes old. It asks in Switch automatically too, since nothing has failed yet.
- **Quota ran out, after sending.** Auto takes one other model from the same tier with known, recent headroom, skipping models that share the exhausted quota. On Paseo 0.23.4 or later, it refreshes manual-only usage sources (such as Antigravity) once when their reading is missing or over 20 minutes old, even right after a turn-start usage read. Antigravity has two quotas, Gemini and Claude with GPT, and a model on the other one can take over if its own usage reading shows room. When the error does not say which one ran out, Auto goes by the reset time in it or a current reading that shows it used up; if neither tells, the limit may cover both, and no Antigravity model takes over. **Ask first** shows a card with **Continue on** that model or **Stop**; with no such model there is no card. The replacement receives the original request as context, its images and attachments, a chat summary, and an instruction to inspect the workspace before continuing. Temporary rate limits are handled normally.
- **Overload or server error**, below.

A limit of one model only, such as Claude's weekly Opus limit, counts for that model alone, so the same provider's other models can still take over.

With **Off**, chats stay on their model.

Whatever the setting, other chats skip a quota that just ran out while another model in the tier can start: until the reset named in the error, else for 10 minutes. It ends early when a turn on that quota completes, or when a usage reading taken at least 10 minutes later shows room. A restart or plugin reload forgets it.

### Outages

Recovery also handles a turn that failed after sending because the provider clearly reported an overload, no capacity or a server error, after its own retries: Claude's `overloaded` and 529 errors, Codex's `serverOverloaded` and 5xx statuses, and the same messages from other providers. Login problems, network loss on your machine, ordinary rate limits and unknown errors fail as before.

- **Ask first** shows a card: **Continue on** the next model, **Try** the same model **again** with the whole conversation, or **Stop**. Closing the card, or sending another message, counts as Stop.
- **Where the message goes:** the next model in the chat's tier, preferring another provider, and never another tier. It gets the original request as context, a chat summary, and an instruction to check what was already done. If no model qualifies, the card or the failure says why.
- **Once per message**, shared with quota recovery. If the second model fails too, the turn fails and names both. The chat then stays on the new model; `/reroute` takes it back.
- **The provider goes last for 10 minutes** for new chats and moves, unless it is the only one that can start, and returns to its place as soon as it completes a turn. A daemon restart forgets it. With Off, the provider keeps its place.

## Classifier

With a classifier model picked, the first message of a chat that matches no keywords, or those of several tiers, goes to the model you chose, which answers with one tier name. Keywords are checked first, and a message that matches a single tier goes there without the classifier. Follow-ups in existing chats are classified only when you turn on **Check for a new task after inactivity** or **Move to a harder tier when a message needs it**. The classifier skips `/reroute` and subagents.

- **What it sees:** the first 2,000 characters of the typed text, fenced as data, with each tier's name, description and keywords. The inactivity check also sends up to 2,000 characters each of the current task's first request and the previous request, and the harder-tier check up to 2,000 characters of the previous request. Images and attachments are not sent. The prompt tells the model to treat the request as data, and any answer other than a tier name is ignored.
- **How it runs:** as a hidden background agent on the daemon, in the provider's Plan mode at its lowest thinking level, so it cannot edit files. Each question gets a helper session of its own, deleted after its one answer (archived before Paseo 0.23), so no chat's message is ever in the context of another chat's question. A session's first answer takes several seconds even when the agent already exists, and a later one about a second. So one helper is started ahead of the next question and answers a fixed warm-up prompt (`Reply with only the word ready.`), which carries no text from any chat; the real question is then its second turn. It starts when you turn the classifier on, when the daemon reopens its agents, and after each question, and is replaced when you change the classifier. Paseo stops an agent's runtime after an hour without activity, so a helper that has waited 55 minutes is replaced when an Auto chat opens. If a new chat's question comes first, it gets the 15 s deadline. A helper that fails to start is tried again after 5 s, 30 s and 2 min. Try it uses its own helper, without a warm-up.
- **Fallback:** for a new chat, if it has no answer in 8 s (15 s when no warmed-up helper was waiting, since its first answer is slow), fails, or names no tier, the chat goes to the first tier that matched, or else the default tier. After two timeouts in a row, the checks in existing chats are skipped for five minutes. The route note always says who decided: `classified by claude/claude-haiku-5-5 in 0.8 s`, `… in 7.4 s while it started`, `matched “review”`, or `classifier … took longer than 8.0 s, so it used the default tier`.
- **When its quota runs out:** if the classifier's model is over your usage limit, or its provider refused a question in the last 10 minutes, the first model that can start in your easiest tier on another quota answers instead. It sees the same text, so a message can go to another provider in your tiers than the classifier's. With none to be had, your classifier is asked all the same.
- **Cost:** each classified message is two short requests on the classifier's provider, the question and the next helper's warm-up, which count against that provider's usage.

Measured with 1.0 on Paseo 0.19.0-beta.1 with Claude Haiku 5.5 (`test/e2e/classifier-live.mjs`, 2026-12-02): 0.8 to 0.9 s per message on a warmed-up helper, and 10.1 to 10.5 s for the first message on a freshly started daemon with no earlier chats, while its helper started.

## Balancing quotas

A tier set to **Balance quotas** picks a model for a new chat, a new task after a break, or a move off a full quota like this:

1. Models that cannot start, cannot read an attached image, or are over their usage limit are left out. This is where a nearly full 5-hour limit counts.
2. Models are grouped by quota. Models on one quota share one turn, in list order. Antigravity has two quotas: Gemini, and Claude with GPT.
3. The quota with the most left per day goes first: the percentage left on its longest limit, divided by the days until that limit resets, counting at least one day. Ties keep list order.
4. A chat Auto sent to a quota since its last usage reading, or in the minute before it, counts as 2% used (on Paseo 0.23 or later, from the time that provider's reading was taken), so chats started together spread out. The 2% is an estimate; the next reading replaces it.
5. A quota with unknown usage goes first when it had less than an equal share of the tier's chats in the last 7 days, and last otherwise. The chats come from the routing log, so **Clear** on Activity starts this count again. When a provider's usage cannot be read, for example because it limits requests, its last reading counts for up to a day; on Paseo 0.23 or later, Paseo's own last good reading is used.

6. A quota whose limit of a day or less, such as a 5-hour one, would be full within the hour goes behind those that last, unless it resets first. Auto learns how fast each fills while in use from the readings it takes anyway, over the last 7 days, and needs at least 10 minutes of use to tell. **Clear** on Activity starts this again too.

On Paseo 0.23.4 or later, Antigravity's usage is read only on request. When its last reading is over an hour old, a new chat or `/reroute` asks for a new one and waits up to 3 seconds for it, at most once an hour.

The chat's note gives the reason, such as `balanced: Weekly 29% used, resets in 3 days`. A reading counts until its limit resets; after that the quota counts as unused. Chats that are running are never moved to balance quotas. A move to a harder tier, or `/reroute <tier>`, in a Claude or Codex chat stays with that provider while it has room, because the conversation can then go along. Builds of a plan and subagents do not change either.

## Reviews by another maker

**Review after building** (Off, Ask first, or Review automatically) has a model check what an approved plan's build changed. `/cross-review [what to focus on]` asks for a review at any time, also with the setting off: of the chat's latest build, else of the uncommitted changes, else of what the branch adds to its base.

With the setting on, Auto also offers a review after a turn of 10 minutes or more in which the model edited 5 or more files of the workspace with its edit tools, when there was no plan to approve. It covers the uncommitted changes, or else what the branch adds to its base. Auto asks first even with **Review automatically**. **Skip** ends these offers in that chat.

A review card covers the named model, the request and the workspace snapshot taken for that offer. Later edits and messages stay out of the review. If the approved model is no longer eligible, Auto skips the review and explains why. Use `/cross-review` to request a new review.

- **Who reviews.** A model from the **Review tier**, by default the tier that planned. It never comes from the builder's maker, and one by a third maker goes before the planner's. Between equals, Auto balances quotas. A model whose maker Auto cannot tell never counts as different.
- **What it gets.** Your request, the approved plan, and the changes, up to 150,000 characters of diff; it reads longer files itself. It does not get the builder's explanations. What was already changed when you approved the plan is left out.
- **What it can do.** Read. It runs in Plan mode, in a temporary copy of the workspace that is deleted afterwards, and anything it asks to do is refused. Untracked ignored files are left out of the copy. Auto excludes common secret filenames such as `.env` and private-key files from both the copy and the diff, even when staged or committed. Auto does not start a reviewer that would work anywhere else.
- **How it runs.** In the background, once per build, for up to 10 minutes, while you go on working. It shows as a subagent of the chat and is archived afterwards.
- **What comes back.** Up to 10 findings, most serious first. **Send to builder** asks the chat's model to check them and fix what is real; **Dismiss** does nothing. If the code changed meanwhile, the result says so.

No review runs, and the chat says why, when the workspace is not a Git repository, nothing changed, or no other maker's model can start or has room. A daemon restart ends a running review, and after it `/cross-review` no longer knows the earlier build, so it takes the uncommitted changes.

Auto runs Git only to read. It writes the state of your files to a store of its own under `plugin-data/auto-router/reviews`, and leaves the repository's index, branches and objects as they are.

## Activity

The **Activity** tab in Auto's settings counts the last 30 days of the routing log, to help you tune tiers and the classifier:

- **By tier:** how often Auto chose it, corrections up and down, work that grew, failed, stopped and interrupted turns, and the median time of a completed turn. A turn is interrupted when a restart, a reload or closing the chat cut it off. A turn that none of the tier's models could start counts as failed.
- **How the tier was chosen:** by a keyword, a pattern, the classifier or the default tier, with the corrections for each.
- **Classifier:** answers, failures, skipped checks, its median answer time, why checks failed, and harder-tier and easier-tier offers you accepted or declined.
- **By quota:** chats that started on a quota or moved to it.
- **Chats moved off Auto:** the providers you moved chats to, and how many of those chats came back.
- **Outages:** overloads and server errors by provider, and whether the message continued elsewhere, was tried again, or stopped; and how often Auto raised a chat's thinking.
- **After planning:** plans that a build tier's model took over, once there are any.
- **Reviews:** by the reviewer's maker, how they ended, how long they took, and whether you sent or dismissed the findings; and how many did not run.
- **Recent corrections:** the last 10, with the keyword behind each.

A **correction** is your first move to another tier within 3 messages of Auto's choice, by `/reroute <tier>` or by accepting an offer of a harder or easier tier. A later first move to a harder tier means the **work grew**. Auto's choices are a chat's first message on Auto (also after it comes back from another provider), a new task, and an automatic switch to a harder tier. Moves for quota, outages or thinking, raised thinking, to build a plan, within a tier, by `/reroute` alone and to a model by name count as neither.

The tab reads the log when it opens, when settings are saved and on **Refresh**. **Clear** asks first, then deletes the log. Chats routed before 1.4 count where they can; how their tier was chosen shows as not recorded.

## Routing log

Auto writes its decisions to `~/.paseo/plugin-data/auto-router/routing.jsonl` (under `PASEO_HOME` if you set it), one JSON object per line. It records which model a chat got and why, how each turn ended and how long it took, classifier outcomes and times, skipped checks, summary sizes, quota decisions, how fast each short usage limit fills, chats you moved to another provider, why a classifier question failed (such as `timeout` or `quota`), the kind of outage a provider had, reviews and how they ended, and your answers to switch questions and findings, with chat IDs, tier names and model names. It never holds message text, code, a provider's error text, a review's findings, the text a pattern matched, or a classifier's words about a message. A keyword that matched is recorded as you wrote it in the settings. The file stays on your machine, only your user can read it, and it is rotated at 1 MB with one old copy kept. Deleting it is safe.

While a turn runs, a question of Auto's is open or a review runs, Auto also keeps that chat's state, including up to 4,000 characters each of its first and latest request, in `unfinished.json` in the same folder. Only your user can read it, and the chat is removed from it when that is over. A chat closed or archived mid-turn stays there for up to 30 days, in case you open it again.

A `turn` entry's `usage` holds tokens and cost exactly as the provider reports them. **Do not add these up:** depending on the provider they cover one request, the turn or the whole session. For example, Claude's tokens are per turn but its cost is a running total. Failed and stopped turns have none, because Paseo may still hold an earlier turn's.

```bash
# How often each check changed something, and how long it took
jq -r 'select(.type=="classify") | [.purpose, .outcome, .ms // "-"] | @tsv' ~/.paseo/plugin-data/auto-router/routing.jsonl | sort | uniq -c
```

## Subagents

With **Route subagents by task** on, Auto adds a short instruction to a delegate's system prompt. It lists the models the delegate may give its subagents, one per level of work (finding and reading, ordinary edits, design and hard debugging), and never a model stronger than the chat's own. A model named by you or by a subagent's own definition still wins. Each instruction ends: "If a model is not available, use your own model and say so."

Which providers get it depends on whether their subagents can take a model per call and whether Paseo passes a plugin's system prompt to them (checked 2026-12-02):

| Provider | Subagent routing | Why |
| --- | --- | --- |
| Claude Code | Yes, with `haiku`, `sonnet` and `opus` | The Agent tool's `model` parameter takes these aliases only, so they resolve to the versions your Claude Code install maps them to. |
| Codex | Yes, with exact model IDs from your tiers | Codex starts a subagent on a model named in the spawn request. |
| Muse | Yes, with exact model IDs from your tiers | Muse routes a subagent to a named model that is in its `/models` list, and Paseo sends it the plugin prompt with the first message. |
| Copilot, Cursor, Kimi | No | Their subagents can take a model, but Paseo starts ACP sessions without a plugin's appended system prompt. |
| OMP | No | A per-call model fails unless you turn on its `task.perCallModel` setting, which is off by default and which Auto cannot see. |
| OpenCode, Antigravity, Kiro | No | The subagent model is set only in agent definition files. |
| Pi, Trae | No | Pi has no built-in subagents; Trae's subagent model choice is not documented. |

Providers without routing keep their default: subagents use the chat's model or their definition's.

For Codex and Muse, each level uses the first switched-on model of that provider in a tier of that level: the tier's **Level of work**, or what its name or ID reads as (Simple, Quick or Light; Medium, Default or Normal; Complex, Hard or Planning), and the chat's own model fills its own level. A chat with no cheaper model to offer gets no instruction.

## Limits

- **Stop** cancels the delegate's turn on Paseo 0.23 or later. Before 0.23, or if the cancel fails or takes over 1.5 s, it uses `reload()`, which closes and reopens the delegate's provider session.
- Before Paseo 0.23, and on providers other than Claude and Codex, a thinking change restarts the model with a summary of the chat.
- A delegate that changed model in its session keeps its earlier subagent instruction until the session next opens, such as after a daemon restart.
- Claude records a change of model in its own history as a command, so a question about "the last command" may be answered with that.
- **Reload agent** on the Auto chat logs a "diverged" provider-history warning. Paseo owns Auto's history, so Auto replays nothing. The chat is unchanged.
- Auto learns its own agent ID from an `agent.open.before` hook, because provider connections receive neither the Paseo API nor the agent ID.
- Route notes and reasoning appear inside the timeline's collapsed tool group; Paseo groups notification rows there.
- The classifier's helpers are background agents in your home directory, so they can appear in agent lists that show background agents. On Paseo 0.23 or later Auto deletes each one after its answer, and at startup deletes any left over, including those earlier versions archived. Before 0.23 a plugin cannot delete an agent, so each classified message leaves one archived helper. Auto never deletes a delegate.
- A reviewer is refused what it asks for, but on Paseo 0.19 a provider without a tool policy, such as a plugin's, relies on Plan mode and on Auto's refusals alone. It still only has the copy as its folder.
- Subagent routing is an instruction to the model, so the model may not follow it. Auto cannot see or change the model a subagent actually starts on.
- A control change the provider refuses, such as during a turn, keeps the old value, and the chat says why.
- Provider-only extras such as Claude's Ultracode or OpenCode's Auto-accept on its own are not shown on Auto.
- Usage comes from Paseo's usage sources, which are keyed by source ID. Auto matches a source to the provider with the same ID (for example the `codex` source to the `codex` provider). A provider with no matching source shows "usage unknown".

## Test

```sh
cd plugin && npm install && npm run typecheck && npm test

# End-to-end tests need an npm prefix with the Paseo CLI (and playwright-core for the UI test).
prefix=$(mktemp -d)
npm install --prefix "$prefix" @getpaseo/cli@0.23.3 playwright-core@1.56.1   # also run the first two with @0.19.0
node --test test/e2e/harness.test.mjs   # scratch daemon helpers
node test/e2e/cli.test.mjs "$prefix"     # 74 scenarios, fixture providers, no credentials; --part=main, makers, reload and between can run at the same time
node test/e2e/ui.test.mjs "$prefix"      # 13 scenarios in the bundled web UI, needs Google Chrome
node test/e2e/settings-ui.test.mjs "$prefix"  # 7 scenarios of mistakes, failed saves, the keyboard and contrast on the settings screen, needs Google Chrome
node test/e2e/live.mjs "$prefix"         # Claude Code and Codex, incl. a real permission prompt; uses your logins and usage
node test/e2e/live-moves.mjs "$prefix"   # moves inside Claude and Codex, and their plans approved through Auto; real usage
node test/e2e/live-review.mjs "$prefix"  # reviewers by Claude, Codex and Antigravity, and a plan built and reviewed by others; real usage
node test/e2e/classifier-live.mjs "$prefix"  # the classifier on Claude Haiku and a subagent instruction, on a scratch daemon; real usage
node test/e2e/live-followups.mjs "$prefix"  # the classifier on follow-up messages: harder, easier after a pause, new task; real usage
node test/e2e/installed.mjs "$prefix"    # 8 scenarios on your running daemon with the plugin installed; real usage
node test/e2e/settings-check.mjs "$prefix"            # your saved tiers on your daemon, incl. Plan/High/Fast on every model; real usage
node test/e2e/settings-check.mjs "$prefix" --scratch  # the same on a scratch daemon with this checkout's plugin
node test/e2e/cli.test.mjs "$prefix" --serve-ui   # starts the scratch daemon for manual testing
```

Scratch daemons ask no provider for usage (`test/e2e/no-provider-usage.mjs`). Paseo's built-in usage sources read the logins on this machine even in tests with fixture providers, and enough runs make a provider refuse your own Paseo too.

Each run uses a new scratch directory and stops its own daemon, also when you interrupt it. The UI test saves screenshots there.

CI runs the typecheck, unit tests, and the CLI and UI suites on Paseo 0.19.0 and 0.23.3 for every push to `main` and pull request, and both suites weekly on the latest and nightly Paseo. The live tests stay manual because they need logins. In a live test that uses several providers, one that is out of usage shows its checks as `BLOCKED` and the others still run; the script then exits with 3, or with 1 if a check failed.

## License

Apache License 2.0. See [LICENSE](LICENSE).
