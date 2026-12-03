import { expect, test } from 'claude-code/testing'
import { addUsage, cost, costOfUsage, mergeSavings, money, savingsReport, savingsText } from '../hooks/lib/savings.ts'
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
  expect(text).toContain('Not a bill')
  expect(savingsText([], 7, NOW)).toContain('nothing routed yet')
})

test('your own prices are used, and missing ones fall back', async () => {
  const s = mergeSavings({ prices: { haiku: [0, 0] } } as never)
  expect(s.prices.haiku).toEqual([0, 0])
  expect(s.prices.opus).toEqual([5, 25])
  expect(money(0.456)).toBe('$0.46')
  expect(money(1234.5)).toBe('$1235')
})

const used = { in: 1000, out: 2000, cacheRead: 500000, cacheWrite: 20000, model: 'claude-sonnet-5-5' }

test('real token counts are priced at the answering model and repriced on Opus', async () => {
  const s = mergeSavings()
  const r = savingsReport([dec({ model: 'opus', tier: 'T3', usage: used })], 7, NOW)
  expect(r.measured).toBe(1)
  expect(r.actual).toBe(costOfUsage('sonnet', used, s))
  expect(r.baseline).toBe(costOfUsage('opus', used, s))
  expect(r.byModel.find((m) => m.model === 'sonnet')?.n).toBe(1)
  expect(r.actual).toBeLessThan(r.baseline)
})

test('rows without usage stay estimates and the text says so', async () => {
  const text = savingsText([dec({ usage: used }), dec({})], 7, NOW)
  expect(text).toContain('1 of 2 priced from real token counts')
  expect(savingsText([dec({ usage: used })], 7, NOW)).toContain('real token counts of all 1')
  expect(savingsText([dec({})], 7, NOW)).toContain('rough guesses')
})

test('a turn adds to the decision it ran, and the last known model sticks', async () => {
  const a = addUsage(undefined, { input_tokens: 10, output_tokens: 20, cache_read_input_tokens: 30, cache_creation_input_tokens: 40, model: 'claude-haiku-5-5' })
  const b = addUsage(a, { input_tokens: 1, output_tokens: 2 })
  expect(b).toEqual({ in: 11, out: 22, cacheRead: 30, cacheWrite: 40, model: 'claude-haiku-5-5' })
})
