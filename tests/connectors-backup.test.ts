import assert from 'node:assert/strict'
import fs from 'node:fs'
import http from 'node:http'
import os from 'node:os'
import path from 'node:path'
import test from 'node:test'
import { AgentLoop } from '../src/harness/agent-loop'
import { startApprovalHook } from '../src/harness/cli-approval'
import { buildClaudeArgs } from '../src/harness/cli-providers'
import { ProviderRouter, type LlmCompletionRequest } from '../src/harness/providers'
import { HarnessServer } from '../src/harness/server'
import { SessionStore } from '../src/harness/session-store'
import { ToolRegistry, type ToolDefinition } from '../src/harness/tools'
import { createBackup, openBackup, restoreBackup } from '../src/main/backup'

const mkTmp = (): string => fs.mkdtempSync(path.join(os.tmpdir(), 'alto-mcpb-'))

const lookTool: ToolDefinition = {
  name: 'mcp__windows__Screenshot',
  description: 'look',
  category: 'mcp',
  parameters: { type: 'object', properties: {} },
  execute: async () => ({ content: 'seen', image: 'data:image/png;base64,QUJD' })
}

test('the Claude CLI can list and use connector tools, pictures included', async () => {
  const registry = new ToolRegistry()
  const hook = await startApprovalHook(async () => ({ allow: false }), {
    tools: [lookTool],
    run: (name, args) => registry.execute(name, args, { sessionId: 's', callId: 'c', extraTools: [lookTool] })
  })
  try {
    const config = (
      JSON.parse(fs.readFileSync(hook.mcpConfigPath!, 'utf8')) as { mcpServers: { alto: { url: string; headers: Record<string, string> } } }
    ).mcpServers.alto
    const rpc = async (body: unknown, headers = config.headers): Promise<{ status: number; text: string }> => {
      const res = await fetch(config.url, { method: 'POST', headers, body: JSON.stringify(body) })
      return { status: res.status, text: await res.text() }
    }
    assert.match((await rpc({ id: 1, method: 'initialize', params: {} })).text, /"tools":\{\}/)
    assert.equal((await rpc({ method: 'notifications/initialized' })).status, 202)
    assert.match((await rpc({ id: 2, method: 'tools/list' })).text, /mcp__windows__Screenshot/)
    const used = JSON.parse((await rpc({ id: 3, method: 'tools/call', params: { name: lookTool.name } })).text) as {
      result: { isError: boolean; content: unknown[] }
    }
    assert.equal(used.result.isError, false)
    assert.deepEqual(used.result.content[1], { type: 'image', mimeType: 'image/png', data: 'QUJD' })
    assert.match((await rpc({ id: 4, method: 'tools/call', params: { name: 'shell_exec' } })).text, /Unknown tool/)
    assert.doesNotMatch((await rpc({ id: 5, method: 'tools/list' }, { Authorization: 'Bearer nope' })).text, /Screenshot/)
  } finally {
    await hook.close()
  }
  assert.equal(fs.existsSync(hook.mcpConfigPath!), false)
  assert.ok(buildClaudeArgs({ model: 'opus', strict: false, mcpConfigPath: 'm.json' }).join(' ').includes('--mcp-config m.json --allowedTools mcp__alto'))
  assert.ok(!buildClaudeArgs({ model: 'opus', strict: false }).includes('--mcp-config'))
})

test('connector tools ask the owner before a CLI model uses them, and reach API models with their pictures', async () => {
  const dir = mkTmp()
  const sessions = new SessionStore(path.join(dir, 'sessions'))
  const loop = new AgentLoop({ sessions, tools: new ToolRegistry(), router: new ProviderRouter() })
  const session = sessions.createSession({ title: 'd', cwd: dir })
  const runWith = (complete: (req: LlmCompletionRequest) => Promise<{ text: string; look?: boolean }>, permissionMode: 'auto' | 'smart'): Promise<unknown> => {
    let step = 0
    return loop.runTurn({
      sessionId: session.id,
      userText: 'look',
      cwd: dir,
      permissionMode,
      extraTools: [lookTool],
      candidates: [
        {
          providerId: 'm',
          model: 'm1',
          adapter: {
            id: 'm',
            name: 'M',
            capabilities: { nativeTools: true, streaming: false, systemRole: true, maxContextTokens: 128_000 },
            complete: async (req) => {
              const out = await complete(req)
              step += 1
              return { text: out.text, toolCalls: out.look ? [{ id: `c${step}`, name: lookTool.name, arguments: '{}' }] : [], model: 'm1', provider: 'm' }
            }
          }
        }
      ]
    })
  }
  const pictures: number[] = []
  await runWith(async (req) => {
    pictures.push(req.messages.filter((m) => m.role === 'user' && m.attachments?.some((a) => a.kind === 'image')).length)
    return { text: pictures.length <= 3 ? '' : 'ok', look: pictures.length <= 3 }
  }, 'auto')
  assert.deepEqual(pictures, [0, 1, 2, 2], 'only the two newest pictures stay')

  let outcome = ''
  const turn = runWith(async (req) => {
    outcome = (await req.cliTools!.run(lookTool.name, {})).content
    return { text: 'ok' }
  }, 'smart')
  const gate = (loop as unknown as { permissions: { listPending: (id: string) => Array<{ approvalId: string; toolName: string }>; resolve: (id: string, d: 'deny') => boolean } }).permissions
  while (gate.listPending(session.id).length === 0) await new Promise((r) => setTimeout(r, 10))
  assert.equal(gate.listPending(session.id)[0].toolName, lookTool.name)
  gate.resolve(gate.listPending(session.id)[0].approvalId, 'deny')
  await turn
  assert.match(outcome, /did not approve/)
  fs.rmSync(dir, { recursive: true, force: true })
})

const PASSWORD = 'a long password'
const SECRETS = { providerKeys: { p1: 'sk-secret-value' }, mcpKeyHex: 'ab'.repeat(32) }

function dataDirWith(files: Record<string, string>): string {
  const dir = mkTmp()
  for (const [name, body] of Object.entries(files)) {
    fs.mkdirSync(path.dirname(path.join(dir, name)), { recursive: true })
    fs.writeFileSync(path.join(dir, name), body)
  }
  return dir
}

test('a backup brings everything back on another computer and keeps the data that was there', () => {
  const from = dataDirWith({
    'memory.json': 'ذاكرتي',
    'skills/chess/SKILL.md': 'skill',
    'sessions/s1/workspace/sea.mp4': 'video',
    'models.json': 'cache',
    'mcp-master.key': 'enc:locked-to-this-computer'
  })
  const file = createBackup(from, SECRETS, PASSWORD)
  assert.ok(!file.includes('sk-secret-value') && !file.includes('memory.json'), 'nothing is readable without the password')

  const to = dataDirWith({ 'memory.json': 'old', 'notes.json': 'old notes' })
  let sealed: unknown
  const previous = restoreBackup(to, openBackup(file, PASSWORD), (secrets) => (sealed = secrets))
  assert.equal(fs.readFileSync(path.join(to, 'memory.json'), 'utf8'), 'ذاكرتي')
  assert.equal(fs.readFileSync(path.join(to, 'sessions/s1/workspace/sea.mp4'), 'utf8'), 'video')
  assert.equal(fs.existsSync(path.join(to, 'notes.json')), false)
  assert.equal(fs.existsSync(path.join(to, 'models.json')), false)
  assert.deepEqual(sealed, SECRETS)
  assert.equal(fs.readFileSync(path.join(previous, 'notes.json'), 'utf8'), 'old notes')
})

test('a wrong password, another file or a short password is refused', () => {
  const dir = dataDirWith({ 'memory.json': 'x' })
  const file = createBackup(dir, SECRETS, PASSWORD)
  assert.throws(() => openBackup(file, 'not the password'), /كلمة السر غلط/)
  assert.throws(() => openBackup(Buffer.from('hello'), PASSWORD), /مو ملف نسخة/)
  assert.throws(() => createBackup(dir, SECRETS, 'short'), /8 أحرف/)
})

test('a restore that fails half way puts the current data back', () => {
  const file = createBackup(dataDirWith({ 'memory.json': 'new', 'notes.json': 'new' }), SECRETS, PASSWORD)
  const to = dataDirWith({ 'memory.json': 'mine' })
  assert.throws(
    () =>
      restoreBackup(to, openBackup(file, PASSWORD), () => {
        throw new Error('no keyring')
      }),
    /no keyring/
  )
  assert.deepEqual(fs.readdirSync(to), ['memory.json'])
  assert.equal(fs.readFileSync(path.join(to, 'memory.json'), 'utf8'), 'mine')
})

test('compacting keeps the newest messages, uses the summary next time, and leaves the log whole', async () => {
  const dir = mkTmp()
  const sessions = new SessionStore(path.join(dir, 'sessions'))
  const loop = new AgentLoop({ sessions, tools: new ToolRegistry(), router: new ProviderRouter(), maxContextChars: 40_000 })
  const { id } = sessions.createSession({ title: 'c', cwd: dir })
  const say = (text: string): void => {
    sessions.append(id, { type: 'user/message', id: text.slice(0, 5), text, source: 'user' })
    sessions.append(id, { type: 'assistant/message', turnId: 't', text: `reply to ${text.slice(0, 5)}`, model: 'm', provider: 'p' })
  }
  say('short')
  assert.equal(await loop.compactNow(id, async () => 'never'), false)
  say(`first ${'x'.repeat(20_000)}`)
  say(`last! ${'y'.repeat(7_000)}`)
  const before = loop.contextPercent(id)
  const eventsBefore = sessions.readEvents(id).events.length
  let summarised = ''
  assert.equal(
    await loop.compactNow(id, async (messages) => {
      summarised = messages.map((m) => m.content.slice(0, 5)).join(' ')
      return 'SUMMARY'
    }),
    true
  )
  assert.match(summarised, /first/)
  assert.doesNotMatch(summarised, /last!/)
  assert.ok(before > 65 && loop.contextPercent(id) < 30, `${before} -> ${loop.contextPercent(id)}`)
  assert.equal(sessions.readEvents(id).events.length, eventsBefore + 1)
  await assert.rejects(
    (async () => {
      say(`again ${'z'.repeat(20_000)}`)
      await loop.compactNow(id, async () => Promise.reject(new Error('model down')))
    })(),
    /model down/
  )
  assert.equal(sessions.readEvents(id).events.filter((e) => e.type === 'compaction/checkpoint').length, 1)
  fs.rmSync(dir, { recursive: true, force: true })
})

test('compacting a project chat puts one summary of its files and all its chats in the project memory', async () => {
  const dir = mkTmp()
  const project = path.join(dir, 'shop')
  fs.mkdirSync(project)
  fs.writeFileSync(path.join(project, 'README.md'), 'A shop that sells olives')
  const asked: string[] = []
  const api = http.createServer((req, res) => {
    let raw = ''
    req.on('data', (d) => (raw += d))
    req.on('end', () => {
      if (req.method === 'POST') asked.push(raw)
      if (req.method !== 'POST') return void res.end('{"data":[]}')
      const piece = { choices: [{ index: 0, delta: { role: 'assistant', content: `summary number ${asked.length}` }, finish_reason: 'stop' }] }
      res.setHeader('content-type', 'text/event-stream')
      res.end(`data: ${JSON.stringify(piece)}\n\ndata: [DONE]\n\n`)
    })
  })
  await new Promise<void>((resolve) => api.listen(0, '127.0.0.1', resolve))
  const srv = new HarnessServer({ sessionsRoot: path.join(dir, 'sessions'), includeVirtualCli: false })
  const { url, token } = await srv.start()
  const call = async (route: string, body?: unknown, method = 'POST'): Promise<{ status: number; data: Record<string, any> }> => {
    const res = await fetch(`${url}${route}`, {
      method,
      headers: { authorization: `Bearer ${token}`, 'content-type': 'application/json' },
      body: body ? JSON.stringify(body) : undefined
    })
    return { status: res.status, data: (await res.json()) as Record<string, any> }
  }
  try {
    const store = new SessionStore(path.join(dir, 'sessions'))
    const chat = (cwd: string, text: string): string => {
      const { id } = store.createSession({ title: text, cwd })
      store.append(id, { type: 'user/message', id: 'u', text, source: 'user' })
      return id
    }
    const one = chat(project, 'use green colours')
    chat(project, 'prices in euro')
    chat(path.join(dir, 'other'), 'unrelated secret plan')
    assert.equal((await call(`/v1/sessions/${one}/context`)).status, 400, 'no paid model yet')
    const baseURL = `http://127.0.0.1:${(api.address() as { port: number }).port}/v1`
    await call('/v1/config/providers', {
      profiles: [{ id: 'p', label: 'p', preset: 'custom', baseURL, apiKey: 'k', model: 'gpt-4.1', enabled: true, costTier: 'paid_key' }]
    })
    await call('/v1/models/catalog/refresh')
    asked.length = 0
    for (let i = 0; i < 2; i++) assert.equal((await call(`/v1/sessions/${one}/context`)).data.error, undefined)
    for (const part of ['sells olives', 'green colours', 'prices in euro']) assert.ok(asked[0].includes(part), part)
    assert.ok(!asked[0].includes('unrelated secret plan'))
    const memory = (await call(`/v1/memory?cwd=${encodeURIComponent(project)}`, undefined, 'GET')).data as { project: Array<{ content: string }> }
    assert.deepEqual(memory.project.map((m) => m.content), ['project-summary: summary number 2'], 'a new summary replaces the old one')
  } finally {
    await srv.stop()
    api.close()
  }
})
