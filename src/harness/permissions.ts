import { SONG_COST } from './lyria-music'
import { clampVideoSeconds, estimatedVideoCost } from './omni-video'
import { randomUUID } from 'node:crypto'

export type PermissionMode = 'smart' | 'strict' | 'auto'
export type ApprovalDecision = 'allow_once' | 'allow_session' | 'allow_tool_session' | 'deny'

export interface ApprovalRequestEvent {
  type: 'approval/request'
  approvalId: string
  turnId: string
  callId: string
  toolName: string
  risk: 'medium' | 'high'
  summary: string
  details: string
}

export interface ApprovalResolvedEvent {
  type: 'approval/resolved'
  approvalId: string
  decision: ApprovalDecision | 'aborted'
}

const READ_ONLY_TOOLS = new Set([
  'echo_time',
  'read_spill',
  'fs_read',
  'fs_list',
  'fs_search',
  'web_search',
  'web_image_search',
  'memory_list',
  'skill_read',
  'doc_read',
  'job_logs',
  'job_list',
  'desktop_list_windows',
  'desktop_snapshot'
])

// Strict allowlist of verified read-only MCP tool names across built-in connectors only.
const SAFE_MCP_READ_ONLY_TOOLS = new Set([
  'browser_navigate',
  'browser_navigate_back',
  'browser_snapshot',
  'browser_take_screenshot',
  'browser_wait_for',
  'browser_tabs',
  'browser_console_messages',
  'browser_network_requests',
  'browser_close',
  'start_google_auth',
  'list_calendars',
  'get_events',
  'search_gmail_messages',
  'get_gmail_message_content',
  'search_drive_files',
  'get_drive_file_content',
  'get_doc_content',
  'read_sheet_values',
  'search_repositories',
  'list_issues',
  'get_issue',
  'list_pull_requests',
  'get_pull_request',
  'get_file_contents',
  'search_code',
  'list_commits'
])

const BUILTIN_CONNECTOR_PREFIXES = [
  'mcp__connector_playwright__',
  'mcp__connector_google_workspace__',
  'mcp__connector_github__'
]

// Strict full-command regexes: no newlines, no control chars, no shell chaining/redirection,
// and no script execution (npm test/build/node --test/echo all require approval).
const SAFE_SHELL_REGEXES: readonly RegExp[] = [
  /^git\s+status(?:\s+(?:-s|--short|-b|--branch|--porcelain))*$/i,
  /^git\s+log(?:\s+(?:--oneline|--stat|-n\s*\d+|-\d+))*$/i,
  /^git\s+diff(?:\s+(?:--stat|--staged|--cached|--name-only|HEAD))*$/i,
  /^git\s+branch(?:\s+(?:-a|-r|-v|-vv|--list|--show-current))*$/i,
  /^(?:pwd|get-location)$/i,
  /^(?:ls|dir|get-childitem)(?:\s+[\w.\\/:-]+)?$/i,
  /^(?:node|npm)\s+(?:-v|--version)$/i
]

const MAX_APPROVAL_DETAILS_CHARS = 20_000

export function isSafeReadOnlyShellCommand(command: string): boolean {
  const trimmed = command.trim()
  if (!trimmed) return false
  // Reject control chars including CR/LF, and any shell chaining/redirection/substitution syntax
  if (/[\x00-\x1f\x7f]/.test(trimmed)) return false
  if (/[&|;><`$()]/.test(trimmed)) return false
  return SAFE_SHELL_REGEXES.some((re) => re.test(trimmed))
}

const EXACT_ARGS_GRANT_TOOLS = new Set([
  'shell_exec',
  'job_start',
  'desktop_act',
  'web_fetch',
  'publish_project',
  'memory_delete',
  'app_open'
])

function stableStringify(val: unknown): string {
  if (val === null || typeof val !== 'object') return JSON.stringify(val)
  if (Array.isArray(val)) return `[${val.map((item) => stableStringify(item)).join(',')}]`
  const rec = val as Record<string, unknown>
  const keys = Object.keys(rec).sort()
  return `{${keys.map((k) => `${JSON.stringify(k)}:${stableStringify(rec[k])}`).join(',')}}`
}

function grantKeyFor(toolName: string, parsedArgs: Record<string, unknown>): string {
  if (toolName === 'shell_exec') {
    const cmd = typeof parsedArgs.command === 'string' ? parsedArgs.command.trim() : stableStringify(parsedArgs)
    return `shell_exec:${cmd}`
  }
  if (EXACT_ARGS_GRANT_TOOLS.has(toolName)) {
    return `${toolName}:${stableStringify(parsedArgs)}`
  }
  return toolName
}

export function normalizeUrlForAllowCheck(raw: string): string {
  try {
    const u = new URL(raw.trim())
    const cleanPath = u.pathname.replace(/\/+$/, '')
    return `${u.protocol.toLowerCase()}//${u.host.toLowerCase()}${cleanPath}${u.search}`
  } catch {
    return raw.trim()
  }
}

interface PendingEntry {
  sessionId: string
  toolName: string
  grantKey: string
  meta: Omit<ApprovalRequestEvent, 'type'>
  resolve: (decision: ApprovalDecision | 'aborted') => void
  cleanup: () => void
}

const MAX_REFUSALS_PER_TOOL = 2

export class PermissionGate {
  private readonly sessionGrants = new Map<string, Set<string>>()
  private readonly pending = new Map<string, PendingEntry>()
  private readonly refusals = new Map<string, number>()

  /** A new message from the owner is a fresh chance to ask. */
  newMessage(sessionId: string): void {
    for (const key of this.refusals.keys()) {
      if (key.startsWith(`${sessionId}\n`)) this.refusals.delete(key)
    }
  }

  hasSessionGrant(sessionId: string, toolName: string, parsedArgs: Record<string, unknown> = {}): boolean {
    const grants = this.sessionGrants.get(sessionId)
    if (!grants) return false
    return grants.has(grantKeyFor(toolName, parsedArgs)) || grants.has(toolName)
  }

  requiresApproval(
    mode: PermissionMode,
    sessionId: string,
    toolName: string,
    parsedArgs: Record<string, unknown>,
    opts?: { allowedUrls?: Set<string> }
  ): { needed: boolean; risk: 'medium' | 'high'; summary: string; details: string } {
    if (mode === 'auto') {
      return { needed: false, risk: 'medium', summary: '', details: '' }
    }
    if (this.hasSessionGrant(sessionId, toolName, parsedArgs)) {
      return { needed: false, risk: 'medium', summary: '', details: '' }
    }
    if (READ_ONLY_TOOLS.has(toolName)) {
      return { needed: false, risk: 'medium', summary: '', details: '' }
    }

    if (toolName === 'cli_run') {
      const engine = String(parsedArgs.engine ?? '')
      return {
        needed: true,
        risk: 'high',
        summary: `السماح لـ ${engine} بتعديل المشروع خلال هالتشغيل`,
        details: `${engine} ما بيقدر يسأل عن كل أمر لحاله: إذا سمحت، بيعدّل ملفات وبينفّذ أوامر جوّا ${String(parsedArgs.folder ?? '')} بلا ما يرجع يسألك. إذا رفضت، بيشتغل للقراءة بس.`
      }
    }

    if (toolName === 'memory_delete') {
      return {
        needed: true,
        risk: 'high',
        summary: 'حذف عنصر من الذاكرة (memory_delete)',
        details: JSON.stringify(parsedArgs, null, 2)
      }
    }

    if (toolName === 'memory_save' || toolName === 'media_analyze') {
      if (mode === 'smart') {
        return { needed: false, risk: 'medium', summary: '', details: '' }
      }
      return {
        needed: true,
        risk: 'medium',
        summary:
          toolName === 'media_analyze'
            ? 'تحليل ملف وسائط خارجياً (media_analyze)'
            : 'حفظ عنصر بالذاكرة (memory_save)',
        details: JSON.stringify(parsedArgs, null, 2)
      }
    }

    if (toolName === 'web_fetch') {
      const targetUrl = typeof parsedArgs.url === 'string' ? parsedArgs.url.trim() : ''
      if (mode === 'smart' && targetUrl && opts?.allowedUrls) {
        const norm = normalizeUrlForAllowCheck(targetUrl)
        if (opts.allowedUrls.has(norm)) {
          return { needed: false, risk: 'medium', summary: '', details: '' }
        }
      }
      return {
        needed: true,
        risk: 'medium',
        summary: 'جلب رابط خارجي (web_fetch)',
        details: targetUrl || JSON.stringify(parsedArgs, null, 2)
      }
    }

    if (toolName === 'shell_exec' || toolName === 'job_start' || toolName === 'job_stop') {
      const cmd =
        toolName === 'shell_exec' && typeof parsedArgs.command === 'string'
          ? parsedArgs.command
          : JSON.stringify(parsedArgs)
      if (toolName === 'shell_exec' && mode === 'smart' && isSafeReadOnlyShellCommand(cmd)) {
        return { needed: false, risk: 'medium', summary: '', details: '' }
      }
      return {
        needed: true,
        risk: 'high',
        summary: toolName === 'shell_exec' ? 'تشغيل أمر Shell' : `إدارة مهمة بالخلفية (${toolName})`,
        details: cmd
      }
    }

    if (toolName === 'media_generate_video') {
      return {
        needed: true,
        risk: 'medium',
        summary: `توليد فيديو ${clampVideoSeconds(parsedArgs.durationSeconds)} ثواني — حوالي ${estimatedVideoCost(parsedArgs.durationSeconds)} من رصيد Gemini`,
        details: typeof parsedArgs.prompt === 'string' ? parsedArgs.prompt : JSON.stringify(parsedArgs)
      }
    }

    if (toolName === 'media_generate_music') {
      return {
        needed: true,
        risk: 'medium',
        summary: `توليد أغنية — حوالي ${SONG_COST} من رصيد Gemini`,
        details: typeof parsedArgs.prompt === 'string' ? parsedArgs.prompt : JSON.stringify(parsedArgs)
      }
    }

    if (
      toolName === 'fs_write' ||
      toolName === 'fs_edit' ||
      toolName === 'fs_mkdir' ||
      toolName === 'doc_write' ||
      toolName === 'media_generate_image' ||
      toolName === 'media_generate_audio'
    ) {
      if (mode === 'smart') {
        return { needed: false, risk: 'medium', summary: '', details: '' }
      }
      const targetPath =
        typeof parsedArgs.path === 'string'
          ? parsedArgs.path
          : typeof parsedArgs.outputPath === 'string'
            ? parsedArgs.outputPath
            : JSON.stringify(parsedArgs)
      return {
        needed: true,
        risk: 'medium',
        summary: `إنشاء/تعديل ملف (${toolName})`,
        details: targetPath
      }
    }

    if (
      toolName === 'app_open' ||
      toolName === 'desktop_act' ||
      toolName === 'publish_project' ||
      toolName === 'mcp__connector_playwright__browser_run_code_unsafe' ||
      toolName === 'mcp__connector_playwright__browser_evaluate'
    ) {
      return {
        needed: true,
        risk: 'high',
        summary: `عملية حساسة تحتاج موافقتك (${toolName})`,
        details: JSON.stringify(parsedArgs, null, 2)
      }
    }

    if (toolName.startsWith('mcp__')) {
      const inner = toolName.split('__').slice(2).join('__') || toolName
      const isBuiltinConnector = BUILTIN_CONNECTOR_PREFIXES.some((p) => toolName.startsWith(p))
      if (mode === 'smart' && isBuiltinConnector && SAFE_MCP_READ_ONLY_TOOLS.has(inner.toLowerCase())) {
        return { needed: false, risk: 'medium', summary: '', details: '' }
      }
      return {
        needed: true,
        risk: 'medium',
        summary: `تشغيل أداة MCP (${inner})`,
        details: JSON.stringify(parsedArgs, null, 2)
      }
    }

    // Default-deny: any unknown or newly registered tool ALWAYS asks for approval.
    return {
      needed: true,
      risk: 'high',
      summary: `تشغيل أداة غير مصنّفة (${toolName})`,
      details: JSON.stringify(parsedArgs, null, 2)
    }
  }

  async checkAndAwait(opts: {
    mode: PermissionMode
    sessionId: string
    turnId: string
    callId: string
    toolName: string
    parsedArgs: Record<string, unknown>
    allowedUrls?: Set<string>
    signal?: AbortSignal
    onRequest: (ev: ApprovalRequestEvent) => void
    onResolved: (ev: ApprovalResolvedEvent) => void
  }): Promise<'allow' | 'deny'> {
    const req = this.requiresApproval(opts.mode, opts.sessionId, opts.toolName, opts.parsedArgs, {
      allowedUrls: opts.allowedUrls
    })
    if (!req.needed) return 'allow'
    if (opts.signal?.aborted) return 'deny'
    const refusalKey = `${opts.sessionId}\n${opts.toolName}`
    const refused = this.refusals.get(refusalKey) ?? 0
    if (refused >= MAX_REFUSALS_PER_TOOL) return 'deny'

    const approvalId = randomUUID()
    const key = grantKeyFor(opts.toolName, opts.parsedArgs)
    const meta: Omit<ApprovalRequestEvent, 'type'> = {
      approvalId,
      turnId: opts.turnId,
      callId: opts.callId,
      toolName: opts.toolName,
      risk: req.risk,
      summary: req.summary,
      details:
        req.details.length > MAX_APPROVAL_DETAILS_CHARS
          ? `${req.details.slice(0, MAX_APPROVAL_DETAILS_CHARS)}\n...(truncated at ${MAX_APPROVAL_DETAILS_CHARS} chars)`
          : req.details
    }

    const decision = await new Promise<ApprovalDecision | 'aborted'>((resolve) => {
      const onAbort = (): void => {
        const entry = this.pending.get(approvalId)
        if (!entry) return
        this.pending.delete(approvalId)
        entry.cleanup()
        opts.onResolved({ type: 'approval/resolved', approvalId, decision: 'aborted' })
        resolve('aborted')
      }
      const cleanup = (): void => {
        opts.signal?.removeEventListener('abort', onAbort)
      }
      this.pending.set(approvalId, {
        sessionId: opts.sessionId,
        toolName: opts.toolName,
        grantKey: key,
        meta,
        resolve,
        cleanup
      })
      opts.signal?.addEventListener('abort', onAbort, { once: true })
      opts.onRequest({ type: 'approval/request', ...meta })
    })

    if (decision === 'deny') this.refusals.set(refusalKey, refused + 1)
    if (decision === 'allow_session') {
      const grants = this.sessionGrants.get(opts.sessionId) ?? new Set<string>()
      grants.add(key)
      this.sessionGrants.set(opts.sessionId, grants)
    } else if (decision === 'allow_tool_session') {
      const grants = this.sessionGrants.get(opts.sessionId) ?? new Set<string>()
      grants.add(opts.toolName)
      this.sessionGrants.set(opts.sessionId, grants)
    }
    if (decision !== 'aborted') {
      opts.onResolved({ type: 'approval/resolved', approvalId, decision })
    }
    return decision === 'allow_once' || decision === 'allow_session' || decision === 'allow_tool_session' ? 'allow' : 'deny'
  }

  resolve(approvalId: string, decision: ApprovalDecision): boolean {
    const entry = this.pending.get(approvalId)
    if (!entry) return false
    this.pending.delete(approvalId)
    entry.cleanup()
    entry.resolve(decision)
    return true
  }

  listPending(sessionId?: string): Array<Omit<ApprovalRequestEvent, 'type'> & { sessionId: string }> {
    const out: Array<Omit<ApprovalRequestEvent, 'type'> & { sessionId: string }> = []
    for (const entry of this.pending.values()) {
      if (!sessionId || entry.sessionId === sessionId) {
        out.push({ ...entry.meta, sessionId: entry.sessionId })
      }
    }
    return out
  }

  clearSession(sessionId: string): void {
    this.sessionGrants.delete(sessionId)
    for (const [id, entry] of this.pending.entries()) {
      if (entry.sessionId === sessionId) {
        this.pending.delete(id)
        entry.cleanup()
        entry.resolve('aborted')
      }
    }
  }
}
