import { expect, test } from 'claude-code/testing'
import { loadRules, mergeDecisions } from '../hooks/lib/store.ts'
import { PROD_PATTERN } from '../hooks/lib/risk.ts'
import type { Decision } from '../hooks/lib/types.ts'

const d = (id: string, extra: Partial<Decision> = {}): Decision => ({ id, ts: '2026-12-03T12:00:00Z', session: 's', tier: 'T1', model: 'sonnet', effort: 'medium', source: 'heuristic', reason: '', risk_matches: [], context_tokens: 0, ...extra }) as Decision

test('a resumed session with an empty memory keeps the rows already on disk', () => {
  const out = mergeDecisions([d('a'), d('b')], [d('c')])
  expect(out.map((x) => x.id)).toEqual(['a', 'b', 'c'])
})

test('a row in memory replaces its copy on disk, in place', () => {
  const out = mergeDecisions([d('a'), d('b')], [d('a', { calls: 7 }), d('b'), d('c')])
  expect(out.map((x) => x.id)).toEqual(['a', 'b', 'c'])
  expect(out[0]!.calls).toBe(7)
})

test('loading an old rules.json swaps the bare prod pattern and writes the file back', async () => {
  const own = { keywords: [{ match: 'mine', tier: 'T1' }], risk: [{ category: 'prod', patterns: ['prod', 'delete'] }] }
  const written = new Map<string, string>()
  // a stand-in for the engine's fs and env: the data folder holds only this rules.json
  const $ = {
    env: { get: async (k: string) => (k === 'CLAUDE_PLUGIN_DATA' ? '/data' : undefined) },
    fs: {
      exists: async (p: string) => p === '/data/rules.json',
      read: async () => JSON.stringify(own),
      write: async (p: string, text: string) => { written.set(p, text) },
    },
  }
  const rules = await loadRules($ as never, '/plugin')
  expect(rules.risk[0]!.patterns).toEqual([PROD_PATTERN, 'delete'])
  expect(rules.keywords).toEqual(own.keywords as never)
  const file = written.get('/data/rules.json')
  expect(file).toBeDefined()
  expect(JSON.parse(file!).risk[0].patterns[0]).toBe(PROD_PATTERN)
  expect(JSON.parse(file!).keywords).toEqual(own.keywords)
  // a second load finds nothing to change and writes nothing
  own.risk = JSON.parse(file!).risk
  written.clear()
  await loadRules($ as never, '/plugin')
  expect(written.size).toBe(0)
})
