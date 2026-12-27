// A silent Claude is only stuck when nothing it started is still running.
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import test from 'node:test'
import { CliProviderAdapter } from '../src/harness/cli-providers'
import { HarnessError } from '../src/harness/errors'
import { switchNotice } from '../src/harness/orchestrator'

const IDLE_MS = 1_500
const BLOCKED = "API Error: Request blocked before it reached Anthropic's API (HTTP 403) · the network this request came from isn't allowed: usually an unsupported region, or a VPN"

/** Runs the adapter against a stand-in `claude` that prints `before`, stays silent, then prints `after`. */
async function runFakeClaude(before: unknown[], after: unknown[], silentMs = IDLE_MS * 2): Promise<string> {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'alto-act-'))
  const script = path.join(dir, 'fake.cjs')
  fs.writeFileSync(
    script,
    `const print = (events) => events.forEach((e) => console.log(JSON.stringify(e)))
print(${JSON.stringify(before)})
setTimeout(() => print(${JSON.stringify(after)}), ${silentMs})`
  )
  const saved = { APPDATA: process.env.APPDATA, PATH: process.env.PATH }
  if (process.platform === 'win32') {
    fs.mkdirSync(path.join(dir, 'npm'))
    fs.writeFileSync(path.join(dir, 'npm', 'claude.cmd'), `@"${process.execPath}" "${script}"\r\n`)
    process.env.APPDATA = dir
  } else {
    fs.writeFileSync(path.join(dir, 'claude'), `#!/bin/sh\nexec "${process.execPath}" "${script}"\n`, { mode: 0o755 })
    process.env.PATH = `${dir}:${saved.PATH}`
  }
  try {
    const claude = new CliProviderAdapter({ id: '__cli_claude__', name: 'Claude', kind: 'claude', idleTimeoutMs: IDLE_MS })
    return (await claude.complete({ model: 'm', messages: [{ role: 'user', content: 'hi' }], cwd: dir })).text
  } finally {
    Object.assign(process.env, saved)
    if (saved.APPDATA === undefined) delete process.env.APPDATA
    fs.rmSync(dir, { recursive: true, force: true, maxRetries: 5 })
  }
}

const toolUse = { type: 'assistant', message: { content: [{ type: 'tool_use', id: 't1', name: 'Bash', input: {} }] } }
const toolResult = { type: 'user', message: { content: [{ type: 'tool_result', tool_use_id: 't1', content: 'ok' }] } }
const background = (count: number): unknown => ({ type: 'system', subtype: 'background_tasks_changed', tasks: Array(count).fill({}) })
const done = { type: 'result', result: 'finished' }

test('a long command, in front or in the background, is not taken for a hang', async () => {
  assert.equal(await runFakeClaude([toolUse], [toolResult, done]), 'finished')
  assert.equal(await runFakeClaude([toolUse, background(1), toolResult], [background(0), done]), 'finished')
})

test('silence with nothing running still ends the run', async () => {
  const timedOut = (err: unknown): boolean => err instanceof HarnessError && err.code === 'TIMEOUT'
  await assert.rejects(runFakeClaude([], [done], 20_000), timedOut)
  await assert.rejects(runFakeClaude([toolUse, background(1), toolResult, background(0)], [done], 20_000), timedOut)
})

test('a blocked network is reported as such, not as a missing sign-in', async () => {
  await assert.rejects(runFakeClaude([{ type: 'result', is_error: true, result: BLOCKED }], [], 0), (err: unknown) => {
    assert.ok(err instanceof HarnessError)
    assert.equal(err.code, 'TRANSPORT')
    assert.match(err.message, /VPN/)
    assert.doesNotMatch(err.message, /تسجيل الدخول/)
    return true
  })
  assert.match(switchNotice('auto', undefined, 'claude-opus-5-6', 'gemini-4', 'الشبكة مرفوضة') ?? '', /السبب: الشبكة مرفوضة/)
  assert.doesNotMatch(switchNotice('auto', undefined, 'claude-opus-5-6', 'gemini-4') ?? '', /السبب/)
})
