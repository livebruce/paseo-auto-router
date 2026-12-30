# Auto Router

Auto is one provider in Paseo that sends each chat to a real model. These are the words for what it chooses, what does the work, and how well a choice turned out.

## Language

### Choosing

**Tier**:
A named level of work, such as Simple or Complex, with an ordered list of models. Tiers are ranked, so one can be harder than another.
_Avoid_: Level, class, route

**Classifier**:
The optional model that picks a **Tier** when keywords leave it open.
_Avoid_: Judge, router model

**Auto's choice**:
A **Tier** picked by Auto itself: for a chat's first message on Auto (including after it returns from another provider), a new task, or an automatic move to a harder tier. One chat can have several.
_Avoid_: Route, decision, chat

**Build tier**:
The **Tier** whose model builds a plan once the user approves it. A move there is neither **Auto's choice** nor a **Correction**.
_Avoid_: Implementation tier, cheap tier

### Doing the work

**Delegate**:
The agent that does a chat's work on the model Auto chose. It holds the user's work, so Auto never deletes it.
_Avoid_: Worker, child agent, subagent

**Helper**:
A hidden agent that answers one **Classifier** question and is then finished. It holds nothing the user made.
_Avoid_: Classifier agent, delegate

### Judging a choice

**Turn outcome**:
How one turn ended: completed, failed or stopped. It is a fact about the turn, not a verdict on the **Tier**.
_Avoid_: Result, success

**Correction**:
The user's first move to a different **Tier** after **Auto's choice**, made or accepted within the first 3 messages. It goes up or down, and is the only evidence that Auto chose wrongly.
_Avoid_: Miss, error, override

**Work grew**:
The user's first move to a harder **Tier** after **Auto's choice**, made or accepted later than a **Correction** would be. It does not count against the choice.
_Avoid_: Late correction, escalation
