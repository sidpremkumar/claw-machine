import { expect, test } from 'claude-code/testing'
import { DEFAULT_HANDOFF, handoffNote, matchHandoff } from '../hooks/lib/handoff.ts'

const hit = (t: string): string | null => matchHandoff(t, DEFAULT_HANDOFF)?.label ?? null

test('merge-conflict work matches', async () => {
  for (const t of [
    'fix the merge conflicts',
    'resolve conflicts on this branch',
    'there are merge conflicts on my PR, can you sort them out',
    'rebase onto main and fix the conflicts',
    'can you fix the conflicts with main',
    'git says CONFLICT (content): Merge conflict in src/app.ts',
    'the file still has <<<<<<< HEAD in it',
    'cherry-pick a1b2c3 hit a conflict',
  ]) expect(hit(t)).toBe('resolving merge conflicts')
})

test('other uses of "conflict" do not', async () => {
  for (const t of [
    'these two requirements conflict, which should win?',
    'is this a conflict of interest',
    'resolve the dependency conflict in package.json',
    'explain how merge sort works',
  ]) expect(hit(t)).toBe(null)
})

test('the note names the cheaper model, the brief and when to keep the work', async () => {
  const note = handoffNote(DEFAULT_HANDOFF[0]!)
  expect(note).toContain('sends this kind of work to Sonnet (high effort)')
  expect(note).toContain('subagent_type general-purpose')
  expect(note).toContain('the branch being merged or rebased')
  expect(note).toContain('Keep the work yourself only if the conflicts are genuinely complex')
})

test('a bad regex in rules.json is skipped', async () => {
  expect(matchHandoff('fix the merge conflicts', [{ match: '(', tier: 'T1', label: 'x' }])).toBe(null)
})
