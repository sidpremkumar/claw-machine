// /route: a rough estimate of what routing saved against running everything on Opus. Pure: no `$`.
//
// Claude Code does not hand the mod its token counts, so this is a model, not a bill: each routed prompt
// (and each subagent) is priced from its logged context size plus a fixed guess of fresh input and output,
// once as routed and once as Opus at high effort. All the guesses are in config.json under `savings`.
import type { Decision, Family, Savings } from './types.ts'
import { DEFAULT_CONFIG, cap } from './types.ts'

const EFFORT_OUT: Record<string, number> = { low: 0.5, medium: 1, high: 1.5 } // thinking tokens grow with effort
const FAMILIES: readonly Family[] = ['haiku', 'sonnet', 'opus']

export const money = (n: number): string => (n >= 100 ? `$${Math.round(n)}` : n >= 10 ? `$${n.toFixed(1)}` : `$${n.toFixed(2)}`)
const pct = (n: number, d: number): string => (d > 0 ? `${Math.round((100 * n) / d)}%` : '-')

export function mergeSavings(own?: Partial<Savings> | null): Savings {
  const d = DEFAULT_CONFIG.savings
  return { ...d, ...(own ?? {}), prices: { ...d.prices, ...(own?.prices ?? {}) } }
}

// cost: dollars for one prompt on `model` at `effort`, with `ctx` tokens of context reread on every call.
export function cost(model: Family, effort: string, ctx: number, s: Savings): number {
  const [pin, pout] = s.prices[model] ?? s.prices.opus
  const input = s.callsPerPrompt * ctx * s.cacheReadRate * pin + s.freshInputTokens * pin
  const output = s.outputTokens * (EFFORT_OUT[effort] ?? 1) * pout
  return (input + output) / 1e6
}

export interface SavingsReport {
  prompts: number
  agents: number
  actual: number
  baseline: number
  byModel: { model: Family; n: number; actual: number; baseline: number }[]
  fromPrompts: number
  fromAgents: number
}

export function savingsReport(all: readonly Decision[], days: number, nowMs: number, own?: Partial<Savings> | null): SavingsReport {
  const s = mergeSavings(own)
  const since = nowMs - days * 86400_000
  // a decision the router made, in the window; feedback lines, mid-run moves and models Claude named itself are not choices of the router
  const rows = all.filter((d) => Date.parse(d.ts) >= since && d.source !== 'feedback' && d.source !== 'named' && !d.mid_run)
  const r: SavingsReport = { prompts: 0, agents: 0, actual: 0, baseline: 0, byModel: FAMILIES.map((model) => ({ model, n: 0, actual: 0, baseline: 0 })), fromPrompts: 0, fromAgents: 0 }
  for (const d of rows) {
    const ctx = d.agent ? 0 : d.context_tokens
    const actual = cost(d.model, d.effort, ctx, s)
    const baseline = cost('opus', 'high', ctx, s)
    r.actual += actual
    r.baseline += baseline
    if (d.agent) { r.agents++; r.fromAgents += baseline - actual } else { r.prompts++; r.fromPrompts += baseline - actual }
    const m = r.byModel.find((x) => x.model === d.model)
    if (m) { m.n++; m.actual += actual; m.baseline += baseline }
  }
  return r
}

export function savingsText(all: readonly Decision[], days: number, nowMs: number, own?: Partial<Savings> | null): string {
  const r = savingsReport(all, days, nowMs, own)
  if (!r.prompts && !r.agents) return `claw-machine savings · last ${days} days · nothing routed yet`
  const saved = r.baseline - r.actual
  const lines = [
    `claw-machine savings · last ${days} days · ${r.prompts} prompts, ${r.agents} subagents`,
    '',
    `saved about ${money(saved)} (${pct(saved, r.baseline)})`,
    `  routed:           ${money(r.actual)}`,
    `  all on Opus/high: ${money(r.baseline)}`,
    '',
    ...r.byModel.filter((m) => m.n).map((m) => `${cap(m.model).padEnd(7)} ${String(m.n).padStart(4)} routed · ${money(m.actual)} instead of ${money(m.baseline)}`),
  ]
  if (r.agents) lines.push('', `prompts saved ${money(r.fromPrompts)} · subagents saved ${money(r.fromAgents)}`)
  lines.push('', 'An estimate at API list prices, not a bill; on a subscription it is the usage you did not spend. Edit `savings` in config.json to match your prices.')
  return lines.join('\n')
}
