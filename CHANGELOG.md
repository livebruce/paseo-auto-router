# Changelog

## 1.11.1

- **Simplified Chinese (`zh-CN`) listing and guide.** Added a Simplified Chinese name, description and overview (`OVERVIEW.zh-CN.md`) for the Paseo plugin directory, and a Chinese guide (`README.zh-CN.md`).
- **Clearer listing and media.** The directory description now names Claude, Codex, Antigravity and fallback directly, `OVERVIEW.md` opens with a before-and-after workday table, the hero image leads with making quotas last longer, and a new screenshot shows the **Activity** tab's tier and quota breakdown.
- **Package and listing metadata.** Added documentation and issue links to `paseo-plugin.json`, `homepage`, `bugs` and search `keywords` to `package.json`, and a manifest test that checks descriptions, media files, translations and overview rules before release.

## 1.11.0

- **Ask now asks on Oh My Pi.** Its default mode runs every tool without asking, and Auto used it for Ask. Auto now uses its strictest mode that can work. On Pi, which has no permission modes, the chat says that it may not ask before it acts.
- **Work a model begins by itself shows in the Auto chat,** with its approvals, such as Claude Code's report when a command it left in the background ends. Before, it stayed in the model's own chat.
- **A message that replaces a running turn is followed to its answer,** on providers that take no messages mid-turn.
- **Messages that no model got are not lost.** After a failed start, or an image nobody could read, the next model gets the earlier messages and images too. So does a chat's history from before it was switched to Auto.
- **One model's own limit no longer blocks its provider.** When only Opus or Codex Spark is used up, other models there can still take over. Limits for other things, such as code review, no longer count, and more of the providers' ways to say "used up", and when it resets, are recognized.
- **After a plugin reload,** Auto's own question comes back and its answer works, a review that the reload ended is said to be over, a line the model said twice is shown twice, and a model that failed meanwhile is not called finished.
- **Thinking is never turned off unless you choose that,** and the chat says when a level is not offered.
- **Adding your first model to one tier no longer stops the suggestions in the others.**
- **Settings are harder to lose.** A double-click on **Remove tier** or **Reset** deletes nothing, a mistake in one field no longer holds up every other change and is named where you can see it, and a failed save says so and is tried again. A change made, or undone, just as the one before it was being saved is no longer dropped.
- **Settings work from the keyboard:** Space and the arrow keys do what they should, and focus stays where you were working. Checkboxes, switches and greyed-out text stand out more.
- The classifier list leaves out providers that cannot classify.

## 1.10.2

- **A plugin reload no longer cuts a chat off from its model.** The model works on while the plugin reloads, such as for an update. The chat now follows it again by itself: it shows what it missed, **Stop** works, open approvals come back, and a message you send meanwhile joins the work. Before, the chat ended with "Provider connection closed" and the model went on unseen.
- **A restart or crash of Paseo in a chat's first turn no longer loses its model.** The next message goes on with the same model, and the chat says that the last work may be unfinished. Before, a new model started that knew nothing of the chat.
- **New chats avoid a quota that just ran out,** until the reset that the provider names, or for 10 minutes. Before, they ran into the same limit until the next usage reading. The classifier's own refusal counts for the chat's first message too.
- **Claude and GPT on Antigravity take over when Gemini's quota there runs out,** and the other way round, also when the error does not say which of the two it was. Auto tells by the reset time in the error or by a current usage reading.
- **Balancing no longer goes by an Antigravity reading from days ago.** When it is over an hour old, a new chat waits up to 3 seconds for a new one (Paseo 0.23.4 or later).
- Activity counts **interrupted turns**: those cut off by a restart, a reload, or closing the chat.

## 1.10.1

- A review you approve uses the model, request and workspace snapshot from the offer. Auto offers only models that have Plan mode, and skips the review if the approved one can no longer do it. Late edits from earlier turns no longer trigger review offers, and an offer is dropped once a later turn has run.
- The classifier requires Plan mode. Its fallback stays in the easiest tier, respects each entry’s usage limit and skips missing defaults.
- Ambiguous or cut-off answers no longer trigger a tier change or count toward a pause. Old pauses expire, manual routes survive automatic upgrades, and declined tiers stay out of keyword hints. Easier-tier offers check the next compatible model when necessary.
- **The first message after a quiet hour or a restart of Paseo gets its tier check.** It waits up to 8 seconds for the classifier to start. Before, the check was skipped.
- When a quota runs out (or a model is over its limit with no known alternative), Auto refreshes manual-only usage sources such as Antigravity on Paseo 0.23.4+ once if their reading is missing or over 20 minutes old, even right after a turn-start usage read, and recognizes Antigravity's `(code NNN):` quota and overload errors.
- Clearing Activity resets the usage baseline. Turn records name the resolved models and leave out moves that failed during plan approval.

## 1.10.0

- **The classifier moves off a quota that ran out.** When its model is over your usage limit, or its provider has just refused a question, the first model of your easiest tier on another quota answers instead, until there is room again. Before, its checks failed for as long as the quota was used up.
- **Balancing sees a 5-hour limit that fills fast.** Auto learns how quickly each short limit fills from the usage readings it already takes. A quota whose short limit would be full within the hour, and before it resets, goes behind those that last, and the chat's note says so. Auto asks for usage no more often than before.
- **Auto can offer an easier tier after a break.** When a chat was idle for an hour, or its model has just summed up the conversation, the harder-tier check can also name an easier tier. Auto always asks first, also when set to switch automatically, and only offers a model that keeps the whole conversation (Claude or Codex, Paseo 0.23 or later). It never does in a chat you moved with `/reroute <tier>` or to a model by name, and a tier you decline is not offered again there.
- **A failed check no longer counts as "no harder tier needed".** Only real answers lead to the pause in which messages are not checked, and that pause now ends after 30 minutes at the latest.
- **A harder tier's keyword gets a short message checked too.** Messages under 40 characters or 6 words used to skip the check even then. When the classifier has judged a message, the `/reroute` hint is left out.
- **Auto offers a review after a long turn.** With **Review after building** on, a turn of 10 minutes or more that edited 5 or more files gets a card that offers a review by another maker's model, even without an approved plan. It never starts one itself. **Skip** ends these offers in that chat.
- **Activity says more:** why classifier checks failed, which providers you moved chats to from Auto and how many came back, and offers of an easier tier. The routing log also holds how fast quotas fill, and each model's time in a turn that moved.

## 1.9.0

- **Auto sorts chats before you set anything up.** With no models in any tier, it uses suggested ones from the providers you have, so a small task and a hard one already go to different models. Nothing is saved until you choose: **Use suggested models** fills the tiers, and the chat says once where to do it.
- **Listing:** the description now leads with making your quotas last longer.

## 1.8.0

- **Simpler settings.** Overview is grouped by what you want to do: Tiers, Choosing a tier, Quota and outages, Plan and review, Try it, and Advanced.
- **One setting for recovery.** **When a model runs out or is overloaded** (Off, Ask first, or Switch automatically) replaces three settings for quota and outages. What you had set before carries over.
- **Clearer names:** a tier's order is now **Choose a model**, with **First that can start** as the alternative to balancing, and the classifier is one list of models.
- **On npm.** Each version is also published there from its Git tag.

## 1.7.1

- **Secret files stay out of reviews.** Files with common secret names, such as `.env` and private keys, are left out of the reviewer's copy and of the diff, even when staged or committed.
- **Antigravity's own quota warning is recognized.** "Individual quota reached", which ends a turn as if it had completed, now counts as running out of quota.

## 1.7.0

- **Antigravity's third-party usage limit can resume the turn.** Auto recognizes the warning even when Antigravity sends it as assistant text and reports the turn as complete. With automatic quota resume enabled, a Gemini model in the same tier can pick up the work when a recent usage reading shows room.

- **Outages no longer just end your turn.** When a provider clearly reports an overload, no capacity or a server error after its own retries, a card offers to continue on the next model in the tier, preferring another provider, to try the same model again with the whole conversation, or to stop. **When a provider is overloaded** can also switch on its own, or be turned off. The new model gets a chat summary and is told to check what was already done. A message moves once, shared with quota resume; if the second model fails too, the turn names both. Login problems, network loss on your machine, ordinary rate limits and unknown errors fail as before.
- **A provider that just failed goes last for 10 minutes** for new chats and moves, unless it is the only one that can start. It returns to its place as soon as it completes a turn.
- **Think harder before switching models.** When the classifier says a message needs one tier more, a Claude or Codex chat with Thinking on Auto first raises its thinking one level, up to High, and keeps its whole conversation. It changes tier only if a later message still needs more, or right away when the message needs two tiers more. Chats on the top tier are now checked too, and can get more thinking. This follows **Move to a harder tier**, needs Paseo 0.23 or later, and never changes a level you picked. Elsewhere, tier moves work as before.
- **More exact usage readings on Paseo 0.23 or later.** Auto uses Paseo's newer usage call, so balancing counts chats from the true time of each reading, and a failed reading keeps the last good one. Auto still asks at most every five minutes.
- **Activity** counts outages per provider and what came next (continued elsewhere, tried again or stopped), and how often thinking was raised. The log holds the kind of outage, never the provider's message.
- **Listing:** a new description and "How it works" step mention balancing and reviews. The tiers screenshot shows quota balancing across providers.

## 1.6.1

- **Auto asks for usage less often.** It asked Paseo every minute while chats were active or its settings were open, and now asks at most every five minutes. Paseo answers most of these from its own readings, but on Paseo 0.19, or after a failed reading, they could reach the provider, and Claude refuses logins that ask too often.
- **A failed usage reading no longer erases the last one.** When a provider refuses, Auto keeps the reading it had for up to a day and shows its age, so a model close to its limit is still skipped and quotas still balance. Before, that usage counted as unknown.

## 1.6.0

- **Balance quotas: chats spread over every provider you have.** A tier can send each new chat to the quota with the most left per day until it resets, so a provider listed last gets its share and quota no longer goes unused. Models on one quota share one turn, and a quota whose usage is unknown takes turns by the chats of the last 7 days. The chat says why a model was chosen. New setups balance; tiers you already have keep their order, and the settings offer to switch them. Tiers set to **Most usage headroom** now balance.
- **After planning can build with a different maker's model.** Set **Builder** to **Different maker**, and a plan by Claude can be built by GPT or Gemini, in a new session with your request, the plan and a summary of the chat. If no other maker's model can start, the plan's own provider builds, and the chat says so. This works on every supported Paseo version.
- **Review after building: a second opinion from another maker.** After an approved plan is built, a model that was not made by the builder's maker checks what changed. Auto asks first or does it on its own, and the findings come back to the chat with **Send to builder** and **Dismiss**; nothing is fixed until you say so. `/cross-review [what to focus on]` asks for one at any time. The reviewer reads a temporary copy, so it cannot change your files. Off by default, because your code goes to another provider and each review uses its quota.
- **Activity** counts chats per quota, and reviews with what you did with their findings. It never holds a finding's text.

## 1.5.0

- **A move between two Claude models or two Codex models keeps the whole conversation** on Paseo 0.23 or later. The chat's own session changes model, instead of a new one starting from a summary. This covers `/reroute`, harder-tier and new-task switches, and switches for quota, and the chat says which of the two a move did. Other moves work as before.
- **A thinking change on those chats applies to the running session.** It used to restart the model with a summary.
- **After planning: build an approved plan on a cheaper model.** Choose a build tier, and Auto adds a button such as "Implement on Sonnet" to a Claude or Codex plan, or switches on its own. The new model has everything the first one read and wrote. Off by default; needs Paseo 0.23 or later. Activity counts the plans built this way.
- **Fixed: a Codex plan could not be approved in an Auto chat.** Codex ends its turn before it asks, and Auto withdrew the question with the turn. The plan now stays open until you answer it, and the turn that builds it shows in the chat. This works on every supported Paseo version.
- A tool row left running by a withdrawn plan is closed.

## 1.4.0

- **An Activity tab shows how well Auto chooses.** For the last 30 days it counts how often each tier was chosen and by what (a keyword, a pattern, the classifier or the default), failed and stopped turns, typical turn time, and the classifier's answers, failures and skipped checks. Moving a chat to another tier within 3 messages counts as a correction of Auto's choice, and the last 10 are listed with the keyword behind them. A later move to a harder tier counts as work that grew. **Clear** deletes the log.
- **The routing log says more:** how a tier was chosen, how each turn ended and how long it took, and the tokens and cost the provider reported. It still holds no message text; a matched keyword is recorded as your settings spell it.
- **Stop cancels the turn on Paseo 0.23 or later** and leaves the model's session open. It used to close and reopen it, and still does on older versions, or if the cancel fails or takes so long that the model may still be working.
- **Classifier sessions are deleted after they answer on Paseo 0.23 or later.** At startup Auto also permanently deletes those that earlier versions could only archive. Chats that did your work are never deleted.
- **Stop also stops a model whose session is still opening.** After a daemon restart, a message stopped while its delegate reopened was still delivered, and the model worked on it with the chat showing idle.
- A late event or late output from a stopped turn no longer reaches the next one.
- A short Thai message is no longer sent to the harder-tier check: 1.3.3 counted each Thai letter as two.
- A message sent while the model works is shown in the chat even if the turn ends first.

## 1.3.3

- **Keywords work in Chinese, Japanese, Korean and Thai.** A keyword matched only when it stood apart from the letters around it, so `重构` missed "请重构这个模块" and `review` missed "请review这段代码". The Keywords field also splits at `，` and `、`.
- **The harder-tier check works for messages without spaces.** It counted words by spaces, so a long Chinese request counted as one word and was never checked.
- **The classifier decides when several tiers match.** "Fix the typo in the design doc" matches both Simple and Complex, and the first tier won. With a model classifier on, that message now goes to it; without an answer the first match is used, as before. A message that matches one tier is still routed at once, and Keywords only works as before.
- **A classifier that keeps timing out no longer slows a chat.** After two timeouts in a row, the harder-tier and new-task checks are skipped for five minutes. A new chat's first message is still classified. The routing log records these as `slow`.
- **Level of work** on a tier's tab says which subagent work its Codex and Muse models are for, when the tier's name does not.
- **More default keywords:** planning, reviewing, refactoring, investigating, debugging, typos, renaming and formatting. Tiers you have saved keep their own.

## 1.3.2

The first four fixes are by @stevenvo780 (#8, #9, #10, #11).

- **A new delegate waits while its provider is still loading.** Right after the daemon starts, providers have not reported their permission modes, so a Full access chat could start in the provider's default mode. Auto now waits for them for up to 30 s, and skips a model found unavailable after the wait. If the modes do not arrive, Full access and Plan skip that model and say why. An Ask chat waits for up to 10 s and then starts as before. A provider that has already loaded is treated as before.
- **Auto is never its own delegate.** Auto does not route to itself, but another plugin could change a delegate's provider to Auto, and each one then made another. Such a delegate now fails to open, so switching an existing delegate with route metadata to Auto fails too.
- **A delegate keeps the instructions and tools of a chat created on Auto.** Its system prompt and MCP servers did not reach the model that does the work. New delegates now get them. A chat switched to Auto without a creation record is unchanged, and so is a route whose provider cannot take the servers, which says so.
- **The chat summary is sent ahead of your message.** It came after the message and its attachments. Auto now sends it as chat history, which Paseo 0.22.3 places first; ahead of a slash command it stays last. The message being sent also stays out of the summary when what Auto received differs from the chat's row, such as with a text attachment.
- **A message right after a restart keeps the chat's thinking level and earlier session.** While the providers were loading, a chat that went back to a model started a new session at the model's default thinking.

## 1.3.1

- **A chat that hits Claude's 5-hour limit now resumes on another model.** With **Resume automatically after quota exhaustion** on, Auto recognised only some names for a used-up limit. Claude's "You've hit your 5-hour limit" was not one of them, so the turn stopped. Any plan limit now counts, as does running out of usage credits; rate, context and fast-mode limits still do not.
- **A resume after a long turn reads usage again.** It used the reading from the turn's start, and once that was over 15 minutes old no model qualified.
- **A quota failure missed while reconnecting is resumed too**, instead of only being reported.

## 1.3.0

Found by reading back three weeks of real routing history.

- **Handoff summaries keep your messages.** A summary was built from the chat's last 80 rows, and in a busy chat those could all be tool calls, so the new model got none of your recent requests. Auto now reads back until the summary is full, and keeps your messages first, then replies, then tool calls.
- **Going back to a model reopens its session.** A chat that returns within 24 hours to a model it ran on, at the same thinking level, continues that session with its full history and a summary of only what it missed, instead of starting blank.
- **No switch question for a limit that resets within the hour.** The chat stays, and the warning says when: `which resets in 40 min`. Above 97% Auto still asks.
- **The harder-tier check no longer holds up messages for nothing.** It is skipped when no helper is ready, sees the previous request for context, and pauses for five messages after three checks in a row that changed nothing, unless keywords point to a harder tier.
- **A classifier helper that waited too long is no longer treated as warm.** Paseo stops idle runtimes after an hour, after which the first question often missed the short deadline. Such a helper is replaced when a chat opens, or gets the longer deadline.
- **A classifier helper that fails to start is tried again**, up to three times, and one that hangs is given up after 45 s.
- **A local routing log** in `plugin-data/auto-router/routing.jsonl` records decisions and timings, never message text.
- **New description:** "Routes each chat to a fast or strong model by its first message, and can move it when quota runs out or the work gets harder."
- Stopping a chat while an approved switch was starting left the new model's chat open; it is now archived.

## 1.2.0

Optional routing for existing chats. Every new option is off by default, in a new **Existing chats** section; with the defaults Auto still picks a model once per chat and keeps it there.

- **Ask before changing the model of an existing chat.** A new **Existing chats** section, off by default: Auto can offer another model in the same tier when the current one is over its usage limit, and, with a model classifier, check after a chosen time without messages whether a follow-up starts a new task. The message waits while you keep the model, switch with a chat summary, or cancel it. Thanks to @LK59 (#4).
- **Resume once after quota exhaustion.** With **Resume automatically after quota exhaustion** on (off by default, under **Existing chats**), a turn whose model reports an exhausted quota continues once on another model in the same tier with a recent usage reading below its limit. The new model gets a chat summary and the interrupted request, and is told to inspect the workspace before continuing. Rate limits and other errors are reported as before. Thanks to @LK59 (#5).
- **Move to a harder tier when a message needs it.** With a model classifier, longer follow-ups in a chat below the top tier can be checked against the tiers above it. Auto asks first, or with **Switch automatically** moves on its own, only when the classifier is clearly sure; doubt, errors and a 4 s timeout keep the model, and a tier you decline is not suggested again in that chat. Tiers higher in the list count as harder. Thanks to @LK59.
- **A message typed while a resume starts is refused, not lost.** For the few seconds before the new model takes over, a follow-up went to the exhausted one, which nobody was listening to. It now gets "Auto is still working on the previous message", so it can be sent again.
- **A switch you approve never loses the message.** If the chat summary cannot be built, the message goes to the new model without one and the chat says so, as with `/reroute`. If the new model cannot start, the message stays on the current model with a warning.
- **Model rows no longer collapse with theme plugins.** A model row's on/off switch was React Native's, which renders a hidden checkbox on web. Chat Polish takes the box around any input on a Settings page for a text field and forces it to 32 px, so the second and later rows were squashed and drawn over each other. The switch is now drawn like Paseo's own, without an input.
- **The inactivity check and the move to a harder tier are greyed out with Keywords only**, say they need a model classifier, and keep their values for when you turn one on. Longer intervals read as days.

## 1.1.0

- **Antigravity permissions work.** Auto no longer mistakes Antigravity for Codex, so it stops sending Codex-only options (`plan_mode`, `service_tier`) that Antigravity rejected and that kept Gemini models from starting. Ask uses Antigravity's approval-gated mode; Auto-review, which Antigravity lacks, falls back to Ask, not Accept edits. Thanks to @LK59 (#1).
- **Antigravity quota pools.** Gemini and Claude/GPT models on Antigravity are checked against their own usage windows for skipping, headroom ranking, rerouting and warnings, so a full Gemini quota no longer makes Auto skip Claude Opus. Reports with only provider-wide usage still work. Thanks to @LK59 (#2).
- **Model rows no longer overlap.** With several models in a tier, long model names were squeezed beside the row's buttons and wrapped mid-word, and the buttons wrapped unevenly from row to row. Each row now shows its position, the model's name on its own line, the provider and thinking level, and its usage, with the buttons in a fixed column. **Remove** is under **Edit**, and when a row is narrow ↑/↓ move there too. A model that is off is dimmed, and "over the limit" appears once, in the warning colour.
- The **Most usage headroom** hint now says it compares models, not providers.

## 1.0.2

Listing refresh; no code changes.

- **New media in the dark theme:** a hero image, an 82-second captioned demo video and five screenshots, all from real Claude Code and Codex chats on a sample project.
- **Shorter description:** "Routes each chat to a fast or strong model by its first message, and keeps the chat there."
- **Rewritten overview:** a concrete example and three steps on how routing works come first; setup, data and limits are unchanged.

## 1.0.1

- **No upper bound on Paseo.** `requirements.paseo` is now `>=0.19.0`, so a new Paseo release no longer needs a plugin update before it can load Auto. 0.19.0-beta.1 still matches. Tests on older Paseo found 0.19 is the lowest that works: on 0.18 a chat loses its history across a daemon restart and switching a chat to Auto fails.

## 1.0.0

Release readiness: safety, isolation and recovery.

- **Patterns cannot stall the daemon.** Tier patterns run with a 50 ms limit per message. A pattern that takes longer, such as `(a|a)*$` or `\w*\w*!` on a long line, counts as no match and the route note says so. Before, the static check let such patterns through and one could block every chat for minutes.
- **Try it checks patterns on the daemon.** The app no longer runs your patterns; it asks the daemon, which can stop a slow one.
- **Keywords ignore code.** Fenced code blocks and `inline code` are left out of keyword and pattern matching, so a pasted log that says "debug" or "format" no longer picks the tier.
- **The classifier keeps chats apart.** Each question gets a helper session of its own, archived after its answer. Before, one helper answered up to 20 questions, so earlier chats' first messages were in its context. One helper waits for the next question, warmed up with a fixed prompt that holds no chat text, so its answer is still quick; that is one extra tiny request per classified chat. Try it uses its own helper and no longer replaces the one serving chats.
- **A question with no warmed-up helper gets 15 s** instead of 8 s, and the route note says `while it started`.
- **Watchdog for running turns.** A delegate deleted or archived mid-turn ends the turn with a clear failure, and a turn whose end Auto missed ends once the delegate is idle twice in a row, so the chat no longer shows it is working until Stop.
- **A lost delegate is detected by what Paseo reports, not by error text.** Any other error is shown and no replacement is started.
- **Opening the settings saves nothing.** A fresh install offers **Use <provider>** instead of silently putting a provider on Medium.
- **Paseo range bounded** to `>=0.19.0-beta.1 <0.20.0`, with a weekly CI run on the newest Paseo beta.
- The provider and the settings screen are split into smaller modules; behaviour is otherwise unchanged.

Earlier versions are described in the Git history.
