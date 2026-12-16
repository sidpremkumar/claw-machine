// Risk floor: deterministic patterns that force T3. Never a model. Pure: no `$`, no I/O.
// Patterns come from rules.json (seeded from risk-rules.json) so they can be tuned without code.
import type { RiskRule } from './types.ts'
import { hashOf } from './learn.ts'

export interface CompiledRisk { category: string; pattern: string; re: RegExp }

const esc = (s: string): string => s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')

// A pattern written as `/source/flags` is a raw regex, always case-insensitive (`g` and `y` are dropped, so
// a test keeps no state). Like every pattern it is tried on the prompt and on each touched path or command
// on its own, so `^` is the start of the prompt.
const RAW = /^\/([\s\S]+)\/([a-z]*)$/

// toRegex: a raw `/…/` pattern is used as written; a `*` glob becomes a path-ish wildcard; anything else
// matches on word-ish boundaries, so `iam` does not match `diamond` and `.env` does not match `.environment`.
function toRegex(p: string): RegExp {
  const raw = RAW.exec(p)
  if (raw) return new RegExp(raw[1] as string, [...new Set(`${(raw[2] as string).replace(/[gy]/g, '')}i`)].join(''))
  if (p.includes('*')) {
    const src = p.split('*').map(esc).join('[\\w.-]*')
    return new RegExp(`(^|[^\\w])${src}($|[^\\w])`, 'i')
  }
  return new RegExp(`(^|[^a-z0-9])${esc(p)}($|[^a-z0-9])`, 'i')
}

export function compileRisk(rules: RiskRule[]): CompiledRisk[] {
  const out: CompiledRisk[] = []
  for (const r of rules) {
    for (const p of r.patterns) {
      try { out.push({ category: r.category, pattern: p, re: toRegex(p) }) } catch { /* a bad pattern is skipped */ }
    }
  }
  return out
}

// riskMatches returns "category:pattern" for every hit on the prompt or on the paths touched.
// The prompt's text is read without the router's own footer lines (see stripRouterFooters).
export function riskMatches(text: string, paths: Iterable<string>, compiled: CompiledRisk[]): string[] {
  const hay = [stripRouterFooters(text), ...paths]
  const seen = new Set<string>()
  for (const c of compiled) {
    if (hay.some((h) => c.re.test(h))) seen.add(`${c.category}:${c.pattern}`)
  }
  return [...seen]
}

// stripRouterFooters: the text without the router's footer lines (`↳ T3 · Opus · high · risk floor: prod:prod`,
// `↳ Opus · router off`). An app that relays a finished agent's reply relays its footer too, and the reasons
// in it (`risk floor: prod:prod`, `handoff rule: …`) must not route the next prompt.
export function stripRouterFooters(text: string): string {
  return text.includes('↳') ? text.replace(/↳ [^\n·]{1,40} · [^\n]*/g, '') : text
}

// PROD_PATTERN: the risk floor's `prod` pattern. The bare word fired mostly on mentions (monitor events, CI
// and PR relays, agent status notices, "don't touch prod" in a brief), so it now asks for a change aimed at
// prod: an action verb then `to/in/on/into/against/from prod` (not after a negation), `prod` followed by
// deploy, database, config, cluster, env and the like (`PROD_ENV` included), `deploy:prod`, or a command flag
// such as `--profile prod` or `-n prod`. Messages the app relays (a task notification, a PR-watch update, a
// delegated task's report, an agent status notice from a board app) are skipped.
export const PROD_PATTERN = `/${/^(?!\s*(?:<task-notification|\[[^\]\n]{1,40}\][^\n]{0,300}?:\s*(?:agent\s+(?:finished|opened|started|failed|stopped|needs)\b|PR\s+#\d+\s+was\s+merged\b|the\s+user\s+answered\b)|Update on pull request\b|Delegated task\b))[\s\S]*?(?:\b(?=(?:deploy|promot|push|roll|releas|apply|migrat|ship|flip|chang|updat|remov|delet|drop|writ|grant|revok|restart|scal|run))(?<!(?:n't|\bnot|\bnever|\bno)\b[^.\n]{0,40})\w+\b[^.\n]{0,40}?\b(?:to|in|on|into|against|from)\s+[`'"]?(?<![a-z0-9])prod(?![a-z0-9])|(?<![a-z0-9])prod(?![a-z0-9])[\s`'"_-]*(?:deploy|promot|release|rollout|migration|database|db\b|data\b|config|cluster|env\b|secret|apply|flip|service)|\b(?:deploy|promote|release|migrate)[\s:_-]+prod(?![a-z0-9])|(?:^|\s)(?:-n|--namespace|--profile|--context|--kube-context|--env|--environment|--stage|--target)[=\s]+[`'"]?prod(?![a-z0-9]))/i.source}/`

// Generic words (role, policy, auth, token, schema) are everyday words in app code, so on their own they sent a
// third of the floor's Opus prompts there. Each now counts only when the same text also names infrastructure
// (or, for schema, a database change). Specific words (iam, rbac, oidc, terraform, secret…) still fire alone.
const gated = (word: string, terms: string): string => `/^(?=[\\s\\S]*(?<![a-z0-9])(?:${terms})(?![a-z0-9]))[\\s\\S]*?(?<![a-z0-9])${word}(?![a-z0-9])/`
const INFRA = 'aws|gcp|azure|iam|rbac|oidc|sso|jwt|terraform|tofu|kubectl|k8s|kubernetes|helm|eks|irsa|cluster|serviceaccount|namespace|assume|trust'
const DB = 'migrat\\w*|alter|drop|database|db|postgres|mysql|table|column|prisma|alembic|backfill|prod|production'
const GATED = {
  role: gated('role', INFRA),
  policy: gated('policy', INFRA),
  auth: gated('auth', INFRA),
  token: gated('token', INFRA),
  schema: gated('schema', DB),
}

// Shipped patterns that were replaced. An existing rules.json still holding the old one gets the new one
// (migrateRisk); a pattern you edited or added yourself is left alone.
// An old pattern is named by its text or, for a long one, by its hashOf.
const RETIRED_RISK: readonly { category: string; pattern: string; now: string }[] = [
  { category: 'prod', pattern: 'prod', now: PROD_PATTERN },
  { category: 'prod', pattern: 'fnv1a:b947ef1b', now: PROD_PATTERN }, // the first narrowed prod pattern
  { category: 'iam', pattern: 'role', now: GATED.role },
  { category: 'iam', pattern: 'policy', now: GATED.policy },
  { category: 'iam', pattern: 'auth', now: GATED.auth },
  { category: 'secrets', pattern: 'token', now: GATED.token },
  { category: 'data', pattern: 'schema', now: GATED.schema },
]

export function migrateRisk(rules: readonly RiskRule[]): { risk: RiskRule[]; changed: boolean } {
  let changed = false
  const risk = rules.map((r) => ({
    ...r,
    patterns: r.patterns.map((p) => {
      const old = RETIRED_RISK.find((x) => x.category === r.category && (x.pattern === p || (p.length > 100 && x.pattern === hashOf(p))))
      if (!old || r.patterns.includes(old.now)) return p
      changed = true
      return old.now
    }),
  }))
  return { risk, changed }
}

export const DEFAULT_RISK: RiskRule[] = [
  { category: 'iam', patterns: ['iam', GATED.policy, GATED.role, 'oidc', 'sso', 'jwt', GATED.auth, 'rbac', 'serviceaccount'] },
  { category: 'secrets', patterns: ['secret', 'credential', 'kms', 'vault', '.env', GATED.token, 'private key'] },
  { category: 'iac', patterns: ['terraform', 'pulumi', '*.tf', 'cloudformation', 'helm', 'kustomization'] },
  { category: 'prod', patterns: [PROD_PATTERN, 'production', 'drop table', 'delete', 'destroy', 'rm -rf', 'force push', '--force'] },
  { category: 'data', patterns: ['migration', GATED.schema, 'backfill', 'alembic', 'prisma migrate'] },
  { category: 'compliance', patterns: ['cmmc', 'hipaa', 'phi', 'soc 2', 'audit log', 'encryption'] },
  { category: 'network', patterns: ['security group', 'vpc', 'firewall', 'ingress', 'networkpolicy', 'route 53'] },
]

// commandShape: what of a shell command the risk floor reads. Heredoc bodies and quoted strings are
// dropped, so a commit message or an echo that mentions "prod" does not fire it, while the command
// itself (`terraform apply`, `rm -rf`, `git push --force`, a path to `infra/main.tf`) still does.
export function commandShape(cmd: string): string {
  return cmd
    .replace(/<<-?\s*(['"]?)(\w+)\1[^\n]*\n[\s\S]*?\n\s*\2\s*(?=\n|$)/g, ' ')
    .replace(/"(?:[^"\\]|\\.)*"|'[^']*'/g, ' ')
    .replace(/\s+/g, ' ')
    .trim()
    .slice(0, 500)
}

// isReadOnlyCommand: true only when every part of a shell command is a known read-only one, so that
// looking at infra (`ls infra/`, `git show origin/main:ci/run.ts`, `terraform plan`) is not mistaken
// for changing it. Anything unknown, any output redirection to a file, any command substitution or
// heredoc counts as not read-only. The command is only read here, never changed.
interface Scanned { segs: string[][]; unsafe: boolean }

const SAFE_REDIRECT = /^(?:&>>?|\d*>>?)\s*\/dev\/null(?![\w/.-])|^\d*>&(?:\d+|-)/

// scanCommand splits on && || ; | & and newlines outside quotes and breaks each part into words.
function scanCommand(cmd: string): Scanned {
  const segs: string[][] = []
  let toks: string[] = []
  let cur = ''
  let has = false
  let unsafe = false
  let q = ''
  const endTok = (): void => { if (has) { toks.push(cur); cur = ''; has = false } }
  const endSeg = (): void => { endTok(); if (toks.length) segs.push(toks); toks = [] }
  for (let i = 0; i < cmd.length; i++) {
    const c = cmd[i] as string
    const n = cmd[i + 1]
    if (q === "'") { if (c === "'") q = ''; else cur += c; continue }
    if (c === '\\') {
      if (n === '\n') endTok()
      else if (n !== undefined) { cur += n; has = true }
      i++
      continue
    }
    if (q === '"') {
      if (c === '"') q = ''
      else { if (c === '`' || (c === '$' && n === '(')) unsafe = true; cur += c }
      continue
    }
    if (c === "'" || c === '"') { q = c; has = true; continue }
    if (c === '`' || (c === '$' && n === '(') || ((c === '<' || c === '>') && n === '(')) { unsafe = true; continue }
    if (c === '<' && n === '<') { unsafe = true; continue }
    if (c === '>' || (c === '&' && n === '>')) {
      // a redirect: fine into /dev/null or between file descriptors, otherwise it writes a file
      const m = SAFE_REDIRECT.exec(cmd.slice(i))
      if (!m) { unsafe = true; continue }
      if (/^\d+$/.test(cur)) { cur = ''; has = false } // the `2` of `2>/dev/null`
      i += m[0].length - 1
      continue
    }
    if (c === '\n' || c === ';') { endSeg(); continue }
    if (c === '|') { endSeg(); if (n === '|' || n === '&') i++; continue }
    if (c === '&') { endSeg(); if (n === '&') i++; continue }
    if (c === ' ' || c === '\t') { endTok(); continue }
    cur += c
    has = true
  }
  if (q) unsafe = true
  endSeg()
  return { segs, unsafe }
}

const READ_VERBS = new Set(['ls', 'cat', 'head', 'tail', 'less', 'grep', 'egrep', 'fgrep', 'rg', 'find', 'sed', 'awk', 'wc', 'sort', 'uniq', 'cut', 'tr', 'jq', 'yq', 'tree', 'file', 'stat', 'du', 'pwd', 'echo', 'printf', 'which', 'type', 'diff', 'basename', 'dirname', 'realpath', 'readlink', 'cd'])
const GIT_READ = new Set(['show', 'log', 'diff', 'status', 'grep', 'blame', 'ls-files', 'ls-tree', 'rev-parse', 'rev-list', 'cat-file', 'merge-base'])
const GIT_BRANCH_FLAGS = new Set(['-a', '-r', '-v', '-vv', '--all', '--remotes', '--verbose', '--show-current', '--list', '-l'])
const GIT_BRANCH_VALUED = new Set(['--contains', '--merged', '--no-merged', '--points-at', '--list', '-l'])
const FIND_WRITES = new Set(['-delete', '-exec', '-execdir', '-ok', '-okdir', '-fprint', '-fprint0', '-fprintf', '-fls'])
const KUBECTL_VALUE_FLAGS = new Set(['-n', '--namespace', '--context', '--cluster', '--kubeconfig', '-s', '--server', '--user'])
const HELM_VALUE_FLAGS = new Set(['-n', '--namespace', '--kube-context', '--kubeconfig'])
const AWS_VALUE_FLAGS = new Set(['--profile', '--region', '--output', '--query', '--endpoint-url'])
const GH_WRITE_FLAGS = /^(?:-f|-F|--field|--raw-field|--input)(?:=|$)/

// positionals: the words that are not flags, skipping the value of the flags named in `valued`.
function positionals(args: readonly string[], valued: ReadonlySet<string>): string[] {
  const out: string[] = []
  for (let i = 0; i < args.length; i++) {
    const a = args[i] as string
    if (valued.has(a)) i++
    else if (!a.startsWith('-')) out.push(a)
  }
  return out
}

function gitReadOnly(args: readonly string[]): boolean {
  let i = 0
  while (i < args.length && (args[i] as string).startsWith('-')) i += args[i] === '-C' || args[i] === '-c' ? 2 : 1
  const sub = args[i]
  const rest = args.slice(i + 1)
  if (!sub) return false
  if (GIT_READ.has(sub)) return !rest.some((a) => a.startsWith('--output'))
  if (sub === 'branch') {
    for (let j = 0; j < rest.length; j++) {
      const a = rest[j] as string
      if (GIT_BRANCH_VALUED.has(a)) { j++; continue }
      if (!GIT_BRANCH_FLAGS.has(a)) return false // -d, -D, -m, a new branch name…
    }
    return true
  }
  if (sub === 'remote') return rest.every((a) => a === '-v' || a === '-vv' || a === '--verbose')
  return false
}

function readOnlySegment(words: readonly string[]): boolean {
  let i = 0
  while (i < words.length && /^[A-Za-z_]\w*=/.test(words[i] as string)) i++
  const verb = words[i]
  if (!verb) return false
  const args = words.slice(i + 1)
  const has = (re: RegExp): boolean => args.some((a) => re.test(a))
  if (READ_VERBS.has(verb)) {
    if (verb === 'find') return !args.some((a) => FIND_WRITES.has(a))
    if (verb === 'sed') return !has(/^-[a-zA-Z]*i|^--in-place/)
    if (verb === 'yq') return !has(/^-[a-zA-Z]*i|^--inplace/)
    if (verb === 'awk') return !has(/>|system|getline/)
    if (verb === 'sort' || verb === 'tree') return !has(/^-[a-zA-Z]*o|^--output/)
    if (verb === 'uniq') return positionals(args, new Set()).length <= 1
    if (verb === 'rg') return !has(/^--pre(?:=|$)/)
    return true
  }
  if (verb === 'git') return gitReadOnly(args)
  if (verb === 'terraform' || verb === 'tofu') {
    const sub = args.find((a) => !a.startsWith('-'))
    if (sub === 'fmt') return args.includes('-check')
    return !!sub && ['plan', 'validate', 'show', 'output', 'version'].includes(sub)
  }
  if (verb === 'kubectl') {
    const p = positionals(args, KUBECTL_VALUE_FLAGS)
    if (p[0] === 'config') return p[1] === 'view'
    return !!p[0] && ['get', 'describe', 'logs', 'explain', 'version'].includes(p[0])
  }
  if (verb === 'helm') {
    const sub = positionals(args, HELM_VALUE_FLAGS)[0]
    return !!sub && ['list', 'status', 'get', 'template', 'show'].includes(sub)
  }
  if (verb === 'aws') {
    const op = positionals(args, AWS_VALUE_FLAGS)[1]
    return !!op && /^(?:describe|list)-/.test(op)
  }
  if (verb === 'gh') {
    const [a, b] = positionals(args, new Set(['-R', '--repo']))
    if (a === 'api') {
      let method: string | undefined
      for (let j = 0; j < args.length; j++) {
        const x = args[j] as string
        if (x === '-X' || x === '--method') method = args[j + 1]
        else if (x.startsWith('--method=')) method = x.slice(9)
        else if (/^-X./.test(x)) method = x.slice(2)
      }
      return (method === undefined || method.toUpperCase() === 'GET') && !has(GH_WRITE_FLAGS)
    }
    if (a === 'pr') return b === 'view' || b === 'list' || b === 'diff' || b === 'checks' || b === 'status'
    if (a === 'run') return b === 'view' || b === 'list'
    if (a === 'issue') return b === 'view' || b === 'list'
    return a === 'repo' && b === 'view'
  }
  return false
}

export function isReadOnlyCommand(cmd: string): boolean {
  const s = scanCommand(cmd)
  return !s.unsafe && s.segs.length > 0 && s.segs.every(readOnlySegment)
}
