// /route: a rough estimate of what routing saved against running everything on Opus. Pure: no `$`.
//
// Each prompt and subagent is priced twice: as routed, and as Opus. When the turn's real token counts were
// logged (`usage`, filled in from turn.complete) those same tokens are priced at both models' rates. Older
// decisions, which have none, are priced from their context size plus a fixed guess of fresh input and output
// (Opus at high effort for the baseline). Prices and guesses are in config.json under `savings`: list prices
// the mod assumes, so the figure is an estimate either way.
import type { Decision, Family, Savings, Usage } from './types.ts'
import { DEFAULT_CONFIG, cap } from './types.ts'

const EFFORT_OUT: Record<string, number> = { low: 0.5, medium: 1, high: 1.5 } // thinking tokens grow with effort
const FAMILIES: readonly Family[] = ['haiku', 'sonnet', 'opus']

export const money = (n: number): string => (n >= 100 ? `$${Math.round(n)}` : n >= 10 ? `$${n.toFixed(1)}` : `$${n.toFixed(2)}`)
const pct = (n: number, d: number): string => (d > 0 ? `${Math.round((100 * n) / d)}%` : '-')

export function mergeSavings(own?: Partial<Savings> | null): Savings {
  const d = DEFAULT_CONFIG.savings
  return { ...d, ...(own ?? {}), prices: { ...d.prices, ...(own?.prices ?? {}) } }
}

export function familyOfModel(id: string): Family | null {
  return /haiku/i.test(id) ? 'haiku' : /sonnet/i.test(id) ? 'sonnet' : /opus/i.test(id) ? 'opus' : null
}

// addUsage: fold one turn's token counts (Claude Code's turn.complete usage) into a decision's running total.
export function addUsage(prev: Usage | undefined, u: { input_tokens?: number; output_tokens?: number; cache_read_input_tokens?: number; cache_creation_input_tokens?: number; model?: string }): Usage {
  return {
    in: (prev?.in ?? 0) + (u.input_tokens ?? 0),
    out: (prev?.out ?? 0) + (u.output_tokens ?? 0),
    cacheRead: (prev?.cacheRead ?? 0) + (u.cache_read_input_tokens ?? 0),
    cacheWrite: (prev?.cacheWrite ?? 0) + (u.cache_creation_input_tokens ?? 0),
    model: u.model || prev?.model || '',
  }
}

// costOfUsage: dollars for real token counts at one model's prices.
export function costOfUsage(model: Family, u: Usage, s: Savings): number {
  const [pin, pout] = s.prices[model] ?? s.prices.opus
  return (u.in * pin + u.cacheRead * s.cacheReadRate * pin + u.cacheWrite * s.cacheWriteRate * pin + u.out * pout) / 1e6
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
  measured: number // rows priced from real token counts; the rest are estimates
}

export function savingsReport(all: readonly Decision[], days: number, nowMs: number, own?: Partial<Savings> | null): SavingsReport {
  const s = mergeSavings(own)
  const since = nowMs - days * 86400_000
  // a decision the router made, in the window; feedback lines, mid-run moves and models Claude named itself are not choices of the router
  const rows = all.filter((d) => Date.parse(d.ts) >= since && d.source !== 'feedback' && d.source !== 'named' && !d.mid_run)
  const r: SavingsReport = { prompts: 0, agents: 0, actual: 0, baseline: 0, byModel: FAMILIES.map((model) => ({ model, n: 0, actual: 0, baseline: 0 })), fromPrompts: 0, fromAgents: 0, measured: 0 }
  for (const d of rows) {
    let actual: number
    let baseline: number
    if (d.usage) {
      // the model that answered, which is what the tokens were billed on; the same tokens on Opus is the baseline
      const answered = familyOfModel(d.usage.model) ?? d.model
      actual = costOfUsage(answered, d.usage, s)
      baseline = costOfUsage('opus', d.usage, s)
      r.measured++
    } else {
      const ctx = d.agent ? 0 : d.context_tokens
      actual = cost(d.model, d.effort, ctx, s)
      baseline = cost('opus', 'high', ctx, s)
    }
    r.actual += actual
    r.baseline += baseline
    if (d.agent) { r.agents++; r.fromAgents += baseline - actual } else { r.prompts++; r.fromPrompts += baseline - actual }
    const m = r.byModel.find((x) => x.model === (d.usage ? familyOfModel(d.usage.model) ?? d.model : d.model))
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
    `  routed:            ${money(r.actual)}`,
    `  same work on Opus: ${money(r.baseline)}`,
    '',
    ...r.byModel.filter((m) => m.n).map((m) => `${cap(m.model).padEnd(7)} ${String(m.n).padStart(4)} routed · ${money(m.actual)} instead of ${money(m.baseline)}`),
  ]
  if (r.agents) lines.push('', `prompts saved ${money(r.fromPrompts)} · subagents saved ${money(r.fromAgents)}`)
  const total = r.prompts + r.agents
  lines.push('', r.measured === total
    ? `Priced from the real token counts of all ${total}, at the list prices in config.json, with the same tokens repriced on Opus for the comparison.`
    : r.measured
      ? `${r.measured} of ${total} priced from real token counts; the other ${total - r.measured} (logged before the mod kept them) are rough guesses.`
      : `All ${total} are rough guesses: the mod started keeping real token counts after these were logged.`)
  lines.push('Not a bill: list prices, and on a subscription it is the usage you did not spend. Edit `savings` in config.json to match your prices.')
  return lines.join('\n')
}
