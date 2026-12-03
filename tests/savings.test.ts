import { expect, test } from 'claude-code/testing'
import { cost, mergeSavings, money, savingsReport, savingsText } from '../hooks/lib/savings.ts'
import type { Decision } from '../hooks/lib/types.ts'

const NOW = Date.parse('2026-12-03T12:00:00Z')
const dec = (o: Partial<Decision>): Decision => ({
  id: 'x', ts: '2026-12-02T12:00:00Z', session: 's', project: 'p', prompt_hash: 'h', prompt_len: 10, source: 'heuristic',
  tier: 'T0', model: 'haiku', effort: 'low', reason: 'r', risk_matches: [], context_tokens: 0, switched: false, confidence: 'high', ...o,
})

test('a cheaper model costs less than Opus for the same prompt', async () => {
  const s = mergeSavings()
  expect(cost('haiku', 'low', 20000, s)).toBeLessThan(cost('sonnet', 'medium', 20000, s))
  expect(cost('sonnet', 'medium', 20000, s)).toBeLessThan(cost('opus', 'high', 20000, s))
})

test('prompts kept on Opus/high save nothing', async () => {
  const r = savingsReport([dec({ tier: 'T3', model: 'opus', effort: 'high', context_tokens: 90000 })], 7, NOW)
  expect(r.prompts).toBe(1)
  expect(r.actual).toBe(r.baseline)
})

test('counts prompts and subagents apart, and skips feedback, named models and old rows', async () => {
  const r = savingsReport([
    dec({}),
    dec({ agent: 'Explore' }),
    dec({ source: 'feedback' }),
    dec({ agent: 'general-purpose', source: 'named', model: 'sonnet' }),
    dec({ agent: 'general-purpose', mid_run: true, model: 'opus', effort: 'high' }),
    dec({ ts: '2026-11-01T00:00:00Z' }),
  ], 7, NOW)
  expect(r.prompts).toBe(1)
  expect(r.agents).toBe(1)
  expect(r.fromPrompts).toBeGreaterThan(0)
  expect(r.fromAgents).toBeGreaterThan(0)
})

test('the text says what it saved and that it is an estimate', async () => {
  const text = savingsText([dec({}), dec({ tier: 'T1', model: 'sonnet', effort: 'medium' })], 7, NOW)
  expect(text).toContain('saved about $')
  expect(text).toContain('Haiku')
  expect(text).toContain('not a bill')
  expect(savingsText([], 7, NOW)).toContain('nothing routed yet')
})

test('your own prices are used, and missing ones fall back', async () => {
  const s = mergeSavings({ prices: { haiku: [0, 0] } } as never)
  expect(s.prices.haiku).toEqual([0, 0])
  expect(s.prices.opus).toEqual([5, 25])
  expect(money(0.456)).toBe('$0.46')
  expect(money(1234.5)).toBe('$1235')
})
