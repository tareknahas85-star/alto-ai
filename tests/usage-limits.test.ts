// An account that ran out is not a failed task: Alto waits for that account and carries on with another one.
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import test from 'node:test'
import { CheckpointManager } from '../src/harness/checkpoints'
import { makeCliFailureError } from '../src/harness/cli-providers'
import { HarnessError } from '../src/harness/errors'
import type { ModelCard } from '../src/harness/model-registry'
import { NotebookManager } from '../src/harness/notebook'
import { ProviderRouter, type ProviderCandidate } from '../src/harness/providers'
import { QuotaLedger } from '../src/harness/quota-ledger'
import { StepRunner } from '../src/harness/step-runner'
import { parseResetAt, usageLimitScope } from '../src/harness/usage-limits'
import { getUiStrings } from '../src/renderer/src/lib/i18n'

const CLAUDE = '__cli_claude__'
const FIVE_HOUR = "You've hit your 5-hour limit · resets 4:30pm (Asia/Damascus)"
/** 14:39 in Damascus on the day it happened. */
const NOW = Date.parse('2026-12-31T14:39:00+03:00')
const at = (iso: string): number => Date.parse(iso)
const mkTmp = (): string => fs.mkdtempSync(path.join(os.tmpdir(), 'alto-limits-'))

test('every way Claude and Codex say "out of usage" is understood', () => {
  for (const text of [
    FIVE_HOUR,
    "You've hit your limit · resets 3am (Asia/Damascus)",
    "You've hit your session limit · resets 9pm (UTC)",
    "You've hit your weekly limit · resets Jan 3, 5pm (Asia/Damascus)",
    "You've hit your monthly spend limit · /usage-credits to raise it.",
    "You're out of extra usage · resets 5pm (UTC)",
    "You're out of usage credits. Run /usage-credits to keep using it",
    'Claude AI usage limit reached',
    'You’ve hit your usage limit. To continue using Codex, try again at Jan 6th, 2027 6:33 PM.'
  ]) {
    assert.equal(usageLimitScope(text), 'account', text)
    assert.equal(makeCliFailureError('claude', CLAUDE, text).code, 'RATE_LIMIT', text)
  }
  for (const text of ["You've reached your Fable limit for this week. Switch models?", 'Fable 5.2 requires usage credits. Switch to another model to continue.']) {
    assert.equal(usageLimitScope(text), 'model', text)
    assert.equal(makeCliFailureError('claude', CLAUDE, text).code, 'RATE_LIMIT', text)
  }
  for (const text of ['context limit reached', 'Unexpected crash code 2', 'recursion limit reached', 'Subagent nesting limit reached']) {
    assert.equal(usageLimitScope(text), undefined, text)
  }
})

test('the time it comes back is read in its own time zone', () => {
  const cases: Array<[string, string | undefined]> = [
    [FIVE_HOUR, '2026-12-31T16:30:00+03:00'],
    ['resets 3am (Asia/Damascus)', '2027-01-01T03:00:00+03:00'],
    ['resets 12:15am (UTC)', '2027-01-01T00:15:00Z'],
    ['resets Jan 3, 5pm (America/New_York)', '2027-01-03T17:00:00-05:00'],
    ['resets Jan 3 at 5pm (UTC)', '2027-01-03T17:00:00Z'],
    ['resets 14:35 (Asia/Damascus)', '2026-12-31T14:40:00+03:00'],
    ['Try again in 2 hours 13 minutes', '2026-12-31T16:52:00+03:00'],
    ['resets in 45m', '2026-12-31T15:24:00+03:00'],
    ['resets 4:30pm (Not/AZone)', undefined],
    ['resets soon', undefined],
    ['resets Jan 3, 2031, 5pm (UTC)', undefined]
  ]
  for (const [text, want] of cases) assert.equal(parseResetAt(text, NOW), want && at(want), text)
  const local = new Date(2027, 0, 6, 18, 33).getTime()
  assert.equal(parseResetAt('try again at Jan 6th, 2027 6:33 PM.', NOW), local, 'without a zone it is this computer\'s time')
})

const candidate = (providerId: string, model: string, run: () => string, label = providerId): ProviderCandidate => ({
  providerId,
  providerLabel: label,
  model,
  adapter: {
    id: providerId,
    name: label,
    capabilities: { nativeTools: !providerId.startsWith('__cli_'), streaming: false, systemRole: true, maxContextTokens: 200_000 },
    complete: async () => ({ text: run(), toolCalls: [], model, provider: providerId })
  }
})
const failing = (error: () => Error) => (): string => {
  throw error()
}
const ask = { messages: [{ role: 'user' as const, content: 'hi' }] }

test('one refusal closes the whole Claude account until its reset, and the next vendor answers', async () => {
  const dir = mkTmp()
  try {
    let now = NOW
    const ledger = new QuotaLedger(path.join(dir, 'q.json'), { now: () => now })
    const router = new ProviderRouter({ quotaLedger: ledger, now: () => now })
    let claudeCalls = 0
    const claude = (model: string): ProviderCandidate =>
      candidate(CLAUDE, model, () => {
        claudeCalls += 1
        throw makeCliFailureError('claude', CLAUDE, FIVE_HOUR, now)
      })
    const list = [claude('claude-opus-5-6'), claude('claude-opus-5-5'), claude('claude-sonnet-5-6'), candidate('gem', 'gemini-4-neon', () => 'carried on')]
    assert.equal((await router.complete(list, ask)).text, 'carried on')
    assert.equal(claudeCalls, 1, 'the other Claude models share the same limit')
    now = at('2026-12-31T16:29:00+03:00')
    assert.equal(ledger.isOpen({ key: `${CLAUDE}:claude-haiku-5-5`, accountId: CLAUDE }), false)
    now = at('2026-12-31T16:31:00+03:00')
    assert.equal(ledger.isOpen({ key: `${CLAUDE}:claude-haiku-5-5`, accountId: CLAUDE }), true)
  } finally {
    fs.rmSync(dir, { recursive: true, force: true })
  }
})

test('a limit on one model leaves the rest of the account open', async () => {
  const dir = mkTmp()
  try {
    const ledger = new QuotaLedger(path.join(dir, 'q.json'))
    const router = new ProviderRouter({ quotaLedger: ledger })
    const fable = candidate(CLAUDE, 'claude-fable-5-2', failing(() => makeCliFailureError('claude', CLAUDE, 'Fable 5.2 requires usage credits. Switch to another model to continue.')))
    assert.equal((await router.complete([fable, candidate(CLAUDE, 'claude-opus-5-6', () => 'opus')], ask)).text, 'opus')
    const inTenMinutes = Date.now() + 10 * 60_000
    assert.equal(ledger.isOpen({ key: `${CLAUDE}:claude-fable-5-2`, accountId: CLAUDE }, inTenMinutes), false, 'credits do not come back in a minute')
  } finally {
    fs.rmSync(dir, { recursive: true, force: true })
  }
})

test('when everything is used up the message says who, and when each comes back', async () => {
  const dir = mkTmp()
  try {
    const now = (): number => NOW
    const router = new ProviderRouter({ quotaLedger: new QuotaLedger(path.join(dir, 'q.json'), { now }), now })
    const cap = (): Error => Object.assign(new Error('429 Your project is temporarily rate-limited to prevent exceeding its monthly spending cap.'), { status: 429 })
    let geminiCalls = 0
    const gemini = (model: string): ProviderCandidate =>
      candidate('gem', model, () => {
        geminiCalls += 1
        throw cap()
      }, 'Gemini')
    const list = [candidate(CLAUDE, 'claude-opus-5-6', failing(() => makeCliFailureError('claude', CLAUDE, FIVE_HOUR, NOW)), 'Claude'), gemini('gemini-4-neon'), gemini('gemini-4-carbon')]
    for (const round of ['first', 'again while all are still closed']) {
      await assert.rejects(router.complete(list, ask), (err: unknown) => {
        assert.ok(err instanceof HarnessError)
        assert.equal(err.code, 'RATE_LIMIT', round)
        assert.match(err.message, /Claude/, round)
        assert.match(err.message, /Gemini.*سقف الصرف/, round)
        assert.match(err.message, new RegExp(new Date(at('2026-12-31T16:30:00+03:00')).toLocaleTimeString('en-GB', { hour: '2-digit', minute: '2-digit' })), round)
        assert.doesNotMatch(err.message, /__cli_|429/, round)
        return true
      })
    }
    assert.equal(geminiCalls, 1, 'the cap is on the whole key, so its other models are not tried')
  } finally {
    fs.rmSync(dir, { recursive: true, force: true })
  }
})

const card = (key: string, provider: string, cost: ModelCard['cost'] = 'account'): ModelCard => ({
  key,
  accountId: key.split(':')[0],
  provider,
  modelId: key.split(':')[1],
  cost,
  contextTokens: 1_000_000,
  input: ['text', 'image'],
  output: ['text'],
  tools: 'yes',
  structured: 'yes',
  firstSeenAt: new Date().toISOString(),
  scores: {},
  params: { maxTokensName: 'max_tokens', temperature: true },
  confidentialOk: true
})

/** Runs one hard step with the cards of that day; `refuse` says what each Claude call throws. */
async function runHardStep(refuse: () => Error, cards: ModelCard[]): Promise<{ outcome: string; reason?: string; resetsAt?: number; used: string[]; failures: number }> {
  const ws = mkTmp()
  const meta = mkTmp()
  try {
    const notebookManager = new NotebookManager()
    notebookManager.initOrLoad(ws, 'project')
    notebookManager.setSteps(ws, [
      { id: 's1', title: 't', kind: 'code', grade: 4, status: 'todo', files: [], checks: [{ type: 'file_exists', path: 'done.txt' }], attempts: [] }
    ])
    const quota = new QuotaLedger(path.join(meta, 'q.json'))
    const router = new ProviderRouter({ quotaLedger: quota, retryPolicy: { maxRetries: 0, initialDelayMs: 1, maxDelayMs: 1 } })
    const used: string[] = []
    const runner = new StepRunner({
      notebookManager,
      checkpoints: new CheckpointManager(path.join(meta, 'sessions')),
      quota,
      getCards: () => cards,
      executeAttempt: async ({ card: c }) => {
        used.push(c.modelId)
        await router.complete([candidate(c.accountId, c.modelId, c.provider === 'claude' ? failing(refuse) : () => 'ok')], ask)
        fs.writeFileSync(path.join(ws, 'done.txt'), 'x')
        return { ok: true }
      }
    })
    const out = await runner.runStep({ sessionId: 's', cwd: ws, stepId: 's1' })
    return { outcome: out.outcome, reason: out.reason, resetsAt: out.resetsAt, used, failures: out.step.attempts.filter((a) => a.result === 'fail').length }
  } finally {
    fs.rmSync(ws, { recursive: true, force: true })
    fs.rmSync(meta, { recursive: true, force: true })
  }
}

const claudeCards = [card(`${CLAUDE}:claude-opus-5-6`, 'claude'), card(`${CLAUDE}:claude-opus-5-5`, 'claude')]
const neon = card('gem:gemini-4-neon', 'gemini', 'paid_key')

test('a plan step moves from Claude to Gemini when Claude runs out, and does not count it as a failure', async () => {
  const out = await runHardStep(() => makeCliFailureError('claude', CLAUDE, FIVE_HOUR), [...claudeCards, neon])
  assert.deepEqual(out.used, ['claude-opus-5-6', 'gemini-4-neon'])
  assert.notEqual(out.outcome, 'ask_owner')
  assert.equal(out.failures, 0)
})

test('a refused network or a broken account also hands the step over', async () => {
  for (const text of ["The network this request came from isn't allowed", 'Not logged in. Please run login.', 'Unexpected crash code 2']) {
    const out = await runHardStep(() => makeCliFailureError('claude', CLAUDE, text), [...claudeCards, neon])
    assert.equal(out.used.at(-1), 'gemini-4-neon', text)
    assert.equal(out.failures, 0, text)
  }
})

test('with nobody left the step waits and says until when', async () => {
  const out = await runHardStep(() => makeCliFailureError('claude', CLAUDE, 'You\'ve hit your 5-hour limit · resets in 90m'), claudeCards)
  assert.equal(out.outcome, 'ask_owner')
  assert.equal(out.reason, 'no_model_at_grade')
  assert.deepEqual(out.used, ['claude-opus-5-6'])
  const minutes = ((out.resetsAt ?? 0) - Date.now()) / 60_000
  assert.ok(minutes > 88 && minutes <= 90, `${minutes} minutes`)
  for (const lang of ['ar', 'en'] as const) {
    const note = getUiStrings(lang).noteStepBlocked('t', 'no_model_at_grade', '4:30')
    assert.match(note, /4:30/)
    assert.doesNotMatch(note, /no_model_at_grade/)
    assert.doesNotMatch(getUiStrings(lang).noteStepBlocked('t', 'grade_4_failed'), /grade_4_failed/)
  }
})
