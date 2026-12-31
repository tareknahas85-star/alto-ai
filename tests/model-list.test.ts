// Public scores and features: read safely, matched to the right model, used by Alto's own pick and by the list.
import assert from 'node:assert/strict'
import fs from 'node:fs'
import http from 'node:http'
import os from 'node:os'
import path from 'node:path'
import test from 'node:test'
import type { CapabilitySource } from '../src/harness/capability-models'
import { ModelFactsStore } from '../src/harness/model-facts'
import { buildModelList } from '../src/harness/model-list'
import { ModelRegistry, type ModelCard } from '../src/harness/model-registry'
import { rankPaidFallbacks } from '../src/harness/orchestrator-picker'
import type { ConfiguredProviderProfile } from '../src/harness/providers'
import { HarnessServer } from '../src/harness/server'
import { arrangeModels, type ModelListRow } from '../src/renderer/src/lib/model-list'

const mkTmp = (): string => fs.mkdtempSync(path.join(os.tmpdir(), 'alto-models-'))

const profile = (id: string, preset: string, extra: Partial<ConfiguredProviderProfile> = {}): ConfiguredProviderProfile =>
  ({ id, label: id, preset, baseURL: '', apiKey: 'k', model: 'm', enabled: true, ...extra }) as ConfiguredProviderProfile

function listed(id: string, strength: number | null, extra: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    id,
    name: `Vendor: ${id.split('/')[1]}`,
    created: 1_797_000_000,
    context_length: 1_000_000,
    architecture: { input_modalities: ['text', 'image', 'file'], output_modalities: ['text'] },
    pricing: { prompt: '0.000003', completion: '0.000015' },
    supported_parameters: ['tools'],
    benchmarks: strength === null ? null : { artificial_analysis: { intelligence_index: strength, coding_agent_index: strength - 1, agentic_index: null } },
    ...extra
  }
}

const PUBLIC_LIST = {
  data: [
    listed('anthropic/claude-opus-5.6', 65),
    listed('anthropic/claude-opus-5.6:batch', 65, { pricing: { prompt: '0.000001', completion: '0.000001' } }),
    listed('google/gemini-4-neon', 59, { architecture: { input_modalities: ['text', 'image', 'audio', 'video', 'file'], output_modalities: ['text'] } }),
    listed('google/gemini-4-carbon', 55),
    listed('google/gemini-flash-lite-9', 20),
    listed('~google/gemini-pro-latest', null, { alias_target: { slug: 'google/gemini-4-carbon' } }),
    listed('deepseek/deepseek-r1', 40),
    listed('one/twin', 10),
    listed('two/twin', 50),
    { id: 7, benchmarks: 'nonsense' },
    null
  ]
}

const answering = (payload: unknown, status = 200): typeof fetch => (async () => Response.json(payload, { status })) as typeof fetch

async function storeWith(payload: unknown, dir = mkTmp()): Promise<ModelFactsStore> {
  const store = new ModelFactsStore(path.join(dir, 'facts.json'))
  await store.refresh({ fetchImpl: answering(payload) })
  return store
}

test('a model is found under the names different providers give it', async () => {
  const store = await storeWith(PUBLIC_LIST)
  for (const name of ['claude-opus-5-6', 'claude-opus-5.6', 'anthropic/claude-opus-5.6', 'free/claude-opus-5.6', 'Claude-Opus-5.6:free']) {
    assert.equal(store.find(name)?.strength, 65, name)
  }
  const opus = store.find('claude-opus-5-6')
  assert.deepEqual(opus?.pricePerM, { input: 3, output: 15 }, 'not the batch price')
  assert.equal(opus?.coding, 64)
  assert.deepEqual(opus?.reads, ['image', 'file'])
  assert.equal(store.find('gemini-pro-latest')?.strength, 55, 'a "latest" name takes the facts of the model behind it')
})

test('no score is ever guessed', async () => {
  const store = await storeWith(PUBLIC_LIST)
  assert.equal(store.find('gemini-4-argon'), undefined)
  assert.equal(store.find('claude-opus-5'), undefined)
  assert.equal(store.find('twin'), undefined, 'two vendors share this name')
  assert.equal(store.find('two/twin')?.strength, 50)
  assert.equal(store.find('deepseek-r1:7b'), undefined, 'a small local cut is not the full model')
})

test('a failed or broken download keeps the saved facts, also after a restart', async () => {
  const dir = mkTmp()
  const store = await storeWith(PUBLIC_LIST, dir)
  const savedAt = store.updatedAt
  for (const bad of [answering({}, 500), answering({ data: [] }), answering('text'), (async () => Promise.reject(new Error('offline'))) as typeof fetch]) {
    assert.equal(await store.refresh({ fetchImpl: bad, force: true }), false)
    assert.equal(store.find('claude-opus-5-6')?.strength, 65)
  }
  const reopened = new ModelFactsStore(path.join(dir, 'facts.json'))
  assert.equal(reopened.updatedAt, savedAt)
  assert.equal(reopened.find('claude-opus-5-6')?.strength, 65)
})

test('facts are downloaded once a day, once at a time, and without any key', async () => {
  const store = new ModelFactsStore(path.join(mkTmp(), 'facts.json'))
  const requests: Array<RequestInit | undefined> = []
  const fetchImpl = (async (_url: unknown, init?: RequestInit) => {
    requests.push(init)
    return Response.json(PUBLIC_LIST)
  }) as typeof fetch
  await Promise.all([store.refresh({ fetchImpl }), store.refresh({ fetchImpl })])
  await store.refresh({ fetchImpl })
  assert.equal(requests.length, 1)
  assert.equal(new Headers(requests[0]?.headers).has('authorization'), false)
  await store.refresh({ fetchImpl, force: true })
  assert.equal(requests.length, 2)
})

test('the registry gives its cards the public scores, now and after a restart', async () => {
  const file = path.join(mkTmp(), 'models.json')
  const registry = new ModelRegistry(file)
  const gem = profile('gem', 'gemini', { costTier: 'paid_key' })
  const local = profile('local', 'ollama')
  const sync = (r: ModelRegistry): unknown =>
    r.syncFromProfiles(
      [gem, local],
      [
        { providerId: 'gem', preset: 'gemini', isCli: false, models: [{ id: 'gemini-4-neon', isFree: false }, { id: 'gemini-4-argon', isFree: false }] },
        { providerId: 'local', preset: 'ollama', isCli: false, models: [{ id: 'deepseek-r1', isFree: true }] }
      ]
    )
  sync(registry)
  await registry.refreshFacts({ fetchImpl: answering(PUBLIC_LIST) })
  assert.equal(registry.getCard('gem:gemini-4-neon')?.scores.intelligence, 59)
  assert.deepEqual(registry.getCard('gem:gemini-4-argon')?.scores, {})
  assert.deepEqual(registry.getCard('local:deepseek-r1')?.scores, {}, 'a local copy is usually a shrunken one')
  const reopened = new ModelRegistry(file)
  sync(reopened)
  assert.equal(reopened.getCard('gem:gemini-4-neon')?.scores.intelligence, 59)
})

test('Alto picks by score, and an unscored model is placed with its own class', () => {
  const card = (modelId: string, intelligence?: number, provider = 'gemini'): ModelCard =>
    ({ key: modelId, accountId: 'g', provider, modelId, cost: 'paid_key', scores: intelligence === undefined ? {} : { intelligence } }) as unknown as ModelCard
  const order = (cards: ModelCard[]): string[] => rankPaidFallbacks(cards, ['claude', 'gemini']).map((c) => c.modelId)
  const cards = [card('gemini-3.5-flash-lite', 20), card('gemini-4-argon'), card('gemini-4-carbon', 55), card('gemini-4-neon', 59), card('gemini-3.8-flash', 45)]
  const expected = ['gemini-4-neon', 'gemini-4-carbon', 'gemini-4-argon', 'gemini-3.8-flash', 'gemini-3.5-flash-lite']
  assert.deepEqual(order(cards), expected)
  assert.deepEqual(order([...cards].reverse()), expected, 'whatever the order they come in')
  assert.deepEqual(
    order([card('claude-fable-5-2', 62, 'claude'), card('claude-opus-5-5', 55, 'claude'), card('claude-opus-5-6', 61, 'claude')]),
    ['claude-opus-5-6', 'claude-opus-5-5', 'claude-fable-5-2'],
    'the newest Opus still leads, as the owner asked'
  )
})

const source = (p: ConfiguredProviderProfile, models: Array<{ id: string; isFree?: boolean; supportsTools?: boolean }>, media: string[] = []): CapabilitySource => ({
  profile: p,
  chatModels: models.map((m) => ({ isFree: false, ...m })),
  mediaModels: media.map((id) => ({ id, methods: ['generateContent'] }))
})

test('the list shows a model once with every account that has it', async () => {
  const store = await storeWith(PUBLIC_LIST)
  const rows = buildModelList(
    [
      source(profile('__cli_claude__', 'cli_claude'), [{ id: 'claude-opus-5-6' }]),
      source(profile('paid', 'gemini', { costTier: 'paid_key' }), [{ id: 'gemini-4-neon' }, { id: 'gemini-4-argon' }], ['gemini-nano-banana-3', 'gemini-embedding-2']),
      source(profile('free', 'gemini', { costTier: 'free' }), [{ id: 'gemini-4-neon', isFree: true }]),
      source(profile('local', 'ollama'), [{ id: 'qwen3:4b', isFree: true }, { id: 'mystery', isFree: true }])
    ],
    store,
    new Map([['local:qwen3:4b', { tools: true, reads: ['image'], contextTokens: 262_144 }]])
  )
  const row = (id: string): (typeof rows)[number] | undefined => rows.find((r) => r.modelId === id)
  assert.equal(rows.length, 6)
  assert.deepEqual(row('gemini-4-neon')?.accounts, [{ label: 'paid', cost: 'paid_key' }, { label: 'free', cost: 'free' }])
  assert.deepEqual(row('gemini-4-neon')?.reads, ['image', 'audio', 'video', 'file'])
  assert.equal(row('gemini-4-neon')?.name, 'gemini-4-neon')
  assert.equal(row('claude-opus-5-6')?.strength, 65)
  assert.equal(row('gemini-4-argon')?.strength, undefined)
  assert.deepEqual(row('gemini-nano-banana-3')?.makes, ['image'])
  assert.equal(row('gemini-embedding-2'), undefined, 'Alto cannot use it for anything')
  assert.deepEqual([row('qwen3:4b')?.tools, row('qwen3:4b')?.reads], ['yes', ['image']])
  assert.equal(row('mystery')?.tools, 'unknown')
})

const uiRow = (modelId: string, extra: Partial<ModelListRow> = {}): ModelListRow => ({
  modelId,
  name: modelId,
  accounts: [{ label: 'a', cost: 'paid_key' }],
  tools: 'yes',
  reads: [],
  makes: [],
  ...extra
})

test('the screen ranks scored models, keeps the rest apart, and filters by account', () => {
  const rows = [
    uiRow('b', { strength: 50, coding: 60, pricePerM: { input: 1, output: 2 } }),
    uiRow('a', { strength: 60, coding: 40, pricePerM: { input: 9, output: 9 } }),
    uiRow('tie', { strength: 50, accounts: [{ label: 'x', cost: 'free' }] }),
    uiRow('none'),
    uiRow('painter', { makes: ['image'] })
  ]
  const ids = (list: Array<{ row: ModelListRow }>): string[] => list.map((r) => r.row.modelId)
  const byStrength = arrangeModels(rows, 'strength', 'all')
  assert.deepEqual(byStrength.ranked.map((r) => [r.rank, r.row.modelId]), [[1, 'a'], [2, 'b'], [2, 'tie']])
  assert.deepEqual(byStrength.unrated.map((r) => r.modelId), ['none'])
  assert.deepEqual(byStrength.makers.map((r) => r.modelId), ['painter'])
  assert.deepEqual(ids(arrangeModels(rows, 'coding', 'all').ranked), ['b', 'a'])
  assert.deepEqual(ids(arrangeModels(rows, 'price', 'all').ranked), ['tie', 'b', 'a'], 'free first, then the cheapest')
  assert.deepEqual(ids(arrangeModels(rows, 'strength', 'free').ranked), ['tie'])
})

test('the server serves the list, and refreshes it on request', async () => {
  const dir = mkTmp()
  const ollama = http.createServer((req, res) => {
    const reply = req.url === '/api/show' ? { capabilities: ['completion', 'tools'], model_info: { 'q.context_length': 4096 } } : { data: [{ id: 'tiny:1b' }], models: [{ name: 'tiny:1b' }] }
    res.writeHead(200, { 'content-type': 'application/json' }).end(JSON.stringify(reply))
  })
  await new Promise<void>((resolve) => ollama.listen(0, '127.0.0.1', resolve))
  const baseURL = `http://127.0.0.1:${(ollama.address() as { port: number }).port}/v1`
  const realFetch = globalThis.fetch
  let downloads = 0
  globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
    if (String(input).startsWith('http://127.0.0.1')) return realFetch(input, init)
    if (String(input) === 'https://openrouter.ai/api/v1/models') downloads += 1
    return Response.json(PUBLIC_LIST)
  }) as typeof fetch
  const server = new HarnessServer({ sessionsRoot: path.join(dir, 'sessions'), includeVirtualCli: false })
  try {
    const { url, token } = await server.start()
    const call = async (route: string, body?: unknown): Promise<Record<string, any>> =>
      (await (
        await realFetch(`${url}${route}`, {
          method: body ? 'POST' : 'GET',
          headers: { authorization: `Bearer ${token}`, 'content-type': 'application/json' },
          ...(body ? { body: JSON.stringify(body) } : {})
        })
      ).json()) as Record<string, any>
    await call('/v1/config/providers', { profiles: [profile('local', 'ollama', { baseURL, apiKey: '', model: 'tiny:1b' })], activeId: 'local' })
    const first = await call('/v1/models/list')
    assert.deepEqual(first.models.map((m: ModelListRow) => [m.modelId, m.tools, m.contextTokens]), [['tiny:1b', 'yes', 4096]])
    assert.ok(first.updatedAt > 0)
    const before = downloads
    await call('/v1/models/list/refresh', {})
    assert.equal(downloads, before + 1)
  } finally {
    globalThis.fetch = realFetch
    await server.stop()
    ollama.close()
  }
})
