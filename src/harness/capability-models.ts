import fs from 'node:fs'
import { quarantineCorruptFile, writeJsonAtomic } from './atomic-write'
import { HarnessError } from './errors'
import { inferModalities, inferToolSupport, resolveCostTier } from './model-registry'
import { GEMINI_NOT_CHAT_RE, type ConfiguredProviderProfile, type ModelCostTier } from './providers'

export const CAPABILITIES = ['image', 'speech', 'video', 'music', 'audio', 'vision', 'documents'] as const
export type Capability = (typeof CAPABILITIES)[number]

export interface CapabilityChoice {
  profileId: string
  modelId: string
}

export interface CapabilityOption extends CapabilityChoice {
  profileLabel: string
  cost: ModelCostTier
}

export interface CapabilitySource {
  profile: ConfiguredProviderProfile
  chatModels: Array<{ id: string; isFree: boolean; supportsTools?: boolean }>
  /** Google's own list; the chat catalog leaves out models that draw, speak or film. */
  mediaModels: GeminiModel[]
}

export interface GeminiModel {
  id: string
  methods: string[]
}

const CAPABILITY_LABELS: Record<Capability, string> = {
  image: 'توليد الصور',
  speech: 'تحويل النص لصوت',
  video: 'توليد الفيديو',
  music: 'توليد الموسيقى',
  audio: 'سماع الصوت',
  vision: 'قراءة الصور والفيديو',
  documents: 'المستندات'
}

export const OPENAI_IMAGE_MODEL = 'gpt-image-1'
export const OPENAI_SPEECH_MODEL = 'gpt-4o-mini-tts'
export const OPENAI_TRANSCRIBE_MODEL = 'whisper-1'

export function isCapability(value: unknown): value is Capability {
  return CAPABILITIES.includes(value as Capability)
}

/** The owner's hand-picked model per capability; a capability with no entry is automatic. */
export class CapabilityDefaults {
  private choices: Partial<Record<Capability, CapabilityChoice>> = {}

  constructor(private readonly filePath: string) {
    if (!fs.existsSync(filePath)) return
    try {
      const saved = JSON.parse(fs.readFileSync(filePath, 'utf8')) as Record<string, CapabilityChoice>
      for (const [capability, choice] of Object.entries(saved)) {
        if (isCapability(capability) && choice?.profileId && choice.modelId) this.choices[capability] = choice
      }
    } catch {
      quarantineCorruptFile(filePath)
    }
  }

  get(capability: Capability): CapabilityChoice | undefined {
    return this.choices[capability]
  }

  all(): Partial<Record<Capability, CapabilityChoice>> {
    return { ...this.choices }
  }

  set(capability: Capability, choice: CapabilityChoice | null): void {
    if (choice) this.choices[capability] = { profileId: choice.profileId, modelId: choice.modelId }
    else delete this.choices[capability]
    writeJsonAtomic(this.filePath, this.choices)
  }
}

/** The chosen account set to the chosen model. A pick is exclusive, so a missing account is an error. */
export function pinnedProfile(
  profiles: ConfiguredProviderProfile[],
  capability: Capability,
  choice: CapabilityChoice
): ConfiguredProviderProfile {
  const profile = profiles.find((p) => p.id === choice.profileId && p.enabled !== false)
  if (!profile) {
    throw new HarnessError(
      'BAD_REQUEST',
      `النموذج اللي اخترتو لـ«${CAPABILITY_LABELS[capability]}» (${choice.modelId}) مزوّدو مطفي أو محذوف أو ممنوع بهالمشروع. غيّرو من الإعدادات ← فرز النماذج، أو رجّعو تلقائي.`,
      { retryable: false, status: 400 }
    )
  }
  return { ...profile, model: choice.modelId }
}

export async function listGeminiModels(apiKey: string, fetchImpl: typeof fetch = fetch): Promise<GeminiModel[]> {
  const res = await fetchImpl('https://generativelanguage.googleapis.com/v1beta/models?pageSize=200', {
    headers: { accept: 'application/json', 'x-goog-api-key': apiKey },
    signal: AbortSignal.timeout(8_000)
  })
  if (!res.ok) throw new Error(`Gemini models: HTTP ${res.status}`)
  const json = (await res.json()) as { models?: Array<{ name?: string; supportedGenerationMethods?: string[] }> }
  return (json.models ?? []).map((m) => ({
    id: (m.name ?? '').replace(/^models\//, ''),
    methods: m.supportedGenerationMethods ?? []
  }))
}

function mediaCapability(model: GeminiModel): Capability | undefined {
  const can = (method: string): boolean => model.methods.includes(method)
  // The unnumbered preview names no longer answer.
  if (/omni/i.test(model.id)) return /^gemini-omni-\d/i.test(model.id) ? 'video' : undefined
  // Full songs only: not the 30-second clip model, nor the live one.
  if (/lyria/i.test(model.id)) return /^lyria-[\d.]+$/i.test(model.id) ? 'music' : undefined
  if (/tts/i.test(model.id)) return can('generateContent') ? 'speech' : undefined
  if (/imagen/i.test(model.id)) return can('predict') ? 'image' : undefined
  if (/image|nano-banana/i.test(model.id)) return can('generateContent') ? 'image' : undefined
  return undefined
}

function chatCapabilities(preset: string, model: CapabilitySource['chatModels'][number]): Capability[] {
  const found: Capability[] = []
  if (preset === 'gemini') {
    if (!/^gemini-/i.test(model.id) || GEMINI_NOT_CHAT_RE.test(model.id)) return []
    found.push('audio', 'vision')
  } else if (['openai', 'openrouter', 'custom'].includes(preset) && inferModalities(model.id, preset).input.includes('image')) {
    found.push('vision')
  }
  if (inferToolSupport(model.id, preset, model.supportsTools) === 'yes') found.push('documents')
  return found
}

/** Lists, per capability, only the models Alto's own tools can drive. CLI accounts cannot call those tools. */
export function sortByCapability(sources: CapabilitySource[]): Record<Capability, CapabilityOption[]> {
  const sorted: Record<Capability, CapabilityOption[]> = { image: [], speech: [], video: [], music: [], audio: [], vision: [], documents: [] }
  for (const { profile, chatModels, mediaModels } of sources) {
    if (profile.preset.startsWith('cli_')) continue
    const add = (capability: Capability, modelId: string, isFree: boolean): void => {
      sorted[capability].push({ profileId: profile.id, profileLabel: profile.label, modelId, cost: resolveCostTier(profile, isFree) })
    }
    for (const model of mediaModels) {
      const capability = mediaCapability(model)
      // Google sells video and music on paid keys only.
      if ((capability === 'video' || capability === 'music') && resolveCostTier(profile, false) === 'free') continue
      if (capability) add(capability, model.id, false)
    }
    if (profile.preset === 'openai') {
      add('image', OPENAI_IMAGE_MODEL, false)
      add('speech', OPENAI_SPEECH_MODEL, false)
      add('audio', OPENAI_TRANSCRIBE_MODEL, false)
    }
    for (const model of chatModels) {
      for (const capability of chatCapabilities(profile.preset, model)) add(capability, model.id, model.isFree)
    }
  }
  return sorted
}
