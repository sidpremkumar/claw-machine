// End-to-end through the real hooks: prompts, steps, subagent spawns and tool calls go through the
// mod as the engine would send them, with a stand-in beneath for the model.
import { expect, mock, test } from 'claude-code/testing'
import type { Engine, TestBody } from 'claude-code/testing'
import type { Decision } from '../hooks/lib/types.ts'
import { statsText } from '../hooks/lib/stats.ts'
import { COMPACT_INSTRUCTIONS } from '../hooks/lib/guard.ts'

type On = Parameters<TestBody>[1]

const usage = (n: number) => ({ input_tokens: 1000, output_tokens: 10, cache_read_input_tokens: n - 1000, cache_creation_input_tokens: 0, model: 'claude-sonnet-5-5' })

// rig: stand-ins beneath the mod. `ctx` is the context size every step reports; `seen` the model each step was sent on.
function rig($: Engine, on: On, ctx: { n: number }) {
  const seen: { agentId?: string; model: string }[] = []
  on('turn.step', async function* (_$, e) {
    seen.push({ ...(e.agentId !== undefined ? { agentId: e.agentId } : {}), model: e.model })
    return { turnId: e.turnId, index: e.index, answer: '', toolUses: [], stopReason: 'end_turn', usage: usage(ctx.n) } as never
  })
  const slashed: string[] = [] // the /compact runs that reached the bottom (the mod's own, and a plain-text one a test submits)
  on('prompt.submit', async (_$, e) => { if (e.text.startsWith('/compact')) slashed.push(e.text); return { text: e.text, ...(e.context ? { context: e.context } : {}) } })
  on('command.run', { command: 'compact' }, async (_$, e) => { slashed.push(`/compact ${e.args}`); return { text: '' } as never })
  let agents = 0
  on('agent.spawn', async (_$, e) => ({ model: e.model ?? 'unset', agentId: `a${++agents}` }))
  const ran = { n: 0 }
  on('tool.call', async () => { ran.n++; return { isError: false, result: {} } as never })
  const submit = async (text: string): Promise<{ text?: string; context?: readonly string[]; drop?: string }> => (await $.prompt.submit({ text, wait: true, origin: { kind: 'user' } } as never)) as never
  // step: one main-loop request; returns the model the mod sent it on
  const step = async (agentId?: string): Promise<string> => {
    for await (const _c of $.turn.step({ turnId: 't', index: 0, model: 'claude-sonnet-5-5', messageCount: 1, ...(agentId ? { agentId } : {}) } as never)) { /* drain */ }
    return seen[seen.length - 1]!.model
  }
  const spawn = async (subagentType: string, prompt: string, model?: string): Promise<{ model: string; agentId?: string }> =>
    (await $.agent.spawn({ tool_use_id: 'u', prompt, description: 'd', subagentType, provider: 'main', parentModel: 'claude-sonnet-5-5', background: false, fork: false, ...(model ? { model } : {}) } as never)) as never
  const tool = (input: Record<string, unknown>) => $.tool.call(input as never)
  // complete: the main loop's turn ends (an answer unless said otherwise); `agentId` ends that subagent's turn instead
  const complete = (extra: Record<string, unknown> = {}) =>
    $.turn.complete({ answer: 'done', durationMs: 1, isAborted: false, turnId: 't', reason: 'answer', ...extra } as never)
  return { submit, step, spawn, tool, ran, complete, slashed }
}

const NOTE = /Model router: this request/

test('a long chat on Sonnet keeps its model and hands a risky prompt up to an Opus subagent', async ($, on) => {
  const ctx = { n: 300000 }
  const t = rig($, on, ctx)
  await t.submit('!unpin')
  await t.submit('fix the typo in the README')
  expect(await t.step()).toBe('sonnet')
  const r = await t.submit('update the terraform module for the vpc')
  expect(r.context?.join(' ')).toContain('model "opus"')
  expect(await t.step()).toBe('sonnet') // kept: no cold cache on Opus
  expect((await t.spawn('general-purpose', 'edit infra/main.tf for the new vpc')).model).toBe('opus')
  expect((await t.spawn('Explore', 'find where the module is used')).model).not.toBe('opus')
  expect((await t.spawn('general-purpose', 'tidy the readme', 'sonnet')).model).toBe('opus') // a named model is raised too
})

test('a short chat just switches to Opus, with no note', async ($, on) => {
  const ctx = { n: 40000 }
  const t = rig($, on, ctx)
  await t.submit('!unpin')
  await t.submit('fix the typo in the README')
  await t.step()
  const r = await t.submit('update the terraform module for the vpc')
  expect(r.context).toBeUndefined()
  expect(await t.step()).toBe('opus')
})

test('the hand-off note needs a long context and is never sent for T0 work', async ($, on) => {
  const ctx = { n: 300000 }
  const t = rig($, on, ctx)
  await t.submit('!unpin')
  await t.submit('!opus design the caching layer for the api')
  await t.step()
  // a question on a 300k Opus chat: kept on Opus by the guard, answered directly
  const q = await t.submit('what does this function return?')
  expect(q.context?.join(' ') ?? '').not.toMatch(NOTE)
  expect(await t.step()).toBe('opus')
  // routine edit: kept on Opus, hand-off note attached
  const edit = await t.submit('rename the foo variable in utils.ts to bar')
  expect(edit.context?.join(' ')).toContain('under about 20 lines')
  await t.step()
  // below delegateMinTokens: kept on Opus but no note
  ctx.n = 100000
  await t.step()
  const small = await t.submit('rename the baz variable in utils.ts to qux')
  expect(small.context?.join(' ') ?? '').not.toMatch(NOTE)
})

test('a relayed message gets no hand-off note; a typed one does', async ($, on) => {
  const ctx = { n: 300000 }
  const t = rig($, on, ctx)
  await t.submit('!unpin')
  await t.submit('!opus design the caching layer for the api')
  await t.step()
  const relayed = await t.submit('Update on pull request #12 (https://example.com/o/r/pull/12), which is watched for you: rename the foo variable in utils.ts to bar')
  expect(relayed.context?.join(' ') ?? '').not.toMatch(NOTE)
  expect(await t.step()).toBe('opus') // still held by the guard
  const typed = await t.submit('rename the foo variable in utils.ts to bar')
  expect(typed.context?.join(' ')).toMatch(NOTE)
})

test("a relayed reply carrying the router's footer is not raised to Opus by it", async ($, on) => {
  const ctx = { n: 20000 }
  const t = rig($, on, ctx)
  await t.submit('!unpin')
  await t.submit('summarise the readme')
  await t.step()
  await t.submit('[Board] Tidy docs: agent finished — "Fixed the typo in the readme.\n\n↳ T3 · Opus · high · risk floor: prod:prod, iac:*.tf"')
  expect(await t.step()).not.toBe('opus')
})

test('reading infra does not carry into the next prompt; changing it does', async ($, on) => {
  const ctx = { n: 20000 }
  const t = rig($, on, ctx)
  await t.submit('!unpin')
  await t.submit('summarise the readme')
  await t.step()
  await t.tool({ tool: 'Read', file_path: 'infra/main.tf' })
  await t.tool({ tool: 'Bash', command: 'git show origin/main:infra/iam.tf | grep -n role' })
  await t.submit('thanks')
  expect(await t.step()).not.toBe('opus')
  await t.tool({ tool: 'Edit', file_path: 'infra/main.tf' })
  await t.submit('thanks')
  expect(await t.step()).toBe('opus')
  await t.tool({ tool: 'Bash', command: 'terraform apply -auto-approve' })
  await t.submit('thanks')
  expect(await t.step()).toBe('opus')
})

test('a subagent that only reads infra stays put; one that changes it moves to Opus', async ($, on) => {
  const ctx = { n: 20000 }
  const t = rig($, on, ctx)
  await t.submit('!unpin')
  await t.submit('fix the typo in the README')
  await t.step()
  const a = await t.spawn('general-purpose', 'rename the foo variable in utils.ts to bar')
  expect(a.model).toBe('sonnet')
  await t.tool({ tool: 'Bash', command: 'ls infra/ && head -60 infra/AGENTS.md && grep -n prod infra/main.tf', agentId: a.agentId })
  expect(await t.step(a.agentId)).toBe('sonnet')
  await t.tool({ tool: 'Bash', command: 'git show origin/main:.buildkite/prod-deploy-comms/runStep.ts', agentId: a.agentId })
  expect(await t.step(a.agentId)).toBe('sonnet')
  await t.tool({ tool: 'Bash', command: 'terraform apply -auto-approve', agentId: a.agentId })
  expect(await t.step(a.agentId)).toBe('opus')
})

test('the prompt carried after !up is routed on its own, as a correction', async ($, on) => {
  const ctx = { n: 20000 }
  const t = rig($, on, ctx)
  await t.submit('!unpin')
  await t.submit('what is a monad?')
  await t.step()
  const fb = await t.submit('!up opus')
  expect(fb.drop).toContain('learned')
  const redo = await t.submit('explain monads again, properly')
  expect(redo.drop).toBeUndefined()
  expect(await t.step()).toBe('opus')
  const last = (await $.command.run({ command: 'router', args: 'last 5' } as never)) as unknown as { text: string }
  expect(last.text).toMatch(/correction: tier from your last feedback/)
  expect(last.text).not.toMatch(/feedback: tier from your last feedback/)
})

// handUp: a long Sonnet chat, then a risky prompt, so the main chat is asked to hand the change up
async function handUp(t: ReturnType<typeof rig>): Promise<void> {
  await t.submit('!unpin')
  await t.submit('fix the typo in the README')
  await t.step()
  const r = await t.submit('update the terraform module for the vpc')
  expect(r.context?.join(' ')).toContain('model "opus"')
  expect(await t.step()).toBe('sonnet')
}

test('backstop: a risky command run by the main chat during a hand-up moves it to Opus', async ($, on) => {
  const t = rig($, on, { n: 300000 })
  await handUp(t)
  await t.tool({ tool: 'Bash', command: 'terraform apply -auto-approve' }) // the call itself goes through (a block would throw here)
  expect(t.ran.n).toBe(1)
  expect(await t.step()).toBe('opus')
  expect(await t.step()).toBe('opus') // and stays there for the rest of the prompt
  const last = (await $.command.run({ command: 'router', args: 'last 5' } as never)) as unknown as { text: string }
  expect(last.text).toContain('risk floor mid-run: iac:terraform')
  expect(last.text).toContain('main chat made the risky change itself during a hand-up')
})

test('backstop: an Edit of a .tf file by the main chat during a hand-up moves it to Opus', async ($, on) => {
  const t = rig($, on, { n: 300000 })
  await handUp(t)
  await t.tool({ tool: 'Edit', file_path: 'infra/main.tf' })
  expect(await t.step()).toBe('opus')
})

test('backstop: reads and read-only commands during a hand-up do not move it', async ($, on) => {
  const t = rig($, on, { n: 300000 })
  await handUp(t)
  await t.tool({ tool: 'Read', file_path: 'infra/main.tf' })
  await t.tool({ tool: 'Bash', command: 'ls infra/prod' })
  await t.tool({ tool: 'Bash', command: 'git show origin/main:infra/iam.tf | grep -n role' })
  await t.tool({ tool: 'Edit', file_path: 'README.md' }) // a write, but not a risky path
  expect(await t.step()).toBe('sonnet')
  // the subagent floor still stands
  expect((await t.spawn('general-purpose', 'edit infra/main.tf')).model).toBe('opus')
})

test('backstop: outside a hand-up nothing changes', async ($, on) => {
  const t = rig($, on, { n: 40000 })
  await t.submit('!unpin')
  await t.submit('fix the typo in the README')
  await t.step()
  await t.tool({ tool: 'Bash', command: 'terraform apply -auto-approve' })
  await t.tool({ tool: 'Edit', file_path: 'infra/main.tf' })
  expect(await t.step()).toBe('sonnet')
  const last = (await $.command.run({ command: 'router', args: 'last 5' } as never)) as unknown as { text: string }
  expect(last.text).not.toContain('mid-run')
})

test('the call count is saved after every tool call, so a reload mid-turn keeps it', async ($, on) => {
  const kv = new Map<string, unknown>()
  on('store.set', async (_$, e) => { kv.set(e.key, e.value); return { value: undefined } as never })
  on('store.get', async (_$, e) => ({ value: kv.get(e.key) }) as never)
  on('store.keys', async () => ({ value: [...kv.keys()] }) as never)
  on('store.delete', async (_$, e) => { kv.delete(e.key); return { value: undefined } as never })
  const ctx = { n: 40000 }
  const t = rig($, on, ctx)
  await t.submit('!unpin')
  await t.submit('fix the typo in the README')
  await t.tool({ tool: 'Read', file_path: 'README.md' })
  await t.tool({ tool: 'Edit', file_path: 'README.md' })
  const key = [...kv.keys()].find((k) => k.startsWith('mrt:'))
  expect(key).toBeDefined()
  const saved = Object.values(kv.get(key!) as Record<string, { calls: number }>)
  expect(saved.reduce((n, x) => n + x.calls, 0)).toBe(2)
})

// logged: the decisions the mod wrote to its log (the test engine has no files; this catches the write).
function logged(on: On): () => Decision[] {
  const files = new Map<string, string>()
  on('fs.write', async (_$, e) => { files.set(e.path, e.text); return { value: undefined } as never })
  return () => [...files].filter(([p]) => p.includes('/decisions/')).flatMap(([, text]) => text.split('\n').filter(Boolean).map((l) => JSON.parse(l) as Decision))
}

const BUDGET = /Model router: context budget: this conversation/

test('budget: the main chat is nudged at 200k, not again at 250k, again at 300k, never under 200k', async ($, on) => {
  const decisions = logged(on)
  const ctx = { n: 150000 }
  const t = rig($, on, ctx)
  await t.submit('!unpin')
  await t.submit('fix the typo in the README')
  await t.step()
  const under = await t.submit('rename the foo variable in utils.ts to bar')
  expect(under.context?.join(' ') ?? '').not.toMatch(BUDGET)
  ctx.n = 200000
  await t.step()
  const at200 = await t.submit('rename the baz variable in utils.ts to qux')
  expect(at200.context?.join(' ')).toMatch(BUDGET)
  expect(at200.context?.join(' ')).toContain('about 200k tokens')
  expect(at200.context?.join(' ')).toContain('handoff note')
  expect(at200.context?.join(' ')).toContain('/compact')
  ctx.n = 250000
  await t.step()
  const at250 = await t.submit('rename the quux variable in utils.ts to corge')
  expect(at250.context?.join(' ') ?? '').not.toMatch(BUDGET)
  ctx.n = 300000
  await t.step()
  const at300 = await t.submit('rename the grault variable in utils.ts to garply')
  expect(at300.context?.join(' ')).toMatch(BUDGET)
  expect(at300.context?.join(' ')).toContain('about 300k tokens')
  // a compaction lowers the context; the next climb past 200k is nudged again
  ctx.n = 60000
  await t.step()
  await t.submit('rename the waldo variable in utils.ts to fred')
  ctx.n = 210000
  await t.step()
  expect((await t.submit('rename the plugh variable in utils.ts to xyzzy')).context?.join(' ')).toMatch(BUDGET)
  expect(decisions().filter((d) => d.budget_nudge !== undefined).map((d) => d.budget_nudge)).toEqual([200, 300, 210])
  expect(statsText(decisions(), 7, Date.now())).toContain('budgets: main chat nudged 3 times')
})

test('budget: automated prompts are not nudged, and the nudge waits for the next real prompt', async ($, on) => {
  const t = rig($, on, { n: 250000 })
  await t.submit('!unpin')
  await t.submit('fix the typo in the README')
  await t.step()
  const auto = await t.submit('<task-notification>build finished</task-notification>')
  expect(auto.context?.join(' ') ?? '').not.toMatch(BUDGET)
  const real = await t.submit('rename the foo variable in utils.ts to bar')
  expect(real.context?.join(' ')).toMatch(BUDGET)
})

test('budget: with the router off or budgets disabled there is no nudge', async ($, on) => {
  const t = rig($, on, { n: 250000 })
  await t.submit('!unpin')
  await t.submit('fix the typo in the README')
  await t.step()
  await $.command.run({ command: 'router', args: 'off' } as never)
  const off = await t.submit('rename the foo variable in utils.ts to bar')
  expect(off.context?.join(' ') ?? '').not.toMatch(BUDGET)
})

test('budget: the nudge and the delegation note both appear on one prompt', async ($, on) => {
  const t = rig($, on, { n: 300000 })
  await t.submit('!unpin')
  await t.submit('!opus design the caching layer for the api')
  await t.step()
  const r = await t.submit('rename the foo variable in utils.ts to bar') // kept on Opus by the guard: delegation note
  const all = r.context?.join(' ') ?? ''
  expect(all).toContain('under about 20 lines')
  expect(all).toContain('report back before its own context reaches about 150k tokens')
  expect(all).toMatch(BUDGET)
  expect(r.context?.length).toBe(2)
})

test('budget: a subagent is told once to wrap up after it passes 150k, and not before', async ($, on) => {
  const decisions = logged(on)
  const ctx = { n: 40000 }
  const t = rig($, on, ctx)
  await t.submit('!unpin')
  await t.submit('fix the typo in the README')
  await t.step()
  const a = await t.spawn('general-purpose', 'rename the foo variable in utils.ts to bar')
  const ctxOf = (r: unknown): string => ((r as { context?: readonly string[] }).context ?? []).join(' ')
  ctx.n = 120000
  await t.step(a.agentId)
  expect(ctxOf(await t.tool({ tool: 'Read', file_path: 'a.ts', agentId: a.agentId }))).not.toContain('context budget')
  ctx.n = 155000
  await t.step(a.agentId)
  const first = ctxOf(await t.tool({ tool: 'Read', file_path: 'b.ts', agentId: a.agentId }))
  expect(first).toContain('Model router: context budget: your context is about 155k tokens')
  expect(first).toContain('return your report now')
  expect(first).toContain('what is left undone')
  ctx.n = 170000
  await t.step(a.agentId)
  expect(ctxOf(await t.tool({ tool: 'Read', file_path: 'c.ts', agentId: a.agentId }))).not.toContain('context budget') // once only
  // the main chat's own tool calls never carry it
  expect(ctxOf(await t.tool({ tool: 'Read', file_path: 'd.ts' }))).not.toContain('context budget')
  expect(decisions().filter((d) => d.agent && d.wrapped_at !== undefined).map((d) => d.wrapped_at)).toEqual([155])
  expect(statsText(decisions(), 7, Date.now())).toContain('1 subagent told to wrap up')
})

// Auto-compact. compactRig: the setting on (or left at its default), a mock clock, and a stand-in for
// session.compact that counts its calls and answers as told.
type CompactMode = 'ok' | 'reject' | 'skip' | 'headless'
function compactRig($: Engine, on: On, opts: { enabled: boolean; ctx: number; mode?: CompactMode; noTimer?: boolean }) {
  // the config the stand-in disk holds; a test changes `cfg.text` to edit config.json while the mod runs
  const cfg = { text: JSON.stringify({ budget: { autoCompact: true } }) }
  if (opts.enabled) {
    on('fs.exists', async (_$, e) => ({ value: e.path.endsWith('/config.json') }) as never)
    on('fs.read', async () => ({ value: cfg.text }) as never)
  }
  const decisions = logged(on)
  // without the mock clock, a stand-in refuses `clock.after`: the timer never runs (the call itself does not throw)
  const clock = opts.noTimer ? { advance: async (_ms: number): Promise<void> => {} } : mock.clock(on)
  on('turn.complete', async (_$, e) => ({ text: e.answer }) as never)
  const compact = { n: 0, instructions: '', mode: opts.mode ?? 'ok' }
  on('session.compact', async (_$, e) => {
    compact.n++
    compact.instructions = e.instructions ?? ''
    if (compact.mode === 'reject') throw new Error('a turn is running')
    // (a throwing stand-in is skipped by the harness, so the refusal is answered as a skip reason carrying its text)
    if (compact.mode === 'headless') return { skip: 'claw-machine: $.session.compact: not available in a headless (-p / SDK) session yet: compaction here runs inside a turn (a /compact prompt); catch it and carry on' } as never
    if (compact.mode === 'skip') return { skip: 'vetoed' } as never
    return { messages: [{ role: 'user', text: 'summary of the chat', toolUses: [] }], tokensBefore: opts.ctx, tokensAfter: 30000 } as never
  })
  if (opts.noTimer) on('clock.after', async () => { throw new Error('no timers here') })
  const ctx = { n: opts.ctx }
  const t = rig($, on, ctx)
  // a first prompt and step, so the main chat has a decision and a context size (a small one first, so the
  // router's state, which one test can leave behind for the next, starts from zero)
  const start = async (): Promise<void> => {
    const target = ctx.n
    ctx.n = 1000
    await t.step()
    await t.submit('!unpin')
    await t.submit('fix the typo in the README')
    ctx.n = target
    await t.step()
  }
  return { t, ctx, clock, compact, decisions, start, cfg }
}

test('auto-compact: after an answer at 250k or more, once the timer fires, with the instructions', async ($, on) => {
  const c = compactRig($, on, { enabled: true, ctx: 260000 })
  await c.start()
  await c.t.complete()
  expect(c.compact.n).toBe(0) // not inside the hook: the turn still counts as running there
  await c.clock.advance(100)
  expect(c.compact.n).toBe(1)
  expect(c.compact.instructions).toContain('Keep the goal, the current state, files touched, decisions made with their reasons, open questions and next steps')
  expect(c.compact.instructions).toContain('drop tool output that has already been acted on')
  const marked = c.decisions().filter((d) => d.compacted_at !== undefined)
  expect(marked.map((d) => d.compacted_at)).toEqual([260])
  expect(statsText(c.decisions(), 7, Date.now())).toContain('compacted 1 time')
  // the context restarted from what the compaction left (30k), so a short answer later does not compact again
  c.ctx.n = 40000
  await c.t.step()
  await c.t.complete()
  await c.clock.advance(100)
  expect(c.compact.n).toBe(1)
})

test('auto-compact: off by default', async ($, on) => {
  const c = compactRig($, on, { enabled: false, ctx: 400000 })
  await c.start()
  await c.t.complete()
  await c.clock.advance(100)
  expect(c.compact.n).toBe(0)
})

test('auto-compact: not under 250k, and at exactly 250k', async ($, on) => {
  const c = compactRig($, on, { enabled: true, ctx: 249999 })
  await c.start()
  await c.t.complete()
  await c.clock.advance(100)
  expect(c.compact.n).toBe(0)
  c.ctx.n = 250000
  await c.t.step()
  await c.t.complete()
  await c.clock.advance(100)
  expect(c.compact.n).toBe(1)
})

test('auto-compact: not after an aborted, refused or failed turn, nor a subagent\'s answer', async ($, on) => {
  const c = compactRig($, on, { enabled: true, ctx: 300000 })
  await c.start()
  await c.t.complete({ reason: 'aborted', isAborted: true })
  await c.t.complete({ reason: 'error' })
  await c.t.complete({ agentId: 'someone' })
  await c.clock.advance(100)
  expect(c.compact.n).toBe(0)
})

test('auto-compact: not while a subagent runs; the next answer, once it is done, compacts', async ($, on) => {
  const c = compactRig($, on, { enabled: true, ctx: 300000 })
  await c.start()
  const a = await c.t.spawn('general-purpose', 'rename the foo variable in utils.ts to bar')
  await c.t.complete()
  await c.clock.advance(100)
  expect(c.compact.n).toBe(0)
  await c.t.complete({ agentId: a.agentId })
  await c.t.complete()
  await c.clock.advance(100)
  expect(c.compact.n).toBe(1)
})

test('auto-compact: not when the session is pinned', async ($, on) => {
  const c = compactRig($, on, { enabled: true, ctx: 300000 })
  await c.start()
  await c.t.submit('!pin opus')
  await c.t.complete()
  await c.clock.advance(100)
  expect(c.compact.n).toBe(0)
})

test('auto-compact: not after an automated prompt', async ($, on) => {
  const c = compactRig($, on, { enabled: true, ctx: 300000 })
  await c.start()
  await c.t.submit('<task-notification>build finished</task-notification>')
  await c.t.complete()
  await c.clock.advance(100)
  expect(c.compact.n).toBe(0)
})

test('auto-compact: not with the router off', async ($, on) => {
  const c = compactRig($, on, { enabled: true, ctx: 300000 })
  await c.start()
  await $.command.run({ command: 'router', args: 'off' } as never)
  await c.t.complete()
  await c.clock.advance(100)
  expect(c.compact.n).toBe(0)
})

for (const mode of ['reject', 'skip'] as const) {
  test(`auto-compact: when it ${mode === 'reject' ? 'rejects (a turn is running): one retry, then the failure is logged' : 'is skipped: one attempt, the skip is logged'}`, async ($, on) => {
    const c = compactRig($, on, { enabled: true, ctx: 300000, mode })
    await c.start()
    await c.t.complete()
    await c.clock.advance(100)
    expect(c.compact.n).toBe(1)
    await c.clock.advance(10000)
    expect(c.compact.n).toBe(mode === 'reject' ? 2 : 1) // a rejection is retried once, a skip is not
    await c.clock.advance(10000)
    await c.t.submit('rename the foo variable in utils.ts to bar') // nor at the next prompt
    expect(c.compact.n).toBe(mode === 'reject' ? 2 : 1)
    expect(c.decisions().filter((d) => d.compacted_at !== undefined)).toEqual([])
    const rows = c.decisions().filter((d) => d.compact !== undefined)
    expect(rows.map((d) => d.compact?.outcome)).toEqual([mode === 'reject' ? expect.stringMatching(/^failed:./) : 'skipped:vetoed'])
    expect(statsText(c.decisions(), 7, Date.now())).toContain(`auto-compact: ${mode === 'reject' ? '1 attempt, 1 failed' : '0 attempts, 0 failed, 1 skipped (vetoed ×1)'}`)
  })
}

test('auto-compact: a done compaction is logged as done', async ($, on) => {
  const c = compactRig($, on, { enabled: true, ctx: 300000 })
  await c.start()
  await c.t.complete()
  await c.clock.advance(100)
  expect(c.decisions().filter((d) => d.compact !== undefined).map((d) => d.compact)).toEqual([{ at: 300, outcome: 'done' }])
})

test('auto-compact, headless: the refusal falls back to one /compact prompt; no retry, no second submission; seen compaction is done', async ($, on) => {
  const c = compactRig($, on, { enabled: true, ctx: 300000, mode: 'headless' })
  await c.start()
  await c.t.complete()
  await c.clock.advance(5000)
  expect(c.compact.n).toBe(1) // the one refused call, not retried after 2s
  expect(c.t.slashed).toEqual([`/compact ${COMPACT_INSTRUCTIONS}`])
  const outcome = (): string | undefined => c.decisions().filter((d) => d.compact !== undefined).at(-1)?.compact?.outcome
  expect(outcome()).toBe('submitted')
  expect(c.decisions().filter((d) => d.compacted_at !== undefined)).toEqual([])
  // a second qualifying answer while it is still pending: nothing more is sent, the mark stays
  await c.t.step()
  await c.t.complete()
  await c.clock.advance(5000)
  expect(c.compact.n).toBe(1)
  expect(c.t.slashed.length).toBe(1)
  expect(outcome()).toBe('submitted')
  // the host runs the /compact: the session.compact event marks it done and resets the context
  c.compact.mode = 'ok'
  await $.session.compact({ instructions: COMPACT_INSTRUCTIONS, messages: [{ role: 'user', text: 'the chat', toolUses: [] }] } as never)
  expect(outcome()).toBe('done')
  expect(c.decisions().filter((d) => d.compacted_at !== undefined).map((d) => d.compacted_at)).toEqual([300])
  c.ctx.n = 40000
  await c.t.step()
  await c.t.complete()
  await c.clock.advance(5000)
  expect(c.t.slashed.length).toBe(1)
  // later, headless is remembered: the next climb goes straight to a /compact prompt with no failing call
  c.ctx.n = 300000
  await c.t.step()
  await c.t.complete()
  await c.clock.advance(5000)
  expect(c.compact.n).toBe(2) // 1 refused, then only the test's own call above
  expect(c.t.slashed.length).toBe(2)
})

test('auto-compact, headless: the router\'s own /compact is no routed prompt; a typed one only resets the state', async ($, on) => {
  const c = compactRig($, on, { enabled: true, ctx: 300000, mode: 'headless' })
  await c.start()
  const rows = c.decisions().length
  const r = await c.t.submit(`/compact ${COMPACT_INSTRUCTIONS}`)
  expect(r.drop).toBeUndefined()
  expect(r.context).toBeUndefined()
  expect(c.decisions().length).toBe(rows)
  // a manual compaction (nothing submitted by the router): no row is marked done
  await c.t.complete()
  await c.clock.advance(5000)
  expect(c.t.slashed.length).toBe(2) // the typed one above, and the router's
})

test('auto-compact: at the limit but held back, the reason is logged (a subagent running, a pin, an interrupted turn)', async ($, on) => {
  const c = compactRig($, on, { enabled: true, ctx: 300000 })
  await c.start()
  await c.t.complete({ reason: 'aborted', isAborted: true })
  const last = (): string | undefined => c.decisions().filter((d) => d.compact !== undefined).at(-1)?.compact?.outcome
  expect(last()).toBe('skipped:turn_aborted')
  await c.t.spawn('general-purpose', 'rename the foo variable in utils.ts to bar')
  await c.t.complete()
  expect(last()).toBe('skipped:agent_running')
  await c.t.submit('!pin opus')
  await c.t.complete({ agentId: undefined })
  expect(['skipped:pinned', 'skipped:agent_running']).toContain(last())
  expect(c.compact.n).toBe(0)
})

test('auto-compact: if the timer never runs (a hook refuses it), nothing is compacted and the next prompt is untouched', async ($, on) => {
  const c = compactRig($, on, { enabled: true, ctx: 300000, noTimer: true })
  await c.start()
  await c.t.complete()
  await c.clock.advance(100)
  const r = await c.t.submit('rename the foo variable in utils.ts to bar') // the host refuses session.compact inside prompt.submit, so it is never tried there
  expect(c.compact.n).toBe(0)
  expect(c.decisions().find((d) => d.compact !== undefined)?.compact?.outcome).toBe('scheduled') // a refused timer does not throw: the row shows it was set and never ran
  expect(r.drop).toBeUndefined()
  expect(r.text).toBe('rename the foo variable in utils.ts to bar')
})

test('auto-compact: the prompt note says the chat will be compacted, only when it is on and at the limit', async ($, on) => {
  const COMPACTING = /the chat will be compacted after this answer/
  const c = compactRig($, on, { enabled: true, ctx: 220000 })
  await c.start()
  // 220k: past the budget step but under compactTokens: compaction will come, so no note at all
  const mid = (await c.t.submit('rename the baz variable in utils.ts to qux')).context?.join(' ') ?? ''
  expect(mid).not.toMatch(BUDGET)
  // 300k: the next budget step, past compactTokens
  c.ctx.n = 300000
  await c.t.step()
  const all = (await c.t.submit('rename the foo variable in utils.ts to bar')).context?.join(' ') ?? ''
  expect(all).toMatch(BUDGET)
  expect(all).toMatch(COMPACTING)
  expect(all).toContain('about 300k tokens')
  expect(all).not.toContain('handoff note')
})

test('auto-compact: off, the usual note stays', async ($, on) => {
  const c = compactRig($, on, { enabled: false, ctx: 300000 })
  await c.start()
  const all = (await c.t.submit('rename the foo variable in utils.ts to bar')).context?.join(' ') ?? ''
  expect(all).toContain('handoff note')
  expect(all).not.toMatch(/will be compacted/)
})

// T3 Code draws only the streamed text: the mod writes the footer into the reply's last text block itself.
async function textSteps($: Engine, on: On, entrypoint: string) {
  mock.env(on, { CLAUDE_CODE_ENTRYPOINT: entrypoint })
  let tools = false
  const reply: { text: string; parts?: string[] } = { text: 'Here is the answer.' }
  on('turn.step', async function* (_$, e) {
    for (const part of reply.parts ?? [reply.text]) yield { kind: 'text', index: 0, text: part } as never
    if (tools) yield { kind: 'tool', index: 1, id: 'tu1', name: 'Bash' } as never
    const usage = { input_tokens: 10, output_tokens: 10, cache_read_input_tokens: 0, cache_creation_input_tokens: 0, model: 'claude-haiku-5-5' }
    yield { kind: 'stop', stopReason: tools ? 'tool_use' : 'end_turn', usage } as never
    return { turnId: e.turnId, index: e.index, answer: 'Here is the answer.', toolUses: [], stopReason: tools ? 'tool_use' : 'end_turn', usage } as never
  })
  on('prompt.submit', async (_$, e) => ({ text: e.text, ...(e.context ? { context: e.context } : {}) }))
  const text = async (withTool = false): Promise<string> => {
    tools = withTool
    let out = ''
    for await (const c of $.turn.step({ turnId: 't', index: 0, model: 'claude-sonnet-5-5', messageCount: 1 } as never)) {
      const k = c as { kind: string; text?: string }
      if (k.kind === 'text') out += k.text
    }
    return out
  }
  return { submit: (t: string) => $.prompt.submit({ text: t, wait: true, origin: { kind: 'user' } } as never) as Promise<{ context?: readonly string[] }>, text, reply }
}

test('in T3 Code the footer is written into the reply, not asked of the model', async ($, on) => {
  const t = await textSteps($, on, 't3-code')
  await t.submit('!unpin')
  const r = await t.submit('what does this function return?')
  expect(r.context?.join(' ') ?? '').not.toContain('end your final reply')
  expect(await t.text(true)).toBe('Here is the answer.') // a step that calls a tool is not the end of the turn
  const out = await t.text()
  expect(out).toMatch(/^Here is the answer\.\n\n↳ T\d · Haiku · /)
})

test('outside T3 Code the reply text is left alone', async ($, on) => {
  const t = await textSteps($, on, 'cli')
  await t.submit('!unpin')
  await t.submit('what does this function return?')
  expect(await t.text()).toBe('Here is the answer.')
})

// What a temporary config once did: a test switched auto-compact on in the live config.json for a minute, and a host
// that had read it then kept compacting its chats for hours. The settings on disk now are the ones that count.
test('auto-compact: switched off on disk after the mod read it on, it does not compact', async ($, on) => {
  const c = compactRig($, on, { enabled: true, ctx: 300000, mode: 'headless' })
  await c.start()
  c.cfg.text = JSON.stringify({ budget: { autoCompact: false } })
  await c.t.complete()
  await c.clock.advance(5000)
  expect(c.compact.n).toBe(0)
  expect(c.t.slashed).toEqual([])
  expect(c.decisions().filter((d) => d.compact?.outcome === 'submitted' || d.compacted_at !== undefined)).toEqual([])
})

test('auto-compact: switched off between the answer and the timer, nothing is compacted and the row says why', async ($, on) => {
  const c = compactRig($, on, { enabled: true, ctx: 300000, mode: 'headless' })
  await c.start()
  await c.t.complete()
  c.cfg.text = JSON.stringify({ budget: { autoCompact: false } })
  await c.clock.advance(5000)
  expect(c.compact.n).toBe(0)
  expect(c.t.slashed).toEqual([])
  expect(c.decisions().find((d) => d.compact !== undefined)?.compact?.outcome).toBe('skipped:off')
})

test('auto-compact: a raised limit on disk is honoured (200k is under 400k)', async ($, on) => {
  const c = compactRig($, on, { enabled: true, ctx: 300000 })
  await c.start()
  c.cfg.text = JSON.stringify({ budget: { autoCompact: true, compactTokens: 400000 } })
  await c.t.complete()
  await c.clock.advance(5000)
  expect(c.compact.n).toBe(0)
})

test('a manual /compact is never logged as the router\'s, even while one of the router\'s is waited for', async ($, on) => {
  const c = compactRig($, on, { enabled: true, ctx: 300000, mode: 'headless' })
  await c.start()
  await c.t.complete()
  await c.clock.advance(5000)
  const outcome = (): string | undefined => c.decisions().filter((d) => d.compact !== undefined).at(-1)?.compact?.outcome
  expect(outcome()).toBe('submitted')
  // the person types /compact (no router instructions): the state resets, the router's row is not marked done
  c.compact.mode = 'ok'
  await $.session.compact({ messages: [{ role: 'user', text: 'the chat', toolUses: [] }] } as never)
  expect(outcome()).toBe('submitted')
  expect(c.decisions().filter((d) => d.compacted_at !== undefined)).toEqual([])
})

test('a manual /compact with auto-compact off marks no row, however the state was left', async ($, on) => {
  const c = compactRig($, on, { enabled: false, ctx: 300000 })
  await c.start()
  await $.session.compact({ instructions: COMPACT_INSTRUCTIONS, messages: [{ role: 'user', text: 'the chat', toolUses: [] }] } as never)
  expect(c.decisions().filter((d) => d.compact !== undefined || d.compacted_at !== undefined)).toEqual([])
})

test('a skill command is routed, never below Sonnet; /compact passes through unrouted', async ($, on) => {
  const ctx = { n: 20000 }
  const t = rig($, on, ctx)
  const send = (name: string, args: string) => $.prompt.submit({ text: `/${name} ${args}`, command: { name, args }, wait: true, origin: { kind: 'user' } } as never)
  await send('triage-ticket', 'what does this ticket mean')
  expect(await t.step()).toBe('sonnet')
  await send('triage-ticket', 'rotate the prod database credentials in terraform')
  expect(await t.step()).toBe('opus')
  const last = (await $.command.run({ command: 'router', args: 'last 2' } as never)) as unknown as { text: string }
  expect(last.text).toContain('a skill runs on Sonnet at least')
})

test('auto-compact, headless: a /compact the host runs without a session.compact event is marked done once the context drops', async ($, on) => {
  const c = compactRig($, on, { enabled: true, ctx: 300000, mode: 'headless' })
  await c.start()
  await c.t.complete()
  await c.clock.advance(5000)
  const outcome = (): string | undefined => c.decisions().filter((d) => d.compact !== undefined).at(-1)?.compact?.outcome
  expect(outcome()).toBe('submitted')
  // the host compacts (no event reaches the mod); the next answer reports the smaller context
  c.ctx.n = 60000
  await c.t.step()
  await c.t.complete()
  expect(outcome()).toBe('done')
  expect(c.decisions().filter((d) => d.compacted_at !== undefined).map((d) => d.compacted_at)).toEqual([300])
  expect(statsText(c.decisions(), 7, Date.now())).not.toContain('never finished')
})


test('switch guard: the first prompt after a compaction may move to a cheaper model (cold cache); the next is guarded again', async ($, on) => {
  const c = compactRig($, on, { enabled: true, ctx: 300000, mode: 'headless' })
  await c.start()
  await c.t.submit('!opus design the new caching layer for the api')
  expect(await c.t.step()).toBe('opus')
  await c.t.submit('fix the typo in the docs')
  expect(await c.t.step()).toBe('opus') // a long chat on Opus: no downgrade
  await c.t.complete()
  await c.clock.advance(5000)
  expect(c.t.slashed.length).toBe(1) // the /compact is queued ahead of the next prompt
  await c.t.submit('fix a typo in the changelog')
  expect(await c.t.step()).toBe('sonnet')
  const last = c.decisions().filter((d) => !d.agent).at(-1)!
  expect(last.reason).toContain('cold cache')
  expect(last.source).not.toBe('switch_guard')
  // only that one prompt: a later move to Opus and back is guarded again
  await c.t.submit('!opus review the caching design again')
  await c.t.step()
  await c.t.submit('fix one more typo in the docs')
  expect(await c.t.step()).toBe('opus')
})

// A model that imitates earlier footers can write one itself; only the exact line the mod would add counts as already there.
async function footerTexts($: Engine, on: On, reply: (line: string) => string) {
  const t = await textSteps($, on, 't3-code')
  await t.submit('!unpin')
  await t.submit('what does this function return?')
  const real = (await t.text()).split('\n\n').at(-1)!
  t.reply.text = reply(real)
  return { real, text: t.text, reply: t.reply }
}

test('T3 footer: a footer the model wrote itself does not hide the real one', async ($, on) => {
  const f = await footerTexts($, on, () => 'Done.\n\n↳ T0 · Haiku · low · override: made up')
  const out = await f.text()
  expect(out).not.toContain('override: made up')
  expect(out.endsWith(`\n\n${f.real}`)).toBe(true)
})

test('T3 footer: footers the model copied, even streamed in pieces, never reach the reader', async ($, on) => {
  const f = await footerTexts($, on, () => '')
  f.reply.parts = ['Done.\n\n↳ T1 · Sonnet · me', 'dium · judge: copied', ' reason\n\n↳ T3 · Opus', ' · high · heuristic: x\n\n↳ T1 · So']
  const out = await f.text()
  expect(out).toContain('Done.')
  expect(out).not.toContain('copied')
  expect(out).not.toContain('heuristic: x')
  expect(out.split('↳').length - 1).toBe(1)
  expect(out.endsWith(`\n\n${f.real}`)).toBe(true)
})

test('T3 footer: the exact line already in the reply is not written twice', async ($, on) => {
  const f = await footerTexts($, on, (real) => `Done.\n\n${real}`)
  const out = await f.text()
  expect(out.split(f.real).length - 1).toBe(1)
})

// The prompt cache is gone after a few idle minutes, so a long chat may switch like one just compacted.
// mock.clock moves timers only; the hooks read the real Date.now() (a test cannot shift it), so the gap is real
// and short: `idleColdMs` is set small for the idle case and left at its 5 minutes for the warm one.
async function idleRig($: Engine, on: On, idleColdMs: number | null, pauseMs: number) {
  const c = compactRig($, on, { enabled: true, ctx: 300000 })
  if (idleColdMs !== null) c.cfg.text = JSON.stringify({ idleColdMs })
  await c.start()
  await c.t.submit('!opus design the new caching layer for the api')
  expect(await c.t.step()).toBe('opus')
  await new Promise((r) => setTimeout(r, pauseMs))
  await c.t.submit('fix a typo in the changelog')
  return { model: await c.t.step(), last: c.decisions().filter((d) => !d.agent).at(-1)! }
}

test('switch guard: a routine prompt after the idle limit moves a long Opus chat to Sonnet', async ($, on) => {
  const r = await idleRig($, on, 30, 80)
  expect(r.model).toBe('sonnet')
  expect(r.last.reason).toMatch(/; idle \d+m \(cache expired\), so no switch guard/)
  expect(r.last.source).not.toBe('switch_guard')
})

test('switch guard: inside the idle limit (5 minutes by default) the long Opus chat stays on Opus', async ($, on) => {
  const r = await idleRig($, on, null, 80)
  expect(r.model).toBe('opus')
  expect(r.last.source).toBe('switch_guard')
})
