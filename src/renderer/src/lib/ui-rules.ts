import type { RoutingMode } from '../types'

/** Plan mode is chosen per task; carrying it into a new chat turns a question into a project. */
export function modeForNewChat(current: RoutingMode): RoutingMode {
  return current === 'plan_execute' ? 'auto' : current
}

/** One direction for the whole list, so a line starting with code does not flip on its own. */
export function listDirection(items: string[]): 'rtl' | 'ltr' {
  return items.some((item) => /[\u0591-\u08FF]/.test(item)) ? 'rtl' : 'ltr'
}

/** A model can ask for several things at once: each card waits its turn, since a lost one stalls the chat for good. */
export function queueApproval<T extends { approvalId: string }>(queue: T[], next: T): T[] {
  return queue.some((a) => a.approvalId === next.approvalId) ? queue : [...queue, next]
}

export function removeApproval<T extends { approvalId: string }>(queue: T[], approvalId: string): T[] {
  return queue.filter((a) => a.approvalId !== approvalId)
}

const FILES_NAMED_IN_WARNING = 5

/** The question before deleting a chat; `files` is null when they could not be listed. */
export function deleteChatMessage(
  files: string[] | null,
  text: { ask: string; count: (n: number) => string; more: (n: number) => string; unknown: string; hint: string }
): string {
  if (files === null) return [text.ask, '', text.unknown, text.hint].join('\n')
  if (files.length === 0) return text.ask
  const named = files.slice(0, FILES_NAMED_IN_WARNING).map((file) => `• ${file}`)
  const rest = files.length - named.length
  return [text.ask, '', text.count(files.length), ...named, ...(rest > 0 ? [text.more(rest)] : []), '', text.hint].join('\n')
}
