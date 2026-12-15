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
  expect(footerLine('claude-opus-5-5', null, true)).toBe('↳ Opus · not routed')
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
  expect(text).toContain('delegation: on 1 prompts the main model was asked to hand work to a subagent · 1 subagents took it (1 below Opus)')
})

test('stats report a hand-up apart from a delegation', async () => {
  const base: Pick<Decision, 'session' | 'project' | 'prompt_hash' | 'prompt_len' | 'effort' | 'reason' | 'risk_matches' | 'context_tokens' | 'switched' | 'confidence'> =
    { session: 's', project: 'p', prompt_hash: 'h', prompt_len: 1, effort: 'medium', reason: '', risk_matches: ['iac:terraform'], context_tokens: 300000, switched: false, confidence: 'high' }
  const ts = new Date().toISOString()
  const text = statsText([
    { ...base, id: 'm', ts, source: 'risk_floor', tier: 'T1', model: 'sonnet', delegate: 'T3', handed_up: true },
    { ...base, id: 'a', ts, source: 'delegated', tier: 'T3', model: 'opus', effort: 'high', agent: 'general-purpose', delegated: true, handed_up: true },
  ], 7, Date.now())
  expect(text).toContain('hand-up: on 1 prompts a long chat kept its model and was asked to hand the risky part to an Opus subagent · 1 subagents took it')
  expect(text).not.toContain('delegation:')
})

test('the footer says a long chat kept its model and handed the risky part up', async () => {
  const reason = 'risk floor: iac:terraform; kept Sonnet at 300k context; asked it to hand the risky part to an Opus subagent'
  expect(footerLine('claude-sonnet-5-5', route('sonnet', 'medium', 'risk_floor', reason), true, 'general-purpose Opus'))
    .toBe('↳ T1 · Sonnet · medium · risk floor: iac:terraform; kept Sonnet at 300k context; asked it to hand the risky part to an Opus subagent · subagents: general-purpose Opus')
})

test('the one-line subagent list numbers from the newest', async () => {
  const v = (type: string, tier: 'T0' | 'T1' | 'T3', routed: 'T0' | 'T1' | 'T3', what: string) => ({ type, tier, routed, source: 'heuristic', reason: '', what })
  expect(agentsShort([v('general-purpose', 'T1', 'T3', 'Create infra/main.tf file'), v('Explore', 'T0', 'T0', '')]))
    .toBe('#1 general-purpose → Sonnet (was Opus) "Create infra/main.tf file" · #2 Explore → Haiku')
})

test('stats count the budgets that fired, and say nothing when none did', async () => {
  const base: Pick<Decision, 'session' | 'project' | 'prompt_hash' | 'prompt_len' | 'effort' | 'reason' | 'risk_matches' | 'context_tokens' | 'switched' | 'confidence'> =
    { session: 's', project: 'p', prompt_hash: 'h', prompt_len: 1, effort: 'medium', reason: '', risk_matches: [], context_tokens: 250000, switched: false, confidence: 'high' }
  const ts = new Date().toISOString()
  const row = (id: string, extra: Partial<Decision>): Decision => ({ ...base, id, ts, source: 'heuristic', tier: 'T1', model: 'sonnet', ...extra })
  const none = statsText([row('a', {}), row('b', { agent: 'general-purpose' })], 7, Date.now())
  expect(none).not.toContain('budgets:')
  const text = statsText([
    row('m1', { budget_nudge: 200 }), row('m2', { budget_nudge: 300 }), row('m3', {}), row('m4', { budget_nudge: 400 }), row('m5', { budget_nudge: 500 }),
    row('a1', { agent: 'general-purpose', wrapped_at: 155 }), row('a2', { agent: 'general-purpose', wrapped_at: 160 }), row('a3', { agent: 'Explore' }),
  ], 7, Date.now())
  expect(text).toContain('budgets: main chat nudged 4 times · 2 subagents told to wrap up')
})

test('stats count compactions in the budgets line, alone or with nudges', async () => {
  const base: Pick<Decision, 'session' | 'project' | 'prompt_hash' | 'prompt_len' | 'effort' | 'reason' | 'risk_matches' | 'context_tokens' | 'switched' | 'confidence'> =
    { session: 's', project: 'p', prompt_hash: 'h', prompt_len: 1, effort: 'medium', reason: '', risk_matches: [], context_tokens: 250000, switched: false, confidence: 'high' }
  const ts = new Date().toISOString()
  const row = (id: string, extra: Partial<Decision>): Decision => ({ ...base, id, ts, source: 'heuristic', tier: 'T1', model: 'sonnet', ...extra })
  expect(statsText([row('m1', { compacted_at: 260 })], 7, Date.now())).toContain('budgets: main chat nudged 0 times · 0 subagents told to wrap up · compacted 1 time')
  const both = statsText([row('m1', { budget_nudge: 300, compacted_at: 300 }), row('m2', { compacted_at: 280 }), row('m3', { budget_nudge: 200 })], 7, Date.now())
  expect(both).toContain('main chat nudged 2 times · 0 subagents told to wrap up · compacted 2 times')
  expect(statsText([row('m1', { budget_nudge: 200 })], 7, Date.now())).not.toContain('compacted')
})
