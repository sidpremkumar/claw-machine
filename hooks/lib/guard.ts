// Switch guard: a model change mid-chat re-reads the whole context cold on the new model.
// Effort-only changes (T1 ↔ T2, both Sonnet) keep the cache and always go through. Pure: no `$`.
import type { Tier } from './types.ts'
import { ROUTES, tierIndex } from './types.ts'

export interface GuardInput {
  current: Tier | null
  proposed: Tier
  contextTokens: number
  threshold: number
  riskFired: boolean
  pinned: boolean
}

export function applyGuard(i: GuardInput): { tier: Tier; guarded: boolean; reason: string } {
  const pass = { tier: i.proposed, guarded: false, reason: '' }
  if (!i.current || i.pinned || i.riskFired) return pass
  if (ROUTES[i.proposed].model === ROUTES[i.current].model) return pass
  if (i.contextTokens <= i.threshold) return pass
  const d = tierIndex(i.proposed) - tierIndex(i.current)
  const k = `${Math.round(i.contextTokens / 1000)}k context`
  if (d < 0) return { tier: i.current, guarded: true, reason: `switch guard: no downgrade at ${k}` }
  if (d === 1) return { tier: i.current, guarded: true, reason: `switch guard: one-tier upgrade not worth a cold cache at ${k}` }
  return pass
}
