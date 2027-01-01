import { randomUUID } from 'node:crypto'
import type { Dirent } from 'node:fs'
import fs from 'node:fs'
import path from 'node:path'
import { decideCliTool } from './cli-approval'
import { resolveSafePath } from './builtin-tools'
import type { CheckpointManager, TurnChangesSummary } from './checkpoints'
import { compactMessages, estimateMessageChars, type LoopAttachment, type LoopMessage } from './compaction'
import { DESKTOP_TOOL_NAMES, isDesktopIntent } from './desktop-tools'
import { classifyError, HarnessError, type LlmErrorCode } from './errors'
import type { MemoryStore } from './memory'
import type { SkillStore } from './skills'
import {
  normalizeUrlForAllowCheck,
  PermissionGate,
  type ApprovalRequestEvent,
  type ApprovalResolvedEvent,
  type PermissionMode
} from './permissions'
import { hashFileContent, type ProjectStore } from './projects'
import type { EffortLevel, ProviderCandidate, ProviderRouter } from './providers'
import type { SessionEvent, SessionStore } from './session-store'
import type { ToolDefinition, ToolExecutionResult, ToolRegistry } from './tools'

const PLANNER_IGNORE = new Set(['node_modules', '.git', 'dist', 'out', '.next', 'coverage'])
const MAX_PROJECT_RULES_CHARS = 12_000

const CHECKPOINTED_TOOLS = new Set([
  'fs_write',
  'fs_edit',
  'doc_write',
  'media_generate_image',
  'media_generate_audio',
  'media_generate_video',
  'media_generate_music'
])

const TOOL_PICTURE_NOTE = '[Picture from the last tool]'
const MAX_PICTURES_IN_CONTEXT = 2

/** Old pictures cost as much as new ones and mislead the model about what is on screen now. */
export function keepLatestPictures(messages: LoopMessage[], keep: number): void {
  const pictures = messages.flatMap((m, i) => (m.role === 'user' && m.content === TOOL_PICTURE_NOTE && m.attachments ? [i] : []))
  for (const i of pictures.slice(0, Math.max(0, pictures.length - keep))) {
    messages[i] = { role: 'user', content: '[Earlier tool picture removed]' }
  }
}

function loadProjectRulesBlock(cwd: string, projects?: ProjectStore): string {
  for (const name of ['AGENTS.md', 'CLAUDE.md']) {
    try {
      const fp = path.join(cwd, name)
      if (!fs.existsSync(fp)) continue
      const stat = fs.statSync(fp)
      if (!stat.isFile()) continue
      const raw = fs.readFileSync(fp, 'utf8').trim()
      if (!raw) continue
      if (projects) {
        const sha256 = hashFileContent(raw)
        if (!projects.isRulesFileTrusted(cwd, name, sha256)) {
          return ''
        }
      }
      const trimmed =
        raw.length > MAX_PROJECT_RULES_CHARS
          ? `${raw.slice(0, MAX_PROJECT_RULES_CHARS)}\n...(truncated)`
          : raw
      return `[PROJECT RULES — ${name}]\n${trimmed}`
    } catch {
      /* ignore unreadable rules file */
    }
  }
  return ''
}

function loadProjectDesignBlock(cwd: string): string {
  try {
    const fp = path.join(cwd, '.alto', 'design', 'DESIGN.md')
    if (!fs.existsSync(fp)) return ''
    const stat = fs.statSync(fp)
    if (!stat.isFile()) return ''
    const raw = fs.readFileSync(fp, 'utf8').trim()
    if (!raw) return ''
    return `[SELECTED DESIGN DIRECTION — DESIGN.md]\n${raw.slice(0, 6_000)}`
  } catch {
    return ''
  }
}

export function listWorkspacePreview(cwd: string, maxItems: number = 40): string[] {
  const out: string[] = []
  const walk = (dir: string, relBase: string, depth: number): void => {
    if (depth > 2 || out.length >= maxItems) return
    let entries: Dirent<string>[]
    try {
      entries = fs.readdirSync(dir, { withFileTypes: true, encoding: 'utf8' }) as Dirent<string>[]
    } catch {
      return
    }
    entries.sort((a, b) => a.name.localeCompare(b.name))
    for (const entry of entries) {
      if (out.length >= maxItems) break
      if (PLANNER_IGNORE.has(entry.name)) continue
      const rel = relBase ? `${relBase}/${entry.name}` : entry.name
      if (entry.isDirectory()) {
        out.push(`${rel}/`)
        walk(path.join(dir, entry.name), rel, depth + 1)
      } else {
        out.push(rel)
      }
    }
  }
  walk(cwd, '', 0)
  return out
}

export interface TurnRoutingMeta {
  mode: 'auto' | 'manual' | 'plan_execute'
  intent: string
  intentLabel: string
  reason: string
  plannerModel?: string
  effort?: EffortLevel
}

export type HarnessEvent =
  | { type: 'turn/started'; turnId: string }
  | {
      type: 'routing/selected'
      turnId: string
      mode: 'auto' | 'manual' | 'plan_execute'
      intent: string
      intentLabel: string
      provider: string
      model: string
      poolSize: number
      reason: string
    }
  | { type: 'stream/delta'; turnId: string; delta: string }
  | { type: 'tool/start'; turnId: string; callId: string; name: string; argsPreview: string }
  | {
      type: 'tool/end'
      turnId: string
      callId: string
      name: string
      isError: boolean
      errorCode?: string
      durationMs: number
      outputPreview: string
      spilledPath?: string
    }
  | { type: 'provider/retry'; providerId: string; model: string; attempt: number; delayMs: number; code: LlmErrorCode }
  | { type: 'provider/fallback'; from: string; to: string; code: LlmErrorCode; reason: string }
  | { type: 'compaction/applied'; summary: string; keptFromSeq: number }
  | { type: 'inbox/claimed'; text: string }
  | ApprovalRequestEvent
  | ApprovalResolvedEvent
  | {
      type: 'turn/completed'
      turnId: string
      model: string
      provider: string
      steps: number
      durationMs: number
      reachedMaxSteps?: boolean
      routing?: TurnRoutingMeta
      changes?: TurnChangesSummary
    }
  | { type: 'turn/failed'; turnId: string; code: string; message: string }
  | { type: 'turn/aborted'; turnId: string }

export interface AgentLoopOptions {
  sessions: SessionStore
  tools: ToolRegistry
  router: ProviderRouter
  permissions?: PermissionGate
  memory?: MemoryStore
  skills?: SkillStore
  projects?: ProjectStore
  checkpoints?: CheckpointManager
  defaultSystemPrompt?: string
  maxSteps?: number
  maxContextChars?: number
  keepRecentChars?: number
  onEvent?: (sessionId: string, ev: HarnessEvent) => void
}

/** Alto's own tools a CLI model has no counterpart for: adding to the owner's memory, and pictures from an image model. */
const CLI_ALTO_TOOLS = new Set(['memory_save', 'memory_list', 'memory_delete', 'media_generate_image', 'media_generate_music'])

const CONNECTOR_TOOLS_HINT =
  "\n\n[CONNECTOR TOOLS]\nThe owner switched on the connector tools (names starting with mcp__) for this chat. For anything they cover, use them instead of shell commands or scripts. When asked to do something in an app window (open, click, type), do it in that window, then look at the screen again and report only what is visible there."

export interface RunTurnOptions {
  sessionId: string
  userText: string
  candidates: ProviderCandidate[]
  plannerCandidates?: ProviderCandidate[]
  routingMode?: 'auto' | 'manual' | 'plan_execute'
  permissionMode?: PermissionMode
  effort?: EffortLevel
  routing?: TurnRoutingMeta & { provider?: string; model?: string; poolSize?: number }
  systemPrompt?: string
  attachments?: LoopAttachment[]
  extraTools?: ToolDefinition[]
  maxTools?: number
  cwd?: string
  temperature?: number
  maxTokens?: number
  overrideTurnId?: string
  skipUserMessage?: boolean
  /** Already aborted when Stop was pressed before the turn began: the message is kept and no model is asked. */
  signal?: AbortSignal
}

export interface RunTurnResult {
  turnId: string
  text: string
  model: string
  provider: string
  steps: number
  toolCallsCount: number
  routing?: TurnRoutingMeta
}

function errorSignature(name: string, content: string): string {
  const normalized = content
    .replace(/[A-Za-z]:\\[^\s"'`]+/g, '<path>')
    .replace(/\/[^\s"'`]+/g, '<path>')
    .replace(/\d+/g, '#')
    .replace(/\s+/g, ' ')
    .trim()
    .slice(0, 140)
  return `${name}:${normalized}`
}

export function sanitizeModelText(raw: string): string {
  if (!raw) return ''
  let text = raw
  text = text.replace(/<[｜|]DSML[｜|][\s\S]*?<\/[｜|]DSML[｜|][^>]*>/gi, '')
  text = text.replace(/<[｜|]DSML[｜|][\s\S]*$/i, '')
  text = text.replace(/<tool_call>[\s\S]*?<\/tool_call>/gi, '')
  text = text.replace(/^\.\s*\r?\n+/g, '')
  return text.trim()
}

function extractUrlsFromText(text: string): string[] {
  const matches = text.match(/https?:\/\/[^\s"'`<>)\]]+/gi) ?? []
  const out: string[] = []
  for (const raw of matches) {
    const cleaned = raw.replace(/[.,;:!?؟،]+$/, '')
    if (!cleaned) continue
    try {
      new URL(cleaned)
      out.push(normalizeUrlForAllowCheck(cleaned))
    } catch {
      /* ignore malformed URL */
    }
  }
  return out
}

function rebuildMessagesFromEvents(
  events: SessionEvent[],
  systemPrompt: string
): { messages: LoopMessage[]; msgSeqs: Array<number | null> } {
  const messages: LoopMessage[] = [{ role: 'system', content: systemPrompt }]
  const msgSeqs: Array<number | null> = [null]
  let startIdx = 0
  let checkpointSummary: string | undefined
  for (let i = events.length - 1; i >= 0; i--) {
    const ev = events[i]
    if (ev.type === 'compaction/checkpoint') {
      checkpointSummary = ev.summary
      const keptIdx = events.findIndex((e) => e.seq >= ev.keptFromSeq)
      startIdx = keptIdx >= 0 ? keptIdx : i + 1
      break
    }
  }
  if (checkpointSummary) {
    messages.push({ role: 'user', content: `[CONTEXT COMPACTION CHECKPOINT]\n${checkpointSummary}` })
    msgSeqs.push(null)
  }
  for (let i = startIdx; i < events.length; i++) {
    const ev = events[i]
    if (ev.type === 'user/message') {
      messages.push({
        role: 'user',
        content: ev.text,
        ...(ev.attachments?.length ? { attachments: ev.attachments } : {})
      })
      msgSeqs.push(ev.seq)
    } else if (ev.type === 'assistant/message') {
      if (ev.text && ev.text.startsWith('📋 خطة التنفيذ (')) continue
      messages.push({
        role: 'assistant',
        content: ev.text,
        ...(ev.reasoning ? { reasoning: ev.reasoning } : {}),
        ...(ev.toolCalls?.length ? { toolCalls: ev.toolCalls } : {})
      })
      msgSeqs.push(ev.seq)
    } else if (ev.type === 'tool/result') {
      messages.push({ role: 'tool', toolCallId: ev.callId, name: ev.name, content: ev.content })
      msgSeqs.push(ev.seq)
    }
  }
  return { messages, msgSeqs }
}

const MAX_IDENTICAL_CALLS = 3
const MIN_COMPACT_CHARS = 12_000
const KEEP_AFTER_COMPACT_CHARS = 6_000

export class AgentLoop {
  private readonly sessions: SessionStore
  private readonly tools: ToolRegistry
  private readonly router: ProviderRouter
  private readonly permissions: PermissionGate
  private readonly memory?: MemoryStore
  private readonly skills?: SkillStore
  private readonly projects?: ProjectStore
  private readonly checkpoints?: CheckpointManager
  private readonly defaultSystemPrompt: string
  private readonly maxSteps: number
  private readonly maxContextChars: number
  private readonly keepRecentChars: number
  private readonly onEvent?: (sessionId: string, ev: HarnessEvent) => void
  private readonly activeControllers = new Map<string, AbortController>()
  private readonly inboxes = new Map<string, string[]>()
  private readonly lastWinnerBySession = new Map<string, string>()

  getLastWinner(sessionId: string): string | undefined {
    return this.lastWinnerBySession.get(sessionId)
  }

  clearLastWinner(sessionId: string): void {
    this.lastWinnerBySession.delete(sessionId)
  }

  constructor(opts: AgentLoopOptions) {
    this.sessions = opts.sessions
    this.tools = opts.tools
    this.router = opts.router
    this.permissions = opts.permissions ?? new PermissionGate()
    this.memory = opts.memory
    this.skills = opts.skills
    this.projects = opts.projects
    this.checkpoints = opts.checkpoints
    this.defaultSystemPrompt =
      opts.defaultSystemPrompt ??
      'You are Alto, a disciplined coding and system assistant. Always verify changes with real tools (read files, run tests, check exit codes). Reply clearly and concisely in the user language. Write pure Arabic when replying in Arabic (never mix Korean, Russian, or Chinese words; use English only for code, filenames, and technical terms). Prefer fs_list/fs_read/fs_search over shell commands when inspecting files. When building HTML pages that need real photos/images, ALWAYS call web_image_search first and use ONLY exact image URLs returned by tools (NEVER invent or guess upload.wikimedia.org or other image URLs from memory), and add referrerpolicy="no-referrer" on external <img> tags. For multimedia and documents you have media_analyze (images, audio transcription/analysis, video visual+audio), media_generate_image, media_generate_audio, media_generate_video, media_generate_music, doc_read (PDF/DOCX/XLSX/PPTX), and doc_write (create/edit PDF/DOCX/XLSX/PPTX). If the user sends a mid-run inbox correction, you MUST apply it to the actual file using fs_write/fs_edit before reporting it as updated. Never claim something succeeded without tool evidence. When a shell command or test fails, read the tail of the output (or call read_spill if spilled) to diagnose the exact root cause before editing.'
    this.maxSteps = opts.maxSteps ?? 40
    this.maxContextChars = opts.maxContextChars ?? 160_000
    this.keepRecentChars = opts.keepRecentChars ?? 48_000
    this.onEvent = opts.onEvent
  }

  private emit(sessionId: string, ev: HarnessEvent): void {
    this.onEvent?.(sessionId, ev)
  }

  enqueueInbox(sessionId: string, text: string): number {
    const queue = this.inboxes.get(sessionId) ?? []
    queue.push(text)
    this.inboxes.set(sessionId, queue)
    return queue.length
  }

  private drainInbox(sessionId: string): string[] {
    const queue = this.inboxes.get(sessionId)
    if (!queue || queue.length === 0) return []
    this.inboxes.set(sessionId, [])
    return queue
  }

  /** Later turns start from the summary; the full chat stays in the log. Returns the first event kept as it was. */
  private recordCheckpoint(sessionId: string, summary: string, keptSeqs: Array<number | null>): number {
    const { events } = this.sessions.readEvents(sessionId)
    const lastSeq = events[events.length - 1]?.seq ?? 1
    const keptSeq = keptSeqs.find((s): s is number => typeof s === 'number')
    const keptFromSeq = keptSeq ?? lastSeq + 1
    const replacedUpToSeq = keptSeq ? Math.max(0, keptSeq - 1) : lastSeq
    this.sessions.append(sessionId, { type: 'compaction/checkpoint', summary, replacedUpToSeq, keptFromSeq })
    return keptFromSeq
  }

  /** How full the chat is, out of 100; at 100 the older part is summarised without asking. */
  contextPercent(sessionId: string): number {
    const { messages } = rebuildMessagesFromEvents(this.sessions.readEvents(sessionId).events, this.defaultSystemPrompt)
    const used = messages.reduce((sum, m) => sum + estimateMessageChars(m), 0)
    return Math.min(100, Math.round((used / this.maxContextChars) * 100))
  }

  /** What was said in a chat, from its latest summary on; tool output is left out. */
  chatText(sessionId: string): string {
    const { messages } = rebuildMessagesFromEvents(this.sessions.readEvents(sessionId).events, '')
    return messages.flatMap((m) => (m.role === 'user' || m.role === 'assistant') && m.content.trim() ? [`${m.role.toUpperCase()}: ${m.content}`] : []).join('\n\n')
  }

  /** Summarises all but the latest exchange now. False when the chat is too short to gain from it. */
  async compactNow(sessionId: string, summarize: (messages: LoopMessage[]) => Promise<string>): Promise<boolean> {
    const { messages, msgSeqs } = rebuildMessagesFromEvents(this.sessions.readEvents(sessionId).events, this.defaultSystemPrompt)
    const result = await compactMessages(messages, { maxChars: MIN_COMPACT_CHARS, keepRecentChars: KEEP_AFTER_COMPACT_CHARS, summarize })
    if (!result.compacted || !result.summary) return false
    this.recordCheckpoint(sessionId, result.summary, msgSeqs.slice(result.cutIndex))
    return true
  }

  isRunning(sessionId: string): boolean {
    return this.activeControllers.has(sessionId)
  }

  abortSession(sessionId: string): boolean {
    const controller = this.activeControllers.get(sessionId)
    if (!controller) return false
    controller.abort(new HarnessError('ABORTED', 'Session turn aborted by user', { retryable: false }))
    return true
  }

  abortAll(): void {
    for (const sessionId of [...this.activeControllers.keys()]) this.abortSession(sessionId)
  }

  async runTurn(opts: RunTurnOptions): Promise<RunTurnResult> {
    const { sessionId } = opts
    if (this.activeControllers.has(sessionId)) {
      throw new HarnessError('BAD_REQUEST', `Session "${sessionId}" is already running a turn.`, {
        retryable: false,
        status: 409
      })
    }

    const session = this.sessions.getSession(sessionId)
    if (!session) {
      throw new HarnessError('BAD_REQUEST', `Session "${sessionId}" does not exist.`, {
        retryable: false,
        status: 404
      })
    }

    const controller = new AbortController()
    if (opts.signal?.aborted) controller.abort(opts.signal.reason)
    this.activeControllers.set(sessionId, controller)
    const startedAt = Date.now()
    const turnId = opts.overrideTurnId?.trim() || randomUUID()
    let toolCallsCount = 0

    try {
      this.sessions.recoverInterruptedTurn(sessionId)
      if (!opts.skipUserMessage) {
        this.sessions.append(sessionId, {
          type: 'user/message',
          id: randomUUID(),
          text: opts.userText,
          source: 'user',
          ...(opts.attachments?.length ? { attachments: opts.attachments } : {})
        })
      }
      this.sessions.append(sessionId, { type: 'turn/started', turnId })
      this.emit(sessionId, { type: 'turn/started', turnId })

      const routingMeta: TurnRoutingMeta | undefined = opts.routing
        ? {
            mode: opts.routing.mode,
            intent: opts.routing.intent,
            intentLabel: opts.routing.intentLabel,
            reason: opts.routing.reason,
            ...(opts.routing.plannerModel ? { plannerModel: opts.routing.plannerModel } : {}),
            ...(opts.effort ? { effort: opts.effort } : {})
          }
        : undefined

      if (opts.routing) {
        this.emit(sessionId, {
          type: 'routing/selected',
          turnId,
          mode: opts.routing.mode,
          intent: opts.routing.intent,
          intentLabel: opts.routing.intentLabel,
          provider: opts.routing.provider ?? opts.candidates[0]?.providerId ?? '',
          model: opts.routing.model ?? opts.candidates[0]?.model ?? '',
          poolSize: opts.routing.poolSize ?? opts.candidates.length,
          reason: opts.routing.reason
        })
      }

      const { events } = this.sessions.readEvents(sessionId)
      const effectiveCwd = opts.cwd ?? session.cwd ?? this.sessions.workspaceDir(sessionId)
      const basePrompt = opts.systemPrompt ?? this.defaultSystemPrompt
      const osLabel = process.platform === 'win32' ? 'Windows (PowerShell)' : process.platform
      const memoryBlock = this.memory?.buildPromptBlock(effectiveCwd) ?? ''
      const autoLearnHint = this.memory?.getAutoLearnEnabled()
        ? '\n\n[INTERACTIVE MEMORY]\nIf the user states a lasting personal preference (language, style, workflow) or a permanent project convention, proactively save it with `memory_save` using scope="global" for general preferences or scope="project" strictly for this workspace. Never save secrets, keys, or one-off requests.'
        : ''
      const explicitSkillSlugs = this.skills?.extractExplicitSkillSlugs(opts.userText, effectiveCwd) ?? []
      const skillsBlock = this.skills?.buildPromptBlock(effectiveCwd, explicitSkillSlugs) ?? ''
      const isClaudeCliOnly =
        opts.candidates.length > 0 && opts.candidates.every((c) => c.providerId === '__cli_claude__')
      const projectRulesBlock = isClaudeCliOnly ? '' : loadProjectRulesBlock(effectiveCwd, this.projects)
      const projectDesignBlock = loadProjectDesignBlock(effectiveCwd)
      const systemPrompt = `${basePrompt}\n\nOperating system: ${osLabel}\nWorking directory: ${effectiveCwd}${autoLearnHint}${opts.extraTools?.length ? CONNECTOR_TOOLS_HINT : ''}${projectRulesBlock ? `\n\n${projectRulesBlock}` : ''}${projectDesignBlock ? `\n\n${projectDesignBlock}` : ''}${memoryBlock ? `\n\n${memoryBlock}` : ''}${skillsBlock ? `\n\n${skillsBlock}` : ''}`
      const rebuilt = rebuildMessagesFromEvents(events, systemPrompt)
      let messages = rebuilt.messages
      let msgSeqs = rebuilt.msgSeqs
      if (opts.skipUserMessage) {
        messages.push({
          role: 'user',
          content: opts.userText,
          ...(opts.attachments?.length ? { attachments: opts.attachments } : {})
        })
        msgSeqs.push(null)
      }
      const allowedUrls = new Set<string>(extractUrlsFromText(opts.userText))
      const permMode: PermissionMode = opts.permissionMode ?? 'smart'
      const includeDesktop = isDesktopIntent(opts.userText)
      const baseTools = this.tools
        .listAll()
        .filter((t) => includeDesktop || !DESKTOP_TOOL_NAMES.has(t.name))
        .slice(0, opts.maxTools ?? (includeDesktop ? 31 : 27))
      const selectedTools = [...baseTools, ...(opts.extraTools ?? [])]
      const cliTools = [...this.tools.listAll().filter((t) => CLI_ALTO_TOOLS.has(t.name)), ...(opts.extraTools ?? [])]
      const spillDir = this.sessions.spillDir(sessionId)
      const workingCandidates = [...opts.candidates]

      const resolvedTemp =
        opts.temperature ??
        (opts.effort === 'low' ? 0.2 : opts.effort === 'high' ? 0.6 : opts.effort === 'medium' ? 0.4 : undefined)
      const resolvedMaxTokens =
        opts.maxTokens ??
        (opts.effort === 'low' ? 2048 : opts.effort === 'high' ? 8192 : undefined)

      if (opts.routingMode === 'plan_execute' && opts.plannerCandidates && opts.plannerCandidates.length > 0) {
        const preview = listWorkspacePreview(effectiveCwd)
        const filesContext =
          preview.length > 0
            ? `Workspace directory: ${effectiveCwd}\nExisting files:\n${preview.map((f) => `- ${f}`).join('\n')}`
            : `Workspace directory: ${effectiveCwd}\nExisting files: (empty directory)`
        const planRes = await this.router.complete(
          opts.plannerCandidates,
          {
            messages: [
              {
                role: 'system',
                content:
                  'You are a concise software architect. You are given the project workspace file listing below. Write ONLY a short numbered execution plan (4 to 8 concrete steps) in the same language as the user request (Arabic if Arabic, keeping filenames and code terms in English). Do not claim you cannot read files — the executor model will run tools immediately after your plan. Do not call tools and do not write full file contents.'
              },
              { role: 'user', content: `${filesContext}\n\nUser request:\n${opts.userText}` }
            ],
            temperature: 0.2,
            maxTokens: 700,
            cwd: effectiveCwd,
            effort: opts.effort
          },
          {
            signal: controller.signal,
            onEvent: (ev) => this.emit(sessionId, ev)
          }
        )
        const cleanPlan = sanitizeModelText(planRes.text)
        if (cleanPlan.length >= 15) {
          const planText = `📋 خطة التنفيذ (${planRes.model}):\n\n${cleanPlan}`
          this.sessions.append(sessionId, {
            type: 'assistant/message',
            turnId,
            text: planText,
            model: planRes.model,
            provider: planRes.provider,
            finishReason: planRes.finishReason,
            usage: planRes.usage
          })
          this.emit(sessionId, { type: 'stream/delta', turnId, delta: `${planText}\n\n` })
          if (routingMeta) routingMeta.plannerModel = planRes.model
          messages.push({
            role: 'user',
            content: `[EXECUTION PLAN by ${planRes.model}]\n${cleanPlan}\n\nExecute the plan above step by step using tools and verify results before answering.`
          })
        }
      }

      let lastSig = ''
      let repeatCount = 0
      let finalText = ''
      // A model that keeps issuing the very same call is looping, not working.
      const sameCalls = new Map<string, number>()
      let refusedRepeats = 0
      let lastModel = opts.candidates[0]?.model ?? 'unknown'
      let lastProvider = opts.candidates[0]?.providerId ?? 'unknown'
      let steps = 0

      for (let step = 1; step <= this.maxSteps; step++) {
        if (controller.signal.aborted) throw new HarnessError('ABORTED', 'Turn aborted', { retryable: false })

        for (const text of this.drainInbox(sessionId)) {
          const inboxEv = this.sessions.append(sessionId, { type: 'user/message', id: randomUUID(), text, source: 'inbox' })
          messages.push({ role: 'user', content: text })
          msgSeqs.push(inboxEv.seq)
          for (const u of extractUrlsFromText(text)) allowedUrls.add(u)
          this.emit(sessionId, { type: 'inbox/claimed', text })
        }

        const compacted = await compactMessages(messages, {
          maxChars: this.maxContextChars,
          keepRecentChars: this.keepRecentChars
        })
        if (compacted.compacted && compacted.summary) {
          const cutIdx = compacted.cutIndex ?? messages.length
          const effectiveKeptFromSeq = this.recordCheckpoint(sessionId, compacted.summary, msgSeqs.slice(cutIdx))
          let sysEnd = 0
          while (sysEnd < messages.length && messages[sysEnd].role === 'system') sysEnd += 1
          msgSeqs = [...msgSeqs.slice(0, sysEnd), null, ...msgSeqs.slice(cutIdx)]
          messages = compacted.messages
          this.emit(sessionId, { type: 'compaction/applied', summary: compacted.summary, keptFromSeq: effectiveKeptFromSeq })
        }

        steps = step
        const isExternalCli = Boolean(
          workingCandidates[0] && workingCandidates[0].adapter.capabilities.nativeTools === false
        )
        const preSnap =
          isExternalCli && this.checkpoints && effectiveCwd
            ? this.checkpoints.snapshotWorkspaceBeforeExternalRun(effectiveCwd)
            : null
        let response
        try {
          response = await this.router.complete(
            workingCandidates,
            {
              messages,
              tools: selectedTools.length > 0 ? selectedTools : undefined,
              temperature: resolvedTemp,
              maxTokens: resolvedMaxTokens,
              cwd: effectiveCwd,
              effort: opts.effort,
              permissionMode: permMode,
              approveCliTool: (toolName, input) =>
                decideCliTool(toolName, input, effectiveCwd ?? process.cwd(), async (altoTool, args) => {
                  if (permMode === 'auto') return true
                  const outcome = await this.permissions.checkAndAwait({
                    mode: permMode,
                    sessionId,
                    turnId,
                    callId: `cli_${randomUUID().slice(0, 8)}`,
                    toolName: altoTool,
                    parsedArgs: args,
                    allowedUrls,
                    signal: controller.signal,
                    onRequest: (ev) => this.emit(sessionId, ev),
                    onResolved: (ev) => this.emit(sessionId, ev)
                  })
                  return outcome === 'allow'
                }),
              // Alto's memory and image making, and the connector tools the owner switched on for this chat, work the same with every model.
              cliTools: cliTools.length
                ? {
                    tools: cliTools,
                    run: async (name, args) => {
                      const callId = `cli_${randomUUID().slice(0, 8)}`
                      const outcome =
                        permMode === 'auto'
                          ? 'allow'
                          : await this.permissions.checkAndAwait({
                              mode: permMode,
                              sessionId,
                              turnId,
                              callId,
                              toolName: name,
                              parsedArgs: args,
                              signal: controller.signal,
                              onRequest: (ev) => this.emit(sessionId, ev),
                              onResolved: (ev) => this.emit(sessionId, ev)
                            })
                      if (outcome === 'deny') {
                        return { content: 'The owner did not approve this in Alto.', isError: true, errorCode: 'PERMISSION_DENIED', durationMs: 0 }
                      }
                      return this.tools.execute(name, args, {
                        signal: controller.signal,
                        sessionId,
                        callId,
                        cwd: effectiveCwd,
                        spillDir,
                        extraTools: opts.extraTools
                      })
                    }
                  }
                : undefined,
              onDelta: (delta) => this.emit(sessionId, { type: 'stream/delta', turnId, delta }),
              onCliToolEvent: (ev) => {
                if (ev.phase === 'start') {
                  this.emit(sessionId, {
                    type: 'tool/start',
                    turnId,
                    callId: ev.callId,
                    name: ev.name,
                    argsPreview: ev.summary ?? ''
                  })
                } else {
                  this.emit(sessionId, {
                    type: 'tool/end',
                    turnId,
                    callId: ev.callId,
                    name: ev.name,
                    isError: Boolean(ev.isError),
                    durationMs: 0,
                    outputPreview: ev.summary ?? ''
                  })
                }
              }
            },
            {
              signal: controller.signal,
              onEvent: (ev) => this.emit(sessionId, ev)
            }
          )
        } finally {
          if (preSnap && this.checkpoints && effectiveCwd) {
            try {
              this.checkpoints.reconcileWorkspaceAfterExternalRun(sessionId, turnId, effectiveCwd, preSnap)
            } catch {
              /* ignore reconciliation failure */
            }
          }
        }

        const winIdx = workingCandidates.findIndex(
          (c) => c.providerId === response.provider && c.model === response.model
        )
        if (winIdx > 0) {
          const [winner] = workingCandidates.splice(winIdx, 1)
          workingCandidates.unshift(winner)
        }

        lastModel = response.model
        lastProvider = response.provider
        const rawClean = sanitizeModelText(response.text)
        const cleanText =
          response.finishReason === 'length'
            ? `${rawClean}\n\n[ملاحظة: وصل الرد للحد الأقصى لطول الموديل — اكتب «كمّل» لتكمل الباقي.]`
            : rawClean
        finalText = cleanText

        const assistantEv = this.sessions.append(sessionId, {
          type: 'assistant/message',
          turnId,
          text: cleanText,
          reasoning: response.reasoning,
          toolCalls: response.toolCalls.length > 0 ? response.toolCalls : undefined,
          model: response.model,
          provider: response.provider,
          finishReason: response.finishReason,
          usage: response.usage
        })
        messages.push({
          role: 'assistant',
          content: cleanText,
          ...(response.reasoning ? { reasoning: response.reasoning } : {}),
          ...(response.toolCalls.length > 0 ? { toolCalls: response.toolCalls } : {})
        })
        msgSeqs.push(assistantEv.seq)

        if (response.toolCalls.length === 0) {
          // Drain late inbox messages before closing the turn (#34)
          const lateInbox = this.drainInbox(sessionId)
          if (lateInbox.length > 0 && step < this.maxSteps) {
            for (const text of lateInbox) {
              const inboxEv = this.sessions.append(sessionId, {
                type: 'user/message',
                id: randomUUID(),
                text,
                source: 'inbox'
              })
              messages.push({ role: 'user', content: text })
              msgSeqs.push(inboxEv.seq)
              for (const u of extractUrlsFromText(text)) allowedUrls.add(u)
              this.emit(sessionId, { type: 'inbox/claimed', text })
            }
            continue
          }
          this.lastWinnerBySession.set(sessionId, `${lastProvider}:${lastModel}`)
          const changes = this.checkpoints?.getSummary(sessionId, turnId)
          this.sessions.append(sessionId, {
            type: 'turn/completed',
            turnId,
            model: lastModel,
            provider: lastProvider,
            steps,
            durationMs: Date.now() - startedAt,
            ...(routingMeta ? { routing: routingMeta } : {}),
            ...(changes ? { changes } : {})
          })
          this.emit(sessionId, {
            type: 'turn/completed',
            turnId,
            model: lastModel,
            provider: lastProvider,
            steps,
            durationMs: Date.now() - startedAt,
            ...(routingMeta ? { routing: routingMeta } : {}),
            ...(changes ? { changes } : {})
          })
          return {
            turnId,
            text: finalText,
            model: lastModel,
            provider: lastProvider,
            steps,
            toolCallsCount,
            ...(routingMeta ? { routing: routingMeta } : {})
          }
        }

        let stuckInjected = false
        const pictures: string[] = []
        for (const call of response.toolCalls) {
          toolCallsCount += 1
          this.sessions.append(sessionId, {
            type: 'tool/call',
            turnId,
            callId: call.id,
            name: call.name,
            arguments: call.arguments
          })
          this.emit(sessionId, {
            type: 'tool/start',
            turnId,
            callId: call.id,
            name: call.name,
            argsPreview: call.arguments.slice(0, 240)
          })

          let parsedArgs: Record<string, unknown> = {}
          try {
            const p = JSON.parse(call.arguments || '{}')
            if (p && typeof p === 'object' && !Array.isArray(p)) parsedArgs = p as Record<string, unknown>
          } catch {
            /* let ToolRegistry handle invalid JSON cleanly */
          }

          let permOutcome: 'allow' | 'deny' = 'allow'
          if (permMode !== 'auto') {
            permOutcome = await this.permissions.checkAndAwait({
              mode: permMode,
              sessionId,
              turnId,
              callId: call.id,
              toolName: call.name,
              parsedArgs,
              allowedUrls,
              signal: controller.signal,
              onRequest: (ev) => this.emit(sessionId, ev),
              onResolved: (ev) => this.emit(sessionId, ev)
            })
          }

          let checkpointTarget: string | undefined
          const rawTargetPath =
            typeof parsedArgs.path === 'string' && parsedArgs.path.trim()
              ? parsedArgs.path.trim()
              : typeof parsedArgs.outputPath === 'string' && parsedArgs.outputPath.trim()
                ? parsedArgs.outputPath.trim()
                : undefined
          if (
            permOutcome !== 'deny' &&
            this.checkpoints &&
            CHECKPOINTED_TOOLS.has(call.name) &&
            rawTargetPath
          ) {
            try {
              checkpointTarget = resolveSafePath(rawTargetPath, effectiveCwd)
              this.checkpoints.captureBeforeWrite(sessionId, turnId, checkpointTarget, effectiveCwd)
            } catch {
              checkpointTarget = undefined
            }
          }

          const signature = `${call.name}\n${call.arguments}`
          const timesRun = sameCalls.get(signature) ?? 0
          sameCalls.set(signature, timesRun + 1)
          const repeated = timesRun >= MAX_IDENTICAL_CALLS
          if (repeated) refusedRepeats += 1

          const result: ToolExecutionResult = repeated
            ? {
                content: `Error: you already ran "${call.name}" with exactly these arguments ${MAX_IDENTICAL_CALLS} times. Use the result you have, do something else, or finish and say what is missing.`,
                isError: true,
                errorCode: 'REPEATED_CALL' as const,
                durationMs: 0
              }
            : permOutcome === 'deny'
              ? {
                  content: `Error: permission denied by user for tool "${call.name}". Respect this decision and ask how the user would like to proceed.`,
                  isError: true,
                  errorCode: 'PERMISSION_DENIED' as const,
                  durationMs: 0
                }
              : await this.tools.execute(call.name, call.arguments, {
                  signal: controller.signal,
                  sessionId,
                  callId: call.id,
                  cwd: effectiveCwd,
                  spillDir,
                  extraTools: opts.extraTools
                })

          // Anything that may have changed the workspace makes re-reading it legitimate again.
          if (!result.isError && (CHECKPOINTED_TOOLS.has(call.name) || call.name === 'shell_exec')) sameCalls.clear()

          if (!result.isError && checkpointTarget && this.checkpoints) {
            try {
              this.checkpoints.recordAfterWrite(sessionId, turnId, checkpointTarget)
            } catch {
              /* ignore checkpoint error */
            }
          }

          const toolResultEv = this.sessions.append(sessionId, {
            type: 'tool/result',
            turnId,
            callId: call.id,
            name: call.name,
            content: result.content,
            isError: result.isError,
            errorCode: result.errorCode,
            spilledPath: result.spilledPath,
            sha256: result.sha256,
            durationMs: result.durationMs
          })
          if (call.name === 'web_search' && !result.isError) {
            for (const u of extractUrlsFromText(result.content)) allowedUrls.add(u)
          }
          this.emit(sessionId, {
            type: 'tool/end',
            turnId,
            callId: call.id,
            name: call.name,
            isError: result.isError,
            errorCode: result.errorCode,
            durationMs: result.durationMs,
            outputPreview: result.content.slice(0, 320),
            spilledPath: result.spilledPath
          })

          messages.push({ role: 'tool', toolCallId: call.id, name: call.name, content: result.content })
          msgSeqs.push(toolResultEv.seq)
          if (result.image) pictures.push(result.image)

          if (result.isError) {
            const sig = errorSignature(call.name, result.content)
            repeatCount = sig === lastSig ? repeatCount + 1 : 1
            lastSig = sig
            if (repeatCount >= 3) stuckInjected = true
          } else {
            lastSig = ''
            repeatCount = 0
          }
        }

        // Tool answers carry text only, so a picture follows them as a message of its own.
        if (pictures.length > 0) {
          keepLatestPictures(messages, MAX_PICTURES_IN_CONTEXT - 1)
          messages.push({
            role: 'user',
            content: TOOL_PICTURE_NOTE,
            attachments: [{ name: 'tool-picture', mimeType: 'image/*', kind: 'image', data: pictures[pictures.length - 1] }]
          })
          msgSeqs.push(null)
        }

        if (refusedRepeats >= MAX_IDENTICAL_CALLS) {
          finalText = '⏸ وقّفت هالدور: الموديل ضل يعيد نفس الأمر بلا تقدّم. جرّب موديل أقوى أو عدّل الطلب.'
          break
        }

        if (stuckInjected) {
          messages.push({
            role: 'user',
            content: `[SYSTEM] The same tool failure repeated ${repeatCount} times. Change your approach or report honestly what failed.`
          })
        }
      }

      const limitText =
        finalText.trim() ||
        `⏸ وصلت إلى الحد الأقصى للخطوات (${this.maxSteps} خطوة) قبل إنهاء المهمة بالكامل. اضغط على «كمل من وين وقفت» للمتابعة من آخر نقطة محفوظة في الجلسة.`
      this.sessions.append(sessionId, {
        type: 'assistant/message',
        turnId,
        text: limitText,
        model: lastModel,
        provider: lastProvider,
        finishReason: 'max_steps'
      })
      const durationMs = Date.now() - startedAt
      const changes = this.checkpoints?.getSummary(sessionId, turnId)
      this.sessions.append(sessionId, {
        type: 'turn/completed',
        turnId,
        model: lastModel,
        provider: lastProvider,
        steps: this.maxSteps,
        durationMs,
        reachedMaxSteps: true,
        ...(routingMeta ? { routing: routingMeta } : {}),
        ...(changes ? { changes } : {})
      })
      this.emit(sessionId, {
        type: 'turn/completed',
        turnId,
        model: lastModel,
        provider: lastProvider,
        steps: this.maxSteps,
        durationMs,
        reachedMaxSteps: true,
        ...(routingMeta ? { routing: routingMeta } : {}),
        ...(changes ? { changes } : {})
      })
      return {
        turnId,
        text: limitText,
        model: lastModel,
        provider: lastProvider,
        steps: this.maxSteps,
        toolCallsCount,
        ...(routingMeta ? { routing: routingMeta } : {})
      }
    } catch (err) {
      const classified = classifyError(err)
      if (classified.code === 'ABORTED') {
        this.sessions.append(sessionId, { type: 'turn/aborted', turnId })
        this.emit(sessionId, { type: 'turn/aborted', turnId })
      } else {
        this.sessions.append(sessionId, {
          type: 'turn/failed',
          turnId,
          code: classified.code,
          message: classified.message.slice(0, 400)
        })
        this.emit(sessionId, {
          type: 'turn/failed',
          turnId,
          code: classified.code,
          message: classified.message.slice(0, 400)
        })
      }
      throw classified
    } finally {
      this.activeControllers.delete(sessionId)
    }
  }
}
