// /route: a rough estimate of what routing saved against running everything on Opus. Pure: no `$`.
//
// Each prompt and subagent is priced twice: as routed, and as Opus. When the turn's real token counts were
// logged (`usage`, filled in from turn.complete) those same tokens are priced at both models' rates. Older
// decisions, which have none, are priced from their context size plus a fixed guess of fresh input and output
// (Opus at high effort for the baseline). Prices and guesses are in config.json under `savings`: list prices
// the mod assumes, so the figure is an estimate either way.
//
// Three corrections on top of that:
// - a subagent is compared with the main chat doing the same work: every one of its calls would have reread
//   the main chat's context, on the main chat's model; handing it off costs one main-chat call plus the brief.
// - a decision you moved up (rescue_of) saved nothing: its work was redone, so its whole cost is a loss.
// - when the router switched the main chat's model, the new model had to write the context to its cache;
//   Opus, never switched to, would have read it from cache instead.
//
// Rows `router backfill` rebuilt from transcripts (backfilled) are counted like the rest, from the tokens the
// transcript shows, and reported apart: their route is a guess from the model that answered.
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
  byModel: { model: Family; n: number; actual: number; baseline: number }[] // the model comparison only, never the main-chat credit
  fromModels: number // saved by running on cheaper models: the total saved minus fromContext
  fromPrompts: number
  fromAgents: number
  measured: number // rows priced from real token counts the router logged; the rest are estimates
  backfilled: { prompts: number; agents: number; saved: number } // rows rebuilt from transcripts after their log rows were lost, and their part of the saving
  since?: string // earliest ts among the counted rows
  fromContext: number // the part of fromAgents that comes from the subagent's small context, not its cheaper model (can be negative)
  credited: number // subagents compared with the main chat doing the work (a parent prompt with a context size was found)
  parentContext: number // average main-chat context of those parents, in tokens
  rescued: number // rows you moved up afterwards
  wasted: number // what those rows cost before the redo
}

const inPrice = (f: Family, s: Savings): number => (s.prices[f] ?? s.prices.opus)[0]
const outPrice = (f: Family, s: Savings): number => (s.prices[f] ?? s.prices.opus)[1]

// parentOf: the main-chat prompt a subagent was spawned under, the latest one in its session at or before it.
function parentOf(all: readonly Decision[], a: Decision): Decision | undefined {
  const at = Date.parse(a.ts)
  let best: Decision | undefined
  for (const d of all) {
    if (d.agent || d.source === 'feedback' || d.mid_run || d.session !== a.session || d.id === a.id) continue
    const t = Date.parse(d.ts)
    if (t <= at && (!best || t >= Date.parse(best.ts))) best = d
  }
  return best
}

export function savingsReport(all: readonly Decision[], days: number, nowMs: number, own?: Partial<Savings> | null): SavingsReport {
  const s = mergeSavings(own)
  const since = nowMs - days * 86400_000
  // a decision the router made, in the window; feedback lines, mid-run moves and models Claude named itself are not choices of the router
  const rows = all.filter((d) => Date.parse(d.ts) >= since && d.source !== 'feedback' && d.source !== 'named' && !d.mid_run)
  // decisions you moved up afterwards (by a pin or !up, on a prompt or a subagent); the redo is its own row
  const redone = new Set(all.map((d) => d.rescue_of).filter((x): x is string => !!x))
  const r: SavingsReport = {
    prompts: 0, agents: 0, actual: 0, baseline: 0, byModel: FAMILIES.map((model) => ({ model, n: 0, actual: 0, baseline: 0 })),
    fromModels: 0, fromPrompts: 0, fromAgents: 0, measured: 0, backfilled: { prompts: 0, agents: 0, saved: 0 }, fromContext: 0, credited: 0, parentContext: 0, rescued: 0, wasted: 0,
  }
  let parentCtx = 0
  for (const d of rows) {
    let actual: number
    let baseline: number
    const answered = d.usage ? familyOfModel(d.usage.model) ?? d.model : d.model
    if (d.usage) {
      // the model that answered, which is what the tokens were billed on; the same tokens on Opus is the baseline
      actual = costOfUsage(answered, d.usage, s)
      baseline = costOfUsage('opus', d.usage, s)
      if (!d.backfilled) r.measured++
    } else {
      const ctx = d.agent ? 0 : d.context_tokens
      actual = cost(d.model, d.effort, ctx, s)
      baseline = cost('opus', 'high', ctx, s)
    }
    if (redone.has(d.id)) {
      // its work was done again on a bigger model, so all it cost was a loss
      baseline = 0
      r.rescued++
      r.wasted += actual
    } else if (!d.agent && d.usage && d.switched) {
      // the new model wrote the context to its cache; Opus, already there, would have read it
      const m = Math.max(0, Math.min(d.usage.cacheWrite, d.context_tokens))
      baseline = costOfUsage('opus', { ...d.usage, cacheWrite: d.usage.cacheWrite - m, cacheRead: d.usage.cacheRead + m }, s)
    }
    // the per-model rows compare models only; the main-chat credit below goes into the totals and fromContext
    const m = r.byModel.find((x) => x.model === answered)
    if (m) { m.n++; m.actual += actual; m.baseline += baseline }
    if (!redone.has(d.id) && d.agent && d.usage && d.delegated) {
      // only subagents the router asked for (the switch guard's hand-off) get this credit: one Claude spawned on
      // its own would have been spawned without the router, so its small context is not the router's saving.
      // The main chat doing this itself: each of the subagent's calls, plus its answer, rereads the main chat's
      // context, on the main chat's model. Delegating costs one main-chat call and the brief it writes.
      const p = parentOf(all, d)
      if (p && p.context_tokens > 0) {
        const pf = familyOfModel(p.usage?.model ?? '') ?? p.model
        const reread = (p.context_tokens * s.cacheReadRate * inPrice(pf, s)) / 1e6
        const inMain = ((d.calls ?? 0) + 1) * reread + costOfUsage(pf, d.usage, s)
        const handoff = reread + (s.briefTokens * outPrice(pf, s)) / 1e6
        const plain = baseline - actual
        baseline = inMain
        actual += handoff
        r.fromContext += baseline - actual - plain
        r.credited++
        parentCtx += p.context_tokens
      }
    }
    r.actual += actual
    r.baseline += baseline
    if (d.backfilled) { if (d.agent) r.backfilled.agents++; else r.backfilled.prompts++; r.backfilled.saved += baseline - actual }
    if (d.agent) { r.agents++; r.fromAgents += baseline - actual } else { r.prompts++; r.fromPrompts += baseline - actual }
  }
  if (r.credited) r.parentContext = parentCtx / r.credited
  r.fromModels = r.baseline - r.actual - r.fromContext
  for (const d of rows) if (r.since === undefined || d.ts < r.since) r.since = d.ts
  return r
}

const signed = (n: number): string => (n < 0 ? `-${money(-n)}` : money(n))
const roundsToZero = (n: number): boolean => Math.abs(n) < 0.005

export function savingsText(all: readonly Decision[], days: number, nowMs: number, own?: Partial<Savings> | null): string {
  const r = savingsReport(all, days, nowMs, own)
  if (!r.prompts && !r.agents) return `claw-machine savings · last ${days} days · nothing routed yet`
  const saved = r.baseline - r.actual
  // the log may start partway through the window (mod installed recently); say so
  const late = r.since !== undefined && Date.parse(r.since) - (nowMs - days * 86400_000) > 3600_000
  const span = late && r.since ? ` (log starts ${r.since.slice(0, 10)} ${r.since.slice(11, 16)} UTC)` : ''
  const lines = [
    `claw-machine savings · last ${days} days${span} · ${r.prompts} prompts, ${r.agents} subagents`,
    '',
    `saved about ${signed(saved)} (${pct(saved, r.baseline)})`,
  ]
  if (!roundsToZero(r.fromModels)) lines.push(`  ${'cheaper models:'.padEnd(28)}${signed(r.fromModels)}`)
  if (r.credited && !roundsToZero(r.fromContext)) {
    // an upper bound: it assumes the main chat would have made as many calls as the subagent did
    const k = Math.round(r.parentContext / 1000)
    lines.push(r.fromContext > 0
      ? `  ${'handing work to subagents:'.padEnd(28)}up to ${money(r.fromContext)}   (instead of rereading the ${k}k-token main chat)`
      : `  ${'handing work to subagents:'.padEnd(28)}${signed(r.fromContext)}   (the hand-off cost more than rereading the ${k}k-token main chat)`)
  }
  const bf = r.backfilled
  if (bf.prompts || bf.agents) {
    const what = [bf.prompts ? `${bf.prompts} ${bf.prompts === 1 ? 'prompt' : 'prompts'}` : '', bf.agents ? `${bf.agents} ${bf.agents === 1 ? 'subagent' : 'subagents'}` : ''].filter(Boolean).join(', ')
    lines.push(`  ${'incl. estimated for lost log rows:'.padEnd(28)} ${signed(bf.saved)}   (${what} rebuilt from transcripts)`)
  }
  lines.push('', `${'by model'.padEnd(25)}${'cost'.padEnd(8)}on Opus`)
  for (const m of r.byModel.filter((x) => x.n)) {
    const opus = Math.abs(m.baseline - m.actual) < 0.01 ? 'same' : money(m.baseline)
    lines.push(`${`  ${cap(m.model).padEnd(7)} ${String(m.n).padStart(4)}`.padEnd(25)}${money(m.actual).padEnd(8)}${opus}`)
  }
  if (r.rescued) lines.push('', `${r.rescued} ${r.rescued === 1 ? 'prompt' : 'prompts'} you moved up cost ${money(r.wasted)} before the redo (counted as a loss)`)
  const total = r.prompts + r.agents
  const rebuilt = bf.prompts + bf.agents
  const guessed = total - r.measured - rebuilt
  const priced = rebuilt
    ? `${r.measured} of ${total} priced from real token counts, ${rebuilt} estimated from transcript token counts (log rows lost)${guessed ? ', the rest are rough guesses' : ''}.`
    : r.measured === total
      ? `All ${total} priced from real token counts.`
      : r.measured
        ? `${r.measured} of ${total} priced from real token counts, the rest are rough guesses.`
        : `All ${total} are rough guesses (logged before the mod kept token counts).`
  lines.push('', `${priced} Only prompts the router saw. List prices, not a bill: edit \`savings\` in config.json.`)
  return lines.join('\n')
}
