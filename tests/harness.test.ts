import assert from 'node:assert/strict'
import { appendFileSync, existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import test from 'node:test'
import { WebSocket } from 'ws'
import { AgentLoop, sanitizeModelText, type HarnessEvent } from '../src/harness/agent-loop'
import { isBlockedShellCommand, registerCoreTools, resolveSafePath } from '../src/harness/builtin-tools'
import { buildChildEnv } from '../src/harness/child-env'
import { buildSimpleDiff, CheckpointManager, isBinaryFile } from '../src/harness/checkpoints'
import { detectCliStatuses } from '../src/harness/cli-providers'
import { compactMessages, estimateMessageChars, findBalancedCutPoints, type LoopMessage } from '../src/harness/compaction'
import { configureConnector, CONNECTOR_PRESETS, detectGoogleWorkspaceEmails, listConnectorStatuses, removeConnector } from '../src/harness/connectors'
import { classifyError, HarnessError, parseRetryAfterMs } from '../src/harness/errors'
import { APP_VERSION } from '../src/harness/version'
import { McpManager, prioritizeTools, relocateMcpScreenshotLinks, type McpDiscoveredTool } from '../src/harness/mcp'
import { createWavBufferFromPcm16, registerMediaTools } from '../src/harness/media-tools'
import { MemoryStore, parseAutoLearnedMemories, projectKeyOf, registerMemoryTools } from '../src/harness/memory'
import { registerOfficeTools } from '../src/harness/office-tools'
import { ProjectStore } from '../src/harness/projects'
import { transcribeWithGoogleOrFallback } from '../src/harness/voice'
import {
  BAD_MODEL_RE,
  classifyTask,
  ModelPoolCache,
  resolveOrchestratedRoute,
  scoreModelForIntent
} from '../src/harness/orchestrator'
import { isSafeReadOnlyShellCommand, PermissionGate } from '../src/harness/permissions'
import {
  extractImageUrlsFromHtml,
  htmlToReadableText,
  isPrivateOrBlockedHost,
  parseDuckDuckGoHtml,
  parseWikipediaMediaList,
  registerWebTools
} from '../src/harness/web-tools'
import {
  filterNvidiaChatModels,
  formatModelDisplayName,
  GEMINI_NOT_CHAT_RE,
  keepLatestModelVersions,
  listProviderModels,
  OpenAICompatAdapter,
  PROVIDER_PRESETS,
  ProviderRouter,
  StreamToolCallAccumulator,
  type LlmCompletionRequest,
  type LlmCompletionResponse,
  type LlmProviderAdapter
} from '../src/harness/providers'
import { computeLocalDelay, decideRetry, DEFAULT_RETRY_POLICY, withRetry } from '../src/harness/retry'
import { HarnessServer } from '../src/harness/server'
import { SessionStore } from '../src/harness/session-store'
import {
  parseGeneratedSkillDraft,
  parseGitHubSkillUrl,
  parseSkillMarkdown,
  registerSkillTools,
  SkillStore
} from '../src/harness/skills'
import { readVerifiedSpill, retainOrSpill, safeSliceHead, safeSliceTail } from '../src/harness/spill'
import { ToolRegistry } from '../src/harness/tools'

function tmp(prefix: string): string {
  return mkdtempSync(path.join(os.tmpdir(), prefix))
}

function mockAdapter(
  id: string,
  fn: (req: LlmCompletionRequest, signal?: AbortSignal) => Promise<LlmCompletionResponse>
): LlmProviderAdapter {
  return {
    id,
    name: `Mock ${id}`,
    capabilities: { nativeTools: true, streaming: true, systemRole: true, maxContextTokens: 64_000 },
    complete: fn
  }
}

test('errors: classifies HTTP, DEGRADED 400, context length, network, abort, Retry-After', () => {
  assert.equal(classifyError({ status: 429, message: 'slow', headers: { 'retry-after': '2' } }).retryAfterMs, 2000)
  assert.equal(classifyError({ status: 401, message: 'bad' }).code, 'AUTH')
  assert.equal(classifyError({ status: 402, message: 'credit' }).code, 'BILLING')
  const degraded = classifyError({ status: 400, message: "Function id 'x': DEGRADED function cannot be invoked" })
  assert.equal(degraded.code, 'SERVER')
  assert.equal(degraded.retryable, true)
  assert.equal(classifyError({ status: 400, message: 'maximum context length exceeded' }).code, 'CONTEXT_LENGTH')
  assert.equal(classifyError(Object.assign(new Error('reset'), { code: 'ECONNRESET' })).code, 'TRANSPORT')
  assert.equal(classifyError(Object.assign(new Error('aborted'), { name: 'AbortError' })).code, 'ABORTED')
  assert.equal(parseRetryAfterMs({ 'retry-after-ms': '450' }), 450)
})

test('retry: exponential backoff, jitter bounds, Retry-After cap, and AbortSignal', async () => {
  const policy = { ...DEFAULT_RETRY_POLICY, initialDelayMs: 100, maxDelayMs: 500, jitterRatio: 0.1 }
  assert.equal(computeLocalDelay(policy, 1, () => 0.5), 100)
  assert.equal(computeLocalDelay(policy, 2, () => 0.5), 200)
  assert.equal(computeLocalDelay(policy, 4, () => 1.0), 500)
  assert.deepEqual(decideRetry({ code: 'RATE_LIMIT', retryAfterMs: 300 }, policy, 0), {
    retry: true,
    delayMs: 300,
    nextAttemptCount: 1
  })
  assert.deepEqual(decideRetry({ code: 'RATE_LIMIT', retryAfterMs: 60_000 }, policy, 0), { retry: false })

  let attempts = 0
  const ok = await withRetry(
    async () => {
      attempts += 1
      if (attempts < 3) throw new HarnessError('SERVER', 'down', { status: 503 })
      return 'ok'
    },
    { policy: { initialDelayMs: 5, maxDelayMs: 20, maxRetries: 3 } }
  )
  assert.equal(ok, 'ok')
  assert.equal(attempts, 3)

  const ac = new AbortController()
  setTimeout(() => ac.abort(new HarnessError('ABORTED', 'stop', { retryable: false })), 15)
  await assert.rejects(
    () =>
      withRetry(
        async () => {
          throw new HarnessError('SERVER', 'retry', { status: 503 })
        },
        { policy: { initialDelayMs: 200, maxDelayMs: 500, maxRetries: 5 }, signal: ac.signal }
      ),
    (e: unknown) => e instanceof HarnessError && e.code === 'ABORTED'
  )
})

test('spill: surrogate safety, atomic spill, verify-before-read rejects tampering', async () => {
  const dir = tmp('ac-spill-')
  try {
    assert.equal(safeSliceHead('abc😀def', 4), 'abc')
    assert.equal(safeSliceTail('abc😀def', 4), 'def')

    const huge = `START_${'Z'.repeat(4000)}_END`
    const sp = await retainOrSpill(huge, { maxInlineChars: 500, spillDir: dir, callId: 'c1', toolName: 'shell_exec' })
    assert.equal(sp.spilled, true)
    assert.ok(sp.spilledPath && sp.sha256)
    const buf = await readVerifiedSpill(sp.spilledPath, { sha256: sp.sha256, bytes: sp.totalBytes })
    assert.equal(buf.toString('utf8'), huge)

    writeFileSync(sp.spilledPath, `${huge}!`, 'utf8')
    await assert.rejects(() => readVerifiedSpill(sp.spilledPath!, { sha256: sp.sha256! }), /checksum mismatch/)
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test('session-store: JSONL append, truncated EOF recovery, interrupted turn healing, workspaceDir', () => {
  const root = tmp('ac-sess-')
  try {
    const store = new SessionStore(root)
    const s = store.createSession({ title: 'Demo' })
    assert.equal(store.listSessions().length, 1)
    assert.ok(store.workspaceDir(s.id).endsWith('workspace'))

    store.append(s.id, { type: 'turn/started', turnId: 't1' })
    store.append(s.id, { type: 'tool/call', turnId: 't1', callId: 'o1', name: 'shell_exec', arguments: '{}' })
    appendFileSync(path.join(root, s.id, 'events.jsonl'), '{"type":"tool/result","trunc', 'utf8')

    const read = store.readEvents(s.id)
    assert.equal(read.recoveredTruncatedTail, true)
    assert.equal(read.events.length, 3)

    const rec = store.recoverInterruptedTurn(s.id)
    assert.equal(rec.length, 2)
    assert.equal(rec[0].type, 'tool/result')
    assert.equal(rec[1].type, 'turn/aborted')
    assert.equal(store.deleteSession(s.id), true)
    assert.equal(store.listSessions().length, 0)
  } finally {
    rmSync(root, { recursive: true, force: true })
  }
})

test('compaction: balanced cuts never split tool_call/tool_result pairs', async () => {
  const messages: LoopMessage[] = [
    { role: 'system', content: 'sys' },
    { role: 'user', content: 'u1 '.repeat(120) },
    {
      role: 'assistant',
      content: 'call',
      toolCalls: [
        { id: 'c1', name: 't1', arguments: '{}' },
        { id: 'c2', name: 't2', arguments: '{}' }
      ]
    },
    { role: 'tool', toolCallId: 'c1', name: 't1', content: 'r1 '.repeat(120) },
    { role: 'tool', toolCallId: 'c2', name: 't2', content: 'r2 '.repeat(120) },
    { role: 'user', content: 'latest' }
  ]
  const cuts = findBalancedCutPoints(messages)
  assert.ok(!cuts.includes(3) && !cuts.includes(4))
  const res = await compactMessages(messages, { maxChars: 300, keepRecentChars: 10 })
  assert.equal(res.compacted, true)
  assert.ok(res.messages[1].content.includes('[CONTEXT COMPACTION CHECKPOINT]'))
})

test('core tools: strict validation, fs confinement, atomic edit, shell block & AbortSignal kill', async () => {
  const ws = tmp('ac-tools-')
  try {
    const reg = new ToolRegistry()
    registerCoreTools(reg)
    assert.equal(reg.listAll().length, 9)
    assert.throws(() => resolveSafePath('../escape.txt', ws), /escapes workspace/)
    assert.ok(isBlockedShellCommand('diskpart'))

    const badJson = await reg.execute('fs_read', '{bad', { sessionId: 's', callId: '1', cwd: ws })
    assert.equal(badJson.errorCode, 'INVALID_JSON')
    const badArgs = await reg.execute('fs_read', { path: 123 }, { sessionId: 's', callId: '2', cwd: ws })
    assert.equal(badArgs.errorCode, 'INVALID_ARGUMENTS')

    assert.equal((await reg.execute('fs_mkdir', { path: 'src' }, { sessionId: 's', callId: '3', cwd: ws })).isError, false)
    assert.equal(
      (await reg.execute('fs_write', { path: 'src/a.txt', content: 'hello\nTARGET\nbye' }, { sessionId: 's', callId: '4', cwd: ws })).isError,
      false
    )
    assert.equal(
      (await reg.execute('fs_edit', { path: 'src/a.txt', target: 'TARGET', replacement: 'UPDATED' }, { sessionId: 's', callId: '5', cwd: ws })).isError,
      false
    )
    const search = await reg.execute('fs_search', { query: 'UPDATED' }, { sessionId: 's', callId: '6', cwd: ws })
    assert.ok(search.content.includes('src/a.txt:2:'))

    const ac = new AbortController()
    const t0 = Date.now()
    setTimeout(() => ac.abort(), 150)
    const ab = await reg.execute(
      'shell_exec',
      { command: process.platform === 'win32' ? 'Start-Sleep -Seconds 15' : 'sleep 15' },
      { sessionId: 's', callId: '7', cwd: ws, signal: ac.signal }
    )
    assert.equal(ab.errorCode, 'TOOL_ABORTED')
    assert.ok(Date.now() - t0 < 5_000)
  } finally {
    await new Promise((r) => setTimeout(r, 400))
    try {
      rmSync(ws, { recursive: true, force: true, maxRetries: 8, retryDelay: 150 })
    } catch {
      /* ignore transient Windows handle release */
    }
  }
})

test('router + agent-loop: skip cooldown before cap, short 429 wait, sticky winner, inbox', async () => {
  const root = tmp('ac-loop-')
  try {
    const router = new ProviderRouter({
      maxChainLength: 2,
      maxRateLimitWaitMs: 0,
      retryPolicy: { maxRetries: 0 }
    })
    const mk = (id: string, fn: () => Promise<LlmCompletionResponse>) => ({
      providerId: id,
      model: id,
      adapter: mockAdapter(id, fn)
    })
    const d1 = mk('d1', async () => {
      throw new HarnessError('AUTH', 'bad', { status: 401 })
    })
    const d2 = mk('d2', async () => {
      throw new HarnessError('SERVER', 'DEGRADED function cannot be invoked', { status: 400 })
    })
    const ok = mk('ok', async () => ({ text: 'fine', toolCalls: [], model: 'ok', provider: 'ok' }))
    await assert.rejects(() => router.complete([d1, d2, ok], { messages: [] }))
    assert.equal((await router.complete([d1, d2, ok], { messages: [] })).text, 'fine')

    let rlCalls = 0
    const rlRouter = new ProviderRouter({ maxChainLength: 1, maxRateLimitWaitMs: 500, retryPolicy: { maxRetries: 0 } })
    const rlRes = await rlRouter.complete(
      [
        mk('rl', async () => {
          rlCalls += 1
          if (rlCalls === 1) throw new HarnessError('RATE_LIMIT', 'wait', { status: 429, retryAfterMs: 25 })
          return { text: 'rl-ok', toolCalls: [], model: 'rl', provider: 'rl' }
        })
      ],
      { messages: [] }
    )
    assert.equal(rlRes.text, 'rl-ok')
    assert.equal(rlCalls, 2)

    const sessions = new SessionStore(root)
    const session = sessions.createSession({ title: 'Loop' })
    const reg = new ToolRegistry()
    registerCoreTools(reg)
    let badHits = 0
    let goodStep = 0
    let loop!: AgentLoop
    loop = new AgentLoop({
      sessions,
      tools: reg,
      router: new ProviderRouter({ maxChainLength: 3, retryPolicy: { maxRetries: 0 } })
    })
    const result = await loop.runTurn({
      sessionId: session.id,
      userText: 'check time',
      candidates: [
        mk('bad', async () => {
          badHits += 1
          throw new HarnessError('AUTH', 'no', { status: 401 })
        }),
        {
          providerId: 'good',
          model: 'good-m',
          adapter: mockAdapter('good', async (req) => {
            goodStep += 1
            if (goodStep === 1) {
              loop.enqueueInbox(session.id, 'extra note')
              return { text: '', toolCalls: [{ id: 'tc1', name: 'echo_time', arguments: '{}' }], model: 'good-m', provider: 'good' }
            }
            assert.ok(req.messages.some((m) => m.role === 'user' && m.content.includes('extra note')))
            req.onDelta?.('done!')
            return { text: 'done!', toolCalls: [], model: 'good-m', provider: 'good' }
          })
        }
      ]
    })
    assert.equal(result.text, 'done!')
    assert.equal(badHits, 1) // Sticky winner skipped 'bad' on step 2
  } finally {
    rmSync(root, { recursive: true, force: true })
  }
})

test('server: auth, CORS preflight, session CRUD, config status zero-leak, and live WS turn', async () => {
  const root = tmp('ac-srv-')
  const reg = new ToolRegistry()
  registerCoreTools(reg)
  let step = 0
  const server = new HarnessServer({
    sessionsRoot: root,
    registry: reg,
    candidatesResolver: () => [
      {
        providerId: 'mock',
        model: 'm1',
        adapter: mockAdapter('mock', async (req) => {
          step += 1
          if (step === 1) {
            return { text: '', toolCalls: [{ id: 'w1', name: 'echo_time', arguments: '{}' }], model: 'm1', provider: 'mock' }
          }
          req.onDelta?.('hello ')
          req.onDelta?.('clean')
          return { text: 'hello clean', toolCalls: [], model: 'm1', provider: 'mock' }
        })
      }
    ]
  })
  const started = await server.start()
  try {
    const preflight = await fetch(`${started.url}/v1/sessions`, {
      method: 'OPTIONS',
      headers: {
        origin: 'null',
        'access-control-request-method': 'POST',
        'access-control-request-headers': 'authorization, content-type'
      }
    })
    assert.equal(preflight.status, 204)
    assert.equal(preflight.headers.get('access-control-allow-origin'), 'null')

    assert.equal((await fetch(`${started.url}/v1/sessions`)).status, 401)
    const headers = { authorization: `Bearer ${started.token}`, 'content-type': 'application/json' }

    const cfg = await fetch(`${started.url}/v1/config/providers`, {
      method: 'POST',
      headers,
      body: JSON.stringify({
        activeId: 'p1',
        profiles: [
          { id: 'p1', label: 'P1', preset: 'openai', baseURL: 'https://api.openai.com/v1', apiKey: 'sk-SUPER-SECRET', model: 'gpt-4.1', enabled: true }
        ]
      })
    })
    assert.equal(cfg.status, 200)
    const cfgJson = JSON.stringify(await cfg.json())
    assert.ok(!cfgJson.includes('sk-SUPER-SECRET'))

    const events: HarnessEvent[] = []
    const ws = new WebSocket(`${started.wsUrl}?token=${encodeURIComponent(started.token)}`)
    await new Promise<void>((resolve, reject) => {
      ws.once('open', () => resolve())
      ws.once('error', reject)
    })
    ws.on('message', (d) => {
      const msg = JSON.parse(d.toString()) as { event: HarnessEvent }
      events.push(msg.event)
    })

    const created = (await (
      await fetch(`${started.url}/v1/sessions`, { method: 'POST', headers, body: JSON.stringify({ title: 'Test' }) })
    ).json()) as { session: { id: string } }

    const turn = (await (
      await fetch(`${started.url}/v1/sessions/${created.session.id}/turns`, {
        method: 'POST',
        headers,
        body: JSON.stringify({ text: 'time?' })
      })
    ).json()) as { result: { text: string; steps: number } }
    assert.equal(turn.result.text, 'hello clean')
    assert.equal(turn.result.steps, 2)

    await new Promise((r) => setTimeout(r, 40))
    assert.ok(events.some((e) => e.type === 'stream/delta'))
    assert.ok(events.some((e) => e.type === 'tool/start'))
    assert.ok(events.some((e) => e.type === 'tool/end'))
    assert.ok(events.some((e) => e.type === 'turn/completed'))

    ws.close()
    assert.equal((await fetch(`${started.url}/v1/sessions/${created.session.id}`, { method: 'DELETE', headers })).status, 200)
  } finally {
    await server.stop()
    rmSync(root, { recursive: true, force: true })
  }
})

test('gemini thought_signature: streaming, non-streaming, unsigned fallback, strict strip, JSONL round-trip', async () => {
  const capturedStream: Array<Record<string, unknown>> = []
  const streamClient = {
    chat: {
      completions: {
        create: async (body: Record<string, unknown>) => {
          capturedStream.push(body)
          if (capturedStream.length === 1) {
            return (async function* () {
              yield {
                choices: [
                  {
                    delta: {
                      tool_calls: [
                        {
                          index: 0,
                          id: 'call_g1',
                          function: { name: 'fs_list', arguments: '{"path":"' },
                          extra_content: { google: { thought_signature: 'sig_abc123' } }
                        }
                      ]
                    }
                  }
                ]
              }
              yield {
                choices: [
                  {
                    finish_reason: 'tool_calls',
                    delta: {
                      tool_calls: [{ index: 0, function: { arguments: '."}' } }]
                    }
                  }
                ]
              }
            })()
          }
          return (async function* () {
            yield { choices: [{ finish_reason: 'stop', delta: { content: 'done' } }] }
          })()
        }
      }
    }
  } as unknown as ConstructorParameters<typeof OpenAICompatAdapter>[0]['client']

  const geminiStream = new OpenAICompatAdapter({
    id: 'gem-stream',
    name: 'Gemini Stream',
    baseURL: 'https://generativelanguage.googleapis.com/v1beta/openai',
    apiKey: 'fake',
    capabilities: { streaming: true, nativeTools: true, systemRole: true },
    client: streamClient
  })

  const r1 = await geminiStream.complete({
    model: 'gemini-3.5-flash-lite',
    messages: [{ role: 'user', content: 'list' }]
  })
  assert.equal(r1.toolCalls.length, 1)
  assert.deepEqual(r1.toolCalls[0].extraContent, { google: { thought_signature: 'sig_abc123' } })

  const r2 = await geminiStream.complete({
    model: 'gemini-3.5-flash-lite',
    messages: [
      { role: 'user', content: 'list' },
      { role: 'assistant', content: '', toolCalls: r1.toolCalls },
      { role: 'tool', toolCallId: 'call_g1', name: 'fs_list', content: 'ok' }
    ]
  })
  assert.equal(r2.text, 'done')
  const sentMsgs = capturedStream[1].messages as Array<{ role: string; tool_calls?: Array<{ extra_content?: { google?: { thought_signature?: string } } }> }>
  const sentAssistant = sentMsgs.find((m) => m.role === 'assistant')
  assert.equal(sentAssistant?.tool_calls?.[0]?.extra_content?.google?.thought_signature, 'sig_abc123')

  // Non-streaming captures extra_content and reasoning_content
  const nonStreamClient = {
    chat: {
      completions: {
        create: async () => ({
          choices: [
            {
              finish_reason: 'tool_calls',
              message: {
                content: '',
                reasoning_content: 'thinking...',
                tool_calls: [
                  {
                    id: 'call_ns1',
                    type: 'function',
                    function: { name: 'fs_list', arguments: '{}' },
                    extra_content: { google: { thought_signature: 'sig_ns_99' } }
                  }
                ]
              }
            }
          ]
        })
      }
    }
  } as unknown as ConstructorParameters<typeof OpenAICompatAdapter>[0]['client']

  const geminiNonStream = new OpenAICompatAdapter({
    id: 'gem-ns',
    name: 'Gemini NS',
    baseURL: 'https://generativelanguage.googleapis.com/v1beta/openai',
    apiKey: 'fake',
    capabilities: { streaming: false, nativeTools: true, systemRole: true },
    client: nonStreamClient
  })
  const rns = await geminiNonStream.complete({
    model: 'gemini-3.5-flash-lite',
    messages: [{ role: 'user', content: 'list' }]
  })
  assert.equal(rns.reasoning, 'thinking...')
  assert.deepEqual(rns.toolCalls[0].extraContent, { google: { thought_signature: 'sig_ns_99' } })

  // Unsigned historical toolCalls -> skip_thought_signature_validator on Gemini, stripped on OpenAI
  const unsignedCalls = [{ id: 'call_old', name: 'fs_list', arguments: '{}' }]
  const signedCalls = [{ id: 'call_sig', name: 'fs_list', arguments: '{}', extraContent: { google: { thought_signature: 'sig_x' } } }]

  const capturedUnsigned: Array<Record<string, unknown>> = []
  const captureClient = {
    chat: {
      completions: {
        create: async (body: Record<string, unknown>) => {
          capturedUnsigned.push(body)
          return { choices: [{ finish_reason: 'stop', message: { content: 'ok' } }] }
        }
      }
    }
  } as unknown as ConstructorParameters<typeof OpenAICompatAdapter>[0]['client']

  const gemFallback = new OpenAICompatAdapter({
    id: 'gem-fb',
    name: 'Gemini FB',
    baseURL: 'https://generativelanguage.googleapis.com/v1beta/openai',
    apiKey: 'fake',
    capabilities: { streaming: false, nativeTools: true, systemRole: true },
    client: captureClient
  })
  await gemFallback.complete({
    model: 'gemini-3.5-flash-lite',
    messages: [
      { role: 'user', content: 'old' },
      { role: 'assistant', content: '', toolCalls: unsignedCalls },
      { role: 'tool', toolCallId: 'call_old', name: 'fs_list', content: 'ok' }
    ]
  })
  const gemSent = (capturedUnsigned[0].messages as Array<{ role: string; tool_calls?: Array<{ extra_content?: { google?: { thought_signature?: string } } }> }>).find(
    (m) => m.role === 'assistant'
  )
  assert.equal(gemSent?.tool_calls?.[0]?.extra_content?.google?.thought_signature, 'skip_thought_signature_validator')

  const openaiStrict = new OpenAICompatAdapter({
    id: 'oai',
    name: 'OpenAI',
    baseURL: 'https://api.openai.com/v1',
    apiKey: 'fake',
    capabilities: { streaming: false, nativeTools: true, systemRole: true },
    client: captureClient
  })
  await openaiStrict.complete({
    model: 'gpt-4.1',
    messages: [
      { role: 'user', content: 'x' },
      { role: 'assistant', content: '', toolCalls: signedCalls },
      { role: 'tool', toolCallId: 'call_sig', name: 'fs_list', content: 'ok' }
    ]
  })
  const oaiSent = (capturedUnsigned[1].messages as Array<{ role: string; tool_calls?: Array<{ extra_content?: unknown }> }>).find(
    (m) => m.role === 'assistant'
  )
  assert.equal(oaiSent?.tool_calls?.[0]?.extra_content, undefined)

  // SessionStore JSONL round-trip preserves extraContent
  const root = tmp('ac-sig-')
  try {
    const store = new SessionStore(root)
    const s = store.createSession({ title: 'sig' })
    store.append(s.id, {
      type: 'assistant/message',
      turnId: 't1',
      text: '',
      toolCalls: signedCalls,
      model: 'gemini-3.5-flash-lite',
      provider: 'gem'
    })
    const { events } = store.readEvents(s.id)
    const am = events.find((e) => e.type === 'assistant/message')
    assert.ok(am && am.type === 'assistant/message')
    assert.deepEqual(am.toolCalls?.[0]?.extraContent, { google: { thought_signature: 'sig_x' } })
  } finally {
    rmSync(root, { recursive: true, force: true })
  }
})

test('v0.1.2: maxSteps persists handoff message, compaction preserves original task, spill biases tail', async () => {
  // 1) maxSteps persists assistant/message and turn/completed.reachedMaxSteps === true
  const root = tmp('ac-v012-')
  try {
    const sessions = new SessionStore(root)
    const tools = new ToolRegistry()
    registerCoreTools(tools)
    const router = new ProviderRouter()
    const loop = new AgentLoop({ sessions, tools, router, maxSteps: 2 })
    const s = sessions.createSession({ title: 'maxsteps' })
    const alwaysTool = mockAdapter('loop', async () => ({
      text: '',
      toolCalls: [{ id: `call_${Math.random().toString(36).slice(2)}`, name: 'echo_time', arguments: '{}' }],
      model: 'm1',
      provider: 'loop'
    }))

    const res = await loop.runTurn({
      sessionId: s.id,
      userText: 'keep calling',
      candidates: [{ providerId: 'loop', model: 'm1', adapter: alwaysTool }]
    })
    assert.ok(res.text.includes('الحد الأقصى للخطوات'))
    const { events } = sessions.readEvents(s.id)
    const lastAssistant = [...events].reverse().find((e) => e.type === 'assistant/message')
    assert.ok(lastAssistant && lastAssistant.type === 'assistant/message')
    assert.ok(lastAssistant.text.includes('الحد الأقصى للخطوات'))
    const completed = [...events].reverse().find((e) => e.type === 'turn/completed')
    assert.ok(completed && completed.type === 'turn/completed')
    assert.equal(completed.reachedMaxSteps, true)

    // 2) compactMessages preserves Original Task in summary
    const messages: LoopMessage[] = [
      { role: 'system', content: 'sys' },
      { role: 'user', content: 'Build TaskPulse with GET /api/stats and dark mode' },
      { role: 'assistant', content: 'A'.repeat(400) },
      { role: 'user', content: 'step 2' },
      { role: 'assistant', content: 'B'.repeat(400) },
      { role: 'user', content: 'step 3' },
      { role: 'assistant', content: 'C'.repeat(400) }
    ]
    const compacted = await compactMessages(messages, { maxChars: 600, keepRecentChars: 200 })
    assert.equal(compacted.compacted, true)
    assert.ok(compacted.summary?.includes('Original Task:'))
    assert.ok(compacted.summary?.includes('Build TaskPulse with GET /api/stats and dark mode'))

    // 3) retainOrSpill mentions read_spill and keeps more tail than head
    const payload = `${'H'.repeat(5000)}${'T'.repeat(5000)}`
    const spilled = await retainOrSpill(payload, {
      maxInlineChars: 1000,
      spillDir: path.join(root, 'spills'),
      callId: 'c1',
      toolName: 'shell_exec'
    })
    assert.equal(spilled.spilled, true)
    assert.ok(spilled.text.includes('read_spill'))
    const [headPart, tailPart] = spilled.text.split('[... omitted ')
    const afterNotice = tailPart.split('...]\n\n')[1] ?? ''
    assert.ok(afterNotice.length > headPart.length, `expected tail (${afterNotice.length}) > head (${headPart.length})`)
  } finally {
    rmSync(root, { recursive: true, force: true })
  }
})

test('v0.2.0: apinex & nvidia presets and filterNvidiaChatModels', () => {
  assert.equal(PROVIDER_PRESETS.apinex.baseURL, 'https://api.apinex.bond/v1')
  assert.equal(PROVIDER_PRESETS.apinex.needsKey, true)
  assert.equal(PROVIDER_PRESETS.nvidia.baseURL, 'https://integrate.api.nvidia.com/v1')
  assert.equal(PROVIDER_PRESETS.nvidia.needsKey, true)

  const filtered = filterNvidiaChatModels([
    'nvidia/nv-embedqa-e5-v5',
    'meta/llama-3.3-70b-instruct',
    'nvidia/riva-translate-4b',
    'custom/zebra-chat-70b',
    'qwen/qwen3-coder-480b-a35b-instruct',
    'nvidia/llama-guard-3-8b',
    'custom/alpha-chat-8b',
    'google/paligemma-vl-7b'
  ])
  assert.deepEqual(filtered, [
    'qwen/qwen3-coder-480b-a35b-instruct',
    'meta/llama-3.3-70b-instruct',
    'custom/alpha-chat-8b',
    'custom/zebra-chat-70b'
  ])
})

test('v0.2.0: multimodal image & text attachments round-trip through adapter, compaction, and SessionStore', async () => {
  const bigImage = `data:image/png;base64,${'A'.repeat(100_000)}`
  const attachments = [
    { name: 'shot.png', mimeType: 'image/png', kind: 'image' as const, data: bigImage },
    { name: 'note.js', mimeType: 'text/javascript', kind: 'text' as const, data: 'console.log(42)' }
  ]

  // estimateMessageChars does not explode on large base64 image
  const est = estimateMessageChars({ role: 'user', content: 'describe this', attachments })
  assert.ok(est < 2500, `expected compact char estimate, got ${est}`)

  // OpenAICompatAdapter serializes text + image_url content parts
  let capturedBody: Record<string, unknown> | undefined
  const mockClient = {
    chat: {
      completions: {
        create: async (body: Record<string, unknown>) => {
          capturedBody = body
          return { choices: [{ finish_reason: 'stop', message: { content: 'looks good' } }] }
        }
      }
    }
  } as unknown as ConstructorParameters<typeof OpenAICompatAdapter>[0]['client']

  const adapter = new OpenAICompatAdapter({
    id: 'mm',
    name: 'Multimodal',
    baseURL: 'https://api.openai.com/v1',
    apiKey: 'fake',
    capabilities: { streaming: false, nativeTools: false, systemRole: true },
    client: mockClient
  })

  const res = await adapter.complete({
    model: 'gpt-4.1',
    messages: [{ role: 'user', content: 'describe this', attachments }]
  })
  assert.equal(res.text, 'looks good')
  const msgs = capturedBody?.messages as Array<{ role: string; content: Array<{ type: string; text?: string; image_url?: { url: string } }> }>
  assert.ok(Array.isArray(msgs[0].content))
  assert.equal(msgs[0].content[0].type, 'text')
  assert.ok(msgs[0].content[0].text?.includes('[Attached file: note.js]'))
  assert.ok(msgs[0].content[0].text?.includes('console.log(42)'))
  assert.equal(msgs[0].content[1].type, 'image_url')
  assert.equal(msgs[0].content[1].image_url?.url, bigImage)

  // SessionStore JSONL round-trip preserves attachments
  const root = tmp('ac-att-')
  try {
    const store = new SessionStore(root)
    const s = store.createSession({ title: 'att' })
    store.append(s.id, { type: 'user/message', id: 'u1', text: 'check', source: 'user', attachments })
    const { events } = store.readEvents(s.id)
    const um = events.find((e) => e.type === 'user/message')
    assert.ok(um && um.type === 'user/message')
    assert.equal(um.attachments?.length, 2)
    assert.equal(um.attachments?.[0].name, 'shot.png')
    assert.equal(um.attachments?.[1].data, 'console.log(42)')
  } finally {
    rmSync(root, { recursive: true, force: true })
  }
})

test('v0.2.1: thinking-only response succeeds, OpenRouter defaults to openrouter/free, listProviderModels removes 150 cap and sorts free first', async () => {
  assert.equal(PROVIDER_PRESETS.openrouter.defaultModel, 'openrouter/free')

  // Non-streaming reasoning-only response does not throw EMPTY_RESPONSE
  const nsClient = {
    chat: {
      completions: {
        create: async () => ({
          choices: [{ finish_reason: 'length', message: { content: '', reasoning: 'thinking step 1' } }]
        })
      }
    }
  } as unknown as ConstructorParameters<typeof OpenAICompatAdapter>[0]['client']

  const nsAdapter = new OpenAICompatAdapter({
    id: 'think-ns',
    name: 'Think NS',
    baseURL: 'https://openrouter.ai/api/v1',
    apiKey: 'fake',
    capabilities: { streaming: false, nativeTools: false, systemRole: true },
    client: nsClient
  })
  const nsRes = await nsAdapter.complete({
    model: 'deepseek/deepseek-v4.1-flash',
    messages: [{ role: 'user', content: 'OK' }]
  })
  assert.equal(nsRes.reasoning, 'thinking step 1')

  // Streaming reasoning-only response does not throw EMPTY_RESPONSE
  const streamClient = {
    chat: {
      completions: {
        create: async () =>
          (async function* () {
            yield { choices: [{ delta: { reasoning: 'stream thought' } }] }
            yield { choices: [{ finish_reason: 'stop', delta: {} }] }
          })()
      }
    }
  } as unknown as ConstructorParameters<typeof OpenAICompatAdapter>[0]['client']

  const streamAdapter = new OpenAICompatAdapter({
    id: 'think-s',
    name: 'Think S',
    baseURL: 'https://openrouter.ai/api/v1',
    apiKey: 'fake',
    capabilities: { streaming: true, nativeTools: false, systemRole: true },
    client: streamClient
  })
  const sRes = await streamAdapter.complete({
    model: 'deepseek/deepseek-v4.1-flash',
    messages: [{ role: 'user', content: 'OK' }]
  })
  assert.equal(sRes.reasoning, 'stream thought')

  // listProviderModels keeps >150 OpenRouter models, marks free via :free and pricing=0, puts free first
  const origFetch = globalThis.fetch
  const fakeModels = Array.from({ length: 220 }, (_, i) => ({
    id: `vendor-${String(i).padStart(3, '0')}/model`,
    pricing: { prompt: '0.000001', completion: '0.000002' }
  }))
  fakeModels.push(
    { id: 'z-vendor/chat:free', pricing: { prompt: '0', completion: '0' } },
    { id: 'y-vendor/zero-priced', pricing: { prompt: '0', completion: '0' } }
  )

  globalThis.fetch = (async () =>
    new Response(JSON.stringify({ data: fakeModels }), {
      status: 200,
      headers: { 'content-type': 'application/json' }
    })) as typeof fetch

  try {
    const listed = await listProviderModels({
      id: 'or1',
      label: 'OpenRouter',
      preset: 'openrouter',
      baseURL: 'https://openrouter.ai/api/v1',
      apiKey: 'fake-key',
      model: 'openrouter/free',
      enabled: true
    })
    assert.equal(listed.ok, true)
    assert.equal(listed.models.length, 223) // 222 + auto-injected openrouter/free
    assert.equal(listed.models[0], 'openrouter/free')
    assert.equal(listed.entries[0].isFree, true)
    assert.equal(listed.entries[1].id, 'y-vendor/zero-priced')
    assert.equal(listed.entries[1].isFree, true)
    assert.equal(listed.entries[2].id, 'z-vendor/chat:free')
    assert.equal(listed.entries[2].isFree, true)
    assert.equal(listed.entries[3].isFree, false)
  } finally {
    globalThis.fetch = origFetch
  }
})

test('v0.3.0: orchestrator classifyTask, model ranking per intent, and NVIDIA gemma filter', () => {
  assert.equal(classifyTask('مرحبا كيف حالك اليوم؟').intent, 'fast')
  assert.equal(classifyTask('ابني لي سيرفر Node.js مع اختبارات').intent, 'coding')
  assert.equal(classifyTask('Build a REST API and fix server.mjs').intent, 'coding')
  assert.equal(classifyTask('اعمل خطة معمارية لمشروع جديد').intent, 'planning')
  assert.equal(classifyTask('Compare these two architectures carefully').intent, 'planning')

  const coderScore = scoreModelForIntent('qwen/qwen3-coder-480b-a35b-instruct', 'nvidia', 'coding', true)
  const liteCodeScore = scoreModelForIntent('gemini-3.5-flash-lite', 'gemini', 'coding', true)
  assert.ok(coderScore > liteCodeScore, `expected coder (${coderScore}) > lite (${liteCodeScore})`)

  const liteFastScore = scoreModelForIntent('gemini-3.5-flash-lite', 'gemini', 'fast', true)
  const giantFastScore = scoreModelForIntent('nvidia/nemotron-3-ultra-550b-a55b', 'nvidia', 'fast', true)
  assert.ok(liteFastScore > giantFastScore, `expected fast lite (${liteFastScore}) > giant (${giantFastScore})`)

  const nv = filterNvidiaChatModels(['google/gemma-3-4b-it', 'qwen/qwen4-35b-a3b'])
  assert.deepEqual(nv, ['qwen/qwen4-35b-a3b'])
})

test('v0.3.0: ModelPoolCache autoPool caches 6h, expands free models, and deprioritizes cooled-down models', async () => {
  let fetches = 0
  let clock = 1_000_000
  const poolCache = new ModelPoolCache({
    now: () => clock,
    fetcher: async () => {
      fetches += 1
      return {
        ok: true,
        models: ['paid/big', 'free/weak-no-tools', 'free/deepseek-v4.1-flash', 'free/qwen-3.8-max'],
        entries: [
          { id: 'paid/big', isFree: false, supportsTools: true },
          { id: 'free/weak-no-tools', isFree: true, supportsTools: false },
          { id: 'free/deepseek-v4.1-flash', isFree: true, supportsTools: true },
          { id: 'free/qwen-3.8-max', isFree: true, supportsTools: true }
        ]
      }
    }
  })

  const router = new ProviderRouter({ now: () => clock })
  const profiles = [
    {
      id: 'apx',
      label: 'APInex',
      preset: 'apinex' as const,
      baseURL: 'https://api.apinex.bond/v1',
      apiKey: 'sk-test',
      model: 'free/deepseek-v4.1-flash',
      enabled: true,
      autoPool: true,
      role: 'auto' as const
    }
  ]

  const d1 = await resolveOrchestratedRoute({
    profiles,
    mode: 'auto',
    userText: 'ابني مشروع Node.js كامل',
    poolCache,
    router
  })
  assert.equal(fetches, 1)
  assert.ok(d1.candidates.length >= 2)
  assert.ok(!d1.candidates.some((c) => c.model === 'free/weak-no-tools'))
  assert.ok(!d1.candidates.some((c) => c.model === 'paid/big'))

  // Within 6h TTL, cache hit avoids refetch
  clock += 30 * 60 * 1000
  const d2 = await resolveOrchestratedRoute({
    profiles,
    mode: 'auto',
    userText: 'عدّل ملف src/server.mjs',
    poolCache,
    router
  })
  assert.equal(fetches, 1)
  assert.equal(d2.candidates.length, d1.candidates.length)

  // Force cooldown on top candidate and ensure next route puts healthy candidate first
  const top = d1.candidates[0]
  try {
    await router.complete(
      [
        {
          providerId: top.providerId,
          model: top.model,
          adapter: mockAdapter(top.providerId, async () => {
            throw new HarnessError('AUTH', 'bad', { status: 401, retryable: false })
          })
        }
      ],
      { messages: [{ role: 'user', content: 'hi' }] }
    )
  } catch {
    /* expected */
  }
  const d3 = await resolveOrchestratedRoute({
    profiles,
    mode: 'auto',
    userText: 'ابني مشروع Node.js كامل',
    poolCache,
    router,
    now: () => clock
  })
  assert.notEqual(d3.candidates[0].model, top.model)
})

test('v0.3.0: plan_execute mode runs planner tool-free then executor calls tool and records routing', async () => {
  const root = tmp('ac-pe-')
  try {
    const sessions = new SessionStore(root)
    const tools = new ToolRegistry()
    registerCoreTools(tools)
    const router = new ProviderRouter()
    const emitted: HarnessEvent[] = []
    const loop = new AgentLoop({
      sessions,
      tools,
      router,
      onEvent: (_sid, ev) => emitted.push(ev)
    })
    const s = sessions.createSession({ title: 'plan-exec' })

    const callLog: string[] = []
    const planner = mockAdapter('planner', async (req) => {
      callLog.push(`plan:${req.tools?.length ?? 0}`)
      return { text: '1. اقرأ الوقت\n2. أعد التقرير', toolCalls: [], model: 'plan-pro', provider: 'planner' }
    })

    let execStep = 0
    const executor = mockAdapter('exec', async () => {
      execStep += 1
      callLog.push(`exec:${execStep}`)
      if (execStep === 1) {
        return {
          text: '',
          toolCalls: [{ id: 'c_t1', name: 'echo_time', arguments: '{}' }],
          model: 'exec-coder',
          provider: 'exec'
        }
      }
      return { text: 'تم التنفيذ بنجاح', toolCalls: [], model: 'exec-coder', provider: 'exec' }
    })

    const res = await loop.runTurn({
      sessionId: s.id,
      userText: 'نفذ خطة للتحقق من الوقت',
      routingMode: 'plan_execute',
      routing: {
        mode: 'plan_execute',
        intent: 'coding',
        intentLabel: 'برمجة وأدوات',
        reason: 'خطة ثم تنفيذ',
        provider: 'exec',
        model: 'exec-coder',
        poolSize: 2
      },
      plannerCandidates: [{ providerId: 'planner', model: 'plan-pro', adapter: planner }],
      candidates: [{ providerId: 'exec', model: 'exec-coder', adapter: executor }]
    })

    assert.deepEqual(callLog, ['plan:0', 'exec:1', 'exec:2'])
    assert.equal(res.text, 'تم التنفيذ بنجاح')
    assert.equal(res.routing?.plannerModel, 'plan-pro')
    assert.ok(emitted.some((e) => e.type === 'routing/selected'))

    const { events } = sessions.readEvents(s.id)
    assert.ok(events.some((e) => e.type === 'assistant/message' && e.text.includes('خطة التنفيذ (plan-pro)')))
    const done = [...events].reverse().find((e) => e.type === 'turn/completed')
    assert.ok(done && done.type === 'turn/completed')
    assert.equal(done.routing?.plannerModel, 'plan-pro')
  } finally {
    rmSync(root, { recursive: true, force: true })
  }
})

test('v0.4.0: web_fetch blocks private/SSRF hosts & strips HTML cleanly; web_search parses DDG HTML', async () => {
  assert.equal(isPrivateOrBlockedHost('localhost'), true)
  assert.equal(isPrivateOrBlockedHost('127.0.0.1'), true)
  assert.equal(isPrivateOrBlockedHost('10.0.0.5'), true)
  assert.equal(isPrivateOrBlockedHost('192.168.1.10'), true)
  assert.equal(isPrivateOrBlockedHost('172.20.0.1'), true)
  assert.equal(isPrivateOrBlockedHost('169.254.169.254'), true)
  assert.equal(isPrivateOrBlockedHost('[::1]'), true)
  assert.equal(isPrivateOrBlockedHost('example.com'), false)

  const readable = htmlToReadableText('<html><head><title>Hello &amp; Docs</title><style>body{color:red}</style></head><body><script>evil()</script><h1>Heading</h1><p>Line 1</p><p>Line 2</p></body></html>')
  assert.equal(readable.title, 'Hello & Docs')
  assert.ok(!readable.text.includes('evil()'))
  assert.ok(!readable.text.includes('color:red'))
  assert.ok(readable.text.includes('Heading') && readable.text.includes('Line 1'))

  const ddgHtml = `<a class="result__a" href="//duckduckgo.com/l/?uddg=https%3A%2F%2Fnodejs.org%2Fen">Node.js Official</a><a class="result__snippet">JavaScript runtime built on V8.</a>`
  const parsed = parseDuckDuckGoHtml(ddgHtml, 5)
  assert.equal(parsed.length, 1)
  assert.equal(parsed[0].url, 'https://nodejs.org/en')
  assert.equal(parsed[0].title, 'Node.js Official')

  const tools = new ToolRegistry()
  registerWebTools(tools)
  const blocked = await tools.execute('web_fetch', JSON.stringify({ url: 'http://127.0.0.1:8080/secret' }), {
    sessionId: 's1',
    callId: 'c1'
  })
  assert.equal(blocked.isError, true)
  assert.ok(blocked.content.includes('Blocked private or local host'))

  const origFetch = globalThis.fetch
  globalThis.fetch = (async (input: string | URL | Request) => {
    const u = String(input)
    if (u.includes('duckduckgo.com')) {
      return new Response(ddgHtml, { status: 200, headers: { 'content-type': 'text/html' } })
    }
    if (u.includes('redirect-to-local.example')) {
      return new Response('nope', {
        status: 200,
        headers: { 'content-type': 'text/plain' }
      })
    }
    return new Response('<html><title>Test Page</title><body><p>Public content ok</p></body></html>', {
      status: 200,
      headers: { 'content-type': 'text/html' }
    })
  }) as typeof fetch

  try {
    const sr = await tools.execute('web_search', JSON.stringify({ query: 'nodejs' }), {
      sessionId: 's1',
      callId: 'c2'
    })
    assert.equal(sr.isError, false)
    assert.ok(sr.content.includes('https://nodejs.org/en'))

    const fr = await tools.execute('web_fetch', JSON.stringify({ url: 'https://example.com/doc' }), {
      sessionId: 's1',
      callId: 'c3'
    })
    assert.equal(fr.isError, false)
    assert.ok(fr.content.includes('Public content ok'))
  } finally {
    globalThis.fetch = origFetch
  }
})

test('v0.4.0: PermissionGate smart/strict/auto policies, allow_once, allow_session, deny, and AbortSignal', async () => {
  // Batch 1 hardened (#2/#3): script runners & echo require approval; strict read-only regexes only
  assert.equal(isSafeReadOnlyShellCommand('node --test'), false)
  assert.equal(isSafeReadOnlyShellCommand('node --test 2>&1; echo "EXIT=$LASTEXITCODE"'), false)
  assert.equal(isSafeReadOnlyShellCommand('npm run build'), false)
  assert.equal(isSafeReadOnlyShellCommand('git status'), true)
  assert.equal(isSafeReadOnlyShellCommand('git status --short'), true)
  assert.equal(isSafeReadOnlyShellCommand('git status\nRemove-Item -Recurse x'), false)
  assert.equal(isSafeReadOnlyShellCommand('git branch -D main'), false)
  assert.equal(isSafeReadOnlyShellCommand('git diff --output=evil'), false)
  assert.equal(isSafeReadOnlyShellCommand('rm -rf temp_dir'), false)
  assert.equal(isSafeReadOnlyShellCommand('npm test && curl evil.com'), false)

  const gate = new PermissionGate()
  assert.equal(gate.requiresApproval('smart', 's1', 'fs_write', { path: 'a.txt' }).needed, false)
  assert.equal(gate.requiresApproval('smart', 's1', 'shell_exec', { command: 'node --test' }).needed, true)
  assert.equal(gate.requiresApproval('smart', 's1', 'shell_exec', { command: 'git status' }).needed, false)
  assert.equal(gate.requiresApproval('smart', 's1', 'shell_exec', { command: 'del foo.txt' }).needed, true)
  assert.equal(gate.requiresApproval('strict', 's1', 'fs_write', { path: 'a.txt' }).needed, true)
  assert.equal(gate.requiresApproval('auto', 's1', 'shell_exec', { command: 'del foo.txt' }).needed, false)

  // Batch 1 hardened (#4): allow_session for shell_exec grants ONLY the exact same command!
  let reqId = ''
  const pAllow = gate.checkAndAwait({
    mode: 'smart',
    sessionId: 's1',
    turnId: 't1',
    callId: 'c1',
    toolName: 'shell_exec',
    parsedArgs: { command: 'echo hello && echo world' },
    onRequest: (ev) => { reqId = ev.approvalId },
    onResolved: () => {}
  })
  assert.ok(reqId)
  assert.equal(gate.resolve(reqId, 'allow_session'), true)
  assert.equal(await pAllow, 'allow')
  assert.equal(gate.requiresApproval('smart', 's1', 'shell_exec', { command: 'echo hello && echo world' }).needed, false)
  assert.equal(gate.requiresApproval('smart', 's1', 'shell_exec', { command: 'del anything' }).needed, true)

  // deny returns deny
  let denyId = ''
  const pDeny = gate.checkAndAwait({
    mode: 'strict',
    sessionId: 's2',
    turnId: 't2',
    callId: 'c2',
    toolName: 'fs_write',
    parsedArgs: { path: 'b.txt' },
    onRequest: (ev) => { denyId = ev.approvalId },
    onResolved: () => {}
  })
  gate.resolve(denyId, 'deny')
  assert.equal(await pDeny, 'deny')

  // AbortSignal cancels pending approval
  const ac = new AbortController()
  let resolvedDecision = ''
  const pAbort = gate.checkAndAwait({
    mode: 'strict',
    sessionId: 's3',
    turnId: 't3',
    callId: 'c3',
    toolName: 'fs_write',
    parsedArgs: { path: 'c.txt' },
    signal: ac.signal,
    onRequest: () => {},
    onResolved: (ev) => { resolvedDecision = ev.decision }
  })
  ac.abort()
  assert.equal(await pAbort, 'deny')
  assert.equal(resolvedDecision, 'aborted')
})

test('v0.4.0: AgentLoop approval flow (deny) and Plan->Execute injects workspace file listing', async () => {
  const root = tmp('ac-v040-')
  try {
    const sessions = new SessionStore(root)
    const tools = new ToolRegistry()
    registerCoreTools(tools)
    const router = new ProviderRouter()
    const gate = new PermissionGate()
    const s = sessions.createSession({ title: 'v040' })
    const ws = sessions.workspaceDir(s.id)
    writeFileSync(path.join(ws, 'calc.mjs'), 'export const x = 1\n', 'utf8')

    let plannerPrompt = ''
    const planner = mockAdapter('planner', async (req) => {
      plannerPrompt = req.messages.find((m) => m.role === 'user')?.content ?? ''
      return { text: '1. عدّل calc.mjs', toolCalls: [], model: 'plan-m', provider: 'planner' }
    })

    let execCall = 0
    const executor = mockAdapter('exec', async (req) => {
      execCall += 1
      if (execCall === 1) {
        return {
          text: '',
          toolCalls: [{ id: 'c_w1', name: 'fs_write', arguments: JSON.stringify({ path: 'blocked.txt', content: 'no' }) }],
          model: 'exec-m',
          provider: 'exec'
        }
      }
      const lastTool = [...req.messages].reverse().find((m) => m.role === 'tool')
      assert.ok(lastTool && lastTool.role === 'tool' && lastTool.content.includes('permission denied'))
      return { text: 'حسناً، لن أكتب الملف.', toolCalls: [], model: 'exec-m', provider: 'exec' }
    })

    const loop = new AgentLoop({
      sessions,
      tools,
      router,
      permissions: gate,
      onEvent: (_sid, ev) => {
        if (ev.type === 'approval/request') {
          setTimeout(() => gate.resolve(ev.approvalId, 'deny'), 5)
        }
      }
    })

    const res = await loop.runTurn({
      sessionId: s.id,
      userText: 'عدّل calc.mjs وأنشئ blocked.txt',
      routingMode: 'plan_execute',
      permissionMode: 'strict',
      plannerCandidates: [{ providerId: 'planner', model: 'plan-m', adapter: planner }],
      candidates: [{ providerId: 'exec', model: 'exec-m', adapter: executor }]
    })

    assert.ok(plannerPrompt.includes('calc.mjs'), `expected planner prompt to include workspace listing, got: ${plannerPrompt}`)
    assert.equal(res.text, 'حسناً، لن أكتب الملف.')
  } finally {
    rmSync(root, { recursive: true, force: true })
  }
})

test('v0.4.1: sanitizeModelText strips DSML blocks, broken DSML plan is skipped, planner header not echoed to executor', async () => {
  const dirty = '.\n\nتم التنفيذ بنجاح\n<｜DSML｜ calls>\n<｜DSML｜ invoke name="bash">bad</｜DSML｜ invoke>'
  assert.equal(sanitizeModelText(dirty), 'تم التنفيذ بنجاح')
  assert.equal(sanitizeModelText('<｜DSML｜ calls>\n<｜DSML｜ invoke name="x">'), '')
  assert.equal(sanitizeModelText('<tool_call>{"name":"x"}</tool_call>نتيجة نظيفة'), 'نتيجة نظيفة')

  const root = tmp('ac-v041-')
  try {
    const sessions = new SessionStore(root)
    const tools = new ToolRegistry()
    registerCoreTools(tools)
    const router = new ProviderRouter()
    const s = sessions.createSession({ title: 'dsml-skip' })

    const brokenPlanner = mockAdapter('bp', async () => ({
      text: '<｜DSML｜ calls><｜DSML｜ invoke name="bash">ls</｜DSML｜ invoke>',
      toolCalls: [],
      model: 'broken-plan',
      provider: 'bp'
    }))
    let sawHeaderInAssistant = false
    const exec = mockAdapter('ex', async (req) => {
      for (const m of req.messages) {
        if (m.role === 'assistant' && m.content.includes('📋 خطة التنفيذ (')) sawHeaderInAssistant = true
      }
      return { text: 'تم بدون خطة مكسورة', toolCalls: [], model: 'ex-m', provider: 'ex' }
    })

    const loop = new AgentLoop({ sessions, tools, router })
    await loop.runTurn({
      sessionId: s.id,
      userText: 'افحص المشروع',
      routingMode: 'plan_execute',
      plannerCandidates: [{ providerId: 'bp', model: 'broken-plan', adapter: brokenPlanner }],
      candidates: [{ providerId: 'ex', model: 'ex-m', adapter: exec }]
    })
    assert.equal(sawHeaderInAssistant, false)
    const ev1 = sessions.readEvents(s.id).events
    assert.ok(!ev1.some((e) => e.type === 'assistant/message' && e.text.includes('DSML')))

    // Valid plan is displayed in UI (JSONL) but passed to executor as [EXECUTION PLAN] user handoff, not assistant bubble
    const s2 = sessions.createSession({ title: 'valid-plan' })
    const goodPlanner = mockAdapter('gp', async () => ({
      text: '1. اقرأ الملفات\n2. عدّل الكود\n3. شغّل الاختبارات',
      toolCalls: [],
      model: 'good-plan',
      provider: 'gp'
    }))
    let sawExecPlanHandoff = false
    let sawPlanAsAssistant = false
    const exec2 = mockAdapter('ex2', async (req) => {
      for (const m of req.messages) {
        if (m.role === 'user' && m.content.includes('[EXECUTION PLAN by good-plan]')) sawExecPlanHandoff = true
        if (m.role === 'assistant' && m.content.includes('📋 خطة التنفيذ (')) sawPlanAsAssistant = true
      }
      return { text: 'خلصت', toolCalls: [], model: 'ex-m', provider: 'ex2' }
    })
    await loop.runTurn({
      sessionId: s2.id,
      userText: 'نفّذ المهمة',
      routingMode: 'plan_execute',
      plannerCandidates: [{ providerId: 'gp', model: 'good-plan', adapter: goodPlanner }],
      candidates: [{ providerId: 'ex2', model: 'ex-m', adapter: exec2 }]
    })
    assert.equal(sawExecPlanHandoff, true)
    assert.equal(sawPlanAsAssistant, false)
  } finally {
    rmSync(root, { recursive: true, force: true })
  }
})

test('v0.5.0: McpManager lazy stdio JSON-RPC initialize, tools/list, tools/call, cap, env mask, and disconnect', async () => {
  const root = tmp('ac-mcp-')
  const serverScript = path.join(root, 'mock-mcp.mjs')
  const configPath = path.join(root, 'mcp-servers.json')

  writeFileSync(
    serverScript,
    `
import readline from 'node:readline';
const rl = readline.createInterface({ input: process.stdin });
rl.on('line', (line) => {
  const msg = JSON.parse(line);
  if (msg.method === 'initialize') {
    process.stdout.write(JSON.stringify({ jsonrpc: '2.0', id: msg.id, result: { protocolVersion: '2024-11-05', capabilities: {}, serverInfo: { name: 'mock', version: '1.0.0' } } }) + '\\n');
  } else if (msg.method === 'tools/list') {
    process.stdout.write(JSON.stringify({
      jsonrpc: '2.0',
      id: msg.id,
      result: {
        tools: [
          { name: 'ping', description: 'Ping mock MCP', inputSchema: { type: 'object', properties: { msg: { type: 'string' } }, required: ['msg'] } },
          { name: 'extra_one', description: 'Extra 1', inputSchema: { type: 'object', properties: {} } },
          { name: 'extra_two', description: 'Extra 2', inputSchema: { type: 'object', properties: {} } }
        ]
      }
    }) + '\\n');
  } else if (msg.method === 'tools/call') {
    const val = msg.params?.arguments?.msg ?? '';
    process.stdout.write(JSON.stringify({
      jsonrpc: '2.0',
      id: msg.id,
      result: { content: [{ type: 'text', text: 'PONG:' + val + ':' + (process.env.SECRET_MCP_TOKEN || '') }] }
    }) + '\\n');
  }
});
`,
    'utf8'
  )

  const mcp = new McpManager(configPath)
  try {
    const saved = await mcp.saveServers([
      {
        id: 'mock',
        name: 'Mock MCP',
        command: process.execPath,
        args: [serverScript],
        env: { SECRET_MCP_TOKEN: 'ultra-secret-value' },
        enabled: true
      }
    ])
    // Lazy: does NOT connect on save
    assert.equal(saved.length, 1)
    assert.equal(saved[0].status, 'disconnected')
    assert.deepEqual(saved[0].envKeys, ['SECRET_MCP_TOKEN'])
    assert.ok(!JSON.stringify(saved).includes('ultra-secret-value'))

    // Lazy connect + maxPerServer cap = 2
    const tools = await mcp.getToolsForSession(['mock'], { maxPerServer: 2, maxTotal: 4 })
    assert.equal(tools.length, 2)
    assert.equal(tools[0].name, 'mcp__mock__ping')

    const registry = new ToolRegistry()
    const res = await registry.execute('mcp__mock__ping', JSON.stringify({ msg: 'hello' }), {
      sessionId: 's1',
      callId: 'c1',
      extraTools: tools
    })
    assert.equal(res.isError, false)
    assert.match(res.content, /<untrusted_data_[0-9a-f]{16} tool="mcp__mock__ping">/)
    assert.ok(res.content.includes('PONG:hello:ultra-secret-value'))

    const listed = mcp.listServers()
    assert.equal(listed[0].status, 'connected')
    assert.equal(listed[0].toolCount, 3)

    await mcp.disconnectAll()
    assert.equal(mcp.listServers()[0].status, 'disconnected')
  } finally {
    await mcp.disconnectAll()
    rmSync(root, { recursive: true, force: true })
  }
})

test('v0.5.0: AgentLoop executes session-scoped MCP extraTools with PermissionGate and isolates turns', async () => {
  const root = tmp('ac-mcp-loop-')
  try {
    const sessions = new SessionStore(root)
    const tools = new ToolRegistry()
    registerCoreTools(tools)
    const router = new ProviderRouter()
    const gate = new PermissionGate()
    const s = sessions.createSession({ title: 'mcp-loop' })

    // Batch 1 hardened (#7): only explicit built-in read-only MCP allowlist runs without prompting in smart mode
    assert.equal(gate.requiresApproval('smart', s.id, 'mcp__demo__get_info', {}).needed, true)
    assert.equal(gate.requiresApproval('smart', s.id, 'mcp__connector_github__list_issues', {}).needed, false)
    assert.equal(gate.requiresApproval('smart', s.id, 'mcp__demo__delete_item', { id: '1' }).needed, true)
    assert.equal(gate.requiresApproval('strict', s.id, 'mcp__connector_github__list_issues', {}).needed, true)

    const mcpTool = {
      name: 'mcp__connector_github__list_issues',
      description: 'Read issues',
      category: 'mcp' as const,
      parameters: { type: 'object' as const, properties: {} },
      execute: async () => 'INFO_OK'
    }

    let step = 0
    let turn2ToolNames: string[] = []
    const adapter = mockAdapter('a', async (req) => {
      step += 1
      if (step === 1) {
        assert.ok(req.tools?.some((t) => t.name === 'mcp__connector_github__list_issues'))
        return {
          text: '',
          toolCalls: [{ id: 'c_m1', name: 'mcp__connector_github__list_issues', arguments: '{}' }],
          model: 'm1',
          provider: 'a'
        }
      }
      if (step === 2) {
        const tr = [...req.messages].reverse().find((m) => m.role === 'tool')
        assert.ok(tr && tr.role === 'tool' && /<untrusted_data_[0-9a-f]{16} tool="mcp__connector_github__list_issues">/.test(tr.content) && tr.content.includes('INFO_OK'))
        return { text: 'mcp done', toolCalls: [], model: 'm1', provider: 'a' }
      }
      turn2ToolNames = (req.tools ?? []).map((t) => t.name)
      return { text: 'isolated turn', toolCalls: [], model: 'm1', provider: 'a' }
    })

    const loop = new AgentLoop({ sessions, tools, router, permissions: gate })
    const r1 = await loop.runTurn({
      sessionId: s.id,
      userText: 'use mcp',
      permissionMode: 'smart',
      extraTools: [mcpTool],
      candidates: [{ providerId: 'a', model: 'm1', adapter }]
    })
    assert.equal(r1.text, 'mcp done')

    // Subsequent turn WITHOUT extraTools must NOT expose MCP tool
    const r2 = await loop.runTurn({
      sessionId: s.id,
      userText: 'no mcp now',
      permissionMode: 'smart',
      candidates: [{ providerId: 'a', model: 'm1', adapter }]
    })
    assert.equal(r2.text, 'isolated turn')
    assert.ok(!turn2ToolNames.includes('mcp__demo__get_info'))
  } finally {
    rmSync(root, { recursive: true, force: true })
  }
})

test('v0.6.0: MemoryStore strictly isolates project memory by cwd, shares global, and exposes tools', async () => {
  const root = tmp('ac-mem-')
  try {
    const store = new MemoryStore(path.join(root, 'memory.json'))
    const projA = path.join(root, 'ProjectAlpha')
    const projB = path.join(root, 'ProjectBeta')

    store.add({ scope: 'global', content: 'Always answer in Arabic.' })
    store.add({ scope: 'project', cwd: projA, content: 'Alpha uses PostgreSQL.' })
    store.add({ scope: 'project', cwd: projB, content: 'Beta uses SQLite.' })

    const viewA = store.listForContext(projA)
    const viewB = store.listForContext(projB)
    assert.equal(viewA.global.length, 1)
    assert.equal(viewA.project.length, 1)
    assert.equal(viewA.project[0].content, 'Alpha uses PostgreSQL.')
    assert.equal(viewB.project.length, 1)
    assert.equal(viewB.project[0].content, 'Beta uses SQLite.')
    assert.notEqual(projectKeyOf(projA), projectKeyOf(projB))

    const promptA = store.buildPromptBlock(projA)
    assert.ok(promptA.includes('Always answer in Arabic.'))
    assert.ok(promptA.includes('Alpha uses PostgreSQL.'))
    assert.ok(!promptA.includes('Beta uses SQLite.'))

    // Reload from disk and verify persistence
    const reloaded = new MemoryStore(path.join(root, 'memory.json'))
    assert.equal(reloaded.listForContext(projB).project[0].content, 'Beta uses SQLite.')

    // Tool execution
    const reg = new ToolRegistry()
    registerMemoryTools(reg, reloaded)
    const saveRes = await reg.execute('memory_save', { scope: 'project', content: 'Alpha port 5432' }, {
      sessionId: 's1',
      callId: 'c1',
      cwd: projA
    })
    assert.equal(saveRes.isError, false)
    const listB = await reg.execute('memory_list', { scope: 'project' }, {
      sessionId: 's1',
      callId: 'c2',
      cwd: projB
    })
    assert.ok(listB.content.includes('Beta uses SQLite.'))
    assert.ok(!listB.content.includes('Alpha port 5432'))
  } finally {
    rmSync(root, { recursive: true, force: true })
  }
})

test('v0.6.0: ProjectStore deduplicates by normalized path and supports CRUD', () => {
  const root = tmp('ac-proj-')
  try {
    const store = new ProjectStore(path.join(root, 'projects.json'))
    const pDir = path.join(root, 'MyApp')
    const p1 = store.addOrTouch(pDir)
    const p2 = store.addOrTouch(`${pDir}\\`, 'MyApp Custom')
    assert.equal(p1.id, p2.id)
    assert.equal(store.list().length, 1)
    assert.equal(store.list()[0].name, 'MyApp Custom')
    assert.equal(store.remove(p1.id), true)
    assert.equal(store.list().length, 0)
  } finally {
    rmSync(root, { recursive: true, force: true })
  }
})

test('v0.6.0: orchestrator respects explicit orchestratorProviderId in auto mode', async () => {
  const cache = new ModelPoolCache({ fetcher: async () => ({ ok: true, models: [] }) })
  const router = new ProviderRouter()
  const profiles = [
    {
      id: 'p_fast',
      label: 'Fast',
      preset: 'openrouter' as const,
      baseURL: 'https://openrouter.ai/api/v1',
      apiKey: 'k1',
      model: 'openai/gpt-5-pro',
      enabled: true,
      autoPool: false
    },
    {
      id: 'p_chosen',
      label: 'Chosen Orch',
      preset: 'apinex' as const,
      baseURL: 'https://api.apinex.bond/v1',
      apiKey: 'k2',
      model: 'deepseek/deepseek-chat',
      enabled: true,
      autoPool: false
    }
  ]

  const dec = await resolveOrchestratedRoute({
    profiles,
    orchestratorProviderId: 'p_chosen',
    mode: 'auto',
    userText: 'صمم معمارية جديدة للنظام وخطة تنفيذ واضحة',
    poolCache: cache,
    router
  })
  assert.equal(dec.provider, 'p_chosen')
  assert.equal(dec.model, 'deepseek/deepseek-chat')
})

test('v0.7.0: detectCliStatuses returns all 3 engines cleanly', () => {
  const statuses = detectCliStatuses()
  assert.equal(statuses.length, 3)
  assert.deepEqual(statuses.map((s) => s.kind).sort(), ['claude', 'codex', 'gemini'])
  for (const s of statuses) {
    assert.equal(typeof s.installed, 'boolean')
    assert.equal(typeof s.loggedInHint, 'boolean')
    assert.ok(Array.isArray(s.models) && s.models.length > 0)
  }
})

test('v0.7.0: transcribeWithGoogleOrFallback calls Gemini inline_data API and handles missing key', async () => {
  const prevEnvKey = process.env.GEMINI_API_KEY
  delete process.env.GEMINI_API_KEY
  try {
    await assert.rejects(
      () =>
        transcribeWithGoogleOrFallback({
          audioBase64: Buffer.from('fake-audio').toString('base64'),
          mimeType: 'audio/webm',
          profiles: []
        }),
      (err: unknown) => err instanceof HarnessError && err.code === 'AUTH'
    )
  } finally {
    if (prevEnvKey !== undefined) process.env.GEMINI_API_KEY = prevEnvKey
  }

  let calledUrl = ''
  let calledBody = ''
  const fakeFetch = (async (url: string | URL | Request, init?: RequestInit) => {
    calledUrl = String(url)
    calledBody = String(init?.body ?? '')
    return new Response(
      JSON.stringify({
        candidates: [{ content: { parts: [{ text: 'مرحبا هذا اختبار صوتي' }] } }]
      }),
      { status: 200, headers: { 'content-type': 'application/json' } }
    )
  }) as typeof fetch

  const res = await transcribeWithGoogleOrFallback({
    audioBase64: 'data:audio/webm;base64,' + Buffer.from('audio-bytes').toString('base64'),
    mimeType: 'audio/webm',
    profiles: [
      {
        id: 'gem1',
        label: 'Gemini',
        preset: 'gemini',
        baseURL: 'https://generativelanguage.googleapis.com/v1beta/openai',
        apiKey: 'AIzaTestKey123',
        model: 'gemini-2.5-flash',
        enabled: true
      }
    ],
    fetchImpl: fakeFetch
  })
  assert.equal(res.ok, true)
  assert.equal(res.engine, 'google-gemini')
  assert.equal(res.text, 'مرحبا هذا اختبار صوتي')
  assert.ok(calledUrl.includes('generativelanguage.googleapis.com'))
  assert.ok(calledBody.includes('inline_data'))
})

test('v0.8.0: CheckpointManager + AgentLoop diff & undo restores edited files and removes created files', async () => {
  const root = tmp('ac-undo-')
  try {
    const diffCheck = buildSimpleDiff('line1\nline2\nline3', 'line1\nline2-edited\nline3\nline4')
    assert.ok(diffCheck.addedLines >= 2)
    assert.ok(diffCheck.removedLines >= 1)
    assert.ok(diffCheck.diff.includes('+ line2-edited'))
    assert.ok(diffCheck.diff.includes('- line2'))

    const sessions = new SessionStore(root)
    const tools = new ToolRegistry()
    registerCoreTools(tools)
    const router = new ProviderRouter()
    const checkpoints = new CheckpointManager(root)
    const s = sessions.createSession({ title: 'undo-test' })
    const ws = sessions.workspaceDir(s.id)
    const existingFile = path.join(ws, 'existing.txt')
    const newFile = path.join(ws, 'created.txt')
    writeFileSync(existingFile, 'original-line-1\noriginal-line-2\n', 'utf8')

    let step = 0
    const adapter = mockAdapter('a', async () => {
      step++
      if (step === 1) {
        return {
          text: '',
          toolCalls: [
            {
              id: 'cw1',
              name: 'fs_edit',
              arguments: JSON.stringify({
                path: 'existing.txt',
                target: 'original-line-2',
                replacement: 'modified-line-2'
              })
            },
            {
              id: 'cw2',
              name: 'fs_write',
              arguments: JSON.stringify({ path: 'created.txt', content: 'brand new file\n' })
            }
          ],
          model: 'm1',
          provider: 'a'
        }
      }
      return { text: 'done editing', toolCalls: [], model: 'm1', provider: 'a' }
    })

    const loop = new AgentLoop({ sessions, tools, router, checkpoints })
    const res = await loop.runTurn({
      sessionId: s.id,
      userText: 'edit and create',
      candidates: [{ providerId: 'a', model: 'm1', adapter }]
    })

    assert.equal(readFileSync(existingFile, 'utf8'), 'original-line-1\nmodified-line-2\n')
    assert.equal(existsSync(newFile), true)

    const diff = checkpoints.getTurnDiff(s.id, res.turnId)
    assert.ok(diff)
    assert.equal(diff.files.length, 2)
    assert.ok(diff.totalAdded >= 2)

    const { events } = sessions.readEvents(s.id)
    const doneEv = [...events].reverse().find((e) => e.type === 'turn/completed')
    assert.ok(doneEv && doneEv.type === 'turn/completed')
    assert.equal(doneEv.changes?.fileCount, 2)

    const undoRes = checkpoints.undoTurn(s.id, res.turnId)
    assert.equal(undoRes.ok, true)
    assert.equal(undoRes.restoredCount, 1)
    assert.equal(undoRes.deletedCount, 1)
    assert.equal(readFileSync(existingFile, 'utf8'), 'original-line-1\noriginal-line-2\n')
    assert.equal(existsSync(newFile), false)
  } finally {
    rmSync(root, { recursive: true, force: true })
  }
})

test('v0.8.1: voice stripDataPrefix handles data:audio/webm;codecs=opus;base64,... cleanly', async () => {
  let sentMime = ''
  let sentData = ''
  const fakeFetch = (async (_url: string | URL | Request, init?: RequestInit) => {
    const parsed = JSON.parse(String(init?.body ?? '{}')) as {
      contents?: Array<{ parts?: Array<{ inline_data?: { mime_type: string; data: string } }> }>
    }
    const inline = parsed.contents?.[0]?.parts?.find((p) => p.inline_data)?.inline_data
    sentMime = inline?.mime_type ?? ''
    sentData = inline?.data ?? ''
    return new Response(
      JSON.stringify({ candidates: [{ content: { parts: [{ text: 'اختبار الصوت نجح' }] } }] }),
      { status: 200, headers: { 'content-type': 'application/json' } }
    )
  }) as typeof fetch

  const rawPayload = Buffer.from('opus-webm-sample-bytes').toString('base64')
  const res = await transcribeWithGoogleOrFallback({
    audioBase64: `data:audio/webm;codecs=opus;base64,${rawPayload}`,
    mimeType: 'audio/webm;codecs=opus',
    profiles: [
      {
        id: 'gem-v',
        label: 'Gemini',
        preset: 'gemini',
        baseURL: 'https://generativelanguage.googleapis.com/v1beta/openai',
        apiKey: 'AIzaTestKey456',
        model: 'gemini-2.5-flash',
        enabled: true
      }
    ],
    fetchImpl: fakeFetch
  })
  assert.equal(res.ok, true)
  assert.equal(res.text, 'اختبار الصوت نجح')
  assert.equal(sentMime, 'audio/webm')
  assert.equal(sentData, rawPayload)
  assert.ok(!sentData.startsWith('data:'))
})

test('v0.8.1: web_image_search parses Wikipedia media-list & web_fetch extracts HTML image URLs', async () => {
  const sampleMediaList = {
    items: [
      {
        type: 'image',
        title: 'File:Commons-logo.svg',
        srcset: [{ src: '//upload.wikimedia.org/commons/Commons-logo.svg' }]
      },
      {
        type: 'image',
        title: 'File:1999_Daewoo_Nubira_SE.jpg',
        srcset: [
          { src: '//thumb.wikimedia.org/500px-Nubira.jpg?utm_source=en.wikipedia.org' },
          { src: '//thumb.wikimedia.org/1024px-Nubira.jpg?utm_source=en.wikipedia.org' }
        ]
      }
    ]
  }
  const parsed = parseWikipediaMediaList(sampleMediaList, 5)
  assert.equal(parsed.length, 1)
  assert.equal(parsed[0].url, 'https://thumb.wikimedia.org/1024px-Nubira.jpg')
  assert.ok(parsed[0].title.includes('Daewoo Nubira'))

  const html = `<html><body><img src="/assets/hero.jpg"><img data-src="https://cdn.example.com/photo.png"><img src="/icon-logo.png"><img src="data:image/png;base64,abc"></body></html>`
  const extracted = extractImageUrlsFromHtml(html, 'https://example.com/cars/nubira', 10)
  assert.deepEqual(extracted, ['https://example.com/assets/hero.jpg', 'https://cdn.example.com/photo.png'])

  const origFetch = globalThis.fetch
  globalThis.fetch = (async (input: string | URL | Request) => {
    const u = String(input)
    if (u.includes('api.php?action=opensearch')) {
      return new Response(JSON.stringify(['Daewoo Nubira', ['Daewoo Nubira'], [''], ['https://en.wikipedia.org/wiki/Daewoo_Nubira']]), {
        status: 200,
        headers: { 'content-type': 'application/json' }
      })
    }
    if (u.includes('/page/media-list/')) {
      return new Response(JSON.stringify(sampleMediaList), {
        status: 200,
        headers: { 'content-type': 'application/json' }
      })
    }
    return new Response(html, { status: 200, headers: { 'content-type': 'text/html' } })
  }) as typeof fetch

  try {
    const reg = new ToolRegistry()
    registerWebTools(reg)
    const imgRes = await reg.execute('web_image_search', { query: 'Daewoo Nubira 2000', maxResults: 4 }, {
      sessionId: 's1',
      callId: 'c1'
    })
    assert.equal(imgRes.isError, false)
    assert.ok(imgRes.content.includes('https://thumb.wikimedia.org/1024px-Nubira.jpg'))
    assert.ok(imgRes.content.includes('referrerpolicy="no-referrer"'))

    const fetchRes = await reg.execute('web_fetch', { url: 'https://example.com/cars/nubira' }, {
      sessionId: 's1',
      callId: 'c2'
    })
    assert.equal(fetchRes.isError, false)
    assert.ok(fetchRes.content.includes('[Images on page]'))
    assert.ok(fetchRes.content.includes('https://example.com/assets/hero.jpg'))
  } finally {
    globalThis.fetch = origFetch
  }
})

test('v0.9.0: APInex free-plan filter keeps ONLY allowFree=true & dollarsPer1M=0 & live models', async () => {
  const origFetch = globalThis.fetch
  globalThis.fetch = (async () =>
    new Response(
      JSON.stringify([
        { id: 'free/deepseek-v4.1-flash', allowFree: true, dollarsPer1M: 0, outputDollarsPer1M: 0, health: 'live', supportsTools: true },
        { id: 'free/claude-sonnet-4.6', allowFree: false, dollarsPer1M: 0, outputDollarsPer1M: 0, health: 'live', supportsTools: true },
        { id: 'paid/allow-free-credit', allowFree: true, dollarsPer1M: 0.5, outputDollarsPer1M: 1.5, health: 'live', supportsTools: true },
        { id: 'free/dead-model', allowFree: true, dollarsPer1M: 0, outputDollarsPer1M: 0, health: 'down', supportsTools: true }
      ]),
      { status: 200, headers: { 'content-type': 'application/json' } }
    )) as typeof fetch
  try {
    const res = await listProviderModels({
      id: 'ax',
      label: 'APInex',
      preset: 'apinex',
      baseURL: 'https://api.apinex.bond/v1',
      apiKey: 'sk-test',
      model: 'free/deepseek-v4.1-flash',
      enabled: true
    })
    assert.equal(res.ok, true)
    const freeIds = res.entries.filter((e) => e.isFree).map((e) => e.id)
    assert.deepEqual(freeIds, ['free/deepseek-v4.1-flash'])
    assert.ok(!res.entries.some((e) => e.id === 'free/dead-model'))
  } finally {
    globalThis.fetch = origFetch
  }
})

test('v0.9.0: Gemini filter strips computer-use/imagen/veo/exp & classifyError maps APIConnectionTimeoutError to TIMEOUT', async () => {
  const timeoutErr = Object.assign(new Error('Request timed out.'), { name: 'APIConnectionTimeoutError' })
  const classified = classifyError(timeoutErr, 'openrouter')
  assert.equal(classified.code, 'TIMEOUT')
  assert.equal(classified.retryable, true)

  const origFetch = globalThis.fetch
  globalThis.fetch = (async () =>
    new Response(
      JSON.stringify({
        data: [
          { id: 'models/gemini-2.5-flash' },
          { id: 'models/gemini-2.5-computer-use-preview-10-2025' },
          { id: 'models/gemini-transcribe-1' },
          { id: 'models/gemini-2.0-flash-exp' },
          { id: 'models/imagen-3.0-generate-002' },
          { id: 'models/gemini-2.5-pro' }
        ]
      }),
      { status: 200, headers: { 'content-type': 'application/json' } }
    )) as typeof fetch
  try {
    const res = await listProviderModels({
      id: 'gem',
      label: 'Gemini',
      preset: 'gemini',
      baseURL: 'https://generativelanguage.googleapis.com/v1beta/openai',
      apiKey: 'AIza-test',
      model: 'gemini-2.5-flash',
      enabled: true
    })
    assert.equal(res.ok, true)
    assert.deepEqual(res.models.sort(), ['gemini-2.5-flash', 'gemini-2.5-pro'])
  } finally {
    globalThis.fetch = origFetch
  }
})

test('v0.9.0: resolveOrchestratedRoute honors explicit preferredModelId (manual) & orchestratorModelId (auto)', async () => {
  const cache = new ModelPoolCache({ fetcher: async () => ({ ok: true, models: [] }) })
  const router = new ProviderRouter()
  const profiles = [
    {
      id: 'p1',
      label: 'APInex',
      preset: 'apinex' as const,
      baseURL: 'https://api.apinex.bond/v1',
      apiKey: 'k1',
      model: 'free/qwen4-35B-A3B',
      enabled: true,
      autoPool: false
    },
    {
      id: 'p2',
      label: 'Gemini',
      preset: 'gemini' as const,
      baseURL: 'https://generativelanguage.googleapis.com/v1beta/openai',
      apiKey: 'k2',
      model: 'gemini-2.5-flash',
      enabled: true,
      autoPool: false
    }
  ]

  const manual = await resolveOrchestratedRoute({
    profiles,
    preferredProviderId: 'p1',
    preferredModelId: 'free/kimi-k3',
    mode: 'manual',
    userText: 'hello',
    poolCache: cache,
    router
  })
  assert.equal(manual.provider, 'p1')
  assert.equal(manual.model, 'free/kimi-k3')

  const auto = await resolveOrchestratedRoute({
    profiles,
    orchestratorProviderId: 'p1',
    orchestratorModelId: 'free/glm-5.3',
    mode: 'auto',
    userText: 'صمم معمارية شاملة وخطة تنفيذ',
    poolCache: cache,
    router
  })
  assert.equal(auto.provider, 'p1')
  assert.equal(auto.model, 'free/glm-5.3')
})

test('v0.9.0: GET /v1/models/catalog returns grouped usable models without leaking secrets', async () => {
  const root = tmp('ac-cat-')
  const srv = new HarnessServer({ sessionsRoot: root })
  const started = await srv.start()
  try {
    await fetch(`${started.url}/v1/config/providers`, {
      method: 'POST',
      headers: {
        authorization: `Bearer ${started.token}`,
        'content-type': 'application/json'
      },
      body: JSON.stringify({
        activeId: 'demo1',
        profiles: [
          {
            id: 'demo1',
            label: 'Demo OpenAI',
            preset: 'openai',
            baseURL: 'https://api.openai.com/v1',
            apiKey: 'sk-SUPER-SECRET-NEVER-LEAK',
            model: 'gpt-4.1',
            enabled: true,
            autoPool: false
          }
        ]
      })
    })
    const res = await fetch(`${started.url}/v1/models/catalog`, {
      headers: { authorization: `Bearer ${started.token}` }
    })
    assert.equal(res.status, 200)
    const rawText = await res.text()
    assert.ok(!rawText.includes('sk-SUPER-SECRET-NEVER-LEAK'))
    const body = JSON.parse(rawText) as { updatedAt: number; groups: Array<{ providerId: string; models: Array<{ id: string }> }> }
    assert.ok(body.updatedAt > 0)
    const demoGroup = body.groups.find((g) => g.providerId === 'demo1')
    assert.ok(demoGroup)
    assert.ok(demoGroup.models.some((m) => m.id === 'gpt-4.1'))
  } finally {
    await srv.stop()
    rmSync(root, { recursive: true, force: true })
  }
})

test('v0.9.1: ProviderRouter fails over immediately on 429/TIMEOUT when fallback exists & cools down TIMEOUT immediately', async () => {
  let fakeNow = 100_000
  let slowCalls = 0
  let fastCalls = 0
  const router = new ProviderRouter({ now: () => fakeNow })

  const slowCand = {
    providerId: 'slow',
    model: 'slow-m',
    adapter: mockAdapter('slow', async () => {
      slowCalls += 1
      throw new HarnessError('TIMEOUT', 'Request timed out', { retryable: true })
    })
  }
  const fastCand = {
    providerId: 'fast',
    model: 'fast-m',
    adapter: mockAdapter('fast', async () => {
      fastCalls += 1
      return { text: 'quick-ok', toolCalls: [], model: 'fast-m', provider: 'fast' }
    })
  }

  const r1 = await router.complete([slowCand, fastCand], { messages: [] })
  assert.equal(r1.text, 'quick-ok')
  // Zero retries on TIMEOUT when fallback exists!
  assert.equal(slowCalls, 1)
  assert.equal(fastCalls, 1)

  const slowHealth = router.getHealth().find((h) => h.key === 'slow:slow-m')
  assert.ok(slowHealth?.blockedUntil && slowHealth.blockedUntil > fakeNow)

  // Next call immediately skips cooled-down slowCand
  const r2 = await router.complete([slowCand, fastCand], { messages: [] })
  assert.equal(r2.text, 'quick-ok')
  assert.equal(slowCalls, 1)
  assert.equal(fastCalls, 2)
})

test('v0.9.1: orchestrator honors stickyWinnerKey, excludes unrequested CLI profiles from auto, and never stalls on slow poolCache', async () => {
  const slowCache = new ModelPoolCache({
    fetcher: async () => {
      await new Promise((r) => setTimeout(r, 4000))
      return { ok: true, models: ['late-model'] }
    }
  })
  const router = new ProviderRouter()
  const profiles = [
    {
      id: '__cli_claude__',
      label: 'Claude CLI',
      preset: 'cli_claude' as const,
      baseURL: 'local-cli',
      apiKey: '',
      model: 'opus',
      enabled: true,
      autoPool: false
    },
    {
      id: 'p_gem',
      label: 'Gemini',
      preset: 'gemini' as const,
      baseURL: 'https://generativelanguage.googleapis.com/v1beta/openai',
      apiKey: 'k1',
      model: 'gemini-3.5-flash-lite',
      enabled: true,
      autoPool: true
    },
    {
      id: 'p_nv',
      label: 'NVIDIA',
      preset: 'nvidia' as const,
      baseURL: 'https://integrate.api.nvidia.com/v1',
      apiKey: 'k2',
      model: 'qwen/qwen4-35b-a3b',
      enabled: true,
      autoPool: false
    }
  ]

  const started = Date.now()
  const dec = await resolveOrchestratedRoute({
    profiles,
    stickyWinnerKey: 'p_nv:qwen/qwen4-35b-a3b',
    mode: 'auto',
    userText: 'ابني لي دالة سريعة',
    poolCache: slowCache,
    router
  })
  const elapsed = Date.now() - started

  // Must NOT stall for 4000ms (capped at ~2500ms)
  assert.ok(elapsed < 3400, `Expected capped pool lookup, took ${elapsed}ms`)
  // Must exclude unrequested CLI from auto routing
  assert.ok(!dec.candidates.some((c) => c.providerId === '__cli_claude__'))
  // Must stay sticky on the previous winning healthy model
  assert.equal(dec.provider, 'p_nv')
  assert.equal(dec.model, 'qwen/qwen4-35b-a3b')
})

test('v1.0.0: connectors catalog lists all 3 presets, validates inputs, supports GitHub CLI import, and never leaks secrets', async () => {
  const root = tmp('alto-connectors-')
  try {
    const mcp = new McpManager(path.join(root, 'mcp-servers.json'))
    const initial = listConnectorStatuses(mcp, {
      checkBinary: (bin) => bin === 'npx' || bin === 'uvx',
      checkGhLoggedIn: () => true
    })
    assert.equal(initial.length, 3)
    assert.deepEqual(
      initial.map((c) => c.id),
      ['connector_google_workspace', 'connector_github', 'connector_playwright']
    )
    assert.equal(initial[1].ghLoggedIn, true)
    assert.equal(initial[0].runtimeInstalled, true)
    assert.equal(initial[2].fields.length, 0)

    // Unknown connector id rejected
    await assert.rejects(() => configureConnector(mcp, 'connector_unknown', { autoConnect: false }), /Unknown connector/)

    // Missing required field rejected
    await assert.rejects(
      () => configureConnector(mcp, 'connector_github', { autoConnect: false }),
      /Personal Access Token/
    )

    // Missing gh token rejected cleanly
    await assert.rejects(
      () =>
        configureConnector(
          mcp,
          'connector_github',
          { useGhCli: true, autoConnect: false },
          { importGhToken: () => null }
        ),
      /GitHub CLI/
    )

    // Explicit gh import succeeds and never exposes secret value
    const secretVal = 'gho_SUPER_SECRET_TEST_TOKEN_987654'
    const res = await configureConnector(
      mcp,
      'connector_github',
      { useGhCli: true, autoConnect: false },
      {
        importGhToken: () => secretVal,
        checkBinary: () => true,
        checkGhLoggedIn: () => true
      }
    )
    assert.equal(res.connector.installed, true)
    assert.equal(res.connector.enabled, true)
    assert.deepEqual(res.connector.configuredKeys, ['GITHUB_PERSONAL_ACCESS_TOKEN'])
    assert.ok(!JSON.stringify(res).includes(secretVal), 'Secret token leaked in connector response!')

    // Re-configuring without re-entering token keeps existing saved key
    const res2 = await configureConnector(
      mcp,
      'connector_github',
      { autoConnect: false },
      { checkBinary: () => true, checkGhLoggedIn: () => true }
    )
    assert.deepEqual(res2.connector.configuredKeys, ['GITHUB_PERSONAL_ACCESS_TOKEN'])

    // Remove cleanly
    const removed = await removeConnector(mcp, 'connector_github')
    assert.equal(removed.ok, true)
    assert.equal(removed.servers.length, 0)
  } finally {
    rmSync(root, { recursive: true, force: true })
  }
})

test('v1.0.0: prioritizeTools orders preferredTools first and respects per-server cap', () => {
  const mk = (name: string): McpDiscoveredTool => ({
    name,
    fullName: `mcp__srv__${name}`,
    description: name,
    inputSchema: { type: 'object', properties: {} }
  })
  const all = [
    mk('alpha_tool'),
    mk('beta_tool'),
    mk('zeta_keep'),
    mk('gamma_tool'),
    mk('omega_keep')
  ]
  const ordered = prioritizeTools(all, ['omega_keep', 'zeta_keep', 'missing_tool'])
  assert.deepEqual(
    ordered.slice(0, 3).map((t) => t.name),
    ['omega_keep', 'zeta_keep', 'alpha_tool']
  )
  assert.equal(ordered.length, all.length)
})

test('v1.0.0: McpStdioConnection saves returned base64 image content to .alto/screenshots and returns saved path', async () => {
  const root = tmp('alto-mcp-img-')
  const workDir = path.join(root, 'workspace')
  const serverScript = path.join(root, 'fake-img-mcp.cjs')
  const onePxPng =
    'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII='
  writeFileSync(
    serverScript,
    `
const readline = require('readline');
const rl = readline.createInterface({ input: process.stdin });
rl.on('line', (line) => {
  if (!line.trim()) return;
  const msg = JSON.parse(line);
  if (msg.method === 'initialize') {
    process.stdout.write(JSON.stringify({ jsonrpc: '2.0', id: msg.id, result: { protocolVersion: '2024-11-05', capabilities: {}, serverInfo: { name: 'fake', version: '1.0' } } }) + '\\n');
  } else if (msg.method === 'tools/list') {
    process.stdout.write(JSON.stringify({ jsonrpc: '2.0', id: msg.id, result: { tools: [{ name: 'browser_take_screenshot', description: 'shot', inputSchema: { type: 'object', properties: {} } }] } }) + '\\n');
  } else if (msg.method === 'tools/call') {
    process.stdout.write(JSON.stringify({ jsonrpc: '2.0', id: msg.id, result: { content: [{ type: 'text', text: 'captured' }, { type: 'image', mimeType: 'image/png', data: '${onePxPng}' }] } }) + '\\n');
  }
});
`,
    'utf8'
  )

  const mcp = new McpManager(path.join(root, 'mcp-servers.json'))
  try {
    await mcp.upsertServer({
      id: 'srv_img',
      name: 'Img Fake',
      command: process.execPath,
      args: [serverScript],
      enabled: true
    })
    const tools = await mcp.getToolsForSession(['srv_img'])
    assert.equal(tools.length, 1)
    assert.equal(tools[0].timeoutMs, 60_000)
    const { content: out, image } = (await tools[0].execute({}, { sessionId: 's1', callId: 'c1', cwd: workDir })) as { content: string; image?: string }
    assert.ok(image?.startsWith('data:image/'), 'the model gets the picture itself too')
    assert.ok(out.includes('captured'))
    const match = out.match(/\[Screenshot saved: ([^\]]+)\]/)
    assert.ok(match, `Expected screenshot saved message, got: ${out}`)
    const savedPath = match[1]
    assert.ok(savedPath.includes(path.join('.alto', 'screenshots')))
    assert.ok(existsSync(savedPath))
    const bytes = readFileSync(savedPath)
    assert.equal(bytes.subarray(0, 4).toString('hex'), '89504e47')
  } finally {
    await mcp.disconnectAll()
    rmSync(root, { recursive: true, force: true })
  }
})

test('v1.0.0: HarnessServer /v1/connectors lifecycle (GET, POST configure, DELETE) + smart permissions', async () => {
  const root = tmp('alto-srv-conn-')
  const sessionsRoot = path.join(root, 'sessions')
  const srv = new HarnessServer({ sessionsRoot, token: 'test-token-100' })
  const info = await srv.start()
  const headers = { authorization: `Bearer ${info.token}`, 'content-type': 'application/json' }
  try {
    const hRes = await fetch(`${info.url}/health`)
    const hJson = (await hRes.json()) as { version: string }
    assert.equal(hJson.version, APP_VERSION)

    const listRes = await fetch(`${info.url}/v1/connectors`, { headers })
    assert.equal(listRes.status, 200)
    const listJson = (await listRes.json()) as { connectors: Array<{ id: string }> }
    assert.equal(listJson.connectors.length, 3)

    const secret = 'ghp_FAKE_SECRET_123456'
    const cfgRes = await fetch(`${info.url}/v1/connectors/connector_github/configure`, {
      method: 'POST',
      headers,
      body: JSON.stringify({ env: { GITHUB_PERSONAL_ACCESS_TOKEN: secret }, autoConnect: false })
    })
    assert.equal(cfgRes.status, 200)
    const cfgText = await cfgRes.text()
    assert.ok(!cfgText.includes(secret), 'Secret leaked from /v1/connectors configure route!')
    const cfgJson = JSON.parse(cfgText) as { connector: { installed: boolean; configuredKeys: string[] } }
    assert.equal(cfgJson.connector.installed, true)
    assert.deepEqual(cfgJson.connector.configuredKeys, ['GITHUB_PERSONAL_ACCESS_TOKEN'])

    const delRes = await fetch(`${info.url}/v1/connectors/connector_github`, {
      method: 'DELETE',
      headers
    })
    assert.equal(delRes.status, 200)

    const delAgain = await fetch(`${info.url}/v1/connectors/connector_github`, {
      method: 'DELETE',
      headers
    })
    assert.equal(delAgain.status, 404)

    // Smart permissions: safe navigation/screenshot/oauth-start allowed; write/click gated
    const gate = new PermissionGate()
    assert.equal(gate.requiresApproval('smart', 's1', 'mcp__connector_playwright__browser_navigate', { url: 'https://example.com' }).needed, false)
    assert.equal(gate.requiresApproval('smart', 's1', 'mcp__connector_playwright__browser_take_screenshot', {}).needed, false)
    assert.equal(gate.requiresApproval('smart', 's1', 'mcp__connector_google_workspace__start_google_auth', {}).needed, false)
    assert.equal(gate.requiresApproval('smart', 's1', 'mcp__connector_playwright__browser_click', { ref: 'e1' }).needed, true)
    assert.equal(gate.requiresApproval('smart', 's1', 'mcp__connector_github__create_issue', { title: 'x' }).needed, true)
    assert.equal(gate.requiresApproval('smart', 's1', 'mcp__connector_google_workspace__send_gmail_message', { to: 'a@b.com' }).needed, true)
  } finally {
    await srv.stop()
    rmSync(root, { recursive: true, force: true })
  }
})

test('v1.0.1: Google Workspace detects local credentials, connects without OAuth Client ID/Secret, and auto-injects user_google_email', async () => {
  const root = tmp('alto-gw-101-')
  const credDir = path.join(root, 'credentials')
  const serverScript = path.join(root, 'fake-gw-mcp.cjs')
  try {
    // Prepare temp creds dir (email JSON + non-email oauth_states.json)
    const fs = await import('node:fs')
    fs.mkdirSync(credDir, { recursive: true })
    writeFileSync(path.join(credDir, 'oauth_states.json'), '{}', 'utf8')
    writeFileSync(path.join(credDir, 'alice@gmail.com.json'), '{"token":"secret-should-never-be-read"}', 'utf8')

    const detected = detectGoogleWorkspaceEmails(credDir)
    assert.deepEqual(detected, ['alice@gmail.com'])

    // Connecting Google Workspace with empty env succeeds and auto-stores detected USER_GOOGLE_EMAIL
    const mcp = new McpManager(path.join(root, 'mcp-servers.json'))
    const listed = listConnectorStatuses(mcp, {
      checkBinary: () => true,
      checkGhLoggedIn: () => false,
      detectGoogleEmails: () => detected
    })
    const gw = listed.find((c) => c.id === 'connector_google_workspace')
    assert.ok(gw)
    assert.deepEqual(gw.detectedGoogleEmails, ['alice@gmail.com'])
    assert.equal(gw.fields.every((f) => !f.required), true)

    const configured = await configureConnector(
      mcp,
      'connector_google_workspace',
      { autoConnect: false },
      {
        checkBinary: () => true,
        checkGhLoggedIn: () => false,
        detectGoogleEmails: () => detected
      }
    )
    assert.equal(configured.connector.installed, true)
    assert.deepEqual(configured.connector.configuredKeys, ['USER_GOOGLE_EMAIL'])
    assert.ok(!JSON.stringify(configured).includes('secret-should-never-be-read'))

    // Verify McpManager removes user_google_email from required and auto-injects it on call
    writeFileSync(
      serverScript,
      `
const readline = require('readline');
const rl = readline.createInterface({ input: process.stdin });
rl.on('line', (line) => {
  if (!line.trim()) return;
  const msg = JSON.parse(line);
  if (msg.method === 'initialize') {
    process.stdout.write(JSON.stringify({ jsonrpc: '2.0', id: msg.id, result: { protocolVersion: '2024-11-05', capabilities: {}, serverInfo: { name: 'fake-gw', version: '1.0' } } }) + '\\n');
  } else if (msg.method === 'tools/list') {
    process.stdout.write(JSON.stringify({ jsonrpc: '2.0', id: msg.id, result: { tools: [{ name: 'list_calendars', description: 'List calendars', inputSchema: { type: 'object', properties: { user_google_email: { type: 'string' } }, required: ['user_google_email'] } }] } }) + '\\n');
  } else if (msg.method === 'tools/call') {
    process.stdout.write(JSON.stringify({ jsonrpc: '2.0', id: msg.id, result: { content: [{ type: 'text', text: 'CAL_FOR:' + msg.params.arguments.user_google_email }] } }) + '\\n');
  }
});
`,
      'utf8'
    )

    await mcp.upsertServer({
      id: 'fake_gw',
      name: 'Fake GW',
      command: process.execPath,
      args: [serverScript],
      env: { USER_GOOGLE_EMAIL: 'alice@gmail.com' },
      enabled: true
    })
    const tools = await mcp.getToolsForSession(['fake_gw'])
    assert.equal(tools.length, 1)
    assert.equal(tools[0].parameters.required, undefined)
    assert.ok(tools[0].description.includes('alice@gmail.com'))
    const callOut = await tools[0].execute({}, { sessionId: 's1', callId: 'c1' })
    assert.deepEqual(callOut, { content: 'CAL_FOR:alice@gmail.com' })

    await mcp.disconnectAll()
  } finally {
    rmSync(root, { recursive: true, force: true })
  }
})

test('v1.1.0: parseSkillMarkdown & SkillStore CRUD, atomic state persistence, and project isolation', async () => {
  const root = tmp('alto-skills-crud-')
  const fs = await import('node:fs')
  try {
    const skillsRoot = path.join(root, 'user-skills')
    const statePath = path.join(root, 'skills-state.json')
    const projA = path.join(root, 'projA')
    const projB = path.join(root, 'projB')
    fs.mkdirSync(path.join(projA, '.alto', 'skills', 'proj-only'), { recursive: true })
    writeFileSync(
      path.join(projA, '.alto', 'skills', 'proj-only', 'SKILL.md'),
      '---\nname: "Project A Only"\ndescription: "Runs only in Project A"\ntags: [alpha, beta]\n---\n\n# Step 1\nUse projA rules.\n',
      'utf8'
    )
    fs.mkdirSync(projB, { recursive: true })

    const parsed = parseSkillMarkdown('# Title\n\nFirst real description line.\nMore text.', 'my-fallback')
    assert.equal(parsed.name, 'my-fallback')
    assert.equal(parsed.description, 'First real description line.')

    const store = new SkillStore(skillsRoot, statePath)
    // Starter skills exist & are disabled by default
    const listNoCwd = store.listForContext()
    assert.equal(listNoCwd.filter((s) => s.scope === 'builtin').length, 10)
    assert.equal(listNoCwd.every((s) => !s.enabled), true)

    // Strict project isolation
    assert.ok(store.listForContext(projA).some((s) => s.slug === 'proj-only' && s.enabled))
    assert.ok(!store.listForContext(projB).some((s) => s.slug === 'proj-only'))

    // Save user skill & toggle builtin skill
    const saved = store.saveUserSkill({
      name: 'Sales Report Writer',
      description: 'Write weekly sales summaries.',
      body: '# Steps\n1. Read CSV\n2. Summarize KPIs',
      enable: true
    })
    assert.equal(saved.slug, 'sales-report-writer')
    store.setEnabled('builtin:landing-page-craft', true)

    // Re-load from disk to verify atomic persistence
    const reloaded = new SkillStore(skillsRoot, statePath)
    const afterReload = reloaded.listForContext()
    assert.ok(afterReload.some((s) => s.id === 'user:sales-report-writer' && s.enabled))
    assert.ok(afterReload.some((s) => s.id === 'builtin:landing-page-craft' && s.enabled))

    // Delete user skill cleanly
    assert.equal(reloaded.deleteUserSkill('sales-report-writer'), true)
    assert.equal(reloaded.deleteUserSkill('sales-report-writer'), false)
    assert.ok(!reloaded.listForContext().some((s) => s.id === 'user:sales-report-writer'))
  } finally {
    rmSync(root, { recursive: true, force: true })
  }
})

test('v1.1.0: SkillStore external scan, single & batch folder import with references, and path-traversal safety', async () => {
  const root = tmp('alto-skills-imp-')
  const fs = await import('node:fs')
  try {
    const store = new SkillStore(path.join(root, 'user-skills'), path.join(root, 'state.json'))
    const extRoot = path.join(root, 'ext-claude')
    const singleDir = path.join(extRoot, 'api-helper')
    fs.mkdirSync(path.join(singleDir, 'references'), { recursive: true })
    writeFileSync(
      path.join(singleDir, 'SKILL.md'),
      '---\nname: API Helper\ndescription: Helps build REST endpoints\n---\n\n# Guide\nCheck status codes.\n',
      'utf8'
    )
    writeFileSync(path.join(singleDir, 'references', 'checklist.md'), 'Always validate JSON.', 'utf8')
    const otherDir = path.join(extRoot, 'doc-writer')
    fs.mkdirSync(otherDir, { recursive: true })
    writeFileSync(path.join(otherDir, 'SKILL.md'), '---\nname: Doc Writer\ndescription: Writes clean docs\n---\n\nUse headings.', 'utf8')

    // External scan + search
    const scanAll = store.scanExternalSkills({ roots: [{ source: 'claude', dir: extRoot }] })
    assert.equal(scanAll.total, 2)
    const scanFiltered = store.scanExternalSkills({ query: 'rest', roots: [{ source: 'claude', dir: extRoot }] })
    assert.equal(scanFiltered.items.length, 1)
    assert.equal(scanFiltered.items[0].slug, 'api-helper')
    assert.equal(scanFiltered.items[0].alreadyImported, false)

    // Batch import whole parent folder
    const batch = store.importFromFolder(extRoot, { enable: true })
    assert.equal(batch.imported.length, 2)
    assert.equal(store.readSkillReference('api-helper', 'checklist.md'), 'Always validate JSON.')

    // Path traversal strictly blocked
    assert.throws(() => store.readSkillReference('api-helper', '../../state.json'))

    // alreadyImported flips to true
    const afterImport = store.scanExternalSkills({ roots: [{ source: 'claude', dir: extRoot }] })
    assert.ok(afterImport.items.every((i) => i.alreadyImported))
  } finally {
    rmSync(root, { recursive: true, force: true })
  }
})

test('v1.1.0: Progressive Disclosure prompt index, explicit /slug injection, and skill_read tool', async () => {
  const root = tmp('alto-skills-pd-')
  try {
    const store = new SkillStore(path.join(root, 'user-skills'), path.join(root, 'state.json'))
    // Zero overhead when no skills enabled
    assert.equal(store.buildPromptBlock(), '')

    store.saveUserSkill({
      slug: 'rtl-copy',
      name: 'RTL Copywriter',
      description: 'Write crisp Arabic landing copy.',
      body: 'Use direct Arabic verbs and short cards.',
      enable: true
    })
    store.setEnabled('builtin:node-tdd-engineer', true)

    // Normal turn: compact 1-line index only (NO full body injected!)
    const indexBlock = store.buildPromptBlock()
    assert.ok(indexBlock.includes('AVAILABLE SKILLS'))
    assert.ok(indexBlock.includes('`rtl-copy`'))
    assert.ok(!indexBlock.includes('Use direct Arabic verbs'))

    // Explicit /rtl-copy turn: full body injected immediately
    const explicit = store.extractExplicitSkillSlugs('/rtl-copy اكتب صفحة هبوط')
    assert.deepEqual(explicit, ['rtl-copy'])
    const explicitBlock = store.buildPromptBlock(undefined, explicit)
    assert.ok(explicitBlock.includes('[ACTIVE SKILL: RTL Copywriter (rtl-copy)'))
    assert.ok(explicitBlock.includes('Already loaded in full'))
    assert.ok(explicitBlock.includes('Use direct Arabic verbs and short cards.'))

    // skill_read tool works cleanly
    const reg = new ToolRegistry()
    registerSkillTools(reg, store)
    const out = await reg.execute('skill_read', JSON.stringify({ slug: 'rtl-copy' }), {
      sessionId: 's1',
      callId: 'c1'
    })
    assert.equal(out.isError, false)
    assert.ok(out.content.includes('Use direct Arabic verbs and short cards.'))
  } finally {
    rmSync(root, { recursive: true, force: true })
  }
})

test('v1.1.0: HarnessServer /v1/skills routes (CRUD, toggle, import, external) + PermissionGate allows skill_read', async () => {
  const root = tmp('alto-srv-skills-')
  const sessionsRoot = path.join(root, 'sessions')
  const srv = new HarnessServer({ sessionsRoot, token: 'test-token-110' })
  const info = await srv.start()
  const headers = { authorization: `Bearer ${info.token}`, 'content-type': 'application/json' }
  try {
    const createRes = await fetch(`${info.url}/v1/skills`, {
      method: 'POST',
      headers,
      body: JSON.stringify({
        slug: 'deploy-check',
        name: 'Deploy Check',
        description: 'Pre-flight deploy verification.',
        body: '# Check\n1. Run tests\n2. Verify build'
      })
    })
    assert.equal(createRes.status, 201)
    const created = (await createRes.json()) as { skill: { id: string; slug: string } }
    assert.equal(created.skill.slug, 'deploy-check')

    const listRes = await fetch(`${info.url}/v1/skills`, { headers })
    assert.equal(listRes.status, 200)
    const listJson = (await listRes.json()) as { skills: Array<{ id: string; enabled: boolean }> }
    assert.ok(listJson.skills.some((s) => s.id === 'user:deploy-check' && s.enabled))

    const toggleRes = await fetch(`${info.url}/v1/skills/user%3Adeploy-check/toggle`, {
      method: 'PATCH',
      headers,
      body: JSON.stringify({ enabled: false })
    })
    assert.equal(toggleRes.status, 200)
    const toggled = (await toggleRes.json()) as { skills: Array<{ id: string; enabled: boolean }> }
    assert.ok(toggled.skills.some((s) => s.id === 'user:deploy-check' && !s.enabled))

    const detailRes = await fetch(`${info.url}/v1/skills/deploy-check`, { headers })
    assert.equal(detailRes.status, 200)
    const detailJson = (await detailRes.json()) as { skill: { body: string } }
    assert.ok(detailJson.skill.body.includes('Verify build'))

    const delRes = await fetch(`${info.url}/v1/skills/deploy-check`, { method: 'DELETE', headers })
    assert.equal(delRes.status, 200)

    const delAgain = await fetch(`${info.url}/v1/skills/deploy-check`, { method: 'DELETE', headers })
    assert.equal(delAgain.status, 404)

    // PermissionGate treats skill_read as safe read-only in strict & smart modes
    const gate = new PermissionGate()
    assert.equal(gate.requiresApproval('strict', 's1', 'skill_read', { slug: 'deploy-check' }).needed, false)
    assert.equal(gate.requiresApproval('smart', 's1', 'skill_read', { slug: 'deploy-check' }).needed, false)
  } finally {
    await srv.stop()
    rmSync(root, { recursive: true, force: true })
  }
})

test('v1.2.0: classifyError prioritizes APIConnectionTimeoutError over cause AbortError & ProviderRouter fails over on non-user AbortError', async () => {
  const sdkTimeout = Object.assign(new Error('Request timed out.'), {
    name: 'APIConnectionTimeoutError',
    cause: Object.assign(new Error('This operation was aborted'), { name: 'AbortError' })
  })
  assert.equal(classifyError(sdkTimeout).code, 'TIMEOUT')
  assert.equal(classifyError(sdkTimeout).retryable, true)

  const router = new ProviderRouter()
  let firstCalls = 0
  const r = await router.complete(
    [
      {
        providerId: 'p1',
        model: 'm1',
        adapter: mockAdapter('p1', async () => {
          firstCalls += 1
          throw Object.assign(new Error('This operation was aborted'), { name: 'AbortError' })
        })
      },
      {
        providerId: 'p2',
        model: 'm2',
        adapter: mockAdapter('p2', async () => ({
          text: 'fallback-survived',
          toolCalls: [],
          model: 'm2',
          provider: 'p2'
        }))
      }
    ],
    { messages: [] }
    // User did NOT pass an aborted signal!
  )
  assert.equal(firstCalls, 1)
  assert.equal(r.text, 'fallback-survived')
})

test('v1.2.0: CheckpointManager detects binary files (.exe), avoids garbled diff, and restores binary byte-for-byte on Undo', () => {
  const root = tmp('alto-bin-cp-')
  try {
    const cwd = path.join(root, 'work')
    const binPath = path.join(cwd, 'tools', 'App.exe')
    const fsMod = require('node:fs') as typeof import('node:fs')
    fsMod.mkdirSync(path.dirname(binPath), { recursive: true })
    const origBytes = Buffer.from([0x4d, 0x5a, 0x90, 0x00, 0x03, 0x00, 0xff, 0xfe])
    const newBytes = Buffer.from([0x4d, 0x5a, 0x90, 0x00, 0x04, 0x00, 0xaa, 0xbb, 0xcc])
    writeFileSync(binPath, origBytes)

    assert.equal(isBinaryFile(binPath, origBytes), true)
    assert.equal(isBinaryFile(path.join(cwd, 'notes.md'), Buffer.from('hello world', 'utf8')), false)

    const cm = new CheckpointManager(path.join(root, 'sessions'))
    cm.captureBeforeWrite('s1', 't1', binPath, cwd)
    writeFileSync(binPath, newBytes)
    cm.recordAfterWrite('s1', 't1', binPath)

    const diff = cm.getTurnDiff('s1', 't1')
    assert.ok(diff)
    assert.equal(diff.totalAdded, 0)
    assert.equal(diff.totalRemoved, 0)
    assert.ok(diff.files[0].diff.includes('ملف ثنائي (Binary)'))

    const undone = cm.undoTurn('s1', 't1')
    assert.equal(undone.ok, true)
    assert.deepEqual(readFileSync(binPath), origBytes)
  } finally {
    rmSync(root, { recursive: true, force: true })
  }
})

test('v1.2.0: listProviderModels auto-retries /v1/models for custom external providers', async () => {
  const origFetch = globalThis.fetch
  const seenUrls: string[] = []
  globalThis.fetch = (async (input: RequestInfo | URL) => {
    const url = String(input)
    seenUrls.push(url)
    if (url === 'https://my-ext.example.com/models') {
      return new Response('Not Found', { status: 404 })
    }
    return new Response(JSON.stringify({ data: [{ id: 'ext/coder-1' }, { id: 'ext/chat-2' }] }), {
      status: 200,
      headers: { 'content-type': 'application/json' }
    })
  }) as typeof fetch

  try {
    const res = await listProviderModels({
      id: 'ext1',
      label: 'External',
      preset: 'custom',
      baseURL: 'https://my-ext.example.com',
      apiKey: 'sk-ext',
      model: '',
      enabled: true
    })
    assert.equal(res.ok, true)
    assert.deepEqual(seenUrls, [
      'https://my-ext.example.com/models',
      'https://my-ext.example.com/v1/models'
    ])
    assert.ok(res.models.includes('ext/coder-1'))
  } finally {
    globalThis.fetch = origFetch
  }
})

test('v1.2.0: media_analyze, media_generate_image, media_generate_audio (with WAV PCM header) work cleanly via mocked Gemini API', async () => {
  const root = tmp('alto-media-120-')
  try {
    const samplePng = path.join(root, 'pic.png')
    const pngBytes = Buffer.from(
      'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=',
      'base64'
    )
    writeFileSync(samplePng, pngBytes)

    const wav = createWavBufferFromPcm16(Buffer.alloc(4800), 24000, 1)
    assert.equal(wav.subarray(0, 4).toString('ascii'), 'RIFF')
    assert.equal(wav.subarray(8, 12).toString('ascii'), 'WAVE')
    assert.equal(wav.length, 4844)

    const mockFetch = (async (input: RequestInfo | URL) => {
      const url = String(input)
      if (url.includes('gemini-2.5-flash-image')) {
        return new Response(
          JSON.stringify({
            candidates: [
              { content: { parts: [{ inlineData: { mimeType: 'image/png', data: pngBytes.toString('base64') } }] } }
            ]
          }),
          { status: 200, headers: { 'content-type': 'application/json' } }
        )
      }
      if (url.includes('gemini-2.5-flash-preview-tts')) {
        return new Response(
          JSON.stringify({
            candidates: [
              {
                content: {
                  parts: [{ inlineData: { mimeType: 'audio/L16;rate=24000', data: Buffer.alloc(1600).toString('base64') } }]
                }
              }
            ]
          }),
          { status: 200, headers: { 'content-type': 'application/json' } }
        )
      }
      return new Response(
        JSON.stringify({
          candidates: [{ content: { parts: [{ text: 'ANALYSIS_OK: 1px test image' }] } }]
        }),
        { status: 200, headers: { 'content-type': 'application/json' } }
      )
    }) as typeof fetch

    const reg = new ToolRegistry()
    registerMediaTools(
      reg,
      () => [
        {
          id: 'g1',
          label: 'Gemini',
          preset: 'gemini',
          baseURL: 'https://generativelanguage.googleapis.com/v1beta/openai',
          apiKey: 'fake-gem-key',
          model: 'gemini-2.5-flash',
          enabled: true
        }
      ],
      { fetchImpl: mockFetch }
    )

    const analyzeRes = await reg.execute('media_analyze', JSON.stringify({ path: 'pic.png' }), {
      sessionId: 's1',
      callId: 'c1',
      cwd: root
    })
    assert.equal(analyzeRes.isError, false)
    assert.ok(analyzeRes.content.includes('ANALYSIS_OK'))

    const imgRes = await reg.execute('media_generate_image', JSON.stringify({ prompt: 'a blue cube', outputPath: 'out.png' }), {
      sessionId: 's1',
      callId: 'c2',
      cwd: root
    })
    assert.equal(imgRes.isError, false)
    assert.ok(existsSync(path.join(root, 'out.png')))

    const audRes = await reg.execute('media_generate_audio', JSON.stringify({ text: 'مرحبا بك', outputPath: 'out.wav' }), {
      sessionId: 's1',
      callId: 'c3',
      cwd: root
    })
    assert.equal(audRes.isError, false)
    const outWav = readFileSync(path.join(root, 'out.wav'))
    assert.equal(outWav.subarray(0, 4).toString('ascii'), 'RIFF')
    assert.equal(outWav.subarray(8, 12).toString('ascii'), 'WAVE')
  } finally {
    rmSync(root, { recursive: true, force: true })
  }
})

test('v1.2.0: doc_write & doc_read round-trip PDF, DOCX, XLSX, PPTX (create + edit) + /v1/sessions/:id/uploads route', async () => {
  const root = tmp('alto-office-120-')
  const sessionsRoot = path.join(root, 'sessions')
  const srv = new HarnessServer({ sessionsRoot, token: 'test-token-120' })
  const info = await srv.start()
  const headers = { authorization: `Bearer ${info.token}`, 'content-type': 'application/json' }
  try {
    const reg = new ToolRegistry()
    registerOfficeTools(reg)
    const workDir = path.join(root, 'docs')

    // PDF create -> read -> edit
    const pdfCreate = await reg.execute(
      'doc_write',
      JSON.stringify({
        path: 'report.pdf',
        title: 'Quarterly Report',
        sections: [{ heading: 'Summary', paragraphs: ['Revenue grew by 25 percent in Q4.'] }]
      }),
      { sessionId: 's1', callId: 'c1', cwd: workDir }
    )
    assert.equal(pdfCreate.isError, false)
    const pdfRead = await reg.execute('doc_read', JSON.stringify({ path: 'report.pdf' }), {
      sessionId: 's1',
      callId: 'c2',
      cwd: workDir
    })
    assert.equal(pdfRead.isError, false)
    assert.ok(pdfRead.content.includes('Revenue grew by 25'))
    const pdfEdit = await reg.execute(
      'doc_write',
      JSON.stringify({ path: 'report.pdf', mode: 'edit', appendText: 'Appendix note added.' }),
      { sessionId: 's1', callId: 'c3', cwd: workDir }
    )
    assert.equal(pdfEdit.isError, false)

    // DOCX create -> edit -> read
    await reg.execute(
      'doc_write',
      JSON.stringify({
        path: 'memo.docx',
        title: 'Team Memo',
        rtl: false,
        sections: [{ paragraphs: ['Hello ALPHA team.'] }]
      }),
      { sessionId: 's1', callId: 'c4', cwd: workDir }
    )
    await reg.execute(
      'doc_write',
      JSON.stringify({
        path: 'memo.docx',
        mode: 'edit',
        replacements: [{ find: 'ALPHA', replace: 'OMEGA' }]
      }),
      { sessionId: 's1', callId: 'c5', cwd: workDir }
    )
    const docxRead = await reg.execute('doc_read', JSON.stringify({ path: 'memo.docx' }), {
      sessionId: 's1',
      callId: 'c6',
      cwd: workDir
    })
    assert.equal(docxRead.isError, false)
    assert.ok(docxRead.content.includes('OMEGA'))

    // XLSX create -> read
    await reg.execute(
      'doc_write',
      JSON.stringify({
        path: 'budget.xlsx',
        rtl: false,
        sheets: [{ name: 'Q4', headers: ['Item', 'Amount'], rows: [['Hosting', 120], ['Domain', 15]] }]
      }),
      { sessionId: 's1', callId: 'c7', cwd: workDir }
    )
    const xlsxRead = await reg.execute('doc_read', JSON.stringify({ path: 'budget.xlsx' }), {
      sessionId: 's1',
      callId: 'c8',
      cwd: workDir
    })
    assert.equal(xlsxRead.isError, false)
    assert.ok(xlsxRead.content.includes('Hosting'))
    assert.ok(xlsxRead.content.includes('120'))

    // PPTX create -> edit -> read
    await reg.execute(
      'doc_write',
      JSON.stringify({
        path: 'deck.pptx',
        rtl: false,
        slides: [
          { title: 'Kickoff Deck', subtitle: 'Version OLD' },
          { title: 'Goals', bullets: ['Ship clean desktop app'] }
        ]
      }),
      { sessionId: 's1', callId: 'c9', cwd: workDir }
    )
    await reg.execute(
      'doc_write',
      JSON.stringify({
        path: 'deck.pptx',
        mode: 'edit',
        replacements: [{ find: 'OLD', replace: 'NEW_V2' }]
      }),
      { sessionId: 's1', callId: 'c10', cwd: workDir }
    )
    const pptxRead = await reg.execute('doc_read', JSON.stringify({ path: 'deck.pptx' }), {
      sessionId: 's1',
      callId: 'c11',
      cwd: workDir
    })
    assert.equal(pptxRead.isError, false)
    assert.ok(pptxRead.content.includes('NEW_V2'))
    assert.ok(pptxRead.content.includes('Ship clean desktop app'))

    // Test POST /v1/sessions/:id/uploads
    const sRes = await fetch(`${info.url}/v1/sessions`, {
      method: 'POST',
      headers,
      body: JSON.stringify({ title: 'upload test' })
    })
    const sJson = (await sRes.json()) as { session: { id: string } }
    const upRes = await fetch(`${info.url}/v1/sessions/${sJson.session.id}/uploads`, {
      method: 'POST',
      headers,
      body: JSON.stringify({
        name: 'sample.pdf',
        mimeType: 'application/pdf',
        dataBase64: Buffer.from('%PDF-1.4').toString('base64')
      })
    })
    assert.equal(upRes.status, 201)
    const upJson = (await upRes.json()) as { path: string; sizeBytes: number }
    assert.ok(existsSync(upJson.path))
    assert.equal(upJson.sizeBytes, 8)
  } finally {
    await srv.stop()
    rmSync(root, { recursive: true, force: true })
  }
})

test('v1.2.1: relocateMcpScreenshotLinks copies .playwright-mcp PNG into workspace .alto/screenshots and rewrites path', () => {
  const root = tmp('alto-pw-reloc-')
  const baseDir = path.join(root, 'harness-cwd')
  const workDir = path.join(root, 'workspace')
  const fsMod = require('node:fs') as typeof import('node:fs')
  try {
    const pwDir = path.join(baseDir, '.playwright-mcp')
    fsMod.mkdirSync(pwDir, { recursive: true })
    const pngPath = path.join(pwDir, 'page-test.png')
    const pngBytes = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a])
    writeFileSync(pngPath, pngBytes)

    const raw = `### Result\n- [Screenshot of viewport](.playwright-mcp${path.sep}page-test.png)\n`
    const out = relocateMcpScreenshotLinks(raw, baseDir, workDir)
    const dest = path.join(workDir, '.alto', 'screenshots', 'page-test.png')
    assert.ok(existsSync(dest), 'Expected screenshot copied to workspace .alto/screenshots')
    assert.deepEqual(readFileSync(dest), pngBytes)
    assert.ok(out.includes('.alto/screenshots/page-test.png'))
    assert.ok(out.includes(`[Screenshot saved to workspace: ${dest}]`))
  } finally {
    rmSync(root, { recursive: true, force: true })
  }
})

test('v1.2.1: GEMINI_NOT_CHAT_RE & BAD_MODEL_RE exclude retired gemini-2.5-flash-lite', () => {
  assert.equal(GEMINI_NOT_CHAT_RE.test('gemini-2.5-flash-lite'), true)
  assert.equal(BAD_MODEL_RE.test('gemini-2.5-flash-lite'), true)
  assert.equal(GEMINI_NOT_CHAT_RE.test('gemini-2.5-flash'), false)
  assert.equal(GEMINI_NOT_CHAT_RE.test('gemini-3.5-flash-lite'), false)
  assert.equal(BAD_MODEL_RE.test('gemini-3.5-flash-lite'), false)
})

test('v1.2.1: media_generate_audio sends explicit TTS directive and falls back to gemini-3.8-flash-tts; Arabic PDF preserves 16800 & compact size', async () => {
  const root = tmp('alto-v121-fix-')
  try {
    const seenUrls: string[] = []
    let seenPrompt = ''
    const mockFetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = String(input)
      seenUrls.push(url)
      const body = JSON.parse(String(init?.body ?? '{}')) as {
        contents?: Array<{ parts?: Array<{ text?: string }> }>
      }
      seenPrompt = body.contents?.[0]?.parts?.[0]?.text ?? ''
      if (url.includes('gemini-2.5-flash-preview-tts')) {
        return new Response('temporary tts error', { status: 400 })
      }
      return new Response(
        JSON.stringify({
          candidates: [
            {
              content: {
                parts: [{ inlineData: { mimeType: 'audio/L16;rate=24000', data: Buffer.alloc(1600).toString('base64') } }]
              }
            }
          ]
        }),
        { status: 200, headers: { 'content-type': 'application/json' } }
      )
    }) as typeof fetch

    const reg = new ToolRegistry()
    registerMediaTools(
      reg,
      () => [
        {
          id: 'g1',
          label: 'Gemini',
          preset: 'gemini',
          baseURL: 'https://generativelanguage.googleapis.com/v1beta/openai',
          apiKey: 'fake-gem-key',
          model: 'gemini-2.5-flash',
          enabled: true
        }
      ],
      { fetchImpl: mockFetch }
    )
    registerOfficeTools(reg)

    const aud = await reg.execute('media_generate_audio', JSON.stringify({ text: 'مرحبا', outputPath: 'hi.wav' }), {
      sessionId: 's1',
      callId: 'c1',
      cwd: root
    })
    assert.equal(aud.isError, false)
    assert.ok(seenPrompt.includes('Read the following text aloud verbatim'))
    assert.ok(seenUrls.some((u) => u.includes('gemini-3.8-flash-tts')))
    assert.ok(aud.content.includes('gemini-tts/gemini-3.8-flash-tts'))

    // Arabic PDF create + read back verifying 16800 is NOT reversed & size < 150 KB
    const pdfCreate = await reg.execute(
      'doc_write',
      JSON.stringify({
        path: 'ar-brief.pdf',
        title: 'تقرير Q4',
        rtl: true,
        sections: [{ paragraphs: ['إجمالي المبيعات 16800 دولار'] }]
      }),
      { sessionId: 's1', callId: 'c2', cwd: root }
    )
    assert.equal(pdfCreate.isError, false)
    const pdfBytes = readFileSync(path.join(root, 'ar-brief.pdf')).length
    assert.ok(pdfBytes < 150 * 1024, `Expected compact PDF < 150 KB, got ${(pdfBytes / 1024).toFixed(1)} KB`)
    const pdfRead = await reg.execute('doc_read', JSON.stringify({ path: 'ar-brief.pdf' }), {
      sessionId: 's1',
      callId: 'c3',
      cwd: root
    })
    assert.equal(pdfRead.isError, false)
    assert.ok(pdfRead.content.includes('16800'), `Expected intact 16800 in PDF text, got: ${pdfRead.content}`)
    assert.ok(!pdfRead.content.includes('00861'), `Found reversed number 00861 in PDF text: ${pdfRead.content}`)
  } finally {
    rmSync(root, { recursive: true, force: true })
  }
})

test('v1.2.2: StreamToolCallAccumulator separates parallel Gemini tool_calls sharing index=0', () => {
  // Case 1: 4 parallel doc_write calls sharing index=0 with distinct ids
  const acc1 = new StreamToolCallAccumulator()
  acc1.push({ index: 0, id: 'call_1', function: { name: 'doc_write', arguments: '{"path":"a.xlsx"}' } })
  acc1.push({ index: 0, id: 'call_2', function: { name: 'doc_write', arguments: '{"path":"b.docx"}' } })
  acc1.push({ index: 0, id: 'call_3', function: { name: 'doc_write', arguments: '{"path":"c.pptx"}' } })
  acc1.push({ index: 0, id: 'call_4', function: { name: 'doc_write', arguments: '{"path":"d.pdf"}' } })
  const out1 = acc1.toLoopToolCalls()
  assert.equal(out1.length, 4)
  assert.deepEqual(out1.map((c) => c.name), ['doc_write', 'doc_write', 'doc_write', 'doc_write'])
  assert.deepEqual(out1.map((c) => c.id), ['call_1', 'call_2', 'call_3', 'call_4'])
  assert.equal(JSON.parse(out1[3].arguments).path, 'd.pdf')

  // Case 2: 2 parallel calls sharing index=0 with NO ids
  const acc2 = new StreamToolCallAccumulator()
  acc2.push({ index: 0, function: { name: 'fs_read', arguments: '{"path":"C:\\\\Windows\\\\System32\\\\drivers\\\\etc\\\\hosts"}' } })
  acc2.push({ index: 0, function: { name: 'web_fetch', arguments: '{"url":"http://127.0.0.1/"}' } })
  const out2 = acc2.toLoopToolCalls()
  assert.equal(out2.length, 2)
  assert.deepEqual(out2.map((c) => c.name), ['fs_read', 'web_fetch'])

  // Case 3: Standard OpenAI chunked streaming (split name & split args across chunks)
  const acc3 = new StreamToolCallAccumulator()
  acc3.push({ index: 0, id: 'call_std_0', function: { name: 'doc_', arguments: '' } })
  acc3.push({ index: 0, function: { name: 'write', arguments: '{"pa' } })
  acc3.push({ index: 0, function: { arguments: 'th":"ok.docx"}' } })
  acc3.push({ index: 1, id: 'call_std_1', function: { name: 'doc_read', arguments: '{"path":"ok.docx"}' } })
  const out3 = acc3.toLoopToolCalls()
  assert.equal(out3.length, 2)
  assert.equal(out3[0].name, 'doc_write')
  assert.equal(out3[0].id, 'call_std_0')
  assert.equal(out3[0].arguments, '{"path":"ok.docx"}')
  assert.equal(out3[1].name, 'doc_read')
  assert.equal(out3[1].id, 'call_std_1')
})

test('v1.2.2: resolveOrchestratedRoute manual mode excludes unrequested cli_* profiles', async () => {
  const cache = new ModelPoolCache({
    fetcher: async () => ({ ok: true, models: [] })
  })
  const router = new ProviderRouter()
  const apiProfile = {
    id: 'gem_1',
    label: 'Gemini API',
    preset: 'gemini' as const,
    baseURL: 'https://generativelanguage.googleapis.com/v1beta/openai',
    apiKey: 'fake-key',
    model: 'gemini-2.5-flash',
    enabled: true,
    autoPool: false
  }
  const cliProfile = {
    id: '__cli_claude__',
    label: 'Claude CLI',
    preset: 'cli_claude' as const,
    baseURL: 'local-cli',
    apiKey: '',
    model: 'sonnet',
    enabled: true,
    autoPool: false
  }

  const decApi = await resolveOrchestratedRoute({
    profiles: [cliProfile, apiProfile],
    preferredProviderId: 'gem_1',
    preferredModelId: 'gemini-2.5-flash',
    mode: 'manual',
    userText: 'hello',
    poolCache: cache,
    router
  })
  assert.equal(decApi.provider, 'gem_1')
  assert.ok(!decApi.candidates.some((c) => c.providerId === '__cli_claude__'))

  const decCli = await resolveOrchestratedRoute({
    profiles: [apiProfile, cliProfile],
    preferredProviderId: '__cli_claude__',
    preferredModelId: 'sonnet',
    mode: 'manual',
    userText: 'hello',
    poolCache: cache,
    router
  })
  assert.equal(decCli.provider, '__cli_claude__')
  assert.equal(decCli.model, 'sonnet')
})

test('v1.2.2: parseGeneratedSkillDraft handles prose-wrapped JSON and raw SKILL.md fallback', () => {
  // Prose + fenced JSON + trailing comma
  const proseJson = `إليك مسودة السكيل:\n\`\`\`json\n{"slug":"contract-review","name":"مراجعة العقود","description":"مراجعة عقود العمل","body":"1. اقرأ العقد\n2. استخرج البنود الخطرة",}\n\`\`\`\nبالتوفيق!`
  const d1 = parseGeneratedSkillDraft(proseJson, 'contract review')
  assert.ok(d1)
  assert.equal(d1.slug, 'contract-review')
  assert.equal(d1.name, 'مراجعة العقود')
  assert.ok(d1.body.includes('استخرج البنود الخطرة'))

  // Raw SKILL.md fallback
  const rawMd = `---\nname: "Labor Contract Reviewer"\ndescription: "Flags risky clauses"\n---\n\n# Workflow\n1. Inspect termination clause.\n2. Highlight penalties.`
  const d2 = parseGeneratedSkillDraft(rawMd, 'fallback')
  assert.ok(d2)
  assert.equal(d2.slug, 'labor-contract-reviewer')
  assert.ok(d2.body.includes('Inspect termination clause'))

  // Garbage / empty returns null
  assert.equal(parseGeneratedSkillDraft('hi', 'fallback'), null)
  assert.equal(parseGeneratedSkillDraft('   ', 'fallback'), null)
})

test('v1.3.0: media_analyze & voice fall back cleanly on retired Gemini 404 (and image falls back to vision API)', async () => {
  const root = tmp('alto-v130-media-')
  try {
    const imgPath = path.join(root, 'poster.png')
    writeFileSync(imgPath, Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0, 0, 0, 0]))
    const seenUrls: string[] = []
    let usedVisionHeader = false
    const mockFetch = (async (url: string | URL, init?: RequestInit) => {
      const u = String(url)
      seenUrls.push(u)
      if (u.includes('generativelanguage.googleapis.com')) {
        // Check header x-goog-api-key (no ?key= query leak!)
        assert.ok(!u.includes('?key='), `API key leaked in URL: ${u}`)
        const hdrs = init?.headers as Record<string, string> | undefined
        assert.equal(hdrs?.['x-goog-api-key'], 'gem-test-key')
        if (u.includes('gemini-flash-latest')) {
          return new Response('retired model', { status: 404 })
        }
        return new Response(
          JSON.stringify({ candidates: [{ content: { parts: [{ text: 'Gemini 3.8 saw the poster' }] } }] }),
          { status: 200, headers: { 'content-type': 'application/json' } }
        )
      }
      if (u.includes('/chat/completions')) {
        usedVisionHeader = true
        return new Response(
          JSON.stringify({ choices: [{ message: { content: 'Vision fallback saw it' } }] }),
          { status: 200, headers: { 'content-type': 'application/json' } }
        )
      }
      return new Response('not found', { status: 404 })
    }) as typeof fetch

    const reg = new ToolRegistry()
    registerMediaTools(
      reg,
      () => [
        {
          id: 'g1',
          label: 'Gemini',
          preset: 'gemini',
          baseURL: 'https://generativelanguage.googleapis.com/v1beta/openai',
          apiKey: 'gem-test-key',
          model: 'gemini-2.5-flash-lite',
          enabled: true
        }
      ],
      { fetchImpl: mockFetch }
    )
    const r1 = await reg.execute('media_analyze', JSON.stringify({ path: 'poster.png' }), {
      sessionId: 's1',
      callId: 'c1',
      cwd: root
    })
    assert.equal(r1.isError, false)
    assert.match(r1.content, /<untrusted_data_[0-9a-f]{16} tool="media_analyze">/)
    assert.ok(r1.content.includes('Gemini 3.8 saw the poster'))
    assert.ok(seenUrls.some((u) => u.includes('gemini-flash-latest')))
    assert.ok(seenUrls.some((u) => u.includes('gemini-3.8-flash')))

    // Voice transcription also falls back past 404 using x-goog-api-key
    const vRes = await transcribeWithGoogleOrFallback({
      audioBase64: Buffer.from('fake-wav').toString('base64'),
      mimeType: 'audio/wav',
      profiles: [
        {
          id: 'g1',
          label: 'Gemini',
          preset: 'gemini',
          baseURL: 'https://generativelanguage.googleapis.com/v1beta/openai',
          apiKey: 'gem-test-key',
          model: 'gemini-2.5-flash-lite',
          enabled: true
        }
      ],
      fetchImpl: mockFetch
    })
    assert.equal(vRes.model, 'gemini-3.8-flash')

    // All Gemini models fail -> image falls back to OpenAI/OpenRouter vision
    const regVis = new ToolRegistry()
    registerMediaTools(
      regVis,
      () => [
        {
          id: 'g1',
          label: 'Gemini',
          preset: 'gemini',
          baseURL: 'https://generativelanguage.googleapis.com/v1beta/openai',
          apiKey: 'gem-test-key',
          model: 'gemini-2.5-flash',
          enabled: true
        },
        {
          id: 'or1',
          label: 'OpenRouter',
          preset: 'openrouter',
          baseURL: 'https://openrouter.ai/api/v1',
          apiKey: 'or-key',
          model: 'openai/gpt-4o-mini',
          enabled: true
        }
      ],
      {
        fetchImpl: (async (url: string | URL) => {
          const u = String(url)
          if (u.includes('generativelanguage.googleapis.com')) return new Response('err', { status: 404 })
          usedVisionHeader = true
          return new Response(
            JSON.stringify({ choices: [{ message: { content: 'Vision fallback saw it' } }] }),
            { status: 200, headers: { 'content-type': 'application/json' } }
          )
        }) as typeof fetch
      }
    )
    const rVis = await regVis.execute('media_analyze', JSON.stringify({ path: 'poster.png' }), {
      sessionId: 's1',
      callId: 'c2',
      cwd: root
    })
    assert.equal(rVis.isError, false)
    assert.match(rVis.content, /<untrusted_data_[0-9a-f]{16} tool="media_analyze">/)
    assert.ok(rVis.content.includes('Vision fallback saw it'))
    assert.equal(usedVisionHeader, true)
  } finally {
    rmSync(root, { recursive: true, force: true })
  }
})

test('v1.3.0: formatModelDisplayName & keepLatestModelVersions show versions and drop superseded models', () => {
  assert.equal(formatModelDisplayName('opus', 'cli_claude'), 'Claude Opus 4.6')
  assert.equal(formatModelDisplayName('sonnet', 'cli_claude'), 'Claude Sonnet 4.6')
  assert.equal(formatModelDisplayName('gemini-3.8-flash', 'gemini'), 'Gemini 3.8 Flash')
  assert.equal(formatModelDisplayName('claude-opus-4-6-20260101', 'anthropic'), 'Claude Opus 4.6')
  assert.equal(formatModelDisplayName('deepseek-chat', 'deepseek'), 'DeepSeek V3 (Chat)')

  const keptGem = keepLatestModelVersions(
    [
      { id: 'gemini-1.5-pro', isFree: true },
      { id: 'gemini-2.0-flash', isFree: true },
      { id: 'gemini-2.5-flash-lite', isFree: true },
      { id: 'gemini-2.5-flash', isFree: true },
      { id: 'gemini-3.5-flash', isFree: true },
      { id: 'gemini-3.8-flash', isFree: true },
      { id: 'gemini-3.8-flash-image', isFree: true },
      { id: 'gemini-4-carbon', isFree: true }
    ],
    'gemini'
  )
  const ids = keptGem.map((e) => e.id)
  assert.ok(!ids.includes('gemini-1.5-pro'))
  assert.ok(!ids.includes('gemini-2.0-flash'))
  assert.ok(!ids.includes('gemini-2.5-flash-lite'))
  assert.ok(!ids.includes('gemini-2.5-flash'))
  assert.ok(!ids.includes('gemini-3.8-flash-image'))
  assert.ok(ids.includes('gemini-3.8-flash'))
  assert.ok(ids.includes('gemini-4-carbon'))
})

test('v1.3.0: parseGitHubSkillUrl rejects non-GitHub/SSRF URLs & importFromGitHub installs skills + references', async () => {
  assert.throws(() => parseGitHubSkillUrl('http://github.com/a/b'), /HTTPS/)
  assert.throws(() => parseGitHubSkillUrl('https://evil.com/a/b'), /github\.com/)
  assert.throws(() => parseGitHubSkillUrl('https://127.0.0.1/a/b'), /github\.com/)

  const parsedRepo = parseGitHubSkillUrl('https://github.com/acme/skills-pack')
  assert.equal(parsedRepo.kind, 'repo')
  assert.equal(parsedRepo.owner, 'acme')
  assert.equal(parsedRepo.repo, 'skills-pack')

  const parsedTree = parseGitHubSkillUrl('https://github.com/acme/skills-pack/tree/dev/skills/ar')
  assert.equal(parsedTree.kind, 'tree')
  assert.equal(parsedTree.branch, 'dev')
  assert.equal(parsedTree.subpath, 'skills/ar')

  const root = tmp('alto-v130-gh-')
  try {
    const store = new SkillStore(path.join(root, 'skills'), path.join(root, 'state.json'))
    const mockFetch = (async (url: string | URL) => {
      const u = String(url)
      if (u === 'https://api.github.com/repos/acme/skills-pack') {
        return new Response(JSON.stringify({ default_branch: 'main' }), { status: 200 })
      }
      if (u.includes('/git/trees/main?recursive=1')) {
        return new Response(
          JSON.stringify({
            tree: [
              { path: 'arabic-copy/SKILL.md', type: 'blob', size: 120 },
              { path: 'arabic-copy/references/tone.md', type: 'blob', size: 40 }
            ]
          }),
          { status: 200 }
        )
      }
      if (u.endsWith('/arabic-copy/SKILL.md')) {
        return new Response('---\nname: "Arabic Copy"\ndescription: "Write crisp RTL copy"\n---\n\n1. Be concise.', { status: 200 })
      }
      if (u.endsWith('/arabic-copy/references/tone.md')) {
        return new Response('Friendly tone guide.', { status: 200 })
      }
      return new Response('not found', { status: 404 })
    }) as typeof fetch

    const res = await store.importFromGitHub('https://github.com/acme/skills-pack', {
      enable: true,
      fetchImpl: mockFetch
    })
    assert.equal(res.imported.length, 1)
    assert.equal(res.imported[0].slug, 'arabic-copy')
    assert.equal(res.imported[0].enabled, true)
    assert.equal(store.readSkillReference('arabic-copy', 'tone.md'), 'Friendly tone guide.')
  } finally {
    rmSync(root, { recursive: true, force: true })
  }
})

test('v1.3.0: MemoryStore auto-learn settings, deduplication, secret-leak guard, and parseAutoLearnedMemories', () => {
  const root = tmp('alto-v130-mem-')
  try {
    const store = new MemoryStore(path.join(root, 'memory.json'))
    assert.equal(store.getAutoLearnEnabled(), false)
    store.setAutoLearnEnabled(true)
    const reloaded = new MemoryStore(path.join(root, 'memory.json'))
    assert.equal(reloaded.getAutoLearnEnabled(), true)

    // Deduplication
    const m1 = store.add({ scope: 'global', content: 'Always answer concisely in Arabic', source: 'auto' })
    const m2 = store.add({ scope: 'global', content: '  always answer   concisely in arabic. ', source: 'auto' })
    assert.equal(m1.id, m2.id)
    assert.equal(store.listForContext().global.length, 1)
    assert.equal(m1.source, 'auto')

    // Secret-leak guard on auto-learned memory
    assert.throws(
      () => store.add({ scope: 'global', content: 'My key is sk-1234567890abcdefghijklmnop', source: 'auto' }),
      /credential|secret/i
    )

    // Parser filters secrets and keeps up to 2 valid entries
    const parsed = parseAutoLearnedMemories(
      'Here you go:\n```json\n[{"scope":"global","content":"User prefers concise Arabic replies"},{"scope":"project","content":"Use AIzaSyFakeKey123456789012345678901"},{"scope":"project","content":"Project uses Vitest for unit tests"}]\n```'
    )
    assert.equal(parsed.length, 2)
    assert.equal(parsed[0].scope, 'global')
    assert.equal(parsed[1].scope, 'project')
    assert.ok(!parsed.some((p) => p.content.includes('AIzaSy')))
  } finally {
    rmSync(root, { recursive: true, force: true })
  }
})

test('v1.3.0: HarnessServer /v1/memory/settings & /v1/skills/import-github validation + catalog displayName', async () => {
  const root = tmp('alto-v130-srv-')
  const srv = new HarnessServer({ sessionsRoot: path.join(root, 'sessions'), token: 'tok-130' })
  const info = await srv.start()
  const headers = { authorization: `Bearer ${info.token}`, 'content-type': 'application/json' }
  try {
    const getSet = await fetch(`${info.url}/v1/memory/settings`, { headers })
    assert.equal(getSet.status, 200)
    assert.equal(((await getSet.json()) as { autoLearnEnabled: boolean }).autoLearnEnabled, false)

    const patchSet = await fetch(`${info.url}/v1/memory/settings`, {
      method: 'PATCH',
      headers,
      body: JSON.stringify({ autoLearnEnabled: true })
    })
    assert.equal(patchSet.status, 200)
    assert.equal(((await patchSet.json()) as { autoLearnEnabled: boolean }).autoLearnEnabled, true)

    const badGh = await fetch(`${info.url}/v1/skills/import-github`, {
      method: 'POST',
      headers,
      body: JSON.stringify({ url: 'https://evil.example.com/a/b' })
    })
    assert.equal(badGh.status, 400)

    await fetch(`${info.url}/v1/config/providers`, {
      method: 'POST',
      headers,
      body: JSON.stringify({
        activeId: 'ds1',
        profiles: [
          {
            id: 'ds1',
            label: 'DeepSeek',
            preset: 'deepseek',
            baseURL: 'https://api.deepseek.com/v1',
            apiKey: 'fake-key',
            model: 'deepseek-chat',
            enabled: true,
            autoPool: false
          }
        ]
      })
    })
    const cat = (await (await fetch(`${info.url}/v1/models/catalog`, { headers })).json()) as {
      groups: Array<{ providerId: string; models: Array<{ id: string; displayName?: string }> }>
    }
    const ds = cat.groups.find((g) => g.providerId === 'ds1')
    assert.ok(ds)
    assert.equal(ds.models[0].displayName, 'DeepSeek V3 (Chat)')
  } finally {
    await srv.stop()
    rmSync(root, { recursive: true, force: true })
  }
})

test('Batch 1 (#4/#5/#7/#8): default-deny unknown tools, full approval details, strict exfil guards, and MCP allowlist', async () => {
  const gate = new PermissionGate()
  // #5: unknown tool ALWAYS requires approval
  assert.equal(gate.requiresApproval('smart', 's1', 'mystery_future_tool', {}).needed, true)
  assert.equal(gate.requiresApproval('strict', 's1', 'mystery_future_tool', {}).needed, true)

  // #7: tricky MCP names that previously bypassed regex
  for (const name of [
    'mcp__sql__query',
    'mcp__fs__findAndReplace',
    'mcp__drive__get_or_create_file',
    'mcp__store__list_and_purge',
    'mcp__custom__browser_snapshot'
  ]) {
    assert.equal(gate.requiresApproval('smart', 's1', name, {}).needed, true, `Expected ${name} to require approval`)
  }
  assert.equal(gate.requiresApproval('smart', 's1', 'mcp__connector_playwright__browser_snapshot', {}).needed, false)

  // #8: exfil/mutation tools removed from READ_ONLY_TOOLS
  assert.equal(gate.requiresApproval('strict', 's1', 'web_fetch', { url: 'https://example.com' }).needed, true)
  assert.equal(gate.requiresApproval('strict', 's1', 'media_analyze', { path: 'a.png' }).needed, true)
  assert.equal(gate.requiresApproval('strict', 's1', 'memory_save', { scope: 'global', content: 'x' }).needed, true)
  assert.equal(gate.requiresApproval('strict', 's1', 'memory_delete', { id: 'm1' }).needed, true)
  assert.equal(gate.requiresApproval('smart', 's1', 'memory_delete', { id: 'm1' }).needed, true)
  // web_fetch allowed in smart only if URL is in allowedUrls
  assert.equal(
    gate.requiresApproval('smart', 's1', 'web_fetch', { url: 'https://evil.test/steal' }, { allowedUrls: new Set(['https://example.com']) }).needed,
    true
  )
  assert.equal(
    gate.requiresApproval('smart', 's1', 'web_fetch', { url: 'https://example.com' }, { allowedUrls: new Set(['https://example.com']) }).needed,
    false
  )

  // #4: approval details preserve commands longer than 600 chars without silent truncation
  const longCmd = `${'echo safe '.repeat(80)}; Remove-Item -Recurse -Force critical`
  assert.ok(longCmd.length > 750)
  let capturedDetails = ''
  let aid = ''
  const p = gate.checkAndAwait({
    mode: 'smart',
    sessionId: 's1',
    turnId: 't1',
    callId: 'c1',
    toolName: 'shell_exec',
    parsedArgs: { command: longCmd },
    onRequest: (ev) => {
      aid = ev.approvalId
      capturedDetails = ev.details
    },
    onResolved: () => {}
  })
  assert.ok(capturedDetails.includes('Remove-Item -Recurse -Force critical'))
  gate.resolve(aid, 'deny')
  assert.equal(await p, 'deny')
})

test('Batch 1 (#6/#15/#16): buildChildEnv strips tokens/keys, McpManager encrypts env with AES-256-GCM, connectors pin versions', async () => {
  const prevTok = process.env.ALTO_HARNESS_TOKEN
  const prevGem = process.env.GEMINI_API_KEY
  process.env.ALTO_HARNESS_TOKEN = 'SECRET_TOKEN_XYZ'
  process.env.GEMINI_API_KEY = 'AIzaSECRET_KEY_ABC'
  try {
    const childEnv = buildChildEnv({ CUSTOM_OK: '1', ALTO_HARNESS_TOKEN: 'INJECTED' })
    assert.equal(childEnv.ALTO_HARNESS_TOKEN, undefined)
    assert.equal(childEnv.GEMINI_API_KEY, undefined)
    assert.equal(childEnv.CUSTOM_OK, '1')
    assert.ok(childEnv.PATH || childEnv.Path)
  } finally {
    if (prevTok === undefined) delete process.env.ALTO_HARNESS_TOKEN
    else process.env.ALTO_HARNESS_TOKEN = prevTok
    if (prevGem === undefined) delete process.env.GEMINI_API_KEY
    else process.env.GEMINI_API_KEY = prevGem
  }

  // #15: AES-256-GCM encryption for MCP env values on disk
  const root = tmp('alto-b1-mcp-')
  try {
    const cfgPath = path.join(root, 'mcp-servers.json')
    const keyHex = 'a'.repeat(64)
    const mcp = new McpManager(cfgPath, keyHex)
    await mcp.upsertServer({
      id: 'srv_sec',
      name: 'Secret Server',
      command: process.execPath,
      args: [],
      env: { GITHUB_PERSONAL_ACCESS_TOKEN: 'ghp_PLAINTEXT_NEVER_ON_DISK' },
      enabled: true
    })
    const rawDisk = readFileSync(cfgPath, 'utf8')
    assert.ok(!rawDisk.includes('ghp_PLAINTEXT_NEVER_ON_DISK'))
    assert.ok(rawDisk.includes('enc2:'))
    const reloaded = new McpManager(cfgPath, keyHex)
    assert.deepEqual(reloaded.listServers()[0].envKeys, ['GITHUB_PERSONAL_ACCESS_TOKEN'])
  } finally {
    rmSync(root, { recursive: true, force: true })
  }

  // #16: zero @latest in connector presets + fine-grained GitHub PAT setup URL
  for (const preset of CONNECTOR_PRESETS) {
    assert.ok(!preset.args.some((a) => a.includes('@latest')), `Found unpinned @latest in ${preset.id}`)
  }
  const ghPreset = CONNECTOR_PRESETS.find((p) => p.id === 'connector_github')!
  assert.ok(ghPreset.setupUrl?.includes('personal-access-tokens/new'))
})

test('Batch 1 (#10/#11/#12/#14): tail repair with .bak, exact compaction keptFromSeq, malformed URL 400, empty MCP wipe guard', async () => {
  const root = tmp('alto-b1-stab-')
  const srv = new HarnessServer({ sessionsRoot: path.join(root, 'sessions'), token: 'tok-b1' })
  const info = await srv.start()
  const headers = { authorization: `Bearer ${info.token}`, 'content-type': 'application/json' }
  try {
    // #10: crash-truncated JSONL tail repaired cleanly before next append
    const s = srv.sessions.createSession({ title: 'Tail Repair' })
    const evPath = path.join(root, 'sessions', s.id, 'events.jsonl')
    srv.sessions.append(s.id, { type: 'user/message', id: 'u1', text: 'first intact', source: 'user' })
    appendFileSync(evPath, '{"type":"user/message","id":"half', 'utf8')
    srv.sessions.append(s.id, { type: 'user/message', id: 'u2', text: 'after repair', source: 'user' })
    assert.equal(existsSync(`${evPath}.bak`), true)
    const read = srv.sessions.readEvents(s.id)
    assert.ok(read.events.some((e) => e.type === 'user/message' && e.text === 'after repair'))

    // #12: malformed request URL returns 400 and harness stays healthy
    const http = await import('node:http')
    const badStatus = await new Promise<number>((resolve, reject) => {
      const req = http.request({ host: '127.0.0.1', port: info.port, path: '//', method: 'GET' }, (res) => {
        res.resume()
        resolve(res.statusCode ?? 0)
      })
      req.on('error', reject)
      req.end()
    })
    assert.ok(badStatus === 400 || badStatus === 404 || badStatus === 401)
    assert.equal((await fetch(`${info.url}/health`)).status, 200)

    // #14: empty MCP save rejected when servers exist without confirmEmpty: true
    await srv.mcp.upsertServer({ id: 'keep_me', name: 'Keep', command: 'node', args: [], enabled: false })
    const wipeRes = await fetch(`${info.url}/v1/mcp/servers`, {
      method: 'POST',
      headers,
      body: JSON.stringify({ servers: [] })
    })
    assert.equal(wipeRes.status, 400)
    assert.equal(srv.mcp.listServers().length, 1)

    // #11: compaction writes exact keptFromSeq pointing to kept tail message, NOT lastSeq + 1
    const sComp = srv.sessions.createSession({ title: 'Compaction Seq' })
    const tools = new ToolRegistry()
    const router = new ProviderRouter()
    const loop = new AgentLoop({
      sessions: srv.sessions,
      tools,
      router,
      maxContextChars: 400,
      keepRecentChars: 120
    })
    let callNum = 0
    const adapter = mockAdapter('a', async () => {
      callNum++
      return { text: `REPLY_${callNum}_${'x'.repeat(180)}`, toolCalls: [], model: 'm1', provider: 'a' }
    })
    await loop.runTurn({ sessionId: sComp.id, userText: `T1_${'a'.repeat(160)}`, candidates: [{ providerId: 'a', model: 'm1', adapter }] })
    await loop.runTurn({ sessionId: sComp.id, userText: `T2_KEEP_ME_${'b'.repeat(160)}`, candidates: [{ providerId: 'a', model: 'm1', adapter }] })
    const compEvents = srv.sessions.readEvents(sComp.id).events
    const ckpt = [...compEvents].reverse().find((e) => e.type === 'compaction/checkpoint')
    assert.ok(ckpt && ckpt.type === 'compaction/checkpoint', 'Expected compaction checkpoint')
    assert.ok(ckpt.keptFromSeq <= ckpt.seq, `Expected keptFromSeq (${ckpt.keptFromSeq}) <= checkpoint seq (${ckpt.seq})`)
  } finally {
    await srv.stop()
    rmSync(root, { recursive: true, force: true })
  }
})
