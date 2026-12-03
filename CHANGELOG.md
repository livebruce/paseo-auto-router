# Changelog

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
