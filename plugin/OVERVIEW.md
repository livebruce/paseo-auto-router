# Auto router

Adds an **Auto** model to the model picker. Auto reads the first message of a chat, picks a provider from your routing rules, and keeps the whole chat on that provider. Follow-ups, images, attachments, approvals and Stop go to the same delegate. The delegate also appears as a subagent of the chat, so you can open it and see everything it did.

- **Rules:** regular expressions checked against the first message, tried in order, then a default, then fallbacks.
- **Fallback before sending only:** if a provider cannot start, Auto tries the next one. Once a message has been sent, Auto never sends it again elsewhere.
- **`/reroute [provider/model] [instructions]`** moves the chat to another provider. The new provider gets a bounded summary of the conversation, in the same format as Paseo's own provider switch.
- **Text-only targets** are skipped for messages with images.

Configure it in **Settings → Plugins → Auto router**, or run **Configure Auto routing** from the Command Center.
