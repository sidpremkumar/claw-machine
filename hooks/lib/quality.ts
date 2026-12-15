// Did routing hurt quality? Signals the router already sees, compared tier by tier. Pure: no `$`.
//
// Nothing here is a model call. A cheaper tier is "worse" only if it shows more of what a bad answer
// causes: you moving the prompt up (a rescue), asking the same thing again, interrupting, or commands
// failing. Opus gets the hardest prompts (the risk floor sends them there), so a cheap tier that merely
// matches it is a good sign, and one that is clearly worse is a reason to raise it.
import type { Decision, Tier } from './types.ts'
import { ROUTES, TIERS } from './types.ts'

export const MIN_PROMPTS = 10 // per tier, before a verdict means anything
const RETRY_WINDOW_MS = 15 * 60_000

export interface TierQuality {
  tier: Tier
  n: number // prompts routed to this tier
  rescued: number // moved up by you afterwards
  retried: number // asked again, in the same words, soon after
  aborted: number // interrupted
  measured: number // prompts whose tool calls were counted
  calls: number
  fails: number // tool calls that errored, or a command that exited non-zero
}

const pct = (n: number, d: number): string => (d ? `${Math.round((100 * n) / d)}%` : '-')
export const failRate = (q: TierQuality): number => (q.measured ? q.fails / q.measured : 0)

export function qualityByTier(all: readonly Decision[], days: number, nowMs: number): TierQuality[] {
  const since = nowMs - days * 86400_000
  const byId = new Map(all.map((d) => [d.id, d]))
  const main = all.filter((d) => !d.agent && d.source !== 'feedback' && !d.mid_run && Date.parse(d.ts) >= since)
  const out = new Map<Tier, TierQuality>(TIERS.map((tier) => [tier, { tier, n: 0, rescued: 0, retried: 0, aborted: 0, measured: 0, calls: 0, fails: 0 }]))
  for (const d of main) {
    const q = out.get(d.tier)
    if (!q) continue
    q.n++
    if (d.aborted) q.aborted++
    if (d.calls !== undefined) { q.measured++; q.calls += d.calls; q.fails += d.fails ?? 0 }
  }
  // a rescue names the decision it corrected
  for (const d of all) {
    if (Date.parse(d.ts) < since || !d.rescue_of) continue
    const hit = byId.get(d.rescue_of)
    if (hit && !hit.agent) out.get(hit.tier)!.rescued++
  }
  // the same prompt twice in a row, close together: the first answer did not do it
  const sessions = new Map<string, Decision[]>()
  for (const d of main) sessions.set(d.session, [...(sessions.get(d.session) ?? []), d])
  for (const rows of sessions.values()) {
    rows.sort((a, b) => Date.parse(a.ts) - Date.parse(b.ts))
    for (let i = 1; i < rows.length; i++) {
      const prev = rows[i - 1]!, cur = rows[i]!
      if (prev.prompt_hash === cur.prompt_hash && Date.parse(cur.ts) - Date.parse(prev.ts) <= RETRY_WINDOW_MS) out.get(prev.tier)!.retried++
    }
  }
  return TIERS.map((t) => out.get(t)!)
}

// verdicts: one line per cheaper tier that looks worse than Opus, or a plain "nothing yet".
export function verdicts(rows: readonly TierQuality[]): string[] {
  const opus = rows.find((r) => r.tier === 'T3')!
  const lines: string[] = []
  let judged = 0
  for (const q of rows) {
    if (q.tier === 'T3' || q.n < MIN_PROMPTS) continue
    judged++
    const r = ROUTES[q.tier]
    const label = `${q.tier} (${r.model}/${r.effort})`
    if (q.rescued / q.n >= 0.15) lines.push(`${label}: you moved ${pct(q.rescued, q.n)} of its prompts up. It is probably too low for that work; teach it with !up or add a rule.`)
    else if (q.retried / q.n >= 0.15) lines.push(`${label}: ${pct(q.retried, q.n)} of its prompts were asked again in the same words.`)
    else if (q.measured >= MIN_PROMPTS && opus.measured >= MIN_PROMPTS && failRate(q) >= failRate(opus) + 0.5) lines.push(`${label}: ${failRate(q).toFixed(1)} failed commands per prompt against ${failRate(opus).toFixed(1)} on Opus.`)
  }
  if (!judged) return [`not enough prompts yet to judge: needs ${MIN_PROMPTS} on a cheaper tier in this window.`]
  return lines.length ? lines : ['no cheaper tier looks worse than Opus on these signals.']
}

export function qualityText(all: readonly Decision[], days: number, nowMs: number): string {
  const rows = qualityByTier(all, days, nowMs)
  if (!rows.some((r) => r.n)) return ''
  const pad = (s: string | number, w: number): string => String(s).padEnd(w)
  const head = `${pad('tier', 18)}${pad('prompts', 9)}${pad('moved up', 10)}${pad('asked twice', 13)}${pad('interrupted', 13)}failed cmds per prompt`
  const body = rows.filter((r) => r.n).map((q) => `${pad(`${q.tier} ${ROUTES[q.tier].model}/${ROUTES[q.tier].effort}`, 18)}${pad(q.n, 9)}${pad(pct(q.rescued, q.n), 10)}${pad(pct(q.retried, q.n), 13)}${pad(pct(q.aborted, q.n), 13)}${q.measured ? failRate(q).toFixed(2) : '-'}`)
  return ['quality by tier (did the cheaper tiers do worse?)', head, ...body, ...verdicts(rows)].join('\n')
}
