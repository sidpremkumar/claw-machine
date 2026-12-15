import { expect, test } from 'claude-code/testing'
import { MIN_PROMPTS, failRate, qualityByTier, qualityText, verdicts } from '../hooks/lib/quality.ts'
import type { Decision, Tier } from '../hooks/lib/types.ts'

const NOW = Date.parse('2026-12-03T12:00:00Z')
let n = 0
const dec = (o: Partial<Decision> = {}): Decision => ({
  id: `d${n++}`, ts: '2026-12-02T12:00:00Z', session: 's', project: 'p', prompt_hash: `h${n}`, prompt_len: 10, source: 'heuristic',
  tier: 'T1', model: 'sonnet', effort: 'medium', reason: 'r', risk_matches: [], context_tokens: 0, switched: false, confidence: 'high', ...o,
})
const many = (tier: Tier, count: number, o: Partial<Decision> = {}): Decision[] => Array.from({ length: count }, () => dec({ tier, ...o }))

test('counts prompts, interruptions and failed commands per tier', async () => {
  const rows = qualityByTier([dec({ calls: 4, fails: 1 }), dec({ calls: 2, fails: 0, aborted: true }), dec({ tier: 'T3', model: 'opus', calls: 3, fails: 0 })], 7, NOW)
  const t1 = rows.find((r) => r.tier === 'T1')!
  expect(t1.n).toBe(2)
  expect(t1.aborted).toBe(1)
  expect(t1.measured).toBe(2)
  expect(failRate(t1)).toBe(0.5)
  expect(rows.find((r) => r.tier === 'T3')!.n).toBe(1)
})

test('a rescue counts against the tier it corrected, not subagents or feedback lines', async () => {
  const first = dec()
  const fix = dec({ source: 'feedback', tier: 'T3', rescue_of: first.id })
  const agent = dec({ agent: 'Explore', tier: 'T0' })
  const rows = qualityByTier([first, fix, agent], 7, NOW)
  expect(rows.find((r) => r.tier === 'T1')!.rescued).toBe(1)
  expect(rows.find((r) => r.tier === 'T0')!.n).toBe(0)
  expect(rows.find((r) => r.tier === 'T3')!.n).toBe(0)
})

test('the same prompt asked twice soon after counts against the first answer only', async () => {
  const a = dec({ prompt_hash: 'same', ts: '2026-12-02T12:00:00Z' })
  const b = dec({ prompt_hash: 'same', ts: '2026-12-02T12:05:00Z', tier: 'T3', model: 'opus' })
  const late = dec({ prompt_hash: 'same', ts: '2026-12-02T14:00:00Z' })
  const rows = qualityByTier([a, b, late], 7, NOW)
  expect(rows.find((r) => r.tier === 'T1')!.retried).toBe(1)
  expect(rows.find((r) => r.tier === 'T3')!.retried).toBe(0)
})

test('says so when there is too little data to judge', async () => {
  expect(verdicts(qualityByTier(many('T1', MIN_PROMPTS - 1), 7, NOW))[0]).toContain('not enough prompts')
})

test('flags a cheap tier you keep moving up', async () => {
  const rows = many('T1', 10)
  const fixes = rows.slice(0, 3).map((r) => dec({ source: 'feedback', tier: 'T3', rescue_of: r.id }))
  expect(verdicts(qualityByTier([...rows, ...fixes], 7, NOW)).join('\n')).toContain('you moved 30% of its prompts up')
})

test('flags a cheap tier whose commands fail far more than Opus', async () => {
  const all = [...many('T1', 10, { calls: 5, fails: 2 }), ...many('T3', 10, { model: 'opus', calls: 5, fails: 0 })]
  expect(verdicts(qualityByTier(all, 7, NOW)).join('\n')).toContain('2.0 failed commands per prompt against 0.0 on Opus')
})

test('a clean cheap tier gets a clean verdict, and the text is a table', async () => {
  const all = [...many('T1', 10, { calls: 5, fails: 0 }), ...many('T3', 10, { model: 'opus', calls: 5, fails: 0 })]
  expect(verdicts(qualityByTier(all, 7, NOW))).toEqual(['no cheaper tier looks worse than Opus on these signals.'])
  expect(qualityText(all, 7, NOW)).toContain('quality by tier')
  expect(qualityText([], 7, NOW)).toBe('')
})

test('a prompt carried after a correction is a normal routed prompt, its own row', async () => {
  const first = dec({ tier: 'T1' })
  const feedback = dec({ source: 'feedback', tier: 'T3', rescue_of: first.id })
  const redo = dec({ source: 'correction', tier: 'T3', model: 'opus', calls: 6, fails: 1, aborted: true })
  const rows = qualityByTier([first, feedback, redo], 7, NOW)
  const t3 = rows.find((r) => r.tier === 'T3')!
  expect(t3.n).toBe(1) // the redo, not the feedback line
  expect(t3.measured).toBe(1)
  expect(t3.fails).toBe(1)
  expect(t3.aborted).toBe(1)
  expect(rows.find((r) => r.tier === 'T1')!.rescued).toBe(1)
})
