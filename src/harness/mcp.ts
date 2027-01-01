import { spawn, type ChildProcessWithoutNullStreams } from 'node:child_process'
import { createCipheriv, createDecipheriv, createHash, randomBytes, randomUUID } from 'node:crypto'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { quarantineCorruptFile, writeJsonAtomic } from './atomic-write'
import { killProcessTree } from './builtin-tools'
import { buildChildEnv } from './child-env'
import { ensureProjectAltoDir } from './projects'
import type { JsonSchemaProperty, ToolDefinition, ToolParameterSchema } from './tools'
import { APP_VERSION } from './version'

const ENC_V2_PREFIX = 'enc2:'

function encryptEnvValue(val: string, keyBuf: Buffer | null): string {
  if (!keyBuf || !val || val.startsWith(ENC_V2_PREFIX)) return val
  const iv = randomBytes(12)
  const cipher = createCipheriv('aes-256-gcm', keyBuf, iv)
  const ct = Buffer.concat([cipher.update(val, 'utf8'), cipher.final()])
  const tag = cipher.getAuthTag()
  return `${ENC_V2_PREFIX}${iv.toString('base64')}:${tag.toString('base64')}:${ct.toString('base64')}`
}

function decryptEnvValue(val: string, keyBuf: Buffer | null): { value: string; failed: boolean } {
  if (!val.startsWith(ENC_V2_PREFIX)) return { value: val, failed: false }
  if (!keyBuf) return { value: '', failed: true }
  try {
    const parts = val.slice(ENC_V2_PREFIX.length).split(':')
    if (parts.length !== 3) return { value: '', failed: true }
    const iv = Buffer.from(parts[0], 'base64')
    const tag = Buffer.from(parts[1], 'base64')
    const ct = Buffer.from(parts[2], 'base64')
    const decipher = createDecipheriv('aes-256-gcm', keyBuf, iv)
    decipher.setAuthTag(tag)
    return { value: Buffer.concat([decipher.update(ct), decipher.final()]).toString('utf8'), failed: false }
  } catch {
    return { value: '', failed: true }
  }
}

export interface McpServerConfig {
  id: string
  name: string
  command: string
  args: string[]
  env?: Record<string, string>
  cwd?: string
  enabled: boolean
  preferredTools?: string[]
}

export interface McpServerSaveInput extends Omit<McpServerConfig, 'env'> {
  env?: Record<string, string>
  keepExistingEnv?: boolean
}

export interface McpDiscoveredTool {
  name: string
  fullName: string
  description: string
  inputSchema: ToolParameterSchema
}

export interface McpServerStatus {
  id: string
  name: string
  command: string
  args: string[]
  cwd?: string
  enabled: boolean
  envKeys: string[]
  decryptFailed?: boolean
  status: 'disconnected' | 'connecting' | 'connected' | 'error'
  toolCount: number
  tools: Array<{ name: string; fullName: string; description: string }>
  error?: string
}

const WINDOWS_CMD_SHIMS = new Set(['npx', 'npm', 'pnpm', 'yarn', 'uvx'])

function sanitizeNameSegment(raw: string): string {
  const cleaned = raw.trim().replace(/[^a-zA-Z0-9_-]+/g, '_').replace(/^_+|_+$/g, '')
  return cleaned.slice(0, 32) || 'srv'
}

const MAX_TOOLS_PER_CONNECTOR = 20
/** With Alto's own tools (up to 30) this stays within the 128 tools the OpenAI API accepts. */
const MAX_CONNECTOR_TOOLS = 98

export function buildMcpToolName(serverId: string, toolName: string): string {
  const safeSrv = sanitizeNameSegment(serverId)
  const safeTool = sanitizeNameSegment(toolName)
  const candidate = `mcp__${safeSrv}__${safeTool}`
  if (candidate.length <= 64) return candidate
  const hash = createHash('sha256').update(`${serverId}:${toolName}`).digest('hex').slice(0, 6)
  const prefix = `mcp__${safeSrv.slice(0, 20)}__`
  const maxToolLen = Math.max(4, 64 - prefix.length - 1 - hash.length)
  return `${prefix}${safeTool.slice(0, maxToolLen)}_${hash}`
}

export function prioritizeTools(tools: McpDiscoveredTool[], preferred?: string[]): McpDiscoveredTool[] {
  if (!preferred || preferred.length === 0) return tools
  const byName = new Map(tools.map((t) => [t.name, t]))
  const chosen = new Set<string>()
  const out: McpDiscoveredTool[] = []
  for (const name of preferred) {
    const t = byName.get(name)
    if (t && !chosen.has(t.name)) {
      chosen.add(t.name)
      out.push(t)
    }
  }
  for (const t of tools) {
    if (!chosen.has(t.name)) out.push(t)
  }
  return out
}

export function relocateMcpScreenshotLinks(text: string, baseDir: string, saveDir?: string): string {
  if (!saveDir?.trim() || !text) return text
  const copied: string[] = []
  const copiedSet = new Set<string>()

  const relocatePath = (rawPath: string): string | null => {
    const clean = rawPath.trim()
    if (!clean || /^https?:\/\//i.test(clean)) return null
    const srcPath = path.isAbsolute(clean) ? clean : path.resolve(baseDir, clean)
    if (!fs.existsSync(srcPath)) return null
    try {
      if (!fs.statSync(srcPath).isFile()) return null
    } catch {
      return null
    }
    const destDir = path.join(ensureProjectAltoDir(saveDir), 'screenshots')
    const destName = path.basename(srcPath)
    const destPath = path.join(destDir, destName)
    if (path.resolve(srcPath).toLowerCase() !== path.resolve(destPath).toLowerCase()) {
      fs.mkdirSync(destDir, { recursive: true })
      fs.copyFileSync(srcPath, destPath)
    }
    if (!copiedSet.has(destPath)) {
      copiedSet.add(destPath)
      copied.push(destPath)
    }
    return `.alto/screenshots/${destName}`
  }

  let out = text.replace(
    /\[([^\]]+)\]\(([^)]+\.(?:png|jpe?g|webp))\)/gi,
    (full, label: string, rawPath: string) => {
      const nextRel = relocatePath(rawPath)
      return nextRel ? `[${label}](${nextRel})` : full
    }
  )

  if (copied.length === 0) {
    out = out.replace(
      /(\.playwright-mcp[\\/][^\s)"']+\.(?:png|jpe?g|webp))/gi,
      (full) => relocatePath(full) ?? full
    )
  }

  if (copied.length > 0) {
    const lines = copied.map((p) => `[Screenshot saved to workspace: ${p}]`)
    out = `${out}\n${lines.join('\n')}`
  }
  return out
}

export function normalizeInputSchema(raw: unknown): ToolParameterSchema {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
    return { type: 'object', properties: {} }
  }
  const rec = raw as Record<string, unknown>
  const rawProps = rec.properties
  const properties: Record<string, JsonSchemaProperty> = {}
  if (rawProps && typeof rawProps === 'object' && !Array.isArray(rawProps)) {
    for (const [k, v] of Object.entries(rawProps)) {
      if (v && typeof v === 'object' && !Array.isArray(v)) {
        properties[k] = v as JsonSchemaProperty
      }
    }
  }
  const required = Array.isArray(rec.required)
    ? rec.required.filter((r): r is string => typeof r === 'string' && Object.hasOwn(properties, r))
    : undefined
  return {
    type: 'object',
    properties,
    ...(required && required.length > 0 ? { required } : {})
  }
}

interface PendingRpc {
  resolve: (value: unknown) => void
  reject: (err: Error) => void
  timer: ReturnType<typeof setTimeout>
  cleanupAbort: () => void
}

class McpStdioConnection {
  private readonly cfg: McpServerConfig
  private readonly onUnexpectedClose?: (errMsg: string) => void
  private child: ChildProcessWithoutNullStreams | null = null
  private nextId = 1
  private stdoutBuf = ''
  private stderrTail = ''
  private readonly pending = new Map<number, PendingRpc>()
  private closed = false

  constructor(cfg: McpServerConfig, onUnexpectedClose?: (errMsg: string) => void) {
    this.cfg = cfg
    this.onUnexpectedClose = onUnexpectedClose
  }

  private rejectAll(err: Error): void {
    for (const [id, entry] of this.pending.entries()) {
      clearTimeout(entry.timer)
      entry.cleanupAbort()
      this.pending.delete(id)
      entry.reject(err)
    }
  }

  private handleLine(line: string): void {
    const trimmed = line.trim()
    if (!trimmed || !trimmed.startsWith('{')) return
    let msg: { id?: unknown; method?: unknown; result?: unknown; error?: { message?: string; code?: number } }
    try {
      msg = JSON.parse(trimmed)
    } catch {
      return
    }
    // Incoming server request or notification (never match against pending RPC replies)
    if (typeof msg.method === 'string') {
      if (msg.id !== undefined && msg.id !== null && this.child?.stdin?.writable) {
        try {
          if (msg.method === 'ping') {
            this.child.stdin.write(`${JSON.stringify({ jsonrpc: '2.0', id: msg.id, result: {} })}\n`)
          } else {
            this.child.stdin.write(
              `${JSON.stringify({ jsonrpc: '2.0', id: msg.id, error: { code: -32601, message: 'Method not found' } })}\n`
            )
          }
        } catch {
          /* ignore broken pipe */
        }
      }
      return
    }
    if (typeof msg.id !== 'number') return
    const pending = this.pending.get(msg.id)
    if (!pending) return
    this.pending.delete(msg.id)
    clearTimeout(pending.timer)
    pending.cleanupAbort()
    if (msg.error) {
      pending.reject(new Error(msg.error.message || `MCP RPC error ${String(msg.error.code ?? '')}`))
    } else {
      pending.resolve(msg.result)
    }
  }

  private notify(method: string, params: Record<string, unknown> = {}): void {
    if (!this.child?.stdin?.writable) return
    try {
      this.child.stdin.write(`${JSON.stringify({ jsonrpc: '2.0', method, params })}\n`)
    } catch {
      /* ignore write errors during close */
    }
  }

  private request(
    method: string,
    params: Record<string, unknown>,
    timeoutMs: number = 20_000,
    signal?: AbortSignal
  ): Promise<unknown> {
    if (!this.child?.stdin?.writable) {
      return Promise.reject(new Error(`MCP server "${this.cfg.name}" is not connected.`))
    }
    if (signal?.aborted) {
      return Promise.reject(new Error(`MCP request "${method}" aborted.`))
    }
    const id = this.nextId++
    return new Promise<unknown>((resolve, reject) => {
      const timer = setTimeout(() => {
        const p = this.pending.get(id)
        if (!p) return
        this.pending.delete(id)
        p.cleanupAbort()
        reject(new Error(`MCP request "${method}" timed out after ${timeoutMs}ms.`))
      }, timeoutMs)

      const onAbort = (): void => {
        const p = this.pending.get(id)
        if (!p) return
        this.pending.delete(id)
        clearTimeout(timer)
        this.notify('notifications/cancelled', { requestId: id, reason: 'aborted' })
        reject(new Error(`MCP request "${method}" aborted.`))
      }
      const cleanupAbort = (): void => {
        signal?.removeEventListener('abort', onAbort)
      }
      signal?.addEventListener('abort', onAbort, { once: true })

      this.pending.set(id, { resolve, reject, timer, cleanupAbort })
      try {
        this.child!.stdin.write(`${JSON.stringify({ jsonrpc: '2.0', id, method, params })}\n`)
      } catch (err) {
        this.pending.delete(id)
        clearTimeout(timer)
        cleanupAbort()
        reject(err instanceof Error ? err : new Error(String(err)))
      }
    })
  }

  async connect(): Promise<McpDiscoveredTool[]> {
    const cmd = this.cfg.command.trim()
    if (!cmd) throw new Error('MCP command is required.')
    const baseName = path.basename(cmd).toLowerCase().replace(/\.(cmd|exe)$/i, '')
    const useShell = process.platform === 'win32' && WINDOWS_CMD_SHIMS.has(baseName)

    const env = buildChildEnv(this.cfg.env)
    const spawnArgs = useShell
      ? this.cfg.args.map((a) => (/\s/.test(a) ? `"${a.replace(/"/g, '\\"')}"` : a))
      : this.cfg.args
    const child = spawn(cmd, spawnArgs, {
      cwd: this.cfg.cwd?.trim() || undefined,
      env,
      windowsHide: true,
      shell: useShell,
      detached: process.platform !== 'win32',
      stdio: ['pipe', 'pipe', 'pipe']
    })
    this.child = child
    child.stdin.on('error', () => {
      /* ignore EPIPE when MCP server dies mid-write */
    })

    child.stdout.setEncoding('utf8')
    child.stdout.on('data', (chunk: string) => {
      this.stdoutBuf += chunk
      const lines = this.stdoutBuf.split('\n')
      this.stdoutBuf = lines.pop() ?? ''
      for (const ln of lines) this.handleLine(ln)
    })

    child.stderr.setEncoding('utf8')
    child.stderr.on('data', (chunk: string) => {
      this.stderrTail = `${this.stderrTail}${chunk}`.slice(-1000)
    })

    child.once('error', (err) => {
      this.rejectAll(new Error(`MCP spawn failed: ${err.message}`))
    })
    child.once('exit', (code) => {
      this.child = null
      if (!this.closed) {
        const suffix = this.stderrTail.trim() ? ` (${this.stderrTail.trim().slice(-200)})` : ''
        const errMsg = `MCP server "${this.cfg.name}" exited with code ${String(code ?? -1)}${suffix}`
        this.rejectAll(new Error(errMsg))
        this.onUnexpectedClose?.(errMsg)
      }
    })

    await this.request(
      'initialize',
      {
        protocolVersion: '2024-11-05',
        capabilities: {},
        clientInfo: { name: 'alto-clean', version: APP_VERSION }
      },
      60_000
    )
    this.notify('notifications/initialized', {})

    const discovered: McpDiscoveredTool[] = []
    const seenNames = new Set<string>()
    let cursor: string | undefined
    for (let page = 0; page < 10; page++) {
      const listRes = (await this.request(
        'tools/list',
        cursor ? { cursor } : {},
        20_000
      )) as {
        tools?: Array<{ name?: unknown; description?: unknown; inputSchema?: unknown }>
        nextCursor?: unknown
      }
      const rawTools = Array.isArray(listRes?.tools) ? listRes.tools : []
      for (const item of rawTools) {
        if (!item || typeof item.name !== 'string' || !item.name.trim()) continue
        const tName = item.name.trim()
        if (seenNames.has(tName)) continue
        seenNames.add(tName)
        discovered.push({
          name: tName,
          fullName: buildMcpToolName(this.cfg.id, tName),
          description:
            typeof item.description === 'string' && item.description.trim()
              ? item.description.trim()
              : `MCP tool ${tName} (${this.cfg.name})`,
          inputSchema: normalizeInputSchema(item.inputSchema)
        })
      }
      if (typeof listRes?.nextCursor === 'string' && listRes.nextCursor.trim()) {
        cursor = listRes.nextCursor.trim()
      } else {
        break
      }
    }
    return discovered
  }

  async callTool(
    toolName: string,
    args: Record<string, unknown>,
    signal?: AbortSignal,
    saveDir?: string
  ): Promise<{ content: string; image?: string }> {
    const res = (await this.request(
      'tools/call',
      { name: toolName, arguments: args },
      60_000,
      signal
    )) as {
      isError?: boolean
      content?: Array<{ type?: string; text?: string; data?: string; mimeType?: string; resource?: { uri?: string; text?: string } }>
    }
    const parts: string[] = []
    let image: string | undefined
    if (Array.isArray(res?.content)) {
      const baseDir = this.cfg.cwd?.trim() || process.cwd()
      for (const item of res.content) {
        if (!item || typeof item !== 'object') continue
        if (item.type === 'text' && typeof item.text === 'string') {
          parts.push(relocateMcpScreenshotLinks(item.text, baseDir, saveDir))
        } else if (item.type === 'resource' && item.resource?.text) parts.push(item.resource.text)
        else if (item.type === 'image') {
          if (typeof item.data === 'string' && item.data.trim()) {
            image = `data:${item.mimeType ?? 'image/png'};base64,${item.data.trim()}`
            try {
              const dir = saveDir?.trim()
                ? path.join(ensureProjectAltoDir(saveDir.trim()), 'screenshots')
                : path.join(os.tmpdir(), 'alto-screenshots')
              fs.mkdirSync(dir, { recursive: true })
              const mime = (item.mimeType ?? '').toLowerCase()
              const ext = mime.includes('jpeg') || mime.includes('jpg') ? 'jpg' : mime.includes('webp') ? 'webp' : 'png'
              const fileName = `mcp-${sanitizeNameSegment(toolName)}-${Date.now()}-${randomUUID().slice(0, 6)}.${ext}`
              const outPath = path.join(dir, fileName)
              fs.writeFileSync(outPath, Buffer.from(item.data.trim(), 'base64'))
              parts.push(`[Screenshot saved: ${outPath}]`)
            } catch {
              parts.push(`[image: ${item.mimeType ?? 'image/*'}]`)
            }
          } else {
            parts.push(`[image: ${item.mimeType ?? 'image/*'}]`)
          }
        } else parts.push(JSON.stringify(item))
      }
    }
    const output = parts.join('\n').trim() || JSON.stringify(res ?? {})
    if (res?.isError) throw new Error(output)
    return { content: output, ...(image ? { image } : {}) }
  }

  async close(): Promise<void> {
    this.closed = true
    const child = this.child
    this.child = null
    this.rejectAll(new Error(`MCP server "${this.cfg.name}" disconnected.`))
    if (!child) return
    try {
      child.stdin.end()
    } catch {
      /* ignore */
    }
    if (child.pid) {
      await killProcessTree(child.pid)
    }
  }
}

interface RuntimeEntry {
  status: 'disconnected' | 'connecting' | 'connected' | 'error'
  conn?: McpStdioConnection
  tools: McpDiscoveredTool[]
  error?: string
}

export class McpManager {
  private readonly configPath: string
  private readonly keyBuf: Buffer | null
  private configs: McpServerConfig[] = []
  private readonly preservedEncryptedEnv = new Map<string, Record<string, string>>()
  private readonly decryptFailedIds = new Set<string>()
  private readonly runtimes = new Map<string, RuntimeEntry>()
  private readonly inFlightConnects = new Map<string, Promise<McpServerStatus>>()

  /** `prepareLaunch` adjusts what is started; its changes are never saved or shown. */
  constructor(
    configPath: string,
    secretKeyHex?: string,
    private readonly prepareLaunch: (cfg: McpServerConfig) => McpServerConfig = (cfg) => cfg
  ) {
    this.configPath = configPath
    this.keyBuf =
      secretKeyHex && /^[0-9a-f]{64}$/i.test(secretKeyHex.trim())
        ? Buffer.from(secretKeyHex.trim(), 'hex')
        : null
    this.loadFromDisk()
  }

  private persistConfigs(): void {
    const serialized = this.configs.map((cfg) => {
      const preserved = this.preservedEncryptedEnv.get(cfg.id) ?? {}
      const encrypted = cfg.env
        ? Object.fromEntries(
            Object.entries(cfg.env).map(([k, v]) => [k, encryptEnvValue(v, this.keyBuf)])
          )
        : {}
      const mergedEnv = { ...preserved, ...encrypted }
      return {
        ...cfg,
        ...(Object.keys(mergedEnv).length > 0 ? { env: mergedEnv } : {})
      }
    })
    writeJsonAtomic(this.configPath, { servers: serialized })
  }

  private loadFromDisk(): void {
    this.preservedEncryptedEnv.clear()
    this.decryptFailedIds.clear()
    let hadPlaintextEnv = false
    try {
      const raw = JSON.parse(fs.readFileSync(this.configPath, 'utf8')) as { servers?: unknown }
      if (!Array.isArray(raw.servers)) return
      this.configs = raw.servers
        .filter((s): s is McpServerConfig => Boolean(s && typeof s === 'object' && typeof (s as McpServerConfig).id === 'string'))
        .map((s) => {
          const id = s.id.trim()
          let decryptedEnv: Record<string, string> | undefined
          if (s.env && typeof s.env === 'object') {
            decryptedEnv = {}
            const preserved: Record<string, string> = {}
            for (const [k, v] of Object.entries(s.env)) {
              if (typeof v !== 'string') continue
              if (v && !v.startsWith(ENC_V2_PREFIX)) {
                hadPlaintextEnv = true
              }
              const res = decryptEnvValue(v, this.keyBuf)
              if (res.failed) {
                preserved[k] = v
                this.decryptFailedIds.add(id)
              } else {
                decryptedEnv[k] = res.value
              }
            }
            if (Object.keys(preserved).length > 0) {
              this.preservedEncryptedEnv.set(id, preserved)
            }
          }
          return {
            id,
            name: (s.name || s.id).trim(),
            command: (s.command || '').trim(),
            args: Array.isArray(s.args) ? s.args.map(String) : [],
            ...(decryptedEnv && Object.keys(decryptedEnv).length > 0 ? { env: decryptedEnv } : {}),
            cwd: typeof s.cwd === 'string' && s.cwd.trim() ? s.cwd.trim() : undefined,
            enabled: s.enabled !== false,
            ...(Array.isArray(s.preferredTools) && s.preferredTools.length > 0
              ? { preferredTools: s.preferredTools.filter((t): t is string => typeof t === 'string' && t.trim().length > 0) }
              : {})
          }
        })
      if (this.keyBuf && hadPlaintextEnv) {
        this.persistConfigs()
      }
    } catch (err) {
      if ((err as NodeJS.ErrnoException)?.code !== 'ENOENT') {
        quarantineCorruptFile(this.configPath)
      }
      this.configs = []
    }
  }

  private toStatus(cfg: McpServerConfig): McpServerStatus {
    const rt = this.runtimes.get(cfg.id)
    const preservedKeys = Object.keys(this.preservedEncryptedEnv.get(cfg.id) ?? {})
    const envKeys = [...new Set([...Object.keys(cfg.env ?? {}), ...preservedKeys])]
    return {
      id: cfg.id,
      name: cfg.name,
      command: cfg.command,
      args: cfg.args,
      cwd: cfg.cwd,
      enabled: cfg.enabled,
      envKeys,
      ...(this.decryptFailedIds.has(cfg.id) ? { decryptFailed: true } : {}),
      status: rt?.status ?? 'disconnected',
      toolCount: rt?.tools.length ?? 0,
      tools: (rt?.tools ?? []).map((t) => ({ name: t.name, fullName: t.fullName, description: t.description })),
      ...(rt?.error ? { error: rt.error } : {})
    }
  }

  listServers(): McpServerStatus[] {
    return this.configs.map((cfg) => this.toStatus(cfg))
  }

  async saveServers(nextInputs: McpServerSaveInput[]): Promise<McpServerStatus[]> {
    const prevMap = new Map(this.configs.map((c) => [c.id, c]))
    const nextConfigs: McpServerConfig[] = []

    for (const inp of nextInputs) {
      if (!inp || typeof inp.id !== 'string' || !inp.id.trim()) continue
      const id = inp.id.trim()
      const prev = prevMap.get(id)
      const mergedEnv =
        inp.env && Object.keys(inp.env).length > 0
          ? inp.keepExistingEnv && prev?.env
            ? { ...prev.env, ...inp.env }
            : { ...inp.env }
          : inp.keepExistingEnv !== false
            ? prev?.env
            : undefined
      if (inp.keepExistingEnv === false) {
        this.preservedEncryptedEnv.delete(id)
        this.decryptFailedIds.delete(id)
      } else if (inp.env && this.preservedEncryptedEnv.has(id)) {
        const preserved = { ...this.preservedEncryptedEnv.get(id)! }
        for (const [k, v] of Object.entries(inp.env)) {
          if (typeof v === 'string' && v.length > 0) delete preserved[k]
        }
        if (Object.keys(preserved).length === 0) {
          this.preservedEncryptedEnv.delete(id)
          this.decryptFailedIds.delete(id)
        } else {
          this.preservedEncryptedEnv.set(id, preserved)
        }
      }
      const preferredTools = Array.isArray(inp.preferredTools)
        ? inp.preferredTools.filter((t): t is string => typeof t === 'string' && t.trim().length > 0)
        : prev?.preferredTools
      nextConfigs.push({
        id,
        name: (inp.name || id).trim().slice(0, 60),
        command: (inp.command || '').trim(),
        args: Array.isArray(inp.args) ? inp.args.map((a) => String(a).trim()).filter(Boolean) : [],
        ...(mergedEnv && Object.keys(mergedEnv).length > 0 ? { env: mergedEnv } : {}),
        ...(typeof inp.cwd === 'string' && inp.cwd.trim() ? { cwd: inp.cwd.trim() } : {}),
        enabled: inp.enabled !== false,
        ...(preferredTools && preferredTools.length > 0 ? { preferredTools } : {})
      })
    }

    const nextIds = new Set(nextConfigs.map((c) => c.id))
    for (const prev of this.configs) {
      const next = nextConfigs.find((c) => c.id === prev.id)
      const changed =
        !next ||
        !next.enabled ||
        next.command !== prev.command ||
        next.cwd !== prev.cwd ||
        JSON.stringify(next.args) !== JSON.stringify(prev.args) ||
        JSON.stringify(next.env ?? {}) !== JSON.stringify(prev.env ?? {})
      if (changed || !nextIds.has(prev.id)) {
        await this.disconnectServer(prev.id)
      }
      if (!nextIds.has(prev.id)) {
        this.preservedEncryptedEnv.delete(prev.id)
        this.decryptFailedIds.delete(prev.id)
      }
    }

    this.configs = nextConfigs
    this.persistConfigs()
    return this.listServers()
  }

  async upsertServer(inp: McpServerSaveInput): Promise<McpServerStatus> {
    if (!inp || typeof inp.id !== 'string' || !inp.id.trim()) {
      throw new Error('MCP server id is required.')
    }
    const id = inp.id.trim()
    const prev = this.configs.find((c) => c.id === id)
    const mergedEnv =
      inp.env && Object.keys(inp.env).length > 0
        ? inp.keepExistingEnv !== false && prev?.env
          ? { ...prev.env, ...inp.env }
          : { ...inp.env }
        : inp.keepExistingEnv !== false
          ? prev?.env
          : undefined
    const preferredTools = Array.isArray(inp.preferredTools)
      ? inp.preferredTools.filter((t): t is string => typeof t === 'string' && t.trim().length > 0)
      : prev?.preferredTools
    const nextCfg: McpServerConfig = {
      id,
      name: (inp.name || id).trim().slice(0, 60),
      command: (inp.command || '').trim(),
      args: Array.isArray(inp.args) ? inp.args.map((a) => String(a).trim()).filter(Boolean) : [],
      ...(mergedEnv && Object.keys(mergedEnv).length > 0 ? { env: mergedEnv } : {}),
      ...(typeof inp.cwd === 'string' && inp.cwd.trim() ? { cwd: inp.cwd.trim() } : {}),
      enabled: inp.enabled !== false,
      ...(preferredTools && preferredTools.length > 0 ? { preferredTools } : {})
    }
    if (prev) {
      const changed =
        !nextCfg.enabled ||
        nextCfg.command !== prev.command ||
        nextCfg.cwd !== prev.cwd ||
        JSON.stringify(nextCfg.args) !== JSON.stringify(prev.args) ||
        JSON.stringify(nextCfg.env ?? {}) !== JSON.stringify(prev.env ?? {})
      if (changed) await this.disconnectServer(id)
      this.configs = this.configs.map((c) => (c.id === id ? nextCfg : c))
    } else {
      this.configs = [...this.configs, nextCfg]
    }
    this.persistConfigs()
    return this.toStatus(nextCfg)
  }

  getDecryptedEnv(serverId: string): Record<string, string> | undefined {
    const cfg = this.configs.find((c) => c.id === serverId)
    if (!cfg?.env) return undefined
    return { ...cfg.env }
  }

  async removeServer(id: string): Promise<boolean> {
    const idx = this.configs.findIndex((c) => c.id === id)
    if (idx < 0) return false
    await this.disconnectServer(id)
    this.configs = this.configs.filter((c) => c.id !== id)
    this.preservedEncryptedEnv.delete(id)
    this.decryptFailedIds.delete(id)
    this.persistConfigs()
    return true
  }

  async connectServer(id: string): Promise<McpServerStatus> {
    const cfg = this.configs.find((c) => c.id === id)
    if (!cfg) throw new Error(`MCP server "${id}" not found.`)
    const existing = this.runtimes.get(id)
    if (existing?.status === 'connected' && existing.conn) return this.toStatus(cfg)
    const inflight = this.inFlightConnects.get(id)
    if (inflight) return inflight

    const task = (async (): Promise<McpServerStatus> => {
      if (existing?.conn) await existing.conn.close().catch(() => {})
      this.runtimes.set(id, { status: 'connecting', tools: [] })
      let conn: McpStdioConnection | null = null
      conn = new McpStdioConnection(this.prepareLaunch(cfg), (errMsg) => {
        const cur = this.runtimes.get(id)
        if (cur?.conn === conn) {
          this.runtimes.set(id, { status: 'disconnected', tools: [], error: errMsg })
        }
      })
      try {
        const tools = await conn.connect()
        this.runtimes.set(id, { status: 'connected', conn, tools })
      } catch (err) {
        await conn.close().catch(() => {})
        this.runtimes.set(id, {
          status: 'error',
          tools: [],
          error: err instanceof Error ? err.message : String(err)
        })
      }
      return this.toStatus(cfg)
    })()

    this.inFlightConnects.set(id, task)
    try {
      return await task
    } finally {
      this.inFlightConnects.delete(id)
    }
  }

  async disconnectServer(id: string): Promise<McpServerStatus | null> {
    const rt = this.runtimes.get(id)
    if (rt?.conn) {
      await rt.conn.close().catch(() => {})
    }
    this.runtimes.set(id, { status: 'disconnected', tools: [] })
    const cfg = this.configs.find((c) => c.id === id)
    return cfg ? this.toStatus(cfg) : null
  }

  async getToolsForSession(
    serverIds: string[],
    opts: { maxPerServer?: number; maxTotal?: number } = {}
  ): Promise<ToolDefinition[]> {
    const maxPerServer = opts.maxPerServer ?? MAX_TOOLS_PER_CONNECTOR
    const maxTotal = opts.maxTotal ?? MAX_CONNECTOR_TOOLS
    const uniqueIds = [...new Set(serverIds.map((s) => s.trim()).filter(Boolean))]

    const connected: Array<{ cfg: McpServerConfig; conn: McpStdioConnection; candidates: McpDiscoveredTool[] }> = []
    const wanted = this.configs.filter((c) => c.enabled && uniqueIds.includes(c.id))
    await Promise.all(wanted.map((c) => this.connectServer(c.id)))
    for (const id of uniqueIds) {
      const cfg = wanted.find((c) => c.id === id)
      const rt = this.runtimes.get(id)
      if (!cfg || rt?.status !== 'connected' || !rt.conn) continue
      connected.push({
        cfg,
        conn: rt.conn,
        candidates: prioritizeTools(rt.tools, cfg.preferredTools).slice(0, maxPerServer)
      })
    }
    if (connected.length === 0) return []

    // Fair per-server quota + round-robin fill for remaining slots
    const tools: ToolDefinition[] = []
    const toToolDef = (cfg: McpServerConfig, conn: McpStdioConnection, discovered: McpDiscoveredTool): ToolDefinition => {
      const defaultGoogleEmail = cfg.env?.USER_GOOGLE_EMAIL?.trim()
      const hasGoogleEmailParam =
        Boolean(defaultGoogleEmail) && Object.hasOwn(discovered.inputSchema.properties, 'user_google_email')
      const parameters = hasGoogleEmailParam
        ? {
            ...discovered.inputSchema,
            ...(discovered.inputSchema.required
              ? { required: discovered.inputSchema.required.filter((r) => r !== 'user_google_email') }
              : {})
          }
        : discovered.inputSchema
      if (hasGoogleEmailParam && parameters.required && parameters.required.length === 0) {
        delete parameters.required
      }
      const description = hasGoogleEmailParam
        ? `[MCP:${cfg.name}] ${discovered.description} (default user_google_email: ${defaultGoogleEmail})`
        : `[MCP:${cfg.name}] ${discovered.description}`
      return {
        name: discovered.fullName,
        description,
        category: 'mcp',
        parameters,
        timeoutMs: 60_000,
        execute: async (args, ctx) => {
          const effectiveArgs =
            hasGoogleEmailParam &&
            !(typeof args.user_google_email === 'string' && args.user_google_email.trim())
              ? { ...args, user_google_email: defaultGoogleEmail! }
              : args
          return conn.callTool(discovered.name, effectiveArgs, ctx.signal, ctx.cwd)
        }
      }
    }

    const cursors = connected.map(() => 0)
    const fairBase = Math.max(1, Math.floor(maxTotal / connected.length))
    for (let i = 0; i < connected.length && tools.length < maxTotal; i++) {
      const { cfg, conn, candidates } = connected[i]
      while (cursors[i] < Math.min(fairBase, candidates.length) && tools.length < maxTotal) {
        tools.push(toToolDef(cfg, conn, candidates[cursors[i]++]))
      }
    }
    let progressed = true
    while (tools.length < maxTotal && progressed) {
      progressed = false
      for (let i = 0; i < connected.length && tools.length < maxTotal; i++) {
        const { cfg, conn, candidates } = connected[i]
        if (cursors[i] < candidates.length) {
          tools.push(toToolDef(cfg, conn, candidates[cursors[i]++]))
          progressed = true
        }
      }
    }
    return tools
  }

  async disconnectAll(): Promise<void> {
    const ids = [...this.runtimes.keys()]
    await Promise.all(ids.map((id) => this.disconnectServer(id)))
  }
}
