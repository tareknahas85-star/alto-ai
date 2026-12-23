import { HarnessError, RETRYABLE_CODES, classifyError, type LlmErrorCode } from './errors'

export interface RetryPolicy {
  mode: 'normal' | 'always'
  maxRetries: number
  initialDelayMs: number
  maxDelayMs: number
  jitterRatio: number
  retryableCodes: readonly LlmErrorCode[]
}

export const DEFAULT_RETRY_POLICY: Readonly<RetryPolicy> = Object.freeze({
  mode: 'normal',
  maxRetries: 4,
  initialDelayMs: 500,
  maxDelayMs: 10_000,
  jitterRatio: 0.1,
  retryableCodes: Object.freeze([...RETRYABLE_CODES])
})

const MAX_TIMER_DELAY_MS = 2_147_483_647

export interface BackoffConfig {
  initialDelayMs: number
  maxDelayMs: number
  jitterRatio: number
}

export function resolveBackoff(cfg: Partial<BackoffConfig> = {}): Readonly<BackoffConfig> {
  const initialDelayMs = cfg.initialDelayMs ?? DEFAULT_RETRY_POLICY.initialDelayMs
  const maxDelayMs = cfg.maxDelayMs ?? DEFAULT_RETRY_POLICY.maxDelayMs
  const jitterRatio = cfg.jitterRatio ?? DEFAULT_RETRY_POLICY.jitterRatio

  if (!Number.isFinite(initialDelayMs) || initialDelayMs <= 0 || initialDelayMs > MAX_TIMER_DELAY_MS) {
    throw new RangeError(`initialDelayMs must be a positive finite number <= ${MAX_TIMER_DELAY_MS}`)
  }
  if (!Number.isFinite(maxDelayMs) || maxDelayMs <= 0 || maxDelayMs > MAX_TIMER_DELAY_MS) {
    throw new RangeError(`maxDelayMs must be a positive finite number <= ${MAX_TIMER_DELAY_MS}`)
  }
  if (initialDelayMs > maxDelayMs) {
    throw new RangeError('initialDelayMs must be <= maxDelayMs')
  }
  if (!Number.isFinite(jitterRatio) || jitterRatio < 0 || jitterRatio > 1) {
    throw new RangeError('jitterRatio must be within [0, 1]')
  }
  return Object.freeze({ initialDelayMs, maxDelayMs, jitterRatio })
}

export function computeLocalDelay(
  policy: BackoffConfig,
  attempt: number,
  random: () => number = Math.random
): number {
  const exponent = Math.min(Math.max(attempt - 1, 0), 1024)
  const exponential = Math.min(policy.initialDelayMs * 2 ** exponent, policy.maxDelayMs)
  const jitter = 1 - policy.jitterRatio + 2 * policy.jitterRatio * random()
  return Math.min(exponential * jitter, policy.maxDelayMs)
}

export interface RetryFailure {
  code: LlmErrorCode
  retryAfterMs?: number
  retryable?: boolean
}

export type RetryDecision = { retry: false } | { retry: true; delayMs: number; nextAttemptCount: number }

export function decideRetry(
  failure: RetryFailure,
  policy: RetryPolicy,
  attemptCount: number,
  random: () => number = Math.random
): RetryDecision {
  if (failure.code === 'ABORTED' || failure.retryable === false) return { retry: false }

  if (policy.mode === 'normal') {
    if (!policy.retryableCodes.includes(failure.code)) return { retry: false }
    if (attemptCount >= policy.maxRetries) return { retry: false }
  }

  const nextAttemptCount = attemptCount + 1
  const hint = failure.retryAfterMs
  let delayMs: number

  if (hint !== undefined && Number.isFinite(hint) && hint > 0) {
    if (hint > policy.maxDelayMs) {
      if (policy.mode === 'normal') return { retry: false }
      delayMs = computeLocalDelay(policy, nextAttemptCount, random)
    } else {
      delayMs = hint
    }
  } else {
    delayMs = computeLocalDelay(policy, nextAttemptCount, random)
  }

  return { retry: true, delayMs, nextAttemptCount }
}

export function sleepAbortable(ms: number, signal?: AbortSignal): Promise<void> {
  return new Promise<void>((resolve, reject) => {
    if (signal?.aborted) {
      reject(signal.reason ?? new HarnessError('ABORTED', 'Wait aborted', { retryable: false }))
      return
    }
    const timer = setTimeout(() => {
      if (signal) signal.removeEventListener('abort', onAbort)
      resolve()
    }, ms)
    const onAbort = (): void => {
      clearTimeout(timer)
      reject(signal?.reason ?? new HarnessError('ABORTED', 'Wait aborted', { retryable: false }))
    }
    if (signal) signal.addEventListener('abort', onAbort, { once: true })
  })
}

export interface WithRetryOptions {
  policy?: Partial<RetryPolicy>
  provider?: string
  signal?: AbortSignal
  random?: () => number
  onRetry?: (info: { attempt: number; delayMs: number; error: HarnessError }) => void
}

export async function withRetry<T>(
  op: (attempt: number) => Promise<T>,
  opts: WithRetryOptions = {}
): Promise<T> {
  const backoff = resolveBackoff(opts.policy)
  const policy: RetryPolicy = {
    mode: opts.policy?.mode ?? DEFAULT_RETRY_POLICY.mode,
    maxRetries: opts.policy?.maxRetries ?? DEFAULT_RETRY_POLICY.maxRetries,
    retryableCodes: opts.policy?.retryableCodes ?? DEFAULT_RETRY_POLICY.retryableCodes,
    ...backoff
  }
  const random = opts.random ?? Math.random
  let attemptCount = 0

  for (;;) {
    if (opts.signal?.aborted) {
      throw classifyError(opts.signal.reason ?? new HarnessError('ABORTED', 'Aborted'), opts.provider)
    }
    try {
      return await op(attemptCount + 1)
    } catch (err) {
      const classified = classifyError(err, opts.provider)
      const decision = decideRetry(
        { code: classified.code, retryAfterMs: classified.retryAfterMs, retryable: classified.retryable },
        policy,
        attemptCount,
        random
      )
      if (!decision.retry) throw classified
      attemptCount = decision.nextAttemptCount
      opts.onRetry?.({ attempt: attemptCount, delayMs: decision.delayMs, error: classified })
      await sleepAbortable(decision.delayMs, opts.signal)
    }
  }
}
