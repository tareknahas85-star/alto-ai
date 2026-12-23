import { createHash } from 'node:crypto'
import fs from 'node:fs'
import path from 'node:path'
import { writeAtomicBuffer, writeJsonAtomic } from './atomic-write'

const MAX_SNAPSHOT_BYTES = 2 * 1024 * 1024
const MAX_DIFF_LINES = 400

function sha256Hex(buf: Buffer): string {
  return createHash('sha256').update(buf).digest('hex')
}

const BINARY_EXTENSIONS = new Set([
  '.exe', '.dll', '.so', '.dylib', '.bin', '.png', '.jpg', '.jpeg', '.gif', '.webp', '.ico',
  '.pdf', '.zip', '.gz', '.7z', '.rar', '.docx', '.xlsx', '.pptx', '.mp3', '.wav', '.ogg',
  '.m4a', '.mp4', '.mov', '.webm', '.woff', '.woff2', '.ttf', '.otf'
])

export function isBinaryFile(filePath: string, buf?: Buffer): boolean {
  const ext = path.extname(filePath).toLowerCase()
  if (BINARY_EXTENSIONS.has(ext)) return true
  if (buf) {
    const sampleLen = Math.min(buf.length, 8192)
    for (let i = 0; i < sampleLen; i++) {
      if (buf[i] === 0) return true
    }
  }
  return false
}

export interface FileCheckpointRecord {
  path: string
  relPath: string
  existed: boolean
  isBinary?: boolean
  beforeBase64?: string
  beforeBytesBase64?: string
  afterSha256?: string
  beforeContent: string
  addedLines: number
  removedLines: number
  diff: string
  reverted: boolean
}

export interface TurnCheckpointData {
  turnId: string
  cwd: string
  createdAt: number
  files: FileCheckpointRecord[]
}

export interface TurnChangesSummary {
  fileCount: number
  addedLines: number
  removedLines: number
}

export interface TurnDiffView {
  turnId: string
  totalAdded: number
  totalRemoved: number
  files: Array<{
    path: string
    relPath: string
    existed: boolean
    addedLines: number
    removedLines: number
    diff: string
    reverted: boolean
  }>
}

export function buildSimpleDiff(
  before: string,
  after: string
): { diff: string; addedLines: number; removedLines: number } {
  if (before === after) return { diff: '', addedLines: 0, removedLines: 0 }
  const a = before === '' ? [] : before.split(/\r?\n/)
  const b = after === '' ? [] : after.split(/\r?\n/)

  let prefix = 0
  while (prefix < a.length && prefix < b.length && a[prefix] === b[prefix]) prefix++
  let suffix = 0
  while (
    suffix < a.length - prefix &&
    suffix < b.length - prefix &&
    a[a.length - 1 - suffix] === b[b.length - 1 - suffix]
  ) {
    suffix++
  }

  const aMid = a.slice(prefix, a.length - suffix)
  const bMid = b.slice(prefix, b.length - suffix)
  const out: string[] = []
  let addedLines = 0
  let removedLines = 0

  const ctxStart = Math.max(0, prefix - 2)
  if (ctxStart > 0) out.push(`@@ -${ctxStart + 1} +${ctxStart + 1} @@`)
  for (let i = ctxStart; i < prefix && out.length < MAX_DIFF_LINES; i++) {
    out.push(`  ${a[i]}`)
  }

  // LCS inside bounded mid-slice for clean diffs; fallback to block remove/add if huge
  const useLcs = aMid.length * bMid.length <= 200_000
  if (useLcs) {
    const m = aMid.length
    const n = bMid.length
    const dp: Int32Array[] = Array.from({ length: m + 1 }, () => new Int32Array(n + 1))
    for (let i = m - 1; i >= 0; i--) {
      for (let j = n - 1; j >= 0; j--) {
        if (aMid[i] === bMid[j]) dp[i][j] = dp[i + 1][j + 1] + 1
        else dp[i][j] = dp[i + 1][j] >= dp[i][j + 1] ? dp[i + 1][j] : dp[i][j + 1]
      }
    }
    let i = 0
    let j = 0
    while ((i < m || j < n) && out.length < MAX_DIFF_LINES) {
      if (i < m && j < n && aMid[i] === bMid[j]) {
        out.push(`  ${aMid[i]}`)
        i++
        j++
      } else if (j < n && (i === m || dp[i][j + 1] >= dp[i + 1][j])) {
        out.push(`+ ${bMid[j]}`)
        addedLines++
        j++
      } else {
        out.push(`- ${aMid[i]}`)
        removedLines++
        i++
      }
    }
    if (i < m) removedLines += m - i
    if (j < n) addedLines += n - j
  } else {
    removedLines = aMid.length
    addedLines = bMid.length
    for (const line of aMid) {
      if (out.length >= MAX_DIFF_LINES) break
      out.push(`- ${line}`)
    }
    for (const line of bMid) {
      if (out.length >= MAX_DIFF_LINES) break
      out.push(`+ ${line}`)
    }
  }

  const ctxEnd = Math.min(a.length, a.length - suffix + 2)
  for (let i = a.length - suffix; i < ctxEnd && out.length < MAX_DIFF_LINES; i++) {
    out.push(`  ${a[i]}`)
  }
  if (out.length >= MAX_DIFF_LINES) out.push('... (diff truncated)')

  return { diff: out.join('\n'), addedLines, removedLines }
}

export class CheckpointManager {
  readonly sessionsRoot: string

  constructor(sessionsRoot: string) {
    this.sessionsRoot = sessionsRoot
  }

  private assertId(id: string): void {
    if (!/^[a-zA-Z0-9._-]+$/.test(id)) throw new Error(`Invalid id: ${id}`)
  }

  private filePath(sessionId: string, turnId: string): string {
    this.assertId(sessionId)
    this.assertId(turnId)
    return path.join(this.sessionsRoot, sessionId, 'checkpoints', `${turnId}.json`)
  }

  private load(sessionId: string, turnId: string): TurnCheckpointData | null {
    const fp = this.filePath(sessionId, turnId)
    if (!fs.existsSync(fp)) return null
    try {
      return JSON.parse(fs.readFileSync(fp, 'utf8')) as TurnCheckpointData
    } catch {
      return null
    }
  }

  captureBeforeWrite(sessionId: string, turnId: string, targetPath: string, cwd: string): void {
    const resolved = path.resolve(targetPath)
    const data: TurnCheckpointData = this.load(sessionId, turnId) ?? {
      turnId,
      cwd,
      createdAt: Date.now(),
      files: []
    }
    if (data.files.some((f) => path.resolve(f.path).toLowerCase() === resolved.toLowerCase())) {
      return
    }
    let existed = false
    let isBinary = isBinaryFile(resolved)
    let beforeBase64: string | undefined
    let beforeBytesBase64: string | undefined
    let beforeContent = ''
    try {
      if (fs.existsSync(resolved)) {
        const stat = fs.statSync(resolved)
        if (stat.isFile() && stat.size <= MAX_SNAPSHOT_BYTES) {
          existed = true
          const buf = fs.readFileSync(resolved)
          beforeBytesBase64 = buf.toString('base64')
          isBinary = isBinaryFile(resolved, buf)
          if (isBinary) {
            beforeBase64 = beforeBytesBase64
          } else {
            beforeContent = buf.toString('utf8')
          }
        } else {
          return
        }
      }
    } catch {
      return
    }
    const relPath = path.relative(cwd, resolved).replace(/\\/g, '/') || path.basename(resolved)
    data.files.push({
      path: resolved,
      relPath,
      existed,
      ...(isBinary ? { isBinary: true } : {}),
      ...(beforeBase64 !== undefined ? { beforeBase64 } : {}),
      ...(beforeBytesBase64 !== undefined ? { beforeBytesBase64 } : {}),
      beforeContent,
      addedLines: 0,
      removedLines: 0,
      diff: '',
      reverted: false
    })
    writeJsonAtomic(this.filePath(sessionId, turnId), data)
  }

  recordAfterWrite(sessionId: string, turnId: string, targetPath: string): void {
    const data = this.load(sessionId, turnId)
    if (!data) return
    const resolved = path.resolve(targetPath)
    const entry = data.files.find((f) => path.resolve(f.path).toLowerCase() === resolved.toLowerCase())
    if (!entry) return
    try {
      if (fs.existsSync(resolved)) {
        const stat = fs.statSync(resolved)
        if (stat.size > MAX_SNAPSHOT_BYTES) return
        const buf = fs.readFileSync(resolved)
        entry.afterSha256 = sha256Hex(buf)
        if (entry.isBinary || isBinaryFile(resolved, buf)) {
          entry.isBinary = true
          entry.addedLines = 0
          entry.removedLines = 0
          entry.diff = `[ملف ثنائي (Binary) — حجم ${(buf.length / 1024).toFixed(1)} KB — لا يُعرض كفروقات نصية]`
          entry.reverted = false
          writeJsonAtomic(this.filePath(sessionId, turnId), data)
          return
        }
        const d = buildSimpleDiff(entry.beforeContent, buf.toString('utf8'))
        entry.addedLines = d.addedLines
        entry.removedLines = d.removedLines
        entry.diff = d.diff
      } else if (entry.isBinary) {
        entry.addedLines = 0
        entry.removedLines = 0
        entry.diff = '[ملف ثنائي (Binary) محذوف]'
      } else {
        const d = buildSimpleDiff(entry.beforeContent, '')
        entry.addedLines = d.addedLines
        entry.removedLines = d.removedLines
        entry.diff = d.diff
      }
      entry.reverted = false
      writeJsonAtomic(this.filePath(sessionId, turnId), data)
    } catch {
      return
    }
  }

  getSummary(sessionId: string, turnId: string): TurnChangesSummary | undefined {
    const data = this.load(sessionId, turnId)
    if (!data || data.files.length === 0) return undefined
    let addedLines = 0
    let removedLines = 0
    for (const f of data.files) {
      addedLines += f.addedLines
      removedLines += f.removedLines
    }
    return { fileCount: data.files.length, addedLines, removedLines }
  }

  getTurnDiff(sessionId: string, turnId: string): TurnDiffView | null {
    const data = this.load(sessionId, turnId)
    if (!data) return null
    let totalAdded = 0
    let totalRemoved = 0
    const files = data.files.map((f) => {
      totalAdded += f.addedLines
      totalRemoved += f.removedLines
      return {
        path: f.path,
        relPath: f.relPath,
        existed: f.existed,
        addedLines: f.addedLines,
        removedLines: f.removedLines,
        diff: f.diff,
        reverted: f.reverted
      }
    })
    return { turnId, totalAdded, totalRemoved, files }
  }

  undoTurn(
    sessionId: string,
    turnId: string,
    opts?: { force?: boolean }
  ): { ok: boolean; restoredCount: number; deletedCount: number; files: string[]; skippedModified: string[] } {
    const data = this.load(sessionId, turnId)
    if (!data) {
      return { ok: false, restoredCount: 0, deletedCount: 0, files: [], skippedModified: [] }
    }
    const force = opts?.force === true
    let restoredCount = 0
    let deletedCount = 0
    const files: string[] = []
    const skippedModified: string[] = []
    for (const f of data.files) {
      if (f.reverted) continue
      if (!force && f.afterSha256 && fs.existsSync(f.path)) {
        try {
          const curHash = sha256Hex(fs.readFileSync(f.path))
          if (curHash !== f.afterSha256) {
            skippedModified.push(f.relPath)
            continue
          }
        } catch {
          /* proceed */
        }
      }
      if (f.existed) {
        if (f.beforeBytesBase64 !== undefined) {
          writeAtomicBuffer(f.path, Buffer.from(f.beforeBytesBase64, 'base64'))
        } else if (f.isBinary && f.beforeBase64 !== undefined) {
          writeAtomicBuffer(f.path, Buffer.from(f.beforeBase64, 'base64'))
        } else {
          writeAtomicBuffer(f.path, Buffer.from(f.beforeContent, 'utf8'))
        }
        restoredCount++
        files.push(f.relPath)
      } else {
        fs.rmSync(f.path, { force: true })
        deletedCount++
        files.push(f.relPath)
      }
      f.reverted = true
    }
    writeJsonAtomic(this.filePath(sessionId, turnId), data)
    return { ok: true, restoredCount, deletedCount, files, skippedModified }
  }

  private walkSnapshotFiles(root: string, maxFiles: number): string[] {
    const SKIP = new Set(['.git', 'node_modules', 'dist', 'out', '.alto'])
    const out: string[] = []
    const walk = (dir: string): void => {
      if (out.length >= maxFiles) return
      let entries: fs.Dirent[]
      try {
        entries = fs.readdirSync(dir, { withFileTypes: true })
      } catch {
        return
      }
      for (const ent of entries) {
        if (out.length >= maxFiles) break
        if (SKIP.has(ent.name)) continue
        const full = path.join(dir, ent.name)
        if (ent.isDirectory()) {
          walk(full)
        } else if (ent.isFile()) {
          out.push(path.resolve(full))
        }
      }
    }
    walk(path.resolve(root))
    return out
  }

  snapshotWorkspaceBeforeExternalRun(
    sessionId: string,
    turnId: string,
    cwd: string,
    maxFiles: number = 150
  ): Set<string> {
    const existing = new Set<string>()
    if (!fs.existsSync(cwd)) return existing
    const files = this.walkSnapshotFiles(cwd, maxFiles)
    for (const full of files) {
      existing.add(full.toLowerCase())
      this.captureBeforeWrite(sessionId, turnId, full, cwd)
    }
    return existing
  }

  reconcileWorkspaceAfterExternalRun(
    sessionId: string,
    turnId: string,
    cwd: string,
    preExisting: Set<string>,
    maxFiles: number = 150
  ): void {
    const data = this.load(sessionId, turnId)
    const afterFiles = fs.existsSync(cwd) ? this.walkSnapshotFiles(cwd, maxFiles) : []

    // Register newly created files so undoTurn deletes them
    const nextData: TurnCheckpointData = data ?? {
      turnId,
      cwd,
      createdAt: Date.now(),
      files: []
    }
    const known = new Set(nextData.files.map((f) => path.resolve(f.path).toLowerCase()))
    for (const full of afterFiles) {
      const lower = full.toLowerCase()
      if (!preExisting.has(lower) && !known.has(lower)) {
        nextData.files.push({
          path: full,
          relPath: path.relative(cwd, full).replace(/\\/g, '/') || path.basename(full),
          existed: false,
          beforeContent: '',
          addedLines: 0,
          removedLines: 0,
          diff: '',
          reverted: false
        })
        known.add(lower)
      }
    }

    // Keep only files that actually changed, were deleted, or were newly created
    const changed: FileCheckpointRecord[] = []
    for (const f of nextData.files) {
      const existsNow = fs.existsSync(f.path)
      if (!f.existed) {
        if (existsNow) {
          changed.push(f)
        }
        continue
      }
      if (!existsNow) {
        changed.push(f)
        continue
      }
      try {
        const curBuf = fs.readFileSync(f.path)
        const beforeBuf =
          f.beforeBytesBase64 !== undefined
            ? Buffer.from(f.beforeBytesBase64, 'base64')
            : Buffer.from(f.beforeContent, 'utf8')
        if (!curBuf.equals(beforeBuf)) {
          changed.push(f)
        }
      } catch {
        changed.push(f)
      }
    }

    const fp = this.filePath(sessionId, turnId)
    if (changed.length === 0) {
      fs.rmSync(fp, { force: true })
      return
    }
    nextData.files = changed
    writeJsonAtomic(fp, nextData)
    for (const f of changed) {
      this.recordAfterWrite(sessionId, turnId, f.path)
    }
  }
}
