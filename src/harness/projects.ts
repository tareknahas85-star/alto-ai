import { createHash, randomUUID } from 'node:crypto'
import fs from 'node:fs'
import path from 'node:path'
import { quarantineCorruptFile, writeJsonAtomic } from './atomic-write'
import { projectKeyOf } from './memory'

export function ensureProjectAltoDir(cwd: string): string {
  const altoDir = path.join(path.resolve(cwd), '.alto')
  fs.mkdirSync(altoDir, { recursive: true })
  const giPath = path.join(altoDir, '.gitignore')
  if (!fs.existsSync(giPath)) {
    fs.writeFileSync(giPath, '*\n!.gitignore\n', 'utf8')
  }
  return altoDir
}

export function hashFileContent(text: string): string {
  return createHash('sha256').update(text, 'utf8').digest('hex')
}

export interface TrustedRulesRecord {
  fileName: string
  sha256: string
  trustedAt: number
}

export interface ProjectRecord {
  id: string
  name: string
  path: string
  projectKey: string
  createdAt: number
  lastOpenedAt: number
}

export class ProjectStore {
  readonly filePath: string
  readonly trustedRulesPath: string
  private projects: ProjectRecord[] = []
  private trustedRules: Record<string, TrustedRulesRecord> = {}

  constructor(filePath: string) {
    this.filePath = filePath
    this.trustedRulesPath = path.join(path.dirname(filePath), 'trusted-rules.json')
    this.load()
    this.loadTrustedRules()
  }

  private loadTrustedRules(): void {
    try {
      if (!fs.existsSync(this.trustedRulesPath)) {
        this.trustedRules = {}
        return
      }
      const raw = JSON.parse(fs.readFileSync(this.trustedRulesPath, 'utf8')) as unknown
      if (raw && typeof raw === 'object' && !Array.isArray(raw)) {
        this.trustedRules = raw as Record<string, TrustedRulesRecord>
      } else {
        this.trustedRules = {}
      }
    } catch {
      quarantineCorruptFile(this.trustedRulesPath)
      this.trustedRules = {}
    }
  }

  private persistTrustedRules(): void {
    writeJsonAtomic(this.trustedRulesPath, this.trustedRules)
  }

  isRulesFileTrusted(cwd: string, fileName: string, sha256: string): boolean {
    const key = projectKeyOf(path.resolve(cwd))
    const entry = this.trustedRules[key]
    return Boolean(entry && entry.fileName === fileName && entry.sha256 === sha256)
  }

  trustRulesFile(cwd: string, fileName: string, sha256: string): void {
    const key = projectKeyOf(path.resolve(cwd))
    this.trustedRules[key] = { fileName, sha256, trustedAt: Date.now() }
    this.persistTrustedRules()
  }

  revokeRulesFile(cwd: string): void {
    const key = projectKeyOf(path.resolve(cwd))
    if (key in this.trustedRules) {
      delete this.trustedRules[key]
      this.persistTrustedRules()
    }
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
      quarantineCorruptFile(this.filePath)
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
