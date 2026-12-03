// Risk floor: deterministic patterns that force T3. Never a model. Pure: no `$`, no I/O.
// Patterns come from rules.json (seeded from risk-rules.json) so they can be tuned without code.
import type { RiskRule } from './types.ts'

export interface CompiledRisk { category: string; pattern: string; re: RegExp }

const esc = (s: string): string => s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')

// toRegex: a `*` glob becomes a path-ish wildcard; anything else matches on word-ish boundaries,
// so `iam` does not match `diamond` and `.env` does not match `.environment`.
function toRegex(p: string): RegExp {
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
export function riskMatches(text: string, paths: Iterable<string>, compiled: CompiledRisk[]): string[] {
  const hay = [text, ...paths].join('\n')
  const seen = new Set<string>()
  for (const c of compiled) {
    if (c.re.test(hay)) seen.add(`${c.category}:${c.pattern}`)
  }
  return [...seen]
}

export const DEFAULT_RISK: RiskRule[] = [
  { category: 'iam', patterns: ['iam', 'policy', 'role', 'oidc', 'sso', 'jwt', 'auth', 'rbac', 'serviceaccount'] },
  { category: 'secrets', patterns: ['secret', 'credential', 'kms', 'vault', '.env', 'token', 'private key'] },
  { category: 'iac', patterns: ['terraform', 'pulumi', '*.tf', 'cloudformation', 'helm', 'kustomization'] },
  { category: 'prod', patterns: ['prod', 'production', 'drop table', 'delete', 'destroy', 'rm -rf', 'force push', '--force'] },
  { category: 'data', patterns: ['migration', 'schema', 'backfill', 'alembic', 'prisma migrate'] },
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
