import assert from 'node:assert/strict'
import test from 'node:test'
import { isBlockedWindowTitle } from '../src/harness/desktop-tools'
import type { ModelCard } from '../src/harness/model-registry'
import { rankPaidFallbacks } from '../src/harness/orchestrator-picker'

const gemini = (modelId: string): ModelCard =>
  ({ key: `g:${modelId}`, accountId: 'g', provider: 'gemini', modelId, cost: 'paid_key', scores: {} }) as unknown as ModelCard

test('without benchmark scores, pro outranks flash and flash outranks flash-lite', () => {
  const order = rankPaidFallbacks(
    ['gemini-3.5-flash-lite', 'gemini-3.8-flash', 'gemini-3.1-pro-preview', 'gemini-4-argon'].map(gemini),
    ['gemini']
  ).map((c) => c.modelId)
  assert.deepEqual(order, ['gemini-4-argon', 'gemini-3.1-pro-preview', 'gemini-3.8-flash', 'gemini-3.5-flash-lite'])
})

test('desktop tools never drive the app itself under its new name', () => {
  assert.equal(isBlockedWindowTitle('Alto'), true)
  assert.equal(isBlockedWindowTitle('alto'), true)
  assert.equal(isBlockedWindowTitle('alto-test2 - File Explorer'), false)
})
