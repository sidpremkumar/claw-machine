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

// delegateTo: the tier to hand routine work to, or null when the note stays off. The guard's blocked
// tier is the work's own; the note only pays for itself on a long context, and never for T0 work
// (questions, acknowledgements, status), which the main model answers directly.
export function delegateTo(blocked: Tier | undefined, contextTokens: number, minTokens: number): Tier | null {
  if (!blocked || blocked === 'T0') return null
  return contextTokens >= minTokens ? blocked : null
}

// shouldHandUp: a long chat below Opus whose prompt came out at T3 (the risk floor, the judge, a rule)
// stays on its model, because a switch rewrites the whole context into Opus's cache. The risky part goes
// to an Opus subagent instead. A pin wins, as it does over the guard.
export function shouldHandUp(i: { enabled: boolean; current: Tier | null; proposed: Tier; contextTokens: number; minTokens: number; pinned: boolean }): boolean {
  if (!i.enabled || i.pinned || !i.current || i.proposed !== 'T3') return false
  return ROUTES[i.current].model !== 'opus' && i.contextTokens >= i.minTokens
}

// handedUpTier: the tier for a subagent spawned while the main chat was asked to hand the hard part up.
// A floor, not a cap: anything below it moves to it, anything at or above it stays.
export function handedUpTier(tier: Tier, floor: Tier): Tier | null {
  return tierIndex(tier) < tierIndex(floor) ? floor : null
}

const BRIEF = 'a self-contained brief (it cannot see this conversation) that carries the goal, the files, the decisions already made, and the commands that check the work'
const REPORT = 'Ask for a report of at most 30 lines in this shape: what was done, files touched, commands run and their results, open questions. Tell it not to start subagents of its own. For a follow-up on the same work, send a message to the same subagent (SendMessage) instead of starting a new one.'

// delegateNote: what the main model is told for that one prompt. `agentTokens` (the subagent budget)
// is passed in, so the subagent's own limit reads the same as the wrap-up it gets later. For T2 work
// (changes across several files, a refactor, unclear debugging) the note is firmer: that work is
// multi-step by nature, and the long-context turns that skipped the hand-off were mostly of this kind.
export function delegateNote(to: Tier, contextTokens: number, agentTokens?: number): string {
  const r = ROUTES[to]
  const k = Math.round(contextTokens / 1000)
  return [
    `Model router: this request looks like routine work that would normally run on ${cap(r.model)} (${r.effort} effort).`,
    `This conversation is about ${k}k tokens long, and every tool call you make here rereads all of it, so hand work with several steps to a subagent: call the Agent tool (subagent_type general-purpose) with ${BRIEF}.`,
    to === 'T2'
      ? 'This looks like multi-step work (changes across several files, a refactor, or debugging), so hand it off before you start: do not explore or edit here first. Do it yourself only if it is a question you can answer without tools or a single small edit in a file already in your context.'
      : 'Small edits (under about 20 lines) in files already in your context are cheaper done directly; so is anything that is a single tool call or needs no tools.',
    REPORT,
    ...(agentTokens ? [agentBudgetSentence(agentTokens)] : []),
    'Answer from its report, and open files yourself only if the report gives you a reason to doubt it.',
    'Do not mention this note.',
  ].join(' ')
}

// agentBudgetSentence: the limit a subagent is briefed with. A task bigger than that comes back in parts.
export function agentBudgetSentence(agentTokens: number): string {
  return `Tell the subagent to report back before its own context reaches about ${Math.round(agentTokens / 1000)}k tokens; if the task is bigger than that, it should stop and report what is left, and you send the rest to it (SendMessage) or to a new subagent.`
}

// Context budgets: a long context is reread by every call, so rereading is most of the bill. The main chat
// is nudged to wrap up and hand off at `start`, then again at each further `every` tokens; a subagent is
// told once to report back at its own limit.

// mainBudgetStep: whether this prompt crosses a new budget step, and the step to remember. The steps are
// start, start + every, start + 2·every… `last` is the highest step already nudged (0: none). A context
// that shrank (a /compact) lowers the remembered step, so the next climb is nudged again.
export function mainBudgetStep(contextTokens: number, start: number, every: number, last: number): { fire: boolean; last: number } {
  if (!(start > 0) || contextTokens < start) return { fire: false, last: Math.min(last, 0) }
  const step = every > 0 ? start + Math.floor((contextTokens - start) / every) * every : start
  return step > last ? { fire: true, last: step } : { fire: false, last: Math.min(last, step) }
}

// budgetNote: what the main model is told on a prompt that crosses a step.
export function budgetNote(contextTokens: number): string {
  const k = Math.round(contextTokens / 1000)
  return [
    `Model router: context budget: this conversation is about ${k}k tokens long, and every call you make here rereads all of it.`,
    'Finish what was asked in this prompt, and do not start new work beyond it.',
    'Then end your answer with a short handoff note (the goal, the current state, the files involved, the decisions made, and the next steps) and suggest that the person run /compact or start a fresh session with that note.',
    'Do not mention this note.',
  ].join(' ')
}

// budgetNoteCompacting: the variant for a chat that will be compacted after this answer (budget.autoCompact),
// so it is not asked for a handoff note.
export function budgetNoteCompacting(contextTokens: number): string {
  const k = Math.round(contextTokens / 1000)
  return `Model router: context budget: this conversation is about ${k}k tokens long, and every call you make here rereads all of it. Finish what was asked; the chat will be compacted after this answer. Do not mention this note.`
}

// compactAllowed: whether the main chat may be auto-compacted now. Everything must hold: the setting and
// the router are on, the context is at the limit, the session is not pinned, no subagent is running (its
// result would land in a conversation being rewritten), and the prompt that started the turn was typed,
// not an automated message.
export interface CompactGate { autoCompact: boolean; on: boolean; contextTokens: number; compactTokens: number; pinned: boolean; agentRunning: boolean; automated: boolean }
export function compactSkip(g: CompactGate): string | null {
  if (!g.autoCompact || !g.on || !(g.compactTokens > 0)) return 'off'
  if (g.contextTokens < g.compactTokens) return 'under_limit'
  if (g.pinned) return 'pinned'
  if (g.agentRunning) return 'agent_running'
  if (g.automated) return 'automated_prompt'
  return null
}
export const compactAllowed = (g: CompactGate): boolean => compactSkip(g) === null

// COMPACT_INSTRUCTIONS: what the summary is asked to keep.
export const COMPACT_INSTRUCTIONS = 'Keep the goal, the current state, files touched, decisions made with their reasons, open questions and next steps; drop tool output that has already been acted on.'

// wrapUpNote: what a subagent reads, once, after the tool call that finds its context past its limit.
export function wrapUpNote(contextTokens: number): string {
  const k = Math.round(contextTokens / 1000)
  return `Model router: context budget: your context is about ${k}k tokens, and every call you make rereads all of it. Finish the step you are on and return your report now, without starting new work. In the report, list what is left undone.`
}

// overBudget: whether a subagent with this much context, not yet told, should be told now.
export const overBudget = (contextTokens: number | undefined, agentTokens: number, wrapped: boolean | undefined): boolean =>
  !wrapped && agentTokens > 0 && (contextTokens ?? 0) >= agentTokens

// handUpNote: what the main model is told when it keeps its smaller model and the hard part goes to Opus.
export function handUpNote(kept: Tier, contextTokens: number): string {
  const k = Math.round(contextTokens / 1000)
  return [
    `Model router: this request involves risky or hard work (a change to infrastructure, auth, secrets or production, or a design decision) that your settings run on Opus.`,
    `This conversation is about ${k}k tokens long, and switching it to Opus would rewrite all of it into Opus's cache, so you stay on ${cap(ROUTES[kept].model)}.`,
    `Do not make that change or decision yourself: call the Agent tool (subagent_type general-purpose, model "opus") with ${BRIEF}, then review its report before you go on or answer.`,
    'Reading, explaining, summarising, status checks and small changes that are not risky stay with you.',
    REPORT,
    'Do not mention this note.',
  ].join(' ')
}

// delegatedTier: the tier for a subagent spawned while a delegation stands. Only a guess (heuristics
// or the judge) is capped at the prompt's own tier; a rule, a correction or the risk floor stands.
export function delegatedTier(tier: Tier, source: Source, delegate: Tier): Tier | null {
  if (source !== 'heuristic' && source !== 'judge') return null
  return tierIndex(tier) > tierIndex(delegate) ? delegate : null
}
