import fs from 'node:fs'
import path from 'node:path'

/** Larger files are listed but their content is not kept. */
export const MAX_SAVED_FILE_BYTES = 2 * 1024 * 1024
/** Held in memory while the engine runs, and written to one checkpoint file if everything changes. */
const MAX_SAVED_TOTAL_BYTES = 100 * 1024 * 1024
/** Generated or downloaded folders: nothing in them is recorded, so nothing in them is ever undone. */
const SKIP_NAMES = new Set(['.git', 'node_modules', 'dist', 'out', '.alto'])

interface FileState {
  path: string
  size: number
  mtimeMs: number
  ctimeMs: number
  /** Missing when the file was too big, or could not be read. */
  content?: Buffer
}

/** What a folder held before an external engine ran in it. */
export interface WorkspaceSnapshot {
  files: FileState[]
  /** Everything that was there and is not a folder, whether or not it could be read. */
  existing: Set<string>
  /** Folders that could not be listed: what shows up in them later may well be old. */
  unreadableDirs: string[]
}

export const pathKey = (p: string): string => path.resolve(p).toLowerCase()

function listWorkspace(root: string): { files: string[]; existing: Set<string>; unreadableDirs: string[] } {
  const files: string[] = []
  const existing = new Set<string>()
  const unreadableDirs: string[] = []
  const pending = [path.resolve(root)]
  for (let dir = pending.pop(); dir !== undefined; dir = pending.pop()) {
    let entries: fs.Dirent[]
    try {
      entries = fs.readdirSync(dir, { withFileTypes: true })
    } catch {
      unreadableDirs.push(pathKey(dir))
      continue
    }
    for (const entry of entries) {
      if (SKIP_NAMES.has(entry.name)) continue
      const full = path.join(dir, entry.name)
      if (entry.isDirectory()) {
        pending.push(full)
        continue
      }
      existing.add(pathKey(full))
      if (entry.isFile()) files.push(full)
    }
  }
  return { files, existing, unreadableDirs }
}

function stateOf(file: string): FileState | undefined {
  const stat = fs.statSync(file, { throwIfNoEntry: false })
  return stat?.isFile() ? { path: file, size: stat.size, mtimeMs: stat.mtimeMs, ctimeMs: stat.ctimeMs } : undefined
}

function readIfPossible(file: string): Buffer | undefined {
  try {
    return fs.readFileSync(file)
  } catch {
    return undefined // Locked or forbidden: it stays listed as not saved.
  }
}

export function takeWorkspaceSnapshot(root: string): WorkspaceSnapshot {
  if (!fs.existsSync(root)) return { files: [], existing: new Set(), unreadableDirs: [] }
  const { files: paths, existing, unreadableDirs } = listWorkspace(root)
  // Smallest first, so the limit leaves out as few files as possible.
  const files = paths
    .map(stateOf)
    .filter((f): f is FileState => f !== undefined)
    .sort((a, b) => a.size - b.size)
  let total = 0
  for (const file of files) {
    if (file.size > MAX_SAVED_FILE_BYTES || total + file.size > MAX_SAVED_TOTAL_BYTES) break
    file.content = readIfPossible(file.path)
    total += file.size
  }
  return { files, existing, unreadableDirs }
}

/** Files that were there before and are now gone or different. */
export function changedSince(before: WorkspaceSnapshot): FileState[] {
  return before.files.filter((was) => {
    const now = stateOf(was.path)
    if (!now || now.size !== was.size || now.mtimeMs !== was.mtimeMs) return true
    // The change time also moves for harmless reasons, so it only counts where the content can settle it.
    return was.content !== undefined && now.ctimeMs !== was.ctimeMs && !readIfPossible(was.path)?.equals(was.content)
  })
}

/** Files that certainly did not exist before. */
export function createdSince(before: WorkspaceSnapshot, root: string): string[] {
  if (!fs.existsSync(root)) return []
  return listWorkspace(root).files.filter((file) => {
    const key = pathKey(file)
    return !before.existing.has(key) && !before.unreadableDirs.some((dir) => key.startsWith(dir + path.sep))
  })
}
