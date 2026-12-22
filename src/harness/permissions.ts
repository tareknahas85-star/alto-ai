import { randomUUID } from 'node:crypto'

export type PermissionMode = 'smart' | 'strict' | 'auto'
export type ApprovalDecision = 'allow_once' | 'allow_session' | 'deny'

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
  'web_fetch',
  'web_image_search',
  'memory_list',
  'memory_save',
  'memory_delete',
  'skill_read',
  'media_analyze',
  'doc_read'
])

const SAFE_SHELL_PREFIXES = [
  'node --test',
  'node --check',
  'node -c',
  'node -v',
  'node --version',
  'npm test',
  'npm run typecheck',
  'npm run build',
  'npm -v',
  'git status',
  'git diff',
  'git log',
  'git branch',
  'ls',
  'dir',
  'pwd',
  'get-childitem',
  'get-location',
  'echo '
]

export function isSafeReadOnlyShellCommand(command: string): boolean {
  let trimmed = command.trim()
  if (!trimmed) return false
  // Strip harmless trailing exit-code echo and stderr merge
  trimmed = trimmed.replace(/\s*2>&1/g, '').replace(/\s*;\s*echo\s+["']?EXIT=\$LASTEXITCODE["']?\s*$/i, '').trim()
  if (/&&|\|\||[;|><`]|\$\(/.test(trimmed)) return false
  const lower = trimmed.toLowerCase()
  return SAFE_SHELL_PREFIXES.some((prefix) => {
    if (prefix.endsWith(' ')) return lower.startsWith(prefix)
    return lower === prefix || lower.startsWith(`${prefix} `)
  })
}

interface PendingEntry {
  sessionId: string
  toolName: string
  meta: Omit<ApprovalRequestEvent, 'type'>
  resolve: (decision: ApprovalDecision | 'aborted') => void
  cleanup: () => void
}

export class PermissionGate {
  private readonly sessionGrants = new Map<string, Set<string>>()
  private readonly pending = new Map<string, PendingEntry>()

  hasSessionGrant(sessionId: string, toolName: string): boolean {
    return this.sessionGrants.get(sessionId)?.has(toolName) === true
  }

  requiresApproval(
    mode: PermissionMode,
    sessionId: string,
    toolName: string,
    parsedArgs: Record<string, unknown>
  ): { needed: boolean; risk: 'medium' | 'high'; summary: string; details: string } {
    if (mode === 'auto') {
      return { needed: false, risk: 'medium', summary: '', details: '' }
    }
    if (this.hasSessionGrant(sessionId, toolName)) {
      return { needed: false, risk: 'medium', summary: '', details: '' }
    }
    if (READ_ONLY_TOOLS.has(toolName)) {
      return { needed: false, risk: 'medium', summary: '', details: '' }
    }

    if (toolName === 'shell_exec') {
      const cmd = typeof parsedArgs.command === 'string' ? parsedArgs.command : JSON.stringify(parsedArgs)
      if (mode === 'smart' && isSafeReadOnlyShellCommand(cmd)) {
        return { needed: false, risk: 'medium', summary: '', details: '' }
      }
      return {
        needed: true,
        risk: 'high',
        summary: 'تشغيل أمر Shell',
        details: cmd
      }
    }

    if (
      toolName === 'fs_write' ||
      toolName === 'fs_edit' ||
      toolName === 'fs_mkdir' ||
      toolName === 'doc_write' ||
      toolName === 'media_generate_image' ||
      toolName === 'media_generate_audio' ||
      toolName === 'media_generate_video'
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

    if (toolName.startsWith('mcp__')) {
      const inner = toolName.split('__').slice(2).join('__') || toolName
      if (
        mode === 'smart' &&
        /^(get|list|read|search|find|query|describe|show|fetch|inspect|status|ping|echo|start_google_auth|browser_navigate|browser_navigate_back|browser_snapshot|browser_take_screenshot|browser_wait_for|browser_tabs|browser_console_messages|browser_network_requests|browser_close)/i.test(inner)
      ) {
        return { needed: false, risk: 'medium', summary: '', details: '' }
      }
      return {
        needed: true,
        risk: 'medium',
        summary: `تشغيل أداة MCP (${inner})`,
        details: JSON.stringify(parsedArgs, null, 2).slice(0, 600)
      }
    }

    return { needed: false, risk: 'medium', summary: '', details: '' }
  }

  async checkAndAwait(opts: {
    mode: PermissionMode
    sessionId: string
    turnId: string
    callId: string
    toolName: string
    parsedArgs: Record<string, unknown>
    signal?: AbortSignal
    onRequest: (ev: ApprovalRequestEvent) => void
    onResolved: (ev: ApprovalResolvedEvent) => void
  }): Promise<'allow' | 'deny'> {
    const req = this.requiresApproval(opts.mode, opts.sessionId, opts.toolName, opts.parsedArgs)
    if (!req.needed) return 'allow'
    if (opts.signal?.aborted) return 'deny'

    const approvalId = randomUUID()
    const meta: Omit<ApprovalRequestEvent, 'type'> = {
      approvalId,
      turnId: opts.turnId,
      callId: opts.callId,
      toolName: opts.toolName,
      risk: req.risk,
      summary: req.summary,
      details: req.details.slice(0, 600)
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
        meta,
        resolve,
        cleanup
      })
      opts.signal?.addEventListener('abort', onAbort, { once: true })
      opts.onRequest({ type: 'approval/request', ...meta })
    })

    if (decision === 'allow_session') {
      const grants = this.sessionGrants.get(opts.sessionId) ?? new Set<string>()
      grants.add(opts.toolName)
      this.sessionGrants.set(opts.sessionId, grants)
    }
    if (decision !== 'aborted') {
      opts.onResolved({ type: 'approval/resolved', approvalId, decision })
    }
    return decision === 'allow_once' || decision === 'allow_session' ? 'allow' : 'deny'
  }

  resolve(approvalId: string, decision: ApprovalDecision): boolean {
    const entry = this.pending.get(approvalId)
    if (!entry) return false
    this.pending.delete(approvalId)
    entry.cleanup()
    entry.resolve(decision)
    return true
  }

  listPending(sessionId?: string): Array<Omit<ApprovalRequestEvent, 'type'>> {
    const out: Array<Omit<ApprovalRequestEvent, 'type'>> = []
    for (const entry of this.pending.values()) {
      if (!sessionId || entry.sessionId === sessionId) out.push(entry.meta)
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
