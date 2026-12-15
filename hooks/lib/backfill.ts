// router backfill: estimated decision rows for stretches whose log rows were lost, rebuilt from
// Claude Code's own transcripts. Pure: no `$`, no fs; the CLI reads the files and writes the rows.
//
// A main-chat turn is a prompt plus every API response up to the next prompt; a subagent is its own
// transcript. Each becomes one row with the real token counts it used (deduped: one API response is
// written on several transcript lines) and `backfilled: true`, so /route can price it and say it is
// an estimate, and /router stats leaves it out (the router never decided it).
import type { Decision, Family, Tier, Usage } from './types.ts'
import { familyOf, tierOfFamily } from './types.ts'
import { hashOf } from './learn.ts'

export const COVER_MS = 60_000 // a logged row this close to a prompt (or subagent start) means its row was not lost
export const BACKFILL_REASON = 'estimated from transcript (log rows lost)'

// The parts of a transcript line this reads. Everything else on the line is ignored.
export interface TranscriptLine {
  type?: string
  uuid?: string
  timestamp?: string
  cwd?: string
  isMeta?: boolean
  isCompactSummary?: boolean
  isSidechain?: boolean
  toolUseResult?: unknown
  requestId?: string
  message?: {
    id?: string
    model?: string
    content?: unknown
    usage?: { input_tokens?: number; output_tokens?: number; cache_read_input_tokens?: number; cache_creation_input_tokens?: number }
  }
  attachment?: unknown
}

// One subagent transcript: projects/<p>/<session>/subagents/agent-<id>.jsonl, with what its .meta.json says.
export interface SubagentTranscript { name: string; agentType?: string; toolUseId?: string; lines: readonly TranscriptLine[] }

export interface SessionInput {
  session: string
  main: readonly TranscriptLine[]
  subagents: readonly SubagentTranscript[]
  existing: readonly Decision[] // the session's rows on disk
  since?: string // nothing before this (the mod's first logged row) is rebuilt
}

export interface SessionBackfill {
  rows: Decision[]
  covered: number // turns and subagents that still have their logged row
  early: number // before `since`
  orphan: Usage | null // responses before the session's first prompt (a slash command that started it): not rebuilt
}

const blocks = (c: unknown): Record<string, unknown>[] => (Array.isArray(c) ? (c.filter((b) => b && typeof b === 'object') as Record<string, unknown>[]) : [])

// promptText: the text of a prompt that started a main-chat turn, or null for anything else (tool results,
// meta lines, compaction summaries, slash-command wrappers and their output, interruption markers).
// Task notifications count: the router routes them like typed prompts. An image-only prompt is ''.
// A subagent's transcript is all sidechain lines, so its task is read with `sidechain` set.
export function promptText(l: TranscriptLine, sidechain = false): string | null {
  if (l.type !== 'user' || l.isMeta || l.isCompactSummary || (l.isSidechain && !sidechain) || l.toolUseResult !== undefined) return null
  const c = l.message?.content
  let text: string
  if (typeof c === 'string') text = c
  else {
    const bs = blocks(c)
    if (!bs.length || bs.some((b) => b.type === 'tool_result')) return null
    const texts = bs.filter((b) => b.type === 'text').map((b) => String(b.text ?? ''))
    if (!texts.length && !bs.some((b) => b.type === 'image' || b.type === 'document')) return null
    text = texts.join('\n')
  }
  const t = text.trimStart()
  if (t.startsWith('<local-command') || t.startsWith('<command-') || t.startsWith('[Request interrupted')) return null
  return text
}

// A deduped API response: its usage once, the model, and the tool calls it made.
interface Response { key: string; ts: string; model: string; usage: Usage; tools: Set<string> }

// responses: the distinct API responses among `lines`, in order (keyed by message id and request id).
function responses(lines: readonly TranscriptLine[]): Map<string, Response> {
  const out = new Map<string, Response>()
  for (const l of lines) {
    const m = l.message
    if (l.type !== 'assistant' || !m || !m.model || m.model === '<synthetic>') continue
    const key = `${m.id ?? l.uuid ?? ''}|${l.requestId ?? ''}`
    let r = out.get(key)
    if (!r) {
      const u = m.usage ?? {}
      r = { key, ts: l.timestamp ?? '', model: m.model, usage: { in: u.input_tokens ?? 0, out: u.output_tokens ?? 0, cacheRead: u.cache_read_input_tokens ?? 0, cacheWrite: u.cache_creation_input_tokens ?? 0, model: m.model }, tools: new Set() }
      out.set(key, r)
    }
    for (const b of blocks(m.content)) if (b.type === 'tool_use') r.tools.add(String(b.id ?? `${key}#${r.tools.size}`))
  }
  return out
}

// sumUsage: the responses' tokens added up, on the model that answered most of them.
export function sumUsage(rs: readonly Response[]): Usage | null {
  if (!rs.length) return null
  const n = new Map<string, number>()
  const u: Usage = { in: 0, out: 0, cacheRead: 0, cacheWrite: 0, model: '' }
  for (const r of rs) {
    u.in += r.usage.in; u.out += r.usage.out; u.cacheRead += r.usage.cacheRead; u.cacheWrite += r.usage.cacheWrite
    n.set(r.model, (n.get(r.model) ?? 0) + 1)
  }
  let best = 0
  for (const [m, k] of n) if (k >= best) { best = k; u.model = m }
  return u
}

const ctxOf = (u: Usage): number => u.in + u.cacheRead + u.cacheWrite

// noteKind: whether a line is the router's note asking the main model to hand work to a subagent
// (the switch guard's or a handoff rule's), or to hand a risky part up to one.
function noteKind(l: TranscriptLine): 'delegate' | 'hand_up' | null {
  if (l.type !== 'attachment' || l.attachment === undefined) return null
  const s = JSON.stringify(l.attachment)
  if (!s.includes('Model router:')) return null
  if (s.includes('Model router: this request involves risky')) return 'hand_up'
  if (s.includes('hand work with several steps to a subagent') || s.includes('Model router: this request')) return 'delegate'
  return null
}

// fnv: a 32-bit FNV-1a in hex, with a seed so two of them make a longer id.
function fnv(s: string, seed: number): string {
  let h = seed >>> 0
  for (let i = 0; i < s.length; i++) { h ^= s.charCodeAt(i); h = Math.imul(h, 0x01000193) >>> 0 }
  return h.toString(16).padStart(8, '0')
}

// backfillId: stable for the same session and turn or subagent, so a rerun finds the rows it wrote.
export function backfillId(session: string, identity: string): string {
  const s = `${session}\u0000${identity}`
  return `bf-${fnv(s, 0x811c9dc5)}${fnv(s, 0x2166136b).slice(0, 4)}`
}

function routeOf(u: Usage): { tier: Tier; model: Family; effort: Decision['effort'] } {
  const f = familyOf(u.model) ?? 'opus'
  return { tier: tierOfFamily(f), model: f, effort: f === 'opus' ? 'high' : 'medium' }
}

interface Turn { id: string; ts: string; text: string; rs: Response[]; note: 'delegate' | 'hand_up' | null; tools: Set<string> }

// turns: the main chat cut at each prompt. Responses before the first prompt are returned apart.
export function turnsOf(main: readonly TranscriptLine[]): { turns: Turn[]; before: Response[] } {
  const turns: Turn[] = []
  const before: Response[] = []
  const all = responses(main)
  const seen = new Set<string>()
  let cur: Turn | null = null
  for (const l of main) {
    if (l.isSidechain) continue
    const text = promptText(l)
    if (text !== null) {
      cur = { id: l.uuid ?? l.timestamp ?? String(turns.length), ts: l.timestamp ?? '', text, rs: [], note: null, tools: new Set() }
      turns.push(cur)
      continue
    }
    const k = noteKind(l)
    if (k && cur && cur.note !== 'hand_up') cur.note = k
    if (l.type !== 'assistant' || !l.message?.model) continue
    const key = `${l.message.id ?? l.uuid ?? ''}|${l.requestId ?? ''}`
    const r = all.get(key)
    if (!r) continue
    if (cur) for (const t of r.tools) cur.tools.add(t)
    if (seen.has(key)) continue
    seen.add(key)
    ;(cur ? cur.rs : before).push(r)
  }
  return { turns, before }
}

const isLogged = (d: Decision): boolean => !d.backfilled && d.source !== 'feedback' && !d.mid_run

// claim: the nearest logged row within COVER_MS of `ts` not yet matched to another turn or subagent, if any.
function claim(pool: Decision[], used: Set<string>, ts: number, prefer?: (d: Decision) => boolean): Decision | null {
  let best: Decision | null = null
  let bestScore = Infinity
  for (const d of pool) {
    if (used.has(d.id)) continue
    const dt = Math.abs(Date.parse(d.ts) - ts)
    if (!(dt <= COVER_MS)) continue
    const score = dt + (prefer && !prefer(d) ? COVER_MS + 1 : 0)
    if (score < bestScore) { best = d; bestScore = score }
  }
  if (best) used.add(best.id)
  return best
}

function blank(session: string, project: string): Omit<Decision, 'id' | 'ts' | 'tier' | 'model' | 'effort'> {
  return { session, project, prompt_hash: '', prompt_len: 0, source: 'backfill', reason: BACKFILL_REASON, risk_matches: [], context_tokens: 0, switched: false, confidence: 'low', backfilled: true }
}

// backfillSession: the rows to add for one session. Empty when nothing was lost.
export function backfillSession(input: SessionInput): SessionBackfill {
  const { session } = input
  const since = input.since ? Date.parse(input.since) : -Infinity
  const have = new Set(input.existing.map((d) => d.id))
  const project = input.existing.find((d) => d.project)?.project
    ?? (input.main.find((l) => l.cwd)?.cwd ?? '').split('/').filter(Boolean).pop() ?? ''
  const used = new Set<string>()
  const mainPool = input.existing.filter((d) => isLogged(d) && !d.agent)
  const agentPool = input.existing.filter((d) => isLogged(d) && d.agent)
  const out: SessionBackfill = { rows: [], covered: 0, early: 0, orphan: null }
  const { turns, before } = turnsOf(input.main)
  out.orphan = sumUsage(before.filter((r) => Date.parse(r.ts) >= since))

  for (const t of turns) {
    const u = sumUsage(t.rs)
    if (!u) continue // nothing was sent to the API (a dropped or interrupted prompt)
    const at = Date.parse(t.ts)
    if (!(at >= since)) { out.early++; continue }
    if (claim(mainPool, used, at)) { out.covered++; continue }
    const id = backfillId(session, `turn:${t.id}`)
    if (have.has(id)) continue
    const first = t.rs[0]
    out.rows.push({
      ...blank(session, project), id, ts: t.ts, ...routeOf(u),
      prompt_hash: hashOf(t.text), prompt_len: t.text.length,
      context_tokens: first ? ctxOf(first.usage) : 0,
      usage: u, calls: t.rs.reduce((n, r) => n + r.tools.size, 0),
    })
  }

  // which turn spawned a subagent: the one whose responses made its Agent tool call, else the latest before it
  const spawner = (a: SubagentTranscript, at: number): Turn | undefined => {
    if (a.toolUseId) { const t = turns.find((x) => x.tools.has(a.toolUseId as string)); if (t) return t }
    let best: Turn | undefined
    for (const t of turns) if (Date.parse(t.ts) <= at) best = t
    return best
  }
  const subs = input.subagents
    .map((a) => ({ a, first: a.lines.find((l) => l.timestamp)?.timestamp ?? '' }))
    .sort((x, y) => x.first.localeCompare(y.first))
  for (const { a, first } of subs) {
    if (a.agentType === 'fork') continue // the router leaves forks alone, so they never had a row
    const rs = [...responses(a.lines).values()]
    const u = sumUsage(rs)
    if (!u || !first) continue
    const at = Date.parse(first)
    if (!(at >= since)) { out.early++; continue }
    const type = a.agentType || 'general-purpose'
    if (claim(agentPool, used, at, (d) => d.agent === type)) { out.covered++; continue }
    const id = backfillId(session, `agent:${a.name}`)
    if (have.has(id)) continue
    const parent = spawner(a, at)
    // the main chat's context when it spawned this one: the response that made the Agent call, else the turn's first
    const call = parent && a.toolUseId ? parent.rs.find((r) => r.tools.has(a.toolUseId as string)) : undefined
    const ctxFrom = call ?? parent?.rs[0]
    const desc = a.lines.map((l) => promptText(l, true)).find((x) => x !== null) ?? ''
    out.rows.push({
      ...blank(session, project), id, ts: first, ...routeOf(u), agent: type,
      prompt_hash: desc ? hashOf(desc) : '', prompt_len: desc.length,
      context_tokens: ctxFrom ? ctxOf(ctxFrom.usage) : 0,
      usage: u, calls: rs.reduce((n, r) => n + r.tools.size, 0),
      ...(parent?.note === 'delegate' ? { delegated: true } : parent?.note === 'hand_up' && type !== 'Explore' ? { delegated: true, handed_up: true } : {}),
    })
  }
  return out
}

// earliestLogged: when the mod started logging, the first row it wrote itself (no CLI feedback, no backfill).
export function earliestLogged(all: readonly Decision[]): string | undefined {
  let min: string | undefined
  for (const d of all) if (!d.backfilled && d.session !== 'cli' && d.ts && (min === undefined || d.ts < min)) min = d.ts
  return min
}

// withoutBackfill: a decisions file with every rebuilt row taken out (router backfill --undo).
export const withoutBackfill = (rows: readonly Decision[]): Decision[] => rows.filter((d) => !d.backfilled)
