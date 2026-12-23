import type { LoopMessage, LoopToolCall } from './compaction'
import { HarnessError } from './errors'
import type { LlmCompletionRequest, LlmCompletionResponse, LlmProviderAdapter, ProviderCapabilities } from './providers'

export interface OpenAIResponsesAdapterOptions {
  id: string
  name: string
  baseURL: string
  apiKey: string
  fetchImpl?: typeof fetch
  capabilities?: Partial<ProviderCapabilities>
}

interface ResponsesApiOutputItem {
  type?: string
  id?: string
  call_id?: string
  name?: string
  arguments?: string
  content?: Array<{ type?: string; text?: string }>
}

interface ResponsesApiJson {
  id?: string
  model?: string
  status?: string
  output_text?: string
  output?: ResponsesApiOutputItem[]
  usage?: { input_tokens?: number; output_tokens?: number }
  error?: { message?: string }
}

function buildResponsesInput(messages: LoopMessage[]): {
  instructions?: string
  input: Array<Record<string, unknown>>
} {
  const sysParts: string[] = []
  const input: Array<Record<string, unknown>> = []

  for (const msg of messages) {
    if (msg.role === 'system') {
      if (typeof msg.content === 'string' && msg.content.trim()) sysParts.push(msg.content.trim())
      continue
    }
    if (msg.role === 'tool') {
      input.push({
        type: 'function_call_output',
        call_id: msg.toolCallId,
        output: typeof msg.content === 'string' ? msg.content : JSON.stringify(msg.content ?? '')
      })
      continue
    }
    if (msg.role === 'assistant') {
      if (msg.content && msg.content.trim()) {
        input.push({ role: 'assistant', content: msg.content })
      }
      if (msg.toolCalls && msg.toolCalls.length > 0) {
        for (const tc of msg.toolCalls) {
          input.push({
            type: 'function_call',
            call_id: tc.id,
            name: tc.name,
            arguments: tc.arguments
          })
        }
      }
      continue
    }
    if (msg.role === 'user' && msg.attachments && msg.attachments.length > 0) {
      const parts: Array<Record<string, unknown>> = []
      if (typeof msg.content === 'string' && msg.content.trim()) {
        parts.push({ type: 'input_text', text: msg.content })
      }
      for (const att of msg.attachments) {
        if (att.kind === 'image' && att.data) {
          parts.push({ type: 'input_image', image_url: att.data })
        } else if (att.kind === 'text' && att.data) {
          parts.push({ type: 'input_text', text: `[Attachment: ${att.name}]\n${att.data}` })
        }
      }
      input.push({ role: 'user', content: parts })
      continue
    }
    input.push({
      role: 'user',
      content: msg.content ?? ''
    })
  }

  return {
    ...(sysParts.length > 0 ? { instructions: sysParts.join('\n\n') } : {}),
    input
  }
}

/**
 * OpenAI Responses API adapter (`POST <baseURL>/responses`).
 * Never sends deprecated `temperature` or `max_tokens` fields.
 */
export class OpenAIResponsesAdapter implements LlmProviderAdapter {
  readonly id: string
  readonly name: string
  readonly baseURL: string
  private readonly apiKey: string
  private readonly fetchImpl: typeof fetch
  readonly capabilities: ProviderCapabilities

  constructor(opts: OpenAIResponsesAdapterOptions) {
    this.id = opts.id
    this.name = opts.name
    this.baseURL = opts.baseURL.replace(/\/+$/, '')
    this.apiKey = opts.apiKey
    this.fetchImpl = opts.fetchImpl ?? fetch
    this.capabilities = {
      nativeTools: opts.capabilities?.nativeTools ?? true,
      streaming: opts.capabilities?.streaming ?? false,
      systemRole: opts.capabilities?.systemRole ?? true,
      maxContextTokens: opts.capabilities?.maxContextTokens ?? 400_000
    }
  }

  async complete(req: LlmCompletionRequest, signal?: AbortSignal): Promise<LlmCompletionResponse> {
    const { instructions, input } = buildResponsesInput(req.messages)
    const body: Record<string, unknown> = {
      model: req.model,
      input
    }
    if (instructions) body.instructions = instructions
    if (req.effort) {
      body.reasoning = { effort: req.effort }
    }
    if (typeof req.maxTokens === 'number' && req.maxTokens > 0) {
      body.max_output_tokens = req.maxTokens
    }
    if (req.tools && req.tools.length > 0) {
      body.tools = req.tools.map((t) => ({
        type: 'function',
        name: t.name,
        description: t.description,
        parameters: t.parameters,
        strict: false
      }))
    }
    // Intentionally omit `temperature` and `max_tokens` for Responses API compatibility.

    const res = await this.fetchImpl(`${this.baseURL}/responses`, {
      method: 'POST',
      headers: {
        authorization: `Bearer ${this.apiKey}`,
        'content-type': 'application/json'
      },
      body: JSON.stringify(body),
      signal
    })

    const json = (await res.json().catch(() => ({}))) as ResponsesApiJson
    if (!res.ok) {
      const code = res.status === 429 ? 'RATE_LIMIT' : res.status === 401 || res.status === 403 ? 'AUTH' : 'UNKNOWN'
      throw new HarnessError(code, json.error?.message || `Responses API HTTP ${res.status}`, {
        retryable: res.status === 429 || res.status >= 500,
        status: res.status
      })
    }

    const texts: string[] = []
    if (typeof json.output_text === 'string' && json.output_text) {
      texts.push(json.output_text)
    }
    const toolCalls: LoopToolCall[] = []
    for (const item of json.output ?? []) {
      if (item.type === 'function_call' && item.name) {
        toolCalls.push({
          id: item.call_id || item.id || `call_${toolCalls.length + 1}`,
          name: item.name,
          arguments: item.arguments ?? '{}'
        })
      } else if (item.type === 'message' && Array.isArray(item.content)) {
        for (const c of item.content) {
          if (typeof c.text === 'string' && !json.output_text) texts.push(c.text)
        }
      }
    }

    const text = texts.join('\n')
    if (text && req.onDelta) req.onDelta(text)

    return {
      text,
      toolCalls,
      finishReason: json.status === 'completed' ? 'stop' : json.status,
      usage: json.usage
        ? {
            promptTokens: json.usage.input_tokens ?? 0,
            completionTokens: json.usage.output_tokens ?? 0
          }
        : undefined,
      model: json.model ?? req.model,
      provider: this.name
    }
  }
}
