import OpenAI from 'openai'
import { CliProviderAdapter, detectCliStatuses, detectCliStatusesAsync, type CliEngineKind } from './cli-providers'
import type { LoopMessage, LoopToolCall } from './compaction'
import { HarnessError, classifyError, type LlmErrorCode } from './errors'
import { checkNetworkOnline } from './net-health'
import { OpenAIResponsesAdapter } from './openai-responses'
import type { QuotaLedger } from './quota-ledger'
import { sleepAbortable, withRetry, type RetryPolicy } from './retry'
import type { ToolDefinition } from './tools'

export type ProviderPreset =
  | 'openai'
  | 'anthropic'
  | 'gemini'
  | 'deepseek'
  | 'openrouter'
  | 'apinex'
  | 'nvidia'
  | 'ollama'
  | 'custom'
  | 'cli_claude'
  | 'cli_codex'
  | 'cli_gemini'

export const PROVIDER_PRESETS: Record<ProviderPreset, { label: string; baseURL: string; defaultModel: string; needsKey: boolean }> = {
  openrouter: {
    label: 'OpenRouter',
    baseURL: 'https://openrouter.ai/api/v1',
    defaultModel: 'openrouter/free',
    needsKey: true
  },
  apinex: {
    label: 'APInex',
    baseURL: 'https://api.apinex.bond/v1',
    defaultModel: 'free/deepseek-v4.1-flash',
    needsKey: true
  },
  nvidia: {
    label: 'NVIDIA NIM',
    baseURL: 'https://integrate.api.nvidia.com/v1',
    defaultModel: 'qwen/qwen3-coder-480b-a35b-instruct',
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
    defaultModel: 'gemini-3.5-flash-lite',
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
  },
  cli_claude: {
    label: 'Claude (حساب شخصي)',
    baseURL: 'local-cli',
    defaultModel: 'sonnet',
    needsKey: false
  },
  cli_codex: {
    label: 'ChatGPT Codex (حساب شخصي)',
    baseURL: 'local-cli',
    defaultModel: 'gpt-5.4',
    needsKey: false
  },
  cli_gemini: {
    label: 'Gemini (حساب Google)',
    baseURL: 'local-cli',
    defaultModel: 'gemini-2.5-flash',
    needsKey: false
  }
}

export function cliKindOfPreset(preset: ProviderPreset): CliEngineKind | null {
  if (preset === 'cli_claude') return 'claude'
  if (preset === 'cli_codex') return 'codex'
  if (preset === 'cli_gemini') return 'gemini'
  return null
}

export type ProviderRole = 'auto' | 'fast' | 'coding' | 'planning'
export type ModelCostTier = 'free' | 'account' | 'paid_key'

export interface ConfiguredProviderProfile {
  id: string
  label: string
  preset: ProviderPreset
  baseURL: string
  apiKey: string
  model: string
  enabled: boolean
  autoPool?: boolean
  role?: ProviderRole
  costTier?: ModelCostTier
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

export type EffortLevel = 'low' | 'medium' | 'high'

export interface CliToolStreamEvent {
  phase: 'start' | 'end'
  callId: string
  name: string
  summary?: string
  isError?: boolean
}

export interface LlmCompletionRequest {
  model: string
  messages: LoopMessage[]
  tools?: ToolDefinition[]
  temperature?: number
  maxTokens?: number
  cwd?: string
  effort?: EffortLevel
  permissionMode?: 'smart' | 'strict' | 'auto'
  onDelta?: (delta: string) => void
  onCliToolEvent?: (ev: CliToolStreamEvent) => void
  /** Asked by CLI engines before a command or write; absent means the CLI may not change anything. */
  approveCliTool?: import('./cli-approval').CliToolApprover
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

function isGeminiEndpoint(baseURL?: string, model?: string): boolean {
  return (
    /generativelanguage\.googleapis\.com|aiplatform\.googleapis\.com/i.test(baseURL ?? '') ||
    (model ?? '').toLowerCase().startsWith('gemini-')
  )
}

function isStrictOpenAIOrAnthropic(baseURL?: string): boolean {
  return !baseURL || /api\.openai\.com|api\.anthropic\.com/i.test(baseURL)
}

function isReasoningOrGpt5Model(model: string): boolean {
  const clean = model.trim().replace(/^[^/]+\//, '').toLowerCase()
  return /^(?:o1|o3|o4|gpt-5)(?:[-.]|$)/.test(clean)
}

function isDeepSeekEndpoint(baseURL?: string, model?: string): boolean {
  return /api\.deepseek\.com/i.test(baseURL ?? '') || /deepseek-reasoner/i.test(model ?? '')
}

function mergeExtraContent(
  prev: Record<string, unknown> | undefined,
  next: Record<string, unknown>
): Record<string, unknown> {
  if (!prev) return { ...next }
  const merged: Record<string, unknown> = { ...prev }
  for (const [key, value] of Object.entries(next)) {
    const prevVal = merged[key]
    if (
      prevVal &&
      typeof prevVal === 'object' &&
      !Array.isArray(prevVal) &&
      value &&
      typeof value === 'object' &&
      !Array.isArray(value)
    ) {
      merged[key] = mergeExtraContent(prevVal as Record<string, unknown>, value as Record<string, unknown>)
    } else {
      merged[key] = value
    }
  }
  return merged
}

export interface StreamToolCallDelta {
  index?: number
  id?: string
  function?: { name?: string; arguments?: string }
  extra_content?: Record<string, unknown>
}

interface StreamToolCallSlot {
  orderKey: number
  seq: number
  id: string
  hasExplicitId: boolean
  name: string
  arguments: string
  extraContent?: Record<string, unknown>
}

function isBalancedJsonObject(raw: string): boolean {
  const s = raw.trim()
  if (!s.startsWith('{') || !s.endsWith('}')) return false
  let depth = 0
  let inString = false
  let escaped = false
  for (let i = 0; i < s.length; i++) {
    const ch = s[i]
    if (inString) {
      if (escaped) escaped = false
      else if (ch === '\\') escaped = true
      else if (ch === '"') inString = false
      continue
    }
    if (ch === '"') inString = true
    else if (ch === '{') depth++
    else if (ch === '}') {
      depth--
      if (depth === 0 && i < s.length - 1) return false
    }
  }
  return depth === 0 && !inString
}

/**
 * Accumulates OpenAI-compatible SSE `delta.tool_calls` chunks.
 * Handles both standard chunked streaming (distinct `index` per call) AND
 * Gemini OpenAI-compat parallel calls that reuse `index: 0` (or omit `index`)
 * while emitting distinct `id`s or consecutive complete `{name, arguments}` objects.
 */
export class StreamToolCallAccumulator {
  private readonly slots: StreamToolCallSlot[] = []
  private readonly activeByIndex = new Map<number, number>()

  push(tc: StreamToolCallDelta): void {
    const idx = tc.index ?? 0
    const existingSlotPos = this.activeByIndex.get(idx)
    const current = existingSlotPos !== undefined ? this.slots[existingSlotPos] : undefined

    const incomingId = typeof tc.id === 'string' && tc.id.trim() ? tc.id.trim() : undefined
    const incomingName = tc.function?.name ?? ''
    const incomingArgs = tc.function?.arguments ?? ''

    const startsNewCall =
      !current ||
      (incomingId !== undefined && current.hasExplicitId && incomingId !== current.id) ||
      (incomingName.length > 0 && current.name.length > 0 && current.arguments.trim().length > 0) ||
      (incomingArgs.length > 0 &&
        incomingArgs.trimStart().startsWith('{') &&
        isBalancedJsonObject(current.arguments))

    if (startsNewCall) {
      const seq = this.slots.length
      const slot: StreamToolCallSlot = {
        orderKey: idx,
        seq,
        id: incomingId ?? `call_${idx}_${seq}`,
        hasExplicitId: Boolean(incomingId),
        name: incomingName,
        arguments: incomingArgs,
        ...(tc.extra_content && typeof tc.extra_content === 'object'
          ? { extraContent: mergeExtraContent(undefined, tc.extra_content) }
          : {})
      }
      this.slots.push(slot)
      this.activeByIndex.set(idx, seq)
      return
    }

    if (incomingId && !current.hasExplicitId) {
      current.id = incomingId
      current.hasExplicitId = true
    }
    if (incomingName) current.name += incomingName
    if (incomingArgs) current.arguments += incomingArgs
    if (tc.extra_content && typeof tc.extra_content === 'object') {
      current.extraContent = mergeExtraContent(current.extraContent, tc.extra_content)
    }
  }

  toLoopToolCalls(): LoopToolCall[] {
    return [...this.slots]
      .sort((a, b) => a.orderKey - b.orderKey || a.seq - b.seq)
      .map((v) => ({
        id: v.id,
        name: v.name,
        arguments: v.arguments,
        ...(v.extraContent ? { extraContent: v.extraContent } : {})
      }))
  }
}

function toOpenAIMessages(
  messages: LoopMessage[],
  systemRole: boolean,
  endpointOpts?: { baseURL?: string; model?: string }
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
        const firstUser = rest[firstUserIdx]
        rest[firstUserIdx] = {
          role: 'user',
          content: `${prefix}${firstUser.content}`,
          ...(firstUser.attachments?.length ? { attachments: firstUser.attachments } : {})
        }
      } else {
        rest.unshift({ role: 'user', content: prefix.trim() })
      }
      working = rest
    }
  }

  const gemini = isGeminiEndpoint(endpointOpts?.baseURL, endpointOpts?.model)
  const strict = isStrictOpenAIOrAnthropic(endpointOpts?.baseURL)
  const deepseek = isDeepSeekEndpoint(endpointOpts?.baseURL, endpointOpts?.model)

  return working.map((m): OpenAI.Chat.ChatCompletionMessageParam => {
    if (m.role === 'system') return { role: 'system', content: m.content }
    if (m.role === 'user') {
      if (m.attachments?.length) {
        let fullText = m.content
        const images = m.attachments.filter((a) => a.kind === 'image' && a.data.startsWith('data:image/'))
        for (const att of m.attachments) {
          if (att.kind === 'text') {
            fullText += `\n\n[Attached file: ${att.name}]\n\`\`\`\n${att.data}\n\`\`\``
          }
        }
        if (images.length > 0) {
          return {
            role: 'user',
            content: [
              { type: 'text', text: fullText },
              ...images.map((img) => ({
                type: 'image_url' as const,
                image_url: { url: img.data }
              }))
            ]
          } as OpenAI.Chat.ChatCompletionMessageParam
        }
        return { role: 'user', content: fullText }
      }
      return { role: 'user', content: m.content }
    }
    if (m.role === 'tool') return { role: 'tool', tool_call_id: m.toolCallId, content: m.content }
    if (m.toolCalls?.length) {
      const hasAnyExtra = m.toolCalls.some((tc) => Boolean(tc.extraContent))
      const assistantMsg: Record<string, unknown> = {
        role: 'assistant',
        content: m.content || null,
        tool_calls: m.toolCalls.map((tc, idx) => {
          const out: Record<string, unknown> = {
            id: tc.id,
            type: 'function' as const,
            function: { name: tc.name, arguments: tc.arguments }
          }
          if (tc.extraContent && !strict) {
            out.extra_content = tc.extraContent
          } else if (gemini && !hasAnyExtra && idx === 0) {
            out.extra_content = { google: { thought_signature: 'skip_thought_signature_validator' } }
          }
          return out
        })
      }
      if (m.reasoning && deepseek) {
        assistantMsg.reasoning_content = m.reasoning
      }
      return assistantMsg as unknown as OpenAI.Chat.ChatCompletionMessageParam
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
  private readonly baseURL?: string
  private readonly apiKey: string
  private readonly client: OpenAI

  constructor(opts: OpenAICompatAdapterOptions) {
    this.id = opts.id
    this.name = opts.name
    this.baseURL = opts.baseURL
    this.apiKey = opts.apiKey || 'local'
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
        timeout: opts.timeoutMs ?? 60_000,
        maxRetries: 0
      })
  }

  async complete(req: LlmCompletionRequest, signal?: AbortSignal): Promise<LlmCompletionResponse> {
    // Dynamic dispatch (#14): if req.model is GPT-5 / o-series on api.openai.com, use Responses API even if saved profile defaulted to gpt-4.1
    if (this.baseURL && /api\.openai\.com/i.test(this.baseURL) && isReasoningOrGpt5Model(req.model)) {
      const respAdapter = new OpenAIResponsesAdapter({
        id: this.id,
        name: this.name,
        baseURL: this.baseURL,
        apiKey: this.apiKey,
        capabilities: this.capabilities
      })
      return respAdapter.complete(req, signal)
    }
    const messages = toOpenAIMessages(req.messages, this.capabilities.systemRole, {
      baseURL: this.baseURL,
      model: req.model
    })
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
      const useMaxCompletion = isReasoningOrGpt5Model(req.model)
      const tokenParam =
        req.maxTokens !== undefined
          ? useMaxCompletion
            ? { max_completion_tokens: req.maxTokens }
            : { max_tokens: req.maxTokens }
          : {}
      const tempParam =
        !useMaxCompletion && req.temperature !== undefined ? { temperature: req.temperature } : {}

      if (this.capabilities.streaming) {
        const stream = await this.client.chat.completions.create(
          {
            model: req.model,
            messages,
            ...(tools ? { tools } : {}),
            ...tempParam,
            ...tokenParam,
            stream: true,
            stream_options: { include_usage: true }
          } as OpenAI.Chat.ChatCompletionCreateParamsStreaming,
          { signal }
        )

        let text = ''
        let reasoning = ''
        let deltaExtraContent: Record<string, unknown> | undefined
        let finishReason: string | undefined
        let usage: { promptTokens: number; completionTokens: number } | undefined
        const toolAccum = new StreamToolCallAccumulator()

        for await (const chunk of stream) {
          const choice = chunk.choices?.[0]
          if (choice?.finish_reason) finishReason = choice.finish_reason
          const delta = choice?.delta as
            | {
                content?: string | null
                reasoning_content?: string | null
                reasoning?: string | null
                extra_content?: Record<string, unknown>
                tool_calls?: StreamToolCallDelta[]
              }
            | undefined

          if (delta?.content) {
            text += delta.content
            req.onDelta?.(delta.content)
          }
          const deltaReasoning = delta?.reasoning_content ?? delta?.reasoning
          if (deltaReasoning) reasoning += deltaReasoning
          if (delta?.extra_content && typeof delta.extra_content === 'object') {
            deltaExtraContent = mergeExtraContent(deltaExtraContent, delta.extra_content)
          }
          if (delta?.tool_calls?.length) {
            for (const tc of delta.tool_calls) {
              toolAccum.push(tc)
            }
          }
          if (chunk.usage) {
            usage = {
              promptTokens: chunk.usage.prompt_tokens ?? 0,
              completionTokens: chunk.usage.completion_tokens ?? 0
            }
          }
        }

        const toolCalls = toolAccum.toLoopToolCalls()
        if (deltaExtraContent && toolCalls.length > 0 && !toolCalls[0].extraContent) {
          toolCalls[0].extraContent = deltaExtraContent
        }
        if (!text.trim() && !reasoning.trim() && toolCalls.length === 0) {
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
          ...tempParam,
          ...tokenParam
        } as OpenAI.Chat.ChatCompletionCreateParamsNonStreaming,
        { signal }
      )
      const choice = completion.choices?.[0]
      const msg = choice?.message
      const text = typeof msg?.content === 'string' ? msg.content : ''
      const msgWithReasoning = msg as { reasoning_content?: string | null; reasoning?: string | null } | undefined
      const reasoningRaw = msgWithReasoning?.reasoning_content ?? msgWithReasoning?.reasoning
      const reasoning = typeof reasoningRaw === 'string' && reasoningRaw ? reasoningRaw : undefined
      if (text) req.onDelta?.(text)
      const toolCalls: LoopToolCall[] = (msg?.tool_calls ?? [])
        .filter((tc): tc is Extract<typeof tc, { type: 'function' }> => tc.type === 'function')
        .map((tc) => {
          const extra = (tc as { extra_content?: Record<string, unknown> }).extra_content
          return {
            id: tc.id,
            name: tc.function.name,
            arguments: tc.function.arguments,
            ...(extra && typeof extra === 'object' ? { extraContent: extra } : {})
          }
        })

      if (!text.trim() && !reasoning?.trim() && toolCalls.length === 0) {
        throw new HarnessError('EMPTY_RESPONSE', `Empty response from ${this.id}:${req.model}`, {
          provider: this.id
        })
      }
      return {
        text,
        ...(reasoning ? { reasoning } : {}),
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
  lastLatencyMs?: number
}

export type RouterEvent =
  | { type: 'provider/retry'; providerId: string; model: string; attempt: number; delayMs: number; code: LlmErrorCode }
  | { type: 'provider/fallback'; from: string; to: string; code: LlmErrorCode; reason: string }

export interface ProviderRouterOptions {
  maxChainLength?: number
  maxRateLimitWaitMs?: number
  retryPolicy?: Partial<RetryPolicy>
  quotaLedger?: QuotaLedger
  onEvent?: (ev: RouterEvent) => void
  random?: () => number
  now?: () => number
}

function withActiveModelIdentity(messages: LoopMessage[], candidate: ProviderCandidate): LoopMessage[] {
  const note = `[ACTIVE RUNTIME MODEL]\nYou are currently running as model "${candidate.model}" via provider "${candidate.providerLabel ?? candidate.providerId}". Earlier messages in this conversation may have been generated by a DIFFERENT model. If the user asks which model you are, ALWAYS report "${candidate.model}" and NEVER claim to be a model from an earlier assistant turn.`
  const sysIdx = messages.findIndex((m) => m.role === 'system')
  if (sysIdx >= 0) {
    return messages.map((m, idx) =>
      idx === sysIdx ? { ...m, content: `${m.content}\n\n${note}` } : m
    )
  }
  return [{ role: 'system', content: note }, ...messages]
}

const DEGRADED_SERVER_RE = /degraded|cannot be invoked|not found|no longer available/i

export class ProviderRouter {
  private readonly maxChainLength: number
  private readonly maxRateLimitWaitMs: number
  private readonly retryPolicy?: Partial<RetryPolicy>
  private readonly quotaLedger?: QuotaLedger
  private readonly onEvent?: (ev: RouterEvent) => void
  private readonly random?: () => number
  private readonly now: () => number
  private readonly health = new Map<string, ProviderHealthEntry>()

  constructor(opts: ProviderRouterOptions = {}) {
    this.maxChainLength = opts.maxChainLength ?? 6
    this.maxRateLimitWaitMs = opts.maxRateLimitWaitMs ?? 20_000
    this.retryPolicy = opts.retryPolicy
    this.quotaLedger = opts.quotaLedger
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

  private recordOk(key: string, latencyMs?: number): void {
    this.health.set(key, {
      key,
      consecutiveFailures: 0,
      blockedUntil: undefined,
      lastOkAt: this.now(),
      ...(latencyMs !== undefined ? { lastLatencyMs: latencyMs } : {})
    })
  }

  private recordFailure(key: string, err: HarnessError): void {
    const prev = this.health.get(key)
    const consecutiveFailures = (prev?.consecutiveFailures ?? 0) + 1
    let blockedUntil: number | undefined

    if (err.code === 'AUTH' || err.code === 'BILLING') {
      blockedUntil = this.now() + 5 * 60 * 1000
    } else if (err.code === 'RATE_LIMIT') {
      blockedUntil = this.now() + (err.retryAfterMs && err.retryAfterMs > 0 ? err.retryAfterMs : 60_000)
    } else if (err.code === 'TIMEOUT') {
      blockedUntil = this.now() + 2 * 60 * 1000
    } else if (err.code === 'TRANSPORT' && (!err.retryable || /econnrefused|connection refused|proxy|firewall/i.test(err.message))) {
      blockedUntil = this.now() + 5 * 60 * 1000
    } else if (err.code === 'SERVER' && !err.retryable && key.startsWith('__cli_')) {
      blockedUntil = this.now() + 2 * 60 * 1000
    } else if (err.code === 'SERVER' && DEGRADED_SERVER_RE.test(err.message)) {
      blockedUntil = this.now() + 5 * 60 * 1000
    } else if (consecutiveFailures >= 2 && err.retryable) {
      blockedUntil = this.now() + 60_000
    }

    const shouldRecordTransportOrCliServer =
      blockedUntil !== undefined &&
      (err.code === 'TRANSPORT' || (err.code === 'SERVER' && !err.retryable && key.startsWith('__cli_')))

    // A model the vendor no longer serves would otherwise stay the "strongest" pick forever.
    const retired = err.status === 404 && /no longer available|not[ _]found|does not exist|decommissioned|deprecated/i.test(err.message)
    if (retired && this.quotaLedger) {
      const colonIdx = key.indexOf(':')
      this.quotaLedger.recordLimit({
        key,
        accountId: colonIdx > 0 ? key.slice(0, colonIdx) : key,
        modelId: colonIdx > 0 ? key.slice(colonIdx + 1) : undefined,
        kind: 'week',
        source: 'provider',
        reason: err.message
      })
    }

    if (
      this.quotaLedger &&
      (err.code === 'RATE_LIMIT' || err.code === 'BILLING' || err.code === 'AUTH' || shouldRecordTransportOrCliServer)
    ) {
      const colonIdx = key.indexOf(':')
      const accountId = colonIdx > 0 ? key.slice(0, colonIdx) : key
      const modelId = colonIdx > 0 ? key.slice(colonIdx + 1) : undefined
      const kind =
        err.code === 'AUTH' || shouldRecordTransportOrCliServer
          ? 'auth'
          : err.code === 'BILLING'
            ? 'credits'
            : /week|weekly/i.test(err.message)
              ? 'week'
              : /day|daily|tomorrow/i.test(err.message)
                ? 'day'
                : 'minute'
      // Only pass provider-supplied retryAfterMs; for day/week/credits without Retry-After,
      // pass undefined so QuotaLedger applies its full default reset window (24h / 7d / 6h) instead of 60s.
      const resetsAt = shouldRecordTransportOrCliServer
        ? blockedUntil
        : err.retryAfterMs && err.retryAfterMs > 0
          ? this.now() + err.retryAfterMs
          : kind === 'day' || kind === 'week' || kind === 'credits'
            ? undefined
            : blockedUntil
      this.quotaLedger.recordLimit({
        key,
        accountId,
        modelId,
        kind,
        resetsAt,
        source: err.retryAfterMs && !shouldRecordTransportOrCliServer ? 'provider' : 'estimate',
        reason: err.message
      })
      // Block the entire virtual CLI account on account-level failures so we never waste minutes retrying sibling aliases.
      const isAccountLevelCliFail =
        key.startsWith('__cli_') &&
        (err.code === 'AUTH' ||
          err.code === 'BILLING' ||
          (err.code === 'RATE_LIMIT' && /usage limit|week|day|spending cap/i.test(err.message)) ||
          (err.code === 'TRANSPORT' && (!err.retryable || /econnrefused|connection refused|proxy/i.test(err.message))))
      if (isAccountLevelCliFail && accountId !== key) {
        this.quotaLedger.recordLimit({
          key: accountId,
          accountId,
          kind,
          resetsAt,
          source: err.retryAfterMs && !shouldRecordTransportOrCliServer ? 'provider' : 'estimate',
          reason: err.message
        })
      }
    }

    this.health.set(key, {
      key,
      consecutiveFailures,
      blockedUntil,
      lastErrorCode: err.code,
      lastErrorMessage: err.message.slice(0, 240),
      lastOkAt: prev?.lastOkAt,
      lastLatencyMs: prev?.lastLatencyMs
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

      if (this.quotaLedger && !this.quotaLedger.isOpen({ key, accountId: candidate.providerId }, currentNow)) {
        const rec = this.quotaLedger.getActiveRecord({ key, accountId: candidate.providerId }, currentNow)
        const waitMs = rec ? Math.max(0, rec.resetsAt - currentNow) : 60_000
        reasons.push(`${key}: skipped (quota ledger ${rec?.kind ?? 'limit'}, resets in ${Math.ceil(waitMs / 1000)}s)`)
        continue
      }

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

      const hasFallback =
        attempted < this.maxChainLength &&
        candidates.slice(i + 1).some((c) => {
          const ne = this.health.get(this.keyOf(c))
          return !(ne?.blockedUntil && ne.blockedUntil > this.now())
        })
      const effectivePolicy =
        this.retryPolicy ??
        (hasFallback
          ? {
              maxRetries: 1,
              initialDelayMs: 300,
              maxDelayMs: 1_000,
              retryableCodes: ['EMPTY_RESPONSE', 'TRANSPORT'] as readonly LlmErrorCode[]
            }
          : undefined)

      const callStart = this.now()
      try {
        const res = await withRetry(
          async () =>
            candidate.adapter.complete(
              { ...req, model: candidate.model, messages: withActiveModelIdentity(req.messages, candidate) },
              opts.signal
            ),
          {
            policy: effectivePolicy,
            provider: candidate.providerId,
            signal: opts.signal,
            random: this.random,
            onRetry: ({ attempt, delayMs, error }) => {
              emit({ type: 'provider/retry', providerId: candidate.providerId, model: candidate.model, attempt, delayMs, code: error.code })
            }
          }
        )
        this.recordOk(key, Math.max(0, this.now() - callStart))
        return res
      } catch (err) {
        let classified = classifyError(err, candidate.providerId)
        if (classified.code === 'ABORTED') {
          if (opts.signal?.aborted) throw classified
          classified = new HarnessError('TIMEOUT', classified.message || 'Provider request timed out', {
            retryable: true,
            provider: candidate.providerId,
            cause: err
          })
        }
        // Critical #10: never retry or fail over after a CLI timed out mid-mutation
        if (classified.code === 'TIMEOUT' && classified.retryable === false) {
          this.recordFailure(key, classified)
          throw classified
        }
        // Distinguish user offline network from individual provider outage (ن7).
        // ECONNREFUSED means a host/port actively refused the connection (e.g. closed local proxy / Ollama),
        // never "user offline".
        const isLocalRefusedErr =
          /econnrefused|connection refused/i.test(classified.message) ||
          (key.startsWith('__cli_') && /127\.0\.0\.1|localhost|proxy/i.test(classified.message))
        if (classified.code === 'TRANSPORT' && !isLocalRefusedErr) {
          const online = await checkNetworkOnline()
          if (!online) {
            throw new HarnessError('TRANSPORT', 'لا يوجد اتصال بالإنترنت حالياً — لم يتم تعطيل النماذج.', {
              retryable: false,
              provider: candidate.providerId,
              cause: err
            })
          }
        }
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
          async () =>
            candidate.adapter.complete(
              { ...req, model: candidate.model, messages: withActiveModelIdentity(req.messages, candidate) },
              opts.signal
            ),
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
        let classified = classifyError(err, candidate.providerId)
        if (classified.code === 'ABORTED') {
          if (opts.signal?.aborted) throw classified
          classified = new HarnessError('TIMEOUT', classified.message || 'Provider request timed out', {
            retryable: true,
            provider: candidate.providerId,
            cause: err
          })
        }
        // Critical #10: never retry or fail over after a CLI timed out mid-mutation
        if (classified.code === 'TIMEOUT' && classified.retryable === false) {
          this.recordFailure(key, classified)
          throw classified
        }
        // Distinguish user offline network from individual provider outage (ن7).
        // ECONNREFUSED means a host/port actively refused the connection (e.g. closed local proxy / Ollama),
        // never "user offline".
        const isLocalRefusedErr =
          /econnrefused|connection refused/i.test(classified.message) ||
          (key.startsWith('__cli_') && /127\.0\.0\.1|localhost|proxy/i.test(classified.message))
        if (classified.code === 'TRANSPORT' && !isLocalRefusedErr) {
          const online = await checkNetworkOnline()
          if (!online) {
            throw new HarnessError('TRANSPORT', 'لا يوجد اتصال بالإنترنت حالياً — لم يتم تعطيل النماذج.', {
              retryable: false,
              provider: candidate.providerId,
              cause: err
            })
          }
        }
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

export function createAdapterForProfile(p: ConfiguredProviderProfile): LlmProviderAdapter {
  const cliKind = cliKindOfPreset(p.preset)
  if (cliKind) {
    return new CliProviderAdapter({ id: p.id, name: p.label, kind: cliKind })
  }
  const baseURL = (p.baseURL.trim() || PROVIDER_PRESETS[p.preset]?.baseURL || '').replace(/\/+$/, '')
  if (p.preset === 'openai' && /api\.openai\.com/i.test(baseURL) && isReasoningOrGpt5Model(p.model)) {
    return new OpenAIResponsesAdapter({
      id: p.id,
      name: p.label,
      baseURL: baseURL || 'https://api.openai.com/v1',
      apiKey: p.apiKey.trim()
    })
  }
  return new OpenAICompatAdapter({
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

  return sorted.map((p) => ({
    providerId: p.id,
    providerLabel: p.label,
    model: p.model.trim(),
    adapter: createAdapterForProfile(p)
  }))
}

export async function testProviderProfile(
  profile: ConfiguredProviderProfile,
  signal?: AbortSignal
): Promise<{ ok: boolean; latencyMs: number; reply?: string; code?: string; status?: number; error?: string }> {
  const started = Date.now()
  if (!profile.model.trim()) {
    return { ok: false, latencyMs: 0, code: 'BAD_REQUEST', error: 'Model ID is required.' }
  }
  const cliKind = cliKindOfPreset(profile.preset)
  if (cliKind) {
    const adapter = new CliProviderAdapter({ id: profile.id || 'probe', name: profile.label || cliKind, kind: cliKind })
    try {
      const res = await adapter.complete(
        {
          model: profile.model.trim(),
          messages: [{ role: 'user', content: 'Reply with exactly: OK' }],
          maxTokens: 64
        },
        signal
      )
      return { ok: true, latencyMs: Date.now() - started, reply: res.text.trim().slice(0, 60) || 'OK' }
    } catch (err) {
      const classified = classifyError(err, profile.id)
      return {
        ok: false,
        latencyMs: Date.now() - started,
        code: classified.code,
        status: classified.status,
        error: classified.message.slice(0, 420)
      }
    }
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
    timeoutMs: 35_000,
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
        maxTokens: 128,
        temperature: 0
      },
      signal
    )
    return {
      ok: true,
      latencyMs: Date.now() - started,
      reply: (res.text.trim() || res.reasoning?.trim() || 'OK').slice(0, 60)
    }
  } catch (err) {
    const classified = classifyError(err, profile.id)
    return {
      ok: false,
      latencyMs: Date.now() - started,
      code: classified.code,
      status: classified.status,
      error: classified.message.slice(0, 420)
    }
  }
}

export const GEMINI_NOT_CHAT_RE =
  /gemini-2\.5-flash-lite|computer-use|transcribe|embed|imagen|veo|aqa|bison|gecko|tts|audio|live|robotics|deep-research|learnlm|decision|nano-banana|image|gemma-3-(1|4|12)b|-exp\b|experimental/i

const NVIDIA_NOT_CHAT =
  /starcoder|gemma-3-(1|4|12)b|detector|calibration|ising|-e4b|embed|rerank|retriev|guard|safety|reward|-vl\b|vl-|clip|parse|whisper|tts|riva|canary|parakeet|image|diffusion|flux|sdxl|stable|cosmos|gliner|nemoguard|content-safety|topic-control|jailbreak|segment|ocr|paddle|bge|e5-|arctic-embed|nv-embed|nvclip|fuyu|neva|kosmos|deplot|audio|speech|translate|sana|trellis|usdcode|molmim|genmol|diffdock|esm|alphafold|boltz|evo2|proteinmpnn|rfdiffusion/i

const NVIDIA_PREFERRED = [
  'qwen/qwen3-coder-480b-a35b-instruct',
  'deepseek-ai/deepseek-v3.1',
  'moonshotai/kimi-k2-instruct',
  'meta/llama-3.3-70b-instruct',
  'nvidia/llama-3.3-nemotron-super-49b-v1.5',
  'openai/gpt-oss-120b',
  'nvidia/nemotron-3-ultra-550b-a55b'
]

export function filterNvidiaChatModels(ids: string[]): string[] {
  const unique = [...new Set(ids.map((s) => s.trim()).filter(Boolean))]
  const pref = NVIDIA_PREFERRED.filter((m) => unique.includes(m))
  const rest = unique
    .filter((m) => !NVIDIA_PREFERRED.includes(m) && !NVIDIA_NOT_CHAT.test(m))
    .sort((a, b) => a.localeCompare(b))
  return [...pref, ...rest]
}

export interface ProviderModelEntry {
  id: string
  displayName?: string
  isFree: boolean
  costTier?: ModelCostTier
  tier?: 'free' | 'paid' | 'account' | 'key'
  supportsTools?: boolean
}

const KNOWN_DISPLAY_NAMES: Record<string, string> = {
  opus: 'Claude Opus 4.6',
  sonnet: 'Claude Sonnet 4.6',
  haiku: 'Claude Haiku 4.5',
  'deepseek-chat': 'DeepSeek V3 (Chat)',
  'deepseek-reasoner': 'DeepSeek R1 (Reasoner)',
  'openrouter/free': 'OpenRouter Auto Free'
}

export function formatModelDisplayName(id: string, preset?: ProviderPreset): string {
  const clean = id.replace(/^models\//, '').trim()
  if (!clean) return ''
  const lower = clean.toLowerCase()
  if (KNOWN_DISPLAY_NAMES[lower]) return KNOWN_DISPLAY_NAMES[lower]
  if (preset === 'cli_claude' && KNOWN_DISPLAY_NAMES[lower]) return KNOWN_DISPLAY_NAMES[lower]

  // Strip provider prefix like "free/" or "anthropic/" for cleaner label
  const short = clean.replace(/^(free|openai|anthropic|google|deepseek|meta-llama|qwen)\//i, '').replace(/:free$/i, '')
  return short
    .replace(/claude-([a-z]+)-(\d+)-(\d+)(?:-\d{8})?/i, (_m, fam: string, maj: string, min: string) =>
      `Claude ${fam[0].toUpperCase()}${fam.slice(1).toLowerCase()} ${maj}.${min}`
    )
    .split('-')
    .map((tok) => {
      if (!tok) return tok
      if (/^gpt$/i.test(tok)) return 'GPT'
      if (/^r1$/i.test(tok)) return 'R1'
      if (/^deepseek$/i.test(tok)) return 'DeepSeek'
      if (/^gemini$/i.test(tok)) return 'Gemini'
      if (/^qwen(\d*)$/i.test(tok)) return tok.replace(/^qwen/i, 'Qwen')
      if (/^llama$/i.test(tok)) return 'Llama'
      if (/^v\d+(\.\d+)?$/i.test(tok)) return tok.toUpperCase()
      if (/^\d+(\.\d+)*$/.test(tok)) return tok
      return tok[0].toUpperCase() + tok.slice(1)
    })
    .join(' ')
    .replace(/\s+/g, ' ')
    .trim()
}

function modelFamilyKeyAndRank(id: string): { family: string; rank: number; versionScore: number; isStable: boolean } {
  const lower = id.replace(/^models\//, '').toLowerCase()
  // Extract major.minor version if present (e.g., gemini-3.8-flash -> 3.08, claude-opus-4-6 -> 4.06)
  const verDash = lower.match(/(?:gemini|gpt|claude-[a-z]+|deepseek-v|qwen)-?(\d+)(?:[.-](\d{1,2}))?/i)
  const maj = verDash ? Number(verDash[1]) : 0
  const min = verDash?.[2] ? Number(verDash[2]) : 0
  const versionScore = maj * 100 + min
  const hasDate = /-(20\d{2})(?:-?\d{2})(?:-?\d{2})?\b|-\d{8}\b|-\d{4}\b/.test(lower)
  const hasPreview = /-preview\b|-exp\b|-rc\b/.test(lower)
  const isStable = !hasDate && !hasPreview && !/-00\d$/.test(lower)
  const isLatestAlias = /-latest$/.test(lower)

  let family = lower
    .replace(/-(20\d{2})(?:-?\d{2})?(?:-?\d{2})?\b/g, '')
    .replace(/-\d{8}\b/g, '')
    .replace(/-\d{3}$/g, '')
    .replace(/-preview\b/g, '')
    .replace(/-customtools\b/g, '')
  if (lower.startsWith('gemini-')) {
    family = family.replace(/^gemini-\d+(?:\.\d+)?-/, 'gemini-')
  }
  const rank = (isStable ? 100 : 0) + (isLatestAlias ? 50 : 0) + versionScore * 2 + (hasDate ? -20 : 0)
  return { family, rank, versionScore, isStable }
}

/**
 * Keeps only the latest versions of each model family and drops retired generations,
 * while always preserving `preserveId` if specified.
 */
export function keepLatestModelVersions(
  entries: ProviderModelEntry[],
  preset: ProviderPreset,
  preserveId?: string
): ProviderModelEntry[] {
  const preserve = preserveId?.trim().toLowerCase()
  const filtered = entries.filter((e) => {
    const lower = e.id.toLowerCase()
    if (preserve && lower === preserve) return true
    if (preset === 'gemini') {
      if (/^gemini-1(\.|-)/.test(lower) || /^gemini-2\.0\b/.test(lower) || lower === 'gemini-2.5-flash-lite') {
        return false
      }
      if (GEMINI_NOT_CHAT_RE.test(lower)) return false
    }
    if (/^gpt-3\.5/i.test(lower)) return false
    return true
  })

  if (preset === 'gemini') {
    const hasGemini3Or4 = filtered.some((e) => /^gemini-(3|4)(\.|-)/.test(e.id.toLowerCase()))
    const bestByFamily = new Map<string, { entry: ProviderModelEntry; rank: number; versionScore: number }>()
    const kept: ProviderModelEntry[] = []

    for (const e of filtered) {
      const lower = e.id.toLowerCase()
      const info = modelFamilyKeyAndRank(e.id)
      // Drop 2.5 when 3.x/4.x exists in the same family, unless explicitly preserved
      if (hasGemini3Or4 && /^gemini-2\.5-/.test(lower) && lower !== preserve) {
        continue
      }
      const prev = bestByFamily.get(info.family)
      if (!prev || info.rank > prev.rank) {
        bestByFamily.set(info.family, { entry: e, rank: info.rank, versionScore: info.versionScore })
      }
    }
    for (const v of bestByFamily.values()) kept.push(v.entry)
    // Always preserve pinned model
    if (preserve && !kept.some((e) => e.id.toLowerCase() === preserve)) {
      const found = filtered.find((e) => e.id.toLowerCase() === preserve)
      if (found) kept.unshift(found)
    }
    return kept.sort((a, b) => {
      const ra = modelFamilyKeyAndRank(a.id).versionScore
      const rb = modelFamilyKeyAndRank(b.id).versionScore
      if (rb !== ra) return rb - ra
      return a.id.localeCompare(b.id)
    })
  }

  // Collapse dated duplicate snapshots for Anthropic / OpenAI / DeepSeek / custom
  if (preset === 'anthropic' || preset === 'openai' || preset === 'deepseek') {
    const bestByFamily = new Map<string, { entry: ProviderModelEntry; rank: number }>()
    for (const e of filtered) {
      const info = modelFamilyKeyAndRank(e.id)
      const prev = bestByFamily.get(info.family)
      if (!prev || info.rank > prev.rank) bestByFamily.set(info.family, { entry: e, rank: info.rank })
    }
    const kept = [...bestByFamily.values()].map((v) => v.entry)
    if (preserve && !kept.some((e) => e.id.toLowerCase() === preserve)) {
      const found = filtered.find((e) => e.id.toLowerCase() === preserve)
      if (found) kept.unshift(found)
    }
    return kept
  }

  return filtered
}

function dedupeCapEntries(entries: ProviderModelEntry[], cap: number = 1000): ProviderModelEntry[] {
  const out: ProviderModelEntry[] = []
  const seen = new Set<string>()
  for (const entry of entries) {
    const id = entry.id.trim()
    if (!id || seen.has(id)) continue
    seen.add(id)
    out.push({ ...entry, id })
    if (out.length >= cap) break
  }
  return out
}

function extractModelArray(payload: unknown): unknown[] {
  if (Array.isArray(payload)) return payload
  if (payload && typeof payload === 'object') {
    const rec = payload as { data?: unknown; models?: unknown }
    if (Array.isArray(rec.data)) return rec.data
    if (Array.isArray(rec.models)) return rec.models
  }
  return []
}

function parseModelEntries(payload: unknown, preset: ProviderPreset): ProviderModelEntry[] {
  const items = extractModelArray(payload)
  const out: ProviderModelEntry[] = []
  for (const item of items) {
    if (typeof item === 'string') {
      const id = item.trim()
      if (!id) continue
      out.push({
        id,
        isFree:
          preset === 'nvidia' ||
          preset === 'ollama' ||
          /:free$/i.test(id) ||
          /^free\//i.test(id) ||
          id === 'openrouter/free'
      })
      continue
    }
    if (!item || typeof item !== 'object') continue
    const rec = item as {
      id?: unknown
      name?: unknown
      allowFree?: unknown
      dollarsPer1M?: unknown
      outputDollarsPer1M?: unknown
      health?: unknown
      supportsTools?: unknown
      pricing?: { prompt?: unknown; completion?: unknown }
    }
    const rawId = typeof rec.id === 'string' && rec.id.trim() ? rec.id.trim() : typeof rec.name === 'string' ? rec.name.trim() : ''
    if (!rawId) continue
    if (typeof rec.health === 'string' && /^(down|offline|dead)$/i.test(rec.health)) continue

    let isFree =
      preset === 'nvidia' ||
      preset === 'ollama' ||
      preset === 'gemini' ||
      /:free$/i.test(rawId) ||
      rawId === 'openrouter/free'

    if (preset === 'apinex') {
      if (rec.allowFree !== undefined || rec.dollarsPer1M !== undefined) {
        const inCost = rec.dollarsPer1M === undefined ? 1 : Number(rec.dollarsPer1M)
        const outCost = rec.outputDollarsPer1M === undefined ? 0 : Number(rec.outputDollarsPer1M)
        isFree = rec.allowFree === true && Number.isFinite(inCost) && inCost === 0 && Number.isFinite(outCost) && outCost === 0
      } else {
        isFree = /^free\//i.test(rawId)
      }
    } else if (preset === 'openrouter' && rec.pricing) {
      const p = Number(rec.pricing.prompt)
      const c = Number(rec.pricing.completion)
      if (Number.isFinite(p) && Number.isFinite(c) && p === 0 && c === 0) isFree = true
    } else if (preset !== 'nvidia' && preset !== 'ollama' && preset !== 'gemini' && /^free\//i.test(rawId)) {
      isFree = true
    }
    out.push({
      id: rawId,
      isFree,
      ...(typeof rec.supportsTools === 'boolean' ? { supportsTools: rec.supportsTools } : {})
    })
  }
  return out
}

export async function listProviderModels(
  profile: ConfiguredProviderProfile,
  signal?: AbortSignal
): Promise<{ ok: boolean; models: string[]; entries: ProviderModelEntry[]; latencyMs: number; error?: string }> {
  const started = Date.now()
  const cliKind = cliKindOfPreset(profile.preset)
  if (cliKind) {
    const cliList = await detectCliStatusesAsync(true).catch(() => detectCliStatuses(false))
    const found = cliList.find((s) => s.kind === cliKind)
    const cliEntries = found?.modelEntries
    const entries: ProviderModelEntry[] = cliEntries?.length
      ? cliEntries.map((m) => ({
          id: m.id,
          displayName: m.displayName,
          isFree: true,
          tier: 'account',
          supportsTools: true
        }))
      : (found?.models ?? (profile.model.trim() ? [profile.model.trim()] : [])).map((id) => ({
          id,
          displayName: formatModelDisplayName(id, profile.preset),
          isFree: true,
          tier: 'account',
          supportsTools: true
        }))
    return {
      ok: Boolean(found?.installed),
      models: entries.map((e) => e.id),
      entries,
      latencyMs: Date.now() - started,
      ...(found?.installed ? {} : { error: `CLI "${cliKind}" is not installed.` })
    }
  }
  const baseURL = (profile.baseURL.trim() || PROVIDER_PRESETS[profile.preset]?.baseURL || '').replace(/\/+$/, '')
  const apiKey = profile.apiKey.trim()

  if (!baseURL) {
    return { ok: false, models: [], entries: [], latencyMs: 0, error: 'Base URL is required.' }
  }
  if (PROVIDER_PRESETS[profile.preset]?.needsKey && !apiKey && profile.preset !== 'apinex') {
    return { ok: false, models: [], entries: [], latencyMs: 0, error: 'API key is required to list models.' }
  }

  const timeoutSignal = AbortSignal.timeout(15_000)
  const fetchSignal = signal ? AbortSignal.any([signal, timeoutSignal]) : timeoutSignal

  const headers: Record<string, string> = { accept: 'application/json' }
  if (apiKey) {
    headers.authorization = `Bearer ${apiKey}`
    if (profile.preset === 'anthropic') {
      headers['x-api-key'] = apiKey
      headers['anthropic-version'] = '2023-06-01'
    }
  }

  try {
    if (profile.preset === 'apinex') {
      try {
        const pubRes = await fetch('https://apinex.bond/api/public/models', { signal: fetchSignal })
        if (pubRes.ok) {
          const parsed = parseModelEntries(await pubRes.json(), 'apinex')
          const sorted = [...parsed].sort((a, b) => {
            const sa = (a.isFree ? 2 : 0) + (a.supportsTools ? 1 : 0)
            const sb = (b.isFree ? 2 : 0) + (b.supportsTools ? 1 : 0)
            if (sb !== sa) return sb - sa
            return a.id.localeCompare(b.id)
          })
          const entries = dedupeCapEntries(sorted)
          if (entries.length > 0) {
            return { ok: true, models: entries.map((e) => e.id), entries, latencyMs: Date.now() - started }
          }
        }
      } catch {
        /* fallback to authenticated /models */
      }
    }

    if (profile.preset === 'ollama') {
      try {
        const r1 = await fetch(`${baseURL}/models`, { headers, signal: fetchSignal })
        if (r1.ok) {
          const entries = dedupeCapEntries(parseModelEntries(await r1.json(), 'ollama'))
          if (entries.length > 0) {
            return { ok: true, models: entries.map((e) => e.id), entries, latencyMs: Date.now() - started }
          }
        }
      } catch {
        /* try /api/tags */
      }
      const tagsUrl = `${baseURL.replace(/\/v1$/, '')}/api/tags`
      const r2 = await fetch(tagsUrl, { signal: fetchSignal })
      if (!r2.ok) {
        return { ok: false, models: [], entries: [], latencyMs: Date.now() - started, error: `HTTP ${r2.status}` }
      }
      const entries = dedupeCapEntries(parseModelEntries(await r2.json(), 'ollama'))
      return { ok: true, models: entries.map((e) => e.id), entries, latencyMs: Date.now() - started }
    }

    if (profile.preset === 'gemini' && apiKey) {
      const isGoogleHost = /generativelanguage\.googleapis\.com/i.test(baseURL)
      if (isGoogleHost) {
        const natRes = await fetch('https://generativelanguage.googleapis.com/v1beta/models?pageSize=100', {
          headers: { accept: 'application/json', 'x-goog-api-key': apiKey },
          signal: fetchSignal
        })
        if (natRes.ok) {
          const natJson = (await natRes.json()) as {
            models?: Array<{
              name?: string
              displayName?: string
              supportedGenerationMethods?: string[]
            }>
          }
          const rawModels = Array.isArray(natJson.models) ? natJson.models : []
          const rawEntries: ProviderModelEntry[] = rawModels
            .filter((m) => {
              const id = (m.name ?? '').replace(/^models\//, '').toLowerCase()
              const methods = Array.isArray(m.supportedGenerationMethods) ? m.supportedGenerationMethods : []
              return (
                id.startsWith('gemini-') &&
                methods.includes('generateContent') &&
                !GEMINI_NOT_CHAT_RE.test(id)
              )
            })
            .map((m) => {
              const id = (m.name ?? '').replace(/^models\//, '').trim()
              const disp =
                typeof m.displayName === 'string' && m.displayName.trim()
                  ? m.displayName.trim()
                  : formatModelDisplayName(id, 'gemini')
              return { id, displayName: disp, isFree: true, tier: 'key' as const, supportsTools: true }
            })
          const latest = keepLatestModelVersions(rawEntries, 'gemini', profile.model)
          const entries = dedupeCapEntries(latest)
          if (entries.length > 0) {
            return { ok: true, models: entries.map((e) => e.id), entries, latencyMs: Date.now() - started }
          }
        }
      }
    }

    let res = await fetch(`${baseURL}/models`, { headers, signal: fetchSignal })
    if (!res.ok && res.status === 404 && !/\/v1$/i.test(baseURL)) {
      res = await fetch(`${baseURL}/v1/models`, { headers, signal: fetchSignal })
    }
    if (!res.ok) {
      const body = await res.text().catch(() => '')
      return {
        ok: false,
        models: [],
        entries: [],
        latencyMs: Date.now() - started,
        error: `HTTP ${res.status}${body ? `: ${body.slice(0, 200)}` : ''}`
      }
    }
    let parsed = parseModelEntries(await res.json(), profile.preset)
    if (profile.preset === 'gemini') {
      const normalized: ProviderModelEntry[] = parsed.map((e) => ({
        ...e,
        id: e.id.replace(/^models\//, ''),
        displayName: formatModelDisplayName(e.id.replace(/^models\//, ''), 'gemini'),
        isFree: true,
        tier: 'key'
      }))
      const usableGemini = normalized.filter((e) => {
        const lower = e.id.toLowerCase()
        return lower.startsWith('gemini-') && !GEMINI_NOT_CHAT_RE.test(lower)
      })
      parsed = keepLatestModelVersions(
        usableGemini.length > 0 ? usableGemini : normalized.filter((e) => !GEMINI_NOT_CHAT_RE.test(e.id)),
        'gemini',
        profile.model
      )
    } else if (profile.preset === 'nvidia') {
      const filteredIds = filterNvidiaChatModels(parsed.map((e) => e.id))
      parsed = filteredIds.map((id) => ({ id, displayName: formatModelDisplayName(id, 'nvidia'), isFree: true, tier: 'free' }))
    } else if (profile.preset === 'openrouter') {
      const hasAutoFree = parsed.some((e) => e.id === 'openrouter/free')
      if (!hasAutoFree) parsed.unshift({ id: 'openrouter/free', displayName: 'OpenRouter Auto Free', isFree: true, tier: 'free' })
      parsed = parsed.map((e) => ({
        ...e,
        displayName: e.displayName ?? formatModelDisplayName(e.id, 'openrouter'),
        tier: e.isFree ? 'free' : 'paid'
      }))
      parsed.sort((a, b) => {
        if (a.id === 'openrouter/free') return -1
        if (b.id === 'openrouter/free') return 1
        if (a.isFree !== b.isFree) return a.isFree ? -1 : 1
        return a.id.localeCompare(b.id)
      })
    } else {
      parsed = keepLatestModelVersions(
        parsed.map((e) => ({
          ...e,
          displayName: e.displayName ?? formatModelDisplayName(e.id, profile.preset),
          tier: e.isFree ? 'free' : 'paid'
        })),
        profile.preset,
        profile.model
      )
      parsed.sort((a, b) => {
        if (a.isFree !== b.isFree) return a.isFree ? -1 : 1
        return a.id.localeCompare(b.id)
      })
    }
    const entries = dedupeCapEntries(parsed)
    return { ok: true, models: entries.map((e) => e.id), entries, latencyMs: Date.now() - started }
  } catch (err) {
    if (profile.preset === 'nvidia') {
      return {
        ok: true,
        models: [...NVIDIA_PREFERRED],
        entries: NVIDIA_PREFERRED.map((id) => ({ id, isFree: true })),
        latencyMs: Date.now() - started
      }
    }
    return {
      ok: false,
      models: [],
      entries: [],
      latencyMs: Date.now() - started,
      error: err instanceof Error ? err.message : String(err)
    }
  }
}
