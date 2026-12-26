import assert from 'node:assert/strict'
import fs from 'node:fs'
import http from 'node:http'
import os from 'node:os'
import path from 'node:path'
import test from 'node:test'
import { CapabilityDefaults, pinnedProfile, sortByCapability } from '../src/harness/capability-models'
import { registerMediaTools } from '../src/harness/media-tools'
import { clampVideoSeconds, generateOmniVideo } from '../src/harness/omni-video'
import { needsNativeMediaTools, requestedCapability } from '../src/harness/orchestrator'
import { PermissionGate } from '../src/harness/permissions'
import type { ConfiguredProviderProfile } from '../src/harness/providers'
import { HarnessServer } from '../src/harness/server'
import { ToolRegistry } from '../src/harness/tools'
import { getUiStrings } from '../src/renderer/src/lib/i18n'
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
        { id: 'gemini-omni-1.2-flash', methods: ['generateContent'] },
        { id: 'gemini-embedding-001', methods: ['embedContent'] }
      ]
    },
    {
      profile: paid,
      chatModels: [],
      mediaModels: ['gemini-omni-flash-preview', 'gemini-omni-1.2-flash'].map((id) => ({ id, methods: ['generateContent'] }))
    },
    { profile: profile('oai', 'openai'), chatModels: [{ id: 'gpt-5.2', isFree: false }], mediaModels: [] },
    { profile: profile('ds', 'deepseek'), chatModels: [{ id: 'deepseek-chat', isFree: false }], mediaModels: [] },
    { profile: profile('__cli_claude__', 'cli_claude'), chatModels: [{ id: 'claude-opus-5-6', isFree: false }], mediaModels: [] }
  ])
  const ids = (cap: keyof typeof sorted): string[] => sorted[cap].map((o) => `${o.profileId}:${o.modelId}`)
  assert.deepEqual(ids('image'), ['free:gemini-3.1-flash-image', 'oai:gpt-image-1'])
  assert.deepEqual(ids('speech'), ['free:gemini-3.8-flash-tts', 'oai:gpt-4o-mini-tts'])
  assert.deepEqual(ids('video'), ['paid:gemini-omni-1.2-flash'])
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
    video: { profileId: 'free', modelId: 'gemini-omni-1.2-flash' },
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
  assert.deepEqual(await run('media_generate_video', { prompt: 'rain' }), ['key-free https://generativelanguage.googleapis.com/v1beta/interactions'])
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

/** A stand-in for Google that answers the video request with `item` and serves the file on the second check. */
function fakeOmni(item: Record<string, unknown>): { calls: string[]; body: () => Record<string, unknown>; fetchImpl: typeof fetch } {
  const calls: string[] = []
  let body: Record<string, unknown> = {}
  let checks = 0
  const fetchImpl = (async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = String(input).replace('https://generativelanguage.googleapis.com/v1beta/', '')
    calls.push(`${(init?.headers as Record<string, string>)['x-goog-api-key']} ${url}`)
    if (url === 'interactions') {
      body = JSON.parse(String(init?.body)) as Record<string, unknown>
      return Response.json({ status: 'completed', steps: [{ type: 'thought' }, { type: 'model_output', content: [item] }] })
    }
    if (url.includes(':download')) return new Response('MP4DATA')
    return Response.json({ state: ++checks > 1 ? 'ACTIVE' : 'PROCESSING' })
  }) as typeof fetch
  return { calls, body: () => body, fetchImpl }
}

const omniRequest = { apiKey: 'k', model: 'gemini-omni-1.2-flash', prompt: 'rain', aspectRatio: '9:16', seconds: 5, wait: async () => {} }

test('a video is requested from Gemini Omni, waited for and downloaded', async () => {
  const google = fakeOmni({ type: 'video', uri: 'https://elsewhere.test/v1beta/files/abc-1:download?alt=media' })
  const video = await generateOmniVideo({ ...omniRequest, fetchImpl: google.fetchImpl })
  assert.equal(video.toString(), 'MP4DATA')
  assert.deepEqual(google.calls, ['k interactions', 'k files/abc-1', 'k files/abc-1', 'k files/abc-1:download?alt=media'])
  assert.deepEqual(google.body(), {
    model: 'gemini-omni-1.2-flash',
    input: 'rain',
    response_format: { type: 'video', aspect_ratio: '9:16', resolution: '720p', duration: '5s', delivery: 'uri' }
  })
})

test('a small video can come inside the answer, and an answer without one is an error', async () => {
  const inline = fakeOmni({ type: 'video', data: Buffer.from('MP4').toString('base64') })
  assert.equal((await generateOmniVideo({ ...omniRequest, fetchImpl: inline.fetchImpl })).toString(), 'MP4')
  const refused = fakeOmni({ type: 'text', text: 'not allowed' })
  await assert.rejects(generateOmniVideo({ ...omniRequest, fetchImpl: refused.fetchImpl }), /not allowed/)
  assert.equal(refused.calls.length, 1)
})

test('with no pick, the video goes to the paid key', async () => {
  const google = fakeOmni({ type: 'video', data: 'AAAA' })
  const tools = new ToolRegistry()
  registerMediaTools(tools, () => [free, paid], { fetchImpl: google.fetchImpl })
  await tools.get('media_generate_video')!.execute({ prompt: 'rain' }, { cwd: mkTmp(), sessionId: 's', turnId: 't' } as never)
  assert.deepEqual(google.calls, ['key-paid interactions'])
})

test('a video asks first and shows its cost, because it is billed per second', () => {
  const card = new PermissionGate().requiresApproval('smart', 's', 'media_generate_video', { prompt: 'rain', durationSeconds: 10 })
  assert.equal(card.needed, true)
  assert.match(card.summary, /10 .*\$0\.70/)
  assert.deepEqual([undefined, 1, 99, 'x'].map(clampVideoSeconds), [5, 3, 15, 5])
})

test('deleting a chat names the files that go with it', async () => {
  const sessionsRoot = path.join(mkTmp(), 'sessions')
  const srv = new HarnessServer({ sessionsRoot, includeVirtualCli: false })
  const { url, token } = await srv.start()
  const headers = { authorization: `Bearer ${token}`, 'content-type': 'application/json' }
  try {
    const created = (await (await fetch(`${url}/v1/sessions`, { method: 'POST', headers, body: '{}' })).json()) as { session: { id: string } }
    const list = async (): Promise<string[]> =>
      ((await (await fetch(`${url}/v1/sessions/${created.session.id}/files`, { headers })).json()) as { files: string[] }).files
    assert.deepEqual(await list(), [])
    const workspace = path.join(sessionsRoot, created.session.id, 'workspace')
    fs.mkdirSync(path.join(workspace, 'brand'), { recursive: true })
    fs.mkdirSync(path.join(workspace, 'node_modules'), { recursive: true })
    for (const file of ['sea.mp4', 'brand/logo.png', 'node_modules/x.js']) fs.writeFileSync(path.join(workspace, file), 'x')
    assert.deepEqual(await list(), ['brand/logo.png', 'sea.mp4'])
  } finally {
    await srv.stop()
  }
  const ask = getUiStrings('en').confirmDeleteSession
  assert.equal(ask([]), 'Delete this chat?')
  assert.match(ask(['a', 'b', 'c', 'd', 'e', 'f', 'g']), /\(7\)[\s\S]*• a\n[\s\S]*• e\nand 2 more/)
  assert.match(ask(null), /could not be read/)
})

test('notes survive a restart, and a damaged file is set aside instead of overwritten', async () => {
  const dir = mkTmp()
  const withServer = async (work: (call: (body?: unknown) => Promise<Response>) => Promise<void>): Promise<void> => {
    const srv = new HarnessServer({ sessionsRoot: path.join(dir, 'sessions'), includeVirtualCli: false })
    const { url, token } = await srv.start()
    const headers = { authorization: `Bearer ${token}`, 'content-type': 'application/json' }
    try {
      await work((body) => fetch(`${url}/v1/notes`, { method: body ? 'POST' : 'GET', headers, body: body ? JSON.stringify(body) : undefined }))
    } finally {
      await srv.stop()
    }
  }
  const idea = { id: '1', text: 'لعبة شطرنج' }
  await withServer(async (call) => {
    assert.deepEqual(await (await call()).json(), { notes: [] })
    assert.deepEqual(await (await call({ notes: [idea, { id: '2', text: '  ' }, null] })).json(), { notes: [idea] })
    assert.equal((await call({ notes: 'x' })).status, 400)
  })
  await withServer(async (call) => assert.deepEqual(await (await call()).json(), { notes: [idea] }))
  fs.writeFileSync(path.join(dir, 'notes.json'), '{broken')
  await withServer(async (call) => assert.deepEqual(await (await call()).json(), { notes: [] }))
  assert.ok(fs.readdirSync(dir).some((name) => name.startsWith('notes.json.corrupt-')))
})
