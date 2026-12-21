import os from 'node:os'
import path from 'node:path'
import { registerCoreTools } from './builtin-tools'
import { HarnessServer } from './server'
import { ToolRegistry } from './tools'
import { registerWebTools } from './web-tools'

interface UtilityParentPort {
  postMessage: (message: unknown) => void
  on: (event: string, listener: (e: { data?: unknown }) => void) => void
}

async function main(): Promise<void> {
  const parentPort = (process as NodeJS.Process & { parentPort?: UtilityParentPort }).parentPort
  const sessionsRoot =
    process.env.ALTO_SESSIONS_ROOT?.trim() || path.join(os.tmpdir(), 'alto-clean-sessions')
  const token = process.env.ALTO_HARNESS_TOKEN?.trim() || undefined
  const rawPort = process.env.ALTO_HARNESS_PORT?.trim()
  const port = rawPort && /^\d+$/.test(rawPort) ? Number(rawPort) : 0

  const registry = new ToolRegistry()
  registerCoreTools(registry)
  registerWebTools(registry)

  const server = new HarnessServer({ sessionsRoot, token, port, registry })
  const started = await server.start()

  const readyPayload = {
    type: 'ready',
    port: started.port,
    url: started.url,
    wsUrl: started.wsUrl,
    pid: process.pid
  }

  if (parentPort) parentPort.postMessage(readyPayload)
  else if (typeof process.send === 'function') process.send(readyPayload)
  else process.stdout.write(`${JSON.stringify(readyPayload)}\n`)

  let shuttingDown = false
  const shutdown = async (): Promise<void> => {
    if (shuttingDown) return
    shuttingDown = true
    await server.stop()
    process.exit(0)
  }

  if (parentPort) {
    parentPort.on('message', (e) => {
      const data = e?.data as { type?: string } | undefined
      if (data?.type === 'shutdown') void shutdown()
    })
  }
  process.on('SIGTERM', () => void shutdown())
  process.on('SIGINT', () => void shutdown())
  process.on('disconnect', () => void shutdown())
}

void main().catch((err) => {
  process.stderr.write(
    `[harness] fatal startup error: ${err instanceof Error ? err.stack ?? err.message : String(err)}\n`
  )
  process.exit(1)
})
