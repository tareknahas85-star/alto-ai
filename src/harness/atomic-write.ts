import { randomUUID } from 'node:crypto'
import fs from 'node:fs'
import path from 'node:path'

export function writeAtomicBuffer(filePath: string, data: Buffer | Uint8Array): void {
  const dir = path.dirname(filePath)
  fs.mkdirSync(dir, { recursive: true })
  const tmp = `${filePath}.${process.pid}.${randomUUID()}.tmp`
  const fd = fs.openSync(tmp, 'w', 0o600)
  try {
    const buf = Buffer.isBuffer(data) ? data : Buffer.from(data)
    fs.writeSync(fd, buf, 0, buf.length, 0)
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

export function writeAtomicText(filePath: string, content: string): void {
  writeAtomicBuffer(filePath, Buffer.from(content, 'utf8'))
}

export function writeJsonAtomic(filePath: string, data: unknown): void {
  writeAtomicText(filePath, JSON.stringify(data, null, 2))
}

/**
 * Moves a corrupt JSON/state file aside so it is never silently wiped by a subsequent save.
 * Returns the backup path if moved, or null if the file did not exist or could not be moved.
 */
export function quarantineCorruptFile(filePath: string): string | null {
  try {
    if (!fs.existsSync(filePath)) return null
    const backupPath = `${filePath}.corrupt-${Date.now()}`
    fs.renameSync(filePath, backupPath)
    return backupPath
  } catch {
    return null
  }
}
