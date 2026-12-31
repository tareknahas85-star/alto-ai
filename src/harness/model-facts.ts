import fs from 'node:fs'
import { quarantineCorruptFile, writeJsonAtomic } from './atomic-write'

/** Public, needs no key, and carries the Artificial Analysis scores beside every model's features. */
const MODEL_LIST_URL = 'https://openrouter.ai/api/v1/models'
const REFRESH_EVERY_MS = 24 * 60 * 60_000
const DOWNLOAD_TIMEOUT_MS = 45_000

export const READABLE = ['image', 'audio', 'video', 'file'] as const
export type Readable = (typeof READABLE)[number]

/** What is publicly known about a model. A missing score means nobody measured it. */
export interface ModelFacts {
  id: string
  name: string
  strength?: number
  coding?: number
  agentic?: number
  reads: Readable[]
  tools: boolean
  contextTokens?: number
  pricePerM?: { input: number; output: number }
}

type Json = Record<string, unknown>
const asObject = (value: unknown): Json => (value && typeof value === 'object' && !Array.isArray(value) ? (value as Json) : {})
const asNumber = (value: unknown): number | undefined => (typeof value === 'number' && Number.isFinite(value) ? value : undefined)
const asStrings = (value: unknown): string[] => (Array.isArray(value) ? value.filter((v): v is string => typeof v === 'string') : [])

const withoutVendor = (id: string): string => id.slice(id.lastIndexOf('/') + 1)

/** One spelling for "Claude-Opus-5.6:free", "free/claude-opus-5.6" and "claude-opus-5-6". Other ":tags" name a different build. */
export function modelNameKey(id: string): string {
  return id
    .toLowerCase()
    .replace(/^~|^free\/|:free$/g, '')
    .replace(/[._\s]+/g, '-')
}

function pricePerMillion(pricing: Json): ModelFacts['pricePerM'] {
  const [input, output] = [Number(pricing.prompt), Number(pricing.completion)]
  if (!(input >= 0 && output >= 0)) return undefined
  const perMillion = (perToken: number): number => Number((perToken * 1_000_000).toFixed(4))
  return { input: perMillion(input), output: perMillion(output) }
}

function parseModel(raw: Json): ModelFacts | undefined {
  if (typeof raw.id !== 'string' || !raw.id) return undefined
  const scores = asObject(asObject(raw.benchmarks).artificial_analysis)
  const inputs = asStrings(asObject(raw.architecture).input_modalities)
  const name = typeof raw.name === 'string' ? raw.name : withoutVendor(raw.id)
  return {
    id: raw.id,
    name: name.replace(/^[^:]+:\s*/, ''),
    strength: asNumber(scores.intelligence_index),
    coding: asNumber(scores.coding_agent_index),
    agentic: asNumber(scores.agentic_index),
    reads: READABLE.filter((kind) => inputs.includes(kind)),
    tools: asStrings(raw.supported_parameters).includes('tools'),
    contextTokens: asNumber(raw.context_length),
    pricePerM: pricePerMillion(asObject(raw.pricing))
  }
}

function parseModelList(payload: unknown): ModelFacts[] {
  const data = asObject(payload).data
  const items = (Array.isArray(data) ? data : []).map(asObject)
  const byId = new Map<string, ModelFacts>()
  for (const item of items) {
    const facts = parseModel(item)
    // Batch, "tee" and similar entries are other price lists for the same model.
    if (facts && (!facts.id.includes(':') || facts.id.endsWith(':free'))) byId.set(facts.id, facts)
  }
  for (const item of items) {
    const target = byId.get(String(asObject(item.alias_target).slug))
    if (target && typeof item.id === 'string' && byId.has(item.id)) byId.set(item.id, { ...target, id: item.id })
  }
  return [...byId.values()]
}

/** Finds a model by full name, or by bare name when only one vendor has it. */
function indexByName(models: ModelFacts[]): Map<string, ModelFacts> {
  const index = new Map<string, ModelFacts>()
  const shared = new Set<string>()
  // Free twins come last: they only count when the model has no regular entry.
  const ordered = [...models].sort((a, b) => Number(a.id.endsWith(':free')) - Number(b.id.endsWith(':free')))
  for (const facts of ordered) {
    const full = modelNameKey(facts.id)
    if (index.has(full)) continue
    index.set(full, facts)
    const bare = withoutVendor(full)
    if (index.has(bare)) shared.add(bare)
    else index.set(bare, facts)
  }
  for (const name of shared) index.delete(name)
  return index
}

export class ModelFactsStore {
  updatedAt = 0
  private index = new Map<string, ModelFacts>()
  private download?: Promise<boolean>

  constructor(private readonly filePath: string) {
    if (!fs.existsSync(filePath)) return
    try {
      const saved = JSON.parse(fs.readFileSync(filePath, 'utf8')) as { updatedAt: number; models: ModelFacts[] }
      this.index = indexByName(saved.models)
      this.updatedAt = saved.updatedAt
    } catch {
      quarantineCorruptFile(filePath)
    }
  }

  find(modelId: string): ModelFacts | undefined {
    const key = modelNameKey(modelId)
    return this.index.get(key) ?? this.index.get(withoutVendor(key))
  }

  /** True when new facts arrived. On any failure the saved ones stay. */
  refresh(opts: { fetchImpl?: typeof fetch; force?: boolean } = {}): Promise<boolean> {
    if (!opts.force && Date.now() - this.updatedAt < REFRESH_EVERY_MS) return Promise.resolve(false)
    this.download ??= this.fetchAndSave(opts.fetchImpl ?? fetch).finally(() => (this.download = undefined))
    return this.download
  }

  private async fetchAndSave(fetchImpl: typeof fetch): Promise<boolean> {
    let models: ModelFacts[]
    try {
      const res = await fetchImpl(MODEL_LIST_URL, { headers: { accept: 'application/json' }, signal: AbortSignal.timeout(DOWNLOAD_TIMEOUT_MS) })
      if (!res.ok) return false
      models = parseModelList(await res.json())
    } catch {
      return false // Offline or a broken answer: the list still works with what is saved.
    }
    if (models.length === 0) return false
    this.index = indexByName(models)
    this.updatedAt = Date.now()
    writeJsonAtomic(this.filePath, { updatedAt: this.updatedAt, models })
    return true
  }
}
