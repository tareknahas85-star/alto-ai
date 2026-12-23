import { createHash, randomUUID } from 'node:crypto'
import fs from 'node:fs'
import path from 'node:path'
import { quarantineCorruptFile, writeJsonAtomic } from './atomic-write'
import type { ProviderCandidate, ProviderRouter } from './providers'
import type { ToolRegistry } from './tools'

export type MemoryScope = 'global' | 'project'
export type MemorySource = 'manual' | 'auto'

export interface MemoryEntry {
  id: string
  scope: MemoryScope
  source?: MemorySource
  projectKey?: string
  projectPath?: string
  content: string
  tags?: string[]
  createdAt: number
  updatedAt: number
}

export const SECRET_LEAK_RE =
  /\b(sk-[a-zA-Z0-9_-]{16,}|AIza[a-zA-Z0-9_-]{20,}|AQ\.[a-zA-Z0-9_-]{20,}|gh[ops]_[a-zA-Z0-9]{16,}|github_pat_[a-zA-Z0-9_]{20,}|nvapi-[a-zA-Z0-9_-]{20,}|AKIA[0-9A-Z]{16}|xox[baprs]-[a-zA-Z0-9-]{10,}|GOCSPX-[a-zA-Z0-9_-]{12,}|Bearer\s+[a-zA-Z0-9._-]{20,})\b/i

function normalizeForDedupe(text: string): string {
  return text.toLowerCase().replace(/\s+/g, ' ').replace(/[.,;:!?؟،]+$/g, '').trim()
}

export interface MemoryContextView {
  global: MemoryEntry[]
  project: MemoryEntry[]
  projectKey?: string
}

export function normalizeProjectPath(cwd: string): string {
  return path.resolve(cwd).replace(/\\/g, '/').replace(/\/+$/, '').toLowerCase()
}

export function projectKeyOf(cwd: string): string {
  const normalized = normalizeProjectPath(cwd)
  return `proj_${createHash('sha256').update(normalized).digest('hex').slice(0, 16)}`
}

export class MemoryStore {
  readonly filePath: string
  readonly settingsPath: string
  private entries: MemoryEntry[] = []
  private autoLearnEnabled: boolean = false

  constructor(filePath: string) {
    this.filePath = filePath
    this.settingsPath = path.join(path.dirname(filePath), 'memory-settings.json')
    this.load()
    this.loadSettings()
  }

  private loadSettings(): void {
    try {
      if (!fs.existsSync(this.settingsPath)) {
        this.autoLearnEnabled = false
        return
      }
      const raw = JSON.parse(fs.readFileSync(this.settingsPath, 'utf8')) as { autoLearnEnabled?: unknown }
      this.autoLearnEnabled = typeof raw.autoLearnEnabled === 'boolean' ? raw.autoLearnEnabled : false
    } catch {
      quarantineCorruptFile(this.settingsPath)
      this.autoLearnEnabled = false
    }
  }

  getAutoLearnEnabled(): boolean {
    return this.autoLearnEnabled
  }

  setAutoLearnEnabled(enabled: boolean): boolean {
    this.autoLearnEnabled = Boolean(enabled)
    writeJsonAtomic(this.settingsPath, { autoLearnEnabled: this.autoLearnEnabled })
    return this.autoLearnEnabled
  }

  private load(): void {
    try {
      if (!fs.existsSync(this.filePath)) {
        this.entries = []
        return
      }
      const raw = JSON.parse(fs.readFileSync(this.filePath, 'utf8')) as unknown
      if (Array.isArray(raw)) {
        this.entries = raw.filter(
          (e): e is MemoryEntry =>
            Boolean(e) &&
            typeof e === 'object' &&
            typeof (e as MemoryEntry).id === 'string' &&
            ((e as MemoryEntry).scope === 'global' || (e as MemoryEntry).scope === 'project') &&
            typeof (e as MemoryEntry).content === 'string'
        )
      } else {
        this.entries = []
      }
    } catch {
      quarantineCorruptFile(this.filePath)
      this.entries = []
    }
  }

  private persist(): void {
    writeJsonAtomic(this.filePath, this.entries)
  }

  listAll(): MemoryEntry[] {
    return [...this.entries].sort((a, b) => b.updatedAt - a.updatedAt)
  }

  listForContext(cwd?: string): MemoryContextView {
    const global = this.entries
      .filter((e) => e.scope === 'global')
      .sort((a, b) => b.updatedAt - a.updatedAt)
    if (!cwd || !cwd.trim()) {
      return { global, project: [] }
    }
    const key = projectKeyOf(cwd)
    const project = this.entries
      .filter((e) => e.scope === 'project' && e.projectKey === key)
      .sort((a, b) => b.updatedAt - a.updatedAt)
    return { global, project, projectKey: key }
  }

  add(input: {
    scope: MemoryScope
    cwd?: string
    content: string
    tags?: string[]
    source?: MemorySource
  }): MemoryEntry {
    const trimmed = input.content.trim().slice(0, 1500)
    if (!trimmed) {
      throw new Error('Memory content cannot be empty.')
    }
    if (SECRET_LEAK_RE.test(trimmed)) {
      throw new Error('Refused to save memory containing a potential credential or secret.')
    }
    const scope: MemoryScope = input.scope === 'project' ? 'project' : 'global'
    let projectKey: string | undefined
    let projectPath: string | undefined
    if (scope === 'project') {
      if (!input.cwd || !input.cwd.trim()) {
        throw new Error('Project folder (cwd) is required for project-scoped memory.')
      }
      projectPath = path.resolve(input.cwd.trim())
      projectKey = projectKeyOf(projectPath)
    }

    // Smart deduplication within the same scope + projectKey
    const normNew = normalizeForDedupe(trimmed)
    const dup = this.entries.find(
      (e) =>
        e.scope === scope &&
        (scope === 'global' || e.projectKey === projectKey) &&
        normalizeForDedupe(e.content) === normNew
    )
    if (dup) {
      dup.updatedAt = Date.now()
      this.persist()
      return dup
    }

    const tags = Array.isArray(input.tags)
      ? input.tags
          .filter((t): t is string => typeof t === 'string' && t.trim().length > 0)
          .map((t) => t.trim().slice(0, 32))
          .slice(0, 8)
      : undefined
    const now = Date.now()
    const entry: MemoryEntry = {
      id: `mem_${randomUUID().slice(0, 12)}`,
      scope,
      source: input.source ?? 'manual',
      ...(projectKey ? { projectKey, projectPath } : {}),
      content: trimmed,
      ...(tags && tags.length > 0 ? { tags } : {}),
      createdAt: now,
      updatedAt: now
    }
    this.entries.push(entry)
    this.persist()
    return entry
  }

  update(id: string, patch: { content?: string; tags?: string[] }): MemoryEntry | null {
    const idx = this.entries.findIndex((e) => e.id === id)
    if (idx < 0) return null
    const existing = this.entries[idx]
    const nextContent =
      typeof patch.content === 'string' ? patch.content.trim().slice(0, 1500) : existing.content
    if (!nextContent) throw new Error('Memory content cannot be empty.')
    const nextTags =
      patch.tags !== undefined
        ? patch.tags
            .filter((t): t is string => typeof t === 'string' && t.trim().length > 0)
            .map((t) => t.trim().slice(0, 32))
            .slice(0, 8)
        : existing.tags
    const updated: MemoryEntry = {
      ...existing,
      content: nextContent,
      ...(nextTags && nextTags.length > 0 ? { tags: nextTags } : { tags: undefined }),
      updatedAt: Date.now()
    }
    this.entries[idx] = updated
    this.persist()
    return updated
  }

  delete(id: string, opts?: { cwd?: string }): boolean {
    const idx = this.entries.findIndex((e) => e.id === id)
    if (idx < 0) return false
    const target = this.entries[idx]
    if (opts?.cwd && target.scope === 'project') {
      const callerKey = projectKeyOf(opts.cwd)
      if (target.projectKey !== callerKey) {
        throw new Error(`Refused to delete memory [${id}] belonging to a different project.`)
      }
    }
    this.entries.splice(idx, 1)
    this.persist()
    return true
  }

  buildPromptBlock(cwd?: string): string {
    const { global, project } = this.listForContext(cwd)
    if (global.length === 0 && project.length === 0) return ''

    const sections: string[] = []
    let budget = 4000

    if (global.length > 0) {
      const lines: string[] = ['[GLOBAL MEMORY — User preferences & rules]']
      for (const entry of global.slice(0, 15)) {
        const line = `- ${entry.content.replace(/\s+/g, ' ').trim()}`
        if (budget - line.length < 0) break
        budget -= line.length
        lines.push(line)
      }
      if (lines.length > 1) sections.push(lines.join('\n'))
    }

    if (project.length > 0 && cwd && cwd.trim()) {
      const resolved = path.resolve(cwd.trim())
      const baseName = path.basename(resolved) || resolved
      const lines: string[] = [
        `[PROJECT MEMORY — STRICTLY scoped to "${baseName}" (${resolved}). Never mix with other projects]`
      ]
      for (const entry of project.slice(0, 20)) {
        const line = `- ${entry.content.replace(/\s+/g, ' ').trim()}`
        if (budget - line.length < 0) break
        budget -= line.length
        lines.push(line)
      }
      if (lines.length > 1) sections.push(lines.join('\n'))
    }

    return sections.join('\n\n')
  }
}

export interface ParsedAutoMemory {
  scope: MemoryScope
  content: string
}

export function parseAutoLearnedMemories(rawText: string): ParsedAutoMemory[] {
  const cleaned = rawText
    .trim()
    .replace(/^```(?:json)?\s*/i, '')
    .replace(/\s*```\s*$/, '')
    .trim()
  if (!cleaned) return []
  let jsonStr = cleaned
  const firstArr = cleaned.indexOf('[')
  const lastArr = cleaned.lastIndexOf(']')
  if (firstArr >= 0 && lastArr > firstArr) {
    jsonStr = cleaned.slice(firstArr, lastArr + 1)
  }
  try {
    const parsed = JSON.parse(jsonStr) as unknown
    const list = Array.isArray(parsed)
      ? parsed
      : parsed && typeof parsed === 'object' && Array.isArray((parsed as { memories?: unknown }).memories)
        ? (parsed as { memories: unknown[] }).memories
        : []
    const out: ParsedAutoMemory[] = []
    for (const item of list) {
      if (!item || typeof item !== 'object') continue
      const rec = item as { scope?: unknown; content?: unknown }
      const content = typeof rec.content === 'string' ? rec.content.trim() : ''
      if (content.length < 8 || content.length > 260) continue
      if (SECRET_LEAK_RE.test(content)) continue
      const scope: MemoryScope = rec.scope === 'project' ? 'project' : 'global'
      out.push({ scope, content })
      if (out.length >= 2) break
    }
    return out
  } catch {
    return []
  }
}

export async function extractAndSaveAutoMemories(opts: {
  store: MemoryStore
  router: ProviderRouter
  candidates: ProviderCandidate[]
  userText: string
  assistantText: string
  cwd?: string
  hasProjectWorkspace: boolean
}): Promise<MemoryEntry[]> {
  if (!opts.store.getAutoLearnEnabled()) return []
  const apiCandidates = opts.candidates.filter((c) => !c.providerId.startsWith('__cli_'))
  if (apiCandidates.length === 0) return []
  const userTrim = opts.userText.trim()
  if (userTrim.length < 18) return []

  const existing = opts.store.listForContext(opts.hasProjectWorkspace ? opts.cwd : undefined)
  const existingLines = [
    ...existing.global.slice(0, 10).map((e) => `[global] ${e.content}`),
    ...existing.project.slice(0, 10).map((e) => `[project] ${e.content}`)
  ].join('\n')

  try {
    const res = await opts.router.complete(apiCandidates.slice(0, 2), {
      messages: [
        {
          role: 'system',
          content:
            `You extract 0 to 2 durable facts worth remembering from a conversation turn for an AI assistant.\n` +
            `- Return ONLY a JSON array: [{"scope":"global"|"project","content":"concise single sentence in same language as user"}]\n` +
            `- Return [] if there is NO durable user preference, rule, workflow habit, or project convention.\n` +
            `- Use "global" for lasting user preferences (language, tone, coding style, formatting).\n` +
            `- Use "project" ONLY if hasProject=${opts.hasProjectWorkspace} AND the fact belongs strictly to this repository/project.\n` +
            `- NEVER save one-off task requests, temporary values, passwords, API keys, tokens, or duplicates of existing memories.\n` +
            (existingLines ? `Existing memories:\n${existingLines}` : '')
        },
        {
          role: 'user',
          content: `USER:\n${userTrim.slice(0, 800)}\n\nASSISTANT:\n${opts.assistantText.trim().slice(0, 500)}`
        }
      ],
      temperature: 0.1,
      maxTokens: 512
    })
    const items = parseAutoLearnedMemories(res.text)
    const saved: MemoryEntry[] = []
    for (const item of items) {
      if (item.scope === 'project' && (!opts.hasProjectWorkspace || !opts.cwd)) continue
      try {
        saved.push(
          opts.store.add({
            scope: item.scope,
            cwd: item.scope === 'project' ? opts.cwd : undefined,
            content: item.content,
            source: 'auto'
          })
        )
      } catch {
        /* skip duplicate or secret */
      }
    }
    return saved
  } catch {
    return []
  }
}

export function registerMemoryTools(registry: ToolRegistry, store: MemoryStore): void {
  if (!registry.get('memory_save')) {
    registry.register({
      name: 'memory_save',
      description:
        'Save a concise persistent memory entry. Use scope="global" for general user preferences/style across the whole app, or scope="project" for facts strictly belonging to the current workspace project.',
      category: 'core',
      parameters: {
        type: 'object',
        properties: {
          scope: {
            type: 'string',
            enum: ['global', 'project'],
            description: 'Memory scope: "global" (user-wide) or "project" (strictly current cwd).'
          },
          content: {
            type: 'string',
            description: 'Concise memory text to remember (max 1500 chars).'
          },
          tags: {
            type: 'array',
            items: { type: 'string' },
            description: 'Optional short tags.'
          }
        },
        required: ['scope', 'content'],
        additionalProperties: false
      },
      timeoutMs: 10_000,
      execute: async (args, ctx) => {
        const scope: MemoryScope = args.scope === 'project' ? 'project' : 'global'
        const content = String(args.content ?? '')
        const tags = Array.isArray(args.tags) ? args.tags.map((t) => String(t)) : undefined
        const entry = store.add({ scope, cwd: ctx.cwd, content, tags })
        return `Saved ${entry.scope} memory [${entry.id}]: ${entry.content}`
      }
    })
  }

  if (!registry.get('memory_list')) {
    registry.register({
      name: 'memory_list',
      description:
        'List saved persistent memories visible to the current workspace (global + strictly current project only).',
      category: 'core',
      parameters: {
        type: 'object',
        properties: {
          scope: {
            type: 'string',
            enum: ['global', 'project', 'all'],
            description: 'Filter scope (default "all").'
          }
        },
        additionalProperties: false
      },
      timeoutMs: 10_000,
      execute: async (args, ctx) => {
        const filter = typeof args.scope === 'string' ? args.scope : 'all'
        const view = store.listForContext(ctx.cwd)
        const lines: string[] = []
        if (filter === 'all' || filter === 'global') {
          lines.push(`Global (${view.global.length}):`)
          for (const e of view.global) lines.push(`- [${e.id}] ${e.content}`)
        }
        if (filter === 'all' || filter === 'project') {
          lines.push(`Project (${view.project.length}):`)
          for (const e of view.project) lines.push(`- [${e.id}] ${e.content}`)
        }
        return lines.join('\n')
      }
    })
  }

  if (!registry.get('memory_delete')) {
    registry.register({
      name: 'memory_delete',
      description: 'Delete a saved persistent memory entry by its ID.',
      category: 'core',
      parameters: {
        type: 'object',
        properties: {
          id: { type: 'string', description: 'Memory entry ID (e.g. mem_...)' }
        },
        required: ['id'],
        additionalProperties: false
      },
      timeoutMs: 10_000,
      execute: async (args, ctx) => {
        const id = String(args.id ?? '').trim()
        const ok = store.delete(id, { cwd: ctx.cwd })
        return ok ? `Deleted memory [${id}].` : `Memory [${id}] not found.`
      }
    })
  }
}
