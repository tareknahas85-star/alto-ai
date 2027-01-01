import assert from 'node:assert/strict'
import fs from 'node:fs'
import http from 'node:http'
import os from 'node:os'
import path from 'node:path'
import test from 'node:test'
import { registerCoreTools } from '../src/harness/builtin-tools'
import { sortByCapability } from '../src/harness/capability-models'
import { DESKTOP_TOOL_NAMES } from '../src/harness/desktop-tools'
import { registerMediaTools } from '../src/harness/media-tools'
import { needsNativeMediaTools, requestedCapability } from '../src/harness/orchestrator'
import { PermissionGate } from '../src/harness/permissions'
import type { ConfiguredProviderProfile } from '../src/harness/providers'
import { HarnessServer } from '../src/harness/server'
import { ToolRegistry } from '../src/harness/tools'
import { registerWebTools } from '../src/harness/web-tools'

const mkTmp = (): string => fs.mkdtempSync(path.join(os.tmpdir(), 'alto-music-'))
const gemini = (id: string, costTier: 'free' | 'paid_key'): ConfiguredProviderProfile =>
  ({ id, label: id, preset: 'gemini', baseURL: '', apiKey: `key-${id}`, model: 'gemini-3.8-flash', enabled: true, costTier }) as ConfiguredProviderProfile
const free = gemini('free', 'free')
const paid = gemini('paid', 'paid_key')

interface Sent { key: string; url: string; body: Record<string, unknown> }

function musicTool(profiles: ConfiguredProviderProfile[], reply: () => Response): { sent: Sent[]; cwd: string; run: (args: Record<string, unknown>) => Promise<string> } {
  const sent: Sent[] = []
  const cwd = mkTmp()
  const tools = new ToolRegistry()
  const fetchImpl = (async (url: RequestInfo | URL, init?: RequestInit) => {
    sent.push({ key: (init?.headers as Record<string, string>)['x-goog-api-key'], url: String(url), body: JSON.parse(String(init?.body)) })
    return reply()
  }) as typeof fetch
  registerMediaTools(tools, () => profiles, { fetchImpl, isFreeApproved: () => true })
  const run = async (args: Record<string, unknown>): Promise<string> =>
    String(await tools.get('media_generate_music')!.execute(args, { cwd, sessionId: 's', turnId: 't' } as never))
  return { sent, cwd, run }
}

const song = (): Response =>
  Response.json({
    id: 'int-7',
    status: 'completed',
    steps: [{ type: 'thought' }, { type: 'model_output', content: [{ type: 'text', text: '[Verse] rain' }, { type: 'audio', mime_type: 'audio/mpeg', data: Buffer.from('MP3DATA').toString('base64') }] }]
  })

test('a song is asked from Lyria once, on the paid key, and saved as MP3', async () => {
  const { sent, cwd, run } = musicTool([free, paid], song)
  const answer = await run({ prompt: 'a calm oud song', outputPath: 'songs/oud.mp3' })
  assert.deepEqual(sent, [{ key: 'key-paid', url: 'https://generativelanguage.googleapis.com/v1beta/interactions', body: { model: 'lyria-4', input: 'a calm oud song' } }])
  assert.equal(fs.readFileSync(path.join(cwd, 'songs/oud.mp3'), 'utf8'), 'MP3DATA')
  assert.match(answer, /oud\.mp3/)
  assert.match(answer, /int-7/)
  assert.match(answer, /\[Verse\] rain/)
})

test('changing a song continues from the one before', async () => {
  const { sent, run } = musicTool([paid], song)
  await run({ prompt: 'make it faster', editOf: 'int-7' })
  assert.equal(sent[0].body.previous_interaction_id, 'int-7')
})

test('a refused song is reported once, with the reason, and never retried', async () => {
  const blocked = musicTool([paid], () => Response.json({ error: { message: 'prohibited_content' } }, { status: 400 }))
  await assert.rejects(blocked.run({ prompt: 'x' }), /prohibited_content/)
  assert.equal(blocked.sent.length, 1)
  const silent = musicTool([paid], () => Response.json({ status: 'failed', steps: [], errors: [{ message: 'too long' }] }))
  await assert.rejects(silent.run({ prompt: 'x' }), /too long/)
})

test('without a paid Gemini key nothing is sent, even when free accounts are approved', async () => {
  const { sent, run } = musicTool([free], song)
  await assert.rejects(run({ prompt: 'x' }), /مدفوع/)
  assert.equal(sent.length, 0)
})

test('a song asks first and shows its cost', () => {
  for (const mode of ['smart', 'strict'] as never[]) {
    const card = new PermissionGate().requiresApproval(mode, 's', 'media_generate_music', { prompt: 'oud' })
    assert.equal(card.needed, true)
    assert.match(card.summary, /\$0\.10/)
    assert.equal(card.details, 'oud')
  }
})

test('asking for a song is told apart from asking for a video, a voice or a music app', () => {
  const cases: Array<[string, string | undefined]> = [
    ['ولّدلي أغنية عن الشام', 'music'],
    ['اعملي موسيقى هادية للفيديو', 'music'],
    ['ألّف لحن عود حزين', 'music'],
    ['ولدلي مقطع موسيقي', 'music'],
    ['generate a song about rain', 'music'],
    ['use media_generate_music', 'music'],
    ['ولّد فيديو مع موسيقى', 'video'],
    ['حوّل هالنص لصوت', 'speech'],
    ['اعمل تطبيق موسيقى', undefined],
    ['create a music player', undefined],
    ['اعمل قائمة أغاني بالتطبيق', undefined]
  ]
  for (const [text, expected] of cases) {
    assert.equal(requestedCapability(text), expected, text)
    assert.equal(needsNativeMediaTools(text), expected !== undefined, text)
  }
})

test('Settings offers the full-song models, on paid keys only', () => {
  const mediaModels = ['lyria-4', 'lyria-3.5', 'lyria-3-clip-preview', 'lyria-realtime-exp'].map((id) => ({ id, methods: ['generateContent'] }))
  const sorted = sortByCapability([free, paid].map((profile) => ({ profile, chatModels: [], mediaModels })))
  assert.deepEqual(sorted.music.map((o) => `${o.profileId}:${o.modelId}`), ['paid:lyria-4', 'paid:lyria-3.5'])
})

test('a chat is offered every one of Alto\'s tools; none is pushed out by the limit', async () => {
  let offered: string[] = []
  const api = http.createServer((req, res) => {
    let raw = ''
    req.on('data', (d) => (raw += d))
    req.on('end', () => {
      if (req.method === 'POST') offered = ((JSON.parse(raw) as { tools?: Array<{ function: { name: string } }> }).tools ?? []).map((t) => t.function.name)
      res.writeHead(500, { 'content-type': 'application/json' }).end('{"error":{"message":"down"}}')
    })
  })
  await new Promise<void>((resolve) => api.listen(0, '127.0.0.1', resolve))
  const registry = new ToolRegistry()
  registerCoreTools(registry)
  registerWebTools(registry)
  const srv = new HarnessServer({ sessionsRoot: path.join(mkTmp(), 'sessions'), registry, includeVirtualCli: false })
  const { url, token } = await srv.start()
  const post = async (route: string, body: unknown): Promise<Record<string, unknown>> =>
    (await (await fetch(`${url}${route}`, { method: 'POST', headers: { authorization: `Bearer ${token}`, 'content-type': 'application/json' }, body: JSON.stringify(body) })).json()) as Record<string, unknown>
  try {
    const baseURL = `http://127.0.0.1:${(api.address() as { port: number }).port}/v1`
    await post('/v1/config/providers', { profiles: [{ id: 'one', label: 'one', preset: 'custom', baseURL, apiKey: 'k', model: 'gpt-5-one', enabled: true, costTier: 'paid_key' }], activeId: 'one' })
    const session = (await post('/v1/sessions', { title: 't' })) as { id?: string; session?: { id: string } }
    for (const text of ['hello', 'open the Notepad window on my desktop and click File']) {
      await post(`/v1/sessions/${session.id ?? session.session?.id}/turns`, { text, mode: 'manual', providerId: 'one', modelId: 'gpt-5-one', allowFreeOrchestrator: true })
      const all = registry.listAll().map((t) => t.name).filter((n) => offered.includes('desktop_snapshot') || !DESKTOP_TOOL_NAMES.has(n))
      assert.equal(offered.includes('desktop_snapshot'), text !== 'hello')
      assert.deepEqual(all.filter((n) => !offered.includes(n)), [], text)
    }
  } finally {
    await srv.stop()
    api.close()
  }
})
