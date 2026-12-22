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

process.on('uncaughtException', (err: NodeJS.ErrnoException) => {
  if (err?.code === 'EPIPE') return
  process.stderr.write(`[harness] uncaughtException: ${err?.stack ?? err?.message ?? String(err)}\n`)
})
process.on('unhandledRejection', (reason: unknown) => {
  const err = reason as Error | undefined
  process.stderr.write(`[harness] unhandledRejection: ${err?.stack ?? err?.message ?? String(reason)}\n`)
})

interface InitConfig {
  token?: string
  mcpKeyHex?: string
}

function awaitParentInit(parentPort: UtilityParentPort): Promise<InitConfig> {
  return new Promise((resolve) => {
    const fallbackTimer = setTimeout(() => resolve({}), 5_000)
    const onMsg = (e: { data?: unknown }): void => {
      const data = e?.data as { type?: string; token?: unknown; mcpKeyHex?: unknown } | undefined
      if (data?.type === 'init') {
        clearTimeout(fallbackTimer)
        resolve({
          token: typeof data.token === 'string' && data.token.trim() ? data.token.trim() : undefined,
          mcpKeyHex: typeof data.mcpKeyHex === 'string' && data.mcpKeyHex.trim() ? data.mcpKeyHex.trim() : undefined
        })
      }
    }
    parentPort.on('message', onMsg)
  })
}

async function main(): Promise<void> {
  const parentPort = (process as NodeJS.Process & { parentPort?: UtilityParentPort }).parentPort
  const sessionsRoot =
    process.env.ALTO_SESSIONS_ROOT?.trim() || path.join(os.tmpdir(), 'alto-clean-sessions')
  const rawPort = process.env.ALTO_HARNESS_PORT?.trim()
  const port = rawPort && /^\d+$/.test(rawPort) ? Number(rawPort) : 0

  let token = process.env.ALTO_HARNESS_TOKEN?.trim() || undefined
  let mcpSecretKeyHex = process.env.ALTO_MCP_KEY?.trim() || undefined
  // Wipe sensitive env vars immediately so no child process can ever inherit them.
  delete process.env.ALTO_HARNESS_TOKEN
  delete process.env.ALTO_MCP_KEY

  if (parentPort && (!token || !mcpSecretKeyHex)) {
    const init = await awaitParentInit(parentPort)
    if (!token && init.token) token = init.token
    if (!mcpSecretKeyHex && init.mcpKeyHex) mcpSecretKeyHex = init.mcpKeyHex
  }

  const registry = new ToolRegistry()
  registerCoreTools(registry)
  registerWebTools(registry)

  const server = new HarnessServer({ sessionsRoot, token, port, registry, mcpSecretKeyHex })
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
