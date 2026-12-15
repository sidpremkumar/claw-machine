// claw-machine CLI. Reads and writes the same files the mod does, so feedback from a terminal
// teaches the router too. Runs under bun, or node 22+ with --experimental-strip-types.
//
//   router                  what the router knows: paths, counts, the last route
//   router stats [days]     decisions by tier, rescue rate, judge call rate
//   router last [n]         the last n routed prompts (any session)
//   router up | down | good | wrong <model|T0-T3>   feedback on the last routed prompt
//   router agents           the last subagents routed (any session), newest first
//   router agent [n] <model|up|down|good>   feedback on subagent #n (default the latest)
//   router rule <tier> <regex>   always route matching prompts to that tier
//   router rules            list rules
//   router try <prompt…>    dry run: what rules, heuristics and the risk floor would pick
//   router backfill [--write | --undo]   rebuild lost log rows from transcripts (dry run by default)
import { existsSync, mkdirSync, readFileSync, readdirSync, writeFileSync, appendFileSync } from 'node:fs'
import { homedir } from 'node:os'
import { join } from 'node:path'
import { classify } from '../hooks/lib/classify.ts'
import { hashOf, matchRule, nearest, suggestRule, tokens } from '../hooks/lib/learn.ts'
import { parseAgentFeedback, parseFeedback, tierAfter, type Feedback } from '../hooks/lib/overrides.ts'
import { DEFAULT_RISK, compileRisk, riskMatches } from '../hooks/lib/risk.ts'
import { DEFAULT_HANDOFF, matchHandoff } from '../hooks/lib/handoff.ts'
import { costOfUsage, familyOfModel, mergeSavings, money, savingsReport, savingsText } from '../hooks/lib/savings.ts'
import { backfillSession, earliestLogged, withoutBackfill, type SubagentTranscript, type TranscriptLine } from '../hooks/lib/backfill.ts'
import { mergeDecisions } from '../hooks/lib/store.ts'
import { agentRow, decisionLine, statsText, tierLabel } from '../hooks/lib/stats.ts'
import type { Decision, Example, Rules, Tier } from '../hooks/lib/types.ts'
import { ROUTES, cap, parseTier, tierIndex } from '../hooks/lib/types.ts'

const DIR = process.env.CLAUDE_PLUGIN_DATA || join(process.env.CLAUDE_CONFIG_DIR || join(homedir(), '.claude'), 'plugins', 'data', 'model-router')
const RULES = join(DIR, 'rules.json')
const EXAMPLES = join(DIR, 'examples.jsonl')
const RECENT = join(DIR, 'recent.json')
const RECENT_AGENTS = join(DIR, 'recent-agents.json')
const DECISIONS = join(DIR, 'decisions')
const PROJECTS = join(process.env.CLAUDE_CONFIG_DIR || join(homedir(), '.claude'), 'projects')

const readJson = <T>(p: string, fallback: T): T => { try { return existsSync(p) ? (JSON.parse(readFileSync(p, 'utf8')) as T) : fallback } catch { return fallback } }
const readJsonl = <T>(p: string): T[] => { try { return existsSync(p) ? readFileSync(p, 'utf8').split('\n').filter(Boolean).map((l) => JSON.parse(l) as T) : [] } catch { return [] } }
const writeJson = (p: string, v: unknown): void => { mkdirSync(DIR, { recursive: true }); writeFileSync(p, JSON.stringify(v, null, 2) + '\n') }

type RecentRow = Decision & { tokens: string[] }

function loadRules(): Rules { const r = readJson<Partial<Rules>>(RULES, {}); return { keywords: r.keywords ?? [], risk: r.risk ?? DEFAULT_RISK, handoff: r.handoff ?? DEFAULT_HANDOFF } }
function allDecisions(): Decision[] {
  if (!existsSync(DECISIONS)) return []
  return readdirSync(DECISIONS).filter((f) => f.endsWith('.jsonl')).flatMap((f) => readJsonl<Decision>(join(DECISIONS, f))).sort((a, b) => a.ts.localeCompare(b.ts))
}

// readRows: a decisions file line by line; `bad` counts lines that did not parse (such a file is never rewritten).
function readRows(p: string): { rows: Decision[]; bad: number } {
  const rows: Decision[] = []
  let bad = 0
  try {
    for (const l of readFileSync(p, 'utf8').split('\n')) {
      if (!l.trim()) continue
      try { rows.push(JSON.parse(l) as Decision) } catch { bad++ }
    }
  } catch { bad++ }
  return { rows, bad }
}
const writeRows = (p: string, rows: readonly Decision[]): void => writeFileSync(p, rows.map((d) => JSON.stringify(d)).join('\n') + (rows.length ? '\n' : ''))
const readTranscript = (p: string): TranscriptLine[] => {
  const out: TranscriptLine[] = []
  try { for (const l of readFileSync(p, 'utf8').split('\n')) { if (!l) continue; try { out.push(JSON.parse(l) as TranscriptLine) } catch {} } } catch {}
  return out
}

// transcripts: every session's main transcript(s) and subagent transcripts under projects/, by session id.
function transcripts(): Map<string, { main: string[]; subagents: string[] }> {
  const out = new Map<string, { main: string[]; subagents: string[] }>()
  if (!existsSync(PROJECTS)) return out
  for (const proj of readdirSync(PROJECTS)) {
    const dir = join(PROJECTS, proj)
    let names: string[] = []
    try { names = readdirSync(dir) } catch { continue }
    for (const f of names) {
      if (!f.endsWith('.jsonl')) continue
      const id = f.slice(0, -6)
      const e = out.get(id) ?? { main: [], subagents: [] }
      e.main.push(join(dir, f))
      const sub = join(dir, id, 'subagents')
      if (existsSync(sub)) for (const a of readdirSync(sub)) if (a.endsWith('.jsonl')) e.subagents.push(join(sub, a))
      out.set(id, e)
    }
  }
  return out
}

// backfill: rows for prompts and subagents whose log rows were lost, rebuilt from transcripts. Reads
// transcripts only; writes only decisions files, and only with --write (or --undo, which takes them out).
function backfill(args: string[]): string {
  const write = args.includes('--write')
  const undo = args.includes('--undo')
  if (!existsSync(DECISIONS)) return `no decisions in ${DECISIONS}`
  const files = readdirSync(DECISIONS).filter((f) => f.endsWith('.jsonl') && f !== 'cli.jsonl')
  if (undo) {
    let rows = 0, touched = 0
    const skipped: string[] = []
    for (const f of files) {
      const p = join(DECISIONS, f)
      const disk = readRows(p)
      const kept = withoutBackfill(disk.rows)
      if (kept.length === disk.rows.length) continue
      if (disk.bad) { skipped.push(f); continue }
      writeRows(p, kept)
      rows += disk.rows.length - kept.length
      touched++
    }
    return [`router backfill --undo: took ${rows} rebuilt rows out of ${touched} decision files`, ...(skipped.length ? [`left alone (lines that do not parse): ${skipped.join(', ')}`] : [])].join('\n')
  }
  const all = allDecisions()
  const since = earliestLogged(all)
  const tx = transcripts()
  const own = readJson<{ savings?: object }>(join(DIR, 'config.json'), {}).savings
  const s = mergeSavings(own)
  const added: Decision[] = []
  const lines: string[] = []
  let covered = 0, early = 0, missing = 0, orphan = 0, written = 0
  const skipped: string[] = []
  for (const f of files) {
    const session = f.slice(0, -6)
    const t = tx.get(session)
    if (!t) { missing++; continue }
    const p = join(DECISIONS, f)
    const disk = readRows(p)
    const subagents: SubagentTranscript[] = t.subagents.map((a) => {
      const meta = readJson<{ agentType?: string; toolUseId?: string }>(a.replace(/\.jsonl$/, '.meta.json'), {})
      return { name: a.split('/').pop() ?? a, ...(meta.agentType ? { agentType: meta.agentType } : {}), ...(meta.toolUseId ? { toolUseId: meta.toolUseId } : {}), lines: readTranscript(a) }
    })
    const r = backfillSession({ session, main: t.main.flatMap(readTranscript), subagents, existing: disk.rows, ...(since ? { since } : {}) })
    covered += r.covered
    early += r.early
    if (r.orphan) orphan += costOfUsage(familyOfModel(r.orphan.model) ?? 'opus', r.orphan, s)
    if (!r.rows.length) continue
    const n = r.rows.filter((d) => !d.agent).length
    const cost = r.rows.reduce((x, d) => x + (d.usage ? costOfUsage(familyOfModel(d.usage.model) ?? d.model, d.usage, s) : 0), 0)
    const gain = savingsReport([...disk.rows, ...r.rows], 3650, Date.now(), own)
    const base = savingsReport(disk.rows, 3650, Date.now(), own)
    const saved = (gain.baseline - gain.actual) - (base.baseline - base.actual)
    lines.push(`  ${session.slice(0, 8)}  ${(r.rows[0]?.project ?? '').slice(0, 28).padEnd(28)} ${String(n).padStart(3)} prompts ${String(r.rows.length - n).padStart(3)} subagents   cost ${money(cost).padStart(6)}   saved ${(saved < 0 ? `-${money(-saved)}` : money(saved)).padStart(6)}`)
    added.push(...r.rows)
    if (write) {
      if (disk.bad) { skipped.push(f); continue }
      // read again right before writing, so rows a running session wrote meanwhile are kept
      writeRows(p, mergeDecisions(readRows(p).rows, r.rows))
      written += r.rows.length
    }
  }
  const prompts = added.filter((d) => !d.agent).length
  const cost = added.reduce((x, d) => x + (d.usage ? costOfUsage(familyOfModel(d.usage.model) ?? d.model, d.usage, s) : 0), 0)
  const opus = added.reduce((x, d) => x + (d.usage ? costOfUsage('opus', d.usage, s) : 0), 0)
  const delta = (days: number): number => {
    const a = savingsReport([...all, ...added], days, Date.now(), own)
    const b = savingsReport(all, days, Date.now(), own)
    return (a.baseline - a.actual) - (b.baseline - b.actual)
  }
  const sessions = new Set(added.map((d) => d.session)).size
  return [
    `router backfill${write ? ' --write' : ' · dry run, nothing written'} · transcripts in ${PROJECTS}`,
    since ? `the mod's first logged row is ${since.slice(0, 10)} ${since.slice(11, 16)} UTC; nothing earlier is rebuilt` : 'no logged rows yet: nothing to compare against',
    '',
    ...(lines.length ? lines : ['  nothing lost: every prompt and subagent in the transcripts has its row']),
    '',
    `total: ${prompts} prompts, ${added.length - prompts} subagents in ${sessions} sessions · cost about ${money(cost)} (${money(opus)} on Opus)`,
    `adds about ${money(delta(3650))} to the saving /route shows (${money(delta(7))} of it in the last 7 days)`,
    `left out: ${covered} still logged, ${early} before the mod started, ${missing} decision files with no transcript${orphan >= 0.005 ? `, ${money(orphan)} of responses before a session's first prompt` : ''}`,
    ...(skipped.length ? [`not written (lines that do not parse): ${skipped.join(', ')}`] : []),
    write ? `wrote ${written} rows (estimates, marked backfilled: true); router backfill --undo takes them out` : 'router backfill --write adds them (estimates, marked backfilled: true); router backfill --undo takes them out again',
  ].join('\n')
}

function feedback(words: string[]): string {
  const fb = parseFeedback(words.join(' '))
  if (!fb) return 'usage: router up | down | good | wrong <haiku|sonnet|opus|T0-T3>'
  const recent = readJson<RecentRow[]>(RECENT, [])
  const last = recent[recent.length - 1]
  if (!last) return 'nothing routed yet (recent.json is empty)'
  return learnFrom(last, fb)
}

function agentFeedback(n: number, fb: Feedback): string {
  const rows = readJson<RecentRow[]>(RECENT_AGENTS, [])
  const row = rows[rows.length - n]
  if (!rows.length) return 'no subagents routed yet (recent-agents.json is empty)'
  if (!row || n < 1) return `there are ${rows.length} subagents on record; router agents lists them`
  return learnFrom(row, fb)
}

function agentsList(): string {
  const rows = readJson<RecentRow[]>(RECENT_AGENTS, [])
  if (!rows.length) return 'no subagents routed yet'
  return [...[...rows].reverse().slice(0, 10).map((d, i) => agentRow(i + 1, { type: d.agent ?? '?', tier: d.tier, routed: d.tier, source: d.source, reason: d.reason, what: d.tokens.slice(0, 8).join(' ') })),
    '', "correct one: router agent opus (the latest) · router agent 2 down"].join('\n')
}

// learnFrom: one correction of a routed prompt or subagent, written as an example and a decision line.
function learnFrom(last: RecentRow, fb: Feedback): string {
  const from = last.tier
  const to: Tier = tierAfter(from, fb)
  const what = last.agent ? `that ${last.agent} subagent` : 'that prompt'
  if (fb.dir !== 'good' && to === from) return `${what} already ran at ${tierLabel(from)}; nothing to change`
  const ex: Example = { ts: new Date().toISOString(), project: last.project, tokens: last.tokens, tier: to, ...(to !== from ? { from } : {}), hash: last.prompt_hash, via: 'cli', ...(last.agent ? { agent: last.agent } : {}) }
  mkdirSync(DIR, { recursive: true })
  appendFileSync(EXAMPLES, JSON.stringify(ex) + '\n')
  const line: Decision = {
    id: `cli-${Date.now().toString(36)}`, ts: ex.ts, session: 'cli', project: last.project, prompt_hash: last.prompt_hash, prompt_len: last.prompt_len,
    source: 'feedback', tier: to, model: ROUTES[to].model, effort: ROUTES[to].effort,
    reason: to === from ? 'you confirmed the route (cli)' : `you corrected ${from} → ${to} (cli)`, risk_matches: [], context_tokens: 0, switched: false, confidence: 'high',
    ...(last.agent ? { agent: last.agent } : {}),
    ...(tierIndex(to) > tierIndex(from) ? { rescue_of: last.id } : tierIndex(to) < tierIndex(from) ? { overspend_of: last.id } : {}),
  }
  mkdirSync(DECISIONS, { recursive: true })
  appendFileSync(join(DECISIONS, 'cli.jsonl'), JSON.stringify(line) + '\n')
  if (to === from) return `noted: ${tierLabel(to)} was right for "${last.tokens.slice(0, 6).join(' ')}…"`
  if (last.agent) return `learned ${from} → ${tierLabel(to)} for ${last.agent} subagent tasks like "${last.tokens.slice(0, 6).join(' ')}…"\nthe running session uses it for the next subagent like that`
  const rule = suggestRule(last.tokens, to)
  return [`learned ${from} → ${tierLabel(to)} for prompts like "${last.tokens.slice(0, 6).join(' ')}…"`,
    'the running session picks this up on its next prompt (it re-reads examples.jsonl each time)',
    rule ? `to make it a rule: router rule ${to} '${rule.match}'` : ''].filter(Boolean).join('\n')
}

function tryPrompt(text: string): string {
  const rules = loadRules()
  const examples = readJsonl<Example>(EXAMPLES)
  const risk = riskMatches(text, [], compileRisk(rules.risk))
  const rule = matchRule(text, rules.keywords)
  const near = nearest(tokens(text), hashOf(text), examples, 0.5)
  const c = classify(text)
  const lines = [
    `heuristic: ${tierLabel(c.tier)} · ${c.confidence} confidence · ${c.reason}${c.confidence === 'low' ? ' → the Haiku judge would run in a session' : ''}`,
    rule ? `rule: /${rule.match}/i → ${tierLabel(rule.tier)} (wins over heuristics)` : 'rule: none matched',
    near ? `learned: ${Math.round(near.sim * 100)}% like a corrected prompt → ${tierLabel(near.example.tier)}` : 'learned: no similar example',
    risk.length ? `risk floor: ${risk.join(', ')} → forced to ${tierLabel('T3')}` : 'risk floor: no match',
  ]
  let final: Tier = risk.length ? 'T3' : rule ? rule.tier : near ? near.example.tier : c.tier
  const ho = risk.length ? null : matchHandoff(text, rules.handoff)
  if (ho) {
    lines.push(`handoff rule: ${ho.label} → ${tierLabel(ho.tier)}; a session on a pricier model is asked to hand it to a ${cap(ROUTES[ho.tier].model)} subagent`)
    if (tierIndex(final) < tierIndex(ho.tier)) final = ho.tier
  }
  lines.push(`→ would run on ${cap(ROUTES[final].model)} · ${ROUTES[final].effort}`)
  return lines.join('\n')
}

function main(argv: string[]): string {
  const [cmd = '', ...rest] = argv
  const af = parseAgentFeedback(argv.join(' '))
  if (af === 'list') return agentsList()
  if (af) return agentFeedback(af.n, af.feedback)
  if (cmd === 'agent' || cmd === 'agents') return 'usage: router agent [n] <haiku|sonnet|opus|T0-T3|up|down|good>'
  switch (cmd) {
    case '': {
      const recent = readJson<RecentRow[]>(RECENT, [])
      const last = recent[recent.length - 1]
      const rules = loadRules()
      return [
        `claw-machine · data in ${DIR}`,
        `rules: ${rules.keywords.length} keyword, ${rules.risk.length} risk categories   examples: ${readJsonl(EXAMPLES).length}   decisions: ${allDecisions().length}`,
        last ? `last route: ${decisionLine(last)}` : 'last route: none yet',
        '', 'router stats | savings | last | up | down | good | wrong <model> | agents | agent [n] <model> | rule <tier> <regex> | rules | try <prompt> | backfill [--write | --undo]',
      ].join('\n')
    }
    case 'stats': return statsText(allDecisions(), Number(rest[0]) || 7, Date.now())
    case 'savings': case 'saved': case 'money': return savingsText(allDecisions(), Number(rest[0]) || 7, Date.now(), readJson<{ savings?: object }>(join(DIR, 'config.json'), {}).savings)
    case 'last': return readJson<RecentRow[]>(RECENT, []).filter((d) => !d.agent).slice(-(Number(rest[0]) || 10)).map(decisionLine).join('\n') || 'none yet'
    case 'up': case 'down': case 'good': case 'ok': case 'wrong': case 'bad': return feedback(argv)
    case 'rule': {
      const t = parseTier(rest[0])
      const pattern = rest.slice(1).join(' ')
      if (!t || !pattern) return "usage: router rule <tier> <regex>   e.g. router rule T3 '\\b(terraform|helm)\\b'"
      try { new RegExp(pattern, 'i') } catch { return `that regex does not compile: ${pattern}` }
      const rules = loadRules()
      rules.keywords.unshift({ match: pattern, tier: t })
      writeJson(RULES, rules)
      return `rule added: /${pattern}/i → ${tierLabel(t)}  (${RULES})`
    }
    case 'rules': {
      const r = loadRules()
      return [`keyword rules (${RULES}):`, ...(r.keywords.length ? r.keywords.map((k) => `  /${k.match}/i → ${k.tier}`) : ['  none']), '',
        'handoff rules (work that belongs on a tier; a pricier session hands it to a subagent):', ...(r.handoff.length ? r.handoff.map((h) => `  ${h.label} → ${tierLabel(h.tier)}`) : ['  none']), '',
        'risk floor → T3:', ...r.risk.map((x) => `  ${x.category}: ${x.patterns.join(', ')}`)].join('\n')
    }
    case 'try': return rest.length ? tryPrompt(rest.join(' ')) : 'usage: router try <prompt text>'
    case 'backfill': return rest.includes('--write') && rest.includes('--undo') ? 'usage: router backfill [--write | --undo]' : backfill(rest)
    case 'path': return DIR
    default: return `unknown command "${cmd}"\nrouter stats | savings | last | up | down | good | wrong <model> | agents | agent [n] <model> | rule <tier> <regex> | rules | try <prompt> | backfill [--write | --undo]`
  }
}

console.log(main(process.argv.slice(2)))
