// Haiku judge: one cheap call, when the heuristics are unsure or a past correction may apply.
// It sees the user's own corrections as worked examples, so it judges new prompts by meaning and by
// how much model that kind of task needed before. Verdicts are cached per prompt and example set.
import type { EngineInterface } from 'claude-code'
import type { Config, Tier } from './types.ts'
import { parseTier } from './types.ts'
import { hashOf } from './learn.ts'

const SYSTEM = `You route prompts sent to a coding assistant to a model tier. Judge the work asked for, not the topic words.
T0: a factual question, an explanation, a lookup, reading an error message. No code change.
T1: one small local change: a single file, a small bug, one test, a config tweak, a rename.
T2: a change across several files, a refactor, or debugging where the cause is unclear.
T3: architecture, system design, planning, weighing tradeoffs, or anything touching infrastructure, auth, secrets, migrations or production.
When the user's past corrections are listed, they are this user's standard: a new prompt asking for the same kind of work gets the tier the user chose for it, even where the rules above say otherwise. Ignore corrections about different kinds of work.
Reply with JSON only.`

const SUMMARY_SYSTEM = `Summarize the coding task in the user's message in at most 12 words.
Say what kind of work it is and its scope, for example "rename one variable in a single file" or "design a caching layer across services".
Leave out file names, identifiers, URLs, secrets, people's names and values. Reply with the summary only.`

const cache = new Map<string, { tier: Tier; reason: string }>()

export async function judge($: EngineInterface, prompt: string, cfg: Config, shots: readonly string[]): Promise<{ tier: Tier; reason: string } | null> {
  const key = hashOf(`${prompt}\u0000${shots.join('\n')}`)
  const hit = cache.get(key)
  if (hit) return hit
  const past = shots.length ? `The user's past corrections (the tier they chose for each kind of task):\n${shots.join('\n')}\n\n` : ''
  try {
    const r = await $.model.complete({
      model: cfg.judge.model,
      system: SYSTEM,
      prompt: `${past}New prompt:\n"""\n${prompt.slice(0, 4000)}\n"""\nReply with JSON: {"tier":"T0|T1|T2|T3","reason":"<12 words; say if a past correction decided it"}`,
      maxTokens: 100,
      effort: 'low',
      timeoutMs: cfg.judge.timeoutMs,
    })
    if (!r.isAnswered) return null
    const m = r.text.match(/\{[\s\S]*\}/)
    if (!m) return null
    const j = JSON.parse(m[0]) as { tier?: string; reason?: string }
    const tier = parseTier(j.tier)
    if (!tier) return null
    const v = { tier, reason: `judge: ${String(j.reason ?? '').slice(0, 90)}` }
    cache.set(key, v)
    return v
  } catch {
    return null
  }
}

// summarize: a short gist of a corrected prompt, kept with the example so the judge can recognise the
// same kind of task in other words later. Null when Haiku is unavailable; the keywords stand in then.
export async function summarize($: EngineInterface, text: string, cfg: Config): Promise<string | null> {
  try {
    const r = await $.model.complete({ model: cfg.judge.model, system: SUMMARY_SYSTEM, prompt: text.slice(0, 4000), maxTokens: 60, effort: 'low', timeoutMs: 15000 })
    if (!r.isAnswered) return null
    const line = r.text.trim().split('\n')[0]?.replace(/^["'\s-]+|["'\s.]+$/g, '').slice(0, 120) ?? ''
    return line || null
  } catch {
    return null
  }
}
