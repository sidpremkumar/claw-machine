import { expect, test } from 'claude-code/testing'
import { applyGuard, delegateNote, delegatedTier } from '../hooks/lib/guard.ts'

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

test('handed-off subagents: a guess is capped, a rule or the risk floor stands', async () => {
  expect(delegatedTier('T2', 'heuristic', 'T1')).toBe('T1')
  expect(delegatedTier('T3', 'judge', 'T0')).toBe('T0')
  expect(delegatedTier('T0', 'heuristic', 'T1')).toBe(null)
  expect(delegatedTier('T3', 'risk_floor', 'T1')).toBe(null)
  expect(delegatedTier('T3', 'rule', 'T1')).toBe(null)
  expect(delegatedTier('T3', 'learned', 'T1')).toBe(null)
})
