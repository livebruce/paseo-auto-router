# One setting controls Recovery

Quota and outages had three settings in two shapes: a switch for asking before a follow-up, a switch for resuming after quota ran out, and Off/Ask/Automatic for outages. They are now one Off/Ask first/Switch automatically choice, because all three answer the same question: may Auto move a chat to another model when the current one cannot carry on?

The cost is that automatic switching can no longer be chosen for one cause and asking for another. Asking before a follow-up stays a question even in automatic mode, since nothing has failed yet.

The three old values remain in the saved document, written to match the new one, and the settings version was not raised. A raised version would make the settings unreadable to 1.7.1 after a rollback.
