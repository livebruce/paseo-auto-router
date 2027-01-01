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
A **Tier** picked by Auto itself: for a chat's first message on Auto (including after it returns from another provider), a new task, or an automatic move to a harder tier. An easier tier after a pause is only ever offered, so it is the user's choice. One chat can have several.
_Avoid_: Route, decision, chat

**Build tier**:
The **Tier** whose model builds a plan once the user approves it. A move there is neither **Auto's choice** nor a **Correction**.
_Avoid_: Implementation tier, cheap tier

**Quota**:
An allowance of use that a provider gives, which one or more models draw on. Antigravity has two: one for Gemini, one for Claude and GPT.
_Avoid_: Usage limit (that is the point at which Auto skips a model), balance, pool

**Balancing**:
Choosing the **Quota** with the most left per day until it resets, so that none goes unused. One whose short window would soon be full goes last.
_Avoid_: Load balancing, most headroom, round robin

**Recovery**:
Continuing a chat on another model in its **Tier** because the current one is over its usage limit or ran out of **Quota**, or its provider failed. It is neither **Auto's choice** nor a **Correction**.
_Avoid_: Failover, resume, fallback (that is the next model tried when one cannot start)

**Maker**:
The company that made a model, whichever provider offers it. Claude on Antigravity is still Anthropic's.
_Avoid_: Provider, vendor, lab

### Doing the work

**Delegate**:
The agent that does a chat's work on the model Auto chose. It holds the user's work, so Auto never deletes it.
_Avoid_: Worker, child agent, subagent

**Helper**:
A hidden agent that answers one **Classifier** question and is then finished. It holds nothing the user made.
_Avoid_: Classifier agent, delegate

**Reviewer**:
An agent on a model by another **Maker** than the builder's, which reads a copy of the changes once and reports findings. It never changes the user's files.
_Avoid_: Judge, critic, delegate

**Cross-review**:
One pass of a **Reviewer** over a set of changes, after an approved plan was built, after a long turn when the user accepts the offer, or when the user asks.
_Avoid_: Audit, second round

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
