# Auto router

Adds an **Auto** model to the model picker. Auto reads the first message of a chat, sorts it into a tier, and keeps the whole chat on that tier's model. Follow-ups, images, attachments, approvals and Stop go to the same delegate. The delegate also appears as a subagent of the chat, so you can open it and see everything it did.

- **Tiers:** Simple, Medium and Complex to start, renameable, up to 5, each on its own tab next to an Overview tab. Each has keywords, matched as whole words in any case and ignoring code blocks, and up to 10 models ticked from a checklist of your enabled providers and models, with a thinking level where the model has one. Chats that match no keywords go to the default tier.
- **Pick per tier:** the first model that can start, or the one whose provider has the most usage headroom, so chats spread across your quotas.
- **Fallback before sending only:** if a model cannot start, cannot read an attached image, or its provider is over your usage limit, Auto tries the next model in the tier. Once a message has been sent, Auto never sends it again elsewhere.
- **Quota aware:** each model shows its provider's usage, and Auto skips models above your limit (90% by default) while another has room.
- **Thinking, Permissions and Speed** in the composer, as on any other model. Auto translates them for the provider the chat runs on, such as Plan becoming Claude's Plan Mode or Codex's Plan toggle, and keeps them across `/reroute`. Thinking defaults to the tier's setting or Medium, permissions to Ask.
- **`/reroute [tier | provider/model] [instructions]`** moves the chat to the next model, another tier, or a specific provider. The new model gets a bounded summary of the conversation, in the same format as Paseo's own provider switch.
- **The model's own commands and steering:** once a chat has a model, its slash commands appear beside `/reroute`, and a message sent mid-turn joins the running turn.
- **Optional classifier:** keywords decide by default. You can choose a fast model, such as Claude Haiku, to sort first messages that match no keywords, using a short description of each tier. Each message gets a fresh session, so it never sees another chat's message. If it takes over 8 seconds (15 while a session warms up) or gives no tier, the chat goes to the default tier. The route note always says who decided.
- **Subagents by task:** Claude Code, Codex and Muse chats are told which cheaper models from your tiers to give their subagents, never above the chat's own model.
- **Try it:** type a message in the settings to see where Auto would send it, and ask the classifier when no keywords match.

## Setup

Auto router runs on both the daemon and the app. It routes only to providers you have already set up and enabled in Settings → Providers, such as Claude Code, Codex or OpenCode, and uses their existing logins. It adds no accounts or tokens of its own.

Auto router needs Paseo 0.19 (0.19.0-beta.1 or later); a later Paseo needs a matching plugin update.

Configure it in **Settings → Plugins → Auto router**, or run **Configure Auto routing** from the Command Center. Until you add a model, Auto uses the first available provider and points you to the settings. Opening the settings changes nothing until you choose.

## Data and permissions

- Your messages, images and attachments go to the provider model the chat is routed to, the same as if you had picked that model yourself. When a chat moves to another model, through `/reroute`, a thinking change or a replaced delegate, a summary of the recent conversation goes to the new model as well. Chats switched to Auto from another provider pass on the history Paseo includes.
- Routing runs on the daemon. Auto matches keywords locally and makes no network requests of its own. It reads your providers' model lists and the usage reported by Paseo's usage sources.
- If you turn on the classifier, the first 2,000 characters of a first message that matches no keywords go to the classifier model you chose, through that provider's existing login and usage. It runs as a hidden background agent in Plan mode. Each message gets a new session that is archived after it answers, so no other chat's text is in its context. One session waits for the next chat, warmed up with a fixed prompt that holds no chat text, so it can answer quickly; that warm-up is one extra tiny request per classified chat. Images and attachments are not sent to it. With keywords only, which is the default, nothing extra is sent.
- With subagent routing on, Auto adds a short list of your tier models to the system prompt of Claude Code, Codex and Muse chats.
- Routing settings are stored in Paseo's plugin settings on the daemon. Each chat's choice of model is stored with the chat.
- When a chat moves to another model, Auto archives the previous delegate. Its chat stays readable under archived agents.
- Auto starts delegate agents in the chat's workspace. They run with the permission mode you pick on the Auto chat, and their permission requests appear on the Auto chat for you to answer.

## Limits

- Keywords decide unless you turn on the classifier, which only sorts the first message of a chat. Auto does not move a chat between tiers on its own.
- Subagent routing is an instruction the model may not follow, and it covers only Claude Code, Codex and Muse. Copilot, Cursor and Kimi could follow it, but Paseo does not yet pass a plugin's system prompt to them.
- Paseo cannot change thinking or the permission mode of a running model. A thinking change restarts the same model with your next message and a conversation summary. A permission change applies from your next message.
- Speed affects only Codex models. A mode a provider lacks falls back to the next safer one, and the chat says so.
- Stop closes and reopens the delegate's session, because plugins have no direct interrupt.
- Tier patterns run on the daemon with a 50 ms limit per message. A slower one counts as no match, and the chat says so.
- If the delegate is deleted, archived, or stops without Auto hearing, Auto ends the turn within about 40 seconds and says why, rather than showing it as working.
