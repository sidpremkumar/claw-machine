// /router stats: decision counts by tier, rescue rate per tier, judge call rate. Pure: no `$`.
import type { Decision, Tier } from './types.ts'
import { ROUTES, TIERS, cap } from './types.ts'
import { qualityText } from './quality.ts'

const pct = (n: number, d: number): string => (d ? `${Math.round((100 * n) / d)}%` : '-')
const pad = (s: string | number, w: number): string => String(s).padEnd(w)

export function statsText(logged: readonly Decision[], days: number, nowMs: number): string {
  // rows `router backfill` rebuilt from transcripts are cost estimates, not decisions the router made
  const all = logged.filter((d) => !d.backfilled)
  const since = nowMs - days * 86400_000
  const byId = new Map(all.map((d) => [d.id, d]))
  const recent = all.filter((d) => Date.parse(d.ts) >= since)
  const routed = recent.filter((d) => !d.agent && d.source !== 'feedback' && !d.mid_run)
  const agents = recent.filter((d) => d.agent)
  if (!recent.length) return `router stats · last ${days} days · no decisions logged yet`

  const lines = [`router stats · last ${days} days · ${routed.length} prompts, ${agents.length} subagents`, '']
  lines.push(`${pad('tier', 18)}${pad('n', 6)}${pad('rescued', 9)}${pad('overspent', 11)}rescue rate`)
  for (const t of TIERS) {
    const n = routed.filter((d) => d.tier === t).length
    const hit = (id: string | undefined): boolean => { const o = id ? byId.get(id) : undefined; return !!o && !o.agent && o.tier === t }
    const rescued = recent.filter((d) => hit(d.rescue_of)).length
    const over = recent.filter((d) => hit(d.overspend_of)).length
    lines.push(`${pad(`${t} ${ROUTES[t].model}/${ROUTES[t].effort}`, 18)}${pad(n, 6)}${pad(rescued, 9)}${pad(over, 11)}${pct(rescued, n)}`)
  }
  const judge = routed.filter((d) => d.source === 'judge').length
  const sources = new Map<string, number>()
  for (const d of routed) sources.set(d.source, (sources.get(d.source) ?? 0) + 1)
  const switched = routed.filter((d) => d.switched).length
  const risk = routed.filter((d) => d.risk_matches.length).length
  lines.push('')
  lines.push(`judge: ${judge} calls (${pct(judge, routed.length)} of prompts; above 30% means the heuristics need signals)`)
  lines.push(`risk floor hits: ${risk} · model switches mid-session: ${switched}`)
  lines.push(`sources: ${[...sources.entries()].sort((a, b) => b[1] - a[1]).map(([k, v]) => `${k} ${v}`).join(', ')}`)
  const topRisk = new Map<string, number>()
  for (const d of routed) for (const m of d.risk_matches) topRisk.set(m, (topRisk.get(m) ?? 0) + 1)
  const spawned = agents.filter((d) => d.source !== 'feedback' && !d.mid_run)
  if (spawned.length) {
    const byModel = (['haiku', 'sonnet', 'opus'] as const).map((m) => [m, spawned.filter((d) => d.model === m).length] as const).filter(([, n]) => n)
    const isAgent = (id: string | undefined): boolean => !!id && !!byId.get(id)?.agent
    const ups = agents.filter((d) => isAgent(d.rescue_of)).length
    const downs = agents.filter((d) => isAgent(d.overspend_of)).length
    const moved = agents.filter((d) => d.mid_run).length
    lines.push(`subagents: ${spawned.length} (${byModel.map(([m, n]) => `${cap(m)} ${n}`).join(', ')}) · you moved ${ups} up, ${downs} down · ${moved} moved to Opus mid-run`)
  }
  const asked = routed.filter((d) => d.delegate && !d.handed_up).length
  if (asked) {
    const took = agents.filter((d) => d.delegated && !d.handed_up && d.source !== 'feedback' && !d.mid_run)
    const cheap = took.filter((d) => d.model !== 'opus').length
    lines.push(`delegation: on ${asked} prompts the main model was asked to hand work to a subagent · ${took.length} subagents took it (${cheap} below Opus)`)
  }
  const handedUp = routed.filter((d) => d.handed_up).length
  if (handedUp) {
    const took = agents.filter((d) => d.handed_up && d.source !== 'feedback' && !d.mid_run).length
    lines.push(`hand-up: on ${handedUp} prompts a long chat kept its model and was asked to hand the risky part to an Opus subagent · ${took} subagents took it`)
  }
  const nudged = routed.filter((d) => d.budget_nudge !== undefined).length
  const wrapped = agents.filter((d) => d.wrapped_at !== undefined).length
  const compacted = routed.filter((d) => d.compacted_at !== undefined).length
  // every auto-compact attempt or skip is logged: how many ran, failed, were skipped (and why), or never finished
  const outcomes = routed.flatMap((d) => (d.compact ? [d.compact.outcome] : []))
  const failed = outcomes.filter((o) => o.startsWith('failed')).length
  const skipped = outcomes.filter((o) => o.startsWith('skipped'))
  const pending = outcomes.filter((o) => o === 'scheduled' || o === 'submitted').length
  const why = new Map<string, number>()
  for (const o of skipped) why.set(o.slice(8), (why.get(o.slice(8)) ?? 0) + 1)
  const attempts = outcomes.length - skipped.length
  const compactNote = outcomes.length
    ? ` · auto-compact: ${attempts} ${attempts === 1 ? 'attempt' : 'attempts'}, ${failed} failed${pending ? `, ${pending} never finished` : ''}${skipped.length ? `, ${skipped.length} skipped (${[...why.entries()].map(([k, v]) => `${k} ×${v}`).join(', ')})` : ''}`
    : ''
  if (nudged || wrapped || compacted || outcomes.length) lines.push(`budgets: main chat nudged ${nudged} ${nudged === 1 ? 'time' : 'times'} · ${wrapped} ${wrapped === 1 ? 'subagent' : 'subagents'} told to wrap up${compacted ? ` · compacted ${compacted} ${compacted === 1 ? 'time' : 'times'}` : ''}${compactNote}`)
  if (topRisk.size) lines.push(`top risk patterns: ${[...topRisk.entries()].sort((a, b) => b[1] - a[1]).slice(0, 6).map(([k, v]) => `${k} ×${v}`).join(', ')}`)
  const quality = qualityText(all, days, nowMs)
  if (quality) lines.push('', quality)
  return lines.join('\n')
}

export function decisionLine(d: Decision): string {
  const when = d.ts.slice(11, 19)
  const tag = d.agent ? ` [agent ${d.agent}]` : ''
  const mark = d.rescue_of ? ' ↑rescue' : d.overspend_of ? ' ↓overspend' : ''
  return `${when} ${d.tier} ${d.model}/${d.effort} · ${d.source}: ${d.reason}${tag}${mark}`
}

export const tierLabel = (t: Tier): string => `${t} (${ROUTES[t].model}/${ROUTES[t].effort})`

// whyOf: the reason without a leading copy of its source label ("switch guard: switch guard: …").
export function whyOf(source: string, reason: string): string {
  const label = source.replace(/_/g, ' ')
  let why = reason
  while (why.toLowerCase().startsWith(`${label}: `)) why = why.slice(label.length + 2)
  return why.replace(/^judge: /, '')
}

// A subagent as the router saw it: what it was routed to, and what happened since.
export interface AgentView { type: string; tier: Tier; routed: Tier; source: string; reason: string; what: string; running?: boolean; escalated?: string; corrected?: boolean }

// agentRow: one line of `/router agents`, numbered from the newest (#1), as `!agent 2 opus` counts.
export function agentRow(n: number, a: AgentView): string {
  const r = ROUTES[a.tier]
  const changed = a.tier !== a.routed ? ` (routed ${a.routed}; ${a.escalated ? `moved up mid-run: ${a.escalated}` : 'you corrected it'})` : ''
  const what = a.what.replace(/\s+/g, ' ').trim()
  const gist = what ? `  "${what.length > 70 ? `${what.slice(0, 69)}…` : what}"` : ''
  return `#${n} ${a.type} · ${a.tier} ${cap(r.model)}/${r.effort} · ${a.source.replace(/_/g, ' ')}: ${whyOf(a.source, a.reason)}${changed}${a.running ? ' · running' : ''}\n${gist}`.trimEnd()
}

// agentsShort: the newest subagents on one line, numbered as `!agent 2 opus` counts.
export function agentsShort(views: readonly AgentView[]): string {
  return views.map((a, i) => {
    const was = a.tier !== a.routed ? ` (was ${cap(ROUTES[a.routed].model)})` : ''
    const what = a.what.replace(/\s+/g, ' ').trim()
    return `#${i + 1} ${a.type} → ${cap(ROUTES[a.tier].model)}${was}${what ? ` "${what.length > 40 ? `${what.slice(0, 39)}…` : what}"` : ''}`
  }).join(' · ')
}

// agentsBrief: the subagents of one turn in a few words for the footer, "Explore Haiku ×2, general-purpose Opus↑".
export function agentsBrief(runs: readonly { type: string; tier: Tier; escalated?: string }[]): string {
  const groups = new Map<string, number>()
  for (const a of runs) {
    const key = `${a.type} ${cap(ROUTES[a.tier].model)}${a.escalated ? '↑' : ''}`
    groups.set(key, (groups.get(key) ?? 0) + 1)
  }
  return [...groups.entries()].map(([k, n]) => (n > 1 ? `${k} ×${n}` : k)).join(', ')
}

// footerLine: the line shown under a main-session answer. `answered` is the model id the API reported;
// `route` is what the router chose, or null when it is off or has not routed yet.
export function footerLine(answered: string | undefined, route: { tier: string; model: string; effort: string; source: string; reason: string } | null, routerOn: boolean, agents = ''): string | null {
  const fam = answered ? (/haiku/i.test(answered) ? 'haiku' : /sonnet/i.test(answered) ? 'sonnet' : /opus/i.test(answered) ? 'opus' : null) : null
  const name = fam ? fam.charAt(0).toUpperCase() + fam.slice(1) : answered
  if (!name) return null
  if (!routerOn) return `↳ ${name} · router off`
  if (!route) return `↳ ${name} · not routed`
  const why = whyOf(route.source, route.reason)
  const src = route.source.replace(/_/g, ' ')
  const drift = fam && fam !== route.model ? ` (routed ${route.model})` : ''
  return `↳ ${route.tier} · ${name} · ${route.effort} · ${src}: ${why}${drift}${agents ? ` · subagents: ${agents}` : ''}`
}
