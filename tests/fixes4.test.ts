// Real step checks, per-run approval for Codex/Gemini, and lighter models for easy steps.
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import test from 'node:test'
import { decideCliTool } from '../src/harness/cli-approval'
import { registerCoreTools } from '../src/harness/builtin-tools'
import { buildCliPrompt, buildCodexArgs, claudeEnv, codexError, mayCliWrite } from '../src/harness/cli-providers'
import { shouldOfferDesignOptions } from '../src/harness/design-options'
import { registerMediaTools } from '../src/harness/media-tools'
import { needsNativeMediaTools, switchNotice } from '../src/harness/orchestrator'
import { HarnessServer } from '../src/harness/server'
import { ToolRegistry } from '../src/harness/tools'
import type { ModelCard } from '../src/harness/model-registry'
import type { NotebookStep } from '../src/harness/notebook'
import { enforceStepGrades } from '../src/harness/orchestrator-brain'
import { pickStepExecutor } from '../src/harness/orchestrator-picker'
import { PermissionGate } from '../src/harness/permissions'
import { QuotaLedger } from '../src/harness/quota-ledger'
import { verifyStep } from '../src/harness/verifier'

const mkTmp = (p: string): string => fs.mkdtempSync(path.join(os.tmpdir(), p))
const draft = (files: string[]) => ({
  id: 's1',
  title: 'Write money logic',
  kind: 'code' as const,
  grade: 2 as const,
  files,
  checks: files.map((f) => ({ type: 'file_exists' as const, path: f }))
})

test('code steps get a syntax check, and test files get run', () => {
  const [step] = enforceStepGrades([draft(['core/money.js', 'data.json', 'tests/money.test.js', 'readme.md'])])
  const of = (type: string): string[] => step.checks.filter((c) => c.type === type).map((c) => c.path ?? c.run ?? '')
  assert.deepEqual(of('syntax_valid'), ['core/money.js', 'data.json', 'tests/money.test.js'])
  assert.deepEqual(of('command'), ['node --test "tests/money.test.js"'])
  assert.equal(step.grade, 3, 'four files still raise the grade, added checks do not lower anything')
})

test('broken code fails the step, and valid syntax alone is not proof', async () => {
  const cwd = mkTmp('alto-syn-')
  fs.writeFileSync(path.join(cwd, 'good.js'), 'export const add = (a, b) => a + b\n')
  fs.writeFileSync(path.join(cwd, 'bad.js'), 'export const add = (a, b => a + b\n')
  fs.writeFileSync(path.join(cwd, 'bad.json'), '{"a":1,}')
  const run = (file: string) =>
    verifyStep({ ...draft([file]), status: 'todo', attempts: [], checks: [{ type: 'syntax_valid', path: file }] } as NotebookStep, cwd)
  assert.equal((await run('good.js')).passed, true)
  assert.equal((await run('bad.js')).passed, false)
  assert.equal((await run('bad.json')).passed, false)
})

test('Codex and Gemini CLIs only get write access after the owner says yes', async () => {
  assert.equal(await mayCliWrite('codex', 'C:/p', undefined), false, 'no approver means read-only')
  const asked: string[] = []
  const approver = (allow: boolean) => (tool: string, input: Record<string, unknown>) =>
    decideCliTool(tool, input, 'C:/p', async (altoTool) => {
      asked.push(altoTool)
      return allow
    })
  assert.equal(await mayCliWrite('codex', 'C:/p', approver(false)), false)
  assert.equal(await mayCliWrite('gemini', 'C:/p', approver(true)), true)
  assert.deepEqual(asked, ['cli_run', 'cli_run'])
  const gate = new PermissionGate()
  for (const mode of ['smart', 'strict'] as const) {
    const need = gate.requiresApproval(mode, 's', 'cli_run', { engine: 'codex', folder: 'C:/p' })
    assert.equal(need.needed, true)
    assert.match(need.details, /codex/)
  }
})

const card = (modelId: string): ModelCard => ({
  key: `cl:${modelId}`,
  accountId: 'cl',
  provider: 'claude',
  modelId,
  cost: 'account',
  contextTokens: 200_000,
  input: ['text', 'image'],
  output: ['text'],
  tools: 'yes',
  structured: 'yes',
  firstSeenAt: new Date().toISOString(),
  scores: {},
  params: { maxTokensName: 'max_tokens', temperature: true },
  confidentialOk: true
})

test('easy steps go to a lighter paid model, hard ones to the strongest', () => {
  const quota = new QuotaLedger(path.join(mkTmp('alto-q-'), 'q.json'))
  const cards = ['claude-opus-9', 'claude-sonnet-9', 'claude-haiku-9', 'claude-haiku-8'].map(card)
  const pick = (grade: 1 | 2 | 3 | 4, excludeKeys: string[] = []): string | undefined =>
    pickStepExecutor({ grade, kind: 'code', cards, quota, excludeKeys })?.modelId
  assert.equal(pick(1), 'claude-haiku-9')
  assert.equal(pick(2), 'claude-sonnet-9')
  assert.equal(pick(3), 'claude-opus-9')
  assert.equal(pick(2, ['cl:claude-sonnet-9']), 'claude-opus-9', 'never drops below the grade')
  assert.equal(pickStepExecutor({ grade: 1, kind: 'code', cards: [card('claude-opus-9')], quota })?.modelId, 'claude-opus-9')
})

test('stopping kills a running verification command', async () => {
  const cwd = mkTmp('alto-vk-')
  const abort = new AbortController()
  const started = Date.now()
  setTimeout(() => abort.abort(), 500)
  const res = await verifyStep(
    { ...draft([]), status: 'todo', attempts: [], checks: [{ type: 'command', run: 'node -e "setInterval(()=>{},1000)"' }] } as NotebookStep,
    cwd,
    { signal: abort.signal }
  )
  assert.equal(res.passed, false)
  assert.ok(Date.now() - started < 10_000, 'did not wait for the 60s timeout')
})

test('a new UI project offers design options outside plan mode too', () => {
  const cwd = mkTmp('alto-do-')
  const offer = (text: string): boolean => shouldOfferDesignOptions(text, { mode: 'one_step', cwd })
  assert.equal(offer('ابني موقع من الصفر لمكتبة'), true)
  assert.equal(offer('build a new website for my shop from scratch'), true)
  assert.equal(offer('صلّح الزر بصفحة التواصل'), false)
  assert.equal(offer('شو أحسن طريقة أعمل موقع؟'), false)
  fs.writeFileSync(path.join(cwd, 'index.html'), '<html></html>')
  assert.equal(offer('ابني موقع من الصفر لمكتبة'), false, 'the project already has pages')
})

async function postTurn(
  plan: string,
  body: Record<string, unknown>
): Promise<Array<{ type: string; text?: string }>> {
  const ws = mkTmp('alto-n-ws-')
  const meta = mkTmp('alto-n-meta-')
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
          complete: async (req) => ({
            text: (req.messages[0]?.content ?? '').includes('{"stage":"build"') ? plan : 'done',
            toolCalls: [],
            model: 'm',
            provider: 'mock'
          })
        }
      }
    ]
  })
  try {
    const started = await server.start()
    const headers = { authorization: `Bearer ${started.token}`, 'content-type': 'application/json' }
    const res = await fetch(`${started.url}/v1/sessions`, { method: 'POST', headers, body: JSON.stringify({ title: 't', cwd: ws }) })
    const sid = ((await res.json()) as { session: { id: string } }).session.id
    await fetch(`${started.url}/v1/sessions/${sid}/turns`, { method: 'POST', headers, body: JSON.stringify({ cwd: ws, ...body }) })
    return server.sessions.readEvents(sid).events as Array<{ type: string; text?: string }>
  } finally {
    await server.stop()
    fs.rmSync(ws, { recursive: true, force: true })
    fs.rmSync(meta, { recursive: true, force: true })
  }
}

test('when planning fails the user is told, not silently switched to one turn', async () => {
  const events = await postTurn('this is not a plan', { text: 'build it', mode: 'plan_execute', permissionMode: 'auto' })
  const said = events.filter((e) => e.type === 'assistant/message').map((e) => e.text ?? '')
  assert.ok(said.some((t) => /ما زبط التخطيط/.test(t)), said.join(' | '))
})

test('the Claude engine does not read the user CLAUDE.md files', () => {
  const env = claudeEnv({ PATH: 'x' })
  assert.equal(env.CLAUDE_CODE_DISABLE_CLAUDE_MDS, '1')
  assert.equal(env.CLAUDE_CODE_DISABLE_AUTO_MEMORY, '1')
  assert.equal(env.PATH, 'x')
})

test('a CLI engine receives attached text and can open attached images', () => {
  const cwd = mkTmp('alto-cli-att-')
  const prompt = buildCliPrompt(
    [
      {
        role: 'user',
        content: 'follow the spec',
        attachments: [
          { name: 'SPEC.md', kind: 'text', mimeType: 'text/markdown', data: 'CLEANING-GAP-15' },
          { name: 'brand.png', kind: 'image', mimeType: 'image/png', data: 'data:image/png;base64,iVBORw0KGgo=' }
        ]
      }
    ],
    cwd
  )
  assert.match(prompt, /CLEANING-GAP-15/)
  assert.match(prompt, /\.alto\/attachments\/brand\.png/)
  assert.ok(fs.existsSync(path.join(cwd, '.alto', 'attachments', 'brand.png')))
})

test('only generating media moves work off the chosen model, reading an attachment does not', () => {
  for (const text of ['ابني نظام حجوزات بهوية الصورة المرفقة', 'شو رأيك بهالهوية البصرية؟', 'fix the layout in screenshot.png']) {
    assert.equal(needsNativeMediaTools(text), false, text)
  }
  for (const text of ['ولّدلي صورة لوغو للمطعم', 'generate an image of a bakery', 'generate audio for this']) {
    assert.equal(needsNativeMediaTools(text), true, text)
  }
})

test('a hand-picked model that was swapped is reported in manual mode too', () => {
  assert.match(switchNotice('manual', 'gemini-3.8-flash', undefined, 'gemini-3.5-flash-lite') ?? '', /3\.8-flash.*3\.5-flash-lite/)
  assert.match(switchNotice('auto', undefined, 'claude-opus-5-6', 'gemini-4-argon') ?? '', /claude-opus-5-6/)
  assert.equal(switchNotice('manual', 'm-1', 'other-9', 'm-1'), undefined)
  assert.equal(switchNotice('auto', 'claude-opus-5-6', undefined, 'gemini-4-argon'), undefined, 'auto made no promise')
  assert.equal(switchNotice('manual', 'sonnet', undefined, 'claude-sonnet-5-6'), undefined, 'an alias is not a swap')
})

test("Codex's own error is reported, not a log warning, and its hooks stay off", () => {
  const stdout = [
    '{"type":"item.completed","item":{"type":"error","message":"clamping hook timeout"}}',
    '{"type":"error","message":"You have hit your usage limit. Try again Jan 6th."}',
    '{"type":"turn.failed","error":{"message":"You have hit your usage limit. Try again Jan 6th."}}'
  ].join('\n')
  assert.match(codexError(stdout), /usage limit/)
  assert.equal(codexError('{"type":"turn.completed"}'), '')
  const args = buildCodexArgs({ model: 'm', strict: true, cwd: 'C:/p', outFile: 'o' })
  assert.deepEqual(args.filter((_, i) => args[i - 1] === '--disable'), ['hooks', 'apps'])
})

const toolCtx = (cwd: string) => ({ callId: 'c', cwd, sessionId: 's', spillDir: path.join(cwd, '.spill') })

test('fs_write refuses to put text into an image or document file', async () => {
  const cwd = mkTmp('alto-bin-')
  const registry = new ToolRegistry()
  registerCoreTools(registry)
  for (const file of ['logo.png', 'report.pdf', 'sheet.XLSX']) {
    const out = await registry.execute('fs_write', { path: file, content: '<svg/>' }, toolCtx(cwd))
    assert.equal(out.isError, true, file)
    assert.match(out.content, /media_generate_image|doc_write/)
    assert.equal(fs.existsSync(path.join(cwd, file)), false)
  }
  assert.equal((await registry.execute('fs_write', { path: 'logo.svg', content: '<svg/>' }, toolCtx(cwd))).isError, false)
})

test('a failed image generation says why', async () => {
  const cwd = mkTmp('alto-img-')
  const registry = new ToolRegistry()
  registerMediaTools(
    registry,
    () => [{ id: 'g', label: 'G', preset: 'gemini', baseURL: '', apiKey: 'AIzaTestKey1234567890123456', model: 'gemini-x', enabled: true }],
    {
      fetchImpl: async () =>
        new Response(JSON.stringify({ error: { message: 'Quota exceeded for image models' } }), { status: 429 })
    }
  )
  const out = await registry.execute('media_generate_image', { prompt: 'a loaf' }, toolCtx(cwd))
  assert.equal(out.isError, true)
  assert.match(out.content, /429.*Quota exceeded/)
})
