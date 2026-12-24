import { randomBytes } from 'node:crypto'
import { join } from 'node:path'
import { BrowserWindow, app, utilityProcess, type UtilityProcess } from 'electron'
import type { ConfiguredProviderProfile } from '../harness/providers'
import { getOrCreateMcpSecretKeyHex } from './secret-store'

export type HarnessFailureKind = 'launch-failure' | 'early-exit' | 'runtime-crash' | 'readiness-timeout'

export interface HarnessFailure {
  kind: HarnessFailureKind
  message: string
  at: number
  exitCode?: number | null
  stderrTail: string
}

export interface HarnessStatus {
  state: 'stopped' | 'starting' | 'ready' | 'crashed'
  url?: string
  wsUrl?: string
  pid?: number
  restarts: number
  lastFailure?: HarnessFailure
}

export interface HarnessRuntimeInfo {
  url?: string
  wsUrl?: string
  token: string
  status: HarnessStatus
}

interface ReadyMessage {
  type: 'ready'
  port: number
  url: string
  wsUrl: string
  pid: number
}

const MAX_STDERR_LINES = 40
const MAX_AUTO_RESTARTS = 2

export class HarnessSupervisor {
  private readonly harnessEntryPath: string
  private readonly sessionsRoot: string
  private readonly readinessTimeoutMs = 15_000
  private readonly token: string
  private child: UtilityProcess | null = null
  private recoveryWin: BrowserWindow | null = null
  private stderrLines: string[] = []
  private stopping = false
  private autoRestartsUsed = 0
  private restartTimer: ReturnType<typeof setTimeout> | null = null
  private uptimeResetTimer: ReturnType<typeof setTimeout> | null = null
  private startPromise: Promise<HarnessStatus> | null = null
  private restartScheduled = false
  private lastProviderPayload: { activeId?: string; profiles: ConfiguredProviderProfile[] } | null = null
  private status: HarnessStatus = { state: 'stopped', restarts: 0 }

  constructor() {
    this.harnessEntryPath = join(__dirname, 'harness.js')
    this.sessionsRoot = join(app.getPath('userData'), 'sessions')
    this.token = randomBytes(32).toString('hex')
  }

  getStatus(): HarnessStatus {
    return {
      ...this.status,
      ...(this.status.lastFailure ? { lastFailure: { ...this.status.lastFailure } } : {})
    }
  }

  getRuntimeInfo(): HarnessRuntimeInfo {
    return {
      url: this.status.url,
      wsUrl: this.status.wsUrl,
      token: this.token,
      status: this.getStatus()
    }
  }

  async syncProviders(payload: { activeId?: string; profiles: ConfiguredProviderProfile[] }): Promise<boolean> {
    this.lastProviderPayload = payload
    if (this.status.state !== 'ready' || !this.status.url) return false
    try {
      const res = await fetch(`${this.status.url}/v1/config/providers`, {
        method: 'POST',
        headers: {
          authorization: `Bearer ${this.token}`,
          'content-type': 'application/json'
        },
        body: JSON.stringify(payload)
      })
      return res.ok
    } catch {
      return false
    }
  }

  buildDiagnostics(): string {
    const lines = [
      'Alto Clean Harness Diagnostics',
      `Time: ${new Date().toISOString()}`,
      `Version: ${app.getVersion()}`,
      `Platform: ${process.platform} ${process.arch}`,
      `Electron: ${process.versions.electron}`,
      `State: ${this.status.state}`,
      `Restarts: ${this.status.restarts}`,
      `URL: ${this.status.url ?? 'none'}`,
      `PID: ${this.status.pid ?? 'none'}`
    ]
    if (this.status.lastFailure) {
      lines.push(
        `Failure Kind: ${this.status.lastFailure.kind}`,
        `Failure Message: ${this.status.lastFailure.message}`,
        `Exit Code: ${String(this.status.lastFailure.exitCode ?? 'none')}`,
        `--- stderr tail ---`,
        this.status.lastFailure.stderrTail || '(empty)'
      )
    } else if (this.stderrLines.length > 0) {
      lines.push('--- stderr tail ---', this.stderrLines.join('\n'))
    }
    return lines.join('\n')
  }

  private pushStderr(chunk: string): void {
    for (const line of chunk.split(/\r?\n/).filter((l) => l.length > 0)) {
      this.stderrLines.push(line.slice(0, 500))
      if (this.stderrLines.length > MAX_STDERR_LINES) this.stderrLines.shift()
    }
  }

  private setFailure(kind: HarnessFailureKind, message: string, exitCode?: number | null): void {
    this.status = {
      ...this.status,
      state: 'crashed',
      url: undefined,
      wsUrl: undefined,
      pid: undefined,
      lastFailure: { kind, message, at: Date.now(), exitCode, stderrTail: this.stderrLines.join('\n') }
    }
  }

  private scheduleAutoRestartOrRecover(): void {
    if (this.stopping || this.restartScheduled) return
    if (this.autoRestartsUsed < MAX_AUTO_RESTARTS) {
      this.restartScheduled = true
      this.autoRestartsUsed += 1
      this.restartTimer = setTimeout(() => {
        this.restartTimer = null
        this.restartScheduled = false
        if (this.stopping) return
        void this.start().catch(() => this.openRecoveryWindow())
      }, 750 * this.autoRestartsUsed)
      return
    }
    this.openRecoveryWindow()
  }

  async start(): Promise<HarnessStatus> {
    if (this.child && this.status.state === 'ready') return this.getStatus()
    if (this.startPromise) return this.startPromise
    if (this.restartTimer) {
      clearTimeout(this.restartTimer)
      this.restartTimer = null
      this.restartScheduled = false
    }
    if (this.uptimeResetTimer) {
      clearTimeout(this.uptimeResetTimer)
      this.uptimeResetTimer = null
    }
    this.stopping = false
    this.stderrLines = []
    this.status = { ...this.status, state: 'starting', url: undefined, wsUrl: undefined, pid: undefined }

    const run = new Promise<HarnessStatus>((resolve, reject) => {
      let settled = false
      let reachedReady = false
      let child: UtilityProcess

      let mcpKeyHex: string | undefined
      try {
        mcpKeyHex = getOrCreateMcpSecretKeyHex()
      } catch (err) {
        this.pushStderr(`[secret-store] ${err instanceof Error ? err.message : String(err)}`)
      }

      try {
        child = utilityProcess.fork(this.harnessEntryPath, [], {
          env: {
            ...process.env,
            ALTO_SESSIONS_ROOT: this.sessionsRoot,
            ALTO_HARNESS_PORT: '0'
          },
          stdio: 'pipe',
          serviceName: 'Alto Clean Harness'
        })
        child.postMessage({ type: 'init', token: this.token, mcpKeyHex })
      } catch (err) {
        const msg = err instanceof Error ? err.message : String(err)
        this.setFailure('launch-failure', msg, null)
        this.openRecoveryWindow()
        reject(new Error(msg))
        return
      }

      this.child = child
      const readyTimer = setTimeout(() => {
        if (settled) return
        settled = true
        try {
          child.postMessage({ type: 'shutdown' })
          setTimeout(() => {
            try {
              child.kill()
            } catch {
              /* ignore */
            }
          }, 500)
        } catch {
          try {
            child.kill()
          } catch {
            /* ignore */
          }
        }
        this.setFailure('readiness-timeout', `Harness timed out after ${this.readinessTimeoutMs}ms`, null)
        this.scheduleAutoRestartOrRecover()
        reject(new Error('Harness readiness timeout'))
      }, this.readinessTimeoutMs)

      child.stderr?.on('data', (buf: Buffer) => this.pushStderr(buf.toString('utf8')))
      child.stdout?.on('data', () => undefined)

      child.on('message', (raw: unknown) => {
        const msg = raw as Partial<ReadyMessage> | null
        if (msg?.type === 'ready' && typeof msg.url === 'string' && typeof msg.wsUrl === 'string') {
          if (settled) return
          settled = true
          reachedReady = true
          clearTimeout(readyTimer)
          this.status = {
            state: 'ready',
            url: msg.url,
            wsUrl: msg.wsUrl,
            pid: typeof msg.pid === 'number' ? msg.pid : child.pid,
            restarts: this.status.restarts,
            lastFailure: this.status.lastFailure
          }
          if (this.lastProviderPayload) void this.syncProviders(this.lastProviderPayload)
          if (this.uptimeResetTimer) clearTimeout(this.uptimeResetTimer)
          this.uptimeResetTimer = setTimeout(() => {
            this.autoRestartsUsed = 0
            this.uptimeResetTimer = null
          }, 5 * 60_000)
          this.uptimeResetTimer.unref?.()
          resolve(this.getStatus())
        }
      })

      child.on('exit', (code: number) => {
        clearTimeout(readyTimer)
        if (this.uptimeResetTimer) {
          clearTimeout(this.uptimeResetTimer)
          this.uptimeResetTimer = null
        }
        if (this.child === child) this.child = null
        if (this.stopping) {
          this.status = { ...this.status, state: 'stopped', url: undefined, wsUrl: undefined, pid: undefined }
          if (!settled) {
            settled = true
            resolve(this.getStatus())
          }
          return
        }
        const detail = `Harness exited unexpectedly (code=${String(code)})`
        if (!reachedReady) {
          this.setFailure('early-exit', detail, code)
          if (!settled) {
            settled = true
            reject(new Error(detail))
          }
        } else {
          this.setFailure('runtime-crash', detail, code)
        }
        this.scheduleAutoRestartOrRecover()
      })
    })
    this.startPromise = run
    try {
      return await run
    } finally {
      if (this.startPromise === run) this.startPromise = null
    }
  }

  async stop(): Promise<void> {
    this.stopping = true
    if (this.restartTimer) {
      clearTimeout(this.restartTimer)
      this.restartTimer = null
    }
    const child = this.child
    this.child = null
    if (!child) {
      this.status = { ...this.status, state: 'stopped', url: undefined, wsUrl: undefined, pid: undefined }
      return
    }
    await new Promise<void>((resolve) => {
      const killTimer = setTimeout(() => {
        try {
          child.kill()
        } catch {
          /* ignore */
        }
      }, 6_000)
      const guardTimer = setTimeout(() => resolve(), 8_000)
      child.once('exit', () => {
        clearTimeout(killTimer)
        clearTimeout(guardTimer)
        resolve()
      })
      try {
        child.postMessage({ type: 'shutdown' })
      } catch {
        clearTimeout(killTimer)
        try {
          child.kill()
        } catch {
          clearTimeout(guardTimer)
          resolve()
        }
      }
    })
    this.status = { ...this.status, state: 'stopped', url: undefined, wsUrl: undefined, pid: undefined }
  }

  async restart(): Promise<HarnessStatus> {
    await this.stop()
    this.status.restarts += 1
    this.autoRestartsUsed = 0
    const next = await this.start()
    if (this.recoveryWin && !this.recoveryWin.isDestroyed()) {
      this.recoveryWin.close()
      this.recoveryWin = null
    }
    return next
  }

  openRecoveryWindow(): void {
    if (this.recoveryWin && !this.recoveryWin.isDestroyed()) {
      this.recoveryWin.focus()
      return
    }
    const win = new BrowserWindow({
      width: 600,
      height: 480,
      title: 'استرداد محرك Alto Clean',
      autoHideMenuBar: true,
      webPreferences: {
        preload: join(__dirname, '../preload/recovery.js'),
        contextIsolation: true,
        sandbox: true,
        nodeIntegration: false
      }
    })
    this.recoveryWin = win
    win.on('closed', () => {
      if (this.recoveryWin === win) this.recoveryWin = null
    })
    void win.loadFile(join(__dirname, '../renderer/recovery.html'))
  }
}
