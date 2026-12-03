import { expect, test } from 'claude-code/testing'
import { agentRow, agentsBrief, agentsShort, footerLine, statsText, whyOf } from '../hooks/lib/stats.ts'
import type { Decision } from '../hooks/lib/types.ts'

const route = (model: string, effort: string, source: string, reason: string) => ({ tier: model === 'haiku' ? 'T0' : model === 'opus' ? 'T3' : 'T1', model, effort, source, reason })

test('names the model that answered and why it was picked', async () => {
  expect(footerLine('claude-opus-5-5', route('opus', 'high', 'risk_floor', 'risk floor: iac:terraform, prod:prod'), true))
    .toBe('↳ T3 · Opus · high · risk floor: iac:terraform, prod:prod')
  expect(footerLine('claude-haiku-5-5', route('haiku', 'low', 'heuristic', 'question shape'), true))
    .toBe('↳ T0 · Haiku · low · heuristic: question shape')
})

test('flags an answer from a model other than the routed one', async () => {
  expect(footerLine('claude-sonnet-5-5', route('opus', 'high', 'heuristic', 'design words'), true))
    .toBe('↳ T3 · Sonnet · high · heuristic: design words (routed opus)')
})

test('says when the router is off, and stays quiet with no model', async () => {
  expect(footerLine('claude-opus-5-5', null, false)).toBe('↳ Opus · router off')
  expect(footerLine(undefined, route('opus', 'high', 'pin', 'x'), true)).toBe(null)
})

test('a reason never repeats its own label', async () => {
  expect(whyOf('switch_guard', 'switch guard: no downgrade at 316k context')).toBe('no downgrade at 316k context')
  expect(whyOf('judge', 'judge: greeting')).toBe('greeting')
  expect(whyOf('risk_floor', 'risk floor: iac:terraform')).toBe('iac:terraform')
  expect(footerLine('claude-opus-5-5', route('opus', 'high', 'switch_guard', 'switch guard: no downgrade at 316k context'), true))
    .toBe('↳ T3 · Opus · high · switch guard: no downgrade at 316k context')
})

test('the footer names the turn\'s subagents', async () => {
  const brief = agentsBrief([{ type: 'Explore', tier: 'T0' }, { type: 'Explore', tier: 'T0' }, { type: 'general-purpose', tier: 'T3', escalated: 'iac:*.tf' }])
  expect(brief).toBe('Explore Haiku ×2, general-purpose Opus↑')
  expect(footerLine('claude-sonnet-5-5', route('sonnet', 'medium', 'heuristic', 'edit words'), true, brief))
    .toBe('↳ T1 · Sonnet · medium · heuristic: edit words · subagents: Explore Haiku ×2, general-purpose Opus↑')
  expect(agentsBrief([])).toBe('')
})

test('a subagent row says what changed since it was routed', async () => {
  const row = agentRow(1, { type: 'general-purpose', tier: 'T3', routed: 'T1', source: 'heuristic', reason: 'edit words', what: 'Update the terraform module', escalated: 'iac:terraform', running: true })
  expect(row).toBe('#1 general-purpose · T3 Opus/high · heuristic: edit words (routed T1; moved up mid-run: iac:terraform) · running\n  "Update the terraform module"')
  expect(agentRow(2, { type: 'Explore', tier: 'T1', routed: 'T0', source: 'explore', reason: 'read-only Explore agent', what: '' }))
    .toBe('#2 Explore · T1 Sonnet/medium · explore: read-only Explore agent (routed T0; you corrected it)')
})

test('stats count subagents apart from your prompts', async () => {
  const base: Pick<Decision, 'session' | 'project' | 'prompt_hash' | 'prompt_len' | 'effort' | 'reason' | 'risk_matches' | 'context_tokens' | 'switched' | 'confidence'> =
    { session: 's', project: 'p', prompt_hash: 'h', prompt_len: 1, effort: 'low', reason: '', risk_matches: [], context_tokens: 0, switched: false, confidence: 'high' }
  const ts = new Date().toISOString()
  const all: Decision[] = [
    { ...base, id: 'a', ts, source: 'explore', tier: 'T0', model: 'haiku', agent: 'Explore' },
    { ...base, id: 'b', ts, source: 'feedback', tier: 'T1', model: 'sonnet', agent: 'Explore', rescue_of: 'a' },
    { ...base, id: 'c', ts, source: 'risk_floor', tier: 'T3', model: 'opus', agent: 'general-purpose', mid_run: true },
    { ...base, id: 'd', ts, source: 'heuristic', tier: 'T0', model: 'haiku' },
  ]
  const text = statsText(all, 7, Date.now())
  expect(text).toContain('subagents: 1 (Haiku 1) · you moved 1 up, 0 down · 1 moved to Opus mid-run')
  expect(text).toMatch(/T0 haiku\/low\s+1\s+0\s/)
})

test('stats report delegation', async () => {
  const base: Pick<Decision, 'session' | 'project' | 'prompt_hash' | 'prompt_len' | 'effort' | 'reason' | 'risk_matches' | 'context_tokens' | 'switched' | 'confidence'> =
    { session: 's', project: 'p', prompt_hash: 'h', prompt_len: 1, effort: 'high', reason: '', risk_matches: [], context_tokens: 275000, switched: false, confidence: 'high' }
  const ts = new Date().toISOString()
  const text = statsText([
    { ...base, id: 'm', ts, source: 'switch_guard', tier: 'T3', model: 'opus', delegate: 'T1' },
    { ...base, id: 'a', ts, source: 'delegated', tier: 'T1', model: 'sonnet', agent: 'general-purpose', delegated: true },
  ], 7, Date.now())
  expect(text).toContain('delegation: on 1 long-context prompts the main model was asked to hand off routine steps · 1 subagents took them (1 below Opus)')
})

test('the one-line subagent list numbers from the newest', async () => {
  const v = (type: string, tier: 'T0' | 'T1' | 'T3', routed: 'T0' | 'T1' | 'T3', what: string) => ({ type, tier, routed, source: 'heuristic', reason: '', what })
  expect(agentsShort([v('general-purpose', 'T1', 'T3', 'Create infra/main.tf file'), v('Explore', 'T0', 'T0', '')]))
    .toBe('#1 general-purpose → Sonnet (was Opus) "Create infra/main.tf file" · #2 Explore → Haiku')
})
