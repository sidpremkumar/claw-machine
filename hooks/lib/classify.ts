// Heuristic classifier: (prompt) → tier + confidence. Pure: no `$`, no I/O.
// Four signal classes vote; one that clearly dominates gives high confidence.
import type { Confidence, Tier } from './types.ts'
import { tierAt, tierIndex } from './types.ts'

export interface Classification { tier: Tier; confidence: Confidence; reason: string; scores: Record<Tier, number>; signals: string[] }

// The words that matched, lowercased and deduplicated, per class: kept in the decision log so a routing
// can be traced to its keywords. Never the prompt itself.

// Global regexes are used with count() only; `.test` on a /g regex would keep lastIndex.
const EDIT = /\b(fix|fixes|add|change|rename|update|remove|tweak|adjust|implement|bump|patch|typo|write (a |the )?tests?|add (a |the )?tests?|hook up|wire up)\b/gi
const SCOPE = /\b(across|all (the |of the )?files|every file|refactor|migrate|redesign|rewrite|restructure|consolidate|debug|investigate|root cause|not sure why|no idea why|intermittent|flaky|race condition|memory leak|performance)\b/gi
// Strong design phrases count alone. Weak words (plan, design, approach, spec, strategy) show up in ordinary
// task briefs and status text, so they count only when at least two of them appear.
const DESIGN = /\b(architect|architecture|trade-?offs?|should we|should i|rfc|proposal|how would you|pros and cons|think through|from scratch)\b/gi
const DESIGN_WEAK = /\b(plan|planning|design|approach|spec|strategy)\b/gi
const QUESTION = /^(what|what's|how|how's|why|where|which|who|when|does|do|is|are|can|could|explain|show me|tell me|describe|summarize)\b/i
const HAS_PATH = /(^|[\s"'(`])[\w./-]+\.(ts|tsx|js|jsx|mjs|py|go|rs|rb|java|kt|swift|md|json|ya?ml|toml|sql|sh|css|scss|html|tf|prisma)\b|\/[\w.-]+\//
const CODE_BLOCK = /```[\s\S]*?```/
const STACK = /\b(Traceback \(most recent call last\)|at [\w$.<>\[\] ]+ \([^)]*:\d+:\d+\)|panic: |Exception in thread|Unhandled (Promise )?Rejection|\w+Error: .+\n\s+at )/

const count = (re: RegExp, text: string): number => (text.match(re) ?? []).length

// stripNoise removes what the person did not type: pasted blocks and fenced code.
export function stripNoise(text: string): string {
  return text
    .replace(/<pasted_content\b[^>]*>[\s\S]*?<\/pasted_content[^>]*>/gi, ' ')
    .replace(/```[\s\S]*?```/g, ' ')
}

function best(scores: Record<Tier, number>): Tier {
  let top: Tier = 'T1'
  let topScore = -1
  for (const t of ['T0', 'T1', 'T2', 'T3'] as Tier[]) {
    if (scores[t] > topScore) { top = t; topScore = scores[t] }
  }
  return top
}

export function classify(prompt: string): Classification {
  const typed = stripNoise(prompt).trim()
  const scores: Record<Tier, number> = { T0: 0, T1: 0, T2: 0, T3: 0 }
  const reasons: string[] = []

  const isQuestion = QUESTION.test(typed) || typed.endsWith('?')
  if (isQuestion && typed.length < 200 && !HAS_PATH.test(typed)) {
    scores.T0 += 2
    reasons.push('question shape')
  }
  const signals: string[] = []
  const words = (re: RegExp): string[] => [...new Set((typed.match(re) ?? []).map((w) => w.toLowerCase()))]
  const edits = count(EDIT, typed)
  if (edits) { scores.T1 += Math.min(edits, 2); reasons.push('edit verb'); signals.push(...words(EDIT).map((w) => `edit:${w}`)) }
  const scope = count(SCOPE, typed)
  if (scope) { scores.T2 += Math.min(scope, 2) + 1; reasons.push('scope words'); signals.push(...words(SCOPE).map((w) => `scope:${w}`)) }
  const strong = count(DESIGN, typed)
  const weak = count(DESIGN_WEAK, typed)
  const design = strong + (weak >= 2 ? weak : 0)
  if (design) {
    scores.T3 += Math.min(design, 2) + 1
    reasons.push('design words')
    signals.push(...words(DESIGN).map((w) => `design:${w}`), ...(weak >= 2 ? words(DESIGN_WEAK).map((w) => `design:${w}`) : []))
  }
  if (typed.length > 1500) { scores.T2 += 1; reasons.push('long prompt') }

  const total = scores.T0 + scores.T1 + scores.T2 + scores.T3
  let tier: Tier = total === 0 ? 'T1' : best(scores)
  let confidence: Confidence = 'low'
  if (total > 0) {
    const sorted = Object.values(scores).sort((a, b) => b - a)
    const top = sorted[0] ?? 0
    const second = sorted[1] ?? 0
    if (top >= 2 && (second === 0 || top >= 2 * second)) confidence = 'high'
  }

  // A pasted stack trace or a large code block means real debugging: one tier up, at most T2.
  const attached = STACK.test(prompt) || (CODE_BLOCK.test(prompt) && prompt.length > 600)
  if (attached && tierIndex(tier) < 2) {
    tier = tierAt(tierIndex(tier) + 1)
    reasons.push('attachment bump')
  }

  return { tier, confidence, reason: reasons.length ? reasons.join(', ') : 'no signal', scores, signals: [...new Set(signals)] }
}
