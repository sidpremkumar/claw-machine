import { expect, test } from 'claude-code/testing'
import { isAutomatedPrompt, isRelayedMessage } from '../hooks/lib/judge.ts'

test('app-injected event messages are not judged', async () => {
  expect(isAutomatedPrompt('<task-notification>\n<task-id>abc</task-id>\n</task-notification>')).toBe(true)
  expect(isAutomatedPrompt('<ci-monitor-event source="buildkite">build failed</ci-monitor-event>')).toBe(true)
  expect(isAutomatedPrompt('  <side-sessions-event kind="done"/>')).toBe(true)
  expect(isAutomatedPrompt('<pr-review-notification>x</pr-review-notification>')).toBe(true)
})

test('typed prompts are judged as before', async () => {
  expect(isAutomatedPrompt('fix the failing build')).toBe(false)
  expect(isAutomatedPrompt('what does <task-notification> mean in the docs')).toBe(false)
  expect(isAutomatedPrompt('<div>make this centered</div>')).toBe(false)
  expect(isAutomatedPrompt('')).toBe(false)
})

test('messages a headless app relays are told apart from typed prompts', async () => {
  for (const m of [
    '<task-notification>\n<task-id>abc</task-id>\n</task-notification>',
    'Update on pull request #12 (https://example.com/o/r/pull/12), which is watched for you: - 1 new comment',
    'Delegated task node:abc (tidy the docs) [completed]: I opened the PR.',
    '[Board] Tidy the docs "rename things": agent finished — "Pushed."',
    '[Board] Tidy the docs "rename things": agent needs your input — "Which branch?"',
    '[Board] Tidy the docs "rename things": PR #7 was merged. Card: board://1',
  ]) expect([m, isRelayedMessage(m)]).toEqual([m, true])
  for (const m of [
    'fix the failing build',
    '[WIP] refactor the parser across the three modules',
    'what does an Update on pull request message look like?',
  ]) expect([m, isRelayedMessage(m)]).toEqual([m, false])
})
