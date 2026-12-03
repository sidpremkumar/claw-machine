// Shared types and the tier table. Pure: no `$`, no I/O.
import type { HandoffRule } from './handoff.ts'

export type Tier = 'T0' | 'T1' | 'T2' | 'T3'
export type Family = 'haiku' | 'sonnet' | 'opus'
export type Effort = 'low' | 'medium' | 'high'
export type Confidence = 'high' | 'low'
export type Source =
  | 'heuristic' | 'judge' | 'pin' | 'session_pin' | 'risk_floor' | 'switch_guard'
  | 'rule' | 'learned' | 'explore' | 'feedback' | 'delegated' | 'named'

export const TIERS: readonly Tier[] = ['T0', 'T1', 'T2', 'T3']

export const ROUTES: Record<Tier, { model: Family; effort: Effort }> = {
  T0: { model: 'haiku', effort: 'low' },
  T1: { model: 'sonnet', effort: 'medium' },
  T2: { model: 'sonnet', effort: 'high' },
  T3: { model: 'opus', effort: 'high' },
}

export const tierIndex = (t: Tier): number => TIERS.indexOf(t)
export const tierAt = (i: number): Tier => TIERS[Math.max(0, Math.min(TIERS.length - 1, i))] as Tier
export const familyOf = (model: string): Family | null =>
  /haiku/i.test(model) ? 'haiku' : /sonnet/i.test(model) ? 'sonnet' : /opus/i.test(model) ? 'opus' : null
export const tierOfFamily = (f: Family): Tier => (f === 'haiku' ? 'T0' : f === 'sonnet' ? 'T1' : 'T3')
export const cap = (s: string): string => s.charAt(0).toUpperCase() + s.slice(1)

// parseTier reads "T2", "t2", "opus", "Sonnet", "haiku".
export function parseTier(word: string | undefined): Tier | null {
  const s = (word ?? '').trim().toLowerCase()
  if (/^t[0-3]$/.test(s)) return s.toUpperCase() as Tier
  const f = familyOf(s)
  return f ? tierOfFamily(f) : null
}

export interface Route {
  tier: Tier
  model: Family
  effort: Effort
  source: Source
  reason: string
  riskMatches: string[]
  confidence: Confidence
  delegate?: Tier // the main model is pricier than the work needs; hands-on steps should go to a subagent on this tier
  handoff?: HandoffRule // set when a handoff rule (not the switch guard) asked for the subagent
}

// One line of decisions/<session>.jsonl. Prompt text is never here unless logPromptText is on.
export interface Decision {
  id: string
  ts: string
  session: string
  project: string
  prompt_hash: string
  prompt_len: number
  source: Source
  tier: Tier
  model: Family
  effort: Effort
  reason: string
  risk_matches: string[]
  context_tokens: number
  switched: boolean
  confidence: Confidence
  agent?: string
  rescue_of?: string
  overspend_of?: string
  delegate?: Tier // main prompt: the guard kept the model and suggested a subagent on this tier
  delegated?: boolean // subagent: spawned during such a prompt, so it took routine work off the main model
  mid_run?: boolean // a subagent moved up while running (it touched a risky file or command)
  usage?: Usage // the real tokens its turn used, added when the turn completed
  calls?: number // tool calls its turn made, added when the turn completed
  fails?: number // …that errored, or ran a command that exited non-zero
  aborted?: boolean // you interrupted it
  prompt_text?: string
}

// A labeled prompt the router learns from: the person said what tier it should have been.
export interface Example {
  ts: string
  project: string
  tokens: string[]
  tier: Tier
  from?: Tier
  hash: string
  via: 'pin' | 'feedback' | 'cli' | 'rescue'
  summary?: string // a Haiku-written gist of the task (no names, paths or values), shown to the judge
  agent?: string // set when the corrected text was a subagent's task (Explore, general-purpose, …)
}

export interface Rule { match: string; tier: Tier; note?: string }
export interface RiskRule { category: string; patterns: string[] }
export interface Rules { keywords: Rule[]; risk: RiskRule[]; handoff: HandoffRule[] }

export interface Config {
  enabled: boolean
  switchGuardTokens: number
  judge: { enabled: boolean; timeoutMs: number; model: string; maxShots: number; reviewCheapAfterRescue: boolean }
  exploreAgentsOnHaiku: boolean
  routeSubagents: boolean
  escalateSubagents: boolean
  delegateWhenGuarded: boolean
  logPromptText: boolean
  learnThreshold: number
  projectBiasMin: number
  recentKeep: number
  textFooterEntrypoints: string[]
  savings: Savings
}

// Usage: the token counts Claude Code reported for the turn(s) a decision ran, and the model that answered.
export interface Usage { in: number; out: number; cacheRead: number; cacheWrite: number; model: string }

// Savings: the prices and guesses behind /route. prices are [input, output] dollars per million tokens.
export interface Savings {
  prices: Record<Family, [number, number]>
  callsPerPrompt: number
  freshInputTokens: number
  outputTokens: number
  cacheReadRate: number
  cacheWriteRate: number
}

export const DEFAULT_CONFIG: Config = {
  enabled: true,
  switchGuardTokens: 60000,
  judge: { enabled: true, timeoutMs: 3000, model: 'haiku', maxShots: 8, reviewCheapAfterRescue: true },
  exploreAgentsOnHaiku: true,
  routeSubagents: true,
  escalateSubagents: true,
  delegateWhenGuarded: true,
  logPromptText: false,
  learnThreshold: 0.5,
  projectBiasMin: 3,
  recentKeep: 20,
  textFooterEntrypoints: ['t3-code'],
  savings: { prices: { haiku: [1, 5], sonnet: [3, 15], opus: [5, 25] }, callsPerPrompt: 4, freshInputTokens: 6000, outputTokens: 1200, cacheReadRate: 0.1, cacheWriteRate: 1.25 },
}
