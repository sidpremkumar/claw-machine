// claw-machine, a model router: picks Haiku / Sonnet / Opus and an effort per prompt and per subagent.
//
//   prompt.submit  overrides (!opus, !pin, !up …) → rules → learned examples → heuristics → judge
//                  → risk floor (raise only) → switch guard; the route is stored for the turn
//   turn.step      every main-thread request is sent with the stored model and effort
//   agent.spawn    subagents without a model of their own are routed fresh from their task
//                  (Explore: your rules and corrections first, else Haiku)
//   tool.call      collects file paths and shell commands this turn, for the risk floor; a subagent
//                  that edits a risky file or runs a risky command moves to Opus for the rest of its run
//   command.run    /router (route, stats, feedback, rules, pin, on/off); /model and /effort pin
//
// Everything the router knows lives in plain files under ~/.claude/plugins/data/model-router/.
// Any hook that throws passes through: Claude Code behaves as if the mod were not installed.
import type { EngineInterface, Register, RenderElement } from 'claude-code'
import type { Config, Confidence, Decision, Example, Family, Route, Rules, Source, Tier } from './lib/types.ts'
import { DEFAULT_CONFIG, ROUTES, cap, familyOf, parseTier, tierAt, tierIndex, tierOfFamily } from './lib/types.ts'
import { classify } from './lib/classify.ts'
import { commandShape, compileRisk, riskMatches, type CompiledRisk } from './lib/risk.ts'
import { bestSim, hashOf, matchRule, needsJudge, nearest, pickShots, projectBias, shotLine, suggestRule, tokens } from './lib/learn.ts'
import { emptyPrompt, envOff, parseAgentFeedback, parseFeedback, parseOverride, tierAfter, type Feedback } from './lib/overrides.ts'
import { applyGuard, delegateNote, delegatedTier } from './lib/guard.ts'
import { handoffNote, matchHandoff, type HandoffRule } from './lib/handoff.ts'
import { judge, summarize } from './lib/judge.ts'
import { addUsage, savingsText } from './lib/savings.ts'
import { loadConfig, loadRules, loadExamples, saveRules, saveExamples, writeDecisions, readAllDecisions, pushRecent, rulesPath } from './lib/store.ts'
import { agentRow, agentsBrief, agentsShort, decisionLine, footerLine, statsText, tierLabel, whyOf } from './lib/stats.ts'

type EffortLevel = 'low' | 'medium' | 'high' | 'xhigh' | 'max'
interface Recent { decision: Decision; tokens: string[]; promptNo: number }
// A routed subagent: what it was routed to, what it runs on now, and the words of its task.
interface AgentRun { id?: string; decisionId: string; type: string; routed: Tier; tier: Tier; source: Source; reason: string; tokens: string[]; hash: string; promptNo: number; running: boolean; escalated?: string; named?: string }

const S = {
  loaded: false,
  cfg: DEFAULT_CONFIG as Config,
  rules: { keywords: [], risk: [], handoff: [] } as Rules,
  risk: [] as CompiledRisk[],
  examples: [] as Example[],
  sessionId: 'unknown',
  project: '',
  on: true,
  uiOn: true,
  sessionPin: null as Tier | null,
  effortPin: null as EffortLevel | null,
  nextTier: null as Tier | null, // a correction carried into the next prompt
  current: null as Route | null,
  recent: [] as Recent[], // the last few main-session decisions with their word bags, newest last
  promptNo: 0,
  contextTokens: 0,
  appFamily: null as Family | null,
  touched: new Set<string>(),
  agentRuns: [] as AgentRun[], // the subagents routed this session, newest last
  decisions: [] as Decision[],
  footers: [] as { tail: string; line: string }[], // the last answers and the footer each one gets
  entrypoint: '', // CLAUDE_CODE_ENTRYPOINT: which client runs the session (t3-code, cli, …)
}

// TEXTS: the last few routed prompts' text by decision id, in memory only (never saved), so a
// correction can be summarized for the judge. Lost on a reload; the keywords stand in then.
const TEXTS = new Map<string, string>()

const SNAPSHOT = ['on', 'sessionPin', 'effortPin', 'nextTier', 'current', 'recent', 'promptNo', 'contextTokens', 'decisions', 'footers', 'agentRuns'] as const

// AGENT_TEXTS: the last few subagent tasks by decision id, in memory only: the label Claude gave the
// agent (for `/router agents`) and its task (for the gist the judge reads after a correction).
const AGENT_TEXTS = new Map<string, { label: string; text: string }>()

const HELP = [
  '/router                 current route and why',
  '/router stats [days]    decisions by tier, rescue rate, judge call rate',
  '/route [days]           estimated money saved vs running everything on Opus (also /router savings)',
  '/router up | down       the last prompt should have run one tier higher / lower (learns)',
  '/router wrong <model>   …or name the tier: haiku, sonnet, opus, T0-T3',
  '/router good            the last route was right (reinforces)',
  '/router rule <tier> <regex>   always route prompts matching the regex to that tier',
  '/router rules           list rules and where to edit them',
  '/router pin <model> | unpin   pin for this session / resume routing',
  '/router last [n]        recent decisions this session',
  '/router agents          subagents routed this session, newest first (#1)',
  '/router agent [n] <model|up|down|good>   correct subagent #n (default the latest)',
  '/router on | off        toggle for this session   (ROUTER=off disables everywhere)',
  '/router reload          re-read config, rules and examples from disk',
  'In a prompt: !opus <text> pins one prompt; !up / !down / !up opus give feedback without sending;',
  '             !agents lists subagents; !agent opus / !agent 2 down corrects one.',
].join('\n')

const basename = (p: string): string => p.replace(/[\\/]+$/, '').split(/[\\/]/).pop() || p

function routeFor(tier: Tier, source: Source, reason: string, riskMatches: string[] = []): Route {
  return { tier, model: ROUTES[tier].model, effort: ROUTES[tier].effort, source, reason, riskMatches, confidence: 'high' }
}
const routeLine = (r: Route): string => `${r.tier} · ${cap(r.model)} · ${r.effort} · ${r.source.replace(/_/g, ' ')}: ${whyOf(r.source, r.reason)}`

function status($: EngineInterface, text: string | undefined): void {
  if (S.uiOn) $.ui.status(text)
}

async function load($: EngineInterface): Promise<void> {
  if (S.loaded) return
  S.cfg = await loadConfig($, $.plugin.root)
  await refresh($)
  try { S.sessionId = await $.session.id() } catch {}
  try { S.project = basename(await $.session.root()) } catch {}
  try { if (envOff(await $.env.get('ROUTER'))) S.cfg = { ...S.cfg, enabled: false } } catch {}
  try { S.uiOn = !envOff(await $.env.get('ROUTER_UI')) } catch {}
  try { S.entrypoint = (await $.env.get('CLAUDE_CODE_ENTRYPOINT')) ?? '' } catch {}
  await restore($)
  S.loaded = true
}

// refresh re-reads the two files a person (or the CLI) edits, so a change lands on the next prompt.
async function refresh($: EngineInterface): Promise<void> {
  S.rules = await loadRules($, $.plugin.root)
  S.risk = compileRisk(S.rules.risk)
  S.examples = await loadExamples($)
}

async function restore($: EngineInterface): Promise<void> {
  try {
    const snap = (await $.store.get(`mr:${S.sessionId}`)) as Record<string, unknown> | undefined
    if (!snap || typeof snap !== 'object') return
    for (const k of SNAPSHOT) if (k in snap) (S as Record<string, unknown>)[k] = snap[k]
  } catch {}
}

async function persist($: EngineInterface): Promise<void> {
  try {
    const snap: Record<string, unknown> = {}
    for (const k of SNAPSHOT) snap[k] = S[k]
    await $.store.set(`mr:${S.sessionId}`, snap)
    const keys = (await $.store.keys()).filter((k) => k.startsWith('mr:'))
    for (const k of keys.slice(0, Math.max(0, keys.length - 30))) await $.store.delete(k)
  } catch {}
}

// decide runs the ladder for one text. `kind` is 'prompt' for the main session, 'agent' for a subagent.
async function decide($: EngineInterface, text: string, pinTier: Tier | null, kind: 'prompt' | 'agent', agentType?: string): Promise<Route> {
  // Your prompts learn only from your prompts; subagents learn from both (Claude writes their tasks).
  const pool = kind === 'prompt' ? S.examples.filter((ex) => !ex.agent) : S.examples
  // A read-only Explore agent is judged on its own task, not on files the main session touched.
  const paths = agentType === 'Explore' ? [] : [...S.touched]
  if (kind === 'prompt') S.touched.clear()
  const risk = riskMatches(text, paths, S.risk)
  let tier: Tier
  let source: Source
  let reason: string
  let confidence: Confidence = 'high'

  if (pinTier) { tier = pinTier; source = 'pin'; reason = 'pinned for this prompt' }
  else if (S.sessionPin && kind === 'prompt') { tier = S.sessionPin; source = 'session_pin'; reason = 'pinned for this session' }
  else {
    const rule = matchRule(text, S.rules.keywords)
    if (rule) { tier = rule.tier; source = 'rule'; reason = `rule /${rule.match}/${rule.note ? ` (${rule.note})` : ''}` }
    else {
      const near = nearest(tokens(text), hashOf(text), pool, S.cfg.learnThreshold)
      if (near) { tier = near.example.tier; source = 'learned'; reason = `${Math.round(near.sim * 100)}% like ${near.example.agent ? `a subagent task (${near.example.agent})` : 'a prompt'} you corrected to ${near.example.tier}` }
      else if (agentType === 'Explore' && S.cfg.exploreAgentsOnHaiku) { tier = 'T0'; source = 'explore'; reason = 'read-only Explore agent' }
      else {
        const c = classify(text)
        tier = c.tier; confidence = c.confidence; reason = c.reason; source = 'heuristic'
        const toks = tokens(text)
        const b = projectBias(pool, S.project, S.cfg.projectBiasMin, Date.now())
        const ask = S.cfg.judge.enabled && needsJudge({ lowConfidence: c.confidence === 'low', tier: c.tier, nearSim: bestSim(toks, pool), recentUps: b.ups, reviewCheap: S.cfg.judge.reviewCheapAfterRescue })
        const shots = ask ? pickShots(pool, toks, S.project, S.cfg.judge.maxShots) : []
        const v = ask ? await judge($, text, S.cfg, shots.map(shotLine)) : null
        if (v) { tier = v.tier; source = 'judge'; reason = shots.length ? `${v.reason} (saw ${shots.length} of your corrections)` : v.reason }
        else if (c.confidence === 'low' && b.bias) { tier = tierAt(tierIndex(tier) + b.bias); reason += `; project bias ${b.bias > 0 ? '+1' : '-1'}` }
      }
    }
  }

  if (risk.length && tierIndex(tier) < 3) {
    if (pinTier) reason += ` (risk floor ${risk[0]} overridden by your pin)`
    else { tier = 'T3'; source = 'risk_floor'; reason = `risk floor: ${risk.slice(0, 3).join(', ')}` }
  }

  // Handoff rules: work that belongs on a set tier. Below it, the prompt is raised to it.
  const rule = !pinTier && source !== 'risk_floor' ? matchHandoff(text, S.rules.handoff) : null
  if (rule && tierIndex(tier) < tierIndex(rule.tier)) { tier = rule.tier; source = 'rule'; reason = `handoff rule: ${rule.label} runs on ${cap(ROUTES[rule.tier].model)}` }

  let delegate: Tier | undefined
  let handoff: HandoffRule | undefined
  if (kind === 'prompt') {
    const g = applyGuard({ current: S.current?.tier ?? null, proposed: tier, contextTokens: S.contextTokens, threshold: S.cfg.switchGuardTokens, riskFired: risk.length > 0, pinned: !!pinTier || !!S.sessionPin })
    if (g.guarded) {
      tier = g.tier; source = 'switch_guard'; reason = g.reason
      // Kept on a pricier model for routine work: ask for the hands-on steps in a cheap subagent.
      if (g.blocked && S.cfg.delegateWhenGuarded && S.cfg.routeSubagents) { delegate = g.blocked; reason += `; asked it to hand routine steps to a ${cap(ROUTES[g.blocked].model)} subagent` }
    }
  }
  // Above it (a pinned or guarded pricier model), the main model is asked to hand the work to a subagent.
  if (kind === 'prompt' && rule && S.cfg.routeSubagents && tierIndex(tier) > tierIndex(rule.tier)) {
    delegate = rule.tier
    handoff = rule
    reason += `; asked it to hand ${rule.label} to a ${cap(ROUTES[rule.tier].model)} subagent`
  }
  return { tier, model: ROUTES[tier].model, effort: ROUTES[tier].effort, source, reason, riskMatches: risk, confidence, ...(delegate ? { delegate } : {}), ...(handoff ? { handoff } : {}) }
}

async function record($: EngineInterface, r: Route, text: string, extra: Partial<Decision> = {}): Promise<Decision> {
  const d: Decision = {
    id: `${S.sessionId.slice(0, 8)}-${Date.now().toString(36)}-${S.decisions.length}`,
    ts: new Date().toISOString(),
    session: S.sessionId,
    project: S.project,
    prompt_hash: hashOf(text),
    prompt_len: text.length,
    source: r.source,
    tier: r.tier,
    model: r.model,
    effort: r.effort,
    reason: r.reason,
    risk_matches: r.riskMatches,
    context_tokens: S.contextTokens,
    switched: !extra.agent && !!S.current && S.current.model !== r.model,
    confidence: r.confidence,
    ...(r.delegate ? { delegate: r.delegate } : {}),
    ...extra,
  }
  if (S.cfg.logPromptText) d.prompt_text = text
  S.decisions.push(d)
  try { await writeDecisions($, S.sessionId, S.decisions) } catch {}
  // A prompt with no text (images only) is not one feedback can teach from: !up targets the one before.
  if (!extra.agent && r.source !== 'feedback' && text.trim()) {
    const toks = tokens(text)
    S.recent.push({ decision: d, tokens: toks, promptNo: S.promptNo })
    TEXTS.set(d.id, text)
    for (const k of [...TEXTS.keys()].slice(0, Math.max(0, TEXTS.size - 10))) TEXTS.delete(k)
    if (S.recent.length > 5) S.recent.shift()
    try { await pushRecent($, { ...d, tokens: toks }, S.cfg.recentKeep) } catch {}
  }
  return d
}

// Tool calls and failures counted while a turn runs, folded into its decision when the turn completes.
const TALLY = new Map<string, { calls: number; fails: number }>()

// keepUsage adds a finished turn's real token counts to the decision it ran: a subagent's to its own,
// the main loop's to the latest prompt's. /route prices them. A failure here never touches the turn.
async function keepUsage($: EngineInterface, agentId: string | undefined, u: Parameters<typeof addUsage>[1] | undefined, aborted = false): Promise<void> {
  try {
    const id = agentId !== undefined
      ? S.agentRuns.find((x) => x.id === agentId)?.decisionId
      : [...S.decisions].reverse().find((d) => !d.agent && d.source !== 'feedback')?.id
    const d = id ? S.decisions.find((x) => x.id === id) : undefined
    if (!d) return
    if (u) d.usage = addUsage(d.usage, u)
    const t = TALLY.get(d.id)
    d.calls = (d.calls ?? 0) + (t?.calls ?? 0)
    d.fails = (d.fails ?? 0) + (t?.fails ?? 0)
    TALLY.delete(d.id)
    if (aborted) d.aborted = true
    await writeDecisions($, S.sessionId, S.decisions)
  } catch {}
}

// learn saves the example at once; when the prompt's text is at hand, Haiku writes its gist in the
// background and the example is saved again with it. Nothing waits on that call.
async function learn($: EngineInterface, ex: Example, text?: string): Promise<void> {
  S.examples.push(ex)
  try { await saveExamples($, S.examples) } catch {}
  if (text && S.cfg.judge.enabled) void attachSummary($, ex, text).catch(() => {})
}

async function attachSummary($: EngineInterface, ex: Example, text: string): Promise<void> {
  const gist = await summarize($, text, S.cfg)
  if (!gist) return
  ex.summary = gist
  try { await saveExamples($, S.examples) } catch {}
}

// applyFeedback: the person says the last routed prompt should have been another tier. The router
// stores a labeled example, logs a rescue/overspend line, and carries the correction into the next prompt.
async function applyFeedback($: EngineInterface, fb: Feedback, via: Example['via']): Promise<string> {
  const last = S.recent[S.recent.length - 1]
  if (!last) return 'router: nothing routed yet in this session'
  const from = last.decision.tier
  const to = tierAfter(from, fb)
  if (fb.dir !== 'good' && to === from) return `router: that prompt already ran at ${tierLabel(from)}; nothing to change`

  await learn($, { ts: new Date().toISOString(), project: S.project, tokens: last.tokens, tier: to, ...(to !== from ? { from } : {}), hash: last.decision.prompt_hash, via }, TEXTS.get(last.decision.id))
  if (to === from) {
    await record($, routeFor(to, 'feedback', 'you confirmed the route'), '', {})
    return `router: noted, ${tierLabel(to)} was right for that one`
  }
  const up = tierIndex(to) > tierIndex(from)
  await record($, routeFor(to, 'feedback', `you corrected ${from} → ${to}`), '', up ? { rescue_of: last.decision.id } : { overspend_of: last.decision.id })
  S.nextTier = to
  S.current = routeFor(to, 'feedback', `you corrected ${from} → ${to}`)
  status($, routeLine(S.current))
  await persist($)
  const rule = suggestRule(last.tokens, to)
  const hint = rule ? ` To make it a rule: /router rule ${to} ${rule.match}` : ''
  return `router: learned ${from} → ${tierLabel(to)} for prompts like that. Your next prompt runs on ${cap(ROUTES[to].model)}.${hint}`
}

// applyAgentFeedback: the person says subagent #n (1 = the latest) should have run on another tier.
// The router learns its task's words as a subagent example and, if it is still running, switches it now.
async function applyAgentFeedback($: EngineInterface, n: number, fb: Feedback): Promise<string> {
  const runs = S.agentRuns
  if (!runs.length) return 'router: no subagents routed yet in this session'
  const run = runs[runs.length - n]
  if (!run || n < 1) return `router: there are ${runs.length} subagents this session; /router agents lists them`
  const from = run.tier
  const to = tierAfter(from, fb)
  if (fb.dir !== 'good' && to === from) return `router: that ${run.type} subagent already ran at ${tierLabel(from)}; nothing to change`
  await learn($, { ts: new Date().toISOString(), project: S.project, tokens: run.tokens, tier: to, ...(to !== run.routed ? { from: run.routed } : {}), hash: run.hash, via: 'feedback', agent: run.type }, AGENT_TEXTS.get(run.decisionId)?.text)
  if (to === from) {
    await record($, routeFor(to, 'feedback', `you confirmed the ${run.type} subagent's route`), '', { agent: run.type })
    await persist($)
    return `router: noted, ${tierLabel(to)} was right for that ${run.type} subagent`
  }
  const up = tierIndex(to) > tierIndex(from)
  await record($, routeFor(to, 'feedback', `you corrected the ${run.type} subagent ${from} → ${to}`), '', { agent: run.type, ...(up ? { rescue_of: run.decisionId } : { overspend_of: run.decisionId }) })
  run.tier = to
  await persist($)
  const now = run.running ? ` It is still running, so it switches to ${cap(ROUTES[to].model)} now.` : ''
  const explore = run.type === 'Explore' && up && S.cfg.exploreAgentsOnHaiku ? exploreHint() : ''
  return `router: learned ${from} → ${tierLabel(to)} for ${run.type} subagent tasks like that.${now}${explore}`
}

// exploreHint: after the third time Explore agents were moved up, say how to stop sending them to Haiku.
function exploreHint(): string {
  const ups = S.examples.filter((ex) => ex.agent === 'Explore' && ex.from && tierIndex(ex.tier) > tierIndex(ex.from)).length
  return ups >= 3 ? ` You have moved ${ups} Explore agents up; to stop starting them on Haiku, set "exploreAgentsOnHaiku": false in config.json.` : ''
}

// agentsText: `/router agents` in full, or (`short`) one line for a `!agents` reply, which some
// clients show without line breaks.
function agentsText(short = false): string {
  const runs = S.agentRuns
  if (!runs.length) return 'router: no subagents routed yet in this session (a subagent that names its own model, and forks, are not routed)'
  const views = [...runs].reverse().slice(0, short ? 5 : 10).map((a) => ({ ...a, what: AGENT_TEXTS.get(a.decisionId)?.label ?? a.tokens.slice(0, 8).join(' ') }))
  if (short) return `router: ${agentsShort(views)} · correct one with !agent opus, !agent 2 down · details: /router agents`
  return [...views.map((v, i) => agentRow(i + 1, v)), '', 'correct one: !agent opus (the latest) · !agent 2 down · !agent 3 good   or /router agent <n> <model>'].join('\n')
}

function currentText(): string {
  const head = !S.cfg.enabled ? 'router: disabled (ROUTER=off or config.enabled=false)' : !S.on ? 'router: off for this session' : S.current ? `router: ${routeLine(S.current)}` : 'router: on · no prompt routed yet'
  const pins = [S.sessionPin ? `session pin ${tierLabel(S.sessionPin)}` : '', S.effortPin ? `effort pin ${S.effortPin}` : '', S.nextTier ? `next prompt carries ${S.nextTier}` : ''].filter(Boolean)
  const ctx = S.contextTokens ? `context ≈ ${Math.round(S.contextTokens / 1000)}k tokens (switch guard at ${Math.round(S.cfg.switchGuardTokens / 1000)}k)` : ''
  return [head, ...pins, ctx, `learned examples: ${S.examples.length} · rules: ${S.rules.keywords.length} · project: ${S.project || '?'}`].filter(Boolean).join('\n')
}

async function routerCommand($: EngineInterface, args: string): Promise<string> {
  await load($)
  const words = args.trim().split(/\s+/).filter(Boolean)
  const sub = (words[0] ?? '').toLowerCase()
  const af = parseAgentFeedback(words.join(' '))
  if (af === 'list') return agentsText()
  if (af) return applyAgentFeedback($, af.n, af.feedback)
  if (sub === 'agent' || sub === 'agents') return 'router: /router agent [n] <haiku|sonnet|opus|T0-T3|up|down|good>'
  switch (sub) {
    case '': return currentText()
    case 'help': return HELP
    case 'stats': return statsText(await readAllDecisions($), Number(words[1]) || 7, Date.now())
    case 'savings': case 'saved': case 'money': return savingsText(await readAllDecisions($), Number(words[1]) || 7, Date.now(), S.cfg.savings)
    case 'on': S.on = true; await persist($); status($, S.current ? routeLine(S.current) : 'router: on'); return 'router: on'
    case 'off': S.on = false; status($, undefined); await persist($); return 'router: off for this session; Claude Code picks the model'
    case 'up': case 'down': case 'good': case 'ok': case 'wrong': case 'bad': {
      const fb = parseFeedback(words.join(' '))
      return fb ? applyFeedback($, fb, 'feedback') : 'router: say /router wrong <haiku|sonnet|opus|T0-T3>'
    }
    case 'pin': {
      const t = parseTier(words[1])
      if (!t) return 'router: /router pin <haiku|sonnet|opus|T0-T3>'
      S.sessionPin = t
      S.current = routeFor(t, 'session_pin', 'pinned by /router pin')
      status($, routeLine(S.current))
      await persist($)
      return `router: pinned ${tierLabel(t)} for this session (/router unpin to resume routing)`
    }
    case 'unpin': S.sessionPin = null; S.effortPin = null; S.nextTier = null; await persist($); return 'router: pins cleared; routing resumes on the next prompt'
    case 'rule': {
      const t = parseTier(words[1])
      const pattern = words.slice(2).join(' ')
      if (!t || !pattern) return 'router: /router rule <tier> <regex>   e.g. /router rule T3 \\b(terraform|helm)\\b'
      try { new RegExp(pattern, 'i') } catch { return `router: that regex does not compile: ${pattern}` }
      S.rules.keywords.unshift({ match: pattern, tier: t })
      await saveRules($, S.rules)
      return `router: rule added, /${pattern}/i → ${tierLabel(t)}. Edit or remove it in ${await rulesPath($)}`
    }
    case 'rules': {
      const kw = S.rules.keywords.length ? S.rules.keywords.map((r) => `  /${r.match}/i → ${r.tier}${r.note ? `  (${r.note})` : ''}`).join('\n') : '  (none yet: /router rule <tier> <regex>)'
      const risk = S.rules.risk.map((r) => `  ${r.category}: ${r.patterns.join(', ')}`).join('\n')
      const ho = S.rules.handoff.length ? S.rules.handoff.map((r) => `  ${r.label} → ${tierLabel(r.tier)}  /${r.match.length > 60 ? `${r.match.slice(0, 59)}…` : r.match}/i`).join('\n') : '  (none)'
      return `keyword rules (checked first):\n${kw}\n\nhandoff rules (work that belongs on a tier; a pricier session hands it to a subagent):\n${ho}\n\nrisk floor → T3 (edit to tune false positives):\n${risk}\n\nfile: ${await rulesPath($)}`
    }
    case 'last': {
      const n = Number(words[1]) || 5
      const rows = S.decisions.filter((d) => !d.agent).slice(-n).map(decisionLine)
      return rows.length ? rows.join('\n') : 'router: no decisions yet this session'
    }
    case 'reload': S.loaded = false; await load($); return `router: reloaded · ${S.rules.keywords.length} rules, ${S.examples.length} examples`
    default: return `router: unknown subcommand "${sub}"\n${HELP}`
  }
}

// tailOf: the end of an answer, whitespace folded, to match the drawn block that closes it.
const tailOf = (text: string): string => text.replace(/\s+/g, ' ').trim().slice(-400)

function noteUsage(res: unknown): void {
  const u = (res as { usage?: { input_tokens?: number; cache_read_input_tokens?: number; cache_creation_input_tokens?: number } | null } | undefined)?.usage
  if (u) S.contextTokens = (u.input_tokens ?? 0) + (u.cache_read_input_tokens ?? 0) + (u.cache_creation_input_tokens ?? 0)
}

// escalateAgent: a routed subagent below Opus that edits a risky file or runs a risky command moves to
// Opus for the rest of its run, as the risk floor would have sent it there had its task named it.
// Reads are left alone (an agent reading auth code is not changing it), and so are read-only types.
const WRITES = new Set(['Edit', 'Write', 'MultiEdit', 'NotebookEdit'])
async function escalateAgent($: EngineInterface, agentId: string, tool: unknown, filePath: unknown, command: unknown): Promise<void> {
  if (!S.on || !S.cfg.enabled || !S.cfg.escalateSubagents) return
  const run = S.agentRuns.find((x) => x.id === agentId)
  if (!run || run.type === 'Explore' || run.type === 'Plan' || tierIndex(run.tier) >= 3) return
  const what = typeof tool === 'string' && WRITES.has(tool) && typeof filePath === 'string' ? filePath
    : tool === 'Bash' && typeof command === 'string' ? commandShape(command) : ''
  if (!what) return
  const risk = riskMatches('', [what], S.risk)
  if (!risk.length) return
  run.escalated = risk.slice(0, 2).join(', ')
  await record($, routeFor('T3', 'risk_floor', `risk floor mid-run: ${run.escalated}`, risk), '', { agent: run.type, mid_run: true })
  run.tier = 'T3'
  await persist($)
  $.ui.toast(`router: the ${run.type} subagent moved to Opus (risk floor: ${run.escalated})`)
}

export const register: Register = (on) => {
  on('session.start', async ($, e, next) => {
    S.loaded = false // a /clear or /resume can change the session id
    await load($)
    try {
      await $.command.register({
        name: 'router',
        description: 'claw-machine model router: route, stats, feedback (up/down/wrong), rules, pin, on/off',
        argumentHint: 'stats | savings | up | down | wrong <model> | agents | agent [n] <model> | rule <tier> <regex> | rules | pin <model> | unpin | last | on | off',
        immediate: true,
      })
      await $.command.register({
        name: 'route',
        description: 'claw-machine: what routing saved vs running everything on Opus (estimate)',
        argumentHint: '[days]',
        immediate: true,
      })
    } catch {}
    if (S.cfg.enabled && S.on) status($, S.current ? routeLine(S.current) : 'router: on · routes on the first prompt')
    return next(e)
  })

  on('prompt.submit', async ($, e, next) => {
    await load($)
    if (e.command || e.isMeta) return next(e)
    const ov = parseOverride(e.text)
    if (ov?.kind === 'feedback') return { drop: await applyFeedback($, ov.feedback, 'feedback') }
    if (ov?.kind === 'agent_list') return { drop: agentsText(true) }
    if (ov?.kind === 'agent_feedback') return { drop: await applyAgentFeedback($, ov.n, ov.feedback) }
    if (ov?.kind === 'session_pin') {
      S.sessionPin = ov.tier
      S.current = routeFor(ov.tier, 'session_pin', 'pinned with !pin')
      status($, routeLine(S.current))
      await persist($)
      return { drop: `router: pinned ${tierLabel(ov.tier)} for this session (!unpin to resume routing)` }
    }
    if (ov?.kind === 'unpin') { S.sessionPin = null; S.effortPin = null; S.nextTier = null; await persist($); return { drop: 'router: pins cleared; routing resumes on the next prompt' } }
    if (!S.cfg.enabled || !S.on) return next(e)

    let text = e.text
    let pinTier: Tier | null = null
    if (ov?.kind === 'pin') { pinTier = ov.tier; text = ov.text }
    const empty = emptyPrompt(text, e.attachments?.length ?? 0, !!pinTier)
    if (empty === 'drop') return { drop: 'router: nothing to send after the prefix' }
    if (empty === 'pass') return next(e)
    await refresh($)
    S.promptNo++

    let r: Route
    if (S.nextTier && !pinTier) { r = routeFor(S.nextTier, 'feedback', 'carrying your last correction'); S.nextTier = null }
    else if (empty === 'keep') r = routeFor(S.current?.tier ?? 'T1', 'heuristic', S.current ? 'image only: kept the last route' : 'image only')
    else r = await decide($, text, pinTier, 'prompt')

    const extra: Partial<Decision> = {}
    if (pinTier) {
      // A pin higher than a recent routed decision is a rescue: the main quality signal, and a lesson.
      const prev = [...S.recent].reverse().find((x) => x.promptNo >= S.promptNo - 2 && !['pin', 'session_pin', 'feedback'].includes(x.decision.source))
      if (prev && tierIndex(pinTier) > tierIndex(prev.decision.tier)) {
        extra.rescue_of = prev.decision.id
        await learn($, { ts: new Date().toISOString(), project: S.project, tokens: prev.tokens, tier: pinTier, from: prev.decision.tier, hash: prev.decision.prompt_hash, via: 'rescue' }, TEXTS.get(prev.decision.id))
      }
      if (text.trim()) await learn($, { ts: new Date().toISOString(), project: S.project, tokens: tokens(text), tier: pinTier, hash: hashOf(text), via: 'pin' }, text)
    }
    await record($, r, text, extra)
    S.current = r
    status($, routeLine(r))
    await persist($)
    // Clients that draw only the streamed text (T3 Code) never show the drawn footer, so there the
    // model is asked to write it as the last line of its reply.
    const asText = S.uiOn && S.cfg.textFooterEntrypoints.includes(S.entrypoint) ? footerLine(`claude-${r.model}`, r, true) : null
    const notes = [
      ...(r.handoff ? [handoffNote(r.handoff)] : r.delegate ? [delegateNote(r.delegate, S.contextTokens)] : []),
      ...(asText ? [`Model router: end your final reply to this prompt with the line below, exactly as written, on its own line after a blank line, with nothing after it. Do not mention this note.\n${asText}`] : []),
    ]
    const context = notes.length ? { context: [...(e.context ?? []), ...notes] } : {}
    return next({ ...e, ...(text === e.text ? {} : { text }), ...context })
  }).catch(($, e, next) => next(e))

  on('turn.step', async function* ($, e, next) {
    await load($)
    if (e.agentId !== undefined) {
      // A routed subagent runs on its route every step, so a correction or a mid-run move lands at once.
      const a = S.agentRuns.find((x) => x.id === e.agentId)
      if (!a || !S.on || !S.cfg.enabled) return yield* next(e)
      if (a.named && a.tier === a.routed) return yield* next(e) // a named model, unchanged since: left as it is
      const route = ROUTES[a.tier]
      return yield* next({ ...e, model: route.model, ...(e.effort !== undefined ? { effort: route.effort } : {}) })
    }
    // A model change the router did not make is the person's /model pick: it pins the session.
    const fam = familyOf(e.model)
    if (fam && S.appFamily && fam !== S.appFamily && !S.sessionPin && S.on && S.cfg.enabled) {
      S.sessionPin = tierOfFamily(fam)
      S.current = routeFor(S.sessionPin, 'session_pin', `you picked ${cap(fam)} with /model`)
      status($, routeLine(S.current))
      $.ui.toast(`router: you picked ${cap(fam)}, so it is pinned for this session (!unpin to resume routing)`)
    }
    if (fam) S.appFamily = fam
    if (!S.on || !S.cfg.enabled || !S.current) {
      const res = yield* next(e)
      noteUsage(res)
      return res
    }
    const effort = S.effortPin ?? S.current.effort
    const takesEffort = e.effort !== undefined || S.current.model !== 'haiku'
    const res = yield* next({ ...e, model: S.current.model, ...(takesEffort ? { effort } : {}) })
    noteUsage(res)
    return res
  })

  on('turn.complete', async ($, e, next) => {
    const res = await next(e)
    await keepUsage($, e.agentId, e.usage, e.isAborted)
    if (e.agentId !== undefined) {
      const a = S.agentRuns.find((x) => x.id === e.agentId)
      if (a?.running) { a.running = false; await persist($) }
      return res
    }
    await persist($)
    if (!S.uiOn || e.reason !== 'answer' || !e.answer.trim()) return res
    const route = S.current ? { ...S.current, effort: S.effortPin ?? S.current.effort } : null
    const answered = e.usage?.model ?? res.usage?.model ?? (route ? `claude-${route.model}` : undefined)
    const line = footerLine(answered, route, S.on && S.cfg.enabled, agentsBrief(S.agentRuns.filter((a) => a.promptNo === S.promptNo)))
    if (line) {
      S.footers.push({ tail: tailOf(e.answer), line })
      if (S.footers.length > 50) S.footers.shift()
      await persist($)
      $.ui.invalidate('ui.render')
    }
    return res
  }).catch(($, e, next) => next(e))

  // The footer is drawn under the answer block it belongs to, on every surface that draws assistant
  // messages (the desktop app shows no turn.complete note). The transcript is never changed.
  on('ui.render', { component: 'AssistantMessage' }, async ($, e, next) => {
    const drawn = await next(e)
    const text = typeof e.props.text === 'string' ? e.props.text : ''
    if (!S.uiOn || !text.trim()) return drawn
    const own = tailOf(text)
    const hit = [...S.footers].reverse().find((f) => f.tail.endsWith(own.slice(-120)))
    if (!hit) return drawn
    const { Box, Text } = $.ui.resolve(e)
    return h(Box, { flexDirection: 'column' }, drawn, h(Text, { dimColor: true }, hit.line)) as RenderElement
  }).catch(($, e, next) => next(e))

  on('agent.spawn', async ($, e, next) => {
    await load($)
    if (!S.on || !S.cfg.enabled || !S.cfg.routeSubagents || e.subagentType === 'fork') return next(e)
    await refresh($)
    // A subagent started while the main model was asked to hand work off takes that work off it.
    const handoff = S.current?.delegate && (S.current.handoff || S.cfg.delegateWhenGuarded) ? S.current.delegate : null
    let r: Route
    const fam = e.model ? familyOf(e.model) : null
    if (e.model) {
      // Claude (or the agent's definition) named a model: it is kept, and the run is still tracked,
      // so the footer, !agents and the stats see it and a correction or the risk floor can move it.
      if (!fam) return next(e)
      const tier = handoff && ROUTES[handoff].model === fam ? handoff : tierOfFamily(fam)
      r = routeFor(tier, 'named', `${cap(fam)} was named for this subagent`)
    } else {
      r = await decide($, e.prompt, null, 'agent', e.subagentType)
      // A guess (heuristics, judge) is capped at the tier the handed-off work would have had.
      const capped = handoff ? delegatedTier(r.tier, r.source, handoff) : null
      if (capped) r = routeFor(capped, 'delegated', `work handed off from ${cap(S.current?.model ?? 'opus')}`)
    }
    const d = await record($, r, e.prompt, { agent: e.subagentType, ...(handoff ? { delegated: true } : {}) })
    const toks = tokens(e.prompt)
    AGENT_TEXTS.set(d.id, { label: e.description, text: e.prompt })
    for (const k of [...AGENT_TEXTS.keys()].slice(0, Math.max(0, AGENT_TEXTS.size - 10))) AGENT_TEXTS.delete(k)
    try { await pushRecent($, { ...d, tokens: toks }, S.cfg.recentKeep, 'recent-agents.json') } catch {}
    const res = await next(e.model ? e : { ...e, model: r.model })
    S.agentRuns.push({ ...(res.agentId ? { id: res.agentId } : {}), decisionId: d.id, type: e.subagentType, routed: r.tier, tier: r.tier, source: r.source, reason: r.reason, tokens: toks, hash: d.prompt_hash, promptNo: S.promptNo, running: !!res.agentId, ...(e.model ? { named: e.model } : {}) })
    if (S.agentRuns.length > 20) S.agentRuns.shift()
    await persist($)
    return res
  }).catch(($, e, next) => next(e))

  on('tool.call', async ($, e, next) => {
    const input = e as unknown as { tool?: string; file_path?: unknown; command?: unknown; agentId?: string }
    if (input.agentId === undefined) {
      if (typeof input.file_path === 'string') S.touched.add(input.file_path)
      if (input.tool === 'Bash' && typeof input.command === 'string') S.touched.add(commandShape(input.command))
    } else {
      await escalateAgent($, input.agentId, input.tool, input.file_path, input.command)
    }
    const res = await next(e)
    try {
      const id = input.agentId !== undefined
        ? S.agentRuns.find((x) => x.id === input.agentId)?.decisionId
        : [...S.decisions].reverse().find((d) => !d.agent && d.source !== 'feedback')?.id
      if (id) {
        const r = res as { isError?: boolean; result?: { exitCode?: number | null } }
        const code = r.result && typeof r.result === 'object' ? r.result.exitCode : undefined
        const t = TALLY.get(id) ?? { calls: 0, fails: 0 }
        t.calls++
        if (r.isError === true || (typeof code === 'number' && code !== 0)) t.fails++
        TALLY.set(id, t)
      }
    } catch {}
    return res
  }).catch(($, e, next) => next(e))

  on('command.run', { command: 'route' }, async ($, e) => ({ text: await routerCommand($, `savings ${e.args ?? ''}`) }))
    .catch(() => ({ text: 'router: the command failed; run with claude --debug to see why' }))

  on('command.run', { command: 'router' }, async ($, e) => ({ text: await routerCommand($, e.args) }))
    .catch(() => ({ text: 'router: the command failed; run with claude --debug to see why' }))

  on('command.run', { command: 'model' }, async ($, e, next) => {
    const word = e.args.trim().split(/\s+/)[0] ?? ''
    const t = parseTier(word)
    if (t) { S.sessionPin = t; S.current = routeFor(t, 'session_pin', 'pinned by /model'); status($, routeLine(S.current)); await persist($) }
    else if (/^(default|auto)$/i.test(word)) { S.sessionPin = null; await persist($) }
    return next(e)
  }).catch(($, e, next) => next(e))

  on('command.run', { command: 'effort' }, async ($, e, next) => {
    const w = e.args.trim().toLowerCase()
    if (w === 'low' || w === 'medium' || w === 'high' || w === 'xhigh' || w === 'max') S.effortPin = w
    else if (/^(default|auto|unset)$/.test(w)) S.effortPin = null
    await persist($)
    return next(e)
  }).catch(($, e, next) => next(e))

  on('session.end', async ($, e, next) => { await persist($); return next(e) })
}
