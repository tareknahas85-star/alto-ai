import fs from 'node:fs'
import { quarantineCorruptFile, writeJsonAtomic } from './atomic-write'
import type { ConfiguredProviderProfile, LlmProviderAdapter, ModelCostTier } from './providers'

export interface ModelCard {
  key: string
  accountId: string
  provider: string
  modelId: string
  cost: ModelCostTier
  pricePerM?: { input: number; output: number }
  contextTokens?: number
  input: Array<'text' | 'image' | 'pdf' | 'audio' | 'video'>
  output: Array<'text' | 'image' | 'audio' | 'video'>
  tools: 'yes' | 'no' | 'unknown'
  structured: 'yes' | 'no' | 'unknown'
  releasedAt?: string
  firstSeenAt: string
  expiresAt?: string
  scores: { intelligence?: number; coding?: number; agentic?: number; asOf?: string }
  exam?: { passed: boolean; score: number; at: string }
  params: { maxTokensName: 'max_tokens' | 'max_completion_tokens'; temperature: boolean }
  confidentialOk: boolean
}

export interface CatalogGroupInput {
  providerId: string
  preset: string
  isCli: boolean
  models: Array<{
    id: string
    isFree: boolean
    tier?: string
    supportsTools?: boolean
  }>
}

function vendorOfPreset(preset: string, modelId: string): string {
  if (preset === 'cli_claude' || preset === 'anthropic') return 'claude'
  if (preset === 'cli_gemini' || preset === 'gemini') return 'gemini'
  if (preset === 'cli_codex' || preset === 'openai') return 'openai'
  if (preset === 'deepseek') return 'deepseek'
  if (preset === 'nvidia') return 'nvidia'
  const lower = modelId.toLowerCase()
  if (lower.includes('claude')) return 'claude'
  if (lower.includes('gemini')) return 'gemini'
  if (lower.includes('gpt-') || /^o[134]/.test(lower)) return 'openai'
  if (lower.includes('deepseek')) return 'deepseek'
  return preset
}

export function resolveCostTier(profile: ConfiguredProviderProfile, modelIsFree: boolean): ModelCostTier {
  if (profile.preset.startsWith('cli_')) return 'account'
  if (profile.preset === 'gemini') return profile.costTier ?? 'free'
  if (profile.preset === 'openai' || profile.preset === 'anthropic' || profile.preset === 'deepseek') {
    return profile.costTier ?? 'paid_key'
  }
  if (profile.preset === 'ollama') return 'free'
  if (modelIsFree) return 'free'
  return profile.costTier ?? 'paid_key'
}

export function inferModalities(modelId: string, preset: string): {
  input: ModelCard['input']
  output: ModelCard['output']
} {
  const id = modelId.toLowerCase()
  const input: ModelCard['input'] = ['text']
  const output: ModelCard['output'] = ['text']

  if (/gemini|claude|fable|gpt-4o|gpt-4\.1|gpt-5|vision|qwen.*vl|llava|pixtral/.test(id) || preset === 'cli_claude' || preset === 'cli_codex' || preset === 'gemini') {
    if (!input.includes('image')) input.push('image')
  }
  if (/gemini/.test(id)) {
    input.push('audio', 'video', 'pdf')
  }
  if (/image|imagen|nano-banana|dall-e/.test(id)) {
    output.push('image')
  }
  if (/tts|audio/.test(id)) {
    output.push('audio')
  }
  if (/veo|video|gemini-omni/.test(id)) {
    output.push('video')
  }
  return { input, output }
}

function inferContextTokens(modelId: string, preset: string): number {
  const id = modelId.toLowerCase()
  if (/gemini/.test(id) || preset === 'gemini' || preset === 'cli_gemini') return 1_000_000
  if (/claude|opus|sonnet|fable|haiku/.test(id) || preset === 'cli_claude' || preset === 'anthropic') return 200_000
  if (/gpt-5|gpt-4\.1/.test(id) || preset === 'cli_codex') return 400_000
  if (/gpt-4o|^o[134]/.test(id)) return 128_000
  if (/deepseek/.test(id)) return 128_000
  if (/qwen3|kimi/.test(id)) return 200_000
  return 128_000
}

function inferParams(modelId: string): ModelCard['params'] {
  const clean = modelId.trim().replace(/^[^/]+\//, '').toLowerCase()
  const isReasoningOrGpt5 = /^(?:o1|o3|o4|gpt-5)(?:[-.]|$)/.test(clean)
  return {
    maxTokensName: isReasoningOrGpt5 ? 'max_completion_tokens' : 'max_tokens',
    temperature: !isReasoningOrGpt5
  }
}

const KNOWN_TOOL_FAMILY_RE = /claude|opus|sonnet|fable|haiku|gemini|gpt-4|gpt-5|^o[134]|deepseek|qwen|kimi|glm/i

export function inferToolSupport(modelId: string, preset: string, explicit?: boolean): ModelCard['tools'] {
  if (preset.startsWith('cli_')) return 'yes'
  if (explicit === false) return 'no'
  if (explicit === true) return 'yes'
  return KNOWN_TOOL_FAMILY_RE.test(modelId.toLowerCase()) ? 'yes' : 'unknown'
}

export class ModelRegistry {
  readonly filePath: string
  private readonly cards = new Map<string, ModelCard>()
  private lastBenchmarksFetchAt = 0

  constructor(filePath: string) {
    this.filePath = filePath
    this.load()
  }

  private load(): void {
    try {
      if (!fs.existsSync(this.filePath)) return
      const raw = JSON.parse(fs.readFileSync(this.filePath, 'utf8')) as {
        cards?: unknown
        lastBenchmarksFetchAt?: unknown
      }
      if (typeof raw.lastBenchmarksFetchAt === 'number') {
        this.lastBenchmarksFetchAt = raw.lastBenchmarksFetchAt
      }
      if (Array.isArray(raw.cards)) {
        for (const item of raw.cards) {
          if (item && typeof item === 'object' && typeof (item as ModelCard).key === 'string') {
            this.cards.set((item as ModelCard).key, item as ModelCard)
          }
        }
      }
    } catch {
      quarantineCorruptFile(this.filePath)
      this.cards.clear()
    }
  }

  private persist(): void {
    writeJsonAtomic(this.filePath, {
      lastBenchmarksFetchAt: this.lastBenchmarksFetchAt,
      cards: [...this.cards.values()]
    })
  }

  upsertCard(card: ModelCard): void {
    this.cards.set(card.key, card)
    this.persist()
  }

  syncFromProfilesDirect(profiles: ConfiguredProviderProfile[]): ModelCard[] {
    const enabled = profiles.filter((p) => p.enabled !== false && p.model.trim())
    return this.syncFromProfiles(
      enabled,
      enabled.map((p) => ({
        providerId: p.id,
        preset: p.preset,
        isCli: p.preset.startsWith('cli_'),
        models: [
          {
            id: p.model.trim(),
            isFree:
              p.preset === 'apinex' ||
              p.preset === 'openrouter' ||
              p.preset === 'nvidia' ||
              p.preset === 'ollama' ||
              (p.preset === 'gemini' && (p.costTier ?? 'free') === 'free') ||
              (p.preset === 'custom' && p.costTier === 'free')
          }
        ]
      }))
    )
  }

  syncFromProfiles(profiles: ConfiguredProviderProfile[], catalogGroups: CatalogGroupInput[]): ModelCard[] {
    const activeIds = new Set(profiles.filter((p) => p.enabled !== false).map((p) => p.id))
    for (const [k, card] of this.cards.entries()) {
      if (!activeIds.has(card.accountId)) {
        this.cards.delete(k)
      }
    }

    const profileMap = new Map(profiles.map((p) => [p.id, p]))
    const nowIso = new Date().toISOString()

    for (const group of catalogGroups) {
      const profile = profileMap.get(group.providerId) ?? {
        id: group.providerId,
        label: group.providerId,
        preset: group.preset as ConfiguredProviderProfile['preset'],
        baseURL: '',
        apiKey: '',
        model: '',
        enabled: true
      }
      if (profile.enabled === false) continue
      for (const m of group.models) {
        const key = `${group.providerId}:${m.id}`
        const prev = this.cards.get(key)
        const cost = resolveCostTier(profile, m.isFree)
        const vendor = vendorOfPreset(group.preset, m.id)
        const { input, output } = inferModalities(m.id, group.preset)
        const isCliGroup = group.isCli || group.preset.startsWith('cli_')
        const tools: ModelCard['tools'] = isCliGroup
          ? 'yes'
          : m.supportsTools !== undefined
            ? inferToolSupport(m.id, group.preset, m.supportsTools)
            : prev?.tools ?? inferToolSupport(m.id, group.preset)
        const structured: ModelCard['structured'] = isCliGroup
          ? 'yes'
          : tools === 'no'
            ? 'no'
            : prev?.structured ?? (tools === 'yes' ? 'yes' : 'unknown')
        const confidentialOk = cost !== 'free' && vendor !== 'nvidia' && group.preset !== 'nvidia'

        this.cards.set(key, {
          key,
          accountId: group.providerId,
          provider: vendor,
          modelId: m.id,
          cost,
          pricePerM: prev?.pricePerM,
          contextTokens: prev?.contextTokens ?? inferContextTokens(m.id, group.preset),
          input,
          output,
          tools,
          structured,
          releasedAt: prev?.releasedAt,
          firstSeenAt: prev?.firstSeenAt ?? nowIso,
          expiresAt: prev?.expiresAt,
          scores: prev?.scores ?? {},
          exam: prev?.exam,
          params: inferParams(m.id),
          confidentialOk
        })
      }
    }

    this.persist()
    return this.listCards()
  }

  async refreshOpenRouterBenchmarks(
    apiKey?: string,
    fetchImpl: typeof fetch = fetch
  ): Promise<{ updated: number; skipped?: boolean }> {
    const dayMs = 24 * 60 * 60_000
    if (Date.now() - this.lastBenchmarksFetchAt < dayMs && this.lastBenchmarksFetchAt > 0) {
      return { updated: 0, skipped: true }
    }
    try {
      const headers: Record<string, string> = { accept: 'application/json' }
      if (apiKey?.trim()) headers.authorization = `Bearer ${apiKey.trim()}`
      const res = await fetchImpl('https://openrouter.ai/api/v1/benchmarks', {
        method: 'GET',
        headers,
        signal: AbortSignal.timeout(10_000)
      })
      if (!res.ok) return { updated: 0 }
      const json = (await res.json()) as {
        data?: Array<{
          model_id?: string
          id?: string
          intelligence_index?: number
          coding_index?: number
          agentic_index?: number
        }>
      }
      const rows = Array.isArray(json.data) ? json.data : []
      const asOf = new Date().toISOString()
      let updated = 0

      for (const row of rows) {
        const refId = (row.model_id ?? row.id ?? '').toLowerCase().trim()
        if (!refId) continue
        const bareRef = refId.replace(/^[^/]+\//, '')
        for (const card of this.cards.values()) {
          const cardId = card.modelId.toLowerCase()
          const bareCard = cardId.replace(/^[^/]+\//, '')
          if (cardId === refId || bareCard === bareRef) {
            card.scores = {
              intelligence: typeof row.intelligence_index === 'number' ? row.intelligence_index : card.scores.intelligence,
              coding: typeof row.coding_index === 'number' ? row.coding_index : card.scores.coding,
              agentic: typeof row.agentic_index === 'number' ? row.agentic_index : card.scores.agentic,
              asOf
            }
            updated += 1
          }
        }
      }
      this.lastBenchmarksFetchAt = Date.now()
      this.persist()
      return { updated }
    } catch {
      return { updated: 0 }
    }
  }

  /**
   * Deterministic code-graded mini-exam (zero second model needed).
   */
  async runMiniExam(cardKey: string, adapter: LlmProviderAdapter): Promise<{ passed: boolean; score: number }> {
    const card = this.cards.get(cardKey)
    if (!card) throw new Error(`ModelCard "${cardKey}" not found.`)

    let score = 0
    try {
      const res = await adapter.complete({
        model: card.modelId,
        messages: [
          {
            role: 'system',
            content: 'Reply with STRICT JSON only, no markdown fences, no prose.'
          },
          {
            role: 'user',
            content: 'Compute 19 + 23 and return {"ok":true,"sum":<number>}.'
          }
        ],
        maxTokens: 120,
        temperature: card.params.temperature ? 0 : undefined
      })
      const cleaned = res.text.trim().replace(/^```(?:json)?\s*/i, '').replace(/\s*```$/i, '').trim()
      const parsed = JSON.parse(cleaned) as { ok?: unknown; sum?: unknown }
      if (parsed.ok === true) score += 50
      if (parsed.sum === 42) score += 50
    } catch {
      score = 0
    }

    const passed = score >= 100
    card.exam = { passed, score, at: new Date().toISOString() }
    this.cards.set(cardKey, card)
    this.persist()
    return { passed, score }
  }

  listCards(): ModelCard[] {
    return [...this.cards.values()]
  }

  getCard(key: string): ModelCard | undefined {
    return this.cards.get(key)
  }

  findMediaModels(modality: 'image' | 'audio' | 'video'): ModelCard[] {
    return [...this.cards.values()].filter((c) => c.output.includes(modality))
  }
}
