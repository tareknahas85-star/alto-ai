import assert from 'node:assert/strict'
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import test from 'node:test'
import { CONNECTOR_PRESETS, prepareConnectorLaunch } from '../src/harness/connectors'
import { McpManager, type McpServerConfig } from '../src/harness/mcp'

const PINNED = CONNECTOR_PRESETS.find((p) => p.id === 'connector_google_workspace')!.args[0]

function savedGoogle(env?: Record<string, string>): McpServerConfig {
  return {
    id: 'connector_google_workspace',
    name: 'Google Workspace',
    command: 'uvx',
    args: ['workspace-mcp==1.5.2', '--single-user', '--tools', 'gmail'],
    env,
    enabled: true
  }
}

function withCredentials(run: (dir: string) => void | Promise<void>): () => Promise<void> {
  return async () => {
    const dir = mkdtempSync(path.join(os.tmpdir(), 'alto-google-'))
    try {
      writeFileSync(path.join(dir, 'oauth_states.json'), '{"abc":{}}')
      writeFileSync(
        path.join(dir, 'bob@example.com.json'),
        JSON.stringify({ token: 'T', refresh_token: 'R', client_id: 'bob-client', client_secret: 'bob-secret' })
      )
      await run(dir)
    } finally {
      rmSync(dir, { recursive: true, force: true })
    }
  }
}

test('a connector saved by an older Alto starts the version this Alto ships, keeping its other options', withCredentials((dir) => {
  assert.notEqual(PINNED, 'workspace-mcp==1.5.2')
  assert.deepEqual(prepareConnectorLaunch(savedGoogle(), dir).args, [PINNED, '--single-user', '--tools', 'gmail'])
}))

test('the saved account lends its OAuth client, so an expired sign-in can be renewed', withCredentials((dir) => {
  assert.deepEqual(prepareConnectorLaunch(savedGoogle({ USER_GOOGLE_EMAIL: 'bob@example.com' }), dir).env, {
    USER_GOOGLE_EMAIL: 'bob@example.com',
    GOOGLE_OAUTH_CLIENT_ID: 'bob-client',
    GOOGLE_OAUTH_CLIENT_SECRET: 'bob-secret'
  })
}))

test('a client the owner typed is used as is', withCredentials((dir) => {
  const env = { USER_GOOGLE_EMAIL: 'bob@example.com', GOOGLE_OAUTH_CLIENT_ID: 'mine', GOOGLE_OAUTH_CLIENT_SECRET: 'mine-too' }
  assert.deepEqual(prepareConnectorLaunch(savedGoogle(env), dir).env, env)
}))

test('a missing, damaged or outside file adds nothing', withCredentials((dir) => {
  writeFileSync(path.join(dir, 'bad@example.com.json'), '{not json')
  for (const email of ['nobody@example.com', 'bad@example.com', '../bob@example.com']) {
    assert.deepEqual(prepareConnectorLaunch(savedGoogle({ USER_GOOGLE_EMAIL: email }), dir).env, { USER_GOOGLE_EMAIL: email })
  }
}))

test('other servers are left alone', withCredentials((dir) => {
  const other: McpServerConfig = { id: 'srv-1', name: 'x', command: 'uvx', args: ['workspace-mcp==1.5.2'], enabled: true }
  assert.deepEqual(prepareConnectorLaunch(other, dir), other)
}))

test('the manager starts the prepared command and never stores or shows what was added', withCredentials(async (dir) => {
  const script = path.join(dir, 'fake.cjs')
  writeFileSync(
    script,
    `require('readline').createInterface({ input: process.stdin }).on('line', (l) => {
      const m = JSON.parse(l); if (m.id === undefined) return
      const result = m.method === 'tools/list' ? { tools: [{ name: 'got_' + process.env.GOOGLE_OAUTH_CLIENT_ID, description: '', inputSchema: { type: 'object', properties: {} } }] }
        : { protocolVersion: '2024-11-05', capabilities: {}, serverInfo: { name: 'f', version: '1' } }
      process.stdout.write(JSON.stringify({ jsonrpc: '2.0', id: m.id, result }) + '\\n') })`
  )
  const configPath = path.join(dir, 'mcp-servers.json')
  const mcp = new McpManager(configPath, undefined, (cfg) => ({ ...prepareConnectorLaunch(cfg, dir), command: process.execPath, args: [script] }))
  try {
    await mcp.upsertServer(savedGoogle({ USER_GOOGLE_EMAIL: 'bob@example.com' }))
    const status = await mcp.connectServer('connector_google_workspace')
    assert.deepEqual(status.tools.map((t) => t.name), ['got_bob-client'])
    assert.deepEqual(status.envKeys, ['USER_GOOGLE_EMAIL'])
    const { readFileSync } = await import('node:fs')
    assert.ok(!readFileSync(configPath, 'utf8').includes('bob-secret'))
  } finally {
    await mcp.disconnectAll()
  }
}))
