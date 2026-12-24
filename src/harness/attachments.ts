import fs from 'node:fs'
import path from 'node:path'
import type { LoopAttachment } from './compaction'
import { ensureProjectAltoDir } from './projects'

const MAX_INLINE_CHARS = 20_000

/**
 * Plan steps run as separate turns (often through a CLI that cannot take binary
 * input), so attachments are also written into the project where any engine can read them.
 */
export function saveAttachments(cwd: string, attachments: LoopAttachment[]): string[] {
  if (attachments.length === 0) return []
  const dir = path.join(ensureProjectAltoDir(cwd), 'attachments')
  fs.mkdirSync(dir, { recursive: true })
  const used = new Set<string>()
  return attachments.map((att, index) => {
    let name = path.basename(att.name.replace(/\\/g, '/')).replace(/[<>:"|?*\x00-\x1f]/g, '_')
    if (!name || name === '.' || name === '..') name = `attachment-${index + 1}`
    if (used.has(name.toLowerCase())) name = `${index + 1}-${name}`
    used.add(name.toLowerCase())
    const body = att.kind === 'image' ? Buffer.from(att.data.slice(att.data.indexOf(',') + 1), 'base64') : att.data
    fs.writeFileSync(path.join(dir, name), body)
    return `.alto/attachments/${name}`
  })
}

export function withAttachmentText(userText: string, attachments: LoopAttachment[], savedPaths: string[]): string {
  const parts = [userText]
  if (savedPaths.length > 0) {
    parts.push(`[ATTACHED FILES — saved in the project, read them]\n${savedPaths.map((p) => `- ${p}`).join('\n')}`)
  }
  for (const att of attachments) {
    if (att.kind === 'text') parts.push(`[CONTENT OF ${att.name}]\n${att.data.slice(0, MAX_INLINE_CHARS)}`)
  }
  return parts.join('\n\n')
}
