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
  expect(text).toContain('not a bill')
  expect(text).toContain('by model')
  expect(savingsText([], 7, NOW)).toContain('nothing routed yet')
})

test('the header says when the log starts if it begins partway through the window', async () => {
  const text = savingsText([dec({ ts: '2026-12-03T09:15:00Z' }), dec({ ts: '2026-12-03T11:00:00Z' })], 7, NOW)
  expect(text).toContain('log starts 2026-12-03 09:15 UTC')
  expect(text).toContain('Only prompts the router saw')
})

test('the header is unchanged when the log covers the whole window', async () => {
  const text = savingsText([dec({ ts: '2026-11-26T12:30:00Z' }), dec({})], 7, NOW)
  expect(text).toContain('last 7 days · ')
  expect(text.includes('log starts')).toBe(false)
  expect(text).toContain('Only prompts the router saw')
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
  expect(text).toContain('1 of 2 priced from real token counts, the rest are rough guesses')
  expect(savingsText([dec({ usage: used })], 7, NOW)).toContain('All 1 priced from real token counts')
  expect(savingsText([dec({})], 7, NOW)).toContain('rough guesses')
})

test('a turn adds to the decision it ran, and the last known model sticks', async () => {
  const a = addUsage(undefined, { input_tokens: 10, output_tokens: 20, cache_read_input_tokens: 30, cache_creation_input_tokens: 40, model: 'claude-haiku-5-5' })
  const b = addUsage(a, { input_tokens: 1, output_tokens: 2 })
  expect(b).toEqual({ in: 11, out: 22, cacheRead: 30, cacheWrite: 40, model: 'claude-haiku-5-5' })
})

const subUse = { in: 2000, out: 3000, cacheRead: 200000, cacheWrite: 15000, model: 'claude-haiku-5-5' }
const parentDec = (ctx: number) => dec({ id: 'p1', ts: '2026-12-02T11:00:00Z', tier: 'T3', model: 'opus', effort: 'high', context_tokens: ctx, usage: { ...used, model: 'claude-opus-5-5' } })
const subDec = dec({ id: 'a1', ts: '2026-12-02T11:05:00Z', agent: 'general-purpose', delegated: true, calls: 12, usage: subUse })

test('a subagent under a big main chat is credited for its small context, and falls back without a parent', async () => {
  const s = mergeSavings()
  const alone = savingsReport([subDec], 7, NOW)
  expect(alone.credited).toBe(0)
  expect(alone.fromAgents).toBe(costOfUsage('opus', subUse, s) - costOfUsage('haiku', subUse, s))
  const small = savingsReport([parentDec(2000), subDec], 7, NOW)
  const big = savingsReport([parentDec(150000), subDec], 7, NOW)
  expect(big.credited).toBe(1)
  expect(big.fromAgents).toBeGreaterThan(small.fromAgents)
  expect(big.fromAgents).toBeGreaterThan(alone.fromAgents)
  expect(big.fromContext).toBeGreaterThan(0)
  // 13 rereads of 150k on Opus, plus the work on Opus; against Haiku's cost, one reread and a 1500-token brief
  const reread = (150000 * 0.1 * 5) / 1e6
  const want = 13 * reread + costOfUsage('opus', subUse, s) - (costOfUsage('haiku', subUse, s) + reread + (1500 * 25) / 1e6)
  expect(Math.round(big.fromAgents * 1e6)).toBe(Math.round(want * 1e6))
  const text = savingsText([parentDec(150000), subDec], 7, NOW)
  expect(text).toContain('up to $')
  expect(text).toContain('150k-token main chat')
  expect(savingsText([subDec], 7, NOW).includes('main chat')).toBe(false)
  // a parent in another session, or after the subagent, is not its parent
  expect(savingsReport([{ ...parentDec(150000), session: 'other' }, subDec], 7, NOW).credited).toBe(0)
  // a subagent Claude spawned on its own (not the router's hand-off) gets no credit
  expect(savingsReport([parentDec(150000), { ...subDec, delegated: undefined }], 7, NOW).credited).toBe(0)
  expect(savingsReport([{ ...parentDec(150000), ts: '2026-12-02T11:10:00Z' }, subDec], 7, NOW).credited).toBe(0)
})

test('a decision you moved up counts as a loss of its whole cost', async () => {
  const s = mergeSavings()
  const r = savingsReport([dec({ id: 'r1', usage: used }), dec({ source: 'feedback', rescue_of: 'r1', tier: 'T3', model: 'opus' })], 7, NOW)
  expect(r.rescued).toBe(1)
  expect(r.baseline).toBe(0)
  expect(r.fromPrompts).toBe(-costOfUsage('sonnet', used, s))
  expect(r.wasted).toBe(costOfUsage('sonnet', used, s))
  const text = savingsText([dec({ id: 'r1', usage: used }), dec({ source: 'feedback', rescue_of: 'r1' })], 7, NOW)
  expect(text).toContain('1 prompt you moved up cost $')
  expect(text).toContain('before the redo')
  expect(text).toContain('counted as a loss')
})

test('a switched prompt is compared with Opus reading its context from cache', async () => {
  const row = { model: 'sonnet' as const, tier: 'T1' as const, effort: 'medium' as const, context_tokens: 80000, usage: { ...used, cacheWrite: 90000 } }
  const kept = savingsReport([dec(row)], 7, NOW)
  const moved = savingsReport([dec({ ...row, switched: true })], 7, NOW)
  expect(moved.baseline).toBeLessThan(kept.baseline)
  expect(moved.actual).toBe(kept.actual)
  const s = mergeSavings()
  expect(moved.baseline).toBe(costOfUsage('opus', { ...used, cacheWrite: 10000, cacheRead: used.cacheRead + 80000 }, s))
})

test('the redo carried after a correction is priced as its own routed prompt; the feedback line is not', async () => {
  const used = { in: 1000, out: 500, cacheRead: 40000, cacheWrite: 2000, model: 'claude-sonnet-5-5' }
  const redoUsed = { in: 1000, out: 800, cacheRead: 40000, cacheWrite: 0, model: 'claude-opus-5-5' }
  const r = savingsReport([
    dec({ id: 'r1', usage: used }),
    dec({ id: 'f1', source: 'feedback', rescue_of: 'r1', tier: 'T3', model: 'opus' }),
    dec({ id: 'c1', source: 'correction', tier: 'T3', model: 'opus', effort: 'high', usage: redoUsed, calls: 5 }),
  ], 7, NOW)
  expect(r.prompts).toBe(2) // the rescued prompt and the redo
  expect(r.rescued).toBe(1)
  expect(r.measured).toBe(2)
  const redo = r.byModel.find((m) => m.model === 'opus')!
  expect(redo.n).toBe(1)
  expect(redo.actual).toBe(redo.baseline) // Opus on Opus saves nothing, but it is counted
})

test('a delegated Opus subagent saves nothing by model; the credit shows as an upper bound on its own line', async () => {
  const opusUse = { ...subUse, model: 'claude-opus-5-5' }
  const all = [parentDec(600000), { ...subDec, model: 'opus' as const, tier: 'T3' as const, effort: 'high' as const, usage: opusUse }]
  const r = savingsReport(all, 7, NOW)
  const opus = r.byModel.find((m) => m.model === 'opus')
  expect(opus?.n).toBe(2)
  expect(opus?.actual).toBe(opus?.baseline)
  expect(r.fromContext).toBeGreaterThan(0)
  expect(Math.round(r.fromModels * 1e6)).toBe(0)
  const text = savingsText(all, 7, NOW)
  expect(text).toContain('handing work to subagents:  up to $')
  expect(text).toContain('600k-token main chat')
  expect(text).toMatch(/\n  Opus +2 +\$\S+ +same\n/)
  expect(text.includes('cheaper models:')).toBe(false)
})
