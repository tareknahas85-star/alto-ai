import type { RoutingMode } from '../types'

/** Plan mode is chosen per task; carrying it into a new chat turns a question into a project. */
export function modeForNewChat(current: RoutingMode): RoutingMode {
  return current === 'plan_execute' ? 'auto' : current
}

/** One direction for the whole list, so a line starting with code does not flip on its own. */
export function listDirection(items: string[]): 'rtl' | 'ltr' {
  return items.some((item) => /[\u0591-\u08FF]/.test(item)) ? 'rtl' : 'ltr'
}
