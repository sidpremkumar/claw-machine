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

## How it picks

![The six steps a prompt goes through to get its model](docs/how-it-picks.png)

Every prompt goes down a ladder. The first step that decides wins, and two safety steps can still change the answer at the end.

1. **Overrides.** `!opus <prompt>` (or `!haiku`, `!sonnet`) pins one prompt. `!pin sonnet` pins the session, and so does choosing a model with `/model`. `!unpin` resumes routing.
2. **Your keyword rules.** Regexes in `rules.json` that send matching prompts to a tier, such as `\b(terraform|helm)\b` → T3.
3. **Your past corrections.** If a prompt shares at least half its content words with one you corrected, it gets the tier you chose.
4. **Heuristics, then the Haiku judge.** A fast classifier scores the prompt's shape (a question, an edit, wide scope, design talk, its length, a pasted stack trace). When it isn't sure, or a past correction comes close, a quick Haiku call decides. The judge sees short summaries of your closest corrections as examples, so a prompt asking for the same kind of work in different words still gets the tier you chose. If Haiku takes longer than 3 seconds, the heuristics' answer stands.
5. **Risk floor.** Fixed patterns that force Opus: IAM and auth, secrets and `.env`, Terraform and other infrastructure code, `prod`, `rm -rf` and `--force`, migrations, compliance terms, network config. It checks your prompt and the files and commands touched this turn. It can only raise a tier, never lower it, and no model is involved. Your own pin wins over it.
6. **Switch guard.** Changing models mid-conversation means the new model reads the whole context with no cache. Past 60k tokens, the router won't switch to a cheaper model, and won't move up just one tier. Effort-only changes (T1 ↔ T2) always go through.

   When the guard keeps a pricier model for work it would have sent somewhere cheaper, the router asks the main model to **hand the hands-on steps to a subagent**. A subagent starts with an empty context, so its tool calls run on Sonnet or Haiku with a small context, instead of rereading the whole long conversation on Opus at every step. The main model writes a self-contained brief and answers from the subagent's report. It keeps the work itself when the request is a single tool call, or when the work depends on details from the conversation that can't go in a brief. Subagents started during that prompt are routed as usual, except that a heuristic or judge guess is capped at the tier the prompt would have had; your rules, your corrections and the risk floor still decide when they apply. The footer says so (`switch guard: no downgrade at 275k context; asked it to hand routine steps to a Sonnet subagent · subagents: general-purpose Sonnet`). Turn it off with `delegateWhenGuarded: false`.

The chosen model and effort are set on every request Claude makes, so the model can change from one prompt to the next.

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
2. Your next prompt runs on the model you asked for, so "try again" works.
3. Haiku writes a short summary of the task in the background, with no file names, identifiers or values. The judge uses it to recognise the same kind of work in different words.
4. If the prompt has two distinctive words, the router suggests a rule you can accept with one command.
5. After three corrections in the same direction in one project within 30 days, that project's unclear prompts start one tier higher (or lower).

## Subagents

Each subagent gets its own model, chosen from the task Claude writes for it, through the same ladder (your pins and the switch guard don't apply, since a subagent starts with a fresh context).

- **Explore agents** run on Haiku unless one of your rules or corrections says otherwise, or their task names something risky.
- **Mid-run moves.** A subagent below Opus that edits a risky file or runs a risky command moves to Opus for the rest of its run, with a toast. Reads don't count, and the read-only Explore and Plan agents never move.
- **Named models.** When Claude or an agent's definition names a model for a subagent, that model is kept. The run is still tracked, so it shows in the footer, `!agents` and the stats, and a correction or the risk floor can still move it. Forks keep the session's model.
- **Corrections** (`!agent opus`) teach the router about subagent tasks. A subagent that is still running switches from its next step. Your own prompts only learn from corrections to your prompts, since Claude words subagent tasks differently from how you write.

## Seeing what it did

- **Footer.** Each answer ends with a dim line naming the model that answered and why, plus the turn's subagents: `↳ T1 · Sonnet · medium · heuristic: edit words · subagents: Explore Haiku ×2`. A `↑` marks a subagent that moved up mid-run. Apps that only show the streamed text (T3 Code) can't draw it, so there the model is asked to write the line itself (configurable with `textFooterEntrypoints`).
- **Status line.** The current route and its reason.
- **`/router`.** The current route, pins and context size.
- **`/router stats`.** Decisions by tier over the last 7 days, the rescue rate per tier (how often you had to move a prompt up: the main quality number), how often the judge runs, risk-floor hits and their top patterns, a subagents line, how often long sessions handed routine work to a subagent, and a [quality table](#did-routing-hurt-quality).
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

Prices are list prices the mod assumes, in dollars per million tokens as `[input, output]`. Check them against your own and edit `config.json` in the data folder:

```json
"savings": {
  "prices": { "haiku": [1, 5], "sonnet": [3, 15], "opus": [5, 25] },
  "cacheReadRate": 0.1, "cacheWriteRate": 1.25
}
```

Decisions logged before the mod kept token counts have none, so they are guessed from their context size plus a fixed amount of input and output (`callsPerPrompt`, `freshInputTokens`, `outputTokens`). `/route` says how many rows were measured and how many guessed, and the guesses are usually low for long agentic work. It's a figure from list prices, not a bill, and on a subscription it is the usage you did not spend. Prompts the risk floor or the switch guard kept on Opus save nothing, models that Claude named itself for a subagent aren't counted, and the cost of the main model's own steps on a long session isn't split from the work it handed to a subagent.

## Your data

Everything lives in plain files under `~/.claude/plugins/data/model-router/` (or under your `CLAUDE_CONFIG_DIR`). The folder keeps the name `model-router`, the mod's first name, so nothing an earlier install learned is lost. The mod re-reads rules and examples before every prompt, so edits take effect immediately.

| File | What |
| ---- | ---- |
| `config.json` | settings (below) |
| `rules.json` | `keywords`: your regex → tier rules, checked first. `handoff`: work that belongs on a set tier (merge conflicts → Sonnet by default). `risk`: the risk-floor patterns by category. Prune false positives here. |
| `examples.jsonl` | your corrections: content words, tier, and a short task summary. Never the prompt text. |
| `recent.json`, `recent-agents.json` | the last 20 routed prompts and subagents with their content words, so the CLI can correct them |
| `decisions/<session>.jsonl` | one line per decision: tier, model, effort, source, reason, risk matches, context size, rescue markers |

Prompt text is never written to disk unless you set `logPromptText`. The router has no network code of its own: its only model calls (the judge and the summaries) go through Claude Code, and it writes nothing outside its data folder.

### Settings

| Key | Default | |
| --- | ------- | --- |
| `enabled` | `true` | master switch (`ROUTER=off` also disables it) |
| `switchGuardTokens` | `60000` | context size above which the switch guard applies |
| `judge.enabled` | `true` | use the Haiku judge |
| `judge.timeoutMs` | `3000` | give up on the judge after this long |
| `judge.maxShots` | `8` | how many of your corrections the judge sees |
| `judge.reviewCheapAfterRescue` | `true` | after you move a prompt up in a project, have the judge check every prompt there that would go to Haiku or Sonnet medium |
| `exploreAgentsOnHaiku` | `true` | start Explore agents on Haiku |
| `routeSubagents` | `true` | route subagents at all |
| `escalateSubagents` | `true` | move a subagent to Opus when it touches something risky |
| `delegateWhenGuarded` | `true` | when the switch guard keeps a pricier model, ask it to hand routine steps to a cheap subagent |
| `learnThreshold` | `0.5` | how many content words a prompt must share with a correction to reuse it |
| `projectBiasMin` | `3` | net corrections in one direction before a project's bias kicks in |
| `logPromptText` | `false` | also log prompt text in the decision files |
| `savings` | the prices and token guesses behind `/route`; see [How the savings estimate works](#how-the-savings-estimate-works) |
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
