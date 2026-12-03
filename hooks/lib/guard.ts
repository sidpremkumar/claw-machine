// Switch guard: a model change mid-chat re-reads the whole context cold on the new model.
// Effort-only changes (T1 ↔ T2, both Sonnet) keep the cache and always go through. Pure: no `$`.
import type { Tier } from './types.ts'
import type { Source } from './types.ts'
import { ROUTES, cap, tierIndex } from './types.ts'

export interface GuardInput {
  current: Tier | null
  proposed: Tier
  contextTokens: number
  threshold: number
  riskFired: boolean
  pinned: boolean
}

export function applyGuard(i: GuardInput): { tier: Tier; guarded: boolean; reason: string; blocked?: Tier } {
  const pass = { tier: i.proposed, guarded: false, reason: '' }
  if (!i.current || i.pinned || i.riskFired) return pass
  if (ROUTES[i.proposed].model === ROUTES[i.current].model) return pass
  if (i.contextTokens <= i.threshold) return pass
  const d = tierIndex(i.proposed) - tierIndex(i.current)
  const k = `${Math.round(i.contextTokens / 1000)}k context`
  if (d < 0) return { tier: i.current, guarded: true, reason: `switch guard: no downgrade at ${k}`, blocked: i.proposed }
  if (d === 1) return { tier: i.current, guarded: true, reason: `switch guard: one-tier upgrade not worth a cold cache at ${k}` }
  return pass
}

// Delegation: when the guard keeps a pricier model for routine work, the main model is asked to hand
// the hands-on steps to a subagent. A subagent starts with an empty context, so it runs cheaply on
// the tier the prompt would have had, while the main model only writes a brief and reads a report.

// delegateNote: what the main model is told for that one prompt.
export function delegateNote(to: Tier, contextTokens: number): string {
  const r = ROUTES[to]
  const k = Math.round(contextTokens / 1000)
  return [
    `Model router: this request looks like routine work that would normally run on ${cap(r.model)} (${r.effort} effort).`,
    `This conversation is about ${k}k tokens long, and every tool call you make here rereads all of it on your model, so hand the hands-on work to a subagent:`,
    'call the Agent tool (subagent_type general-purpose) with a self-contained brief that states every name, number, path and command it needs (it cannot see this conversation), then answer from its report. Open files yourself only if the report gives you a reason to doubt it.',
    'It runs on a cheaper model with a small context.',
    'Only skip this when the whole request is a single tool call or needs no tools, or when it depends on details from this conversation that you cannot put in a brief.',
    'Do not mention this note.',
  ].join(' ')
}

// delegatedTier: the tier for a subagent spawned while a delegation stands. Only a guess (heuristics
// or the judge) is capped at the prompt's own tier; a rule, a correction or the risk floor stands.
export function delegatedTier(tier: Tier, source: Source, delegate: Tier): Tier | null {
  if (source !== 'heuristic' && source !== 'judge') return null
  return tierIndex(tier) > tierIndex(delegate) ? delegate : null
}
