import { sortByCapability, type Capability, type CapabilitySource } from './capability-models'
import { modelNameKey, READABLE, type ModelFacts, type ModelFactsStore, type Readable } from './model-facts'
import { inferModalities, inferToolSupport, resolveCostTier } from './model-registry'
import type { ConfiguredProviderProfile, ModelCostTier } from './providers'

type Makes = 'image' | 'speech' | 'video'
const MAKES: Makes[] = ['image', 'speech', 'video']

export interface ModelListRow {
  modelId: string
  name: string
  accounts: Array<{ label: string; cost: ModelCostTier }>
  strength?: number
  coding?: number
  tools: 'yes' | 'no' | 'unknown'
  /** What the model understands besides text. */
  reads: Readable[]
  /** What Alto can have it produce besides text. */
  makes: Makes[]
  contextTokens?: number
  pricePerM?: { input: number; output: number }
}

/** What Ollama says about a model on this computer. */
export interface LocalModelDetails {
  tools: boolean
  reads: Readable[]
  contextTokens?: number
}

export const localModelKey = (profileId: string, modelId: string): string => `${profileId}:${modelId}`

/** Without public facts, only the families whose abilities are known by name get any. */
function readsByName(modelId: string, preset: string): Readable[] {
  const inputs: string[] = inferModalities(modelId, preset).input.map((kind) => (kind === 'pdf' ? 'file' : kind))
  return READABLE.filter((kind) => inputs.includes(kind))
}

function newRow(profile: ConfiguredProviderProfile, modelId: string, facts?: ModelFacts, local?: LocalModelDetails): ModelListRow {
  return {
    modelId: modelId.replace(/^free\//, ''),
    name: facts?.name ?? modelId.replace(/^free\//, ''),
    accounts: [],
    strength: facts?.strength,
    coding: facts?.coding,
    tools: local ? (local.tools ? 'yes' : 'no') : facts ? (facts.tools ? 'yes' : 'no') : 'unknown',
    reads: local?.reads ?? facts?.reads ?? readsByName(modelId, profile.preset),
    makes: [],
    contextTokens: local?.contextTokens ?? facts?.contextTokens,
    pricePerM: facts?.pricePerM
  }
}

/** Every model the owner's accounts offer, each once, with what is known about it. */
export function buildModelList(sources: CapabilitySource[], facts: ModelFactsStore, local: Map<string, LocalModelDetails>): ModelListRow[] {
  const rows = new Map<string, ModelListRow>()
  const rowFor = (profile: ConfiguredProviderProfile, modelId: string, cost: ModelCostTier): ModelListRow => {
    // A local copy is usually a shrunken one, so the public scores are not about it.
    const isLocal = profile.preset === 'ollama'
    const known = isLocal ? undefined : facts.find(modelId)
    const key = isLocal ? `local:${modelId}` : (known?.id ?? modelNameKey(modelId))
    const row = rows.get(key) ?? newRow(profile, modelId, known, local.get(localModelKey(profile.id, modelId)))
    rows.set(key, row)
    if (!row.accounts.some((a) => a.label === profile.label && a.cost === cost)) row.accounts.push({ label: profile.label, cost })
    return row
  }

  for (const { profile, chatModels } of sources) {
    for (const model of chatModels) {
      const row = rowFor(profile, model.id, resolveCostTier(profile, model.isFree))
      if (row.tools === 'unknown') row.tools = inferToolSupport(model.id, profile.preset, model.supportsTools)
    }
  }
  const byCapability: Partial<Record<Capability, Array<{ profileId: string; modelId: string; cost: ModelCostTier }>>> = sortByCapability(sources)
  const profiles = new Map(sources.map(({ profile }) => [profile.id, profile]))
  for (const kind of MAKES) {
    for (const option of byCapability[kind] ?? []) {
      const profile = profiles.get(option.profileId)
      if (!profile) continue
      const row = rowFor(profile, option.modelId, option.cost)
      if (!row.makes.includes(kind)) row.makes.push(kind)
    }
  }
  return [...rows.values()]
}

/** Asks Ollama what each of its models can do. A model it does not describe is left out. */
export async function readLocalModels(sources: CapabilitySource[]): Promise<Map<string, LocalModelDetails>> {
  const details = new Map<string, LocalModelDetails>()
  const asks = sources
    .filter(({ profile }) => profile.preset === 'ollama')
    .flatMap(({ profile, chatModels }) => chatModels.map((model) => ({ profile, modelId: model.id })))
  await Promise.all(
    asks.map(async ({ profile, modelId }) => {
      const base = (profile.baseURL.trim() || 'http://127.0.0.1:11434/v1').replace(/\/+$/, '').replace(/\/v1$/, '')
      const shown = await fetch(`${base}/api/show`, { method: 'POST', body: JSON.stringify({ model: modelId }), signal: AbortSignal.timeout(5_000) })
        .then((res) => (res.ok ? (res.json() as Promise<{ capabilities?: string[]; model_info?: Record<string, unknown> }>) : undefined))
        .catch(() => undefined)
      if (!Array.isArray(shown?.capabilities)) return
      const context = Object.entries(shown.model_info ?? {}).find(([key]) => key.endsWith('.context_length'))?.[1]
      details.set(localModelKey(profile.id, modelId), {
        tools: shown.capabilities.includes('tools'),
        reads: [...(shown.capabilities.includes('vision') ? (['image'] as const) : []), ...(shown.capabilities.includes('audio') ? (['audio'] as const) : [])],
        ...(typeof context === 'number' ? { contextTokens: context } : {})
      })
    })
  )
  return details
}
