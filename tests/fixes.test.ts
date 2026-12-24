// Regression tests for the 2.2.1 live-test findings.
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import test from 'node:test'
import { registerCoreTools } from '../src/harness/builtin-tools'
import { buildClaudeArgs, killAllCliProcesses, runCliProcess } from '../src/harness/cli-providers'
import { commitDesignChoice, generateDesignOptions } from '../src/harness/design-options'
import type { ModelCard } from '../src/harness/model-registry'
import { NotebookManager } from '../src/harness/notebook'
import { pickStepExecutor, putFirst } from '../src/harness/orchestrator-picker'
import type { LlmCompletionRequest, LlmCompletionResponse } from '../src/harness/providers'
import { QuotaLedger } from '../src/harness/quota-ledger'
import { HarnessServer } from '../src/harness/server'
import { ToolRegistry } from '../src/harness/tools'
import { parseBlocks } from '../src/renderer/src/components/MarkdownView'
import { waitForHealth } from '../src/renderer/src/lib/boot'

const mkTmp = (p: string): string => fs.mkdtempSync(path.join(os.tmpdir(), p))
const PLAN_MARK = 'Return STRICT JSON ONLY: {"stage":"build"'
const reply = (text: string): LlmCompletionResponse => ({ text, toolCalls: [], model: 'm', provider: 'mock' })
const planOf = (...files: string[]): string =>
  JSON.stringify({
    stage: 'build',
    steps: files.map((f, i) => ({
      id: `s${i + 1}`,
      title: `Write ${f}`,
      kind: 'code',
      grade: 2,
      files: [f],
      checks: [{ type: 'file_exists', path: f }]
    }))
  })

async function withPlanServer(
  complete: (req: LlmCompletionRequest, signal?: AbortSignal) => Promise<LlmCompletionResponse>,
  run: (ctx: { ws: string; post: (p: string, body?: unknown) => Promise<Response>; sid: string; server: HarnessServer }) => Promise<void>
): Promise<void> {
  const ws = mkTmp('alto-fix-ws-')
  const meta = mkTmp('alto-fix-meta-')
  const registry = new ToolRegistry()
  registerCoreTools(registry)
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
          complete
        }
      }
    ]
  })
  try {
    const started = await server.start()
    const headers = { authorization: `Bearer ${started.token}`, 'content-type': 'application/json' }
    const post = (p: string, body?: unknown): Promise<Response> =>
      fetch(`${started.url}${p}`, { method: 'POST', headers, body: JSON.stringify(body ?? {}) })
    const created = (await (await post('/v1/sessions', { title: 'fix', cwd: ws })).json()) as { session: { id: string } }
    await run({ ws, post, sid: created.session.id, server })
  } finally {
    await server.stop()
    fs.rmSync(ws, { recursive: true, force: true })
    fs.rmSync(meta, { recursive: true, force: true })
  }
}

const hangUntilAbort = (signal?: AbortSignal): Promise<never> =>
  new Promise((_, reject) => {
    const fail = (): void => reject(signal?.reason ?? new Error('aborted'))
    if (signal?.aborted) return fail()
    signal?.addEventListener('abort', fail, { once: true })
  })

test('stop during plan_execute ends the whole plan, no retry and no next step', async () => {
  let executorCalls = 0
  let started: () => void = () => {}
  const executing = new Promise<void>((r) => (started = r))
  await withPlanServer(
    async (req, signal) => {
      if ((req.messages[0]?.content ?? '').includes(PLAN_MARK)) return reply(planOf('a.txt', 'b.txt'))
      executorCalls += 1
      started()
      return hangUntilAbort(signal)
    },
    async ({ ws, post, sid }) => {
      const turn = post(`/v1/sessions/${sid}/turns`, { text: 'build', mode: 'plan_execute', permissionMode: 'auto', cwd: ws })
      await executing
      await post(`/v1/sessions/${sid}/abort`)
      const res = await turn
      assert.equal(res.status, 499)
      await new Promise((r) => setTimeout(r, 200))
      assert.equal(executorCalls, 1, 'no second attempt after stop')
      const nb = new NotebookManager().load(ws)!
      assert.equal(nb.steps[0].status, 'interrupted')
      assert.equal(nb.steps[1].status, 'todo')
    }
  )
})

test('stop while the planner is still thinking runs no step', async () => {
  let executorCalls = 0
  let planning: () => void = () => {}
  let release: () => void = () => {}
  const inPlanner = new Promise<void>((r) => (planning = r))
  const gate = new Promise<void>((r) => (release = r))
  await withPlanServer(
    async (req) => {
      if ((req.messages[0]?.content ?? '').includes(PLAN_MARK)) {
        planning()
        await gate
        return reply(planOf('a.txt'))
      }
      executorCalls += 1
      return reply('done')
    },
    async ({ ws, post, sid }) => {
      const turn = post(`/v1/sessions/${sid}/turns`, { text: 'build', mode: 'plan_execute', permissionMode: 'auto', cwd: ws })
      await inPlanner
      const stop = (await (await post(`/v1/sessions/${sid}/abort`)).json()) as { aborted: boolean }
      release()
      assert.equal(stop.aborted, true)
      assert.equal((await turn).status, 499)
      assert.equal(executorCalls, 0)
    }
  )
})

test('text and image attachments reach the planner and every step executor', async () => {
  let plannerPrompt = ''
  const executorPrompts: string[] = []
  let imagesSeen = 0
  await withPlanServer(
    async (req) => {
      if ((req.messages[0]?.content ?? '').includes(PLAN_MARK)) {
        plannerPrompt = req.messages.map((m) => m.content).join('\n')
        return reply(planOf('a.txt'))
      }
      executorPrompts.push(req.messages.map((m) => m.content).join('\n'))
      imagesSeen += req.messages.flatMap((m) => m.attachments ?? []).filter((a) => a.kind === 'image').length
      return reply('done')
    },
    async ({ ws, post, sid }) => {
      await post(`/v1/sessions/${sid}/turns`, {
        text: 'follow the spec',
        mode: 'plan_execute',
        permissionMode: 'auto',
        cwd: ws,
        attachments: [
          { name: 'SPEC.md', kind: 'text', mimeType: 'text/markdown', data: 'CLEANING-GAP-15' },
          { name: 'brand.png', kind: 'image', mimeType: 'image/png', data: 'data:image/png;base64,iVBORw0KGgo=' }
        ]
      })
      assert.match(plannerPrompt, /CLEANING-GAP-15/)
      assert.match(executorPrompts.join('\n'), /CLEANING-GAP-15/)
      assert.ok(imagesSeen > 0, 'image attached to executor request')
      const dir = path.join(ws, '.alto', 'attachments')
      assert.equal(fs.readFileSync(path.join(dir, 'SPEC.md'), 'utf8'), 'CLEANING-GAP-15')
      assert.ok(fs.statSync(path.join(dir, 'brand.png')).size > 0)
    }
  )
})

test('a step checked only for file existence is done_unverified, and the plan continues', async () => {
  let wrote = 0
  await withPlanServer(
    async (req) => {
      if ((req.messages[0]?.content ?? '').includes(PLAN_MARK)) return reply(planOf('a.txt', 'b.txt'))
      if (req.messages[req.messages.length - 1]?.role === 'tool') return reply('done')
      const file = wrote++ === 0 ? 'a.txt' : 'b.txt'
      return {
        ...reply(''),
        toolCalls: [{ id: `t${wrote}`, name: 'fs_write', arguments: JSON.stringify({ path: file, content: 'x' }) }]
      }
    },
    async ({ ws, post, sid }) => {
      const res = await post(`/v1/sessions/${sid}/turns`, { text: 'build', mode: 'plan_execute', permissionMode: 'auto', cwd: ws })
      const json = (await res.json()) as { result?: { text: string } }
      assert.deepEqual(new NotebookManager().load(ws)!.steps.map((s) => s.status), ['done_unverified', 'done_unverified'])
      assert.doesNotMatch(json.result?.text ?? '', /✅/)
    }
  )
})

const card = (modelId: string, cost: ModelCard['cost']): ModelCard => ({
  key: `x:${modelId}`,
  accountId: 'x',
  provider: cost === 'free' ? 'apinex' : 'claude',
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

test('easy steps never go to a free model unless the owner approved free', () => {
  const quota = new QuotaLedger(path.join(mkTmp('alto-fix-q-'), 'quota.json'))
  const cards = [card('free-one', 'free'), card('claude-opus-9', 'account')]
  assert.equal(pickStepExecutor({ grade: 2, kind: 'code', cards, quota })?.modelId, 'claude-opus-9')
  assert.equal(pickStepExecutor({ grade: 2, kind: 'code', cards, quota, allowFree: true })?.modelId, 'free-one')
  assert.equal(pickStepExecutor({ grade: 2, kind: 'code', cards: [cards[0]], quota }), undefined)
})

test('plan mode puts the picked orchestrator first', () => {
  const list = [{ providerId: 'g', model: 'gemini-pro' }, { providerId: 'c', model: 'opus' }]
  assert.deepEqual(putFirst(list, list[1]).map((c) => c.model), ['opus', 'gemini-pro'])
})

test('claude CLI does not inherit the user MCP servers or hooks', () => {
  const args = buildClaudeArgs({ model: 'opus', effort: 'medium', strict: false })
  assert.ok(args.includes('--strict-mcp-config'))
  assert.equal(args[args.indexOf('--setting-sources') + 1], 'project,local')
})

test('quitting kills running CLI processes', async () => {
  let pid = 0
  const run = runCliProcess({
    exe: process.execPath,
    args: ['-e', 'console.log(process.pid); setInterval(() => {}, 1000)'],
    input: '',
    cwd: os.tmpdir(),
    env: process.env,
    onLine: (l) => (pid = Number(l))
  })
  const settled = run.then(() => 'resolved', () => 'rejected')
  while (!pid) await new Promise((r) => setTimeout(r, 25))
  await killAllCliProcesses()
  assert.equal(await settled, 'rejected')
  assert.throws(() => process.kill(pid, 0))
})

test('design options do not paste the whole request and use the colours it names', async () => {
  const cwd = mkTmp('alto-fix-design-')
  const goal = 'ابني صفحة لمطعم «بيت الزيتون» بلونين #7A1F5C و #2F6B4F.\nتفاصيل طويلة SECRETDETAIL لا يجب أن تظهر'
  const options = await generateDesignOptions({ cwd, goal, skipScreenshot: true })
  const html = fs.readFileSync(options[0].htmlPath, 'utf8')
  assert.doesNotMatch(html, /SECRETDETAIL/)
  assert.match(html, /بيت الزيتون/)
  assert.match(html, /#7A1F5C/i)
  assert.ok(options[0].palette.includes('#2F6B4F'))
  commitDesignChoice({ cwd, optionIndex: 1, destination: 'local', options, notebookManager: new NotebookManager() })
})

test('boot waits for a slow engine instead of giving up after two checks', async () => {
  let calls = 0
  const ok = await waitForHealth(async () => ++calls >= 5, { delayMs: 1, attempts: 10 })
  assert.equal(ok, true)
  assert.equal(calls, 5)
})

test('a code fence indented under a list item renders as code, and numbering continues', () => {
  const blocks = parseBlocks('1. open:\n\n   ```powershell\n   start index.html\n   ```\n\n2. then')
  const code = blocks.find((b) => b.kind === 'code')
  assert.equal(code?.kind === 'code' && code.code, 'start index.html')
  const second = blocks[blocks.length - 1]
  assert.equal(second.kind === 'ol' && second.start, 2)
})

test('stop while a verification command awaits approval ends the plan and clears the card', async () => {
  const plan = JSON.stringify({
    stage: 'build',
    steps: [{ id: 's1', title: 'Write a', kind: 'code', grade: 2, files: ['a.txt'], checks: [{ type: 'command', run: 'node -e "process.exit(0)"' }] }]
  })
  await withPlanServer(
    async (req) => reply((req.messages[0]?.content ?? '').includes(PLAN_MARK) ? plan : 'done'),
    async ({ ws, post, sid, server }) => {
      const turn = post(`/v1/sessions/${sid}/turns`, { text: 'build', mode: 'plan_execute', permissionMode: 'smart', cwd: ws })
      for (let i = 0; i < 200 && server.permissions.listPending(sid).length === 0; i++) await new Promise((r) => setTimeout(r, 25))
      await post(`/v1/sessions/${sid}/abort`)
      const res = await Promise.race([turn, new Promise<null>((r) => setTimeout(() => r(null), 3000))])
      assert.equal(res?.status, 499)
      assert.equal(server.permissions.listPending(sid).length, 0)
      assert.equal(new NotebookManager().load(ws)!.steps[0].status, 'interrupted')
    }
  )
})

test('quitting waits for a kill that an abort already started (cmd wrapper -> grandchild)', async () => {
  const dir = mkTmp('alto-fix-cmd-')
  const script = path.join(dir, 'spin.js')
  fs.writeFileSync(script, 'console.log(process.pid); setInterval(() => {}, 1000)')
  // Same shape as claude.cmd on Windows: a shell wrapper whose child does the work.
  const wrapper = path.join(dir, process.platform === 'win32' ? 'spin.cmd' : 'spin.sh')
  fs.writeFileSync(
    wrapper,
    process.platform === 'win32' ? `@"${process.execPath}" "${script}"\r\n` : `#!/bin/sh\n"${process.execPath}" "${script}"\n`,
    { mode: 0o755 }
  )
  const abort = new AbortController()
  let pid = 0
  const run = runCliProcess({ exe: wrapper, args: [], input: '', cwd: dir, env: process.env, signal: abort.signal, onLine: (l) => (pid = Number(l)) })
  const settled = run.then(() => 'resolved', () => 'rejected')
  while (!pid) await new Promise((r) => setTimeout(r, 25))
  abort.abort()
  await killAllCliProcesses()
  assert.throws(() => process.kill(pid, 0), 'grandchild must be gone when killAll returns')
  assert.equal(await settled, 'rejected')
})
