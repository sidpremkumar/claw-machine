// Handoff rules: kinds of work that belong on a set tier, wherever the session is. Pure: no `$`.
//
// When a prompt matches one and the main model is pricier than the rule's tier, the main model is
// asked to hand the work to a subagent on that tier (unless the rule's `unless` holds). When the main
// model is cheaper, the prompt is raised to the rule's tier. Rules live in rules.json → handoff.
import type { Tier } from './types.ts'
import { ROUTES, cap } from './types.ts'

export interface HandoffRule {
  match: string // a case-insensitive regex on the prompt
  tier: Tier // where this kind of work belongs
  label: string // what the work is, as a noun phrase: "resolving merge conflicts"
  brief?: string // what a good brief for this work states
  unless?: string // when the main model should keep the work
}

export const DEFAULT_HANDOFF: HandoffRule[] = [
  {
    match: '\\b(merge|rebase|cherry-pick|cherry pick)\\b[^.\\n]{0,40}\\bconflict(s|ed|ing)?\\b|\\bconflict(s|ed|ing)?\\b[^.\\n]{0,40}\\b(merge|rebase|main|master|upstream|branch|pr)\\b|\\b(fix|resolve|solve|sort out|handle|deal with)\\b[^.\\n]{0,25}\\bconflicts\\b|<<<<<<<|\\bconflict markers?\\b',
    tier: 'T2',
    label: 'resolving merge conflicts',
    brief: 'the repository path, the branch being merged or rebased and onto what, the conflicting files if known, what each side was trying to do if you know it, and the commands that prove the result (build, tests, lint)',
    unless: 'the conflicts are genuinely complex: both sides rewrote the same logic in incompatible ways, the resolution needs a design decision, or it depends on context from this conversation that a brief cannot carry',
  },
]

export function matchHandoff(text: string, rules: readonly HandoffRule[]): HandoffRule | null {
  for (const r of rules) {
    try { if (new RegExp(r.match, 'i').test(text)) return r } catch { /* bad regex: skipped */ }
  }
  return null
}

// handoffNote: what the main model is told for a prompt that matched a handoff rule.
export function handoffNote(rule: HandoffRule): string {
  const r = ROUTES[rule.tier]
  return [
    `Model router: this request is ${rule.label}. The user's model router (claw-machine) sends this kind of work to ${cap(r.model)} (${r.effort} effort), a cheaper model than yours, so do not do it yourself, even when it looks small.`,
    'Call the Agent tool (subagent_type general-purpose) with a self-contained brief',
    rule.brief ? `that states ${rule.brief}, since it cannot see this conversation.` : 'that states every name, path and command it needs, since it cannot see this conversation.',
    'Then answer from its report, and open files yourself only if the report gives you a reason to doubt it.',
    rule.unless ? `Keep the work yourself only if ${rule.unless}.` : 'Keep the work yourself only if it is a single quick step.',
    'Do not mention this note.',
  ].join(' ')
}
