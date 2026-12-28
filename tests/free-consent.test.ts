// A free model sees nothing until the owner says so.
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import test from 'node:test'
import { registerMediaTools } from '../src/harness/media-tools'
import { ProviderRouter, type ConfiguredProviderProfile, type ProviderCandidate } from '../src/harness/providers'
import { HarnessServer } from '../src/harness/server'
import { ToolRegistry } from '../src/harness/tools'

const profile = (id: string, preset: string, extra: Partial<ConfiguredProviderProfile> = {}): ConfiguredProviderProfile =>
  ({ id, label: id, preset, baseURL: '', apiKey: `key-${id}`, model: 'gemini-3.8-flash', enabled: true, ...extra }) as ConfiguredProviderProfile

const claudeAccount = profile('__cli_claude__', 'cli_claude', { model: 'claude-opus-5-6', apiKey: '' })
const claudeKey = profile('claude', 'anthropic', { model: 'claude-opus-5-6', costTier: 'paid_key' })
const free = profile('free', 'gemini', { costTier: 'free' })
const paid = profile('paid', 'gemini', { costTier: 'paid_key' })

interface Turn {
  data: Record<string, any>
  /** Accounts that received a model request, in order. */
  asked: string[]
}

/** Sends one message to a server holding `profiles`, with every provider answering 500. */
async function send(
  profiles: ConfiguredProviderProfile[],
  body: Record<string, unknown>,
  choice?: { capability: string; choice: unknown },
  candidatesResolver?: () => ProviderCandidate[]
): Promise<Turn> {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'alto-free-'))
  const realFetch = globalThis.fetch
  const realEnvKey = process.env.GEMINI_API_KEY
  delete process.env.GEMINI_API_KEY
  const asked: string[] = []
  globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = input instanceof Request ? input.url : String(input)
    if (url.startsWith('http://127.0.0.1')) return realFetch(input, init)
    if (init?.method === 'POST') {
      const key = /key-(\w+)/.exec(url + JSON.stringify(Object.fromEntries(new Headers(init.headers))))?.[1]
      asked.push(key ?? url)
    }
    return Response.json({ error: { message: 'down' } }, { status: 500 })
  }) as typeof fetch
  const router = new ProviderRouter({ retryPolicy: { maxRetries: 0, initialDelayMs: 1, maxDelayMs: 1 } })
  const server = new HarnessServer({ sessionsRoot: path.join(dir, 'sessions'), includeVirtualCli: false, router, candidatesResolver })
  try {
    const { url, token } = await server.start()
    const post = async (route: string, payload: unknown): Promise<Record<string, any>> =>
      (await (
        await realFetch(`${url}${route}`, {
          method: 'POST',
          headers: { authorization: `Bearer ${token}`, 'content-type': 'application/json' },
          body: JSON.stringify(payload)
        })
      ).json()) as Record<string, any>
    await post('/v1/config/providers', { profiles, activeId: profiles[0].id })
    if (choice) await post('/v1/capabilities', choice)
    const session = await post('/v1/sessions', { title: 't' })
    const data = await post(`/v1/sessions/${session.id ?? session.session.id}/turns`, { cwd: dir, ...body })
    return { data, asked: [...new Set(asked)] }
  } finally {
    await server.stop()
    globalThis.fetch = realFetch
    if (realEnvKey !== undefined) process.env.GEMINI_API_KEY = realEnvKey
    fs.rmSync(dir, { recursive: true, force: true })
  }
}

const image = { text: 'ارسملي صورة قطة', mode: 'auto' }
const plan = { text: 'اعمل برنامج حاسبة', mode: 'plan_execute' }

test('an image request goes to paid Gemini and never to the free one', async () => {
  assert.deepEqual((await send([claudeAccount, free, paid], image)).asked, ['paid'])
})

test('an image request asks first when only free Gemini is left', async () => {
  const { data, asked } = await send([claudeAccount, free], image)
  assert.deepEqual(asked, [])
  assert.equal(data.status, 'ask_owner')
  assert.equal(data.pick.freeOption.modelId, 'gemini-3.8-flash')
})

test('an approved image request uses free Gemini', async () => {
  assert.deepEqual((await send([claudeAccount, free], { ...image, allowFreeOrchestrator: true })).asked, ['free'])
})

test('choosing a free account for images in Settings is the approval', async () => {
  const choice = { capability: 'image', choice: { profileId: 'free', modelId: 'gemini-3.1-flash-image' } }
  assert.deepEqual((await send([claudeAccount, free], image, choice)).asked, ['free'])
})

test('planning falls from Claude to paid Gemini and never to the free one', async () => {
  const { asked } = await send([claudeKey, free, paid], plan)
  assert.ok(asked.includes('claude') && asked.includes('paid'), asked.join())
  assert.ok(!asked.includes('free'), asked.join())
})

test('planning with free Gemini beside Claude never reaches it without approval', async () => {
  assert.deepEqual((await send([claudeKey, free], plan)).asked, ['claude'])
})

test('a picture is not planned on a paid model that cannot draw while free Gemini waits for approval', async () => {
  const { data, asked } = await send([claudeAccount, profile('deep', 'deepseek', { model: 'deepseek-chat' }), free], image)
  assert.equal(data.status, 'ask_owner')
  assert.deepEqual(asked, [])
})

test('a plan step that needs a picture asks before using free Gemini', async () => {
  const steps = [{ id: 's1', title: 'صورة الغلاف', kind: 'image', grade: 1, files: ['cover.png'], checks: [{ type: 'file_exists', path: 'cover.png' }] }]
  let claudeCalls = 0
  const claude: ProviderCandidate = {
    providerId: '__cli_claude__',
    model: 'claude-opus-5-6',
    adapter: {
      id: '__cli_claude__',
      name: 'Claude',
      capabilities: { nativeTools: false, streaming: false, systemRole: true, maxContextTokens: 200_000 },
      complete: async () => {
        claudeCalls += 1
        return { text: JSON.stringify({ stage: 'build', steps }), toolCalls: [], model: 'claude-opus-5-6', provider: '__cli_claude__' }
      }
    }
  }
  const { data, asked } = await send([claudeAccount, free], { text: 'ولّد لي صورة غلاف للمشروع', mode: 'plan_execute' }, undefined, () => [claude])
  assert.equal(claudeCalls, 1, 'Claude planned, and nobody ran the step')
  assert.equal(data.status, 'ask_owner')
  assert.equal(data.pick.freeOption.provider, 'free')
  assert.deepEqual(asked, [])
})

/** Runs the picture tool alone and returns the accounts whose key it used, and its answer. */
async function draw(accounts: ConfiguredProviderProfile[], approved?: string): Promise<{ used: string[]; answer: string }> {
  const cwd = fs.mkdtempSync(path.join(os.tmpdir(), 'alto-draw-'))
  const realEnvKey = process.env.GEMINI_API_KEY
  process.env.GEMINI_API_KEY = 'key-env'
  const used = new Set<string>()
  const tools = new ToolRegistry()
  registerMediaTools(tools, () => accounts, {
    fetchImpl: (async (_url: unknown, init?: RequestInit) => {
      used.add((init?.headers as Record<string, string>)['x-goog-api-key'] ?? 'other')
      return Response.json({}, { status: 500 })
    }) as typeof fetch,
    isFreeApproved: (_sessionId, accountId) => approved !== undefined && accountId === approved
  })
  try {
    const out = await tools.execute('media_generate_image', { prompt: 'cat' }, { signal: new AbortController().signal, sessionId: 's', callId: 'c', cwd, spillDir: cwd })
    return { used: [...used], answer: out.content }
  } finally {
    if (realEnvKey === undefined) delete process.env.GEMINI_API_KEY
    else process.env.GEMINI_API_KEY = realEnvKey
    fs.rmSync(cwd, { recursive: true, force: true })
  }
}

test('the picture tool itself, which Claude can call at any time, keeps to the same rule', async () => {
  assert.deepEqual((await draw([free, paid])).used, ['key-paid'])
  const refused = await draw([free])
  assert.deepEqual(refused.used, [], 'neither the free account nor the key in the environment')
  assert.match(refused.answer, /موافقتك/)
  assert.deepEqual((await draw([free], 'free')).used, ['key-free'])
})
