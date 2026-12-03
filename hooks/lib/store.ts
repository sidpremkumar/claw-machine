// The local database: plain files under the plugin data directory, so anyone can read or edit them.
//
//   config.json          settings (seeded from the plugin's shipped config.json)
//   rules.json           { keywords: [{match, tier}], risk: [{category, patterns}], handoff: [{match, tier, label, …}] }  ← edit freely
//   examples.jsonl       labeled prompts the router learned from (word bags, never prompt text)
//   recent.json          the last N decisions with word bags, so the CLI can give feedback on them
//   recent-agents.json   the same for subagents
//   decisions/<id>.jsonl one log file per session (the engine's fs has no append)
//
// Every function here takes `$` first and is a function declaration, as the validator asks.
import type { EngineInterface } from 'claude-code'
import type { Config, Decision, Example, Rules } from './types.ts'
import { DEFAULT_CONFIG } from './types.ts'
import { DEFAULT_RISK } from './risk.ts'
import { DEFAULT_HANDOFF } from './handoff.ts'

export async function dataDir($: EngineInterface): Promise<string> {
  try { const d = await $.env.get('CLAUDE_PLUGIN_DATA'); if (d) return d } catch {}
  let cfg: string | undefined
  let home: string | undefined
  try { cfg = await $.env.get('CLAUDE_CONFIG_DIR') } catch {}
  try { home = await $.env.get('HOME') } catch {}
  return `${cfg ?? `${home ?? '~'}/.claude`}/plugins/data/model-router`
}

export async function rulesPath($: EngineInterface): Promise<string> { return `${await dataDir($)}/rules.json` }

async function readJson<T>($: EngineInterface, path: string, fallback: T): Promise<T> {
  try {
    if (!(await $.fs.exists(path))) return fallback
    return JSON.parse(await $.fs.read(path)) as T
  } catch { return fallback }
}

async function writeJson($: EngineInterface, path: string, value: unknown): Promise<void> {
  await $.fs.write(path, JSON.stringify(value, null, 2) + '\n')
}

export async function loadConfig($: EngineInterface, root: string): Promise<Config> {
  const shipped = await readJson<Partial<Config>>($, `${root}/config.json`, {})
  const path = `${await dataDir($)}/config.json`
  let own = await readJson<Partial<Config> | null>($, path, null)
  if (own === null) { own = { ...DEFAULT_CONFIG, ...shipped }; try { await writeJson($, path, own) } catch {} }
  return { ...DEFAULT_CONFIG, ...shipped, ...own, judge: { ...DEFAULT_CONFIG.judge, ...(shipped.judge ?? {}), ...(own.judge ?? {}) } }
}

export async function loadRules($: EngineInterface, root: string): Promise<Rules> {
  const path = await rulesPath($)
  const own = await readJson<Partial<Rules> | null>($, path, null)
  if (own) return { keywords: own.keywords ?? [], risk: own.risk ?? DEFAULT_RISK, handoff: own.handoff ?? DEFAULT_HANDOFF }
  const shipped = await readJson<{ risk?: Rules['risk'] } | Rules['risk']>($, `${root}/risk-rules.json`, DEFAULT_RISK)
  const risk = Array.isArray(shipped) ? shipped : shipped.risk ?? DEFAULT_RISK
  const seeded: Rules = { keywords: [], risk, handoff: DEFAULT_HANDOFF }
  try { await writeJson($, path, seeded) } catch {}
  return seeded
}

export async function saveRules($: EngineInterface, rules: Rules): Promise<void> {
  await writeJson($, await rulesPath($), rules)
}

export async function loadExamples($: EngineInterface): Promise<Example[]> {
  const path = `${await dataDir($)}/examples.jsonl`
  try {
    if (!(await $.fs.exists(path))) return []
    return (await $.fs.read(path)).split('\n').filter(Boolean).flatMap((l) => { try { return [JSON.parse(l) as Example] } catch { return [] } })
  } catch { return [] }
}

export async function saveExamples($: EngineInterface, all: readonly Example[]): Promise<void> {
  await $.fs.write(`${await dataDir($)}/examples.jsonl`, all.map((e) => JSON.stringify(e)).join('\n') + (all.length ? '\n' : ''))
}

export async function writeDecisions($: EngineInterface, sessionId: string, lines: readonly Decision[]): Promise<void> {
  const id = sessionId.replace(/[^\w.-]/g, '_') || 'no-session'
  await $.fs.write(`${await dataDir($)}/decisions/${id}.jsonl`, lines.map((d) => JSON.stringify(d)).join('\n') + '\n')
}

export async function readAllDecisions($: EngineInterface): Promise<Decision[]> {
  const dir = `${await dataDir($)}/decisions`
  const out: Decision[] = []
  try {
    if (!(await $.fs.exists(dir))) return out
    for (const f of await $.fs.list(dir)) {
      if (f.kind !== 'file' || !f.name.endsWith('.jsonl')) continue
      try {
        for (const l of (await $.fs.read(`${dir}/${f.name}`)).split('\n')) {
          if (!l) continue
          try { out.push(JSON.parse(l) as Decision) } catch {}
        }
      } catch {}
    }
  } catch {}
  return out.sort((a, b) => a.ts.localeCompare(b.ts))
}

export type RecentRow = Decision & { tokens: string[] }

// pushRecent keeps the last `keep` main-session decisions across sessions, with their word bags,
// so `router up` from a terminal can learn from the prompt you just sent.
export async function pushRecent($: EngineInterface, row: RecentRow, keep: number, file = 'recent.json'): Promise<void> {
  const path = `${await dataDir($)}/${file}`
  const rows = await readJson<RecentRow[]>($, path, [])
  rows.push(row)
  await writeJson($, path, rows.slice(-Math.max(1, keep)))
}
