import { createHash, randomUUID } from 'node:crypto'
import fs from 'node:fs'
import path from 'node:path'
import type { ToolRegistry } from './tools'

export type MemoryScope = 'global' | 'project'

export interface MemoryEntry {
  id: string
  scope: MemoryScope
  projectKey?: string
  projectPath?: string
  content: string
  tags?: string[]
  createdAt: number
  updatedAt: number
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

function writeJsonAtomic(filePath: string, data: unknown): void {
  fs.mkdirSync(path.dirname(filePath), { recursive: true })
  const tmp = `${filePath}.${process.pid}.${randomUUID()}.tmp`
  const fd = fs.openSync(tmp, 'w', 0o600)
  try {
    fs.writeSync(fd, JSON.stringify(data, null, 2), 0, 'utf8')
    fs.fsyncSync(fd)
  } finally {
    fs.closeSync(fd)
  }
  try {
    fs.renameSync(tmp, filePath)
  } catch (err) {
    fs.rmSync(tmp, { force: true })
    throw err
  }
}

export class MemoryStore {
  readonly filePath: string
  private entries: MemoryEntry[] = []

  constructor(filePath: string) {
    this.filePath = filePath
    this.load()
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

  add(input: { scope: MemoryScope; cwd?: string; content: string; tags?: string[] }): MemoryEntry {
    const trimmed = input.content.trim().slice(0, 1500)
    if (!trimmed) {
      throw new Error('Memory content cannot be empty.')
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

  delete(id: string): boolean {
    const before = this.entries.length
    this.entries = this.entries.filter((e) => e.id !== id)
    if (this.entries.length === before) return false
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
      execute: async (args) => {
        const id = String(args.id ?? '').trim()
        const ok = store.delete(id)
        return ok ? `Deleted memory [${id}].` : `Memory [${id}] not found.`
      }
    })
  }
}
