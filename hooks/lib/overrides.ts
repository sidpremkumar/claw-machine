// Overrides and in-session feedback, read off the start of the typed prompt. Pure: no `$`.
//
//   !haiku / !sonnet / !opus <prompt>   pin this prompt only (the prefix is stripped)
//   !pin opus  /  !unpin                pin for the session / clear it
//   !up  !down  !good                   feedback on the last routed prompt (the prompt is not sent)
//   !wrong opus  /  !wrong T2           feedback with the tier it should have been
//   !agents                             list the subagents routed this session
//   !agent opus  /  !agent 2 up         feedback on the latest (or the 2nd latest) subagent
//   !up agent opus  /  !wrong agent 2 sonnet   the same, verb first
import type { Tier } from './types.ts'
import { parseTier, tierAt, tierIndex } from './types.ts'

export type Feedback = { dir: 'up' | 'down' | 'good' | 'set'; tier?: Tier }

export type Override =
  | { kind: 'pin'; tier: Tier; text: string }
  | { kind: 'session_pin'; tier: Tier }
  | { kind: 'unpin' }
  | { kind: 'feedback'; feedback: Feedback }
  | { kind: 'agent_feedback'; n: number; feedback: Feedback }
  | { kind: 'agent_list' }
  | null

export function parseOverride(text: string): Override {
  const t = text.trimStart()
  if (!t.startsWith('!')) return null

  const pin = t.match(/^!(haiku|sonnet|opus)\b[ \t]*/i)
  if (pin) {
    const tier = parseTier(pin[1])
    if (tier) return { kind: 'pin', tier, text: t.slice(pin[0].length) }
  }
  const sp = t.match(/^!pin\s+(\S+)\s*$/i)
  if (sp) {
    const tier = parseTier(sp[1])
    if (tier) return { kind: 'session_pin', tier }
  }
  if (/^!unpin\s*$/i.test(t)) return { kind: 'unpin' }

  const af = parseAgentFeedback(t.slice(1))
  if (af === 'list') return { kind: 'agent_list' }
  if (af) return { kind: 'agent_feedback', ...af }
  const fb = parseFeedback(t.slice(1))
  return fb ? { kind: 'feedback', feedback: fb } : null
}

// parseAgentFeedback reads "agents", "agent opus", "agent 2 up", "up agent opus", "wrong agent 2 T2".
// `n` counts back from the newest subagent: 1 is the latest. "list" asks for the list.
export function parseAgentFeedback(words: string): { n: number; feedback: Feedback } | 'list' | null {
  const w = words.trim().split(/\s+/).filter(Boolean)
  const at = w.findIndex((x) => /^agents?$/i.test(x))
  if (at < 0 || at > 1) return null
  const verb = at === 1 ? w[0] : undefined
  const rest = w.slice(at + 1)
  if (!verb && !rest.length) return 'list'
  let n = 1
  if (rest[0] && /^#?\d+$/.test(rest[0])) { n = Number(rest[0].replace('#', '')); rest.shift() }
  if (!verb && rest.length === 1) {
    const tier = parseTier(rest[0])
    if (tier) return { n, feedback: { dir: 'set', tier } }
  }
  const fb = parseFeedback([verb, ...rest].filter(Boolean).join(' '))
  return fb ? { n, feedback: fb } : null
}

// tierAfter: the tier a piece of feedback asks for, given the tier that ran.
export function tierAfter(from: Tier, fb: Feedback): Tier {
  if (fb.dir === 'good') return from
  if (fb.dir === 'set' && fb.tier) return fb.tier
  return tierAt(tierIndex(from) + (fb.dir === 'down' ? -1 : 1))
}

// parseFeedback reads "up", "down", "good", "wrong opus", "wrong T3", "bad", "bad sonnet".
export function parseFeedback(words: string): Feedback | null {
  const m = words.trim().match(/^(up|down|good|ok|wrong|bad)\b\s*(\S+)?\s*$/i)
  if (!m) return null
  const w = (m[1] ?? '').toLowerCase()
  const tier = parseTier(m[2])
  if (w === 'good' || w === 'ok') return { dir: 'good' }
  if (tier) return { dir: 'set', tier } // "!up opus", "!down haiku", "!wrong sonnet": the model named is the answer
  return w === 'down' ? { dir: 'down' } : { dir: 'up' }
}

// Slash commands the router leaves alone: they bring no task of their own to route.
const UNROUTED_COMMANDS = new Set(['compact', 'clear', 'router', 'route'])

// commandPrompt: the words a slash command that asks the model (a skill, a prompt command, a built-in such as
// /init) is routed on, or null for one the router leaves alone. The arguments come first, so a question still
// reads as one; the name follows without a plugin prefix: "/triage-ticket ABC-123" → "ABC-123 (triage ticket)".
export function commandPrompt(cmd: { name: string; args: string }): string | null {
  const name = cmd.name.trim().toLowerCase()
  if (!name || UNROUTED_COMMANDS.has(name)) return null
  const words = name.replace(/^[^:]*:/, '').replace(/[-_]+/g, ' ').trim()
  const args = cmd.args.trim()
  return args ? `${args} (${words})` : words
}

export const envOff = (v: string | undefined): boolean => /^(off|0|false|no)$/i.test((v ?? '').trim())

// emptyPrompt: what to do with a prompt that has no text (after a pin prefix is stripped).
//   'drop'  a pin with nothing after it and nothing attached: say so instead of sending
//   'pass'  nothing typed and nothing attached: not the router's to judge
//   'keep'  only images or files: they continue the conversation, so the last route stands
//   null    there is text, or a pin decides: route as usual
export function emptyPrompt(text: string, attachments: number, pinned: boolean): 'drop' | 'pass' | 'keep' | null {
  if (text.trim()) return null
  if (attachments > 0) return pinned ? null : 'keep'
  return pinned ? 'drop' : 'pass'
}
