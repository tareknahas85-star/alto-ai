import { createHash } from 'node:crypto'
import fs from 'node:fs'
import path from 'node:path'
import { writeAtomicBuffer, writeJsonAtomic } from './atomic-write'
import { changedSince, createdSince, MAX_SAVED_FILE_BYTES, pathKey, takeWorkspaceSnapshot, type WorkspaceSnapshot } from './workspace-snapshot'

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
  /** Changed files whose earlier content was not saved, so undo cannot bring them back. */
  unsaved?: string[]
  /** Missing on records from older versions, which could list an old file as new. */
  newFilesAreCertain?: true
}

export interface UndoResult {
  ok: boolean
  restoredCount: number
  deletedCount: number
  files: string[]
  skippedModified: string[]
  /** Files left as they are because their earlier content is not saved, or could not be written back. */
  notRestored: string[]
}

export interface TurnChangesSummary {
  fileCount: number
  addedLines: number
  removedLines: number
  unsavedCount?: number
}

export interface TurnDiffView {
  turnId: string
  totalAdded: number
  totalRemoved: number
  unsaved: string[]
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

const relativeTo = (cwd: string, file: string): string => path.relative(cwd, file).replace(/\\/g, '/') || path.basename(file)

/** `before` is the content to go back to; without it the file is new and undo removes it. */
function newRecord(file: string, cwd: string, before?: Buffer): FileCheckpointRecord {
  const isBinary = isBinaryFile(file, before)
  return {
    path: file,
    relPath: relativeTo(cwd, file),
    existed: before !== undefined,
    ...(isBinary ? { isBinary: true } : {}),
    ...(before ? { beforeBytesBase64: before.toString('base64') } : {}),
    beforeContent: before && !isBinary ? before.toString('utf8') : '',
    addedLines: 0,
    removedLines: 0,
    diff: '',
    reverted: false
  }
}

function savedContent(record: FileCheckpointRecord): Buffer {
  const base64 = record.beforeBytesBase64 ?? (record.isBinary ? record.beforeBase64 : undefined)
  return base64 !== undefined ? Buffer.from(base64, 'base64') : Buffer.from(record.beforeContent, 'utf8')
}

function differsFromSaved(record: FileCheckpointRecord): boolean {
  if (!fs.existsSync(record.path)) return record.existed
  if (!record.existed) return true
  try {
    return !fs.readFileSync(record.path).equals(savedContent(record))
  } catch {
    return true
  }
}

/** Fills in the diff and the hash of what the run left behind. */
function describeAfter(record: FileCheckpointRecord): void {
  const exists = fs.existsSync(record.path)
  if (exists && fs.statSync(record.path).size > MAX_SAVED_FILE_BYTES) return
  const after = exists ? fs.readFileSync(record.path) : undefined
  if (after) {
    record.afterSha256 = sha256Hex(after)
    if (isBinaryFile(record.path, after)) record.isBinary = true
  }
  if (record.isBinary) {
    record.addedLines = 0
    record.removedLines = 0
    record.diff = after
      ? `[ملف ثنائي (Binary) — حجم ${(after.length / 1024).toFixed(1)} KB — لا يُعرض كفروقات نصية]`
      : '[ملف ثنائي (Binary) محذوف]'
  } else {
    Object.assign(record, buildSimpleDiff(record.beforeContent, after?.toString('utf8') ?? ''))
  }
  record.reverted = false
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

  private loadOrCreate(sessionId: string, turnId: string, cwd: string): TurnCheckpointData {
    return this.load(sessionId, turnId) ?? { turnId, cwd, createdAt: Date.now(), files: [], newFilesAreCertain: true }
  }

  captureBeforeWrite(sessionId: string, turnId: string, targetPath: string, cwd: string): void {
    const resolved = path.resolve(targetPath)
    const data = this.loadOrCreate(sessionId, turnId, cwd)
    if (data.files.some((f) => pathKey(f.path) === pathKey(resolved))) return
    let before: Buffer | undefined
    let couldNotSave = false
    try {
      const stat = fs.statSync(resolved, { throwIfNoEntry: false })
      if (stat && !stat.isFile()) return
      couldNotSave = stat !== undefined && stat.size > MAX_SAVED_FILE_BYTES
      if (stat && !couldNotSave) before = fs.readFileSync(resolved)
    } catch {
      couldNotSave = true
    }
    if (couldNotSave) data.unsaved = [...new Set([...(data.unsaved ?? []), relativeTo(cwd, resolved)])]
    else data.files.push(newRecord(resolved, cwd, before))
    writeJsonAtomic(this.filePath(sessionId, turnId), data)
  }

  recordAfterWrite(sessionId: string, turnId: string, targetPath: string): void {
    const data = this.load(sessionId, turnId)
    const entry = data?.files.find((f) => pathKey(f.path) === pathKey(targetPath))
    if (!data || !entry) return
    try {
      describeAfter(entry)
      writeJsonAtomic(this.filePath(sessionId, turnId), data)
    } catch {
      return
    }
  }

  getSummary(sessionId: string, turnId: string): TurnChangesSummary | undefined {
    const data = this.load(sessionId, turnId)
    const unsavedCount = data?.unsaved?.length ?? 0
    if (!data || data.files.length + unsavedCount === 0) return undefined
    let addedLines = 0
    let removedLines = 0
    for (const f of data.files) {
      addedLines += f.addedLines
      removedLines += f.removedLines
    }
    return { fileCount: data.files.length, addedLines, removedLines, ...(unsavedCount > 0 ? { unsavedCount } : {}) }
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
    return { turnId, totalAdded, totalRemoved, unsaved: data.unsaved ?? [], files }
  }

  undoTurn(sessionId: string, turnId: string, opts?: { force?: boolean }): UndoResult {
    const data = this.load(sessionId, turnId)
    const out: UndoResult = { ok: data !== null, restoredCount: 0, deletedCount: 0, files: [], skippedModified: [], notRestored: [...(data?.unsaved ?? [])] }
    if (!data) return out
    // New files go first: one of them may stand where a folder has to come back.
    for (const f of [...data.files].sort((a, b) => Number(a.existed) - Number(b.existed))) {
      if (f.reverted) continue
      if (opts?.force !== true && this.editedSince(f)) {
        out.skippedModified.push(f.relPath)
        continue
      }
      if (!f.existed && !data.newFilesAreCertain && this.isOlderThan(f.path, data.createdAt)) {
        out.notRestored.push(f.relPath)
        continue
      }
      try {
        if (f.existed) writeAtomicBuffer(f.path, savedContent(f))
        else fs.rmSync(f.path, { force: true })
      } catch {
        // One locked file must not stop the rest from coming back.
        out.notRestored.push(f.relPath)
        continue
      }
      if (f.existed) out.restoredCount++
      else out.deletedCount++
      out.files.push(f.relPath)
      f.reverted = true
    }
    writeJsonAtomic(this.filePath(sessionId, turnId), data)
    return out
  }

  private editedSince(record: FileCheckpointRecord): boolean {
    if (!record.afterSha256 || !fs.existsSync(record.path)) return false
    try {
      return sha256Hex(fs.readFileSync(record.path)) !== record.afterSha256
    } catch {
      return false
    }
  }

  private isOlderThan(file: string, time: number): boolean {
    const stat = fs.statSync(file, { throwIfNoEntry: false })
    return stat !== undefined && stat.birthtimeMs < time
  }

  /** Call before an engine that writes files by itself; hand the result to `reconcileWorkspaceAfterExternalRun`. */
  snapshotWorkspaceBeforeExternalRun(cwd: string): WorkspaceSnapshot {
    return takeWorkspaceSnapshot(cwd)
  }

  /** Records what the engine changed, deleted and created since `before`. */
  reconcileWorkspaceAfterExternalRun(sessionId: string, turnId: string, cwd: string, before: WorkspaceSnapshot): void {
    const data = this.loadOrCreate(sessionId, turnId, cwd)
    const recorded = new Set(data.files.map((f) => pathKey(f.path)))
    const unsaved = new Set(data.unsaved ?? [])
    for (const was of changedSince(before)) {
      if (recorded.has(pathKey(was.path))) continue
      if (was.content) data.files.push(newRecord(was.path, cwd, was.content))
      else unsaved.add(relativeTo(cwd, was.path))
    }
    for (const file of createdSince(before, cwd)) {
      if (!recorded.has(pathKey(file))) data.files.push(newRecord(file, cwd))
    }
    data.files = data.files.filter(differsFromSaved)
    if (unsaved.size > 0) data.unsaved = [...unsaved]

    const fp = this.filePath(sessionId, turnId)
    if (data.files.length + unsaved.size === 0) {
      fs.rmSync(fp, { force: true })
      return
    }
    for (const f of data.files) {
      try {
        describeAfter(f)
      } catch {
        /* no diff for a file that cannot be read now; undo still has its saved content */
      }
    }
    writeJsonAtomic(fp, data)
  }
}
