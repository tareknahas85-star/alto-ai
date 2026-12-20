import OpenAI from 'openai'
import type { LoopMessage, LoopToolCall } from './compaction'
import { HarnessError, classifyError, type LlmErrorCode } from './errors'
import { sleepAbortable, withRetry, type RetryPolicy } from './retry'
import type { ToolDefinition } from './tools'

export type ProviderPreset = 'openai' | 'anthropic' | 'gemini' | 'deepseek' | 'openrouter' | 'ollama' | 'custom'

export const PROVIDER_PRESETS: Record<ProviderPreset, { label: string; baseURL: string; defaultModel: string; needsKey: boolean }> = {
  openrouter: {
    label: 'OpenRouter',
    baseURL: 'https://openrouter.ai/api/v1',
    defaultModel: 'anthropic/claude-sonnet-4',
    needsKey: true
  },
  deepseek: {
    label: 'DeepSeek',
    baseURL: 'https://api.deepseek.com/v1',
    defaultModel: 'deepseek-chat',
    needsKey: true
  },
  openai: {
    label: 'OpenAI',
    baseURL: 'https://api.openai.com/v1',
    defaultModel: 'gpt-4.1',
    needsKey: true
  },
  anthropic: {
    label: 'Anthropic',
    baseURL: 'https://api.anthropic.com/v1/',
    defaultModel: 'claude-sonnet-4-20250514',
    needsKey: true
  },
  gemini: {
    label: 'Gemini',
    baseURL: 'https://generativelanguage.googleapis.com/v1beta/openai',
    defaultModel: 'gemini-2.5-flash',
    needsKey: true
  },
  ollama: {
    label: 'Ollama (محلي)',
    baseURL: 'http://127.0.0.1:11434/v1',
    defaultModel: 'qwen3:8b',
    needsKey: false
  },
  custom: {
    label: 'Custom (OpenAI-compatible)',
    baseURL: '',
    defaultModel: '',
    needsKey: false
  }
}

export interface ConfiguredProviderProfile {
  id: string
  label: string
  preset: ProviderPreset
  baseURL: string
  apiKey: string
  model: string
  enabled: boolean
  systemRole?: boolean
  streaming?: boolean
  nativeTools?: boolean
}

export interface ProviderCapabilities {
  nativeTools: boolean
  streaming: boolean
  systemRole: boolean
  maxContextTokens: number
}

export interface LlmCompletionRequest {
  model: string
  messages: LoopMessage[]
  tools?: ToolDefinition[]
  temperature?: number
  maxTokens?: number
  onDelta?: (delta: string) => void
}

export interface LlmCompletionResponse {
  text: string
  reasoning?: string
  toolCalls: LoopToolCall[]
  finishReason?: string
  usage?: { promptTokens: number; completionTokens: number }
  model: string
  provider: string
}

export interface LlmProviderAdapter {
  id: string
  name: string
  capabilities: ProviderCapabilities
  complete(req: LlmCompletionRequest, signal?: AbortSignal): Promise<LlmCompletionResponse>
}

function toOpenAIMessages(
  messages: LoopMessage[],
  systemRole: boolean
): OpenAI.Chat.ChatCompletionMessageParam[] {
  let working = messages
  if (!systemRole) {
    const sysParts: string[] = []
    const rest: LoopMessage[] = []
    for (const m of messages) {
      if (m.role === 'system') sysParts.push(m.content)
      else rest.push(m)
    }
    if (sysParts.length > 0) {
      const prefix = `${sysParts.join('\n\n')}\n\n`
      const firstUserIdx = rest.findIndex((m) => m.role === 'user')
      if (firstUserIdx >= 0 && rest[firstUserIdx].role === 'user') {
        rest[firstUserIdx] = { role: 'user', content: `${prefix}${rest[firstUserIdx].content}` }
      } else {
        rest.unshift({ role: 'user', content: prefix.trim() })
      }
      working = rest
    }
  }

  return working.map((m): OpenAI.Chat.ChatCompletionMessageParam => {
    if (m.role === 'system') return { role: 'system', content: m.content }
    if (m.role === 'user') return { role: 'user', content: m.content }
    if (m.role === 'tool') return { role: 'tool', tool_call_id: m.toolCallId, content: m.content }
    if (m.toolCalls?.length) {
      return {
        role: 'assistant',
        content: m.content || null,
        tool_calls: m.toolCalls.map((tc) => ({
          id: tc.id,
          type: 'function' as const,
          function: { name: tc.name, arguments: tc.arguments }
        }))
      }
    }
    return { role: 'assistant', content: m.content }
  })
}

export interface OpenAICompatAdapterOptions {
  id: string
  name: string
  baseURL?: string
  apiKey: string
  timeoutMs?: number
  capabilities?: Partial<ProviderCapabilities>
  client?: OpenAI
}

export class OpenAICompatAdapter implements LlmProviderAdapter {
  readonly id: string
  readonly name: string
  readonly capabilities: ProviderCapabilities
  private readonly client: OpenAI

  constructor(opts: OpenAICompatAdapterOptions) {
    this.id = opts.id
    this.name = opts.name
    this.capabilities = {
      nativeTools: opts.capabilities?.nativeTools ?? true,
      streaming: opts.capabilities?.streaming ?? true,
      systemRole: opts.capabilities?.systemRole ?? true,
      maxContextTokens: opts.capabilities?.maxContextTokens ?? 128_000
    }
    this.client =
      opts.client ??
      new OpenAI({
        baseURL: opts.baseURL || undefined,
        apiKey: opts.apiKey || 'local',
        timeout: opts.timeoutMs ?? 90_000,
        maxRetries: 0
      })
  }

  async complete(req: LlmCompletionRequest, signal?: AbortSignal): Promise<LlmCompletionResponse> {
    const messages = toOpenAIMessages(req.messages, this.capabilities.systemRole)
    const tools: OpenAI.Chat.ChatCompletionTool[] | undefined =
      this.capabilities.nativeTools && req.tools?.length
        ? req.tools.map((t) => ({
            type: 'function' as const,
            function: {
              name: t.name,
              description: t.description,
              parameters: t.parameters as unknown as Record<string, unknown>
            }
          }))
        : undefined

    try {
      if (this.capabilities.streaming) {
        const stream = await this.client.chat.completions.create(
          {
            model: req.model,
            messages,
            ...(tools ? { tools } : {}),
            ...(req.temperature !== undefined ? { temperature: req.temperature } : {}),
            ...(req.maxTokens !== undefined ? { max_tokens: req.maxTokens } : {}),
            stream: true,
            stream_options: { include_usage: true }
          },
          { signal }
        )

        let text = ''
        let reasoning = ''
        let finishReason: string | undefined
        let usage: { promptTokens: number; completionTokens: number } | undefined
        const toolAccum = new Map<number, { id: string; name: string; arguments: string }>()

        for await (const chunk of stream) {
          const choice = chunk.choices?.[0]
          if (choice?.finish_reason) finishReason = choice.finish_reason
          const delta = choice?.delta as
            | {
                content?: string | null
                reasoning_content?: string | null
                tool_calls?: Array<{
                  index?: number
                  id?: string
                  function?: { name?: string; arguments?: string }
                }>
              }
            | undefined

          if (delta?.content) {
            text += delta.content
            req.onDelta?.(delta.content)
          }
          if (delta?.reasoning_content) reasoning += delta.reasoning_content
          if (delta?.tool_calls?.length) {
            for (const tc of delta.tool_calls) {
              const idx = tc.index ?? 0
              const prev = toolAccum.get(idx) ?? { id: tc.id ?? `call_${idx}`, name: '', arguments: '' }
              if (tc.id) prev.id = tc.id
              if (tc.function?.name) prev.name += tc.function.name
              if (tc.function?.arguments) prev.arguments += tc.function.arguments
              toolAccum.set(idx, prev)
            }
          }
          if (chunk.usage) {
            usage = {
              promptTokens: chunk.usage.prompt_tokens ?? 0,
              completionTokens: chunk.usage.completion_tokens ?? 0
            }
          }
        }

        const toolCalls: LoopToolCall[] = [...toolAccum.entries()].sort(([a], [b]) => a - b).map(([, v]) => v)
        if (!text.trim() && toolCalls.length === 0) {
          throw new HarnessError('EMPTY_RESPONSE', `Empty streamed response from ${this.id}:${req.model}`, {
            provider: this.id
          })
        }
        return {
          text,
          ...(reasoning ? { reasoning } : {}),
          toolCalls,
          finishReason,
          usage,
          model: req.model,
          provider: this.id
        }
      }

      const completion = await this.client.chat.completions.create(
        {
          model: req.model,
          messages,
          ...(tools ? { tools } : {}),
          ...(req.temperature !== undefined ? { temperature: req.temperature } : {}),
          ...(req.maxTokens !== undefined ? { max_tokens: req.maxTokens } : {})
        },
        { signal }
      )
      const choice = completion.choices?.[0]
      const msg = choice?.message
      const text = typeof msg?.content === 'string' ? msg.content : ''
      if (text) req.onDelta?.(text)
      const toolCalls: LoopToolCall[] = (msg?.tool_calls ?? [])
        .filter((tc): tc is Extract<typeof tc, { type: 'function' }> => tc.type === 'function')
        .map((tc) => ({ id: tc.id, name: tc.function.name, arguments: tc.function.arguments }))

      if (!text.trim() && toolCalls.length === 0) {
        throw new HarnessError('EMPTY_RESPONSE', `Empty response from ${this.id}:${req.model}`, {
          provider: this.id
        })
      }
      return {
        text,
        toolCalls,
        finishReason: choice?.finish_reason ?? undefined,
        usage: completion.usage
          ? {
              promptTokens: completion.usage.prompt_tokens ?? 0,
              completionTokens: completion.usage.completion_tokens ?? 0
            }
          : undefined,
        model: req.model,
        provider: this.id
      }
    } catch (err) {
      throw classifyError(err, this.id)
    }
  }
}

export interface ProviderCandidate {
  providerId: string
  providerLabel?: string
  model: string
  adapter: LlmProviderAdapter
}

export interface ProviderHealthEntry {
  key: string
  consecutiveFailures: number
  blockedUntil?: number
  lastErrorCode?: LlmErrorCode
  lastErrorMessage?: string
  lastOkAt?: number
}

export type RouterEvent =
  | { type: 'provider/retry'; providerId: string; model: string; attempt: number; delayMs: number; code: LlmErrorCode }
  | { type: 'provider/fallback'; from: string; to: string; code: LlmErrorCode; reason: string }

export interface ProviderRouterOptions {
  maxChainLength?: number
  maxRateLimitWaitMs?: number
  retryPolicy?: Partial<RetryPolicy>
  onEvent?: (ev: RouterEvent) => void
  random?: () => number
  now?: () => number
}

const DEGRADED_SERVER_RE = /degraded|cannot be invoked|not found|no longer available/i

export class ProviderRouter {
  private readonly maxChainLength: number
  private readonly maxRateLimitWaitMs: number
  private readonly retryPolicy?: Partial<RetryPolicy>
  private readonly onEvent?: (ev: RouterEvent) => void
  private readonly random?: () => number
  private readonly now: () => number
  private readonly health = new Map<string, ProviderHealthEntry>()

  constructor(opts: ProviderRouterOptions = {}) {
    this.maxChainLength = opts.maxChainLength ?? 3
    this.maxRateLimitWaitMs = opts.maxRateLimitWaitMs ?? 20_000
    this.retryPolicy = opts.retryPolicy
    this.onEvent = opts.onEvent
    this.random = opts.random
    this.now = opts.now ?? Date.now
  }

  private keyOf(c: { providerId: string; model: string }): string {
    return `${c.providerId}:${c.model}`
  }

  getHealth(): ProviderHealthEntry[] {
    return [...this.health.values()].map((e) => ({ ...e }))
  }

  clearCooldown(key: string): boolean {
    const entry = this.health.get(key)
    if (!entry) return false
    entry.blockedUntil = undefined
    entry.consecutiveFailures = 0
    return true
  }

  clearAllCooldowns(): void {
    this.health.clear()
  }

  private recordOk(key: string): void {
    this.health.set(key, { key, consecutiveFailures: 0, blockedUntil: undefined, lastOkAt: this.now() })
  }

  private recordFailure(key: string, err: HarnessError): void {
    const prev = this.health.get(key)
    const consecutiveFailures = (prev?.consecutiveFailures ?? 0) + 1
    let blockedUntil: number | undefined

    if (err.code === 'AUTH' || err.code === 'BILLING') {
      blockedUntil = this.now() + 5 * 60 * 1000
    } else if (err.code === 'RATE_LIMIT') {
      blockedUntil = this.now() + (err.retryAfterMs && err.retryAfterMs > 0 ? err.retryAfterMs : 15_000)
    } else if (err.code === 'SERVER' && DEGRADED_SERVER_RE.test(err.message)) {
      blockedUntil = this.now() + 5 * 60 * 1000
    } else if (consecutiveFailures >= 2 && err.retryable) {
      blockedUntil = this.now() + 60_000
    }

    this.health.set(key, {
      key,
      consecutiveFailures,
      blockedUntil,
      lastErrorCode: err.code,
      lastErrorMessage: err.message.slice(0, 240),
      lastOkAt: prev?.lastOkAt
    })
  }

  async complete(
    candidates: ProviderCandidate[],
    req: Omit<LlmCompletionRequest, 'model'>,
    opts: { signal?: AbortSignal; onEvent?: (ev: RouterEvent) => void } = {}
  ): Promise<LlmCompletionResponse> {
    if (candidates.length === 0) {
      throw new HarnessError('AUTH', 'No provider configured. Open Settings and add a provider profile.', {
        retryable: false,
        status: 401
      })
    }

    const emit = (ev: RouterEvent): void => {
      this.onEvent?.(ev)
      opts.onEvent?.(ev)
    }

    const reasons: string[] = []
    let lastError: HarnessError | undefined
    let attempted = 0
    let shortestRateLimit: { candidate: ProviderCandidate; key: string; waitMs: number } | null = null

    for (let i = 0; i < candidates.length; i++) {
      const candidate = candidates[i]
      const key = this.keyOf(candidate)
      const entry = this.health.get(key)
      const currentNow = this.now()

      if (entry?.blockedUntil && entry.blockedUntil > currentNow) {
        const waitMs = entry.blockedUntil - currentNow
        reasons.push(`${key}: skipped (cooldown ${Math.ceil(waitMs / 1000)}s after ${entry.lastErrorCode ?? 'ERROR'})`)
        if (entry.lastErrorCode === 'RATE_LIMIT' && (!shortestRateLimit || waitMs < shortestRateLimit.waitMs)) {
          shortestRateLimit = { candidate, key, waitMs }
        }
        continue
      }

      if (attempted >= this.maxChainLength) break
      attempted += 1

      try {
        const res = await withRetry(
          async () => candidate.adapter.complete({ ...req, model: candidate.model }, opts.signal),
          {
            policy: this.retryPolicy,
            provider: candidate.providerId,
            signal: opts.signal,
            random: this.random,
            onRetry: ({ attempt, delayMs, error }) => {
              emit({ type: 'provider/retry', providerId: candidate.providerId, model: candidate.model, attempt, delayMs, code: error.code })
            }
          }
        )
        this.recordOk(key)
        return res
      } catch (err) {
        const classified = classifyError(err, candidate.providerId)
        if (classified.code === 'ABORTED') throw classified
        this.recordFailure(key, classified)
        lastError = classified
        reasons.push(`${key}: [${classified.code}] ${classified.message.slice(0, 180)}`)

        if (classified.code === 'RATE_LIMIT') {
          const updated = this.health.get(key)
          const waitMs = updated?.blockedUntil ? Math.max(0, updated.blockedUntil - this.now()) : 15_000
          if (!shortestRateLimit || waitMs < shortestRateLimit.waitMs) {
            shortestRateLimit = { candidate, key, waitMs }
          }
        }

        if (attempted < this.maxChainLength) {
          const nextCandidate = candidates.slice(i + 1).find((c) => {
            const ne = this.health.get(this.keyOf(c))
            return !(ne?.blockedUntil && ne.blockedUntil > this.now())
          })
          if (nextCandidate) {
            emit({
              type: 'provider/fallback',
              from: key,
              to: this.keyOf(nextCandidate),
              code: classified.code,
              reason: classified.message.slice(0, 140)
            })
          }
        }
      }
    }

    if (shortestRateLimit && shortestRateLimit.waitMs <= this.maxRateLimitWaitMs) {
      const { candidate, key, waitMs } = shortestRateLimit
      emit({
        type: 'provider/retry',
        providerId: candidate.providerId,
        model: candidate.model,
        attempt: 1,
        delayMs: waitMs,
        code: 'RATE_LIMIT'
      })
      await sleepAbortable(waitMs, opts.signal)
      this.clearCooldown(key)
      try {
        const res = await withRetry(
          async () => candidate.adapter.complete({ ...req, model: candidate.model }, opts.signal),
          {
            policy: this.retryPolicy,
            provider: candidate.providerId,
            signal: opts.signal,
            random: this.random,
            onRetry: ({ attempt, delayMs, error }) => {
              emit({ type: 'provider/retry', providerId: candidate.providerId, model: candidate.model, attempt, delayMs, code: error.code })
            }
          }
        )
        this.recordOk(key)
        return res
      } catch (err) {
        const classified = classifyError(err, candidate.providerId)
        if (classified.code === 'ABORTED') throw classified
        this.recordFailure(key, classified)
        lastError = classified
        reasons.push(`${key} (after wait): [${classified.code}] ${classified.message.slice(0, 180)}`)
      }
    }

    throw new HarnessError(
      lastError?.code ?? 'UNKNOWN',
      `All providers failed or were skipped: ${reasons.join(' | ') || 'none available'}`,
      { retryable: false, status: lastError?.status, provider: lastError?.provider, cause: lastError }
    )
  }
}

export function buildCandidatesFromProfiles(
  profiles: ConfiguredProviderProfile[],
  activeId?: string
): ProviderCandidate[] {
  const enabled = profiles.filter((p) => {
    if (!p.enabled || !p.model.trim()) return false
    const presetInfo = PROVIDER_PRESETS[p.preset]
    if (presetInfo?.needsKey && !p.apiKey.trim()) return false
    return true
  })

  const sorted = activeId
    ? [...enabled.filter((p) => p.id === activeId), ...enabled.filter((p) => p.id !== activeId)]
    : enabled

  return sorted.map((p) => {
    const baseURL = (p.baseURL.trim() || PROVIDER_PRESETS[p.preset]?.baseURL || '').replace(/\/+$/, '')
    return {
      providerId: p.id,
      providerLabel: p.label,
      model: p.model.trim(),
      adapter: new OpenAICompatAdapter({
        id: p.id,
        name: p.label,
        baseURL: baseURL || undefined,
        apiKey: p.apiKey.trim() || 'local',
        capabilities: {
          nativeTools: p.nativeTools ?? true,
          streaming: p.streaming ?? true,
          systemRole: p.systemRole ?? true,
          maxContextTokens: p.preset === 'ollama' ? 32_000 : 128_000
        }
      })
    }
  })
}

export async function testProviderProfile(
  profile: ConfiguredProviderProfile,
  signal?: AbortSignal
): Promise<{ ok: boolean; latencyMs: number; reply?: string; code?: string; status?: number; error?: string }> {
  const started = Date.now()
  if (!profile.model.trim()) {
    return { ok: false, latencyMs: 0, code: 'BAD_REQUEST', error: 'Model ID is required.' }
  }
  const baseURL = (profile.baseURL.trim() || PROVIDER_PRESETS[profile.preset]?.baseURL || '').replace(/\/+$/, '')
  if (PROVIDER_PRESETS[profile.preset]?.needsKey && !profile.apiKey.trim()) {
    return { ok: false, latencyMs: 0, code: 'AUTH', error: 'API key is required for this provider.' }
  }
  const adapter = new OpenAICompatAdapter({
    id: profile.id || 'probe',
    name: profile.label || 'Probe',
    baseURL: baseURL || undefined,
    apiKey: profile.apiKey.trim() || 'local',
    timeoutMs: 20_000,
    capabilities: {
      nativeTools: false,
      streaming: false,
      systemRole: profile.systemRole ?? true
    }
  })
  try {
    const res = await adapter.complete(
      {
        model: profile.model.trim(),
        messages: [{ role: 'user', content: 'Reply with exactly: OK' }],
        maxTokens: 8,
        temperature: 0
      },
      signal
    )
    return { ok: true, latencyMs: Date.now() - started, reply: res.text.trim().slice(0, 60) }
  } catch (err) {
    const classified = classifyError(err, profile.id)
    return {
      ok: false,
      latencyMs: Date.now() - started,
      code: classified.code,
      status: classified.status,
      error: classified.message.slice(0, 260)
    }
  }
}
