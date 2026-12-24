// Starts the installed app with a loopback debugging port and runs steps inside it.
import { execFileSync, spawn } from 'node:child_process'
import fs from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'

const here = path.dirname(fileURLToPath(import.meta.url))
const PAGE_LIB = fs.readFileSync(path.join(here, 'page.js'), 'utf8')
const PORT = 9333
export const APP_EXE = path.join(process.env.LOCALAPPDATA ?? '', 'Programs', 'alto-clean', 'alto.exe')

export const sleep = (ms) => new Promise((r) => setTimeout(r, ms))

export function appProcessCount() {
  const out = execFileSync('tasklist', ['/FI', 'IMAGENAME eq alto.exe', '/NH'], { encoding: 'utf8' })
  return out.split('\n').filter((line) => line.startsWith('alto.exe')).length
}

async function pageTarget() {
  for (let i = 0; i < 60; i++) {
    try {
      const targets = await (await fetch(`http://127.0.0.1:${PORT}/json`)).json()
      const page = targets.find((t) => t.type === 'page')
      if (page) return page
    } catch {
      // the app is still starting
    }
    await sleep(500)
  }
  throw new Error('the app did not open its debugging port')
}

async function connect() {
  const ws = new WebSocket((await pageTarget()).webSocketDebuggerUrl)
  await new Promise((resolve) => (ws.onopen = resolve))
  let id = 0
  const pending = new Map()
  ws.onmessage = (e) => {
    const message = JSON.parse(e.data)
    pending.get(message.id)?.(message)
  }
  const send = (method, params) =>
    new Promise((resolve) => {
      pending.set(++id, resolve)
      ws.send(JSON.stringify({ id, method, params }))
    })
  return { ws, send }
}

export async function startApp() {
  if (appProcessCount() > 0) throw new Error('Close Alto first: the test starts its own window.')
  spawn(APP_EXE, [`--remote-debugging-port=${PORT}`, '--remote-debugging-address=127.0.0.1'], {
    detached: true,
    stdio: 'ignore'
  }).unref()
  let link = await connect()

  /** Runs `body` (an async function body) in the page; `args` is visible to it as `args`. */
  const run = async (body, args = {}) => {
    const reply = await link.send('Runtime.evaluate', {
      expression: `(async(args)=>{${PAGE_LIB}\n${body}\n})(${JSON.stringify(args)})`,
      awaitPromise: true,
      returnByValue: true
    })
    const failure = reply.result.exceptionDetails
    if (failure) throw new Error(failure.exception?.description?.split('\n')[0] ?? 'page error')
    return reply.result.result.value
  }

  const reload = async () => {
    await link.send('Page.reload', {})
    await sleep(2000)
    for (let i = 0; i < 60; i++) {
      if (await run(`return Boolean(document.querySelector('textarea') && document.body.innerText.includes('متصل'))`)) return
      await sleep(500)
    }
    throw new Error('the app did not come back after reload')
  }

  /** Closes the window and reports how many app processes were left behind. */
  const quit = async () => {
    await run(`setTimeout(() => window.close(), 300)`)
    link.ws.close()
    for (let i = 0; i < 20 && appProcessCount() > 0; i++) await sleep(1000)
    return appProcessCount()
  }

  for (let i = 0; i < 60; i++) {
    if (await run(`return document.body.innerText.includes('متصل')`)) break
    await sleep(500)
  }
  return { run, reload, quit }
}
