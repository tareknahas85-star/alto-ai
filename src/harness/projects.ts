import { randomUUID } from 'node:crypto'
import fs from 'node:fs'
import path from 'node:path'
import { projectKeyOf } from './memory'

export interface ProjectRecord {
  id: string
  name: string
  path: string
  projectKey: string
  createdAt: number
  lastOpenedAt: number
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

export class ProjectStore {
  readonly filePath: string
  private projects: ProjectRecord[] = []

  constructor(filePath: string) {
    this.filePath = filePath
    this.load()
  }

  private load(): void {
    try {
      if (!fs.existsSync(this.filePath)) {
        this.projects = []
        return
      }
      const raw = JSON.parse(fs.readFileSync(this.filePath, 'utf8')) as unknown
      if (Array.isArray(raw)) {
        this.projects = raw.filter(
          (p): p is ProjectRecord =>
            Boolean(p) &&
            typeof p === 'object' &&
            typeof (p as ProjectRecord).id === 'string' &&
            typeof (p as ProjectRecord).path === 'string'
        )
      } else {
        this.projects = []
      }
    } catch {
      this.projects = []
    }
  }

  private persist(): void {
    writeJsonAtomic(this.filePath, this.projects)
  }

  list(): ProjectRecord[] {
    return [...this.projects].sort((a, b) => b.lastOpenedAt - a.lastOpenedAt)
  }

  addOrTouch(folderPath: string, customName?: string): ProjectRecord {
    const trimmed = folderPath.trim()
    if (!trimmed) throw new Error('Project folder path is required.')
    const resolved = path.resolve(trimmed)
    const key = projectKeyOf(resolved)
    const now = Date.now()
    const existing = this.projects.find((p) => p.projectKey === key)
    if (existing) {
      existing.lastOpenedAt = now
      existing.path = resolved
      if (customName && customName.trim()) {
        existing.name = customName.trim().slice(0, 60)
      }
      this.persist()
      return existing
    }
    const baseName = customName?.trim() || path.basename(resolved) || resolved
    const record: ProjectRecord = {
      id: `prj_${randomUUID().slice(0, 10)}`,
      name: baseName.slice(0, 60),
      path: resolved,
      projectKey: key,
      createdAt: now,
      lastOpenedAt: now
    }
    this.projects.push(record)
    this.persist()
    return record
  }

  remove(id: string): boolean {
    const before = this.projects.length
    this.projects = this.projects.filter((p) => p.id !== id)
    if (this.projects.length === before) return false
    this.persist()
    return true
  }
}
