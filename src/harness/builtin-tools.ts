import { spawn, spawnSync } from 'node:child_process'
import fsSync, { type Dirent } from 'node:fs'
import fs from 'node:fs/promises'
import path from 'node:path'
import { StringDecoder } from 'node:string_decoder'
import { Worker } from 'node:worker_threads'
import { buildChildEnv } from './child-env'
import { readVerifiedSpill, writeAtomicVerified } from './spill'
import type { ToolRegistry } from './tools'

const MAX_SHELL_OUTPUT_CHARS = 512 * 1024
const SEARCH_DEADLINE_MS = 10_000

const IGNORED_DIRS = new Set(['node_modules', '.git', 'dist', 'out', '.next', '.turbo', 'coverage'])
const BINARY_EXTS = new Set([
  '.png', '.jpg', '.jpeg', '.gif', '.webp', '.ico', '.bmp',
  '.mp3', '.mp4', '.wav', '.webm', '.ogg', '.avi', '.mov',
  '.zip', '.tar', '.gz', '.7z', '.rar', '.exe', '.dll', '.so',
  '.woff', '.woff2', '.ttf', '.otf', '.eot', '.pdf', '.docx', '.xlsx', '.pptx'
])

const BLOCKED_PATTERNS: ReadonlyArray<{ pattern: RegExp; label: string }> = [
  { pattern: /\bformat-volume\b/i, label: 'format-volume' },
  { pattern: /\bformat\s+[a-z]:/i, label: 'format drive' },
  { pattern: /\bdiskpart\b/i, label: 'diskpart' },
  { pattern: /\bclear-disk\b/i, label: 'clear-disk' },
  { pattern: /\bbcdedit\b/i, label: 'bcdedit' },
  { pattern: /\bvssadmin\b/i, label: 'vssadmin' },
  { pattern: /(?:^|[;&|]\s*)(?:shutdown|reboot|halt|poweroff)\b/i, label: 'shutdown/reboot' },
  { pattern: /\bstop-computer\b/i, label: 'stop-computer' },
  { pattern: /\brestart-computer\b/i, label: 'restart-computer' },
  { pattern: /\bcipher\s+\/w\b/i, label: 'cipher /w' },
  { pattern: /\breg(\.exe)?\s+delete\b/i, label: 'reg delete' },
  { pattern: /\bwevtutil\s+cl\b/i, label: 'wevtutil cl' },
  { pattern: /\brm\s+-[a-z]*(?:r[a-z]*f|f[a-z]*r)[a-z]*\s+(?:\/\*?|~|\$HOME|\$\{HOME\}|\$env:userprofile|\$env:homepath|%userprofile%)(?:\s|$|[\\/])/i, label: 'rm -rf root/home' },
  { pattern: /\bremove-item\b[^\n]*(?:-recurse\b[^\n]*-force\b|-force\b[^\n]*-recurse\b)[^\n]*(?:["']?[a-z]:[\\/]\*?["']?(?:\s|$)|["']?~[\\/]?["']?(?:\s|$)|\$env:userprofile\b|\$home\b)/i, label: 'Remove-Item -Recurse -Force root/home' }
]

function isEscapingRelative(rel: string): boolean {
  return rel === '..' || rel.startsWith(`..${path.sep}`) || rel.startsWith('../') || path.isAbsolute(rel)
}

function realpathNearestAncestor(targetPath: string): string {
  let current = path.resolve(targetPath)
  const suffix: string[] = []
  while (true) {
    if (fsSync.existsSync(current)) {
      const real = fsSync.realpathSync(current)
      return suffix.length > 0 ? path.join(real, ...suffix.reverse()) : real
    }
    const parent = path.dirname(current)
    if (parent === current) return targetPath
    suffix.push(path.basename(current))
    current = parent
  }
}

export function resolveSafePath(rawPath: string, cwd?: string): string {
  const base = cwd ? path.resolve(cwd) : process.cwd()
  const resolved = path.isAbsolute(rawPath) ? path.resolve(rawPath) : path.resolve(base, rawPath)
  if (cwd) {
    const rel = path.relative(base, resolved)
    if (isEscapingRelative(rel)) {
      throw new Error(`Path "${rawPath}" escapes workspace directory "${base}".`)
    }
    const realBase = fsSync.existsSync(base) ? fsSync.realpathSync(base) : base
    const realTarget = realpathNearestAncestor(resolved)
    const realRel = path.relative(realBase, realTarget)
    if (isEscapingRelative(realRel)) {
      throw new Error(`Path "${rawPath}" resolves outside workspace directory via symlink/junction.`)
    }
  }
  return resolved
}

/**
 * Splits a shell command on top-level unquoted `&&` so Windows PowerShell 5.1 can run chained commands safely.
 */
export function translateAndChainForPowerShell(command: string): string {
  const segments: string[] = []
  let current = ''
  let quote: '"' | "'" | null = null
  for (let i = 0; i < command.length; i++) {
    const ch = command[i]
    if (quote) {
      current += ch
      if (ch === '`' && quote === '"' && i + 1 < command.length) {
        current += command[++i]
      } else if (ch === quote) {
        quote = null
      }
      continue
    }
    if (ch === '"' || ch === "'") {
      quote = ch
      current += ch
      continue
    }
    if (ch === '|' && command[i + 1] === '|') {
      throw new Error(
        'Unsupported shell operator "||" on Windows PowerShell 5.1. Split into separate shell_exec calls instead.'
      )
    }
    if (ch === '&' && command[i + 1] === '&') {
      const part = current.trim()
      if (part) segments.push(part)
      current = ''
      i++
      continue
    }
    current += ch
  }
  const tail = current.trim()
  if (tail) segments.push(tail)
  if (segments.length <= 1) return command
  let out = `${segments[segments.length - 1]}; if (-not $?) { exit 1 }`
  for (let i = segments.length - 2; i >= 0; i--) {
    out = `${segments[i]}; if ($?) { ${out} } else { exit 1 }`
  }
  return out
}

const REGEX_WORKER_CODE = `
const { parentPort, workerData } = require('node:worker_threads');
const { pattern, lines, maxMatches } = workerData;
const re = new RegExp(pattern, 'i');
const hits = [];
for (let i = 0; i < lines.length && hits.length < maxMatches; i++) {
  if (re.test(lines[i])) hits.push(i);
}
parentPort.postMessage(hits);
`

function testRegexLinesInWorker(
  pattern: string,
  lines: string[],
  maxMatches: number,
  timeoutMs: number = 2_000,
  signal?: AbortSignal
): Promise<number[]> {
  return new Promise((resolve, reject) => {
    if (signal?.aborted) {
      reject(new Error('Search aborted.'))
      return
    }
    const worker = new Worker(REGEX_WORKER_CODE, {
      eval: true,
      workerData: { pattern, lines, maxMatches }
    })
    let settled = false
    const cleanup = (): void => {
      clearTimeout(timer)
      signal?.removeEventListener('abort', onAbort)
    }
    const onAbort = (): void => {
      if (settled) return
      settled = true
      cleanup()
      void worker.terminate()
      reject(new Error('Search aborted.'))
    }
    const timer = setTimeout(() => {
      if (settled) return
      settled = true
      cleanup()
      void worker.terminate()
      reject(new Error(`Regex search timed out after ${timeoutMs}ms (ReDoS protection).`))
    }, timeoutMs)
    signal?.addEventListener('abort', onAbort, { once: true })
    worker.once('message', (hits: number[]) => {
      if (settled) return
      settled = true
      cleanup()
      void worker.terminate()
      resolve(hits)
    })
    worker.once('error', (err) => {
      if (settled) return
      settled = true
      cleanup()
      void worker.terminate()
      reject(err)
    })
    worker.once('exit', (code) => {
      if (settled) return
      settled = true
      cleanup()
      if (code !== 0) reject(new Error(`Regex worker exited with code ${code}`))
      else resolve([])
    })
  })
}

function assertSafeSearchRegex(pattern: string): void {
  if (pattern.length > 200) {
    throw new Error('Regex pattern is too long (max 200 characters).')
  }
  if (/\([^)]*[+*][^)]*\)\s*[+*{]/.test(pattern) || /[+*]\s*[+*{]/.test(pattern)) {
    throw new Error('Regex pattern rejected due to nested/consecutive quantifiers (ReDoS protection).')
  }
}

let cachedWinShell: string | null = null
function resolveWindowsShell(): string {
  if (cachedWinShell) return cachedWinShell
  try {
    const check = spawnSync('where', ['pwsh.exe'], { windowsHide: true, stdio: 'ignore' })
    cachedWinShell = check.status === 0 ? 'pwsh.exe' : 'powershell.exe'
  } catch {
    cachedWinShell = 'powershell.exe'
  }
  return cachedWinShell
}

export function isBlockedShellCommand(cmd: string): string | null {
  for (const rule of BLOCKED_PATTERNS) {
    if (rule.pattern.test(cmd)) return `Blocked catastrophic command (${rule.label}).`
  }
  return null
}

export function killProcessTree(pid: number): Promise<void> {
  if (!Number.isInteger(pid) || pid <= 0) return Promise.resolve()
  if (process.platform === 'win32') {
    return new Promise<void>((resolve) => {
      const killer = spawn('taskkill', ['/PID', String(pid), '/T', '/F'], {
        windowsHide: true,
        stdio: 'ignore'
      })
      killer.once('close', () => resolve())
      killer.once('error', () => {
        try {
          process.kill(pid, 'SIGKILL')
        } catch {
          /* already exited */
        }
        resolve()
      })
    })
  }
  try {
    process.kill(-pid, 'SIGKILL')
  } catch {
    try {
      process.kill(pid, 'SIGKILL')
    } catch {
      /* already exited */
    }
  }
  return waitForGroupExit(pid)
}

/** SIGKILL is delivered asynchronously; callers such as app quit need the processes to be gone. */
async function waitForGroupExit(pid: number): Promise<void> {
  for (let attempt = 0; attempt < 100; attempt++) {
    try {
      process.kill(-pid, 0)
    } catch {
      return
    }
    await new Promise((resolve) => setTimeout(resolve, 20))
  }
}

const BINARY_FILE_RE = /\.(png|jpe?g|gif|webp|bmp|ico|pdf|docx|xlsx|pptx|mp3|wav|ogg|mp4|mov|webm|zip)$/i

export function registerCoreTools(registry: ToolRegistry): void {
  registry.register({
    name: 'echo_time',
    description: 'Return the current server ISO timestamp.',
    category: 'core',
    parameters: { type: 'object', properties: {}, additionalProperties: false },
    timeoutMs: 5_000,
    execute: async () => new Date().toISOString()
  })

  registry.register({
    name: 'read_spill',
    description: 'Read a spilled tool output file after verifying its SHA-256 checksum.',
    category: 'core',
    parameters: {
      type: 'object',
      properties: {
        path: { type: 'string', description: 'Absolute path to the spilled file' },
        sha256: { type: 'string', description: 'Expected SHA-256 hex digest' }
      },
      required: ['path', 'sha256'],
      additionalProperties: false
    },
    timeoutMs: 10_000,
    execute: async (args) => {
      const buf = await readVerifiedSpill(String(args.path), { sha256: String(args.sha256) })
      return buf.toString('utf8')
    }
  })

  registry.register({
    name: 'fs_read',
    description: 'Read a UTF-8 text file inside the workspace (optional 1-based inclusive startLine/endLine).',
    category: 'fs',
    parameters: {
      type: 'object',
      properties: {
        path: { type: 'string', description: 'File path (relative to workspace or inside it)' },
        startLine: { type: 'integer', description: 'Optional 1-based start line' },
        endLine: { type: 'integer', description: 'Optional 1-based end line' }
      },
      required: ['path'],
      additionalProperties: false
    },
    timeoutMs: 20_000,
    execute: async (args, ctx) => {
      const target = resolveSafePath(String(args.path), ctx.cwd)
      const content = await fs.readFile(target, 'utf8')
      const startLine = typeof args.startLine === 'number' ? args.startLine : undefined
      const endLine = typeof args.endLine === 'number' ? args.endLine : undefined
      if (startLine === undefined && endLine === undefined) return content
      const lines = content.split(/\r?\n/)
      const from = Math.max(1, startLine ?? 1)
      const to = Math.min(lines.length, endLine ?? lines.length)
      if (from > lines.length) return `File has ${lines.length} lines; startLine=${from} is past EOF.`
      return lines
        .slice(from - 1, to)
        .map((line, i) => `${from + i}: ${line}`)
        .join('\n')
    }
  })

  registry.register({
    name: 'fs_write',
    description: 'Atomically write UTF-8 text to a file (auto-creates missing parent directories; no need to call fs_mkdir first).',
    category: 'fs',
    parameters: {
      type: 'object',
      properties: {
        path: { type: 'string', description: 'Target file path' },
        content: { type: 'string', description: 'Full UTF-8 content' }
      },
      required: ['path', 'content'],
      additionalProperties: false
    },
    timeoutMs: 20_000,
    execute: async (args, ctx) => {
      // Text in a binary file is a broken file that looks like success.
      if (BINARY_FILE_RE.test(String(args.path))) {
        throw new Error(
          'fs_write only writes text; this would be a broken file. Use media_generate_image / media_generate_audio or doc_write. If that tool failed, tell the user it failed; do not imitate the file.'
        )
      }
      const target = resolveSafePath(String(args.path), ctx.cwd)
      const written = await writeAtomicVerified(path.dirname(target), target, String(args.content))
      return `Written ${written.bytes} bytes to ${written.path} (sha256: ${written.sha256.slice(0, 16)})`
    }
  })

  registry.register({
    name: 'fs_edit',
    description: 'Replace an exact unique substring in a file atomically. Fails if target is missing or occurs multiple times.',
    category: 'fs',
    parameters: {
      type: 'object',
      properties: {
        path: { type: 'string', description: 'Target file path' },
        target: { type: 'string', description: 'Exact text to replace (must occur once)' },
        replacement: { type: 'string', description: 'Replacement text' }
      },
      required: ['path', 'target', 'replacement'],
      additionalProperties: false
    },
    timeoutMs: 20_000,
    execute: async (args, ctx) => {
      const filePath = resolveSafePath(String(args.path), ctx.cwd)
      const target = String(args.target)
      const replacement = String(args.replacement)
      if (!target) throw new Error('target string cannot be empty.')
      const original = await fs.readFile(filePath, 'utf8')
      const firstIdx = original.indexOf(target)
      if (firstIdx < 0) throw new Error(`Target text not found in "${filePath}".`)
      if (original.indexOf(target, firstIdx + 1) >= 0) {
        throw new Error(`Target text appears multiple times in "${filePath}". Provide more surrounding context.`)
      }
      const updated = `${original.slice(0, firstIdx)}${replacement}${original.slice(firstIdx + target.length)}`
      const written = await writeAtomicVerified(path.dirname(filePath), filePath, updated)
      return `Edited ${written.path} (${written.bytes} bytes, sha256: ${written.sha256.slice(0, 16)})`
    }
  })

  registry.register({
    name: 'fs_mkdir',
    description: 'Create a directory (including missing parent directories) inside the workspace.',
    category: 'fs',
    parameters: {
      type: 'object',
      properties: { path: { type: 'string', description: 'Directory path to create' } },
      required: ['path'],
      additionalProperties: false
    },
    timeoutMs: 10_000,
    execute: async (args, ctx) => {
      const target = resolveSafePath(String(args.path), ctx.cwd)
      await fs.mkdir(target, { recursive: true })
      return `Directory ready: ${target}`
    }
  })

  registry.register({
    name: 'fs_list',
    description: 'List files and directories inside the workspace, skipping node_modules, .git, dist, out.',
    category: 'fs',
    parameters: {
      type: 'object',
      properties: {
        path: { type: 'string', description: 'Directory path (defaults to workspace root)' },
        maxDepth: { type: 'integer', description: 'Traversal depth (default 2, max 5)' },
        maxEntries: { type: 'integer', description: 'Maximum entries (default 200, max 500)' }
      },
      additionalProperties: false
    },
    timeoutMs: 15_000,
    execute: async (args, ctx) => {
      const root = resolveSafePath(typeof args.path === 'string' && args.path ? args.path : '.', ctx.cwd)
      const maxDepth = Math.min(Math.max(typeof args.maxDepth === 'number' ? args.maxDepth : 2, 1), 5)
      const maxEntries = Math.min(Math.max(typeof args.maxEntries === 'number' ? args.maxEntries : 200, 1), 500)
      const lines: string[] = []

      const walk = async (dir: string, depth: number): Promise<void> => {
        if (ctx.signal.aborted || lines.length >= maxEntries) return
        const entries: Dirent<string>[] = await fs.readdir(dir, { withFileTypes: true })
        entries.sort((a, b) => a.name.localeCompare(b.name))
        for (const ent of entries) {
          if (ctx.signal.aborted || lines.length >= maxEntries) return
          if (ent.isDirectory() && IGNORED_DIRS.has(ent.name)) continue
          const full = path.join(dir, ent.name)
          const rel = path.relative(root, full).replace(/\\/g, '/')
          lines.push(ent.isDirectory() ? `${rel}/` : rel)
          if (ent.isDirectory() && depth < maxDepth) await walk(full, depth + 1)
        }
      }

      await walk(root, 1)
      return lines.length > 0 ? lines.join('\n') : '(empty directory)'
    }
  })

  registry.register({
    name: 'fs_search',
    description: 'Recursively search text or regex across files inside the workspace.',
    category: 'fs',
    parameters: {
      type: 'object',
      properties: {
        query: { type: 'string', description: 'Literal text or regex pattern' },
        path: { type: 'string', description: 'Root directory (defaults to workspace root)' },
        isRegex: { type: 'boolean', description: 'Treat query as RegExp (default false)' },
        maxMatches: { type: 'integer', description: 'Maximum matches (default 50, max 200)' }
      },
      required: ['query'],
      additionalProperties: false
    },
    timeoutMs: 25_000,
    execute: async (args, ctx) => {
      const root = resolveSafePath(typeof args.path === 'string' && args.path ? args.path : '.', ctx.cwd)
      const query = String(args.query)
      if (!query) throw new Error('query cannot be empty.')
      let isRegex = false
      if (args.isRegex === true) {
        assertSafeSearchRegex(query)
        // Validate regex syntax eagerly before walking files
        new RegExp(query, 'i')
        isRegex = true
      }
      const lowerQuery = query.toLowerCase()
      const maxMatches = Math.min(Math.max(typeof args.maxMatches === 'number' ? args.maxMatches : 50, 1), 200)
      const matches: string[] = []
      const deadline = Date.now() + SEARCH_DEADLINE_MS

      const walk = async (dir: string): Promise<void> => {
        if (ctx.signal.aborted || matches.length >= maxMatches || Date.now() > deadline) return
        let entries: Dirent<string>[]
        try {
          entries = await fs.readdir(dir, { withFileTypes: true })
        } catch {
          return
        }
        for (const ent of entries) {
          if (ctx.signal.aborted || matches.length >= maxMatches || Date.now() > deadline) return
          if (ent.isDirectory()) {
            if (!IGNORED_DIRS.has(ent.name)) await walk(path.join(dir, ent.name))
            continue
          }
          if (BINARY_EXTS.has(path.extname(ent.name).toLowerCase())) continue
          const full = path.join(dir, ent.name)
          let lines: string[]
          try {
            const stat = await fs.stat(full)
            if (stat.size > 2_000_000) continue
            const text = await fs.readFile(full, 'utf8')
            if (text.includes('\0')) continue
            lines = text.split(/\r?\n/)
          } catch {
            continue
          }
          const rel = path.relative(root, full).replace(/\\/g, '/')
          if (isRegex) {
            const hitIndexes = await testRegexLinesInWorker(query, lines, maxMatches - matches.length, 2_000, ctx.signal)
            for (const i of hitIndexes) {
              if (matches.length >= maxMatches) break
              matches.push(`${rel}:${i + 1}: ${lines[i].trim().slice(0, 220)}`)
            }
          } else {
            for (let i = 0; i < lines.length && matches.length < maxMatches; i++) {
              if (lines[i].toLowerCase().includes(lowerQuery)) {
                matches.push(`${rel}:${i + 1}: ${lines[i].trim().slice(0, 220)}`)
              }
            }
          }
        }
      }

      await walk(root)
      if (ctx.signal.aborted) throw new Error('Search aborted.')
      return matches.length > 0 ? matches.join('\n') : 'No matches found.'
    }
  })

  registry.register({
    name: 'shell_exec',
    description: 'Run a shell command (PowerShell on Windows, /bin/sh on POSIX). Cancels cleanly via full process-tree termination.',
    category: 'shell',
    parameters: {
      type: 'object',
      properties: {
        command: { type: 'string', description: 'Shell command to execute' },
        cwd: { type: 'string', description: 'Optional working directory inside workspace' },
        timeoutMs: { type: 'integer', description: 'Timeout in ms (default 60000, max 300000)' }
      },
      required: ['command'],
      additionalProperties: false
    },
    timeoutMs: 300_000,
    execute: async (args, ctx) => {
      const command = String(args.command).trim()
      if (!command) throw new Error('command cannot be empty.')
      const blocked = isBlockedShellCommand(command)
      if (blocked) throw new Error(blocked)

      const cwd =
        typeof args.cwd === 'string' && args.cwd.trim()
          ? resolveSafePath(args.cwd.trim(), ctx.cwd)
          : ctx.cwd
            ? resolveSafePath('.', ctx.cwd)
            : process.cwd()
      const timeoutMs = Math.min(Math.max(typeof args.timeoutMs === 'number' ? args.timeoutMs : 60_000, 500), 300_000)

      return new Promise<{ content: string; isError: boolean; exitCode: number; errorCode?: 'TOOL_ERROR' }>((resolve, reject) => {
        const isWin = process.platform === 'win32'
        const safeEnv = buildChildEnv()
        const winShell = isWin ? resolveWindowsShell() : ''
        const winCmd = isWin
          ? `[Console]::OutputEncoding = [System.Text.Encoding]::UTF8; $OutputEncoding = [System.Text.Encoding]::UTF8; ${winShell.toLowerCase().includes('pwsh') ? (command.includes('&&') ? `${command}; if (-not $?) { exit 1 }` : command) : translateAndChainForPowerShell(command)}`
          : command
        const child = isWin
          ? spawn(winShell, ['-NoProfile', '-NonInteractive', '-Command', winCmd], {
              cwd,
              env: safeEnv,
              windowsHide: true,
              stdio: ['ignore', 'pipe', 'pipe']
            })
          : spawn('/bin/sh', ['-c', command], {
              cwd,
              env: safeEnv,
              detached: true,
              stdio: ['ignore', 'pipe', 'pipe']
            })

        let stdout = ''
        let stderr = ''
        let stdoutTruncated = false
        let stderrTruncated = false
        const stdoutDec = new StringDecoder('utf8')
        const stderrDec = new StringDecoder('utf8')
        let settled = false
        let aborted = false
        let timedOut = false

        const cleanup = (): void => {
          clearTimeout(timer)
          ctx.signal.removeEventListener('abort', onAbort)
        }

        const terminateAndSettle = (reason: string): void => {
          if (settled) return
          settled = true
          cleanup()
          const pid = child.pid
          const exitWait = new Promise<void>((res) => {
            if (child.exitCode !== null || child.signalCode !== null) {
              res()
              return
            }
            const guard = setTimeout(res, 1_500)
            child.once('close', () => {
              clearTimeout(guard)
              res()
            })
          })
          const killWait = pid ? killProcessTree(pid) : Promise.resolve()
          void Promise.all([killWait, exitWait]).then(() => reject(new Error(reason)))
        }

        const onAbort = (): void => {
          aborted = true
          terminateAndSettle('Command aborted and process tree terminated.')
        }

        const timer = setTimeout(() => {
          timedOut = true
          terminateAndSettle(`Command timed out after ${timeoutMs}ms and process tree was terminated.`)
        }, timeoutMs)

        ctx.signal.addEventListener('abort', onAbort, { once: true })
        child.stdout?.on('data', (chunk: Buffer) => {
          if (stdoutTruncated) return
          const text = stdoutDec.write(chunk)
          if (stdout.length + text.length > MAX_SHELL_OUTPUT_CHARS) {
            stdout += text.slice(0, MAX_SHELL_OUTPUT_CHARS - stdout.length) + '\n[... output truncated ...]'
            stdoutTruncated = true
          } else {
            stdout += text
          }
        })
        child.stderr?.on('data', (chunk: Buffer) => {
          if (stderrTruncated) return
          const text = stderrDec.write(chunk)
          if (stderr.length + text.length > MAX_SHELL_OUTPUT_CHARS) {
            stderr += text.slice(0, MAX_SHELL_OUTPUT_CHARS - stderr.length) + '\n[... output truncated ...]'
            stderrTruncated = true
          } else {
            stderr += text
          }
        })
        child.on('error', (err) => {
          if (settled) return
          cleanup()
          settled = true
          reject(err)
        })
        child.on('close', (code) => {
          if (settled || aborted || timedOut) return
          cleanup()
          settled = true
          if (!stdoutTruncated) stdout += stdoutDec.end()
          if (!stderrTruncated) stderr += stderrDec.end()
          const exitCode = code ?? -1
          const parts = [`exitCode: ${String(exitCode)}`]
          if (stdout.trim()) parts.push(`stdout:\n${stdout.trimEnd()}`)
          if (stderr.trim()) parts.push(`stderr:\n${stderr.trimEnd()}`)
          resolve({
            content: parts.join('\n\n'),
            exitCode,
            isError: exitCode !== 0,
            ...(exitCode !== 0 ? { errorCode: 'TOOL_ERROR' as const } : {})
          })
        })
      })
    }
  })
}
