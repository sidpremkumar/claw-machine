import { expect, test } from 'claude-code/testing'
import { commandPrompt, emptyPrompt, parseAgentFeedback, parseFeedback, parseOverride, tierAfter } from '../hooks/lib/overrides.ts'

test('prefix pins strip the prefix', async () => {
  expect(parseOverride('!opus design the cache layer')).toEqual({ kind: 'pin', tier: 'T3', text: 'design the cache layer' })
  expect(parseOverride('!haiku what is x')).toEqual({ kind: 'pin', tier: 'T0', text: 'what is x' })
})

test('session pins and unpin', async () => {
  expect(parseOverride('!pin sonnet')).toEqual({ kind: 'session_pin', tier: 'T1' })
  expect(parseOverride('!unpin')).toEqual({ kind: 'unpin' })
})

test('feedback words', async () => {
  expect(parseOverride('!up')).toEqual({ kind: 'feedback', feedback: { dir: 'up' } })
  expect(parseOverride('!wrong opus')).toEqual({ kind: 'feedback', feedback: { dir: 'set', tier: 'T3' } })
  expect(parseOverride('!wrong')).toEqual({ kind: 'feedback', feedback: { dir: 'up' } })
  expect(parseFeedback('good')).toEqual({ dir: 'good' })
})

test('a model named after up/down/bad is the target', async () => {
  expect(parseFeedback('up opus')).toEqual({ dir: 'set', tier: 'T3' })
  expect(parseFeedback('down haiku')).toEqual({ dir: 'set', tier: 'T0' })
  expect(parseFeedback('bad sonnet')).toEqual({ dir: 'set', tier: 'T1' })
  expect(parseFeedback('up T2')).toEqual({ dir: 'set', tier: 'T2' })
  expect(parseFeedback('down')).toEqual({ dir: 'down' })
  expect(parseFeedback('up nonsense')).toEqual({ dir: 'up' })
})

test('ordinary prompts are not overrides', async () => {
  expect(parseOverride('fix the bug!')).toBe(null)
  expect(parseOverride('!important note')).toBe(null)
})

test('subagent feedback forms', async () => {
  expect(parseOverride('!agents')).toEqual({ kind: 'agent_list' })
  expect(parseOverride('!agent')).toEqual({ kind: 'agent_list' })
  expect(parseOverride('!agent opus')).toEqual({ kind: 'agent_feedback', n: 1, feedback: { dir: 'set', tier: 'T3' } })
  expect(parseOverride('!agent 2 down')).toEqual({ kind: 'agent_feedback', n: 2, feedback: { dir: 'down' } })
  expect(parseOverride('!up agent opus')).toEqual({ kind: 'agent_feedback', n: 1, feedback: { dir: 'set', tier: 'T3' } })
  expect(parseOverride('!wrong agent 3 sonnet')).toEqual({ kind: 'agent_feedback', n: 3, feedback: { dir: 'set', tier: 'T1' } })
  expect(parseOverride('!agent #2 good')).toEqual({ kind: 'agent_feedback', n: 2, feedback: { dir: 'good' } })
  expect(parseOverride('!up opus')).toEqual({ kind: 'feedback', feedback: { dir: 'set', tier: 'T3' } })
  expect(parseOverride('!agent smith is here')).toBe(null)
  expect(parseAgentFeedback('stats')).toBe(null)
})

test('tierAfter moves, sets or keeps', async () => {
  expect(tierAfter('T0', { dir: 'up' })).toBe('T1')
  expect(tierAfter('T0', { dir: 'down' })).toBe('T0')
  expect(tierAfter('T1', { dir: 'set', tier: 'T3' })).toBe('T3')
  expect(tierAfter('T2', { dir: 'good' })).toBe('T2')
})

test('a prompt with only an image is sent on the last route, never dropped', async () => {
  expect(emptyPrompt('', 1, false)).toBe('keep')
  expect(emptyPrompt('  ', 2, false)).toBe('keep')
  expect(emptyPrompt('', 1, true)).toBe(null)
  expect(emptyPrompt('', 0, true)).toBe('drop')
  expect(emptyPrompt('', 0, false)).toBe('pass')
  expect(emptyPrompt('look at this', 1, false)).toBe(null)
})

test('a skill or prompt command is routed on its name and arguments; /compact and the router are not', async () => {
  expect(commandPrompt({ name: 'triage-ticket', args: ' move ABC-123 to the next sprint ' })).toBe('move ABC-123 to the next sprint (triage ticket)')
  expect(commandPrompt({ name: 'anthropic-skills:docx', args: '' })).toBe('docx')
  expect(commandPrompt({ name: 'compact', args: 'keep the plan' })).toBe(null)
  expect(commandPrompt({ name: 'router', args: 'stats' })).toBe(null)
})
