// Learning: what the person corrected becomes a rule, an example, or a project bias. Pure: no `$`.
//
// Three layers, cheapest first:
//   1. keyword rules (rules.json → keywords): a regex the person wrote, wins outright
//   2. examples (examples.jsonl): bag-of-words nearest neighbour over corrected prompts
//   3. project bias: a project whose low tiers keep getting bumped starts one tier higher on
//      low-confidence prompts (and one lower if it keeps getting bumped down)
import type { Example, Rule, Tier } from './types.ts'
import { tierIndex } from './types.ts'

const STOP = new Set(('a an the and or but if then else of to in on at for from with without by as is are was were be been being ' +
  'this that these those it its i me my we our you your they them their he she his her do does did done can could should would will ' +
  'just please thanks ok okay also very really so too not no yes up down out into over under again here there now when where why how ' +
  'what which who whom all any some each every both few more most other such only own same than then once about above after before ' +
  'between through during while because until although like make makes made get gets got go goes went let lets want wants need needs ' +
  'use uses using used one two three thing things way file files code').split(/\s+/))

// tokens: lowercase content words, fenced code and pastes removed, deduplicated, at most 60.
export function tokens(text: string): string[] {
  const typed = text
    .replace(/<pasted_content\b[^>]*>[\s\S]*?<\/pasted_content[^>]*>/gi, ' ')
    .replace(/```[\s\S]*?```/g, ' ')
    .toLowerCase()
  const out = new Set<string>()
  for (const w of typed.split(/[^a-z0-9_$.\-/]+/)) {
    const t = w.replace(/^[.\-/]+|[.\-/]+$/g, '')
    if (t.length < 3 || STOP.has(t) || /^\d+$/.test(t)) continue
    out.add(t)
    if (out.size >= 60) break
  }
  return [...out]
}

export function jaccard(a: readonly string[], b: readonly string[]): number {
  if (!a.length || !b.length) return 0
  const sa = new Set(a)
  let inter = 0
  for (const w of new Set(b)) if (sa.has(w)) inter++
  return inter / (sa.size + new Set(b).size - inter)
}

// hashOf: FNV-1a over the normalized prompt. Stable, cheap, synchronous; not a secret.
export function hashOf(text: string): string {
  const s = text.trim().toLowerCase().replace(/\s+/g, ' ')
  let h = 0x811c9dc5
  for (let i = 0; i < s.length; i++) {
    h ^= s.charCodeAt(i)
    h = Math.imul(h, 0x01000193) >>> 0
  }
  return `fnv1a:${h.toString(16).padStart(8, '0')}`
}

export function matchRule(text: string, rules: readonly Rule[]): Rule | null {
  for (const r of rules) {
    try { if (new RegExp(r.match, 'i').test(text)) return r } catch { /* bad regex: skipped */ }
  }
  return null
}

// nearest: the most similar labeled example at or above `threshold`; an exact hash is a certain match.
// Searched newest first, so when the same prompt was corrected twice the latest correction wins.
export function nearest(toks: readonly string[], hash: string, examples: readonly Example[], threshold: number): { example: Example; sim: number } | null {
  let bestEx: Example | null = null
  let bestSim = 0
  for (let i = examples.length - 1; i >= 0; i--) {
    const ex = examples[i]
    if (!ex) continue
    if (ex.hash === hash) return { example: ex, sim: 1 }
    const sim = jaccard(toks, ex.tokens)
    if (sim > bestSim) { bestSim = sim; bestEx = ex }
  }
  return bestEx && bestSim >= threshold ? { example: bestEx, sim: bestSim } : null
}

// projectBias: over the last 30 days, in this project, did corrections mostly go up or down?
export function projectBias(examples: readonly Example[], project: string, min: number, nowMs: number): { bias: -1 | 0 | 1; ups: number; downs: number } {
  const since = nowMs - 30 * 86400_000
  let ups = 0
  let downs = 0
  for (const ex of examples) {
    if (ex.project !== project || !ex.from) continue
    if (Date.parse(ex.ts) < since) continue
    const d = tierIndex(ex.tier) - tierIndex(ex.from)
    if (d > 0) ups++
    else if (d < 0) downs++
  }
  const bias: -1 | 0 | 1 = ups - downs >= min ? 1 : downs - ups >= min ? -1 : 0
  return { bias, ups, downs }
}

// suggestRule: the words that set a corrected prompt apart, offered as a rule the person can accept.
export function suggestRule(toks: readonly string[], tier: Tier): Rule | null {
  const picks = toks.filter((t) => t.length >= 5 && !/[./]/.test(t)).slice(0, 2)
  if (picks.length < 2) return null
  return { match: `\\b(${picks.join('|')})\\b`, tier, note: 'suggested from feedback' }
}

// bestSim: how close the nearest example comes, by shared words.
export function bestSim(toks: readonly string[], examples: readonly Example[]): number {
  let best = 0
  for (const ex of examples) best = Math.max(best, jaccard(toks, ex.tokens))
  return best
}

// pickShots: the corrections the judge sees as worked examples. The closest by shared words come first
// (this project's ahead of others on a tie), then the most recent, up to k, newest example per prompt.
export function pickShots(examples: readonly Example[], toks: readonly string[], project: string, k: number): Example[] {
  const latest = new Map<string, Example>()
  for (const ex of examples) latest.set(ex.hash, ex)
  const pool = [...latest.values()]
  const close = pool
    .map((ex, i) => ({ ex, i, sim: jaccard(toks, ex.tokens), own: ex.project === project ? 1 : 0 }))
    .filter((x) => x.sim > 0)
    .sort((a, b) => b.sim - a.sim || b.own - a.own || b.i - a.i)
    .slice(0, k)
    .map((x) => x.ex)
  for (let i = pool.length - 1; i >= 0 && close.length < k; i--) {
    const ex = pool[i]
    if (ex && !close.includes(ex)) close.push(ex)
  }
  return close
}

// shotLine: one example as the judge reads it.
export function shotLine(ex: Example): string {
  const what = ex.summary ? ex.summary : `keywords: ${ex.tokens.slice(0, 12).join(', ')}`
  const was = ex.from && ex.from !== ex.tier ? ` (the router had picked ${ex.from}; the user corrected it)` : ' (the user confirmed this)'
  const who = ex.agent ? ` [subagent task, ${ex.agent}]` : ''
  return `- ${ex.tier}${was}${who}: ${what}`
}

// needsJudge: the judge runs when the heuristics are unsure, when a past correction comes close
// without matching, or (after a rescue in this project) when the heuristics pick a cheap route,
// because under-routing is the mistake that costs a redo.
export function needsJudge(i: { lowConfidence: boolean; tier: Tier; nearSim: number; recentUps: number; reviewCheap: boolean }): boolean {
  if (i.lowConfidence) return true
  if (i.nearSim >= 0.2) return true
  return i.reviewCheap && i.recentUps > 0 && tierIndex(i.tier) <= 1
}
