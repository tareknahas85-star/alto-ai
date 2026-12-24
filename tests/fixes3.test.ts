import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import test from 'node:test'
import { makeCliFailureError } from '../src/harness/cli-providers'
import { generateDesignOptions } from '../src/harness/design-options'
import { newestFirstWithinFamily } from '../src/harness/model-order'
import { chooseOrchestrator, DEFAULT_ORCHESTRATOR_SETTINGS } from '../src/harness/orchestrator-picker'
import { QuotaLedger } from '../src/harness/quota-ledger'
import { SessionStore } from '../src/harness/session-store'

const mkTmp = (p: string): string => fs.mkdtempSync(path.join(os.tmpdir(), p))
const idea = (n: number) => ({
  name: `Idea ${n}`,
  tagline: `tag ${n}`,
  palette: ['#101010', '#7A1F5C', '#2F6B4F', '#FFFFFF'],
  headline: `بيت الزيتون ${n}`,
  subheading: 'حجوزات وفواتير',
  cta: 'احجز طاولة',
  sections: [{ title: 'الحجوزات', text: '<script>alert(1)</script>' }]
})

test('design options show what the model proposed for this request, escaped', async () => {
  const options = await generateDesignOptions({
    cwd: mkTmp('alto-d-'),
    goal: 'موقع',
    skipScreenshot: true,
    ideate: async () => '```json\n' + JSON.stringify({ options: [idea(1), idea(2), idea(3)] }) + '\n```'
  })
  assert.deepEqual(options.map((o) => o.name), ['Idea 1', 'Idea 2', 'Idea 3'])
  const html = options.map((o) => fs.readFileSync(o.htmlPath, 'utf8'))
  assert.match(html[1], /بيت الزيتون 2/)
  assert.match(html[1], /#7A1F5C/)
  assert.doesNotMatch(html.join(''), /<script/i)
  assert.equal(new Set(html.map((h) => h.match(/data-layout="(\w+)"/)?.[1])).size, 3, 'three different layouts')
})

test('a useless model reply falls back to the built-in designs', async () => {
  for (const reply of ['no json', '{"options":[]}', JSON.stringify({ options: [{ ...idea(1), palette: ['red;}body{'] }] })]) {
    const options = await generateDesignOptions({ cwd: mkTmp('alto-d-'), goal: 'x', skipScreenshot: true, ideate: async () => reply })
    assert.equal(options[0].name, 'Bold Split Hero')
  }
})

test('chat search looks inside messages, not only titles', () => {
  const store = new SessionStore(mkTmp('alto-s-'))
  const a = store.createSession({ title: 'first' })
  const b = store.createSession({ title: 'second' })
  store.append(a.id, { type: 'user/message', id: '1', text: 'long text ... FALCON-999', source: 'user' })
  store.append(b.id, { type: 'assistant/message', turnId: 't', text: 'nothing here', model: 'm', provider: 'p' })
  assert.deepEqual(store.searchSessionIds('falcon'), [a.id])
  assert.deepEqual(store.searchSessionIds('  '), [])
})

test('within one model family the newest is listed first, families keep their order', () => {
  const ids = (list: Array<{ id: string }>): string[] => list.map((m) => m.id)
  assert.deepEqual(
    ids(newestFirstWithinFamily([{ id: 'claude-opus-5-5' }, { id: 'claude-opus-5-6' }, { id: 'claude-sonnet-5-6' }, { id: 'gemini-3.1-pro' }, { id: 'gemini-3.8-pro' }])),
    ['claude-opus-5-6', 'claude-opus-5-5', 'claude-sonnet-5-6', 'gemini-3.8-pro', 'gemini-3.1-pro']
  )
})

test('CLI log noise is not shown to the user as the error', () => {
  const noise =
    '2026-12-23T20:45:30.479Z ERROR codex_models_manager::manager: failed to refresh available models: request timed out\n' +
    '2026-12-23T20:45:30.555Z ERROR codex_models_manager::manager: failed to refresh available models: request timed out\n'
  const only = makeCliFailureError('codex', 'x', noise).message
  assert.doesNotMatch(only, /2026-12-23T|codex_models_manager/)
  assert.match(only, /request timed out/)
  assert.match(makeCliFailureError('codex', 'x', `${noise}stream disconnected`).message, /^stream disconnected/)
})

test("the owner's chosen orchestrator wins over the automatic pick", () => {
  const card = (modelId: string, cost: 'account' | 'free' = 'account', accountId = 'cl') => ({
    key: `${accountId}:${modelId}`,
    accountId,
    provider: 'claude',
    modelId,
    cost,
    contextTokens: 200_000,
    input: ['text', 'image'],
    output: ['text'],
    tools: 'yes' as const,
    structured: 'yes' as const,
    firstSeenAt: new Date().toISOString(),
    scores: {},
    params: { maxTokensName: 'max_tokens' as const, temperature: true },
    confidentialOk: cost !== 'free'
  })
  const quota = new QuotaLedger(path.join(mkTmp('alto-q-'), 'q.json'))
  const cards = [card('claude-opus-9'), card('claude-sonnet-9'), card('free-x', 'free', 'or')]
  const picked = (chosen?: { providerId: string; modelId?: string }, confidential = false): string | undefined => {
    const r = chooseOrchestrator(cards, quota, { ...DEFAULT_ORCHESTRATOR_SETTINGS, confidential }, chosen)
    return r.kind === 'use' ? r.card.modelId : undefined
  }
  assert.equal(picked(), 'claude-opus-9')
  assert.equal(picked({ providerId: 'cl', modelId: 'claude-sonnet-9' }), 'claude-sonnet-9')
  assert.equal(picked({ providerId: 'or', modelId: 'free-x' }), 'free-x', 'picking a free model by hand is consent')
  assert.equal(picked({ providerId: 'or', modelId: 'free-x' }, true), 'claude-opus-9', 'never free on a confidential project')
  assert.equal(picked({ providerId: 'gone', modelId: 'x' }), 'claude-opus-9')
})
