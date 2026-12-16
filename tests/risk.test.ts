import { expect, test } from 'claude-code/testing'
import { DEFAULT_RISK, PROD_PATTERN, commandShape, compileRisk, isReadOnlyCommand, migrateRisk, riskMatches, stripRouterFooters } from '../hooks/lib/risk.ts'

const R = compileRisk(DEFAULT_RISK)

test('infra and auth words force the floor', async () => {
  expect(riskMatches('update the terraform module for the vpc', [], R).sort()).toEqual(['iac:terraform', 'network:vpc'])
  expect(riskMatches('rotate the JWT signing key', [], R)).toEqual(['iam:jwt'])
  expect(riskMatches('please rm -rf the build dir', [], R)).toEqual(['prod:rm -rf'])
})

test('paths touched this turn count too', async () => {
  expect(riskMatches('tidy this up', ['infra/main.tf'], R)).toEqual(['iac:*.tf'])
  expect(riskMatches('tidy this up', ['src/.env.local'], R)).toEqual(['secrets:.env'])
})

test('word boundaries keep ordinary prose out', async () => {
  expect(riskMatches('the diamond shape of the authority chart', [], R)).toEqual([])
  expect(riskMatches('set up the environment', [], R)).toEqual([])
  expect(riskMatches('tokenizer bug', [], R)).toEqual([])
})

test('a commit message or quoted text in a command does not fire the floor', async () => {
  const commit = `git commit -q -F - <<'EOF'\nAdd router\n\nRisk floor forces Opus on infra/auth/secrets/prod work.\nEOF`
  expect(riskMatches('ok', [commandShape(commit)], R)).toEqual([])
  expect(riskMatches('ok', [commandShape('git commit -m "fix prod auth bug"')], R)).toEqual([])
  expect(riskMatches('ok', [commandShape('terraform apply -auto-approve')], R)).toEqual(['iac:terraform'])
  expect(riskMatches('ok', [commandShape("git push --force origin main")], R)).toEqual(['prod:--force'])
})

test('read-only shell commands are recognised, so looking at infra is not changing it', async () => {
  for (const c of [
    'ls infra/',
    'ls k8s/base/skippy k8s/overlays',
    'head -60 infra/AGENTS.md && grep -n "prod" infra/main.tf',
    'git show origin/main:.buildkite/pipelines/prod-deploy-comms/runStep.ts',
    'git -C /repo log --oneline -5 | head',
    'cat infra/iam.tf | grep -E "role|policy" | wc -l',
    'grep -rn "secret|token" src 2>/dev/null',
    'find . -name "*.tf" -not -path "./.terraform/*"',
    'sed -n 1,40p infra/main.tf',
    'AWS_PROFILE=dev terraform plan -var-file=prod.tfvars',
    'terraform fmt -check && terraform validate',
    'kubectl -n prod get pods -o wide',
    'kubectl config view',
    'helm template charts/app | head -50',
    'aws --profile prod iam list-roles --output json',
    'gh pr view 123 --json state',
    'gh api repos/org/repo/pulls/1',
    'git branch --contains abc123',
    'git remote -v',
    'cd infra && ls',
    'echo done; pwd',
    'git status\ngit diff --stat',
  ]) expect([c, isReadOnlyCommand(c)]).toEqual([c, true])
})

test('anything that writes, or that is not known, is not read-only', async () => {
  for (const c of [
    'terraform apply -auto-approve',
    'terraform fmt',
    'rm -rf build',
    'ls infra && rm -rf build',
    'ls | xargs rm',
    'cat a.tf > b.tf',
    'echo hi >> notes.txt',
    'sed -i s/a/b/ infra/main.tf',
    'sed -ni 1p file',
    'find . -name "*.tmp" -delete',
    'find . -exec rm {} \\;',
    'git push --force origin main',
    'git commit -m "x"',
    'git branch -D old',
    'git branch newbranch',
    'git remote add origin url',
    'kubectl apply -f deploy.yaml',
    'kubectl config use-context prod',
    'helm install app charts/app',
    'aws iam create-role --role-name x',
    'aws s3 rm s3://bucket/key',
    'gh pr merge 1',
    'gh api -X POST repos/o/r/issues',
    'gh api repos/o/r/issues -f title=x',
    'ls $(rm -rf x)',
    'echo `whoami`',
    "cat <<'EOF' > out.txt\nhi\nEOF",
    'yq -i .a=1 file.yaml',
    'sort -o out in',
    'awk \'{print > "x"}\' f',
    'somecustomtool --flag',
    'npm install',
    '',
  ]) expect([c, isReadOnlyCommand(c)]).toEqual([c, false])
})

test('quotes, descriptors and /dev/null do not confuse the splitter', async () => {
  expect(isReadOnlyCommand('grep -E "a|b;c && d" file')).toBe(true)
  expect(isReadOnlyCommand("echo 'rm -rf /' && ls")).toBe(true)
  expect(isReadOnlyCommand('ls nope 2>&1 | head')).toBe(true)
  expect(isReadOnlyCommand('ls &>/dev/null')).toBe(true)
  expect(isReadOnlyCommand('ls > out.txt')).toBe(false)
  expect(isReadOnlyCommand('ls 2> err.txt')).toBe(false)
  expect(isReadOnlyCommand('ls "unterminated')).toBe(false)
})

test("the router's own footer never trips the floor", async () => {
  const reply = 'Updated the readme and pushed.\n\n↳ T3 · Opus · high · risk floor: iac:*.tf, prod:prod, iam:auth'
  expect(riskMatches(reply, [], R)).toEqual([])
  expect(riskMatches('[Board] Tidy docs: agent finished — "Done. ↳ T3 · Opus · high · risk floor: prod:prod". Card: board://1', [], R)).toEqual([])
  expect(stripRouterFooters('first line\n↳ Opus · router off\nlast line')).toBe('first line\n\nlast line')
  expect(stripRouterFooters('no footer here')).toBe('no footer here')
  // the rest of the prompt still counts
  expect(riskMatches('now run terraform apply\n\n↳ T1 · Sonnet · medium · heuristic: edit words', [], R)).toEqual(['iac:terraform'])
})

test('a pattern written as /…/ is a raw, case-insensitive regex', async () => {
  const C = compileRisk([{ category: 'x', patterns: ['/^deploy\\b/g', 'plain words'] }])
  expect(riskMatches('Deploy it now', [], C)).toEqual(['x:/^deploy\\b/g'])
  expect(riskMatches('Deploy it now', [], C)).toEqual(['x:/^deploy\\b/g']) // no `g` state carried over
  expect(riskMatches('please deploy it', [], C)).toEqual([])
  expect(riskMatches('ok', ['deploy.sh --all'], C)).toEqual(['x:/^deploy\\b/g']) // each path is tried on its own
  expect(riskMatches('some plain words', [], C)).toEqual(['x:plain words'])
})

const PROD = compileRisk([{ category: 'prod', patterns: [PROD_PATTERN] }])
const prod = (text: string, paths: string[] = []): boolean => riskMatches(text, paths, PROD).length > 0

test('the prod pattern fires on changes aimed at prod', async () => {
  for (const p of [
    'deploy the api to prod once uat is green',
    'build it behind a flag and promote it to prod in a follow-up',
    'run the migration against prod',
    'remove `paused: true` from `PROD_ENV`',
    'fix the prod database role so the dump can read the tables',
    'npm run deploy:prod',
    'the prod cluster-admin binding is too wide; narrow it',
  ]) expect([p, prod(p)]).toEqual([p, true])
  expect(prod('ok', [commandShape('kubectl -n prod rollout restart deploy/api')])).toBe(true)
  expect(prod('ok', [commandShape('aws --profile=prod s3 rm s3://bucket/key')])).toBe(true)
})

test('the prod pattern skips mentions, negations and relayed messages', async () => {
  for (const p of [
    "Don't merge, don't run terraform apply, don't touch prod.",
    'Do not push, merge, or change anything in prod.',
    'the prod slots look healthy now',
    'pick the more conservative, prod-safe behavior',
    'why is the prod alert firing? read the logs',
    '<task-notification>\n<summary>Monitor event: "deploy builds, prod slots"</summary>\n<event>deploy to prod finished</event>\n</task-notification>',
    'Update on pull request #12 (https://example.com/o/r/pull/12): CI says the plan to deploy to prod succeeded',
    'Delegated task abc (roll out to prod) [completed]: the flag now flips in prod config',
    '[Board] Fix the deploy "move the prod db": agent finished — "pushed to prod database branch"',
  ]) expect([p, prod(p)]).toEqual([p, false])
})

const INTERIM = "/^(?!\\s*(?:<task-notification|\\[[^\\]\\n]{1,40}\\][^\\n]{0,300}?:\\s*agent\\s+(?:finished|opened|started|failed|stopped)\\b|Update on pull request\\b|Delegated task\\b))[\\s\\S]*?(?:\\b(?=(?:deploy|promot|push|roll|releas|apply|migrat|ship|flip|chang|updat|remov|delet|drop|writ|grant|revok|restart|scal|run))(?<!(?:n't|\\bnot|\\bnever|\\bno)\\b[^.\\n]{0,40})\\w+\\b[^.\\n]{0,40}?\\b(?:to|in|on|into|against|from)\\s+[`'\"]?(?<![a-z0-9])prod(?![a-z0-9])|(?<![a-z0-9])prod(?![a-z0-9])[\\s`'\"_-]*(?:deploy|promot|release|rollout|migration|database|db\\b|data\\b|config|cluster|env\\b|secret|apply|flip|service)|\\b(?:deploy|promote|release|migrate)[\\s:_-]+prod(?![a-z0-9])|(?:^|\\s)(?:-n|--namespace|--profile|--context|--kube-context|--env|--environment|--stage|--target)[=\\s]+[`'\"]?prod(?![a-z0-9]))/"

test('an existing rules.json moves off the bare prod pattern, and off the first narrowed one', async () => {
  const old = [{ category: 'prod', patterns: ['prod', 'production', 'delete'] }, { category: 'iam', patterns: ['jwt'] }]
  const m = migrateRisk(old)
  expect(m.changed).toBe(true)
  expect(m.risk[0]!.patterns).toEqual([PROD_PATTERN, 'production', 'delete'])
  expect(m.risk[1]!.patterns).toEqual(['jwt'])
  expect(migrateRisk([{ category: 'prod', patterns: [INTERIM, 'delete'] }]).risk[0]!.patterns).toEqual([PROD_PATTERN, 'delete'])
  // already current, or patterns of your own, are left alone
  expect(migrateRisk(m.risk).changed).toBe(false)
  expect(migrateRisk([{ category: 'prod', patterns: ['prod-db', '/prod/'] }]).changed).toBe(false)
  expect(migrateRisk([{ category: 'mine', patterns: ['prod'] }]).changed).toBe(false)
  // the shipped defaults already hold the new one
  expect(migrateRisk(DEFAULT_RISK).changed).toBe(false)
})

test('generic words fire only beside infrastructure, specific ones fire alone', async () => {
  // everyday app code
  expect(riskMatches('add a role prop to the Avatar component', [], R)).toEqual([])
  expect(riskMatches('the auth form should show an error', [], R)).toEqual([])
  expect(riskMatches('fix the token count in the tooltip', [], R)).toEqual([])
  expect(riskMatches('rename the policy field in the schema', [], R)).toEqual([])
  // the same words with infrastructure in the text
  expect(riskMatches('attach the role to the eks cluster', [], R)).toEqual(['iam:' + R.find((c) => c.category === 'iam' && c.pattern.includes('role'))!.pattern])
  expect(riskMatches('drop the legacy column from the schema', [], R).some((m) => m.startsWith('data:'))).toBe(true)
  // specific words still fire on their own
  expect(riskMatches('rotate the rbac bindings', [], R)).toEqual(['iam:rbac'])
  expect(riskMatches('read the secret from vault', [], R).sort()).toEqual(['secrets:secret', 'secrets:vault'])
})

test('an existing rules.json holding the bare generic words gets the gated ones', async () => {
  const m = migrateRisk([{ category: 'iam', patterns: ['iam', 'policy', 'role', 'auth'] }, { category: 'secrets', patterns: ['token'] }, { category: 'data', patterns: ['schema'] }])
  expect(m.changed).toBe(true)
  expect(m.risk.flatMap((r) => r.patterns).filter((p) => ['policy', 'role', 'auth', 'token', 'schema'].includes(p))).toEqual([])
  expect(migrateRisk(m.risk).changed).toBe(false)
})
