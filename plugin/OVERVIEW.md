# Auto router

Adds an **Auto** model to the model picker. Auto reads the first message of a chat, sorts it into a tier, and keeps the whole chat on that tier's model. Follow-ups, images, attachments, approvals and Stop go to the same delegate. The delegate also appears as a subagent of the chat, so you can open it and see everything it did.

- **Tiers:** Simple, Medium and Complex to start, renameable, up to 5. Each has keywords, matched as whole words in any case, and up to 5 models chosen from dropdowns of your enabled providers and models, with a thinking level where the model has one. Chats that match no keywords go to the default tier.
- **Fallback before sending only:** if a model cannot start, cannot read an attached image, or its provider is over your usage limit, Auto tries the next model in the tier. Once a message has been sent, Auto never sends it again elsewhere.
- **Quota aware:** each model shows its provider's usage, and Auto skips models above your limit (90% by default) while another has room.
- **`/reroute [tier | provider/model] [instructions]`** moves the chat to the next model, another tier, or a specific provider. The new model gets a bounded summary of the conversation, in the same format as Paseo's own provider switch.
- **Try it:** type a message in the settings to see where Auto would send it.

Configure it in **Settings → Plugins → Auto router**, or run **Configure Auto routing** from the Command Center.
