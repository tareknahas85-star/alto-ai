import { createCipheriv, createDecipheriv, randomBytes, scryptSync } from 'node:crypto'
import fs from 'node:fs'
import path from 'node:path'
import { gunzipSync, gzipSync } from 'node:zlib'

/** Everything that belongs to the owner. Caches, model lists and quota counters rebuild themselves. */
const BACKED_UP = [
  'providers.json',
  'mcp-servers.json',
  'memory.json',
  'notes.json',
  'projects.json',
  'capabilities.json',
  'skills-state.json',
  'skills',
  'sessions'
]
const MAGIC = Buffer.from('ALTO-BACKUP-1\n')
const SALT_BYTES = 16
const IV_BYTES = 12
const TAG_BYTES = 16
export const MIN_PASSWORD_LENGTH = 8

/** Keys are locked to one computer on disk, so a backup carries them opened, inside its own encryption. */
export interface BackupSecrets {
  providerKeys: Record<string, string>
  mcpKeyHex?: string
}

interface BackupContent {
  files: Array<{ path: string; data: string }>
  secrets: BackupSecrets
}

function listFiles(dataDir: string, relative: string): string[] {
  const full = path.join(dataDir, relative)
  if (!fs.existsSync(full)) return []
  if (!fs.statSync(full).isDirectory()) return [relative]
  return fs
    .readdirSync(full, { withFileTypes: true })
    .filter((entry) => entry.name !== 'node_modules' && !entry.isSymbolicLink())
    .flatMap((entry) => listFiles(dataDir, `${relative}/${entry.name}`))
}

const keyFrom = (password: string, salt: Buffer): Buffer => scryptSync(password, salt, 32)

export function createBackup(dataDir: string, secrets: BackupSecrets, password: string): Buffer {
  if (password.length < MIN_PASSWORD_LENGTH) throw new Error(`كلمة السر لازم تكون ${MIN_PASSWORD_LENGTH} أحرف على الأقل.`)
  const files = BACKED_UP.flatMap((root) => listFiles(dataDir, root)).map((file) => ({
    path: file,
    data: fs.readFileSync(path.join(dataDir, file)).toString('base64')
  }))
  const content: BackupContent = { files, secrets }
  const salt = randomBytes(SALT_BYTES)
  const iv = randomBytes(IV_BYTES)
  const cipher = createCipheriv('aes-256-gcm', keyFrom(password, salt), iv)
  const body = Buffer.concat([cipher.update(gzipSync(JSON.stringify(content))), cipher.final()])
  return Buffer.concat([MAGIC, salt, iv, cipher.getAuthTag(), body])
}

export function openBackup(file: Buffer, password: string): BackupContent {
  if (!file.subarray(0, MAGIC.length).equals(MAGIC)) throw new Error('هاد مو ملف نسخة احتياطية من Alto.')
  let at = MAGIC.length
  const take = (bytes: number): Buffer => file.subarray(at, (at += bytes))
  const salt = take(SALT_BYTES)
  const decipher = createDecipheriv('aes-256-gcm', keyFrom(password, salt), take(IV_BYTES))
  decipher.setAuthTag(take(TAG_BYTES))
  let content: BackupContent
  try {
    content = JSON.parse(gunzipSync(Buffer.concat([decipher.update(file.subarray(at)), decipher.final()])).toString('utf8')) as BackupContent
  } catch {
    throw new Error('كلمة السر غلط، أو الملف تالف.')
  }
  for (const { path: name } of content.files) {
    const parts = name.split('/')
    if (!BACKED_UP.includes(parts[0]) || parts.some((part) => part === '' || part === '.' || part === '..' || /[\\:]/.test(part))) {
      throw new Error(`النسخة فيها مسار مو مسموح: ${name}`)
    }
  }
  return content
}

/**
 * Puts the backup in place of the current data, which moves to the returned folder.
 * If anything fails half way, the current data goes back where it was.
 */
export function restoreBackup(dataDir: string, content: BackupContent, sealSecrets: (secrets: BackupSecrets) => void): string {
  const previous = path.join(dataDir, `before-import-${new Date().toISOString().replace(/[:.]/g, '-')}`)
  const roots = [...BACKED_UP, 'mcp-master.key']
  fs.mkdirSync(previous, { recursive: true })
  const move = (from: string, to: string): void => {
    for (const root of roots) {
      if (fs.existsSync(path.join(from, root))) fs.renameSync(path.join(from, root), path.join(to, root))
    }
  }
  let setAside = false
  try {
    move(dataDir, previous)
    setAside = true
    for (const file of content.files) {
      const target = path.join(dataDir, file.path)
      fs.mkdirSync(path.dirname(target), { recursive: true })
      fs.writeFileSync(target, Buffer.from(file.data, 'base64'), { mode: 0o600 })
    }
    sealSecrets(content.secrets)
    return previous
  } catch (err) {
    for (const root of roots) {
      // Until everything was set aside, what is still in place is the owner's own data.
      if (setAside || fs.existsSync(path.join(previous, root))) fs.rmSync(path.join(dataDir, root), { recursive: true, force: true })
    }
    move(previous, dataDir)
    fs.rmSync(previous, { recursive: true, force: true })
    throw err
  }
}
