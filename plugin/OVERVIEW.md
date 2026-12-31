# Auto router

**Make your Claude and Codex quotas last longer.** A typo fix does not need your strongest model. Pick **Auto** in Paseo's model picker, and each new chat goes to a fast, medium or strong model chosen from its first message.

It works as soon as it is installed, with suggested models from the providers you already have. Set the tiers yourself whenever you like, and Auto can also spread chats across providers and have another maker's model review the work.

## How it works

1. **You set up tiers**, such as Simple, Medium and Complex. Each tier has keywords and up to 10 models, with a thinking level per model. By default a tier balances your quotas, sending each chat to the provider with the most left; it can also use its models in order.
2. **Auto reads the first message.** Keywords decide, matched as whole words in any case, with code blocks ignored. When no keyword matches, or several tiers match, an optional classifier model picks the tier. Without one, the chat goes to the first tier that matched, or else your default tier.
3. **Auto starts the tier's model and keeps the chat on it**, unless you move it or turn on one of the options for existing chats. Follow-ups, images, attachments, approvals and Stop all go to that model. A note in the chat says which tier and model Auto chose, and why. The model also appears as a subagent of the chat, so you can open it and see everything it did.

## Features

- **Fallbacks before sending.** If a model cannot start, cannot read an attached image, or its quota is over your usage limit, Auto tries the next model in the tier. Once a message has been sent, Auto moves it elsewhere only after quota runs out or an outage, and asks first unless you say otherwise.
- **Usage limits.** Each model shows the usage that applies to it, and Auto skips a model above your limit (90% by default) while another has room.
- **Balance quotas.** A tier can send each new chat to the quota with the most left per day until it resets, so every provider you have gets its share and none goes unused. Quotas with unknown usage take turns. The chat says why a model was chosen. New setups work this way; **First that can start** always begins with the first model.
- **The usual composer controls.** Thinking, Permissions and Speed work as on any other model. Auto translates them for the provider the chat runs on, so Plan becomes Claude's Plan Mode or Codex's Plan toggle. Thinking defaults to the tier's setting or Medium, and permissions to Ask.
- **`/reroute [tier | provider/model] [instructions]`** moves a chat to the next model, another tier, or a specific model. Between two Claude models, or two Codex models, the same session goes on with the whole conversation (Paseo 0.23 or later). Otherwise the new model gets a bounded summary, in the same format as Paseo's own provider switch. Your own messages are kept first, then replies, then tool calls.
- **Going back keeps the history.** If a chat returns within 24 hours to a model it ran on, at the same thinking level, Auto reopens that model's earlier session. It still has its own history and gets a summary of only what happened since.
- **The model's own commands.** Once a chat has a model, its slash commands appear beside `/reroute`, and a message sent mid-turn joins the running turn.
- **Optional classifier.** Choose a small, fast model such as Claude Haiku to sort first messages that match no keywords or several tiers, using a one-line description of each tier. Each message gets a fresh session, so it never sees another chat's text. If it takes longer than 8 seconds (15 when its session has to start first) or names no tier, the chat goes to the first tier that matched, or else the default tier.
- **Quota runs out.** When a model's quota is used up, Auto asks whether to continue on another model in the same tier with known room. It can also switch on its own, or leave the failure alone; one setting covers this, a model over its usage limit, and outages. The new model gets a chat summary and is told to check what was already done.
- **Outages and overloads.** When a provider clearly reports an overload or a server error after its own retries, Auto asks whether to continue on the next model in the tier, preferring another provider, or to try the same model again with the whole conversation. It can also switch on its own, or leave the failure alone. The provider then goes last for 10 minutes, until it completes a turn. Login problems, network loss and ordinary rate limits fail as before.
- **Optional suggestions for existing chats.** Auto can offer another model when the current one is over its limit, or when you return after a break with a new task. It asks before sending your message, and both options are off by default. When the limit resets within the hour and usage is below 97%, the chat stays where it is and a note says when the limit resets.
- **Optional move to a harder tier.** The classifier can check longer follow-ups and ask, or switch on its own, when one clearly needs a harder tier. On Claude and Codex chats with Thinking on Auto (Paseo 0.23 or later), it first raises thinking one level, up to High, which keeps the conversation; chats already on the top tier can get more thinking too. It never holds a message back to wait for a classifier session to start, and it checks less often after several checks that changed nothing. Off by default.
- **Optional cheaper model for building a plan.** Let your strongest model plan, then have a model from your build tier do the work, with everything the first one read and wrote. Auto adds a button such as **Implement on Sonnet** to a Claude or Codex plan, or switches on its own. Off by default; needs Paseo 0.23 or later.
- **Optional builder from a different maker.** Or let a model by another company build the plan, such as GPT for a plan by Claude. It gets your request, the plan and a summary of the chat.
- **Optional review by a different maker.** After a plan is built, a model by another company than the builder's checks what changed and reports up to 10 findings. You choose whether the builder gets them. `/cross-review [what to focus on]` asks for a review at any time. The reviewer reads a temporary copy, so it cannot change your files. Off by default.
- **Subagents by task.** Claude Code, Codex and Muse chats are told which cheaper models from your tiers to give their subagents, never above the chat's own model.
- **Activity.** A tab counts the last 30 days: how often each tier was chosen and how, how turns ended, how the classifier did, outages per provider and what happened next, how often thinking was raised, and which choices you corrected by moving the chat soon after. It reads a local log that never holds message text, and you can clear it.
- **Try it.** Type a message in the settings to see the tier, model and fallback Auto would use, and ask the classifier when keywords do not settle it.

## Setup

Auto router needs Paseo 0.19 or later, including 0.19.0-beta.1. It runs on both the daemon and the app.

It routes only to providers you have already set up and enabled in Settings → Providers, such as Claude Code, Codex or OpenCode, and uses their existing logins. It adds no accounts or tokens of its own.

Configure it in **Settings → Plugins → Auto router**, or run **Configure Auto routing** from the Command Center. Until you add a model, Auto picks a suggested one by tier, from your first available provider, and points you to the settings. Opening the settings changes nothing until you choose.

## Data and permissions

- Your messages, images and attachments go to the provider model the chat is routed to, the same as if you had picked that model yourself. When a chat moves to another model, through `/reroute`, a switch you accept, a recovery, a thinking change, a plan built on another model or a replaced model, the conversation or a summary of it goes to the new model as well. Chats switched to Auto from another provider pass on the history Paseo includes.
- Routing runs on the daemon. Auto matches keywords locally and makes no network requests of its own. It reads your providers' model lists and the usage reported by Paseo's usage sources, with each reading's own time on Paseo 0.23 or later, at most every five minutes, or a minute after a quota runs out or a reading fails.
- If you turn on the classifier, the first 2,000 characters of a first message that matches no keywords, or those of several tiers, go to the classifier model you chose, through that provider's existing login and usage. It runs as a hidden background agent in Plan mode. Each message gets a new session that is deleted after it answers (archived before Paseo 0.23), so no other chat's text is in its context. One session waits for the next chat, warmed up with a fixed prompt that holds no chat text, so it can answer quickly; that warm-up is one extra tiny request per classified message. If you turn on the check for harder tiers, up to 2,000 characters each of a follow-up and the request before it can go to it too. If you turn on the inactivity check, it can also send up to 2,000 characters each of a follow-up, the current task's first request and the previous request. Images and attachments are not sent to it. With keywords only, which is the default, nothing extra is sent.
- If you turn on **Review after building** or use `/cross-review`, your request, the approved plan and the changed code go to a model of another provider, which can also read the rest of the project in a temporary copy. Untracked ignored files are left out of the copy. Common secret filenames such as `.env` and private-key files are left out of the copy and diff, even when staged or committed. The review uses that provider's login and quota.
- For a review, Auto runs the `git` command on the daemon's machine, only to read the workspace. It keeps the state of your files and the copy in `plugin-data/auto-router/reviews`, outside your repository. The copy is deleted when the review ends, and the rest with the chat's next build or a restart. With reviews off and no `/cross-review`, Auto runs no commands.
- With subagent routing on, Auto adds a short list of your tier models to the system prompt of Claude Code, Codex and Muse chats.
- Routing settings are stored in Paseo's plugin settings on the daemon. Each chat's choice of model is stored with the chat.
- Auto keeps a small log of its routing decisions, how turns ended and timings on the daemon, in `plugin-data/auto-router/routing.jsonl`, for the Activity tab. It holds chat IDs, tier and model names, matched keywords as your settings spell them, how reviews ended, the kind of outage a provider had, and the tokens and cost providers report. It never holds message text, a provider's error text, code or findings, and is not sent anywhere. **Clear** on the Activity tab deletes it.
- On Paseo 0.23 or later, Auto permanently deletes its own hidden classifier sessions, including those earlier versions left archived. It never deletes the chats that did your work.
- When a chat moves to another model in a new session, Auto archives the previous one. Its chat stays readable under archived agents, and Auto reopens it if the chat moves back within 24 hours.
- Auto starts its models as agents in the chat's workspace, except a reviewer, which gets a hidden workspace for its copy and is archived with it. They run with the permission mode you pick on the Auto chat, and their permission requests appear on the Auto chat for you to answer.

## Limits

- Balancing works from the usage Paseo reports, and counts each new chat as an estimated 2% until the next reading. It does not move running chats.
- A review needs a Git repository and models from at least two makers. It runs once, for up to 10 minutes, and can be wrong; nothing is changed until you send its findings.
- Keywords decide unless you turn on the classifier. By default only the first message of a chat is sorted. Auto does not move a chat between tiers without asking, unless you set **Move to a harder tier** or **After planning** to switch automatically.
- Subagent routing is an instruction the model may not follow, and it covers only Claude Code, Codex and Muse. Copilot, Cursor and Kimi could follow it, but Paseo does not yet pass a plugin's system prompt to them.
- A thinking change applies from your next message. Before Paseo 0.23, and on providers other than Claude and Codex, it restarts the same model with a conversation summary. A permission change also applies from your next message.
- Speed affects only Codex models. A mode a provider lacks falls back to the next safer one, and the chat says so.
- Before Paseo 0.23, Stop closes and reopens the model's session, because plugins have no direct interrupt there.
- Tier patterns run on the daemon with a 50 ms limit per message. A slower one counts as no match, and the chat says so.
- If the model is deleted, archived, or stops without Auto hearing, Auto ends the turn within about 40 seconds and says why, rather than showing it as working.
