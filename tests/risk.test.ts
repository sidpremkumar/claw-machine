import { expect, test } from 'claude-code/testing'
import { DEFAULT_RISK, commandShape, compileRisk, riskMatches } from '../hooks/lib/risk.ts'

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
