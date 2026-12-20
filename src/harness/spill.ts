import { createHash, randomUUID } from 'node:crypto'
import { mkdir, open, readFile, rename, unlink } from 'node:fs/promises'
import { dirname, join } from 'node:path'

export interface SpillResult {
  text: string
  spilled: boolean
  spilledPath?: string
  sha256?: string
  totalBytes: number
  omittedBytes: number
}

export function safeSliceHead(text: string, maxChars: number): string {
  if (maxChars <= 0) return ''
  if (text.length <= maxChars) return text
  let end = maxChars
  const last = text.charCodeAt(end - 1)
  const next = text.charCodeAt(end)
  if (last >= 0xd800 && last <= 0xdbff && next >= 0xdc00 && next <= 0xdfff) end -= 1
  return text.slice(0, end)
}

export function safeSliceTail(text: string, maxChars: number): string {
  if (maxChars <= 0) return ''
  if (text.length <= maxChars) return text
  let start = text.length - maxChars
  const prev = text.charCodeAt(start - 1)
  const curr = text.charCodeAt(start)
  if (prev >= 0xd800 && prev <= 0xdbff && curr >= 0xdc00 && curr <= 0xdfff) start += 1
  return text.slice(start)
}

export async function writeAtomicVerified(
  dir: string,
  finalPath: string,
  content: string | Buffer
): Promise<{ path: string; sha256: string; bytes: number }> {
  await mkdir(dir, { recursive: true })
  await mkdir(dirname(finalPath), { recursive: true })
  const tempPath = join(dir, `${randomUUID()}.tmp`)
  const buf = typeof content === 'string' ? Buffer.from(content, 'utf8') : content
  const sha256 = createHash('sha256').update(buf).digest('hex')
  let handle: Awaited<ReturnType<typeof open>> | undefined

  try {
    handle = await open(tempPath, 'wx', 0o600)
    await handle.writeFile(buf)
    await handle.sync()
    await handle.close()
    handle = undefined
    await rename(tempPath, finalPath)
    return { path: finalPath, sha256, bytes: buf.byteLength }
  } catch (err) {
    if (handle) await handle.close().catch(() => undefined)
    await unlink(tempPath).catch(() => undefined)
    throw err
  }
}

function sanitizeSegment(raw: string): string {
  const cleaned = raw.replace(/[^a-zA-Z0-9._-]+/g, '_').replace(/^_+|_+$/g, '')
  return cleaned.slice(0, 64) || 'item'
}

export async function retainOrSpill(
  text: string,
  opts: { maxInlineChars?: number; spillDir: string; callId: string; toolName: string }
): Promise<SpillResult> {
  const maxInlineChars = opts.maxInlineChars ?? 12_000
  const totalBytes = Buffer.byteLength(text, 'utf8')
  if (text.length <= maxInlineChars) {
    return { text, spilled: false, totalBytes, omittedBytes: 0 }
  }

  const fileName = `${sanitizeSegment(opts.callId)}-${sanitizeSegment(opts.toolName)}.txt`
  const finalPath = join(opts.spillDir, fileName)
  const written = await writeAtomicVerified(opts.spillDir, finalPath, text)

  const noticeTemplate = (omitted: number): string =>
    `\n\n[... omitted ${omitted} bytes. Full output saved at: ${finalPath} (sha256: ${written.sha256}). Use read_spill with this path & sha256 if you need the omitted middle ...]\n\n`
  const reserve = noticeTemplate(totalBytes).length
  const budget = Math.max(0, maxInlineChars - reserve)
  const headBudget = Math.floor(budget * 0.35)
  const tailBudget = budget - headBudget
  const head = safeSliceHead(text, headBudget)
  const tail = safeSliceTail(text, tailBudget)
  const retainedBytes = Buffer.byteLength(head, 'utf8') + Buffer.byteLength(tail, 'utf8')
  const omittedBytes = Math.max(0, totalBytes - retainedBytes)

  return {
    text: `${head}${noticeTemplate(omittedBytes)}${tail}`,
    spilled: true,
    spilledPath: finalPath,
    sha256: written.sha256,
    totalBytes,
    omittedBytes
  }
}

export async function readVerifiedSpill(
  filePath: string,
  expected: { sha256: string; bytes?: number }
): Promise<Buffer> {
  const data = await readFile(filePath)
  if (expected.bytes !== undefined && data.byteLength !== expected.bytes) {
    throw new Error(`size mismatch: expected ${expected.bytes} bytes, got ${data.byteLength}`)
  }
  const actual = createHash('sha256').update(data).digest('hex')
  if (actual !== expected.sha256) {
    throw new Error(`checksum mismatch: expected ${expected.sha256}, got ${actual}`)
  }
  return data
}
