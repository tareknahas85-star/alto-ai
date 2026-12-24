import { createHash, randomUUID } from 'node:crypto'
import fs from 'node:fs'
import path from 'node:path'
import { writeJsonAtomic } from './atomic-write'
import type { LoopAttachment } from './compaction'

const INLINE_ATTACHMENT_EXTERNALIZE_THRESHOLD = 8 * 1024

export interface SessionUsage {
  promptTokens: number
  completionTokens: number
}

export interface SessionToolCallRef {
  id: string
  name: string
  arguments: string
  extraContent?: Record<string, unknown>
}

export type SessionEventPayload =
  | { type: 'session/created'; title?: string; cwd?: string }
  | { type: 'user/message'; id: string; text: string; source?: 'user' | 'inbox'; attachments?: LoopAttachment[] }
  | { type: 'turn/started'; turnId: string }
  | {
      type: 'assistant/message'
      turnId: string
      text: string
      reasoning?: string
      toolCalls?: SessionToolCallRef[]
      model: string
      provider: string
      finishReason?: string
      usage?: SessionUsage
    }
  | { type: 'tool/call'; turnId: string; callId: string; name: string; arguments: string }
  | {
      type: 'tool/result'
      turnId: string
      callId: string
      name: string
      content: string
      isError: boolean
      errorCode?: string
      spilledPath?: string
      sha256?: string
      durationMs: number
    }
  | { type: 'compaction/checkpoint'; summary: string; replacedUpToSeq: number; keptFromSeq: number }
  | {
      type: 'turn/completed'
      turnId: string
      model: string
      provider: string
      steps: number
      durationMs: number
      reachedMaxSteps?: boolean
      routing?: {
        mode: string
        intent: string
        intentLabel: string
        reason: string
        plannerModel?: string
        effort?: string
      }
      changes?: {
        fileCount: number
        addedLines: number
        removedLines: number
      }
    }
  | { type: 'turn/failed'; turnId: string; code: string; message: string }
  | { type: 'turn/aborted'; turnId: string }

export type SessionEvent = SessionEventPayload & {
  seq: number
  ts: number
}

export interface SessionMeta {
  id: string
  title: string
  createdAt: number
  updatedAt: number
  cwd?: string
  eventCount: number
}

export function cleanTitleFromUserText(text: string): string {
  return text
    .replace(/\[Saved attachment on disk:[^\]]*\]/gi, '')
    .replace(/\s+/g, ' ')
    .trim()
    .slice(0, 60)
}

function writeMetaAtomic(filePath: string, meta: SessionMeta): void {
  writeJsonAtomic(filePath, meta)
}

export class SessionStore {
  readonly sessionsRoot: string

  constructor(sessionsRoot: string) {
    this.sessionsRoot = sessionsRoot
    fs.mkdirSync(sessionsRoot, { recursive: true })
  }

  private sessionDir(sessionId: string): string {
    return path.join(this.sessionsRoot, sessionId)
  }

  private eventsFile(sessionId: string): string {
    return path.join(this.sessionDir(sessionId), 'events.jsonl')
  }

  private metaFile(sessionId: string): string {
    return path.join(this.sessionDir(sessionId), 'meta.json')
  }

  spillDir(sessionId: string): string {
    this.assertValidId(sessionId)
    return path.join(this.sessionDir(sessionId), 'spills')
  }

  workspaceDir(sessionId: string): string {
    this.assertValidId(sessionId)
    const dir = path.join(this.sessionDir(sessionId), 'workspace')
    fs.mkdirSync(dir, { recursive: true })
    return dir
  }

  private assertValidId(sessionId: string): void {
    if (!/^[a-zA-Z0-9._-]+$/.test(sessionId)) {
      throw new Error(`Invalid sessionId: ${sessionId}`)
    }
  }

  createSession(opts: { id?: string; title?: string; cwd?: string } = {}): SessionMeta {
    const id = opts.id ?? randomUUID()
    this.assertValidId(id)
    const dir = this.sessionDir(id)
    fs.mkdirSync(dir, { recursive: true })

    const now = Date.now()
    const meta: SessionMeta = {
      id,
      title: opts.title?.trim() || 'محادثة جديدة',
      createdAt: now,
      updatedAt: now,
      cwd: opts.cwd,
      eventCount: 0
    }
    writeMetaAtomic(this.metaFile(id), meta)
    this.append(id, { type: 'session/created', title: meta.title, cwd: opts.cwd })
    return this.getSession(id) as SessionMeta
  }

  getSession(sessionId: string): SessionMeta | null {
    this.assertValidId(sessionId)
    const metaPath = this.metaFile(sessionId)
    if (!fs.existsSync(metaPath)) return null
    try {
      return JSON.parse(fs.readFileSync(metaPath, 'utf8')) as SessionMeta
    } catch {
      return null
    }
  }

  updateSessionMeta(sessionId: string, patch: { title?: string; cwd?: string | null }): SessionMeta | null {
    const existing = this.getSession(sessionId)
    if (!existing) return null
    const next: SessionMeta = {
      ...existing,
      ...(typeof patch.title === 'string' && patch.title.trim() ? { title: patch.title.trim().slice(0, 80) } : {}),
      ...(patch.cwd !== undefined ? { cwd: patch.cwd ?? undefined } : {}),
      updatedAt: Date.now()
    }
    writeMetaAtomic(this.metaFile(sessionId), next)
    return next
  }

  forkSession(sessionId: string, upToSeq?: number): SessionMeta | null {
    this.assertValidId(sessionId)
    const source = this.getSession(sessionId)
    if (!source) return null
    const { events } = this.readEvents(sessionId)
    const toCopy = events.filter(
      (ev) => ev.type !== 'session/created' && (upToSeq === undefined || ev.seq <= upToSeq)
    )
    const baseTitle = source.title.replace(/\s*\(فرع\)$/, '').trim().slice(0, 72) || 'محادثة'
    const forked = this.createSession({ title: `${baseTitle} (فرع)`, cwd: source.cwd })
    const newDir = this.sessionDir(forked.id)
    const newEventsPath = this.eventsFile(forked.id)
    const newAttDir = path.join(newDir, 'attachments')

    let nextSeq = 1
    let lastTs = forked.updatedAt
    const lines: string[] = []
    for (const ev of toCopy) {
      nextSeq += 1
      let persisted: Record<string, unknown> = { ...ev, seq: nextSeq }
      if (ev.type === 'user/message' && ev.attachments?.length) {
        const externalized = ev.attachments.map((att) => {
          if (att.data.length <= INLINE_ATTACHMENT_EXTERNALIZE_THRESHOLD) return att
          fs.mkdirSync(newAttDir, { recursive: true })
          const hash = createHash('sha256').update(att.data).digest('hex').slice(0, 24)
          const refFile = path.join(newAttDir, `${hash}.att`)
          if (!fs.existsSync(refFile)) {
            fs.writeFileSync(refFile, att.data, 'utf8')
          }
          return { ...att, data: `__alto_att_ref__:${hash}` }
        })
        persisted = { ...persisted, attachments: externalized }
      }
      if (typeof ev.ts === 'number' && ev.ts > 0) lastTs = ev.ts
      lines.push(JSON.stringify(persisted))
    }

    if (lines.length > 0) {
      const fd = fs.openSync(newEventsPath, 'a', 0o600)
      try {
        fs.writeSync(fd, `${lines.join('\n')}\n`, null, 'utf8')
        fs.fsyncSync(fd)
      } finally {
        fs.closeSync(fd)
      }
    }

    const finalMeta: SessionMeta = {
      ...forked,
      eventCount: nextSeq,
      updatedAt: Math.max(forked.updatedAt, lastTs)
    }
    writeMetaAtomic(this.metaFile(forked.id), finalMeta)
    return finalMeta
  }

  /** Files made in the chat's own folder, which are deleted with it. Projects live elsewhere and are not touched. */
  listWorkspaceFiles(sessionId: string): string[] {
    this.assertValidId(sessionId)
    const root = path.join(this.sessionDir(sessionId), 'workspace')
    const files: string[] = []
    const walk = (dir: string): void => {
      for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
        if (entry.name === 'node_modules' || entry.name === '.git') continue
        const full = path.join(dir, entry.name)
        if (entry.isDirectory()) walk(full)
        else files.push(path.relative(root, full).replace(/\\/g, '/'))
      }
    }
    if (fs.existsSync(root)) walk(root)
    return files.sort()
  }

  deleteSession(sessionId: string): boolean {
    this.assertValidId(sessionId)
    const dir = this.sessionDir(sessionId)
    if (!fs.existsSync(dir)) return false
    fs.rmSync(dir, { recursive: true, force: true })
    return true
  }

  listSessions(): SessionMeta[] {
    if (!fs.existsSync(this.sessionsRoot)) return []
    const entries = fs.readdirSync(this.sessionsRoot, { withFileTypes: true })
    const out: SessionMeta[] = []
    for (const ent of entries) {
      if (!ent.isDirectory()) continue
      if (!/^[a-zA-Z0-9._-]+$/.test(ent.name)) continue
      const meta = this.getSession(ent.name)
      if (meta) out.push(meta)
    }
    return out.sort((a, b) => b.updatedAt - a.updatedAt)
  }

  private repairTail(eventsPath: string): void {
    if (!fs.existsSync(eventsPath)) return
    const stat = fs.statSync(eventsPath)
    if (stat.size === 0) return
    const fd = fs.openSync(eventsPath, 'r')
    const lastByte = Buffer.alloc(1)
    try {
      fs.readSync(fd, lastByte, 0, 1, stat.size - 1)
    } finally {
      fs.closeSync(fd)
    }
    // Fast path: already ends with newline (0x0a)
    if (lastByte[0] === 0x0a) return

    const buf = fs.readFileSync(eventsPath)
    const cut = buf.lastIndexOf(0x0a) + 1
    const tailText = buf.subarray(cut).toString('utf8').trim()
    if (!tailText) {
      fs.appendFileSync(eventsPath, '\n', 'utf8')
      return
    }
    try {
      JSON.parse(tailText)
      fs.appendFileSync(eventsPath, '\n', 'utf8')
    } catch {
      fs.copyFileSync(eventsPath, `${eventsPath}.bak`)
      fs.truncateSync(eventsPath, cut)
    }
  }

  append(sessionId: string, payload: SessionEventPayload): SessionEvent {
    this.assertValidId(sessionId)
    const dir = this.sessionDir(sessionId)
    if (!fs.existsSync(dir)) throw new Error(`Session not found: ${sessionId}`)

    const eventsPath = this.eventsFile(sessionId)
    this.repairTail(eventsPath)

    const existing = this.getSession(sessionId)
    const seq = existing ? existing.eventCount + 1 : 1
    let persistedPayload: SessionEventPayload = payload
    if (payload.type === 'user/message' && payload.attachments?.length) {
      const attDir = path.join(dir, 'attachments')
      const externalized = payload.attachments.map((att) => {
        if (att.data.length <= INLINE_ATTACHMENT_EXTERNALIZE_THRESHOLD) return att
        fs.mkdirSync(attDir, { recursive: true })
        const hash = createHash('sha256').update(att.data).digest('hex').slice(0, 24)
        const refFile = path.join(attDir, `${hash}.att`)
        if (!fs.existsSync(refFile)) {
          fs.writeFileSync(refFile, att.data, 'utf8')
        }
        return { ...att, data: `__alto_att_ref__:${hash}` }
      })
      persistedPayload = { ...payload, attachments: externalized }
    }
    const event = { ...persistedPayload, seq, ts: Date.now() } as SessionEvent

    const fd = fs.openSync(eventsPath, 'a', 0o600)
    try {
      fs.writeSync(fd, `${JSON.stringify(event)}\n`, null, 'utf8')
      fs.fsyncSync(fd)
    } finally {
      fs.closeSync(fd)
    }

    const nextTitle =
      payload.type === 'user/message' && existing && existing.title === 'محادثة جديدة'
        ? cleanTitleFromUserText(payload.text) || existing.title
        : existing?.title ?? 'محادثة جديدة'

    const nextMeta: SessionMeta = {
      id: sessionId,
      title: nextTitle,
      createdAt: existing?.createdAt ?? event.ts,
      updatedAt: event.ts,
      cwd: existing?.cwd,
      eventCount: seq
    }
    writeMetaAtomic(this.metaFile(sessionId), nextMeta)
    return event
  }

  readEvents(sessionId: string): { events: SessionEvent[]; recoveredTruncatedTail: boolean } {
    this.assertValidId(sessionId)
    const eventsPath = this.eventsFile(sessionId)
    if (!fs.existsSync(eventsPath)) return { events: [], recoveredTruncatedTail: false }

    const raw = fs.readFileSync(eventsPath, 'utf8')
    const lines = raw.split('\n').filter((l) => l.trim().length > 0)
    const events: SessionEvent[] = []
    let recoveredTruncatedTail = false

    const attDir = path.join(this.sessionDir(sessionId), 'attachments')
    for (let i = 0; i < lines.length; i++) {
      try {
        const ev = JSON.parse(lines[i]) as SessionEvent
        if (ev.type === 'user/message' && ev.attachments?.length) {
          ev.attachments = ev.attachments.map((att) => {
            if (!att.data.startsWith('__alto_att_ref__:')) return att
            const hash = att.data.slice('__alto_att_ref__:'.length)
            if (!/^[a-f0-9]{16,32}$/.test(hash)) return att
            const refFile = path.join(attDir, `${hash}.att`)
            try {
              if (fs.existsSync(refFile)) {
                return { ...att, data: fs.readFileSync(refFile, 'utf8') }
              }
            } catch {
              /* leave placeholder if unreadable */
            }
            return att
          })
        }
        events.push(ev)
      } catch {
        recoveredTruncatedTail = true
        if (i === lines.length - 1) break
        console.warn(`[session-store] skipping corrupt line ${i + 1} in ${sessionId}`)
      }
    }

    return { events, recoveredTruncatedTail }
  }

  /** Chats whose messages (either side) contain the query. */
  searchSessionIds(query: string): string[] {
    const q = query.trim().toLowerCase()
    if (!q) return []
    return this.listSessions()
      .filter((s) =>
        this.readEvents(s.id).events.some(
          (ev) => (ev.type === 'user/message' || ev.type === 'assistant/message') && ev.text?.toLowerCase().includes(q)
        )
      )
      .map((s) => s.id)
  }

  recoverInterruptedTurn(sessionId: string): SessionEvent[] {
    const { events } = this.readEvents(sessionId)
    const appended: SessionEvent[] = []
    const openCalls = new Map<string, { turnId: string; callId: string; name: string }>()
    let openTurnId: string | null = null

    for (const ev of events) {
      if (ev.type === 'turn/started') {
        openTurnId = ev.turnId
      } else if (ev.type === 'turn/completed' || ev.type === 'turn/failed' || ev.type === 'turn/aborted') {
        if (openTurnId === ev.turnId) openTurnId = null
      } else if (ev.type === 'tool/call') {
        openCalls.set(ev.callId, { turnId: ev.turnId, callId: ev.callId, name: ev.name })
      } else if (ev.type === 'assistant/message' && ev.toolCalls?.length) {
        for (const tc of ev.toolCalls) {
          if (!openCalls.has(tc.id)) openCalls.set(tc.id, { turnId: ev.turnId, callId: tc.id, name: tc.name })
        }
      } else if (ev.type === 'tool/result') {
        openCalls.delete(ev.callId)
      }
    }

    for (const call of openCalls.values()) {
      appended.push(
        this.append(sessionId, {
          type: 'tool/result',
          turnId: call.turnId,
          callId: call.callId,
          name: call.name,
          content: 'Error: previous run was interrupted before this tool finished.',
          isError: true,
          errorCode: 'INTERRUPTED',
          durationMs: 0
        })
      )
    }

    if (openTurnId) {
      appended.push(this.append(sessionId, { type: 'turn/aborted', turnId: openTurnId }))
    }

    return appended
  }
}
