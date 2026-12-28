// Undo must only ever take back what the run being undone did.
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import test from 'node:test'
import { CheckpointManager } from '../src/harness/checkpoints'
import type { ModelCard } from '../src/harness/model-registry'
import { NotebookManager } from '../src/harness/notebook'
import { QuotaLedger } from '../src/harness/quota-ledger'
import { StepRunner } from '../src/harness/step-runner'

const mkTmp = (): string => fs.mkdtempSync(path.join(os.tmpdir(), 'alto-undo-'))

const paidCard: ModelCard = {
  key: 'c:opus',
  accountId: 'c',
  provider: 'claude',
  modelId: 'claude-opus-5-6',
  cost: 'account',
  contextTokens: 200_000,
  input: ['text', 'image'],
  output: ['text'],
  tools: 'yes',
  structured: 'yes',
  firstSeenAt: new Date().toISOString(),
  scores: { intelligence: 90, coding: 90, agentic: 90 },
  params: { maxTokensName: 'max_tokens', temperature: true },
  confidentialOk: true
}

test('a second plan that fails leaves the first plan alone', async () => {
  const ws = mkTmp()
  const meta = mkTmp()
  try {
    const notebookManager = new NotebookManager()
    const checkpoints = new CheckpointManager(path.join(meta, 'sessions'))
    /** One plan with a single step "s1", as every plan names its first step. */
    const runPlan = async (file: string, passes: boolean): Promise<string> => {
      notebookManager.initOrLoad(ws, 'project')
      notebookManager.setSteps(ws, [
        { id: 's1', title: file, kind: 'code', grade: 4, status: 'todo', files: [file], checks: [{ type: 'file_exists', path: file }], attempts: [] }
      ])
      const runner = new StepRunner({
        notebookManager,
        checkpoints,
        quota: new QuotaLedger(path.join(meta, 'quota.json')),
        getCards: () => [paidCard],
        executeAttempt: async ({ sessionId, turnId, cwd }) => {
          const target = path.join(cwd, file)
          checkpoints.captureBeforeWrite(sessionId, turnId, target, cwd)
          fs.writeFileSync(target, `made for ${file}`)
          checkpoints.recordAfterWrite(sessionId, turnId, target)
          return { ok: true }
        },
        verify: async () => ({ passed: passes, evidence: '', results: [], requiresReview: false })
      })
      return (await runner.runStep({ sessionId: 'chat', cwd: ws, stepId: 's1' })).outcome
    }

    assert.equal(await runPlan('first.txt', true), 'unverified')
    assert.equal(await runPlan('second.txt', false), 'ask_owner')

    assert.equal(fs.existsSync(path.join(ws, 'second.txt')), false, 'the failed plan is undone')
    assert.equal(fs.readFileSync(path.join(ws, 'first.txt'), 'utf8'), 'made for first.txt')
  } finally {
    fs.rmSync(ws, { recursive: true, force: true })
    fs.rmSync(meta, { recursive: true, force: true })
  }
})
