import { expect, test } from 'claude-code/testing'
import { hashOf, jaccard, matchRule, nearest, needsJudge, pickShots, projectBias, shotLine, suggestRule, tokens } from '../hooks/lib/learn.ts'
import type { Example } from '../hooks/lib/types.ts'

test('tokens drop stopwords, code and pastes', async () => {
  expect(tokens('Please fix the flaky Terraform plan ```code here```')).toEqual(['fix', 'flaky', 'terraform', 'plan'])
})

test('nearest finds a corrected prompt above the threshold', async () => {
  const ex: Example = { ts: '2026-12-01T00:00:00Z', project: 'p', tokens: ['fix', 'flaky', 'terraform', 'plan'], tier: 'T3', from: 'T1', hash: 'x', via: 'feedback' }
  const hit = nearest(tokens('fix the flaky terraform plan again'), 'other', [ex], 0.5)
  expect(hit?.example.tier).toBe('T3')
  expect(nearest(tokens('write docs'), 'other', [ex], 0.5)).toBe(null)
  expect(nearest([], 'x', [ex], 0.5)?.sim).toBe(1)
})

test('a re-corrected prompt uses the latest correction', async () => {
  const old: Example = { ts: '2026-12-01T00:00:00Z', project: 'p', tokens: ['confused'], tier: 'T1', from: 'T0', hash: 'h', via: 'feedback' }
  const fix: Example = { ...old, ts: '2026-12-02T00:00:00Z', tier: 'T3' }
  expect(nearest(['confused'], 'h', [old, fix], 0.5)?.example.tier).toBe('T3')
  expect(nearest(['confused'], 'other', [old, fix], 0.5)?.example.tier).toBe('T3')
})

test('rule suggestions need two distinctive words', async () => {
  expect(suggestRule(['confused'], 'T3')).toBe(null)
  expect(suggestRule(['terraform', 'flaky', 'plan'], 'T3')?.match).toBe('\\b(terraform|flaky)\\b')
})

test('rules match as case-insensitive regexes', async () => {
  const r = matchRule('Deploy the Helm chart', [{ match: '\\bhelm\\b', tier: 'T3' }])
  expect(r?.tier).toBe('T3')
  expect(matchRule('hello', [{ match: '(', tier: 'T0' }])).toBe(null)
})

test('project bias follows repeated corrections in one direction', async () => {
  const now = Date.parse('2026-12-03T00:00:00Z')
  const up = (i: number): Example => ({ ts: '2026-12-02T00:00:00Z', project: 'p', tokens: [`w${i}`], tier: 'T2', from: 'T1', hash: `${i}`, via: 'feedback' })
  expect(projectBias([up(1), up(2), up(3)], 'p', 3, now).bias).toBe(1)
  expect(projectBias([up(1), up(2)], 'p', 3, now).bias).toBe(0)
  expect(projectBias([up(1), up(2), up(3)], 'other', 3, now).bias).toBe(0)
})

test('hash is stable under whitespace and case', async () => {
  expect(hashOf('Fix  this')).toBe(hashOf('fix this'))
  expect(jaccard(['a', 'b'], ['b', 'c'])).toBe(1 / 3)
})

const ex = (hash: string, toks: string[], tier: Example['tier'], extra: Partial<Example> = {}): Example =>
  ({ ts: '2026-12-02T00:00:00Z', project: 'p', tokens: toks, tier, hash, via: 'feedback', ...extra })

test('the judge is shown the closest corrections first, then the newest', async () => {
  const all = [ex('a', ['date', 'parser', 'tests'], 'T3'), ex('b', ['spinner', 'css'], 'T0'), ex('c', ['readme', 'typo'], 'T0'), ex('d', ['parser', 'fuzz'], 'T2')]
  expect(pickShots(all, ['fuzz', 'parser'], 'p', 3).map((e) => e.hash)).toEqual(['d', 'a', 'c'])
  expect(pickShots(all, ['nothing'], 'p', 2).map((e) => e.hash)).toEqual(['d', 'c'])
})

test('a prompt corrected twice is shown once, with its latest tier', async () => {
  const all = [ex('a', ['date', 'parser'], 'T2'), ex('a', ['date', 'parser'], 'T3')]
  expect(pickShots(all, ['date'], 'p', 5).map((e) => e.tier)).toEqual(['T3'])
})

test('a shot line prefers the summary and says who decided', async () => {
  expect(shotLine(ex('a', ['date', 'parser'], 'T3', { from: 'T1', summary: 'write property tests for a date parser' })))
    .toBe('- T3 (the router had picked T1; the user corrected it): write property tests for a date parser')
  expect(shotLine(ex('b', ['spinner', 'css'], 'T0'))).toBe('- T0 (the user confirmed this): keywords: spinner, css')
})

test('the judge runs when unsure, near a correction, or on cheap routes after a rescue', async () => {
  const base = { lowConfidence: false, tier: 'T1' as const, nearSim: 0, recentUps: 0, reviewCheap: true }
  expect(needsJudge(base)).toBe(false)
  expect(needsJudge({ ...base, lowConfidence: true })).toBe(true)
  expect(needsJudge({ ...base, nearSim: 0.25 })).toBe(true)
  expect(needsJudge({ ...base, recentUps: 1 })).toBe(true)
  expect(needsJudge({ ...base, recentUps: 1, tier: 'T2' })).toBe(false)
  expect(needsJudge({ ...base, recentUps: 1, reviewCheap: false })).toBe(false)
})

test('a subagent example tells the judge it was a subagent task', async () => {
  const ex: Example = { ts: '2026-12-01T00:00:00Z', project: 'p', tokens: ['find', 'callers'], tier: 'T1', from: 'T0', hash: 'h', via: 'feedback', agent: 'Explore', summary: 'trace callers across services' }
  expect(shotLine(ex)).toBe("- T1 (the router had picked T0; the user corrected it) [subagent task, Explore]: trace callers across services")
})
