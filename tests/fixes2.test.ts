// Second round: CLI approvals, isolation, interrupted chats, model loops, search, design options.
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import test from 'node:test'
import { AgentLoop } from '../src/harness/agent-loop'
import { decideCliTool, startApprovalHook } from '../src/harness/cli-approval'
import { registerCoreTools } from '../src/harness/builtin-tools'
import { NotebookManager } from '../src/harness/notebook'
import { PermissionGate } from '../src/harness/permissions'
import { ProviderRouter } from '../src/harness/providers'
import { SessionStore } from '../src/harness/session-store'
import { HarnessServer } from '../src/harness/server'
import { ToolRegistry } from '../src/harness/tools'
import { buildClaudeArgs, buildCodexArgs, buildGeminiArgs, runCliProcess } from '../src/harness/cli-providers'

const mkTmp = (p: string): string => fs.mkdtempSync(path.join(os.tmpdir(), p))

test('a CLI shell command or write goes through the same approval gate as native tools', async () => {
  const cwd = mkTmp('alto-gate-')
  const asked: Array<[string, Record<string, unknown>]> = []
  const ask = async (tool: string, args: Record<string, unknown>): Promise<boolean> => {
    asked.push([tool, args])
    return false
  }
  const rm = await decideCliTool('Bash', { command: 'rm notes.txt' }, cwd, ask)
  assert.equal(rm.allow, false)
  assert.deepEqual(asked[0], ['shell_exec', { command: 'rm notes.txt' }])
  await decideCliTool('Write', { file_path: path.join(cwd, 'a.txt'), content: 'x' }, cwd, ask)
  assert.equal(asked[1][0], 'fs_write')
  const escape = await decideCliTool('Write', { file_path: path.join(cwd, '..', 'out.txt') }, cwd, ask)
  assert.equal(escape.allow, false)
  assert.equal(asked.length, 2, 'outside the project is refused without asking')
})

test('the approval hook answers Claude Code, and rejects callers without its token', async () => {
  const hook = await startApprovalHook(async (tool) => ({ allow: tool === 'Write', reason: 'owner' }))
  try {
    const cfg = JSON.parse(fs.readFileSync(hook.settingsPath, 'utf8')).hooks.PreToolUse[0]
    assert.match(cfg.matcher, /Bash.*Write.*Edit/)
    const { url, headers } = cfg.hooks[0]
    const call = async (tool: string, auth = headers.Authorization): Promise<string> => {
      const res = await fetch(url, { method: 'POST', headers: { authorization: auth }, body: JSON.stringify({ tool_name: tool, tool_input: {} }) })
      return ((await res.json()) as { hookSpecificOutput: { permissionDecision: string } }).hookSpecificOutput.permissionDecision
    }
    assert.equal(await call('Write'), 'allow')
    assert.equal(await call('Bash'), 'deny')
    assert.equal(await call('Write', 'Bearer wrong'), 'deny')
  } finally {
    await hook.close()
  }
  assert.equal(fs.existsSync(hook.settingsPath), false)
})

test('with an approval hook Claude runs in default mode, so a broken hook refuses instead of allowing', () => {
  const args = buildClaudeArgs({ model: 'opus', strict: false, settingsPath: 'x.json' })
  assert.equal(args[args.indexOf('--permission-mode') + 1], 'default')
  assert.equal(args[args.indexOf('--settings') + 1], 'x.json')
})

test('a CLI waiting on the owner is not killed by the idle timeout', async () => {
  let waiting = true
  setTimeout(() => (waiting = false), 2000)
  const res = await runCliProcess({
    exe: process.execPath,
    args: ['-e', 'setTimeout(() => console.log("done"), 2200)'],
    input: '',
    cwd: os.tmpdir(),
    env: process.env,
    timeoutMs: 1500,
    isWaiting: () => waiting,
    onLine: () => {}
  })
  assert.equal(res.code, 0)
})

test('codex and gemini CLIs do not load the user MCP servers, rules or extensions', () => {
  const codex = buildCodexArgs({ model: 'm', strict: false, cwd: 'C:/p', outFile: 'o' })
  assert.ok(codex.includes('--ignore-user-config') && codex.includes('--ignore-rules'))
  const gemini = buildGeminiArgs({ model: 'm', strict: false })
  assert.equal(gemini[gemini.indexOf('-e') + 1], 'none')
  assert.ok(gemini.includes('--allowed-mcp-server-names'))
})

async function withServer(
  complete: () => unknown,
  run: (ctx: { server: HarnessServer; url: string; headers: Record<string, string>; sid: string; ws: string }) => Promise<void>
): Promise<void> {
  const ws = mkTmp('alto-f2-ws-')
  const meta = mkTmp('alto-f2-meta-')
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
          complete: async () => complete() as never
        }
      }
    ]
  })
  try {
    const started = await server.start()
    const headers = { authorization: `Bearer ${started.token}`, 'content-type': 'application/json' }
    const res = await fetch(`${started.url}/v1/sessions`, { method: 'POST', headers, body: JSON.stringify({ title: 't', cwd: ws }) })
    const sid = ((await res.json()) as { session: { id: string } }).session.id
    await run({ server, url: started.url, headers, sid, ws })
  } finally {
    await server.stop()
    fs.rmSync(ws, { recursive: true, force: true })
    fs.rmSync(meta, { recursive: true, force: true })
  }
}

test('opening a chat that was cut off shows it as stopped', async () => {
  await withServer(
    () => ({ text: 'ok', toolCalls: [], model: 'm', provider: 'mock' }),
    async ({ server, url, headers, sid }) => {
      server.sessions.append(sid, { type: 'turn/started', turnId: 'cut' })
      const res = await fetch(`${url}/v1/sessions/${sid}/events`, { headers })
      const { events } = (await res.json()) as { events: Array<{ type: string }> }
      assert.equal(events[events.length - 1].type, 'turn/aborted')
    }
  )
})

test('a model repeating the same call is told to stop, then the turn ends', async () => {
  let calls = 0
  await withServer(
    () => ({
      text: '',
      toolCalls: [{ id: `c${++calls}`, name: 'fs_list', arguments: '{"path":"."}' }],
      model: 'm',
      provider: 'mock'
    }),
    async ({ server, url, headers, sid, ws }) => {
      await fetch(`${url}/v1/sessions/${sid}/turns`, {
        method: 'POST',
        headers,
        body: JSON.stringify({ text: 'loop', mode: 'manual', permissionMode: 'auto', cwd: ws })
      })
      const events = server.sessions.readEvents(sid).events as Array<{ type: string; isError?: boolean; text?: string }>
      const ran = events.filter((e) => e.type === 'tool/result' && !e.isError).length
      assert.equal(ran, 3, 'identical calls run at most three times')
      assert.ok(calls <= 7, `model was asked ${calls} times`)
    }
  )
})
