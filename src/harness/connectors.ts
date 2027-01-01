import { execFileSync } from 'node:child_process'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { HarnessError } from './errors'
import type { McpManager, McpServerConfig, McpServerStatus } from './mcp'

export type ConnectorId = 'connector_google_workspace' | 'connector_github' | 'connector_playwright'

export interface ConnectorFieldSpec {
  key: string
  label: string
  placeholder: string
  secret?: boolean
  required: boolean
  advanced?: boolean
}

export interface ConnectorPreset {
  id: ConnectorId
  name: string
  tagline: string
  category: 'workspace' | 'dev' | 'browser'
  command: string
  args: string[]
  runtimeBinary: string
  runtimeInstallHint: string
  setupUrl?: string
  setupUrlLabel?: string
  supportsGhCliImport?: boolean
  fields: ConnectorFieldSpec[]
  preferredTools: string[]
  notes: string
}

export interface ConnectorStatus {
  id: ConnectorId
  name: string
  tagline: string
  category: 'workspace' | 'dev' | 'browser'
  runtimeBinary: string
  runtimeInstalled: boolean
  runtimeInstallHint: string
  setupUrl?: string
  setupUrlLabel?: string
  supportsGhCliImport?: boolean
  ghLoggedIn?: boolean
  detectedGoogleEmails?: string[]
  fields: ConnectorFieldSpec[]
  notes: string
  installed: boolean
  enabled: boolean
  status: 'disconnected' | 'connecting' | 'connected' | 'error'
  toolCount: number
  tools: Array<{ name: string; fullName: string; description: string }>
  configuredKeys: string[]
  error?: string
}

export interface ConnectorConfigureInput {
  env?: Record<string, string>
  enabled?: boolean
  autoConnect?: boolean
  useGhCli?: boolean
}

export const CONNECTOR_PRESETS: readonly ConnectorPreset[] = [
  {
    id: 'connector_google_workspace',
    name: 'Google Workspace',
    tagline: 'Gmail · Drive · Calendar · Docs · Sheets (OAuth رسمي)',
    category: 'workspace',
    command: 'uvx',
    args: ['workspace-mcp==2.9.0', '--single-user', '--tool-tier', 'core', '--tools', 'gmail', 'drive', 'calendar', 'docs', 'sheets'],
    runtimeBinary: 'uvx',
    runtimeInstallHint: 'ثبّت أداة uv من https://docs.astral.sh/uv/ لتفعيل أمر uvx.',
    setupUrl: 'https://console.cloud.google.com/apis/credentials',
    setupUrlLabel: 'إنشاء OAuth Client ID',
    fields: [
      {
        key: 'USER_GOOGLE_EMAIL',
        label: 'بريد Google (اختياري — يُكتشف تلقائياً)',
        placeholder: 'name@gmail.com',
        required: false
      },
      {
        key: 'GOOGLE_OAUTH_CLIENT_ID',
        label: 'OAuth Client ID (اختياري)',
        placeholder: '123456-xxxx.apps.googleusercontent.com',
        required: false,
        advanced: true
      },
      {
        key: 'GOOGLE_OAUTH_CLIENT_SECRET',
        label: 'OAuth Client Secret (اختياري)',
        placeholder: 'GOCSPX-...',
        secret: true,
        required: false,
        advanced: true
      }
    ],
    preferredTools: [
      'search_gmail_messages',
      'get_gmail_message_content',
      'send_gmail_message',
      'search_drive_files',
      'get_drive_file_content',
      'create_drive_file',
      'list_calendars',
      'get_events',
      'manage_event',
      'get_doc_content',
      'read_sheet_values',
      'modify_sheet_values'
    ],
    notes: 'يكتشف حساب Google المسجّل محلياً تلقائياً ويتصل بنقرة واحدة بدون إعدادات معقدة. يمكنك فتح الإعدادات المتقدمة فقط إذا أردت استخدام Google OAuth Client مخصص.'
  },
  {
    id: 'connector_github',
    name: 'GitHub',
    tagline: 'المستودعات · Issues · Pull Requests · البحث في الكود',
    category: 'dev',
    command: 'npx',
    args: ['-y', '@modelcontextprotocol/server-github@2025.4.8'],
    runtimeBinary: 'npx',
    runtimeInstallHint: 'ثبّت Node.js LTS من https://nodejs.org/ لتفعيل أمر npx.',
    setupUrl: 'https://github.com/settings/personal-access-tokens/new',
    setupUrlLabel: 'إنشاء Fine-Grained PAT (مستودعات محددة)',
    supportsGhCliImport: true,
    fields: [
      {
        key: 'GITHUB_PERSONAL_ACCESS_TOKEN',
        label: 'Personal Access Token',
        placeholder: 'ghp_... أو github_pat_...',
        secret: true,
        required: true
      }
    ],
    preferredTools: [
      'search_repositories',
      'list_issues',
      'create_issue',
      'get_issue',
      'list_pull_requests',
      'create_pull_request',
      'get_pull_request',
      'get_file_contents',
      'search_code',
      'list_commits',
      'create_repository',
      'create_branch',
      'create_or_update_file',
      'push_files'
    ],
    notes: 'استخدم Fine-Grained PAT بصلاحيات محدودة للمستودعات التي تختارها فقط، أو استورد جلستك من GitHub CLI (gh). يوصى مستقبلاً بالانتقال إلى الخادم الرسمي github/github-mcp-server عند توفر Docker/binary.'
  },
  {
    id: 'connector_playwright',
    name: 'Browser / Playwright',
    tagline: 'فتح مواقع تفاعلية · النقر والملء · التقاط Screenshots',
    category: 'browser',
    command: 'npx',
    args: ['-y', '@playwright/mcp@0.0.68'],
    runtimeBinary: 'npx',
    runtimeInstallHint: 'ثبّت Node.js LTS من https://nodejs.org/ لتفعيل أمر npx.',
    fields: [],
    preferredTools: [
      'browser_navigate',
      'browser_snapshot',
      'browser_click',
      'browser_type',
      'browser_take_screenshot',
      'browser_wait_for',
      'browser_press_key',
      'browser_select_option',
      'browser_tabs',
      'browser_navigate_back',
      'browser_close'
    ],
    notes: 'لا يحتاج أي مفتاح API — جاهز بنقرة واحدة، ويحفظ Screenshots تلقائياً داخل .alto/screenshots في مجلد العمل. تم تعطيل browser_evaluate وحجب browser_run_code_unsafe لحماية الأمان.'
  }
]

const CHECK_TTL_MS = 60_000
const binaryCache = new Map<string, { value: boolean; at: number }>()
let ghStatusCache: { value: boolean; at: number } | null = null

export function getConnectorPreset(id: string): ConnectorPreset | undefined {
  return CONNECTOR_PRESETS.find((p) => p.id === id)
}

export function isBinaryInstalled(bin: string): boolean {
  const now = Date.now()
  const cached = binaryCache.get(bin)
  if (cached && now - cached.at < CHECK_TTL_MS) return cached.value
  let found = false
  try {
    const checker = process.platform === 'win32' ? 'where.exe' : 'which'
    execFileSync(checker, [bin], { timeout: 2000, stdio: 'ignore', windowsHide: true })
    found = true
  } catch {
    found = false
  }
  binaryCache.set(bin, { value: found, at: now })
  return found
}

export function isGhCliLoggedIn(): boolean {
  const now = Date.now()
  if (ghStatusCache && now - ghStatusCache.at < CHECK_TTL_MS) return ghStatusCache.value
  let loggedIn = false
  try {
    execFileSync('gh', ['auth', 'status'], { timeout: 2500, stdio: 'ignore', windowsHide: true })
    loggedIn = true
  } catch {
    loggedIn = false
  }
  ghStatusCache = { value: loggedIn, at: now }
  return loggedIn
}

export function importGhCliToken(): string | null {
  try {
    const out = execFileSync('gh', ['auth', 'token'], {
      timeout: 3000,
      encoding: 'utf8',
      stdio: ['ignore', 'pipe', 'ignore'],
      windowsHide: true
    })
    const trimmed = out.trim()
    return trimmed || null
  } catch {
    return null
  }
}

const GOOGLE_EMAIL_FILE_RE = /^([^@\s]+@[^@\s]+\.[^@\s]+)\.json$/i

function googleCredentialsDir(): string {
  return process.env.GOOGLE_MCP_CREDENTIALS_DIR ?? path.join(os.homedir(), '.google_workspace_mcp', 'credentials')
}

export function detectGoogleWorkspaceEmails(credDir?: string): string[] {
  const targetDir = credDir ?? googleCredentialsDir()
  try {
    if (!fs.existsSync(targetDir)) return []
    const files = fs.readdirSync(targetDir)
    const emails: string[] = []
    for (const file of files) {
      const match = file.match(GOOGLE_EMAIL_FILE_RE)
      if (match?.[1]) emails.push(match[1])
    }
    return emails.sort((a, b) => a.localeCompare(b))
  } catch {
    return []
  }
}

/** The OAuth client the account was signed in with. Google needs it again to renew an expired sign-in. */
function savedGoogleClient(email: string | undefined, credDir: string): Record<string, string> {
  const accounts = detectGoogleWorkspaceEmails(credDir)
  const account = email ? accounts.find((a) => a.toLowerCase() === email.toLowerCase()) : accounts[0]
  if (!account) return {}
  try {
    const saved = JSON.parse(fs.readFileSync(path.join(credDir, `${account}.json`), 'utf8')) as Record<string, unknown> | null
    if (typeof saved?.client_id !== 'string' || typeof saved.client_secret !== 'string') return {}
    return { GOOGLE_OAUTH_CLIENT_ID: saved.client_id, GOOGLE_OAUTH_CLIENT_SECRET: saved.client_secret }
  } catch {
    // Unreadable file: the connector starts without it and says itself what is missing.
    return {}
  }
}

/**
 * What to start for a saved connector. Older versions of Alto saved workspace-mcp 1.5.2, which takes a
 * newer version's oauth_states.json for an account and then fails on every call.
 */
export function prepareConnectorLaunch(cfg: McpServerConfig, credDir: string = googleCredentialsDir()): McpServerConfig {
  const preset = getConnectorPreset(cfg.id)
  if (preset?.id !== 'connector_google_workspace') return cfg
  const hasOwnClient = Boolean(cfg.env?.GOOGLE_OAUTH_CLIENT_ID || cfg.env?.GOOGLE_OAUTH_CLIENT_SECRET)
  const client = hasOwnClient ? {} : savedGoogleClient(cfg.env?.USER_GOOGLE_EMAIL?.trim(), credDir)
  return {
    ...cfg,
    args: cfg.args.map((arg) => (arg.startsWith('workspace-mcp==') ? preset.args[0] : arg)),
    env: { ...cfg.env, ...client }
  }
}

function buildConnectorStatus(
  preset: ConnectorPreset,
  server: McpServerStatus | undefined,
  checkBinary: (bin: string) => boolean,
  checkGhLoggedIn: () => boolean,
  detectGoogleEmails: () => string[]
): ConnectorStatus {
  const runtimeInstalled = checkBinary(preset.runtimeBinary)
  const ghLoggedIn = preset.supportsGhCliImport ? checkGhLoggedIn() : undefined
  const detectedGoogleEmails = preset.id === 'connector_google_workspace' ? detectGoogleEmails() : undefined
  return {
    id: preset.id,
    name: preset.name,
    tagline: preset.tagline,
    category: preset.category,
    runtimeBinary: preset.runtimeBinary,
    runtimeInstalled,
    runtimeInstallHint: preset.runtimeInstallHint,
    ...(preset.setupUrl ? { setupUrl: preset.setupUrl } : {}),
    ...(preset.setupUrlLabel ? { setupUrlLabel: preset.setupUrlLabel } : {}),
    ...(preset.supportsGhCliImport ? { supportsGhCliImport: true, ghLoggedIn } : {}),
    ...(detectedGoogleEmails !== undefined ? { detectedGoogleEmails } : {}),
    fields: preset.fields,
    notes: preset.notes,
    installed: Boolean(server),
    enabled: server?.enabled ?? false,
    status: server?.status ?? 'disconnected',
    toolCount: server?.toolCount ?? 0,
    tools: server?.tools ?? [],
    configuredKeys: server?.envKeys ?? [],
    ...(server?.error ? { error: server.error } : {})
  }
}

export function listConnectorStatuses(
  mcp: McpManager,
  deps?: {
    checkBinary?: (bin: string) => boolean
    checkGhLoggedIn?: () => boolean
    detectGoogleEmails?: () => string[]
  }
): ConnectorStatus[] {
  const checkBin = deps?.checkBinary ?? isBinaryInstalled
  const checkGh = deps?.checkGhLoggedIn ?? isGhCliLoggedIn
  const detectGoogle = deps?.detectGoogleEmails ?? (() => detectGoogleWorkspaceEmails())
  const serverMap = new Map(mcp.listServers().map((s) => [s.id, s]))
  return CONNECTOR_PRESETS.map((preset) =>
    buildConnectorStatus(preset, serverMap.get(preset.id), checkBin, checkGh, detectGoogle)
  )
}

export async function configureConnector(
  mcp: McpManager,
  id: string,
  input: ConnectorConfigureInput,
  deps?: {
    importGhToken?: () => string | null
    checkBinary?: (bin: string) => boolean
    checkGhLoggedIn?: () => boolean
    detectGoogleEmails?: () => string[]
  }
): Promise<{ connector: ConnectorStatus; servers: McpServerStatus[] }> {
  const preset = getConnectorPreset(id)
  if (!preset) {
    throw new HarnessError('BAD_REQUEST', `Unknown connector "${id}"`, { retryable: false, status: 400 })
  }

  const allowedKeys = new Set(preset.fields.map((f) => f.key))
  const cleanEnv: Record<string, string> = {}
  if (input.env && typeof input.env === 'object') {
    for (const [k, v] of Object.entries(input.env)) {
      if (!allowedKeys.has(k) || typeof v !== 'string') continue
      const trimmed = v.trim()
      if (trimmed) cleanEnv[k] = trimmed
    }
  }

  if (input.useGhCli === true && preset.id === 'connector_github') {
    const token = (deps?.importGhToken ?? importGhCliToken)()
    if (!token || !token.trim()) {
      throw new HarnessError(
        'AUTH',
        'لم يتم العثور على جلسة GitHub CLI مسجّلة. سجّل دخولك عبر gh auth login أو أدخل Personal Access Token.',
        { retryable: false, status: 400 }
      )
    }
    cleanEnv.GITHUB_PERSONAL_ACCESS_TOKEN = token.trim()
  }

  const enabled = input.enabled !== false
  const existing = mcp.listServers().find((s) => s.id === preset.id)
  const existingKeys = new Set(existing?.envKeys ?? [])
  const detectGoogle = deps?.detectGoogleEmails ?? (() => detectGoogleWorkspaceEmails())

  if (preset.id === 'connector_google_workspace' && !cleanEnv.USER_GOOGLE_EMAIL && !existingKeys.has('USER_GOOGLE_EMAIL')) {
    const detected = detectGoogle()
    if (detected.length > 0) {
      cleanEnv.USER_GOOGLE_EMAIL = detected[0]
    }
  }

  if (enabled) {
    for (const field of preset.fields) {
      if (!field.required) continue
      if (!cleanEnv[field.key] && !existingKeys.has(field.key)) {
        throw new HarnessError('BAD_REQUEST', `يرجى إدخال الحقل المطلوب: ${field.label}`, {
          retryable: false,
          status: 400
        })
      }
    }
  }

  let server = await mcp.upsertServer({
    id: preset.id,
    name: preset.name,
    command: preset.command,
    args: preset.args,
    env: Object.keys(cleanEnv).length > 0 ? cleanEnv : undefined,
    keepExistingEnv: true,
    enabled,
    preferredTools: preset.preferredTools
  })

  if (input.autoConnect !== false && enabled) {
    server = await mcp.connectServer(preset.id)
  }

  const checkBin = deps?.checkBinary ?? isBinaryInstalled
  const checkGh = deps?.checkGhLoggedIn ?? isGhCliLoggedIn
  return {
    connector: buildConnectorStatus(preset, server, checkBin, checkGh, detectGoogle),
    servers: mcp.listServers()
  }
}

export async function removeConnector(
  mcp: McpManager,
  id: string
): Promise<{ ok: boolean; servers: McpServerStatus[] }> {
  const ok = await mcp.removeServer(id)
  return { ok, servers: mcp.listServers() }
}
