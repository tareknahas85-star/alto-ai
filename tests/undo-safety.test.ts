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

/** A project folder with `count` small files, and a checkpoint store beside it. */
function project(count: number): { ws: string; checkpoints: CheckpointManager; store: string; file: (i: number) => string; clean: () => void } {
  const ws = mkTmp()
  const store = path.join(mkTmp(), 'sessions')
  const file = (i: number): string => path.join(ws, `f${String(i).padStart(4, '0')}.txt`)
  for (let i = 1; i <= count; i++) fs.writeFileSync(file(i), `original ${i}`)
  return {
    ws,
    checkpoints: new CheckpointManager(store),
    store,
    file,
    clean: () => [ws, path.dirname(store)].forEach((d) => fs.rmSync(d, { recursive: true, force: true }))
  }
}

test('undo after a failed engine keeps all 200 files and restores the edited one', () => {
  const { ws, checkpoints, file, clean } = project(200)
  try {
    const before = checkpoints.snapshotWorkspaceBeforeExternalRun(ws)
    for (const i of [1, 2, 3]) fs.rmSync(file(i))
    fs.writeFileSync(file(180), 'broken by the engine')
    fs.writeFileSync(path.join(ws, 'made-by-engine.txt'), 'new')
    checkpoints.reconcileWorkspaceAfterExternalRun('chat', 'turn', ws, before)

    assert.equal(checkpoints.getSummary('chat', 'turn')?.fileCount, 5)
    assert.deepEqual(checkpoints.undoTurn('chat', 'turn', { force: true }).notRestored, [])

    assert.equal(fs.readdirSync(ws).length, 200, 'every original file, and only those')
    assert.equal(fs.readFileSync(file(180), 'utf8'), 'original 180')
    assert.equal(fs.readFileSync(file(1), 'utf8'), 'original 1')
  } finally {
    clean()
  }
})

test('a file too big to save is never deleted, and is named', () => {
  const { ws, checkpoints, clean } = project(1)
  try {
    const big = path.join(ws, 'big.bin')
    const wiped = path.join(ws, 'big-wiped.bin')
    for (const f of [big, wiped]) fs.writeFileSync(f, Buffer.alloc(3 * 1024 * 1024, 1))
    const before = checkpoints.snapshotWorkspaceBeforeExternalRun(ws)
    fs.writeFileSync(big, 'shrunk')
    fs.rmSync(wiped)
    checkpoints.reconcileWorkspaceAfterExternalRun('chat', 'turn', ws, before)

    assert.equal(checkpoints.getSummary('chat', 'turn')?.unsavedCount, 2)
    assert.deepEqual(checkpoints.getTurnDiff('chat', 'turn')?.unsaved.sort(), ['big-wiped.bin', 'big.bin'])
    assert.deepEqual(checkpoints.undoTurn('chat', 'turn', { force: true }).notRestored.sort(), ['big-wiped.bin', 'big.bin'])
    assert.equal(fs.readFileSync(big, 'utf8'), 'shrunk')
  } finally {
    clean()
  }
})

test("Alto's own write tool names a file that was too big to save", () => {
  const { ws, checkpoints, clean } = project(0)
  try {
    const big = path.join(ws, 'big.txt')
    fs.writeFileSync(big, 'x'.repeat(3 * 1024 * 1024))
    checkpoints.captureBeforeWrite('chat', 'turn', big, ws)
    fs.writeFileSync(big, 'small')
    checkpoints.recordAfterWrite('chat', 'turn', big)
    assert.deepEqual(checkpoints.undoTurn('chat', 'turn').notRestored, ['big.txt'])
    assert.equal(fs.readFileSync(big, 'utf8'), 'small')
  } finally {
    clean()
  }
})

test('undo brings back a folder the engine replaced with a file, and the other way round', () => {
  const { ws, checkpoints, clean } = project(0)
  try {
    fs.mkdirSync(path.join(ws, 'folder'))
    fs.writeFileSync(path.join(ws, 'folder', 'inside.txt'), 'kept')
    fs.writeFileSync(path.join(ws, 'plain'), 'was a file')
    const before = checkpoints.snapshotWorkspaceBeforeExternalRun(ws)
    fs.rmSync(path.join(ws, 'folder'), { recursive: true })
    fs.writeFileSync(path.join(ws, 'folder'), 'now a file')
    fs.rmSync(path.join(ws, 'plain'))
    fs.mkdirSync(path.join(ws, 'plain'))
    checkpoints.reconcileWorkspaceAfterExternalRun('chat', 'turn', ws, before)
    const out = checkpoints.undoTurn('chat', 'turn', { force: true })
    assert.equal(fs.readFileSync(path.join(ws, 'folder', 'inside.txt'), 'utf8'), 'kept')
    // Alto does not remove folders, so this one cannot come back; it must say so and still do the rest.
    assert.deepEqual(out.notRestored, ['plain'])
  } finally {
    clean()
  }
})

test('undoing a turn recorded by an older Alto does not delete files older than that turn', () => {
  const { ws, checkpoints, store, file, clean } = project(1)
  try {
    const record = { path: file(1), relPath: 'f0001.txt', existed: false, beforeContent: '', addedLines: 0, removedLines: 0, diff: '', reverted: false }
    const dir = path.join(store, 'chat', 'checkpoints')
    fs.mkdirSync(dir, { recursive: true })
    fs.writeFileSync(path.join(dir, 'old.json'), JSON.stringify({ turnId: 'old', cwd: ws, createdAt: Date.now() + 5_000, files: [record] }))
    assert.deepEqual(checkpoints.undoTurn('chat', 'old', { force: true }).notRestored, ['f0001.txt'])
    assert.equal(fs.existsSync(file(1)), true)
  } finally {
    clean()
  }
})

test('a project of 1500 files is recorded quickly', () => {
  const { ws, checkpoints, file, clean } = project(1500)
  try {
    const startedAt = Date.now()
    const before = checkpoints.snapshotWorkspaceBeforeExternalRun(ws)
    fs.writeFileSync(file(1499), 'edited')
    checkpoints.reconcileWorkspaceAfterExternalRun('chat', 'turn', ws, before)
    const tookMs = Date.now() - startedAt
    assert.equal(checkpoints.getSummary('chat', 'turn')?.fileCount, 1)
    // The old way rewrote the whole record per file: 1200 files took 53 s.
    assert.ok(tookMs < 15_000, `took ${tookMs} ms`)
  } finally {
    clean()
  }
})

test('a failed plan step names the files it could not bring back', async () => {
  const { ws, checkpoints, store, clean } = project(0)
  try {
    const big = path.join(ws, 'big.bin')
    fs.writeFileSync(big, Buffer.alloc(3 * 1024 * 1024, 1))
    const notebookManager = new NotebookManager()
    notebookManager.initOrLoad(ws, 'project')
    notebookManager.setSteps(ws, [
      { id: 's1', title: 't', kind: 'code', grade: 4, status: 'todo', files: [], checks: [{ type: 'file_exists', path: 'x' }], attempts: [] }
    ])
    const runner = new StepRunner({
      notebookManager,
      checkpoints,
      quota: new QuotaLedger(path.join(store, 'quota.json')),
      getCards: () => [paidCard],
      executeAttempt: async ({ sessionId, turnId, cwd }) => {
        const before = checkpoints.snapshotWorkspaceBeforeExternalRun(cwd)
        fs.writeFileSync(big, 'gone')
        checkpoints.reconcileWorkspaceAfterExternalRun(sessionId, turnId, cwd, before)
        return { ok: false, error: 'engine failed' }
      },
      verify: async () => ({ passed: false, evidence: '', results: [], requiresReview: false })
    })
    assert.deepEqual((await runner.runStep({ sessionId: 'chat', cwd: ws, stepId: 's1' })).notRestored, ['big.bin'])
  } finally {
    clean()
  }
})
