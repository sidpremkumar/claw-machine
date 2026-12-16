<p align="center"><img src="docs/logo.png" alt="claw-machine mascot: a cute fox-cat in a headset and hoodie at a claw machine, the claw hovering over a small, a medium and a big robot" width="260"></p>

<h1 align="center">claw-machine</h1>

<p align="center"><i>Drop a prompt in, the claw picks the model.</i></p>

**Stop running Opus for everything.** claw-machine is a Claude Code mod that picks Haiku, Sonnet or Opus, and an effort level, for every prompt and every subagent. It sends quick questions to Haiku, everyday edits to Sonnet, and hard, risky or architectural work to Opus. When it gets one wrong, you tell it in two keystrokes (`!up`) and it learns.

It runs inside Claude Code on your existing login: no proxy, no API key, no server. Everything it learns is a plain file on your machine that you can read and edit.

![How claw-machine picks a model for each prompt](docs/how-it-works.png)

<sub>The diagram's source is [`docs/how-it-works.excalidraw`](docs/how-it-works.excalidraw). Open it at [excalidraw.com](https://excalidraw.com) to edit it.</sub>

## Install

You need Claude Code 2.1.332 or later (the version it is tested on). At the prompt of a terminal session:

```
/plugin install claw-machine --marketplace sidpremkumar/claw-machine
```

Answer `y` to add the marketplace, then pick a scope (user scope routes every session). The mod is active right away.

From a shell:

```bash
claude plugin install claw-machine --marketplace sidpremkumar/claw-machine
```

In the Claude desktop app, where `/plugin` doesn't run: click **+** next to the prompt box, then **Plugins** → **Add marketplace** with `sidpremkumar/claw-machine`, then **Add plugin**.

To turn it off for one session, type `/router off`. To turn it off everywhere, set `ROUTER=off` in your environment.

## The tiers

| Tier | Model | Effort | For |
| ---- | ----- | ------ | --- |
| T0 | Haiku | low | questions, lookups, explanations, one-line changes |
| T1 | Sonnet | medium | everyday edits: fix, add, rename, write a test |
| T2 | Sonnet | high | multi-file work, debugging, investigation, a pasted stack trace |
| T3 | Opus | high | design and architecture, anything the risk floor flags |

A skill or other slash command that asks the model (`/triage-ticket ABC-123`) is routed on its arguments and name, and never below Sonnet, since a skill runs a playbook of several steps. `/compact` and the router's own commands are not routed. An answer to a prompt the router didn't route says `not routed` in its footer.

## How it picks

![The six steps a prompt goes through to get its model](docs/how-it-picks.png)

Every prompt goes down a ladder. The first step that decides wins, and two safety steps can still change the answer at the end.

1. **Overrides.** `!opus <prompt>` (or `!haiku`, `!sonnet`) pins one prompt. `!pin sonnet` pins the session, and so does choosing a model with `/model`. `!unpin` resumes routing.
2. **Your keyword rules.** Regexes in `rules.json` that send matching prompts to a tier, such as `\b(terraform|helm)\b` → T3.
3. **Your past corrections.** If a prompt shares at least half its content words with one you corrected, it gets the tier you chose.
4. **Heuristics, then the Haiku judge.** A fast classifier scores the prompt's shape (a question, an edit, wide scope, design talk, its length, a pasted stack trace). When it isn't sure, or a past correction comes close, a quick Haiku call decides. The judge sees short summaries of your closest corrections as examples, so a prompt asking for the same kind of work in different words still gets the tier you chose. The judge grades the action asked for now, not the topic: reading, explaining, summarising, making a PR from finished work or checking status in infra, auth or prod code is routine, while changing infra, IAM, secrets or production is the hard tier. If Haiku takes longer than 3 seconds, the heuristics' answer stands. Messages the app injects rather than you typing them (a finished background task, a CI or session event: a prompt that starts with `<task-notification`, `<ci-monitor-event` and the like) skip the judge and use the heuristics.
5. **Risk floor.** Fixed patterns that force Opus: IAM and auth, secrets and `.env`, Terraform and other infrastructure code, changes aimed at prod, `rm -rf` and `--force`, migrations, compliance terms, network config. It checks your prompt and the files and commands touched this turn, meaning files Claude wrote to and commands that are not read-only (reading `infra/main.tf` or running `git show` doesn't carry into your next prompt, so "thanks" after reading Terraform doesn't go to Opus). It can only raise a tier, never lower it, and no model is involved. Your own pin wins over it.

   Everyday words (`role`, `policy`, `auth`, `token`, `schema`) fire the floor only when the same text also names infrastructure (AWS, IAM, Terraform, Kubernetes, a cluster…) or, for `schema`, a database change (a migration, `ALTER`, a dropped column, prod). Specific words such as `iam`, `rbac`, `jwt`, `secret`, `vault` and `terraform` still fire alone. An existing `rules.json` holding the old bare words is updated when it loads; a pattern you wrote yourself is left alone.

   The `prod` pattern asks for a change aimed at prod, not the word: an action verb followed by `to`, `in`, `on`, `into`, `against` or `from prod` (not after a negation such as "don't touch prod"), `prod` followed by deploy, database, config, cluster, env, secret and the like (`PROD_ENV` included), `deploy:prod`, or a command flag such as `--profile prod` or `-n prod`. Messages an app relays on its own (a task notification, a PR-watch update, a delegated task's report, an agent status notice from a board app) don't fire it. The router's own footer lines (`↳ T3 · Opus · … · risk floor: …`), which a relayed agent reply carries, are left out of the text the floor, the heuristics, the judge and the handoff rules read, so the router's own output never routes the next prompt.
6. **Switch guard.** Changing models mid-conversation means the new model reads the whole context with no cache. Past 60k tokens, the router won't switch to a cheaper model, and won't move up just one tier. Effort-only changes (T1 ↔ T2) always go through. The first prompt after a compaction is exempt: every model starts that one on a cold cache anyway, so it goes to whatever model the prompt calls for. So is a prompt that follows an idle gap longer than `idleColdMs` (5 minutes): the prompt cache has expired by then, and the footer says `idle 12m (cache expired), so no switch guard`.

   When the guard keeps a pricier model for work it would have sent somewhere cheaper, and the chat is at least `delegateMinTokens` (150k) long, the router asks the main model to **hand work with several steps to a subagent**. A subagent starts with an empty context, so its tool calls run on Sonnet or Haiku with a small context, instead of rereading the whole long conversation on Opus at every step. Questions, acknowledgements and status checks (work that would have been Haiku) are answered directly, with no note, and so are messages an app relays on its own: a task notification, a PR-watch update, a delegated task's report or an agent status notice gets no note. The note tells the main model to keep small edits (under about 20 lines) in files it already has in context, because those are cheaper than writing a brief. For work that would have run on Sonnet at high effort (changes across several files, a refactor, debugging) the note is firmer: hand it off before starting, and keep only a tool-free answer or a single small edit. For bigger work the brief carries the goal, the files, the decisions already made and the commands that check the work. The subagent is asked for a report of at most 30 lines (what was done, files touched, commands run and their results, open questions), must not start subagents of its own, and gets a message for any follow-up on the same work instead of a new subagent. Subagents started during that prompt are routed as usual, except that a heuristic or judge guess is capped at the tier the prompt would have had; your rules, your corrections and the risk floor still decide when they apply. The footer says so (`switch guard: no downgrade at 275k context; asked it to hand routine steps to a Sonnet subagent · subagents: general-purpose Sonnet`). Turn it off with `delegateWhenGuarded: false`.

   **The other way round.** A long chat running below Opus (at least `delegateMinTokens`) that gets a prompt the ladder sends to Opus, because of the risk floor, the judge or a rule, is **not** switched: a switch would rewrite the whole context into Opus's cache. It stays on its model, and the main model is asked to hand the risky or hard part (the change itself, or the design decision) to a subagent on Opus, not to make it itself, and to review the report. Reading, explaining and small non-risky changes stay with it. Subagents started during that prompt move up to Opus (a floor, not a cap; read-only Explore agents are left alone, and a model Claude named for one is raised too). The decision keeps its source (risk floor, judge…) and its footer reads like `risk floor: iac:terraform; kept Sonnet at 300k context; asked it to hand the risky part to an Opus subagent`. A shorter chat just switches to Opus, and a pin wins as always. Turn it off with `escalateViaSubagent: false` to switch to Opus instead. As a backstop, if the main model makes the risky change itself anyway (writes a risky file, or runs a risky command that is not read-only), the call goes through and the chat moves to Opus from its next step for the rest of that prompt, with a toast; `handUpBackstop: false` turns that off.

The chosen model and effort are set on every request Claude makes, so the model can change from one prompt to the next.

## Context budgets

Most of what a long session costs is rereading: every call sends the whole conversation again, and cache reads were about 70% of one measured bill, with output only 12%. Calls on a context above 200k tokens, in main chats and in subagents, were over half of it. So the router keeps contexts from growing without limit, and does it by asking, never by cutting anything off.

- **Main chat.** When the context reaches `budget.mainTokens` (200k), and again at each further `budget.mainEvery` (300k, 400k…), the next prompt carries a note: the chat is about Nk tokens, every call rereads it, finish what was asked and end the answer with a short handoff note (goal, current state, files, decisions, next steps) and suggest `/compact` or a fresh session with that note. A toast says so too. Each step fires once, and starts over if the context shrinks (after a `/compact`). Automated prompts (task notifications) and a router that is off get nothing. The router does not compact unless you turn on `budget.autoCompact` (below).
- **Subagents.** The delegation note tells the main model to brief the subagent to report back before its context reaches about `budget.agentTokens` (150k); a bigger task should stop and report what is left. A routed subagent whose context passes that limit is told once, in the result of its next tool call, to finish the step in hand and return its report now, listing what is undone.
- **Auto-compact (opt-in).** With `budget.autoCompact: true`, a main chat that has reached `budget.compactTokens` (250k) is compacted for you, with instructions to keep the goal, state, files, decisions, open questions and next steps. It is off by default because a summary can drop details. It runs only between turns, just after an answer (`session.compact` rejects while a turn runs), never after an aborted or failed turn, an automated prompt, while a subagent is running, or with the session pinned. One attempt per turn; if it fails nothing more happens. In headless apps (such as T3 Code), where `session.compact` is refused, the router runs `/compact` with the same instructions instead, once, and the host compacts in a turn of its own. With auto-compact on, the main-chat nudge waits for `budget.compactTokens` too: there is no handoff note at 200k, and at the limit the prompt note says the chat will be compacted after the answer instead of asking for one. A pinned session, which is never auto-compacted, keeps the nudge.
- `/router stats` counts all of it (`budgets: main chat nudged 4 times · 2 subagents told to wrap up · compacted 1 time`). Turn all of it off with `budget.enabled: false`.

## Handoff rules: work that belongs on a set model

Some work runs fine on a cheaper model, whatever the session is on. A **handoff rule** names that work and its tier. It ships with one: **resolving merge conflicts → Sonnet, high effort**.

- If the session runs on a **pricier** model (pinned to Opus, or kept there by the switch guard), the main model is told that your settings send this work to Sonnet. It hands the hands-on steps to a Sonnet subagent with a self-contained brief, then answers from the report. It keeps the work only when the rule's exception holds: for merge conflicts, both sides rewrote the same logic in incompatible ways, the fix needs a design decision, or it depends on context a brief can't carry.
- If the session would run **cheaper**, the prompt is raised to the rule's tier, so Haiku never resolves a conflict.
- A per-prompt pin (`!opus fix the conflicts`) or the risk floor overrides the rule.

Rules live in `rules.json` under `handoff`, so you can edit the default or add your own:

```json
{
  "match": "\\b(merge|rebase)\\b[^.\\n]{0,40}\\bconflicts?\\b|<<<<<<<",
  "tier": "T2",
  "label": "resolving merge conflicts",
  "brief": "the repository path, the branches involved, the conflicting files, and the commands that prove the result",
  "unless": "both sides rewrote the same logic in incompatible ways"
}
```

`match` is a case-insensitive regex on your prompt. `label` names the work in the note and the footer. `brief` says what the brief must state, and `unless` says when the main model keeps the work. `/router rules` lists them, and `router try "<prompt>"` shows whether one matches.

## Teaching it

When a prompt ran on the wrong model, say so as your next message. Nothing is sent to Claude:

| Type | Means |
| ---- | ----- |
| `!up` / `!down` | the last prompt should have run one tier higher / lower |
| `!up opus`, `!down haiku`, `!wrong T2` | it should have run on that model or tier |
| `!good` | the route was right (reinforces it) |
| `!opus <prompt>` | pin one prompt; a pin above a recent routed prompt counts as a correction of that prompt |
| `!agents` | list this session's subagents, newest first |
| `!agent opus`, `!agent 2 down` | correct the latest subagent, or the second newest |

A correction takes effect at once:

1. The prompt's content words (never its text) are saved with the right tier in `examples.jsonl`. Prompts worded like it route there from now on, in every project.
2. Your next prompt runs on the model you asked for, so "try again" works. That prompt is logged as an ordinary routed prompt with the source `correction`, so it gets its own token counts and tool calls in the stats and `/route`; only the `!up` line itself counts as feedback.
3. Haiku writes a short summary of the task in the background, with no file names, identifiers or values. The judge uses it to recognise the same kind of work in different words.
4. If the prompt has two distinctive words, the router suggests a rule you can accept with one command.
5. After three corrections in the same direction in one project within 30 days, that project's unclear prompts start one tier higher (or lower).

## Subagents

Each subagent gets its own model, chosen from the task Claude writes for it, through the same ladder (your pins and the switch guard don't apply, since a subagent starts with a fresh context).

- **Explore agents** run on Haiku unless one of your rules or corrections says otherwise, or their task names something risky.
- **Mid-run moves.** A subagent below Opus that edits a risky file or runs a risky command moves to Opus for the rest of its run, with a toast. Reads don't count, and the read-only Explore and Plan agents never move. A shell command counts as a read when every part of it is a known read-only one: `ls`, `cat`, `head`, `grep`, `rg`, `find` (without `-delete` or `-exec`), `sed` without `-i`, `jq`, `git show`/`log`/`diff`/`status`, `terraform plan`/`validate`, `kubectl get`/`describe`/`logs`, `helm template`, `aws … describe-*`/`list-*`, `gh pr view` and the like, joined by `&&`, `;` or pipes and with no redirect into a file. Anything unknown counts as a change.
- **Named models.** When Claude or an agent's definition names a model for a subagent, that model is kept. The run is still tracked, so it shows in the footer, `!agents` and the stats, and a correction or the risk floor can still move it. Forks keep the session's model.
- **Corrections** (`!agent opus`) teach the router about subagent tasks. A subagent that is still running switches from its next step. Your own prompts only learn from corrections to your prompts, since Claude words subagent tasks differently from how you write.

## Seeing what it did

- **Footer.** Each answer ends with a dim line naming the model that answered and why, plus the turn's subagents: `↳ T1 · Sonnet · medium · heuristic: edit words · subagents: Explore Haiku ×2`. A `↑` marks a subagent that moved up mid-run. Apps that only show the streamed text (T3 Code) can't draw it, so there the mod adds the line to the end of the reply text itself (configurable with `textFooterEntrypoints`).
- **Status line.** The current route and its reason.
- **`/router`.** The current route, pins and context size.
- **`/router stats`.** Decisions by tier over the last 7 days, the rescue rate per tier (how often you had to move a prompt up: the main quality number), how often the judge runs, risk-floor hits and their top patterns, a subagents line, how often long sessions handed routine work to a subagent or the risky part up to an Opus one, and a [quality table](#did-routing-hurt-quality).
- **`/route [days]`.** The money routing saved: the real tokens of your prompts and subagents priced at the model that answered, against the same tokens on Opus, split by model. Also `/router savings` and `router savings` in a shell. See [How the savings estimate works](#how-the-savings-estimate-works).

`ROUTER_UI=off` hides the footer and the status line.

## Commands

| `/router …` | |
| --- | --- |
| *(nothing)* | current route and why |
| `stats [days]` | decisions, rescue rate per tier, judge rate |
| `savings [days]` (or just `/route`) | estimated money saved against running everything on Opus |
| `up` · `down` · `good` · `wrong <model>` | the same as `!up` and the rest |
| `agents` · `agent [n] <model\|up\|down\|good>` | list or correct subagents |
| `rule <tier> <regex>` | always route matching prompts to that tier |
| `rules` | list rules and the risk patterns, and where to edit them |
| `pin <model>` · `unpin` | pin the session / resume routing |
| `last [n]` | this session's recent decisions |
| `on` · `off` | toggle for this session |
| `reload` | re-read config, rules and examples |

`/effort <level>` pins the effort for the session.

### From a terminal

The `router` CLI reads and writes the same files, so you can correct the last prompt without leaving your shell. It runs on `bun` if installed, otherwise Node 22+.

```bash
git clone https://github.com/sidpremkumar/claw-machine
ln -s "$PWD/claw-machine/bin/router" ~/.local/bin/router
```

```bash
router                    # what it knows, and the last route
router up                 # the last prompt should have been higher
router wrong opus
router agents             # recent subagents
router agent 2 sonnet
router try "fix the flaky terraform plan"   # dry run: what it would pick and why
router rule T3 '\b(terraform|helm)\b'
router stats 14
```

If you use a custom `CLAUDE_CONFIG_DIR`, set it for the CLI too, since each config directory learns separately.

## Did routing hurt quality?

`/router stats` ends with a table per tier of what a worse answer tends to cause, with no extra model calls:

- **moved up:** the share of that tier's prompts you corrected upward (`!up`, `!wrong`, or a higher pin).
- **asked twice:** the same prompt sent again, in the same words, within 15 minutes.
- **interrupted:** turns you stopped.
- **failed cmds per prompt:** tool calls that errored, or commands that exited non-zero, per prompt.

Once a cheaper tier has 10 prompts in the window, a line under the table says whether it looks worse than Opus: it is moved up 15% of the time or more, asked twice 15% or more, or fails at least 0.5 more commands per prompt than Opus. Otherwise it says no cheaper tier looks worse. Opus gets the hardest prompts, so matching it is a good sign. Failed commands are a rough signal, since a test that fails on purpose counts too. Prompts logged before this existed have no command counts and are left out of that column.

## How the savings estimate works

When a turn finishes, the router saves the real token counts Claude Code reported for it (fresh input, cache reads, cache writes, output, and the model that answered) on that prompt's decision, or on the subagent's. `/route` prices those tokens at the model that answered, then prices the same tokens again as if Opus had answered, and shows the difference. It assumes Opus would have used the same number of tokens, which is slightly generous to routing on hard prompts and slightly harsh on easy ones.

Three things adjust that, and `/route` splits the total into what the cheaper models saved and what handing work to subagents saved:

```
saved about $142 (36%)
  cheaper models:             $22.4
  handing work to subagents:  up to $120   (instead of rereading the 350k-token main chat)

by model                 cost    on Opus
  Haiku     26           $1.64   $11.3
  Sonnet    27           $9.78   $23.1
  Opus     158           $243    same
```

The rows under "by model" compare models only: each model's cost against the same tokens on Opus, so the Opus row always reads `same`.


- **Subagents the router handed work to are compared with the main chat doing it.** This applies only to subagents started after the router asked the main model to hand work off (routine steps, or a risky part handed up to Opus); a subagent Claude would have started anyway is priced the plain way, since its small context is not the router's doing. Done in the main chat, every one of the subagent's tool calls would have reread the main chat's whole context, on the main chat's model. So a subagent is priced against its tokens on the main chat's model plus one cached reread of the main chat's context per call, and charged for the handoff: one main-chat call plus a brief of `briefTokens` output tokens (1500 by default). `/route` shows this on its own line, "handing work to subagents: up to …", apart from what the cheaper models saved. It is an upper bound: it assumes the main chat would have made as many calls as the subagent did, and it may have made fewer. A subagent with no main-chat prompt before it in its session is priced the plain way.
- **A prompt or subagent you moved up saved nothing.** Its work was redone on a bigger model (that redo is counted as its own row), so its whole cost counts as a loss, and `/route` shows the total.
- **A model switch costs a cache write.** When the router changed the main chat's model, the new model had to write the context to its cache. Opus, never switched to, would have read it from cache, so those tokens are priced as cache reads in the Opus figure.

Prices are list prices the mod assumes, in dollars per million tokens as `[input, output]`. Check them against your own and edit `config.json` in the data folder:

```json
"savings": {
  "prices": { "haiku": [1, 5], "sonnet": [3, 15], "opus": [5, 25] },
  "cacheReadRate": 0.1, "cacheWriteRate": 1.25, "briefTokens": 1500
}
```

Decisions logged before the mod kept token counts have none, so they are guessed from their context size plus a fixed amount of input and output (`callsPerPrompt`, `freshInputTokens`, `outputTokens`). `/route` says how many rows were measured and how many guessed, and the guesses are usually low for long agentic work. It's a figure from list prices, not a bill, and on a subscription it is the usage you did not spend. Prompts the risk floor or the switch guard kept on Opus save nothing, models that Claude named itself for a subagent aren't counted, and the cost of the main model's own steps on a long session isn't split from the work it handed to a subagent.

## Your data

Everything lives in plain files under `~/.claude/plugins/data/model-router/` (or under your `CLAUDE_CONFIG_DIR`). The folder keeps the name `model-router`, the mod's first name, so nothing an earlier install learned is lost. The mod re-reads rules and examples before every prompt, so edits take effect immediately.

| File | What |
| ---- | ---- |
| `config.json` | settings (below) |
| `rules.json` | `keywords`: your regex → tier rules, checked first. `handoff`: work that belongs on a set tier (merge conflicts → Sonnet by default). `risk`: the risk-floor patterns by category. A pattern is a phrase matched on word boundaries, a `*` glob, or a raw regex written as `/…/` (always case-insensitive; tried on the prompt and on each touched path or command on its own). Prune false positives here. When a shipped pattern is replaced (the bare `prod` was), a `rules.json` still holding the old one gets the new one on the next load; patterns you edited or added are left alone. |
| `examples.jsonl` | your corrections: content words, tier, and a short task summary. Never the prompt text. |
| `recent.json`, `recent-agents.json` | the last 20 routed prompts and subagents with their content words, so the CLI can correct them |
| `decisions/<session>.jsonl` | one line per decision: tier, model, effort, source, reason, risk matches, context size, rescue markers |

Prompt text is never written to disk unless you set `logPromptText`. The router has no network code of its own: its only model calls (the judge and the summaries) go through Claude Code, and it writes nothing outside its data folder.

### Settings

| Key | Default | |
| --- | ------- | --- |
| `enabled` | `true` | master switch (`ROUTER=off` also disables it) |
| `switchGuardTokens` | `60000` | context size above which the switch guard applies |
| `idleColdMs` | `300000` | idle time (ms) after which the prompt cache counts as expired, so the next prompt skips the switch guard |
| `delegateMinTokens` | `150000` | context size from which the main model is asked to hand work to a subagent (routine work when the guard holds a pricier model, risky work when a chat below Opus stays on its model) |
| `judge.enabled` | `true` | use the Haiku judge |
| `judge.timeoutMs` | `3000` | give up on the judge after this long |
| `judge.maxShots` | `8` | how many of your corrections the judge sees |
| `judge.reviewCheapAfterRescue` | `true` | after you move a prompt up in a project, have the judge check every prompt there that would go to Haiku or Sonnet medium |
| `exploreAgentsOnHaiku` | `true` | start Explore agents on Haiku |
| `routeSubagents` | `true` | route subagents at all |
| `escalateSubagents` | `true` | move a subagent to Opus when it touches something risky |
| `delegateWhenGuarded` | `true` | when the switch guard keeps a pricier model, ask it to hand routine steps to a cheap subagent |
| `handUpBackstop` | `true` | during a hand-up, move the main chat to Opus if it makes the risky change itself instead of handing it to the subagent |
| `escalateViaSubagent` | `true` | when a long chat below Opus gets a prompt that belongs on Opus, keep its model and ask it to hand the risky part to an Opus subagent instead of switching |
| `budget.enabled` | `true` | context budgets: nudge a long main chat to hand off, tell a long subagent to wrap up (see [Context budgets](#context-budgets)) |
| `budget.mainTokens` | `200000` | main-chat context size at which the first nudge is sent |
| `budget.mainEvery` | `100000` | …and the step between later nudges (300k, 400k…); `0` for one nudge only |
| `budget.agentTokens` | `150000` | subagent context size past which it is told once to report back; the same number goes into the delegation note |
| `budget.autoCompact` | `false` | compact the main chat after an answer once its context reaches `budget.compactTokens` (see [Context budgets](#context-budgets)) |
| `budget.compactTokens` | `250000` | main-chat context size at which auto-compact runs |
| `learnThreshold` | `0.5` | how many content words a prompt must share with a correction to reuse it |
| `projectBiasMin` | `3` | net corrections in one direction before a project's bias kicks in |
| `logPromptText` | `false` | also log prompt text in the decision files |
| `savings` | the prices and token guesses behind `/route`, including `briefTokens` (`1500`), the tokens a main chat writes to brief a subagent; see [How the savings estimate works](#how-the-savings-estimate-works) |
| `textFooterEntrypoints` | `["t3-code"]` | apps where the model writes the footer itself |

## Is it working?

Use it for a week or two, then run `/router stats`. Aim for a rescue rate under 10% on T0 and T1, and the judge on under about 30% of prompts (above that, the heuristics need more signals). Check the top risk patterns for false positives, and prune them in `rules.json`.

## Development

```bash
git clone https://github.com/sidpremkumar/claw-machine && cd claw-machine
claude --plugin-dir .          # run a session with your working copy
claude plugin test .           # unit tests
claude plugin validate .       # what the engine will load and refuse
```

To run every session from your working copy, add it to `CLAUDE_CODE_PLUGIN_DIRS` in the `env` block of `~/.claude/settings.json`, with `CLAUDE_CODE_PLUGIN_DIR_WATCH=1` so edits reload.

| Path | |
| ---- | --- |
| `hooks/register.ts` | wiring: the hooks, `/router`, state |
| `hooks/lib/` | pure logic: `classify`, `risk`, `learn`, `judge`, `guard`, `overrides`, `stats`, `quality`, `savings`, `store` |
| `bin/router.ts` | the terminal CLI |
| `config.json`, `risk-rules.json` | shipped defaults, copied into your data folder on first run |
| `tests/` | unit tests |
| `docs/` | the diagram |

## License

MIT
