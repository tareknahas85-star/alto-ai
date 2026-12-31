/** Reads the sentences Claude Code and Codex print when an account has run out. They carry no code or header. */

const MODEL_LIMIT_RE = /\b(?:fable|opus|sonnet|haiku|mythos)\b[^\n]{0,40}?\b(?:limit\b|requires usage credits)/i
const ACCOUNT_LIMIT_RE = /\b(?:hit|reached) your (?:[\w-]+ ){0,3}limit\b|\busage limit reached|\bout of (?:extra )?usage\b|credit balance is too low/i

/** What a refusal closes: the whole account, or one model of it. Undefined when it is not about usage. */
export function usageLimitScope(text: string): 'account' | 'model' | undefined {
  if (MODEL_LIMIT_RE.test(text)) return 'model'
  return ACCOUNT_LIMIT_RE.test(text) ? 'account' : undefined
}

const MINUTE_MS = 60_000
const DAY_MS = 24 * 60 * MINUTE_MS
/** Limits are monthly at most; anything later was misread. */
const FARTHEST_RESET_MS = 40 * DAY_MS
const JUST_PASSED_MS = 10 * MINUTE_MS
const MONTHS = ['jan', 'feb', 'mar', 'apr', 'may', 'jun', 'jul', 'aug', 'sep', 'oct', 'nov', 'dec']
const UNIT_MS: Record<string, number> = { d: DAY_MS, h: 60 * MINUTE_MS, m: MINUTE_MS }

interface CalendarDay {
  year: number
  month: number
  day: number
}

/** The clock of `zone` (this computer's when missing) at an instant, as if it were UTC. */
function wallClock(instant: number, zone: string | undefined): number {
  const parts = new Intl.DateTimeFormat('en-US', {
    timeZone: zone,
    hourCycle: 'h23',
    year: 'numeric',
    month: 'numeric',
    day: 'numeric',
    hour: 'numeric',
    minute: 'numeric'
  }).formatToParts(instant)
  const read = (type: string): number => Number(parts.find((p) => p.type === type)?.value)
  return Date.UTC(read('year'), read('month') - 1, read('day'), read('hour'), read('minute'))
}

function toInstant({ year, month, day }: CalendarDay, minutes: number, zone: string | undefined): number {
  const wanted = Date.UTC(year, month, day, 0, minutes)
  // The second pass settles a change of clocks between the guess and the answer.
  let instant = wanted
  for (let pass = 0; pass < 2; pass++) instant += wanted - wallClock(instant, zone)
  return instant
}

function readClock(text: string): number | undefined {
  const twelve = /\b(\d{1,2})(?::(\d{2}))?\s*(am|pm)\b/i.exec(text)
  if (twelve) return ((Number(twelve[1]) % 12) + (twelve[3].toLowerCase() === 'pm' ? 12 : 0)) * 60 + Number(twelve[2] ?? 0)
  const full = /\b(\d{1,2}):(\d{2})\b/.exec(text)
  return full ? Number(full[1]) * 60 + Number(full[2]) : undefined
}

function readDuration(text: string): number {
  let total = 0
  for (const [, amount, unit] of text.matchAll(/(\d+)\s*(d|h|m)(?:ays?|ours?|rs?|in(?:ute)?s?)?\b/gi)) total += Number(amount) * UNIT_MS[unit.toLowerCase()]
  return total
}

/** When the account opens again, or undefined when the text does not say it clearly. */
export function parseResetAt(text: string, now: number = Date.now()): number | undefined {
  const found = /\b(?:resets?|try again)\s+(at |in |on )?(.+)/i.exec(text)
  if (!found) return undefined
  const [, word, rest] = found
  if (word?.toLowerCase() === 'in ') {
    const duration = readDuration(rest)
    return duration > 0 && duration <= FARTHEST_RESET_MS ? now + duration : undefined
  }
  const minutes = readClock(rest)
  if (minutes === undefined) return undefined
  const zone = /\(([A-Za-z]+(?:\/[\w+-]+)*)\)/.exec(rest)?.[1]
  try {
    const today = new Date(wallClock(now, zone))
    const date = new RegExp(`\\b(${MONTHS.join('|')})[a-z]*\\.?\\s+(\\d{1,2})(?:st|nd|rd|th)?(?:,?\\s+(\\d{4}))?`, 'i').exec(rest)
    const day: CalendarDay = date
      ? { year: Number(date[3] ?? today.getUTCFullYear()), month: MONTHS.indexOf(date[1].toLowerCase()), day: Number(date[2]) }
      : { year: today.getUTCFullYear(), month: today.getUTCMonth(), day: today.getUTCDate() }
    let reset = toInstant(day, minutes, zone)
    if (reset <= now) {
      // The message may be a few minutes old; the account is about to open, not closed for another day.
      if (now - reset <= JUST_PASSED_MS) return now + MINUTE_MS
      if (date?.[3]) return undefined
      reset = toInstant(date ? { ...day, year: day.year + 1 } : { ...day, day: day.day + 1 }, minutes, zone)
    }
    return reset - now <= FARTHEST_RESET_MS ? reset : undefined
  } catch {
    return undefined // A time zone this computer does not know.
  }
}

/** "16:30", with the date in front when it is not today. */
export function shortTime(instant: number, now: number): string {
  const time = new Date(instant).toLocaleTimeString('en-GB', { hour: '2-digit', minute: '2-digit' })
  const isToday = new Date(instant).toDateString() === new Date(now).toDateString()
  return isToday ? time : `${new Date(instant).toLocaleDateString('en-GB', { day: '2-digit', month: '2-digit' })} ${time}`
}
