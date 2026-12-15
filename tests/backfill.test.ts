import { expect, test } from 'claude-code/testing'
import { BACKFILL_REASON, backfillId, backfillSession, earliestLogged, promptText, turnsOf, withoutBackfill, type TranscriptLine } from '../hooks/lib/backfill.ts'
import { savingsText } from '../hooks/lib/savings.ts'
import { statsText } from '../hooks/lib/stats.ts'
import type { Decision } from '../hooks/lib/types.ts'

const S = 'sess-1'
const at = (min: number, sec = 0): string => new Date(Date.parse('2026-12-03T12:00:00Z') + min * 60_000 + sec * 1000).toISOString()
const prompt = (uuid: string, ts: string, content: unknown = `do the thing ${uuid}`): TranscriptLine => ({ type: 'user', uuid, timestamp: ts, cwd: '/x/web-app', message: { content } as never })
let n = 0
// one API response, written on `copies` transcript lines as Claude Code does (one per content block)
const resp = (id: string, ts: string, model: string, u: [number, number, number, number], tools: string[] = [], copies = 2): TranscriptLine[] =>
  Array.from({ length: copies }, (_, i) => ({
    type: 'assistant', uuid: `u${n++}`, timestamp: ts, requestId: `req-${id}`,
    message: { id: `msg-${id}`, model, usage: { input_tokens: u[0], output_tokens: u[1], cache_read_input_tokens: u[2], cache_creation_input_tokens: u[3] }, content: i === 0 ? tools.map((t) => ({ type: 'tool_use', id: t })) : [{ type: 'text', text: 'x' }] },
  }))
const toolResult = (ts: string): TranscriptLine => ({ type: 'user', timestamp: ts, toolUseResult: {}, message: { content: [{ type: 'tool_result', tool_use_id: 't' }] } })
const note = (ts: string, text: string): TranscriptLine => ({ type: 'attachment', timestamp: ts, attachment: { type: 'hook_additional_context', content: [text] } })
const row = (o: Partial<Decision>): Decision => ({
  id: 'r', ts: at(0), session: S, project: 'web-app', prompt_hash: 'h', prompt_len: 1, source: 'heuristic', tier: 'T3', model: 'opus', effort: 'high',
  reason: 'r', risk_matches: [], context_tokens: 0, switched: false, confidence: 'high', ...o,
})
const OPUS = 'claude-opus-5-5'
const SONNET = 'claude-sonnet-5-5'

const main: TranscriptLine[] = [
  prompt('p1', at(0)),
  ...resp('a', at(0, 5), OPUS, [10, 100, 50000, 2000], ['t1']),
  toolResult(at(0, 6)),
  ...resp('b', at(0, 8), OPUS, [5, 200, 52000, 100]),
  prompt('p2', at(10)),
  note(at(10), 'Model router: this request looks like routine work … so hand work with several steps to a subagent: call the Agent tool'),
  ...resp('c', at(10, 3), SONNET, [7, 300, 80000, 0], ['spawn-1']),
  toolResult(at(10, 30)),
  ...resp('d', at(10, 40), SONNET, [1, 50, 81000, 0]),
  ...resp('e', at(10, 41), OPUS, [1, 50, 81000, 0]),
  prompt('cmd', at(20), '<command-name>/route</command-name>'),
  prompt('int', at(20, 1), [{ type: 'text', text: '[Request interrupted by user]' }]),
  prompt('p3', at(30)),
  ...resp('f', at(30, 2), OPUS, [3, 30, 90000, 500]),
]
const sub = { name: 'agent-abc.jsonl', agentType: 'general-purpose', toolUseId: 'spawn-1', lines: [
  { type: 'user', isSidechain: true, timestamp: at(10, 10), message: { content: 'look into the flaky test' } },
  ...resp('s1', at(10, 12), 'claude-haiku-5-5', [100, 400, 20000, 3000], ['x1', 'x2']).map((l) => ({ ...l, isSidechain: true })),
  ...resp('s2', at(10, 20), 'claude-haiku-5-5', [100, 400, 21000, 0], ['x3']).map((l) => ({ ...l, isSidechain: true })),
] as TranscriptLine[] }

test('prompts: typed text and task notifications start a turn; tool results, commands and interruptions do not', () => {
  expect(promptText(prompt('a', at(0), 'hi'))).toBe('hi')
  expect(promptText(prompt('a', at(0), '<task-notification><task-id>1</task-id>'))).not.toBeNull()
  expect(promptText(prompt('a', at(0), [{ type: 'image' }]))).toBe('')
  expect(promptText(toolResult(at(0)))).toBeNull()
  expect(promptText(prompt('a', at(0), '<command-name>/compact</command-name>'))).toBeNull()
  expect(promptText(prompt('a', at(0), '<local-command-stdout>ok</local-command-stdout>'))).toBeNull()
  expect(promptText({ ...prompt('a', at(0), 'x'), isMeta: true })).toBeNull()
})

test('a turn is a prompt and every response up to the next one, each response counted once', () => {
  const { turns } = turnsOf(main)
  expect(turns.map((t) => t.id)).toEqual(['p1', 'p2', 'p3'])
  expect(turns.map((t) => t.rs.length)).toEqual([2, 3, 1])
  const r = backfillSession({ session: S, main, subagents: [], existing: [] })
  const p1 = r.rows.find((d) => d.ts === at(0))!
  expect(p1.usage).toEqual({ in: 15, out: 300, cacheRead: 102000, cacheWrite: 2100, model: OPUS })
  expect(p1.context_tokens).toBe(52010) // the first response's context
  expect(p1).toMatchObject({ tier: 'T3', model: 'opus', effort: 'high', source: 'backfill', reason: BACKFILL_REASON, backfilled: true, risk_matches: [], project: 'web-app', calls: 1 })
  // the most-used model names the turn: two Sonnet responses, one Opus
  const p2 = r.rows.find((d) => d.ts === at(10))!
  expect(p2).toMatchObject({ tier: 'T1', model: 'sonnet', effort: 'medium' })
  expect(p2.usage?.model).toBe(SONNET)
})

test('a subagent is one row, delegated when its turn carried the router\'s hand-off note', () => {
  const r = backfillSession({ session: S, main, subagents: [sub], existing: [] })
  const a = r.rows.find((d) => d.agent)!
  expect(a).toMatchObject({ agent: 'general-purpose', model: 'haiku', tier: 'T0', effort: 'medium', calls: 3, delegated: true, ts: at(10, 10), context_tokens: 80007 })
  expect(a.usage).toEqual({ in: 200, out: 800, cacheRead: 41000, cacheWrite: 3000, model: 'claude-haiku-5-5' })
  // spawned in a turn without the note: not delegated
  const plain = backfillSession({ session: S, main: main.filter((l) => l.type !== 'attachment'), subagents: [sub], existing: [] })
  expect(plain.rows.find((d) => d.agent)?.delegated).toBeUndefined()
  // forks were never routed, so never lost
  expect(backfillSession({ session: S, main, subagents: [{ ...sub, agentType: 'fork' }], existing: [] }).rows.some((d) => d.agent)).toBe(false)
})

test('turns and subagents that still have a logged row within a minute are skipped, one row each', () => {
  const existing = [row({ id: 'k1', ts: at(0, 2) }), row({ id: 'k2', ts: at(10, 11), agent: 'general-purpose' })]
  const r = backfillSession({ session: S, main, subagents: [sub], existing })
  expect(r.rows.map((d) => d.ts)).toEqual([at(10), at(30)])
  expect(r.covered).toBe(2)
  // a row already matched to one turn does not also cover its neighbour
  const two = [prompt('q1', at(40)), ...resp('g', at(40, 1), OPUS, [1, 1, 1, 1]), prompt('q2', at(40, 20)), ...resp('h', at(40, 21), OPUS, [1, 1, 1, 1])]
  expect(backfillSession({ session: S, main: two, subagents: [], existing: [row({ id: 'k3', ts: at(40, 1) })] }).rows.length).toBe(1)
  // feedback and backfilled rows do not count as logged
  const fb = backfillSession({ session: S, main, subagents: [], existing: [row({ id: 'f', ts: at(30), source: 'feedback' })] })
  expect(fb.rows.length).toBe(3)
})

test('nothing before the mod started is rebuilt', () => {
  const r = backfillSession({ session: S, main, subagents: [sub], existing: [], since: at(10, 5) })
  expect(r.rows.map((d) => d.ts).sort()).toEqual([at(10, 10), at(30)])
  expect(r.early).toBe(2)
  expect(earliestLogged([row({ ts: at(5) }), row({ ts: at(1), session: 'cli' }), row({ ts: at(2), backfilled: true })])).toBe(at(5))
})

test('ids are stable, so a rerun adds nothing, and --undo takes the rows out', () => {
  const first = backfillSession({ session: S, main, subagents: [sub], existing: [] })
  const again = backfillSession({ session: S, main, subagents: [sub], existing: [] })
  expect(again.rows.map((d) => d.id)).toEqual(first.rows.map((d) => d.id))
  expect(first.rows.every((d) => d.id.startsWith('bf-'))).toBe(true)
  expect(new Set(first.rows.map((d) => d.id)).size).toBe(first.rows.length)
  expect(backfillId(S, 'turn:p1')).not.toBe(backfillId('sess-2', 'turn:p1'))
  const rerun = backfillSession({ session: S, main, subagents: [sub], existing: first.rows })
  expect(rerun.rows.length).toBe(0)
  const kept = row({ id: 'k' })
  expect(withoutBackfill([kept, ...first.rows])).toEqual([kept])
})

test('/route counts rebuilt rows, shows their part of the saving, and calls them estimates; stats leaves them out', () => {
  const NOW = Date.parse('2026-12-04T00:00:00Z')
  const rebuilt = backfillSession({ session: S, main, subagents: [sub], existing: [] }).rows
  const logged = row({ id: 'k', ts: at(50), usage: { in: 1, out: 100, cacheRead: 1000, cacheWrite: 0, model: SONNET } })
  const text = savingsText([logged, ...rebuilt], 7, NOW)
  expect(text).toContain('4 prompts, 1 subagents')
  expect(text).toMatch(/incl\. estimated for lost log rows: +\$[\d.]+ +\(3 prompts, 1 subagent rebuilt from transcripts\)/)
  expect(text).toContain('1 of 5 priced from real token counts, 4 estimated from transcript token counts (log rows lost).')
  expect(savingsText([logged], 7, NOW)).not.toContain('incl. estimated')
  expect(statsText([logged, ...rebuilt], 7, NOW)).toContain('1 prompts, 0 subagents')
})
