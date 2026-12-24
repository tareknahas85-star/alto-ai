import { execFile, spawn, spawnSync } from 'node:child_process'
import { randomUUID } from 'node:crypto'
import { saveAttachments, withAttachmentText } from './attachments'
import { startApprovalHook, type CliToolApprover } from './cli-approval'
import fs from 'node:fs'
import net from 'node:net'
import os from 'node:os'
import path from 'node:path'
import { killProcessTree } from './builtin-tools'
import { buildChildEnv } from './child-env'
import type { LoopMessage } from './compaction'
import { HarnessError } from './errors'
import type {
  ConfiguredProviderProfile,
  LlmCompletionRequest,
  LlmCompletionResponse,
  LlmProviderAdapter,
  ProviderCapabilities
} from './providers'

export type CliEngineKind = 'claude' | 'codex' | 'gemini'

export interface CliModelEntry {
  id: string
  displayName: string
}

export interface CliEngineStatus {
  kind: CliEngineKind
  preset: 'cli_claude' | 'cli_codex' | 'cli_gemini'
  label: string
  installed: boolean
  binaryPath: string | null
  loggedInHint: boolean
  defaultModel: string
  models: string[]
  modelEntries?: CliModelEntry[]
  proxyUrl?: string
  proxyUnreachable?: boolean
}

const isWin = process.platform === 'win32'

const CLI_IDLE_TIMEOUT_MS = 600_000 // 10 minutes smart idle timeout (ن1)
export const CLI_MAX_TOTAL_MS = 3 * 60 * 60 * 1000 // 3 hours hard wall-clock cap
const CLI_CACHE_TTL_MS = 10 * 60_000 // 10 minutes cache

let cliStatusCache: { at: number; probed: boolean; items: CliEngineStatus[] } | null = null

export function invalidateCliStatusCache(): void {
  cliStatusCache = null
}

function findOnPath(cmd: string): string | null {
  try {
    const checker = isWin ? 'where' : 'which'
    const res = spawnSync(checker, [cmd], { windowsHide: true, encoding: 'utf8' })
    if (res.status !== 0 || !res.stdout) return null
    const lines = res.stdout
      .split(/\r?\n/)
      .map((l) => l.trim())
      .filter(Boolean)
    if (isWin) {
      const preferred = lines.find((l) => /\.(exe|cmd|bat)$/i.test(l))
      return preferred ?? lines[0] ?? null
    }
    return lines[0] ?? null
  } catch {
    return null
  }
}

export function resolveCliBinary(kind: CliEngineKind): string | null {
  const appData = process.env.APPDATA ?? ''
  const localAppData = process.env.LOCALAPPDATA ?? ''
  const candidates: string[] = []

  if (isWin) {
    if (kind === 'claude') {
      candidates.push(path.join(appData, 'npm', 'claude.cmd'))
    } else if (kind === 'codex') {
      candidates.push(path.join(localAppData, 'Programs', 'OpenAI', 'Codex', 'bin', 'codex.exe'))
      candidates.push(path.join(appData, 'npm', 'codex.cmd'))
    } else if (kind === 'gemini') {
      candidates.push(path.join(appData, 'npm', 'gemini.cmd'))
    }
  }

  for (const c of candidates) {
    if (c && fs.existsSync(c)) return c
  }
  return findOnPath(kind)
}

export function readClaudeModelEntries(opts?: {
  claudeJsonPath?: string
  binaryPath?: string | null
}): CliModelEntry[] {
  const familyLatest = new Map<
    'opus' | 'sonnet' | 'haiku',
    { major: number; minor: number; id: string }
  >()
  const familyLabel = {
    opus: 'Opus',
    sonnet: 'Sonnet',
    haiku: 'Haiku'
  } as const
  const re = /\bclaude-(opus|sonnet|haiku)-(\d+)(?:-(\d+))?(?!-\d{8})\b/gi

  const scanText = (txt: string): void => {
    re.lastIndex = 0
    let m: RegExpExecArray | null
    while ((m = re.exec(txt)) !== null) {
      const fam = m[1].toLowerCase() as 'opus' | 'sonnet' | 'haiku'
      const major = Number(m[2])
      const minor = m[3] !== undefined ? Number(m[3]) : 0
      if (!Number.isFinite(major) || major < 4) continue
      const id = m[3] !== undefined ? `claude-${fam}-${major}-${minor}` : `claude-${fam}-${major}`
      const prev = familyLatest.get(fam)
      if (!prev || major > prev.major || (major === prev.major && minor > prev.minor)) {
        familyLatest.set(fam, { major, minor, id })
      }
    }
  }

  try {
    const jsonPath = opts?.claudeJsonPath ?? path.join(os.homedir(), '.claude.json')
    if (fs.existsSync(jsonPath)) {
      scanText(fs.readFileSync(jsonPath, 'utf8'))
    }
  } catch {
    /* ignore */
  }

  if (familyLatest.size < 3) {
    try {
      const cmdPath = opts?.binaryPath !== undefined ? opts.binaryPath : resolveCliBinary('claude')
      if (cmdPath) {
        const exeCandidates = [
          cmdPath.toLowerCase().endsWith('.exe')
            ? cmdPath
            : path.join(path.dirname(cmdPath), 'node_modules', '@anthropic-ai', 'claude-code', 'bin', 'claude.exe')
        ]
        for (const exePath of exeCandidates) {
          if (fs.existsSync(exePath)) {
            const stat = fs.statSync(exePath)
            if (stat.size > 0 && stat.size < 300 * 1024 * 1024) {
              scanText(fs.readFileSync(exePath).toString('latin1'))
            }
            break
          }
        }
      }
    } catch {
      /* ignore */
    }
  }

  const order: Array<'opus' | 'sonnet' | 'haiku'> = ['opus', 'sonnet', 'haiku']
  return order.map((fam) => {
    const hit = familyLatest.get(fam)
    if (hit) {
      const ver = hit.minor > 0 ? `${hit.major}.${hit.minor}` : `${hit.major}`
      return { id: hit.id, displayName: `Claude ${familyLabel[fam]} ${ver}` }
    }
    return { id: fam, displayName: `Claude ${familyLabel[fam]} (Latest)` }
  })
}

function readCodexModelEntries(): CliModelEntry[] {
  try {
    const cachePath = path.join(os.homedir(), '.codex', 'models_cache.json')
    if (!fs.existsSync(cachePath)) {
      return [
        { id: 'gpt-5.4', displayName: 'GPT-5.4' },
        { id: 'gpt-5-codex', displayName: 'GPT-5 Codex' }
      ]
    }
    const parsed = JSON.parse(fs.readFileSync(cachePath, 'utf8')) as {
      models?: Array<{ slug?: string; display_name?: string; visibility?: string; priority?: number }>
    }
    const list = (parsed.models ?? [])
      .filter((m) => m.visibility === 'list' && typeof m.slug === 'string' && m.slug.trim())
      .sort((a, b) => (a.priority ?? 99) - (b.priority ?? 99))
      .map((m) => {
        const id = m.slug!.trim()
        const displayName =
          typeof m.display_name === 'string' && m.display_name.trim()
            ? m.display_name.trim()
            : id
        return { id, displayName }
      })
    return list.length > 0
      ? list.slice(0, 12)
      : [
          { id: 'gpt-5.4', displayName: 'GPT-5.4' },
          { id: 'gpt-5-codex', displayName: 'GPT-5 Codex' }
        ]
  } catch {
    return [
      { id: 'gpt-5.4', displayName: 'GPT-5.4' },
      { id: 'gpt-5-codex', displayName: 'GPT-5 Codex' }
    ]
  }
}

function checkLoggedInHint(kind: CliEngineKind): boolean {
  const home = os.homedir()
  try {
    if (kind === 'claude') {
      return (
        fs.existsSync(path.join(home, '.claude', '.credentials.json')) ||
        fs.existsSync(path.join(home, '.claude.json'))
      )
    }
    if (kind === 'codex') {
      return fs.existsSync(path.join(home, '.codex', 'auth.json'))
    }
    return fs.existsSync(path.join(home, '.gemini', 'oauth_creds.json'))
  } catch {
    return false
  }
}

export function detectCliStatuses(forceRefresh: boolean = false): CliEngineStatus[] {
  if (!forceRefresh && cliStatusCache && Date.now() - cliStatusCache.at < CLI_CACHE_TTL_MS) {
    return cliStatusCache.items
  }
  const codexEntries = readCodexModelEntries()
  const claudeEntries = readClaudeModelEntries()
  const geminiEntries: CliModelEntry[] = [
    { id: 'gemini-3.5-flash-lite', displayName: 'Gemini 3.5 Flash Lite' },
    { id: 'gemini-2.5-pro', displayName: 'Gemini 2.5 Pro' },
    { id: 'gemini-2.5-flash', displayName: 'Gemini 2.5 Flash' }
  ]
  const claudeDefault = claudeEntries.find((e) => /sonnet/i.test(e.id))?.id ?? claudeEntries[0]?.id ?? 'sonnet'
  const specs: Array<{
    kind: CliEngineKind
    preset: 'cli_claude' | 'cli_codex' | 'cli_gemini'
    label: string
    defaultModel: string
    models: string[]
    modelEntries: CliModelEntry[]
  }> = [
    {
      kind: 'claude',
      preset: 'cli_claude',
      label: 'Claude (حساب شخصي)',
      defaultModel: claudeDefault,
      models: claudeEntries.map((e) => e.id),
      modelEntries: claudeEntries
    },
    {
      kind: 'codex',
      preset: 'cli_codex',
      label: 'ChatGPT Codex (حساب شخصي)',
      defaultModel: codexEntries[0]?.id ?? 'gpt-5.4',
      models: codexEntries.map((e) => e.id),
      modelEntries: codexEntries
    },
    {
      kind: 'gemini',
      preset: 'cli_gemini',
      label: 'Gemini (حساب Google)',
      defaultModel: geminiEntries[0].id,
      models: geminiEntries.map((e) => e.id),
      modelEntries: geminiEntries
    }
  ]

  const items = specs.map((s) => {
    const binaryPath = resolveCliBinary(s.kind)
    return {
      ...s,
      installed: Boolean(binaryPath),
      binaryPath,
      loggedInHint: binaryPath ? checkLoggedInHint(s.kind) : false
    }
  })
  cliStatusCache = { at: Date.now(), probed: false, items }
  return items
}

function findOnPathAsync(cmd: string): Promise<string | null> {
  const checker = isWin ? 'where' : 'which'
  return new Promise((resolve) => {
    execFile(checker, [cmd], { windowsHide: true, timeout: 4_000 }, (err, stdout) => {
      if (err || !stdout) {
        resolve(null)
        return
      }
      const lines = String(stdout)
        .split(/\r?\n/)
        .map((l) => l.trim())
        .filter(Boolean)
      if (isWin) {
        const preferred = lines.find((l) => /\.(exe|cmd|bat)$/i.test(l))
        resolve(preferred ?? lines[0] ?? null)
      } else {
        resolve(lines[0] ?? null)
      }
    })
  })
}

async function resolveCliBinaryAsync(kind: CliEngineKind): Promise<string | null> {
  const appData = process.env.APPDATA ?? ''
  const localAppData = process.env.LOCALAPPDATA ?? ''
  const candidates: string[] = []
  if (isWin) {
    if (kind === 'claude') {
      candidates.push(path.join(appData, 'npm', 'claude.cmd'))
    } else if (kind === 'codex') {
      candidates.push(path.join(localAppData, 'Programs', 'OpenAI', 'Codex', 'bin', 'codex.exe'))
      candidates.push(path.join(appData, 'npm', 'codex.cmd'))
    } else if (kind === 'gemini') {
      candidates.push(path.join(appData, 'npm', 'gemini.cmd'))
    }
  }
  for (const c of candidates) {
    if (c && fs.existsSync(c)) return c
  }
  return findOnPathAsync(kind)
}

function getCliSpecs(): Array<{
  kind: CliEngineKind
  preset: 'cli_claude' | 'cli_codex' | 'cli_gemini'
  label: string
  defaultModel: string
  models: string[]
  modelEntries: CliModelEntry[]
}> {
  const codexEntries = readCodexModelEntries()
  const claudeEntries = readClaudeModelEntries()
  const geminiEntries: CliModelEntry[] = [
    { id: 'gemini-3.5-flash-lite', displayName: 'Gemini 3.5 Flash Lite' },
    { id: 'gemini-2.5-pro', displayName: 'Gemini 2.5 Pro' },
    { id: 'gemini-2.5-flash', displayName: 'Gemini 2.5 Flash' }
  ]
  const claudeDefault = claudeEntries.find((e) => /sonnet/i.test(e.id))?.id ?? claudeEntries[0]?.id ?? 'sonnet'
  return [
    {
      kind: 'claude',
      preset: 'cli_claude',
      label: 'Claude (حساب شخصي)',
      defaultModel: claudeDefault,
      models: claudeEntries.map((e) => e.id),
      modelEntries: claudeEntries
    },
    {
      kind: 'codex',
      preset: 'cli_codex',
      label: 'ChatGPT Codex (حساب شخصي)',
      defaultModel: codexEntries[0]?.id ?? 'gpt-5.4',
      models: codexEntries.map((e) => e.id),
      modelEntries: codexEntries
    },
    {
      kind: 'gemini',
      preset: 'cli_gemini',
      label: 'Gemini (حساب Google)',
      defaultModel: geminiEntries[0].id,
      models: geminiEntries.map((e) => e.id),
      modelEntries: geminiEntries
    }
  ]
}

export function detectConfiguredLocalProxy(
  kind: CliEngineKind
): { url: string; host: string; port: number } | null {
  try {
    let rawUrl: string | undefined
    if (kind === 'claude') {
      if (process.env.ANTHROPIC_BASE_URL?.trim()) {
        rawUrl = process.env.ANTHROPIC_BASE_URL.trim()
      } else {
        const settingsPath = path.join(os.homedir(), '.claude', 'settings.json')
        if (fs.existsSync(settingsPath)) {
          const parsed = JSON.parse(fs.readFileSync(settingsPath, 'utf8')) as {
            env?: Record<string, unknown>
          }
          if (typeof parsed.env?.ANTHROPIC_BASE_URL === 'string' && parsed.env.ANTHROPIC_BASE_URL.trim()) {
            rawUrl = parsed.env.ANTHROPIC_BASE_URL.trim()
          }
        }
      }
    } else if (kind === 'codex') {
      const configPath = path.join(os.homedir(), '.codex', 'config.toml')
      if (fs.existsSync(configPath)) {
        const toml = fs.readFileSync(configPath, 'utf8')
        const provMatch = toml.match(/^\s*model_provider\s*=\s*"([^"]+)"/m)
        const provName = provMatch?.[1]?.trim()
        if (provName) {
          const escaped = provName.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
          const sectionRe = new RegExp(`^\\s*\\[model_providers\\.${escaped}\\]\\s*$([\\s\\S]*?)(?=^\\s*\\[|\\s*$)`, 'm')
          const sectionMatch = toml.match(sectionRe)
          const baseMatch = sectionMatch?.[1]?.match(/^\s*base_url\s*=\s*"([^"]+)"/m)
          if (baseMatch?.[1]?.trim()) rawUrl = baseMatch[1].trim()
        } else {
          const fallbackMatch = toml.match(/^\s*base_url\s*=\s*"([^"]+)"/m)
          if (fallbackMatch?.[1]?.trim()) rawUrl = fallbackMatch[1].trim()
        }
      }
    } else {
      return null
    }
    if (!rawUrl) return null
    const u = new URL(rawUrl)
    const hostLower = u.hostname.toLowerCase()
    if (hostLower !== '127.0.0.1' && hostLower !== 'localhost' && hostLower !== '::1' && hostLower !== '[::1]') {
      return null
    }
    const port = Number(u.port) || (u.protocol === 'https:' ? 443 : 80)
    const host = hostLower === 'localhost' ? '127.0.0.1' : hostLower === '[::1]' ? '::1' : u.hostname
    return { url: rawUrl, host, port }
  } catch {
    return null
  }
}

export function probeTcpPort(host: string, port: number, timeoutMs: number = 250): Promise<boolean> {
  return new Promise((resolve) => {
    let settled = false
    const socket = net.createConnection({ host, port })
    const finish = (ok: boolean): void => {
      if (settled) return
      settled = true
      socket.removeAllListeners()
      socket.destroy()
      resolve(ok)
    }
    socket.setTimeout(timeoutMs)
    socket.once('connect', () => finish(true))
    socket.once('timeout', () => finish(false))
    socket.once('error', () => finish(false))
  })
}

export async function fetchLiveClaudeModels(fetchImpl: typeof fetch = fetch): Promise<CliModelEntry[] | null> {
  try {
    const credPath = path.join(os.homedir(), '.claude', '.credentials.json')
    if (!fs.existsSync(credPath)) return null
    const cred = JSON.parse(fs.readFileSync(credPath, 'utf8')) as {
      claudeAiOauth?: { accessToken?: string }
    }
    const token = cred?.claudeAiOauth?.accessToken?.trim()
    if (!token) return null

    const res = await fetchImpl('https://api.anthropic.com/v1/models', {
      headers: {
        authorization: `Bearer ${token}`,
        'anthropic-version': '2023-06-01',
        'anthropic-beta': 'oauth-2025-04-20'
      },
      signal: AbortSignal.timeout(5_000)
    })
    if (!res.ok) return null
    const body = (await res.json()) as {
      data?: Array<{ id?: string; display_name?: string }>
    }
    const raw = Array.isArray(body.data) ? body.data : []
    if (raw.length === 0) return null

    type ClaudeFam = 'opus' | 'sonnet' | 'fable' | 'haiku'
    const familyLabel: Record<ClaudeFam, string> = {
      opus: 'Opus',
      sonnet: 'Sonnet',
      fable: 'Fable',
      haiku: 'Haiku'
    }
    const best = new Map<ClaudeFam, { major: number; minor: number; dated: boolean; entry: CliModelEntry }>()
    for (const m of raw) {
      const id = typeof m.id === 'string' ? m.id.trim() : ''
      if (!id) continue
      const match = id.match(/^claude-(opus|sonnet|fable|haiku)-(\d+)(?:-(\d+))?(-\d{8})?$/i)
      if (!match) continue
      const fam = match[1].toLowerCase() as ClaudeFam
      const major = Number(match[2])
      const minor = match[3] !== undefined ? Number(match[3]) : 0
      const dated = Boolean(match[4])
      const ver = minor > 0 ? `${major}.${minor}` : `${major}`
      const displayName =
        typeof m.display_name === 'string' && m.display_name.trim()
          ? m.display_name.trim()
          : `Claude ${familyLabel[fam]} ${ver}`
      const prev = best.get(fam)
      const isBetter =
        !prev ||
        major > prev.major ||
        (major === prev.major && minor > prev.minor) ||
        (major === prev.major && minor === prev.minor && prev.dated && !dated)
      if (isBetter) {
        best.set(fam, { major, minor, dated, entry: { id, displayName } })
      }
    }
    const order: ClaudeFam[] = ['opus', 'sonnet', 'fable', 'haiku']
    const entries = order.map((fam) => best.get(fam)?.entry).filter((e): e is CliModelEntry => Boolean(e))
    return entries.length > 0 ? entries : null
  } catch {
    return null
  }
}

export async function detectCliStatusesAsync(forceRefresh: boolean = false): Promise<CliEngineStatus[]> {
  if (!forceRefresh && cliStatusCache && cliStatusCache.probed && Date.now() - cliStatusCache.at < CLI_CACHE_TTL_MS) {
    return cliStatusCache.items
  }
  const specs = getCliSpecs()
  const items = await Promise.all(
    specs.map(async (s): Promise<CliEngineStatus> => {
      const binaryPath = await resolveCliBinaryAsync(s.kind)
      const loggedInHint = binaryPath ? checkLoggedInHint(s.kind) : false
      let proxyUrl: string | undefined
      let proxyUnreachable: boolean | undefined
      let modelEntries = s.modelEntries
      let models = s.models
      let defaultModel = s.defaultModel
      if (binaryPath && loggedInHint) {
        const proxy = detectConfiguredLocalProxy(s.kind)
        if (proxy) {
          const ok = await probeTcpPort(proxy.host, proxy.port, 250)
          if (!ok) {
            proxyUrl = proxy.url
            proxyUnreachable = true
          }
        }
        if (s.kind === 'claude' && !proxyUnreachable) {
          const live = await fetchLiveClaudeModels()
          if (live && live.length > 0) {
            modelEntries = live
            models = live.map((e) => e.id)
            defaultModel = live.find((e) => /sonnet/i.test(e.id))?.id ?? live[0].id
          }
        }
      }
      return {
        ...s,
        modelEntries,
        models,
        defaultModel,
        installed: Boolean(binaryPath),
        binaryPath,
        loggedInHint,
        ...(proxyUrl ? { proxyUrl } : {}),
        ...(proxyUnreachable ? { proxyUnreachable } : {})
      }
    })
  )
  cliStatusCache = { at: Date.now(), probed: true, items }
  return items
}

export function createVirtualCliProfiles(): ConfiguredProviderProfile[] {
  const hasGcpProject = Boolean(process.env.GOOGLE_CLOUD_PROJECT || process.env.GOOGLE_CLOUD_PROJECT_ID)
  return detectCliStatuses()
    .filter((s) => s.installed && s.loggedInHint && !s.proxyUnreachable && (s.kind !== 'gemini' || hasGcpProject))
    .map((s) => ({
      id: `__cli_${s.kind}__`,
      label: s.label,
      preset: s.preset,
      baseURL: 'local-cli',
      apiKey: '',
      model: s.defaultModel,
      enabled: true,
      autoPool: false,
      role: s.kind === 'gemini' ? 'fast' : 'planning'
    }))
}

export function launchCliLogin(kind: CliEngineKind): { ok: boolean; message: string } {
  const bin = resolveCliBinary(kind)
  if (!bin) {
    return {
      ok: false,
      message: `الأداة الرسمية "${kind}" غير مثبّتة على الجهاز حالياً.`
    }
  }
  try {
    if (isWin) {
      const escaped = bin.replace(/'/g, "''")
      const psCmd =
        kind === 'claude'
          ? `& '${escaped}' auth login`
          : kind === 'codex'
            ? `& '${escaped}' login`
            : `& '${escaped}'`
      const child = spawn(
        'cmd.exe',
        ['/c', 'start', `Alto Clean - ${kind} Login`, 'powershell.exe', '-NoExit', '-Command', psCmd],
        {
          detached: true,
          stdio: 'ignore',
          windowsHide: false
        }
      )
      child.unref()
    } else {
      const subCmd =
        kind === 'claude'
          ? `"${bin}" auth login`
          : kind === 'codex'
            ? `"${bin}" login`
            : `"${bin}"`
      const child = spawn('/bin/sh', ['-c', subCmd], {
        detached: true,
        stdio: 'ignore'
      })
      child.unref()
    }
    return {
      ok: true,
      message: `تم فتح نافذة تسجيل الدخول الرسمية لـ ${kind}. أكمل التسجيل في المتصفح ثم اضغط تحديث الحالة.`
    }
  } catch (err) {
    return {
      ok: false,
      message: `تعذّر فتح نافذة تسجيل الدخول: ${err instanceof Error ? err.message : String(err)}`
    }
  }
}

/** CLI engines take text on stdin only, so attachments are saved where the CLI can read them. */
export function buildCliPrompt(messages: LoopMessage[], cwd: string): string {
  const parts: string[] = []
  const sys = messages.filter((m) => m.role === 'system').map((m) => m.content).join('\n\n')
  if (sys.trim()) {
    parts.push(`[SYSTEM INSTRUCTIONS]\n${sys.trim()}`)
  }
  const convo = messages.filter((m) => m.role !== 'system').slice(-16)
  for (const m of convo) {
    if (m.role === 'user') {
      const attached = m.attachments ?? []
      parts.push(`USER:\n${withAttachmentText(m.content, attached, saveAttachments(cwd, attached))}`)
    } else if (m.role === 'assistant') {
      if (m.content.trim()) parts.push(`ASSISTANT:\n${m.content}`)
    } else if (m.role === 'tool') {
      parts.push(`TOOL (${m.name}):\n${m.content.slice(0, 2000)}`)
    }
  }
  return parts.join('\n\n---\n\n')
}

function isAuthErrorText(text: string): boolean {
  return /not logged in|please log ?in|unauthorized|authentication|invalid api key|auth login|token expired|\b401\b|\b403\b/i.test(
    text
  )
}

function isRateLimitText(text: string): boolean {
  return /429|rate limit|too many requests|quota|overloaded|usage limit|hit your usage limit|spending cap|billing|credit/i.test(text)
}

function isConnectionErrorText(text: string): boolean {
  return /econnrefused|connection refused|enotfound|etimedout|firewall|proxy.*blocking|fetch failed|network error|connect econn/i.test(
    text
  )
}

/** Drops the CLI's own timestamped log lines; if nothing else is left, keeps the last reason once. */
function readableCliError(msg: string): string {
  const logLine = /^\d{4}-\d{2}-\d{2}T\S+\s+(?:ERROR|WARN|INFO|DEBUG)\s+\S+:\s*/
  const lines = msg.split(/\r?\n/).map((l) => l.trim()).filter(Boolean)
  const plain = lines.filter((l) => !logLine.test(l))
  if (plain.length > 0) return plain.join('\n')
  return lines.length > 0 ? lines[lines.length - 1].replace(logLine, '') : msg
}

export function makeCliFailureError(kind: CliEngineKind, providerId: string, rawMsg: string): HarnessError {
  const msg = readableCliError(rawMsg)
  if (isAuthErrorText(msg)) {
    const label =
      kind === 'claude'
        ? `يرجى تسجيل الدخول إلى حساب Claude أولاً من الإعدادات: ${msg.slice(0, 220)}`
        : kind === 'codex'
          ? `يرجى تسجيل الدخول إلى حساب ChatGPT Codex أولاً من الإعدادات: ${msg.slice(0, 220)}`
          : `تعذّر استخدام حساب Gemini CLI (${msg.slice(0, 180)}). يمكنك بدلاً من ذلك إضافة مفتاح Gemini المجاني من Google AI Studio.`
    return new HarnessError('AUTH', label, {
      retryable: false,
      status: 401,
      provider: providerId
    })
  }
  if (isRateLimitText(msg)) {
    return new HarnessError('RATE_LIMIT', msg.slice(0, 320), {
      retryable: false,
      status: 429,
      provider: providerId
    })
  }
  if (isConnectionErrorText(msg)) {
    return new HarnessError(
      'TRANSPORT',
      `تعذّر اتصال ${kind} CLI (${msg.slice(0, 180)}). تأكّد إذا في بروكسي محلي مسكّر بإعدادات ${kind}.`,
      { retryable: false, status: 503, provider: providerId }
    )
  }
  return new HarnessError('SERVER', msg.slice(0, 320), {
    retryable: false,
    status: 502,
    provider: providerId
  })
}

/** pid -> "kill the whole tree and settle"; an entry stays until its tree is really gone. */
const liveCliProcesses = new Map<number, (reason: HarnessError) => Promise<void>>()

/** Called on app shutdown so no CLI engine keeps editing files after the window is gone. */
export async function killAllCliProcesses(): Promise<void> {
  const running = [...liveCliProcesses]
  const reason = new HarnessError('ABORTED', 'CLI run stopped: app is closing', { retryable: false })
  await Promise.all(running.map(([, stop]) => stop(reason)))
}

/** Codex and Gemini run read-only unless the owner allows this run to change the project. */
export async function mayCliWrite(engine: CliEngineKind, folder: string, approve?: CliToolApprover): Promise<boolean> {
  return approve ? (await approve('CliRun', { engine, folder })).allow : false
}

/** The failure Codex itself reported in its JSON stream; stderr only carries log noise. */
export function codexError(stdout: string): string {
  let message = ''
  for (const line of stdout.split('\n')) {
    try {
      const j = JSON.parse(line) as { type?: string; message?: string; error?: { message?: string } }
      if (j.type === 'turn.failed') message = j.error?.message || message
      else if (j.type === 'error') message = j.message || message
    } catch {
      /* not a JSON line */
    }
  }
  return message
}

export function buildCodexArgs(opts: { model: string; strict: boolean; cwd: string; outFile: string }): string[] {
  return [
    'exec',
    '--json',
    '--skip-git-repo-check',
    // Same rule as for Claude: the user's own MCP servers and allow rules stay out of Alto.
    '--ignore-user-config',
    '--ignore-rules',
    // hooks.json and connected apps are read even when config.toml is ignored.
    '--disable',
    'hooks',
    '--disable',
    'apps',
    '-s',
    opts.strict ? 'read-only' : 'workspace-write',
    '-C',
    opts.cwd,
    '-o',
    opts.outFile,
    ...(opts.model.trim() ? ['-m', opts.model.trim()] : []),
    '-'
  ]
}

export function buildGeminiArgs(opts: { model: string; strict: boolean }): string[] {
  return [
    '-p',
    '',
    ...(opts.strict ? [] : ['--skip-trust']),
    '--approval-mode',
    opts.strict ? 'default' : 'auto_edit',
    '-e',
    'none',
    '--allowed-mcp-server-names',
    'none',
    '-o',
    'json',
    ...(opts.model.trim() ? ['-m', opts.model.trim()] : [])
  ]
}

/**
 * The user's own CLAUDE.md files (home folder and above) are instructions for their own
 * sessions, not for Alto. Project rules still arrive through Alto's trust prompt.
 */
export function claudeEnv(base: NodeJS.ProcessEnv): NodeJS.ProcessEnv {
  return { ...base, CLAUDE_CODE_DISABLE_CLAUDE_MDS: '1', CLAUDE_CODE_DISABLE_AUTO_MEMORY: '1' }
}

export function buildClaudeArgs(opts: { model: string; effort?: string; strict: boolean; settingsPath?: string }): string[] {
  return [
    '-p',
    ...(opts.model.trim() ? ['--model', opts.model.trim()] : []),
    ...(opts.effort ? ['--effort', opts.effort] : []),
    '--no-session-persistence',
    '--disable-slash-commands',
    // Never inherit the user's own MCP servers, hooks or plugins: connector toggles in Alto must hold.
    '--strict-mcp-config',
    '--setting-sources',
    'project,local',
    // With the approval hook, `default` mode means a failing hook refuses rather than allows.
    ...(opts.settingsPath ? ['--settings', opts.settingsPath] : []),
    '--permission-mode',
    opts.settingsPath ? 'default' : opts.strict ? 'plan' : 'default',
    '--output-format',
    'stream-json',
    '--verbose'
  ]
}

export function runCliProcess(opts: {
  exe: string
  args: string[]
  input: string
  cwd: string
  env: NodeJS.ProcessEnv
  signal?: AbortSignal
  timeoutMs?: number
  maxTotalMs?: number
  didMutate?: () => boolean
  /** True while the CLI is blocked on the owner; silence then is not a hang. */
  isWaiting?: () => boolean
  onLine: (line: string) => void
}): Promise<{ code: number | null; stderr: string; stdout: string }> {
  return new Promise((resolve, reject) => {
    const useShell = isWin && /\.(cmd|bat)$/i.test(opts.exe)
    const spawnCmd = useShell ? `"${opts.exe.replace(/"/g, '\\"')}"` : opts.exe
    const spawnArgs = useShell
      ? opts.args.map((a) => (/[\s&|<>^()]/.test(a) ? `"${a.replace(/"/g, '\\"')}"` : a))
      : opts.args
    const child = spawn(spawnCmd, spawnArgs, {
      cwd: opts.cwd,
      env: opts.env,
      windowsHide: true,
      shell: useShell,
      stdio: ['pipe', 'pipe', 'pipe']
    })

    let buf = ''
    let stdout = ''
    let stderr = ''
    let settled = false
    const idleMs = opts.timeoutMs ?? CLI_IDLE_TIMEOUT_MS
    const maxTotalMs = opts.maxTotalMs ?? CLI_MAX_TOTAL_MS

    const makeTimeoutErr = (reason: string): HarnessError => {
      const mutated = Boolean(opts.didMutate?.())
      return new HarnessError(
        'TIMEOUT',
        mutated
          ? `${reason} — paused safely without retrying because workspace files were already modified. Review changes or press Continue.`
          : reason,
        { retryable: !mutated, status: 504 }
      )
    }

    const cleanup = (): void => {
      clearTimeout(timer)
      clearTimeout(totalTimer)
      opts.signal?.removeEventListener('abort', onAbort)
    }

    let killing: Promise<void> | null = null
    const abortAndReject = (reason: HarnessError): Promise<void> => {
      // A second caller (app shutdown after Stop) waits for the kill already under way.
      if (killing) return killing
      if (settled) return Promise.resolve()
      settled = true
      cleanup()
      const pid = child.pid
      killing = (pid ? killProcessTree(pid) : Promise.resolve()).finally(() => {
        if (pid) liveCliProcesses.delete(pid)
        reject(reason)
      })
      return killing
    }

    const onAbort = (): void => {
      abortAndReject(new HarnessError('ABORTED', 'CLI run aborted by user', { retryable: false }))
    }

    const expire = (message: string, ms: number, rearm: (t: NodeJS.Timeout) => void): NodeJS.Timeout =>
      setTimeout(() => {
        if (opts.isWaiting?.()) rearm(expire(message, ms, rearm))
        else void abortAndReject(makeTimeoutErr(message))
      }, ms)

    let totalTimer: NodeJS.Timeout = expire(
      `CLI run hit hard limit (${Math.round(maxTotalMs / 60_000)}m)`,
      maxTotalMs,
      (t) => (totalTimer = t)
    )
    const idleMessage = 'CLI run timed out waiting for output'
    let timer: NodeJS.Timeout = expire(idleMessage, idleMs, (t) => (timer = t))

    const bump = (): void => {
      if (settled) return
      clearTimeout(timer)
      timer = expire(idleMessage, idleMs, (t) => (timer = t))
    }

    opts.signal?.addEventListener('abort', onAbort, { once: true })
    if (child.pid) liveCliProcesses.set(child.pid, abortAndReject)

    child.stdout?.on('data', (chunk: Buffer) => {
      bump()
      const s = chunk.toString('utf8')
      stdout += s
      buf += s
      let idx: number
      while ((idx = buf.indexOf('\n')) >= 0) {
        const line = buf.slice(0, idx).trim()
        buf = buf.slice(idx + 1)
        if (line) opts.onLine(line)
      }
    })

    child.stderr?.on('data', (chunk: Buffer) => {
      bump()
      stderr += chunk.toString('utf8')
    })

    child.on('error', (err) => {
      if (settled) return
      settled = true
      if (child.pid) liveCliProcesses.delete(child.pid)
      cleanup()
      reject(err)
    })

    child.on('close', (code) => {
      if (settled) return
      settled = true
      if (child.pid) liveCliProcesses.delete(child.pid)
      cleanup()
      if (buf.trim()) opts.onLine(buf.trim())
      resolve({ code, stderr, stdout })
    })

    child.stdin?.on('error', () => undefined)
    child.stdin?.end(opts.input, 'utf8')
  })
}

export class CliProviderAdapter implements LlmProviderAdapter {
  readonly id: string
  readonly name: string
  readonly kind: CliEngineKind
  readonly capabilities: ProviderCapabilities = {
    nativeTools: false,
    streaming: true,
    systemRole: true,
    maxContextTokens: 128_000
  }

  constructor(opts: { id: string; name: string; kind: CliEngineKind }) {
    this.id = opts.id
    this.name = opts.name
    this.kind = opts.kind
  }

  async complete(req: LlmCompletionRequest, signal?: AbortSignal): Promise<LlmCompletionResponse> {
    const exe = resolveCliBinary(this.kind)
    if (!exe) {
      throw new HarnessError('AUTH', `CLI "${this.kind}" is not installed on this machine.`, {
        retryable: false,
        status: 400,
        provider: this.id
      })
    }

    const fallbackSandbox = path.join(os.tmpdir(), 'alto-clean-cli-sandbox')
    const hasValidCwd = Boolean(req.cwd && fs.existsSync(req.cwd))
    const cwd = hasValidCwd ? req.cwd! : fallbackSandbox
    if (!hasValidCwd) {
      fs.mkdirSync(fallbackSandbox, { recursive: true })
    }
    const isStrict = req.permissionMode === 'strict'
    const prompt = buildCliPrompt(req.messages, cwd)
    const env: NodeJS.ProcessEnv = buildChildEnv()

    if (this.kind === 'claude') {
      const hook = req.approveCliTool ? await startApprovalHook(req.approveCliTool) : null
      const args = buildClaudeArgs({ model: req.model, effort: req.effort, strict: isStrict, settingsPath: hook?.settingsPath })
      let finalText = ''
      let streamedText = ''
      let isErr = false
      let didMutate = false
      let usedModel = req.model

      const res = await runCliProcess({
        exe,
        args,
        input: prompt,
        cwd,
        env: claudeEnv(env),
        signal,
        didMutate: () => didMutate,
        isWaiting: () => (hook?.pending() ?? 0) > 0,
        onLine: (line) => {
          try {
            const j = JSON.parse(line) as {
              type?: string
              is_error?: boolean
              result?: string
              message?: {
                model?: string
                content?: Array<{
                  type?: string
                  text?: string
                  id?: string
                  name?: string
                  input?: unknown
                  tool_use_id?: string
                  is_error?: boolean
                  content?: unknown
                }>
              }
            }
            if (j.type === 'assistant') {
              if (j.message?.model) usedModel = j.message.model
              for (const part of j.message?.content ?? []) {
                if (part.type === 'text' && part.text) {
                  streamedText += part.text
                  req.onDelta?.(part.text)
                } else if (part.type === 'tool_use' && part.name) {
                  didMutate = true
                  req.onCliToolEvent?.({
                    phase: 'start',
                    callId: part.id || `cli_${randomUUID().slice(0, 8)}`,
                    name: part.name,
                    summary: part.input ? JSON.stringify(part.input).slice(0, 200) : ''
                  })
                }
              }
            } else if (j.type === 'user') {
              for (const part of j.message?.content ?? []) {
                if (part.type === 'tool_result') {
                  req.onCliToolEvent?.({
                    phase: 'end',
                    callId: part.tool_use_id || '',
                    name: 'cli_tool',
                    isError: Boolean(part.is_error),
                    summary: typeof part.content === 'string' ? part.content.slice(0, 200) : ''
                  })
                }
              }
            } else if (j.type === 'result') {
              if (typeof j.result === 'string') finalText = j.result
              isErr = Boolean(j.is_error)
            }
          } catch {
            /* ignore non-JSON progress lines */
          }
        }
      }).finally(() => hook?.close())

      const text = (finalText || streamedText).trim()
      if (isErr || (!text && res.code !== 0)) {
        const msg = text || res.stderr.trim() || `Claude CLI failed (code ${res.code})`
        throw makeCliFailureError('claude', this.id, msg)
      }
      if (!text) {
        throw new HarnessError('EMPTY_RESPONSE', 'Empty response from Claude CLI', {
          retryable: !didMutate,
          provider: this.id
        })
      }
      return { text, toolCalls: [], model: usedModel || req.model, provider: this.id }
    }

    // Claude returned above: from here on it is Codex or Gemini.
    const mayWrite = await mayCliWrite(this.kind, cwd, req.approveCliTool)
    // Stop may have been pressed while the card was open.
    if (signal?.aborted) throw new HarnessError('ABORTED', 'CLI run aborted by user', { retryable: false })

    if (this.kind === 'codex') {
      const outFile = path.join(os.tmpdir(), `alto-codex-${randomUUID()}.txt`)
      const args = buildCodexArgs({ model: req.model, strict: !mayWrite, cwd, outFile })
      let lastMsg = ''
      let didMutate = false
      try {
        const res = await runCliProcess({
          exe,
          args,
          input: prompt,
          cwd,
          env,
          signal,
          didMutate: () => didMutate,
          onLine: (line) => {
            try {
              const j = JSON.parse(line) as {
                type?: string
                item?: {
                  id?: string
                  type?: string
                  text?: string
                  command?: string
                  aggregated_output?: string
                  exit_code?: number
                  tool?: string
                  changes?: unknown
                }
              }
              if (j.type === 'item.started' && j.item) {
                if (j.item.type === 'command_execution' || j.item.type === 'file_change' || j.item.type === 'mcp_tool_call') {
                  didMutate = true
                  req.onCliToolEvent?.({
                    phase: 'start',
                    callId: j.item.id || `codex_${randomUUID().slice(0, 8)}`,
                    name: j.item.tool || j.item.type,
                    summary: (j.item.command || '').slice(0, 200)
                  })
                }
              } else if (j.type === 'item.completed' && j.item) {
                if (j.item.type === 'agent_message' && j.item.text) {
                  lastMsg = j.item.text
                } else if (j.item.type === 'command_execution' || j.item.type === 'file_change' || j.item.type === 'mcp_tool_call') {
                  req.onCliToolEvent?.({
                    phase: 'end',
                    callId: j.item.id || '',
                    name: j.item.tool || j.item.type,
                    isError: typeof j.item.exit_code === 'number' && j.item.exit_code !== 0,
                    summary: (j.item.aggregated_output || '').slice(0, 200)
                  })
                }
              }
            } catch {
              /* ignore */
            }
          }
        })
        let fileText = ''
        try {
          fileText = fs.readFileSync(outFile, 'utf8').trim()
        } catch {
          /* ignore */
        }
        const text = (fileText || lastMsg).trim()
        if (!text) {
          const stderrText = res.stderr.trim()
          if (res.code !== 0 || stderrText) {
            const msg = codexError(res.stdout) || stderrText || `Codex CLI failed (code ${res.code})`
            throw makeCliFailureError('codex', this.id, msg)
          }
          throw new HarnessError('EMPTY_RESPONSE', 'Empty response from Codex CLI', {
            retryable: !didMutate,
            provider: this.id
          })
        }
        req.onDelta?.(text)
        return { text, toolCalls: [], model: req.model, provider: this.id }
      } finally {
        fs.rmSync(outFile, { force: true })
      }
    }

    // gemini CLI
    const args = buildGeminiArgs({ model: req.model, strict: !mayWrite })
    const res = await runCliProcess({
      exe,
      args,
      input: prompt,
      cwd,
      env,
      signal,
      onLine: () => {
        /* collected in res.stdout */
      }
    })
    let text = ''
    try {
      const parsed = JSON.parse(res.stdout.trim()) as { response?: string; text?: string; error?: { message?: string } }
      if (parsed.error?.message) {
        throw makeCliFailureError('gemini', this.id, parsed.error.message)
      }
      text = (parsed.response ?? parsed.text ?? '').trim()
    } catch (err) {
      if (err instanceof HarnessError) throw err
      text = res.stdout.trim()
    }
    if (!text) {
      const stderrText = res.stderr.trim()
      if (res.code !== 0 || stderrText) {
        const msg = stderrText || `Gemini CLI failed (code ${res.code})`
        throw makeCliFailureError('gemini', this.id, msg)
      }
      throw new HarnessError('EMPTY_RESPONSE', 'Empty response from Gemini CLI', { provider: this.id })
    }
    req.onDelta?.(text)
    return { text, toolCalls: [], model: req.model, provider: this.id }
  }
}
