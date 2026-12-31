export type LlmErrorCode =
  | 'EMPTY_RESPONSE'
  | 'RATE_LIMIT'
  | 'SERVER'
  | 'TIMEOUT'
  | 'TRANSPORT'
  | 'AUTH'
  | 'BILLING'
  | 'BAD_REQUEST'
  | 'CONTEXT_LENGTH'
  | 'ABORTED'
  | 'UNKNOWN'

export const RETRYABLE_CODES: readonly LlmErrorCode[] = [
  'EMPTY_RESPONSE',
  'RATE_LIMIT',
  'SERVER',
  'TIMEOUT',
  'TRANSPORT'
]

export interface HarnessErrorOptions {
  retryable?: boolean
  status?: number
  retryAfterMs?: number
  provider?: string
  cause?: unknown
}

export class HarnessError extends Error {
  readonly code: LlmErrorCode
  readonly retryable: boolean
  readonly status?: number
  readonly retryAfterMs?: number
  readonly provider?: string
  override readonly cause?: unknown

  constructor(code: LlmErrorCode, message: string, options: HarnessErrorOptions = {}) {
    super(message)
    this.name = 'HarnessError'
    this.code = code
    this.retryable = options.retryable ?? RETRYABLE_CODES.includes(code)
    this.status = options.status
    this.retryAfterMs = options.retryAfterMs
    this.provider = options.provider
    this.cause = options.cause
  }
}

function readHeader(headers: unknown, name: string): string | undefined {
  if (!headers || typeof headers !== 'object') return undefined
  const lower = name.toLowerCase()
  const rec = headers as { get?: (k: string) => unknown } & Record<string, unknown>
  if (typeof rec.get === 'function') {
    const val = rec.get(name) ?? rec.get(lower)
    return typeof val === 'string' ? val : val !== undefined && val !== null ? String(val) : undefined
  }
  for (const [k, v] of Object.entries(rec)) {
    if (k.toLowerCase() === lower && v !== undefined && v !== null) {
      return Array.isArray(v) ? String(v[0]) : String(v)
    }
  }
  return undefined
}

export function parseRetryAfterMs(headers?: unknown, nowMs: number = Date.now()): number | undefined {
  const msHeader = readHeader(headers, 'retry-after-ms')
  if (msHeader !== undefined) {
    const parsed = Number(msHeader.trim())
    if (Number.isFinite(parsed) && parsed > 0) return Math.ceil(parsed)
  }

  const raw = readHeader(headers, 'retry-after')
  if (raw === undefined) return undefined
  const trimmed = raw.trim()
  if (!trimmed) return undefined

  if (/^\d+(\.\d+)?$/.test(trimmed)) {
    const seconds = Number(trimmed)
    if (Number.isFinite(seconds) && seconds > 0) return Math.ceil(seconds * 1000)
    return undefined
  }

  const dateMs = Date.parse(trimmed)
  if (Number.isFinite(dateMs)) {
    const delta = dateMs - nowMs
    return delta > 0 ? Math.ceil(delta) : undefined
  }
  return undefined
}

const CONTEXT_LENGTH_RE = /context.?length|maximum context|too many tokens|prompt is too long/i
const UPSTREAM_UNAVAILABLE_RE =
  /degraded function|cannot be invoked|model.*not.*found|no longer available|temporarily unavailable|overloaded/i
const NETWORK_CODES = new Set([
  'ECONNRESET',
  'ETIMEDOUT',
  'ENOTFOUND',
  'ECONNREFUSED',
  'EPIPE',
  'UND_ERR_CONNECT_TIMEOUT'
])

/** Google's refusal once a project nears its monthly cap. It covers every model of the key. */
export const SPENDING_CAP_RE = /spending cap/i

export function classifyError(err: unknown, provider?: string): HarnessError {
  if (err instanceof HarnessError) {
    if (provider && !err.provider) {
      return new HarnessError(err.code, err.message, {
        retryable: err.retryable,
        status: err.status,
        retryAfterMs: err.retryAfterMs,
        provider,
        cause: err.cause ?? err
      })
    }
    return err
  }

  const obj = (err && typeof err === 'object' ? err : {}) as {
    name?: string
    code?: string
    status?: number
    message?: string
    headers?: unknown
    cause?: { code?: string; name?: string; message?: string; cause?: { code?: string; name?: string; message?: string } }
  }
  const message =
    err instanceof Error
      ? err.message
      : typeof obj.message === 'string'
        ? obj.message
        : String(err ?? 'Unknown error')

  let errCode: string | undefined
  let cur: unknown = obj
  for (let depth = 0; depth < 4 && cur && typeof cur === 'object'; depth++) {
    const c = (cur as { code?: unknown }).code
    if (typeof c === 'string' && c.trim()) {
      errCode = c.trim()
      break
    }
    cur = (cur as { cause?: unknown }).cause
  }

  if (
    obj.name === 'APIConnectionTimeoutError' ||
    /request timed out|\btimed?\s*out\b/i.test(message)
  ) {
    return new HarnessError('TIMEOUT', message || 'Request timed out', {
      retryable: true,
      provider,
      cause: err
    })
  }

  if (obj.name === 'AbortError' || errCode === 'ABORT_ERR' || obj.cause?.name === 'AbortError') {
    return new HarnessError('ABORTED', message || 'Request aborted', {
      retryable: false,
      provider,
      cause: err
    })
  }

  const status = typeof obj.status === 'number' ? obj.status : undefined
  const retryAfterMs = parseRetryAfterMs(obj.headers)

  if (status === 429) {
    // A spending cap does not lift in the seconds a retry would wait.
    return new HarnessError('RATE_LIMIT', message, { retryable: !SPENDING_CAP_RE.test(message), status, retryAfterMs, provider, cause: err })
  }
  if (status === 401 || status === 403) {
    return new HarnessError('AUTH', message, { retryable: false, status, provider, cause: err })
  }
  if (status === 402) {
    return new HarnessError('BILLING', message, { retryable: false, status, provider, cause: err })
  }
  if (status === 400 || status === 404 || status === 422) {
    if (UPSTREAM_UNAVAILABLE_RE.test(message)) {
      return new HarnessError('SERVER', message, { retryable: true, status, retryAfterMs, provider, cause: err })
    }
    if (status !== 404) {
      const code: LlmErrorCode = CONTEXT_LENGTH_RE.test(message) ? 'CONTEXT_LENGTH' : 'BAD_REQUEST'
      return new HarnessError(code, message, { retryable: false, status, provider, cause: err })
    }
  }
  if (status === 408) {
    return new HarnessError('TIMEOUT', message, { retryable: true, status, retryAfterMs, provider, cause: err })
  }
  if (status !== undefined && status >= 500 && status < 600) {
    return new HarnessError('SERVER', message, { retryable: true, status, retryAfterMs, provider, cause: err })
  }

  if (
    (errCode && NETWORK_CODES.has(errCode)) ||
    /fetch failed|econnreset|etimedout|enotfound|econnrefused|epipe|connection error/i.test(message)
  ) {
    const isTimeout =
      errCode === 'ETIMEDOUT' || errCode === 'UND_ERR_CONNECT_TIMEOUT' || /timed?\s*out/i.test(message)
    const enrichedMsg =
      errCode && !message.toUpperCase().includes(errCode.toUpperCase())
        ? `${message} (${errCode})`
        : message
    return new HarnessError(isTimeout ? 'TIMEOUT' : 'TRANSPORT', enrichedMsg, {
      retryable: true,
      provider,
      cause: err
    })
  }

  return new HarnessError('UNKNOWN', message, { retryable: false, status, provider, cause: err })
}
