import { execFile } from 'node:child_process'
import { randomUUID } from 'node:crypto'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'

const CONVERT = [
  'Add-Type -AssemblyName System.Drawing',
  '$img = [System.Drawing.Image]::FromFile($env:ALTO_SRC)',
  'try { $img.Save($env:ALTO_DST, [System.Drawing.Imaging.ImageFormat]::Png) } finally { $img.Dispose() }'
].join('\n')

/** Re-encodes a picture as PNG with Windows' own imaging; null where that is not possible. */
export async function toPng(data: Buffer): Promise<Buffer | null> {
  if (process.platform !== 'win32') return null
  const base = path.join(os.tmpdir(), `alto-png-${randomUUID()}`)
  const source = `${base}.src`
  const target = `${base}.png`
  try {
    fs.writeFileSync(source, data)
    await new Promise<void>((resolve, reject) => {
      execFile(
        'powershell.exe',
        ['-NoProfile', '-NonInteractive', '-EncodedCommand', Buffer.from(CONVERT, 'utf16le').toString('base64')],
        { timeout: 15_000, windowsHide: true, env: { ...process.env, ALTO_SRC: source, ALTO_DST: target } },
        (err) => (err ? reject(err) : resolve())
      )
    })
    return fs.readFileSync(target)
  } catch {
    // the caller keeps the original format and says so
    return null
  } finally {
    fs.rmSync(source, { force: true })
    fs.rmSync(target, { force: true })
  }
}
