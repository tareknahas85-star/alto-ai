import assert from 'node:assert/strict'
import fs from 'node:fs'
import http from 'node:http'
import os from 'node:os'
import path from 'node:path'
import test from 'node:test'
import { HarnessServer } from '../src/harness/server'

async function withServer(
  run: (ctx: { server: HarnessServer; post: (route: string, body: unknown) => Promise<unknown> }) => Promise<void>
): Promise<void> {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'alto-fix6-'))
  const server = new HarnessServer({ sessionsRoot: path.join(dir, 'sessions'), port: 0, includeVirtualCli: false })
  try {
    const { url, token } = await server.start()
    const post = async (route: string, body: unknown): Promise<unknown> => {
      const res = await fetch(`${url}${route}`, {
        method: 'POST',
        headers: { authorization: `Bearer ${token}`, 'content-type': 'application/json' },
        body: JSON.stringify(body)
      })
      return res.json()
    }
    await run({ server, post })
  } finally {
    await server.stop()
    fs.rmSync(dir, { recursive: true, force: true })
  }
}

const profile = (id: string, apiKey: string, baseURL = 'http://127.0.0.1:1/v1') => ({
  id,
  label: id,
  preset: 'custom',
  baseURL,
  model: 'm1',
  apiKey,
  enabled: true
})

const block = (server: HarnessServer, id: string): void => {
  server.quotaLedger.recordLimit({ key: `${id}:m1`, accountId: id, modelId: 'm1', kind: 'day' })
  server.quotaLedger.recordLimit({ key: id, accountId: id, kind: 'day' })
}

const isOpen = (server: HarnessServer, id: string): boolean => server.quotaLedger.isOpen({ key: `${id}:m1`, accountId: id })

test('a new API key drops the limits recorded against the old one', async () => {
  await withServer(async ({ server, post }) => {
    await post('/v1/config/providers', { profiles: [profile('a', 'old'), profile('b', 'same')] })
    block(server, 'a')
    block(server, 'b')

    await post('/v1/config/providers', { profiles: [profile('a', 'new'), profile('b', 'same')] })

    assert.equal(isOpen(server, 'a'), true)
    assert.equal(isOpen(server, 'b'), false, 'an unchanged key keeps its limits')
  })
})

test('a passing connection test with the saved key reopens that model', async () => {
  const api = http.createServer((_req, res) => {
    res.writeHead(200, { 'content-type': 'application/json' })
    res.end(JSON.stringify({ choices: [{ index: 0, message: { role: 'assistant', content: 'OK' }, finish_reason: 'stop' }] }))
  })
  await new Promise<void>((done) => api.listen(0, '127.0.0.1', done))
  const baseURL = `http://127.0.0.1:${(api.address() as { port: number }).port}/v1`
  try {
    await withServer(async ({ server, post }) => {
      await post('/v1/config/providers', { profiles: [profile('a', 'saved', baseURL)] })
      block(server, 'a')

      const other = (await post('/v1/providers/test', { profile: profile('a', 'unsaved', baseURL) })) as { ok: boolean }
      assert.equal(other.ok, true)
      assert.equal(isOpen(server, 'a'), false, 'a key that is not saved proves nothing about the saved one')

      await post('/v1/providers/test', { profile: profile('a', '', baseURL) })
      assert.equal(isOpen(server, 'a'), true)
    })
  } finally {
    api.close()
  }
})
