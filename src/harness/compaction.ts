export interface LoopAttachment {
  name: string
  mimeType: string
  kind: 'image' | 'text'
  data: string
}

export interface LoopToolCall {
  id: string
  name: string
  arguments: string
  extraContent?: Record<string, unknown>
}

export type LoopMessage =
  | { role: 'system'; content: string }
  | { role: 'user'; content: string; attachments?: LoopAttachment[] }
  | { role: 'assistant'; content: string; reasoning?: string; toolCalls?: LoopToolCall[] }
  | { role: 'tool'; toolCallId: string; name: string; content: string }

export function estimateMessageChars(msg: LoopMessage): number {
  if (msg.role === 'assistant') {
    const tcChars = (msg.toolCalls ?? []).reduce(
      (sum, tc) => sum + tc.id.length + tc.name.length + tc.arguments.length,
      0
    )
    return msg.content.length + tcChars + 16
  }
  if (msg.role === 'tool') {
    return msg.toolCallId.length + msg.name.length + msg.content.length + 16
  }
  if (msg.role === 'user' && msg.attachments?.length) {
    const attChars = msg.attachments.reduce(
      (sum, att) => sum + (att.kind === 'image' ? 1200 : att.data.length + att.name.length + 32),
      0
    )
    return msg.content.length + attChars + 12
  }
  return msg.content.length + 12
}

export function findBalancedCutPoints(messages: LoopMessage[]): number[] {
  const cuts: number[] = [0]
  let openCalls = 0
  for (let i = 0; i < messages.length; i++) {
    const msg = messages[i]
    if (msg.role === 'assistant' && msg.toolCalls?.length) openCalls += msg.toolCalls.length
    else if (msg.role === 'tool') openCalls = Math.max(0, openCalls - 1)
    if (openCalls === 0) cuts.push(i + 1)
  }
  return cuts
}

function defaultSummarize(slice: LoopMessage[]): string {
  const firstUser = slice.find(
    (msg): msg is Extract<LoopMessage, { role: 'user' }> =>
      msg.role === 'user' && !msg.content.startsWith('[CONTEXT COMPACTION CHECKPOINT]')
  )
  const lines: string[] = []
  for (const msg of slice) {
    if (msg.role === 'user') {
      lines.push(`User: ${msg.content.replace(/\s+/g, ' ').slice(0, 220)}`)
    } else if (msg.role === 'assistant') {
      if (msg.content.trim()) lines.push(`Assistant: ${msg.content.replace(/\s+/g, ' ').slice(0, 220)}`)
      if (msg.toolCalls?.length) lines.push(`Tools called: ${msg.toolCalls.map((t) => t.name).join(', ')}`)
    } else if (msg.role === 'tool') {
      lines.push(`Tool(${msg.name}): ${msg.content.replace(/\s+/g, ' ').slice(0, 140)}`)
    }
  }
  const parts: string[] = []
  if (firstUser) {
    parts.push(`Original Task: ${firstUser.content.replace(/\s+/g, ' ').slice(0, 900)}`)
  }
  const recent = lines.slice(-24).join('\n').slice(0, 3000)
  if (recent) parts.push(recent)
  return parts.join('\n\n').slice(0, 4000) || 'Earlier conversation history summarized.'
}

export interface CompactOptions {
  maxChars: number
  keepRecentChars: number
  summarize?: (slice: LoopMessage[]) => Promise<string>
}

export interface CompactResult {
  compacted: boolean
  messages: LoopMessage[]
  summary?: string
  cutIndex?: number
}

export async function compactMessages(
  messages: LoopMessage[],
  opts: CompactOptions
): Promise<CompactResult> {
  const totalChars = messages.reduce((sum, m) => sum + estimateMessageChars(m), 0)
  if (totalChars <= opts.maxChars) return { compacted: false, messages }

  let sysEnd = 0
  while (sysEnd < messages.length && messages[sysEnd].role === 'system') sysEnd += 1

  const cuts = findBalancedCutPoints(messages).filter((i) => i > sysEnd && i < messages.length)
  if (cuts.length === 0) return { compacted: false, messages }

  const tailChars = (from: number): number => {
    let sum = 0
    for (let i = from; i < messages.length; i++) sum += estimateMessageChars(messages[i])
    return sum
  }

  let chosenCut: number | undefined
  for (let idx = cuts.length - 1; idx >= 0; idx--) {
    if (tailChars(cuts[idx]) >= opts.keepRecentChars) {
      chosenCut = cuts[idx]
      break
    }
  }
  if (chosenCut === undefined) chosenCut = cuts[0]

  const systemPrefix = messages.slice(0, sysEnd)
  const dropped = messages.slice(sysEnd, chosenCut)
  const tail = messages.slice(chosenCut)
  if (dropped.length === 0) return { compacted: false, messages }

  const summary = opts.summarize ? await opts.summarize(dropped) : defaultSummarize(dropped)
  const checkpoint: LoopMessage = {
    role: 'user',
    content: `[CONTEXT COMPACTION CHECKPOINT]\n${summary}`
  }

  return {
    compacted: true,
    messages: [...systemPrefix, checkpoint, ...tail],
    summary,
    cutIndex: chosenCut
  }
}
