import { expect, test } from 'claude-code/testing'
import { applyGuard, budgetNote, budgetNoteCompacting, compactAllowed, COMPACT_INSTRUCTIONS, delegateNote, mainBudgetStep, overBudget, wrapUpNote, delegateTo, delegatedTier, handUpNote, handedUpTier, shouldHandUp } from '../hooks/lib/guard.ts'

test('first prompt and small contexts route freely', async () => {
  expect(applyGuard({ current: null, proposed: 'T0', contextTokens: 0, threshold: 60000, riskFired: false, pinned: false }).tier).toBe('T0')
  expect(applyGuard({ current: 'T3', proposed: 'T0', contextTokens: 10000, threshold: 60000, riskFired: false, pinned: false }).tier).toBe('T0')
})

test('past the threshold, no downgrade and no one-tier model upgrade', async () => {
  const big = { contextTokens: 90000, threshold: 60000, riskFired: false, pinned: false }
  expect(applyGuard({ current: 'T3', proposed: 'T1', ...big }).tier).toBe('T3')
  expect(applyGuard({ current: 'T2', proposed: 'T3', ...big }).tier).toBe('T2')
  expect(applyGuard({ current: 'T0', proposed: 'T2', ...big }).tier).toBe('T2')
})

test('effort-only changes keep the cache and always pass', async () => {
  expect(applyGuard({ current: 'T2', proposed: 'T1', contextTokens: 90000, threshold: 60000, riskFired: false, pinned: false }).tier).toBe('T1')
})

test('risk and pins beat the guard', async () => {
  expect(applyGuard({ current: 'T1', proposed: 'T3', contextTokens: 90000, threshold: 60000, riskFired: true, pinned: false }).tier).toBe('T3')
  expect(applyGuard({ current: 'T3', proposed: 'T0', contextTokens: 90000, threshold: 60000, riskFired: false, pinned: true }).tier).toBe('T0')
})

test('a blocked downgrade names the tier it would have had', async () => {
  const big = { contextTokens: 275000, threshold: 60000, riskFired: false, pinned: false }
  expect(applyGuard({ current: 'T3', proposed: 'T1', ...big }).blocked).toBe('T1')
  expect(applyGuard({ current: 'T2', proposed: 'T3', ...big }).blocked).toBe(undefined)
  expect(applyGuard({ current: 'T3', proposed: 'T1', ...big, contextTokens: 1000 }).blocked).toBe(undefined)
})

test('the delegation note names the cheaper model and the context size', async () => {
  const note = delegateNote('T1', 275000)
  expect(note).toContain('Sonnet (medium effort)')
  expect(note).toContain('about 275k tokens')
  expect(note).toContain('subagent_type general-purpose')
})

test('the delegation note carries the brief, the report shape and the limits', async () => {
  const note = delegateNote('T1', 275000)
  expect(note).toContain('several steps')
  expect(note).toContain('under about 20 lines')
  expect(note).toContain('the goal, the files, the decisions already made, and the commands that check the work')
  expect(note).toContain('at most 30 lines')
  expect(note).toContain('what was done, files touched, commands run and their results, open questions')
  expect(note).toContain('not to start subagents of its own')
  expect(note).toContain('send a message to the same subagent')
})

test('the hand-off note only goes out on a long context, and never for T0 work', async () => {
  expect(delegateTo('T1', 275000, 150000)).toBe('T1')
  expect(delegateTo('T2', 150000, 150000)).toBe('T2')
  expect(delegateTo('T1', 149999, 150000)).toBe(null)
  expect(delegateTo('T0', 400000, 150000)).toBe(null)
  expect(delegateTo(undefined, 400000, 150000)).toBe(null)
})

test('a long chat below Opus hands a T3 prompt up instead of switching', async () => {
  const base = { enabled: true, current: 'T1' as const, proposed: 'T3' as const, contextTokens: 300000, minTokens: 150000, pinned: false }
  expect(shouldHandUp(base)).toBe(true)
  expect(shouldHandUp({ ...base, current: 'T0' })).toBe(true)
  expect(shouldHandUp({ ...base, current: 'T3' })).toBe(false) // already on Opus
  expect(shouldHandUp({ ...base, contextTokens: 100000 })).toBe(false) // a short chat just switches
  expect(shouldHandUp({ ...base, proposed: 'T2' })).toBe(false)
  expect(shouldHandUp({ ...base, pinned: true })).toBe(false) // pins win
  expect(shouldHandUp({ ...base, enabled: false })).toBe(false) // escalateViaSubagent off: the old switch
  expect(shouldHandUp({ ...base, current: null })).toBe(false)
})

test('subagents under a hand-up are raised to Opus, never lowered', async () => {
  expect(handedUpTier('T1', 'T3')).toBe('T3')
  expect(handedUpTier('T0', 'T3')).toBe('T3')
  expect(handedUpTier('T3', 'T3')).toBe(null)
})

test('the hand-up note keeps the chat on its model and sends the risky part to Opus', async () => {
  const note = handUpNote('T1', 300000)
  expect(note).toContain('about 300k tokens')
  expect(note).toContain('you stay on Sonnet')
  expect(note).toContain('model "opus"')
  expect(note).toContain('Do not make that change or decision yourself')
  expect(note).toContain('review its report')
  expect(note).toContain('at most 30 lines')
})

test('handed-off subagents: a guess is capped, a rule or the risk floor stands', async () => {
  expect(delegatedTier('T2', 'heuristic', 'T1')).toBe('T1')
  expect(delegatedTier('T3', 'judge', 'T0')).toBe('T0')
  expect(delegatedTier('T0', 'heuristic', 'T1')).toBe(null)
  expect(delegatedTier('T3', 'risk_floor', 'T1')).toBe(null)
  expect(delegatedTier('T3', 'rule', 'T1')).toBe(null)
  expect(delegatedTier('T3', 'learned', 'T1')).toBe(null)
})

test('the delegation note tells the subagent when to report back, from the setting passed in', async () => {
  expect(delegateNote('T1', 275000, 150000)).toContain('report back before its own context reaches about 150k tokens')
  expect(delegateNote('T1', 275000, 120000)).toContain('about 120k tokens')
  expect(delegateNote('T1', 275000)).not.toContain('report back before')
})

test('the main budget steps at start, then every `every` tokens, once each', async () => {
  const step = (ctx: number, last: number) => mainBudgetStep(ctx, 200000, 100000, last)
  expect(step(199999, 0)).toEqual({ fire: false, last: 0 })
  expect(step(200000, 0)).toEqual({ fire: true, last: 200000 })
  expect(step(250000, 200000)).toEqual({ fire: false, last: 200000 })
  expect(step(299999, 200000).fire).toBe(false)
  expect(step(300000, 200000)).toEqual({ fire: true, last: 300000 })
  expect(step(520000, 300000)).toEqual({ fire: true, last: 500000 }) // a jump skips to the step it is at
  expect(step(90000, 300000)).toEqual({ fire: false, last: 0 }) // after a /compact the climb starts over
  expect(step(250000, 400000)).toEqual({ fire: false, last: 200000 })
  expect(mainBudgetStep(500000, 200000, 0, 200000).fire).toBe(false) // every=0: one nudge only
  expect(mainBudgetStep(500000, 0, 100000, 0).fire).toBe(false) // start=0: off
})

test('the main-chat note asks to finish, then hand off with /compact or a fresh session', async () => {
  const note = budgetNote(250000)
  expect(note).toContain('about 250k tokens')
  expect(note).toContain('Finish what was asked')
  expect(note).toContain('handoff note')
  expect(note).toContain('the goal, the current state, the files involved, the decisions made, and the next steps')
  expect(note).toContain('/compact')
  expect(note).toContain('fresh session')
})

test('a subagent is told once, when its context is at its limit', async () => {
  expect(overBudget(149999, 150000, false)).toBe(false)
  expect(overBudget(undefined, 150000, undefined)).toBe(false)
  expect(overBudget(150000, 150000, false)).toBe(true)
  expect(overBudget(200000, 150000, true)).toBe(false)
  expect(wrapUpNote(155000)).toContain('about 155k tokens')
  expect(wrapUpNote(155000)).toContain('return your report now')
  expect(wrapUpNote(155000)).toContain('what is left undone')
})

test('the compacting note says the chat will be compacted and asks for no handoff note', async () => {
  const note = budgetNoteCompacting(262000)
  expect(note).toContain('about 262k tokens')
  expect(note).toContain('Finish what was asked; the chat will be compacted after this answer.')
  expect(note).toContain('Do not mention this note.')
  expect(note).not.toContain('handoff')
  expect(note).not.toContain('/compact')
})

test('auto-compact needs every condition', async () => {
  const ok = { autoCompact: true, on: true, contextTokens: 250000, compactTokens: 250000, pinned: false, agentRunning: false, automated: false }
  expect(compactAllowed(ok)).toBe(true)
  expect(compactAllowed({ ...ok, autoCompact: false })).toBe(false)
  expect(compactAllowed({ ...ok, on: false })).toBe(false)
  expect(compactAllowed({ ...ok, contextTokens: 249999 })).toBe(false)
  expect(compactAllowed({ ...ok, compactTokens: 0 })).toBe(false)
  expect(compactAllowed({ ...ok, pinned: true })).toBe(false)
  expect(compactAllowed({ ...ok, agentRunning: true })).toBe(false)
  expect(compactAllowed({ ...ok, automated: true })).toBe(false)
  expect(COMPACT_INSTRUCTIONS).toContain('next steps')
})

test('the delegation note is firmer for multi-step (T2) work', async () => {
  const t2 = delegateNote('T2', 275000)
  expect(t2).toContain('multi-step work')
  expect(t2).toContain('hand it off before you start')
  expect(t2).not.toContain('under about 20 lines')
  expect(t2).toContain('at most 30 lines')
  expect(delegateNote('T1', 275000)).toContain('under about 20 lines')
  expect(delegateNote('T1', 275000)).not.toContain('multi-step work')
})
