// Stop while connectors are starting, and enough connector tools reaching the model.
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import test from 'node:test'
import { AgentLoop } from '../src/harness/agent-loop'
import { McpManager } from '../src/harness/mcp'
import { MemoryStore, registerMemoryTools } from '../src/harness/memory'
import { ProviderRouter, type LlmCompletionRequest } from '../src/harness/providers'
import { HarnessServer } from '../src/harness/server'
import { SessionStore } from '../src/harness/session-store'
import { registerMediaTools } from '../src/harness/media-tools'
import { ToolRegistry } from '../src/harness/tools'
import { queueApproval, removeApproval } from '../src/renderer/src/lib/ui-rules'

const mkTmp = (): string => fs.mkdtempSync(path.join(os.tmpdir(), 'alto-turn-'))

/** A connector offering 20 tools. It answers only once `waitFor` connectors have been started in `dir`. */
function fakeConnector(dir: string, id: string, waitFor = 1): { id: string; name: string; command: string; args: string[]; enabled: boolean } {
  const script = path.join(dir, 'connector.mjs')
  fs.writeFileSync(
    script,
    `
import fs from 'node:fs';
import readline from 'node:readline';
const [dir, id, waitFor] = process.argv.slice(2);
fs.writeFileSync(dir + '/' + id + '.started', '');
const started = () => fs.readdirSync(dir).filter((f) => f.endsWith('.started')).length;
const send = (id, result) => process.stdout.write(JSON.stringify({ jsonrpc: '2.0', id, result }) + '\\n');
readline.createInterface({ input: process.stdin }).on('line', async (line) => {
  const msg = JSON.parse(line);
  while (started() < Number(waitFor)) await new Promise((r) => setTimeout(r, 20));
  if (msg.method === 'initialize') send(msg.id, { protocolVersion: '2024-11-05', capabilities: {}, serverInfo: { name: id, version: '1' } });
  if (msg.method === 'tools/list') send(msg.id, { tools: Array.from({ length: 20 }, (_, i) => ({ name: 'tool' + (i + 1), inputSchema: { type: 'object', properties: {} } })) });
});
`
  )
  return { id, name: id, command: process.execPath, args: [script, dir, id, String(waitFor)], enabled: true }
}

test('seven connectors start together and each keeps its main tools', { timeout: 25_000 }, async () => {
  const dir = mkTmp()
  const mcp = new McpManager(path.join(dir, 'mcp.json'))
  const ids = Array.from({ length: 7 }, (_, i) => `c${i + 1}`)
  try {
    // Each one answers only when all seven are running, so starting them one by one would never finish.
    await mcp.saveServers(ids.map((id) => fakeConnector(dir, id, ids.length)))
    const names = (await mcp.getToolsForSession(ids)).map((t) => t.name)
    // Windows-MCP lists Click 7th and Type 8th: with a small share the model can look but not act.
    for (const id of ids) assert.ok(names.includes(`mcp__${id}__tool12`), `${id} lost its 12th tool`)
    assert.ok(names.length <= 98, `${names.length} tools plus Alto's own must stay under the 128 some APIs accept`)
  } finally {
    await mcp.disconnectAll()
    fs.rmSync(dir, { recursive: true, force: true })
  }
})

for (const mode of ['auto', 'plan_execute']) {
  test(`stop works while connectors are still starting (${mode})`, { timeout: 25_000 }, async () => {
    const dir = mkTmp()
    const asked: LlmCompletionRequest[] = []
    const server = new HarnessServer({
      sessionsRoot: path.join(dir, 'sessions'),
      includeVirtualCli: false,
      candidatesResolver: () => [
        {
          providerId: 'mock',
          model: 'm',
          adapter: {
            id: 'mock',
            name: 'Mock',
            capabilities: { nativeTools: true, streaming: false, systemRole: true, maxContextTokens: 200_000 },
            complete: async (req) => {
              asked.push(req)
              return { text: 'done', toolCalls: [], model: 'm', provider: 'mock' }
            }
          }
        }
      ]
    })
    const { url, token } = await server.start()
    const call = async (route: string, body?: unknown): Promise<{ status: number; data: Record<string, any> }> => {
      const res = await fetch(`${url}${route}`, {
        method: body ? 'POST' : 'GET',
        headers: { authorization: `Bearer ${token}`, 'content-type': 'application/json' },
        ...(body ? { body: JSON.stringify(body) } : {})
      })
      return { status: res.status, data: (await res.json()) as Record<string, any> }
    }
    try {
      await call('/v1/mcp/servers', { servers: [fakeConnector(dir, 'slow', 99)] })
      const sid = (await call('/v1/sessions', { title: 't', cwd: dir })).data.session.id as string
      const send = { text: 'open the calculator', mode, permissionMode: 'auto', cwd: dir, mcpServerIds: ['slow'] }
      const turn = call(`/v1/sessions/${sid}/turns`, send)
      while (!fs.existsSync(path.join(dir, 'slow.started'))) await new Promise((r) => setTimeout(r, 20))
      assert.equal((await call(`/v1/sessions/${sid}/turns`, send)).status, 409, 'one request at a time per chat')

      const pressed = Date.now()
      assert.equal((await call(`/v1/sessions/${sid}/abort`, {})).data.aborted, true)
      assert.equal((await turn).status, 499)
      assert.ok(Date.now() - pressed < 3_000, 'stops at once instead of waiting for the connector')
      assert.equal(asked.length, 0, 'no model was asked')
      if (mode === 'auto') {
        const types = ((await call(`/v1/sessions/${sid}/events`)).data.events as Array<{ type: string }>).map((e) => e.type)
        assert.deepEqual(types.slice(-3), ['user/message', 'turn/started', 'turn/aborted'], 'the message stays in the chat')
      }

      const next = await call(`/v1/sessions/${sid}/turns`, { ...send, mode: 'auto', mcpServerIds: [] })
      assert.equal(next.status, 200, 'the chat is usable again')
    } finally {
      await server.stop()
      fs.rmSync(dir, { recursive: true, force: true })
    }
  })
}

test('approvals asked for at the same moment wait their turn, and none is lost', () => {
  const [first, second] = [{ approvalId: 'a' }, { approvalId: 'b' }]
  const queue = queueApproval(queueApproval(queueApproval([], first), second), first)
  assert.deepEqual(queue, [first, second], 'the first stays in front and a repeat is ignored')
  assert.deepEqual(removeApproval(queue, 'a'), [second])
  assert.deepEqual(removeApproval(queue, 'b'), [first])
})

test('a CLI model can use Alto memory and image making with no connector on', async () => {
  const dir = mkTmp()
  const memory = new MemoryStore(path.join(dir, 'memory.json'))
  const tools = new ToolRegistry()
  registerMemoryTools(tools, memory)
  registerMediaTools(tools, () => [])
  const sessions = new SessionStore(path.join(dir, 'sessions'))
  const loop = new AgentLoop({ sessions, tools, memory, router: new ProviderRouter() })
  const { id } = sessions.createSession({ title: 'm', cwd: dir })
  const turn = (complete: (req: LlmCompletionRequest) => Promise<void>): Promise<unknown> =>
    loop.runTurn({
      sessionId: id,
      userText: 'hello',
      cwd: dir,
      permissionMode: 'smart',
      candidates: [
        {
          providerId: '__cli_claude__',
          model: 'm',
          adapter: {
            id: '__cli_claude__',
            name: 'Claude',
            capabilities: { nativeTools: false, streaming: false, systemRole: true, maxContextTokens: 128_000 },
            complete: async (req) => {
              await complete(req)
              return { text: 'ok', toolCalls: [], model: 'm', provider: '__cli_claude__' }
            }
          }
        }
      ]
    })
  try {
    await turn(async (req) => {
      assert.deepEqual(req.cliTools?.tools.map((t) => t.name).sort(), ['media_generate_image', 'media_generate_music', 'memory_delete', 'memory_list', 'memory_save'])
      const saved = await req.cliTools!.run('memory_save', { scope: 'global', content: 'The owner likes numbered steps' })
      assert.equal(saved.isError, false, saved.content)
    })
    await turn(async (req) => assert.match(String(req.messages[0].content), /The owner likes numbered steps/))
  } finally {
    fs.rmSync(dir, { recursive: true, force: true })
  }
})
