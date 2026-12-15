import { expect, test } from 'claude-code/testing'
import { classify } from '../hooks/lib/classify.ts'

const TABLE: [string, string][] = [
  ['what does useMemo do?', 'T0'],
  ['explain this error: TypeError: x is not a function', 'T0'],
  ['how do I list files by size?', 'T0'],
  ['fix the typo in the README', 'T1'],
  ['add a test for parseDate', 'T1'],
  ['rename foo to bar in utils.ts', 'T1'],
  ['refactor the auth module across all files to use the new client', 'T2'],
  ['debug why the build is flaky, not sure why it fails intermittently', 'T2'],
  ['design the architecture for the new sync service and lay out the tradeoffs', 'T3'],
  ['should we use a queue or a cron here? plan the approach', 'T3'],
]

test('table of prompts routes to the expected tier', async () => {
  for (const [prompt, tier] of TABLE) expect(`${prompt} → ${classify(prompt).tier}`).toBe(`${prompt} → ${tier}`)
})

test('a pasted stack trace bumps one tier, at most to T2', async () => {
  const trace = 'fix this\n```\nTraceback (most recent call last):\n  File "a.py", line 1\nValueError: bad\n```'
  expect(classify(trace).tier).toBe('T2')
  const big = 'what is this?\n```\n' + 'x = 1\n'.repeat(200) + '```'
  expect(classify(big).tier).toBe('T1')
})

test('no signal is low confidence at T1', async () => {
  const c = classify('ok go')
  expect(c.tier).toBe('T1')
  expect(c.confidence).toBe('low')
})

test('one dominant signal is high confidence', async () => {
  expect(classify('what does this flag do?').confidence).toBe('high')
})

test('one weak design word does not send a prompt to T3; two do, and the matches are logged', async () => {
  expect(classify('add the plan to the readme').tier).not.toBe('T3')
  expect(classify('plan and design the new caching layer').tier).toBe('T3')
  expect(classify('plan and design the new caching layer').signals).toEqual(expect.arrayContaining(['design:plan', 'design:design']))
  expect(classify('fix the typo in the changelog').signals).toContain('edit:fix')
})
