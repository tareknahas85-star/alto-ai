import assert from 'node:assert/strict'
import fs from 'node:fs'
import http from 'node:http'
import os from 'node:os'
import path from 'node:path'
import test from 'node:test'
import { CapabilityDefaults, pinnedProfile, sortByCapability } from '../src/harness/capability-models'
import { registerMediaTools } from '../src/harness/media-tools'
import { needsNativeMediaTools, requestedCapability } from '../src/harness/orchestrator'
import type { ConfiguredProviderProfile } from '../src/harness/providers'
import { HarnessServer } from '../src/harness/server'
import { ToolRegistry } from '../src/harness/tools'
import { transcribeWithGoogleOrFallback } from '../src/harness/voice'

const mkTmp = (): string => fs.mkdtempSync(path.join(os.tmpdir(), 'alto-cap-'))

const profile = (id: string, preset: string, extra: Partial<ConfiguredProviderProfile> = {}): ConfiguredProviderProfile =>
  ({ id, label: id, preset, baseURL: 'https://example.test/v1', apiKey: `key-${id}`, model: 'm', enabled: true, ...extra }) as ConfiguredProviderProfile

const paid = profile('paid', 'gemini', { model: 'gemini-3.8-flash', costTier: 'paid_key' })
const free = profile('free', 'gemini', { model: 'gemini-3.8-flash', costTier: 'free' })

test('models are sorted by what Alto can really use them for', () => {
  const sorted = sortByCapability([
    {
      profile: free,
      chatModels: [{ id: 'gemini-3.8-flash', isFree: true }, { id: 'gemma-4-27b', isFree: true, supportsTools: false }],
      mediaModels: [
        { id: 'gemini-3.1-flash-image', methods: ['generateContent'] },
        { id: 'gemini-3.8-flash-tts', methods: ['generateContent'] },
        { id: 'veo-3.0-generate-001', methods: ['predictLongRunning'] },
        { id: 'gemini-embedding-001', methods: ['embedContent'] }
      ]
    },
    { profile: profile('oai', 'openai'), chatModels: [{ id: 'gpt-5.2', isFree: false }], mediaModels: [] },
    { profile: profile('ds', 'deepseek'), chatModels: [{ id: 'deepseek-chat', isFree: false }], mediaModels: [] },
    { profile: profile('__cli_claude__', 'cli_claude'), chatModels: [{ id: 'claude-opus-5-6', isFree: false }], mediaModels: [] }
  ])
  const ids = (cap: keyof typeof sorted): string[] => sorted[cap].map((o) => `${o.profileId}:${o.modelId}`)
  assert.deepEqual(ids('image'), ['free:gemini-3.1-flash-image', 'oai:gpt-image-1'])
  assert.deepEqual(ids('speech'), ['free:gemini-3.8-flash-tts', 'oai:gpt-4o-mini-tts'])
  assert.deepEqual(ids('video'), ['free:veo-3.0-generate-001'])
  assert.deepEqual(ids('audio'), ['free:gemini-3.8-flash', 'oai:whisper-1'])
  assert.deepEqual(ids('vision'), ['free:gemini-3.8-flash', 'oai:gpt-5.2'])
  assert.deepEqual(ids('documents'), ['free:gemini-3.8-flash', 'oai:gpt-5.2', 'ds:deepseek-chat'])
  assert.equal(sorted.image[0].cost, 'free')
})

test('a hand-picked default is kept on disk and "auto" removes it', () => {
  const file = path.join(mkTmp(), 'capabilities.json')
  new CapabilityDefaults(file).set('image', { profileId: 'free', modelId: 'x' })
  assert.deepEqual(new CapabilityDefaults(file).get('image'), { profileId: 'free', modelId: 'x' })
  new CapabilityDefaults(file).set('image', null)
  assert.equal(new CapabilityDefaults(file).get('image'), undefined)
})

test('a pick whose provider is gone or off fails with a clear message instead of using another key', () => {
  assert.throws(() => pinnedProfile([paid], 'image', { profileId: 'free', modelId: 'x' }), /فرز النماذج/)
  assert.throws(() => pinnedProfile([{ ...free, enabled: false }], 'image', { profileId: 'free', modelId: 'x' }), /فرز النماذج/)
  assert.equal(pinnedProfile([paid, free], 'image', { profileId: 'free', modelId: 'x' }).model, 'x')
})

test('the request text says which capability it needs', () => {
  const cases: Array<[string, string | undefined]> = [
    ['ولّدلي صورة قطة', 'image'],
    ['حوّل هالنص لصوت', 'speech'],
    ['generate a video of rain', 'video'],
    ['فرّغ الملف hello.wav نصياً', 'audio'],
    ['لخّص الفيديو demo.mp4', 'vision'],
    ['اعمل تقرير مخزون بصيغة PDF', 'documents'],
    ['صلّح دالة تصدير pdf بالمشروع', undefined]
  ]
  for (const [text, expected] of cases) {
    assert.equal(requestedCapability(text), expected, text)
    assert.equal(needsNativeMediaTools(text), expected !== undefined, text)
  }
})

test('media tools call only the chosen key and model, even when it fails', async () => {
  const cwd = mkTmp()
  fs.writeFileSync(path.join(cwd, 'a.wav'), Buffer.alloc(64))
  const calls: string[] = []
  const fetchImpl = (async (url: RequestInfo | URL, init?: RequestInit) => {
    const key = (init?.headers as Record<string, string> | undefined)?.['x-goog-api-key'] ?? '?'
    calls.push(`${key} ${String(url).split('/models/')[1] ?? String(url)}`)
    return new Response(JSON.stringify({ error: { message: 'quota' } }), { status: 429 })
  }) as typeof fetch
  const tools = new ToolRegistry()
  const picks = {
    image: { profileId: 'free', modelId: 'gemini-3.1-flash-image' },
    speech: { profileId: 'free', modelId: 'gemini-3.8-flash-tts' },
    video: { profileId: 'free', modelId: 'veo-3.0-generate-001' },
    audio: { profileId: 'free', modelId: 'gemini-3.5-flash-lite' }
  } as Record<string, { profileId: string; modelId: string }>
  registerMediaTools(tools, () => [paid, free, profile('oai', 'openai')], { fetchImpl, capabilityDefault: (c) => picks[c] })
  const run = async (name: string, args: Record<string, unknown>): Promise<string[]> => {
    calls.length = 0
    await tools.get(name)!.execute(args, { cwd, sessionId: 's', turnId: 't' } as never).catch(() => undefined)
    return [...new Set(calls)]
  }
  assert.deepEqual(await run('media_generate_image', { prompt: 'cat' }), ['key-free gemini-3.1-flash-image:generateContent'])
  assert.deepEqual(await run('media_generate_audio', { text: 'hi' }), ['key-free gemini-3.8-flash-tts:generateContent'])
  assert.deepEqual(await run('media_generate_video', { prompt: 'rain' }), ['key-free veo-3.0-generate-001:predictLongRunning'])
  assert.deepEqual(await run('media_analyze', { path: 'a.wav' }), ['key-free gemini-3.5-flash-lite:generateContent'])
})

test('the microphone uses the model chosen for hearing audio', async () => {
  const urls: string[] = []
  const fetchImpl = (async (url: RequestInfo | URL) => {
    urls.push(String(url))
    return new Response('{}', { status: 500 })
  }) as typeof fetch
  const input = { audioBase64: 'AAAA', profiles: [{ ...free, model: 'gemini-3.5-flash-lite' }], pinnedModel: 'gemini-3.5-flash-lite', fetchImpl }
  await assert.rejects(transcribeWithGoogleOrFallback(input))
  assert.equal(urls.length, 1)
  assert.match(urls[0], /gemini-3\.5-flash-lite:generateContent/)
})

test('the capabilities endpoint saves a pick and returns to auto', async () => {
  const srv = new HarnessServer({ sessionsRoot: path.join(mkTmp(), 'sessions'), includeVirtualCli: false })
  const { url, token } = await srv.start()
  const call = async (body?: unknown): Promise<{ status: number; data: { choices: Record<string, unknown> } }> => {
    const res = await fetch(`${url}/v1/capabilities`, {
      method: body ? 'POST' : 'GET',
      headers: { authorization: `Bearer ${token}`, 'content-type': 'application/json' },
      body: body ? JSON.stringify(body) : undefined
    })
    return { status: res.status, data: (await res.json()) as { choices: Record<string, unknown> } }
  }
  try {
    const choice = { profileId: 'free', modelId: 'x' }
    assert.equal((await call({ capability: 'nonsense', choice })).status, 400)
    assert.equal((await call({ capability: 'image', choice: { profileId: 'free' } })).status, 400)
    assert.deepEqual((await call({ capability: 'image', choice })).data.choices, { image: choice })
    assert.deepEqual((await call()).data.choices, { image: choice })
    assert.deepEqual((await call({ capability: 'image', choice: null })).data.choices, {})
  } finally {
    await srv.stop()
  }
})

test('a document request goes only to the model chosen for documents', async () => {
  const asked: string[] = []
  const api = http.createServer((req, res) => {
    let raw = ''
    req.on('data', (d) => (raw += d))
    req.on('end', () => {
      if (req.method === 'POST') asked.push(`${req.headers.authorization} ${(JSON.parse(raw) as { model: string }).model}`)
      res.writeHead(500, { 'content-type': 'application/json' }).end('{"error":{"message":"down"}}')
    })
  })
  await new Promise<void>((resolve) => api.listen(0, '127.0.0.1', resolve))
  const baseURL = `http://127.0.0.1:${(api.address() as { port: number }).port}/v1`
  const srv = new HarnessServer({ sessionsRoot: path.join(mkTmp(), 'sessions'), includeVirtualCli: false })
  const { url, token } = await srv.start()
  const post = async (route: string, body: unknown): Promise<Record<string, unknown>> =>
    (await (
      await fetch(`${url}${route}`, {
        method: 'POST',
        headers: { authorization: `Bearer ${token}`, 'content-type': 'application/json' },
        body: JSON.stringify(body)
      })
    ).json()) as Record<string, unknown>
  try {
    const custom = (id: string): ConfiguredProviderProfile => profile(id, 'custom', { baseURL, model: `gpt-5-${id}`, costTier: 'paid_key' })
    await post('/v1/config/providers', { profiles: [custom('one'), custom('two')], activeId: 'one' })
    await post('/v1/capabilities', { capability: 'documents', choice: { profileId: 'two', modelId: 'gpt-5-docs' } })
    const session = (await post('/v1/sessions', { title: 't' })) as { id?: string; session?: { id: string } }
    const id = session.id ?? session.session?.id
    await post(`/v1/sessions/${id}/turns`, { text: 'اعمل تقرير مخزون بصيغة PDF', mode: 'auto', allowFreeOrchestrator: true })
    assert.deepEqual([...new Set(asked)], ['Bearer key-two gpt-5-docs'])
  } finally {
    await srv.stop()
    api.close()
  }
})
