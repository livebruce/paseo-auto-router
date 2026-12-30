# Auto routing: what others do, and what to improve here

Researched 2026-12-29 against Auto router 1.3.2. Product claims come from each vendor's own docs or repository. Savings figures are the vendors' own and were not checked. "Tested" means it was run against this checkout; "read" means it comes from the source or docs only.

**Implementation status** — 1.3.3 shipped R1–R4. 1.4.0 shipped R7 and adopted `cancel()` and `delete()` from R5. 1.5.0 adopted `applyConfig()` and shipped R6. The 1.7.0 release branch implements R8 and R9. The comparison and findings below reflect 1.3.2.

## Summary

1. **Two bugs affect Chinese and Japanese users now.** Keywords do not match inside CJK sentences, and the harder-tier check never runs on them.
2. **Paseo 0.23 removes four limits this README documents.** The SDK gained `cancel()`, `delete()`, `applyConfig()` and `buildForkContext()`.
3. **The largest missing feature is moving down a tier.** Auto can move a chat to a harder tier but never offers a cheaper one. The best evidence found favours strong-to-cheap handoffs over cheap-to-strong ones.
4. **Auto cannot tell whether its choices were good.** The log has decisions but no outcomes, so tiers are tuned by guesswork.
5. **Keeping a chat on one model is right.** Do not add per-message model switching.

## How the plugin compares

Yes = documented; Part = limited; No = absent here; — = not found in the pages read, which does not prove it is missing.

| Feature | Auto router 1.3.2 | Seen in |
| --- | --- | --- |
| Difficulty tiers | Yes | [LiteLLM][ll], [Warp][warp], [Copilot][cop], [Kilo][kilo] |
| Keywords plus a model classifier | Yes | [LiteLLM][ll] |
| Keeps a chat on its model | Yes | [Warp][warp], [Kilo][kilo], [OpenRouter][or]; opt-in in [LiteLLM][ll] |
| Choice based on subscription usage left | Yes | — |
| Says in the chat why a model was chosen | Yes | [OpenRouter][or] (metadata), [LiteLLM][ll] (logs); [Grok Build, formerly Cursor][cur] hides the model by default |
| Dry run in settings | Yes | [LiteLLM][ll] |
| Skips models that cannot read images | Yes, within a tier | [LiteLLM][ll] (also moves up a tier) |
| Resume after a failure | Part: used-up quota only | [Factory][fac] (provider failover), [Claude Code][cc] (overload), [Claude Code Router][ccr] |
| Subagent routing | Part: a prompt instruction, three providers | [oh-my-openagent][omo] (task categories with fallback chains) |
| Strong model plans, cheaper one builds | **No** | [Claude Code `opusplan`][cc] |
| Moves up when the model is stuck | **No** | [Factory][fac], [LiteLLM][stall], [OpenRouter Auto Code][code] |
| Raises thinking before changing model | **No** | [OpenRouter Auto Code][code] |
| One cost-or-quality control | **No** | [Grok Build][cur], [Copilot][cop], [OpenRouter][or], [Kilo][kilo] |
| Routes by kind of work, not only difficulty | Part: custom tiers | [Warp][warp] (plain-language rules), [Grok Build][curb] (domain and task) |
| Checks the context window | **No** | [LiteLLM][ctx] (opt-in since [v1.104][hist]) |
| Cost, savings or outcome reporting | **No** | [LiteLLM][eval], [Claude Code Router][ccr] |
| Several models draft and review one answer | **No** | [Copilot Fusion][fus] |

Auto's clearest strengths are usage-aware choice across subscriptions, working across different agent apps, and explaining itself in the chat.

## What the evidence says

- **Handoff direction matters.** [AgentBaton][baton] found cheap-to-strong handoffs generally did worse than using the strong model throughout, with little or no saving. Strong-to-cheap handoffs at a suitable point largely kept accuracy at much lower cost. For cheap-to-strong moves, giving the new model a log file to inspect usually matched or beat putting the history in its context.
- **Routers do not beat the best model.** [RouteMatrix][rm] ran 28 routers on 19 model pools. Leaving the best model lost tasks. Within one vendor's tiers, routing was a predictable trade of tasks for money. Adding a model helped only when it was stronger than all the others.
- **Track records help.** [Agent-as-a-Router][aar] reports a 15.3% relative gain from giving an LLM router per-task-type performance statistics.
- **Switching costs cache.** [Copilot][cop] and [OpenRouter][or] both hold back from switching for this reason.

Caveat: these are benchmark tasks on API pricing, and AgentBaton's cheap model was Qwen 3.8 27B. Your subscriptions and models differ, so treat them as direction, not forecasts.

## Defects found

| # | Problem | Evidence |
| --- | --- | --- |
| D1 | A CJK keyword matches only when it stands apart. `重构` misses `请重构这个模块`, and `review` misses `请review这段代码`; `请 review 这段代码` works. | Tested. `matchesKeyword` in `plugin/shared/routing.ts` treats every letter as part of the word. |
| D2 | The harder-tier check never runs for most CJK messages. It needs 6 words split on spaces, and a 63-character Chinese request counts as 1. | Tested the count; read `proposeEscalation` in `plugin/server/auto-provider.ts`. |
| D3 | An incidental word beats the task. "Fix the typo in the design doc" and "Don't refactor anything, just rename foo to bar" go to Complex. Keywords also skip the classifier, even when two tiers match. | Tested with default tiers. |
| D4 | Common word forms miss: "reviewing the auth flow" and "debugging a crash" match nothing. | Tested. |
| D5 | On Codex and Muse, tiers named `复杂` or `Frontier` get no level for subagent routing. | Tested `tierLevel` in `plugin/shared/subagents.ts`. |
| D6 | The harder-tier check can cost 4 s for nothing. On this machine 2 of 4 checks hit the 4 s limit; the other two took about 2.1 s. | Local routing log, 17 events; too few to generalise. |

## Recommendations

Size: S is one module, M is several modules with tests, L needs a design first.

### First: fix and simplify

| # | Change | Size |
| --- | --- | --- |
| R1 | **Fix CJK matching (D1, D2, D5).** Treat Han, kana, Hangul and Thai characters as word boundaries, use characters rather than words for the length check in those scripts, and add a **Level** setting to tiers instead of guessing it from the name. | S |
| R2 | **Ask the classifier when keywords conflict (D3).** If more than one tier matches and a classifier is on, let it decide. One clear match stays instant. LiteLLM's [`hybrid`][hist] mode works on the same idea. | S |
| R3 | **Match simple word forms (D4)**, or add `reviewing`, `debugging` and similar to the defaults. | S |
| R4 | **Pause the classifier after timeouts (D6).** After two in a row, skip the optional checks for a few minutes. LiteLLM uses a [30 s circuit breaker][ll]. | S |
| R5 | **Use the Paseo 0.23 SDK when present.** See below. | M |

What R5 replaces. These methods are absent from `@getpaseo/client` 0.22.4 and present in 0.23.0, so keep the current path as a fallback for `>=0.19.0`:

| New method | Today's workaround |
| --- | --- |
| [`cancel()`][sdk] | Stop calls `reload()`, which closes and reopens the session |
| [`applyConfig()`][sdk] | A thinking change restarts the model with a summary |
| [`delete()`][sdk] | Each classified message leaves an archived helper |
| [`buildForkContext()`][sdk] | Possible replacement for part of the handoff builder; compare quality first |

`applyConfig()` needs a live check per provider, because a provider can refuse a change. [`docs/discussion-draft.md`](discussion-draft.md) should drop its request for an interrupt. Its other request still stands: `ProviderConnectRequest` in 0.23.2 has no Paseo API or agent ID.

### Next: the features that matter most

| # | Change | Why | Size |
| --- | --- | --- | --- |
| R6 | **Plan on a strong model, build on a cheaper one.** When a chat leaves Plan, offer a build tier with the plan in the handoff. Off, Ask or Automatic, like the harder-tier option. | Fits AgentBaton's findings and `opusplan`, but works across providers. Auto already has a Plan control to trigger it. | M |
| R7 | **Record outcomes and show them.** Add keyword or default reason, tokens, cost when reported, duration, failure and Stop to the log. Add a screen with chats per tier, classifier time and failures, and moves up or down. | A manual `/reroute` to a harder tier is a free sign of a wrong choice. The data already passes through `usageOf`. | M |
| R8 | **Raise thinking before switching model.** For a harder message, offer higher thinking on the same model first. | Keeps the conversation, if `applyConfig()` works live. Depends on R5. | M |
| R9 | **Handle overload, not only quota.** On an explicit overload or outage, offer another model once, and avoid the failing one for a few minutes. | Today only quota errors qualify, by design. A turn may have changed files already, so reuse the quota path's "inspect the workspace first" step. | M |
| R10 | **One "Optimize for" control:** Save usage, Balanced, Best quality. It would set the default tier, how readily chats move up, and the usage limit. | Four products surveyed offer one. With subscriptions, "cost" here should mean usage left. | M |

### Later: worth a prototype

| # | Change | Size |
| --- | --- | --- |
| R11 | **Notice a stuck model.** Suggest a harder tier after the same tool call repeats or fails 3 times in the last 6, [LiteLLM's defaults][stall]. Auto already relays every tool call. Only suggest: AgentBaton is a warning against automatic upward moves. | M |
| R12 | **Give the new model a full transcript file** beside the summary, for it to search when needed. Check privacy and cleanup first. | M |
| R13 | **A delegate tool** that takes a kind of work and picks the model, so routing is enforced rather than requested. [Plugin tools][tools] may also reach Copilot, Cursor and Kimi, which still get no plugin prompt; verify that. | L |
| R14 | **Per-project overrides**, such as a different default tier for one repository. Factory offers [routing guidance by codebase area][fac]. | M |
| R15 | **Check the context window before a move**, so a long summary does not go to a small model. | S |

## What not to build

- **Per-message model switching.** It loses cache and context, and AgentBaton expects it to face "steep hurdles".
- **A self-learning router.** This log holds 5 chats in six days. The products that learn have far more: Grok Build's dataset has [hundreds of thousands of turns][curb]. Do R7 first and let people tune by hand.
- **Draft-and-review with several models.** Copilot Fusion itself uses [one model for most turns][fus], and extra models spend the quota Auto is meant to protect.
- **More tiers or models by default.** RouteMatrix suggests extra models rarely help.

## Suggested releases

1. **1.3.3:** R1 to R4. No new settings except the tier level.
2. **1.4:** R5 and R7. R7 comes before new routing so its effect can be measured.
3. **1.5:** R6, then R8.
4. After that, use the R7 data to choose between R9, R10 and R11.

## Gaps in this research

- No router was run side by side with this one.
- The new SDK methods were read, not tried on a live daemon.
- Grok Build, Factory, Kilo and Copilot do not publish their routing code.
- User demand was not measured. This repository has one issue, and its three requests shipped in 1.2.0.

[ll]: https://docs.litellm.ai/docs/proxy/auto_routing
[hist]: https://docs.litellm.ai/docs/auto_router/feature_history
[stall]: https://docs.litellm.ai/blog/auto-router-stall-escalation
[ctx]: https://docs.litellm.ai/blog/auto-router-more-routing-configurations
[eval]: https://docs.litellm.ai/docs/auto_router/evaluate
[or]: https://openrouter.ai/docs/guides/routing/routers/auto-router
[code]: https://openrouter.ai/docs/guides/routing/routers/auto-code
[warp]: https://docs.warp.dev/agents/inference/custom-routers/
[cur]: https://cursor.com/docs/cursor-router
[curb]: https://cursor.com/blog/how-cursor-router-works
[cop]: https://docs.github.com/en/copilot/concepts/models/auto-model-selection
[fus]: https://docs.github.com/en/copilot/concepts/models/copilot-fusion
[kilo]: https://kilo.ai/docs/code-with-ai/agents/auto-model
[fac]: https://factory.ai/product/router
[cc]: https://code.claude.com/docs/en/model-config
[ccr]: https://github.com/musistudio/claude-code-router
[omo]: https://github.com/code-yeongyu/oh-my-openagent/blob/dev/docs/guide/agent-model-matching.md
[baton]: https://arxiv.org/abs/2610.35959
[rm]: https://arxiv.org/abs/2612.09311
[aar]: https://arxiv.org/abs/2606.22902
[sdk]: https://paseo.sh/docs/reference/sdk
[tools]: https://paseo.sh/docs/reference/plugins
