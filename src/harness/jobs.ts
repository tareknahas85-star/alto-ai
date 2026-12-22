import { execFileSync, spawn, type ChildProcess } from 'node:child_process'
import { randomUUID } from 'node:crypto'
import { StringDecoder } from 'node:string_decoder'
import {
  isBlockedShellCommand,
  killProcessTree,
  resolveSafePath,
  translateAndChainForPowerShell
} from './builtin-tools'
import { buildChildEnv } from './child-env'
import type { ToolRegistry } from './tools'

const MAX_CONCURRENT_JOBS = 6
const MAX_LOG_CHARS = 64 * 1024

export type BackgroundJobStatus = 'running' | 'exited' | 'stopped'

export interface BackgroundJobSummary {
  id: string
  label: string
  pid: number | null
  command: string
  cwd: string
  status: BackgroundJobStatus
  exitCode: number | null
  startedAt: number
  endedAt?: number
}

interface InternalJob extends BackgroundJobSummary {
  child: ChildProcess
  logs: string
  stdoutDecoder: StringDecoder
  stderrDecoder: StringDecoder
}

export class BackgroundJobManager {
  private readonly jobs = new Map<string, InternalJob>()
  private exitHookRegistered = false

  constructor() {
    if (!this.exitHookRegistered) {
      this.exitHookRegistered = true
      process.once('exit', () => {
        this.killAllSync()
      })
    }
  }

  killAllSync(): void {
    for (const job of this.jobs.values()) {
      if (job.status !== 'running' || !job.pid) continue
      try {
        if (process.platform === 'win32') {
          execFileSync('taskkill', ['/PID', String(job.pid), '/T', '/F'], {
            stdio: 'ignore',
            windowsHide: true
          })
        } else {
          process.kill(-job.pid, 'SIGKILL')
        }
      } catch {
        try {
          job.child.kill('SIGKILL')
        } catch {
          /* ignore */
        }
      }
      job.status = 'stopped'
      job.endedAt = Date.now()
    }
  }

  private appendLog(job: InternalJob, chunk: string): void {
    if (!chunk) return
    job.logs += chunk
    if (job.logs.length > MAX_LOG_CHARS) {
      job.logs = `... [older logs truncated] ...\n${job.logs.slice(-MAX_LOG_CHARS)}`
    }
  }

  private toSummary(job: InternalJob): BackgroundJobSummary {
    return {
      id: job.id,
      label: job.label,
      pid: job.pid,
      command: job.command,
      cwd: job.cwd,
      status: job.status,
      exitCode: job.exitCode,
      startedAt: job.startedAt,
      ...(job.endedAt !== undefined ? { endedAt: job.endedAt } : {})
    }
  }

  startJob(opts: { command: string; cwd?: string; label?: string; shell?: string }): BackgroundJobSummary {
    const command = opts.command.trim()
    if (!command) throw new Error('command cannot be empty.')
    const blocked = isBlockedShellCommand(command)
    if (blocked) throw new Error(blocked)

    const runningCount = [...this.jobs.values()].filter((j) => j.status === 'running').length
    if (runningCount >= MAX_CONCURRENT_JOBS) {
      throw new Error(`Maximum concurrent background jobs (${MAX_CONCURRENT_JOBS}) reached. Stop an existing job first.`)
    }

    const cwd = opts.cwd ? resolveSafePath('.', opts.cwd) : process.cwd()
    const isWin = process.platform === 'win32'
    const env = buildChildEnv()

    const winShell = opts.shell ?? 'powershell.exe'
    const winCmd = isWin
      ? `[Console]::OutputEncoding = [System.Text.Encoding]::UTF8; $OutputEncoding = [System.Text.Encoding]::UTF8; ${winShell.toLowerCase().includes('pwsh') ? command : translateAndChainForPowerShell(command)}`
      : command

    const child = isWin
      ? spawn(winShell, ['-NoProfile', '-NonInteractive', '-Command', winCmd], {
          cwd,
          env,
          windowsHide: true,
          stdio: ['ignore', 'pipe', 'pipe']
        })
      : spawn('/bin/sh', ['-c', command], {
          cwd,
          env,
          detached: true,
          stdio: ['ignore', 'pipe', 'pipe']
        })

    const id = `job_${randomUUID().slice(0, 8)}`
    const job: InternalJob = {
      id,
      label: opts.label?.trim().slice(0, 60) || command.slice(0, 48),
      pid: child.pid ?? null,
      command,
      cwd,
      status: 'running',
      exitCode: null,
      startedAt: Date.now(),
      child,
      logs: '',
      stdoutDecoder: new StringDecoder('utf8'),
      stderrDecoder: new StringDecoder('utf8')
    }
    this.jobs.set(id, job)

    child.stdout?.on('data', (chunk: Buffer) => {
      this.appendLog(job, job.stdoutDecoder.write(chunk))
    })
    child.stderr?.on('data', (chunk: Buffer) => {
      this.appendLog(job, job.stderrDecoder.write(chunk))
    })
    child.on('error', (err) => {
      this.appendLog(job, `\n[job error] ${err.message}\n`)
      if (job.status === 'running') {
        job.status = 'exited'
        job.exitCode = -1
        job.endedAt = Date.now()
      }
    })
    child.on('close', (code) => {
      this.appendLog(job, job.stdoutDecoder.end() + job.stderrDecoder.end())
      if (job.status === 'running') {
        job.status = 'exited'
      }
      job.exitCode = code ?? -1
      job.endedAt = Date.now()
    })

    return this.toSummary(job)
  }

  getLogs(jobId: string, tailChars: number = 8000): { job: BackgroundJobSummary; logs: string } | null {
    const job = this.jobs.get(jobId.trim())
    if (!job) return null
    const limit = Math.min(Math.max(tailChars || 8000, 200), MAX_LOG_CHARS)
    return {
      job: this.toSummary(job),
      logs: job.logs.length > limit ? job.logs.slice(-limit) : job.logs
    }
  }

  listJobs(): BackgroundJobSummary[] {
    return [...this.jobs.values()]
      .sort((a, b) => b.startedAt - a.startedAt)
      .map((j) => this.toSummary(j))
  }

  async stopJob(jobId: string): Promise<BackgroundJobSummary | null> {
    const job = this.jobs.get(jobId.trim())
    if (!job) return null
    if (job.status === 'running') {
      job.status = 'stopped'
      job.endedAt = Date.now()
      if (job.pid) {
        await killProcessTree(job.pid)
        if (process.platform === 'win32') {
          await new Promise((r) => setTimeout(r, 150))
        }
      } else {
        try {
          job.child.kill('SIGKILL')
        } catch {
          /* ignore */
        }
      }
    }
    return this.toSummary(job)
  }

  async stopAll(): Promise<void> {
    const runningIds = [...this.jobs.values()].filter((j) => j.status === 'running').map((j) => j.id)
    await Promise.all(runningIds.map((id) => this.stopJob(id)))
  }
}

export function registerJobTools(registry: ToolRegistry, manager: BackgroundJobManager): void {
  if (!registry.get('job_start')) {
    registry.register({
      name: 'job_start',
      description: 'Start a long-running background shell job (e.g. dev server, watcher, build) and return its job ID immediately.',
      category: 'shell',
      parameters: {
        type: 'object',
        properties: {
          command: { type: 'string', description: 'Shell command to run in background' },
          label: { type: 'string', description: 'Optional short human-readable label' },
          cwd: { type: 'string', description: 'Optional working directory inside workspace' }
        },
        required: ['command'],
        additionalProperties: false
      },
      timeoutMs: 15_000,
      execute: async (args, ctx) => {
        const targetCwd =
          typeof args.cwd === 'string' && args.cwd.trim()
            ? resolveSafePath(args.cwd.trim(), ctx.cwd)
            : ctx.cwd
        const job = manager.startJob({
          command: String(args.command ?? ''),
          label: typeof args.label === 'string' ? args.label : undefined,
          cwd: targetCwd
        })
        return JSON.stringify(job, null, 2)
      }
    })
  }

  if (!registry.get('job_logs')) {
    registry.register({
      name: 'job_logs',
      description: 'Read recent stdout/stderr logs and status of a background job.',
      category: 'shell',
      parameters: {
        type: 'object',
        properties: {
          jobId: { type: 'string', description: 'Background job ID (e.g. job_...)' },
          tailChars: { type: 'integer', description: 'Max trailing characters to return (default 8000)' }
        },
        required: ['jobId'],
        additionalProperties: false
      },
      timeoutMs: 10_000,
      execute: async (args) => {
        const res = manager.getLogs(String(args.jobId ?? ''), Number(args.tailChars ?? 8000))
        if (!res) throw new Error(`Job "${String(args.jobId ?? '')}" not found.`)
        return `Job ${res.job.id} [${res.job.status}${res.job.exitCode !== null ? `, exit=${res.job.exitCode}` : ''}] (${res.job.label})\n\n${res.logs || '(no output yet)'}`
      }
    })
  }

  if (!registry.get('job_list')) {
    registry.register({
      name: 'job_list',
      description: 'List all background jobs started during this session with their statuses.',
      category: 'shell',
      parameters: { type: 'object', properties: {}, additionalProperties: false },
      timeoutMs: 10_000,
      execute: async () => {
        const list = manager.listJobs()
        if (list.length === 0) return '(no background jobs)'
        return JSON.stringify(list, null, 2)
      }
    })
  }

  if (!registry.get('job_stop')) {
    registry.register({
      name: 'job_stop',
      description: 'Stop a running background job and terminate its process tree.',
      category: 'shell',
      parameters: {
        type: 'object',
        properties: {
          jobId: { type: 'string', description: 'Background job ID (e.g. job_...)' }
        },
        required: ['jobId'],
        additionalProperties: false
      },
      timeoutMs: 15_000,
      execute: async (args) => {
        const stopped = await manager.stopJob(String(args.jobId ?? ''))
        if (!stopped) throw new Error(`Job "${String(args.jobId ?? '')}" not found.`)
        return `Stopped job ${stopped.id} (${stopped.label}).`
      }
    })
  }
}
