import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import test from 'node:test'
import { registerCoreTools } from '../src/harness/builtin-tools'
import { HarnessError } from '../src/harness/errors'
import { ProviderRouter } from '../src/harness/providers'
import { QuotaLedger } from '../src/harness/quota-ledger'
import type { ModelCard } from '../src/harness/model-registry'
import { NotebookManager } from '../src/harness/notebook'
import { rankPaidFallbacks } from '../src/harness/orchestrator-picker'
import { HarnessServer } from '../src/harness/server'
import { ToolRegistry } from '../src/harness/tools'

const mkTmp = (p: string): string => fs.mkdtempSync(path.join(os.tmpdir(), p))

test('refusing a verification command keeps the work: no undo, no retry, step is unverified', async () => {
  const ws = mkTmp('alto-deny-ws-')
  const meta = mkTmp('alto-deny-meta-')
  const registry = new ToolRegistry()
  registerCoreTools(registry)
  let writes = 0
  const plan = JSON.stringify({
    stage: 'build',
    steps: [{ id: 's1', title: 'Write a', kind: 'code', grade: 2, files: ['a.txt'], checks: [{ type: 'command', run: 'node -e "process.exit(0)"' }] }]
  })
  const server = new HarnessServer({
    sessionsRoot: path.join(meta, 'sessions'),
    port: 0,
    registry,
    includeVirtualCli: false,
    candidatesResolver: () => [
      {
        providerId: 'mock',
        model: 'm',
        adapter: {
          id: 'mock',
          name: 'Mock',
          capabilities: { nativeTools: true, streaming: false, systemRole: true, maxContextTokens: 200_000 },
          complete: async (req) => {
            const base = { toolCalls: [], model: 'm', provider: 'mock' }
            if ((req.messages[0]?.content ?? '').includes('{"stage":"build"')) return { ...base, text: plan }
            if (req.messages[req.messages.length - 1]?.role === 'tool') return { ...base, text: 'done' }
            writes += 1
            return { ...base, text: '', toolCalls: [{ id: `t${writes}`, name: 'fs_write', arguments: '{"path":"a.txt","content":"work"}' }] }
          }
        }
      }
    ]
  })
  try {
    const started = await server.start()
    const headers = { authorization: `Bearer ${started.token}`, 'content-type': 'application/json' }
    const post = (p: string, b: unknown): Promise<Response> => fetch(`${started.url}${p}`, { method: 'POST', headers, body: JSON.stringify(b) })
    const sid = ((await (await post('/v1/sessions', { title: 'd', cwd: ws })).json()) as { session: { id: string } }).session.id
    const turn = post(`/v1/sessions/${sid}/turns`, { text: 'build', mode: 'plan_execute', permissionMode: 'smart', cwd: ws })
    for (let i = 0; i < 200 && server.permissions.listPending(sid).length === 0; i++) await new Promise((r) => setTimeout(r, 25))
    server.permissions.resolve(server.permissions.listPending(sid)[0].approvalId, 'deny')
    const res = await Promise.race([turn, new Promise<null>((r) => setTimeout(() => r(null), 5000))])
    assert.equal(res?.status, 200)
    assert.equal(writes, 1, 'the step was not redone')
    assert.equal(fs.readFileSync(path.join(ws, 'a.txt'), 'utf8'), 'work', 'the work was not undone')
    assert.equal(new NotebookManager().load(ws)!.steps[0].status, 'done_unverified')
  } finally {
    await server.stop()
    fs.rmSync(ws, { recursive: true, force: true })
    fs.rmSync(meta, { recursive: true, force: true })
  }
})

test('fallbacks run strongest first, provider by provider, and never to a media or free model', () => {
  const card = (provider: string, modelId: string, cost: 'account' | 'paid_key' | 'free' = 'paid_key'): ModelCard => ({
    key: `${provider}:${modelId}`,
    accountId: provider,
    provider,
    modelId,
    cost,
    contextTokens: 200_000,
    input: ['text', 'image'],
    output: ['text'],
    tools: 'yes',
    structured: 'yes',
    firstSeenAt: new Date().toISOString(),
    scores: {},
    params: { maxTokensName: 'max_tokens', temperature: true },
    confidentialOk: cost !== 'free'
  })
  const cards = [
    card('openai', 'gpt-9'),
    card('gemini', 'gemini-3.5-flash-lite'),
    card('gemini', 'gemini-9-omni-flash'),
    card('gemini', 'gemini-3.8-flash'),
    card('gemini', 'gemini-4-argon'),
    card('claude', 'claude-opus-9', 'account'),
    card('apinex', 'free/glm', 'free')
  ]
  assert.deepEqual(
    rankPaidFallbacks(cards, ['claude', 'gemini', 'openai']).map((c) => c.modelId),
    ['claude-opus-9', 'gemini-4-argon', 'gemini-3.8-flash', 'gemini-3.5-flash-lite', 'gpt-9']
  )
})

test('a model the vendor has retired is dropped from the pick, a busy one is not', async () => {
  const quota = new QuotaLedger(path.join(mkTmp('alto-r-'), 'q.json'))
  const router = new ProviderRouter({ quotaLedger: quota, sleep: async () => {} })
  const failing = (message: string, status: number) => ({
    id: 'g',
    name: 'G',
    capabilities: { nativeTools: true, streaming: false, systemRole: true, maxContextTokens: 1000 },
    complete: async (): Promise<never> => {
      throw new HarnessError('SERVER', message, { retryable: false, status, provider: 'g' })
    }
  })
  for (const [model, message, status] of [
    ['old', '404 This model models/old is no longer available to new users.', 404],
    ['busy', '503 This model is currently experiencing high demand.', 503]
  ] as const) {
    await router
      .complete([{ providerId: 'g', model, adapter: failing(message, status) }], { messages: [{ role: 'user', content: 'x' }] })
      .catch(() => {})
  }
  const inAnHour = Date.now() + 3_600_000
  assert.equal(quota.isOpen({ key: 'g:old', accountId: 'g' }, inAnHour), false)
  assert.equal(quota.isOpen({ key: 'g:busy', accountId: 'g' }, inAnHour), true)
})
