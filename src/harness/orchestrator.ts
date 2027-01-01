import type { Capability } from './capability-models'
import {
  createAdapterForProfile,
  listProviderModels,
  PROVIDER_PRESETS,
  type ConfiguredProviderProfile,
  type ProviderCandidate,
  type ProviderModelEntry,
  type ProviderPreset,
  type ProviderRouter
} from './providers'

export type RoutingMode = 'auto' | 'manual' | 'plan_execute'
export type TaskIntentKind = 'fast' | 'coding' | 'planning'

export interface TaskClassification {
  intent: TaskIntentKind
  labelAr: string
  reason: string
}

export interface RoutingDecision {
  mode: RoutingMode
  intent: TaskIntentKind
  intentLabel: string
  provider: string
  providerLabel: string
  model: string
  poolSize: number
  reason: string
  candidates: ProviderCandidate[]
}

const PLANNING_RE =
  /خطة|خطط|صمم|معمارية|قارن|راجع|حلل بعمق|استراتيجية|architecture|design doc|roadmap|audit|refactor plan|compare/i

const CODING_RE =
  /ابني|ابنيلي|ابنيها|ساوي|ساويلي|سويلي|اعمل|اعملي|طلعلي|جهزلي|صمملي|برمجلي|عدّل|عدل|صلح|صلحلي|أصلح|ضبط|ضبطلي|أنشئ|انشئ|اختبر|شغّل|شغل|ملف|مجلد|كود|سيرفر|برمج|مشروع|نقطة|خطأ|ابحث في الانترنت|ابحث بالنت|ابحث على النت|آخر أخبار|(?:بدي|اعطيني|عطيني)\s+(?:متجر|محل|موقع|صفحة|تطبيق|برنامج|لعبة|بوت|سكربت|أداة|اداة|داشبورد|تقرير|ملف|كود)|\b(build|create|fix|edit|test|run|npm|node|git|debug|bug|error|script|function|server|api|component|refactor|install|write|read|shell|search the web|web search)\b|https?:\/\//i

const CONTINUATION_RE =
  /^(?:اي|إي|ايه|آه|تمام|اوك|أوكي|يلا|بلش|نفذ|نفّذ|كمل|كمّل|تابع|استمر|موافق|go ahead|continue|proceed|yes|ok|do it|start)(?:\s+(?:بلش|نفذ|نفّذ|كمل|كمّل|من وين وقفت|شغّل|شغل))?[.!؟]*$/i

const CODE_EXT_RE = /\.(ts|tsx|js|mjs|cjs|py|json|html|css|yml|yaml|sql|sh|ps1)\b/i

const VISION_REF_RE =
  /image\/(?:png|jpe?g|webp|gif|bmp)|(?:^|[\s\\/'"])[^\s\\/'"]+\.(?:png|jpe?g|webp|gif|bmp)\b|هوية\s*بصرية|بوستر|صورة|لوغو|شعار|سكرين|لقطة\s*شاشة|\[Saved attachment on disk:[^\]]*\.(?:png|jpe?g|webp|gif|bmp)/i

const VISION_CAPABLE_MODEL_RE =
  /gemini-|gpt-4o|gpt-4\.1|gpt-5|claude-|vision|qwen.*vl|pixtral|llava/i

const TEXT_ONLY_MODEL_RE =
  /deepseek-v4|deepseek-v3|deepseek-chat|deepseek-reasoner|llama-3\.3/i

const IMAGE_GEN_AR_RE =
  /(?:ولّد|ولدلي|ولّدلي|توليد|ارسم|ارسملي|اعمل|اعمللي|اعملي|صمم|صمملي|طلع|طلعلي|انشئ|أنشئ)[^\n]{0,30}(?:صورة|صور|لوغو|شعار|بوستر|غلاف|ايقونة|أيقونة|رسمة|png|jpg|webp)|(?:nano\s*banana|نانو\s*بانانا|imagen)/i

const IMAGE_GEN_EN_RE =
  /\b(?:generate|create|draw|render|make|design)\b[^\n]{0,35}\b(?:image|picture|photo|poster|logo|icon|illustration|png|artwork)\b/i

const MEDIA_TOOL_EXTRA_RE =
  /(?:ولّد|ولدلي|ولّدلي|حوّل|حولي|توليد)[^\n]{0,25}(?:صوت|فيديو|مقطع)|\b(?:generate|create)\b[^\n]{0,20}\b(?:audio|voice|speech|video)\b|\btext\s*to\s*speech\b/i

export function isImageGenerationRequest(userText: string): boolean {
  const t = userText.trim()
  if (!t) return false
  return IMAGE_GEN_AR_RE.test(t) || IMAGE_GEN_EN_RE.test(t)
}

/** What to tell the owner when the model they picked by hand is not the one that answered. */
export function switchNotice(
  mode: string,
  manualModel: string | undefined,
  orchestratorModel: string | undefined,
  usedModel: string,
  reason?: string
): string | undefined {
  const chosen = mode === 'manual' ? manualModel : orchestratorModel
  // A bare alias ("sonnet") resolves to a versioned name; only a versioned choice can be compared.
  if (!chosen || !/\d/.test(chosen) || !usedModel || usedModel === chosen) return undefined
  return `⚠️ الموديل اللي اخترتو (${chosen}) ما كان متاح، فاشتغل ${usedModel}.${reason ? ` السبب: ${reason}` : ''}`
}

const NATIVE_TOOL_NAME_RE = /\b(?:doc_write|media_analyze|media_generate_\w+)\b/i
const DOCUMENT_REQUEST_RE =
  /(?:اعمل|اعملي|اعمللي|ولّد|ولد|أنشئ|انشئ|حضّر|حضر|جهّز|جهز|صدّر|صدر|حوّل|\b(?:make|create|generate|export|prepare)\b)[^\n]{0,60}(?:\bpdf\b|\bdocx?\b|\bxlsx?\b|\bpptx?\b|\bword\b|\bexcel\b|\bpowerpoint\b|وورد|إكسل|اكسل|باوربوينت|عرض تقديمي)/i
// writing software that handles documents is ordinary coding work
const CODE_TALK_RE = /كود|سكربت|دالة|برنامج|مكتبة|\b(?:code|script|function|library|python|javascript|typescript)\b/i
const AV_ANALYSIS_RE =
  /(?:فرّغ|فرغ|تفريغ|حلّل|حلل|لخّص|لخص|\btranscri\w+|\banaly[sz]e\b|\bsummari[sz]e\b)[^\n]{0,60}(?:\.(?:wav|mp3|m4a|ogg|flac|aac|mp4|mov|webm|mkv)\b|التسجيل|الفيديو|الملف الصوتي|\brecording\b|\bvideo\b|\baudio file\b)/i

/** Creating media or documents, or hearing a file, needs Alto's own tools; reading an image or text does not. */
export function needsNativeMediaTools(userText: string): boolean {
  return requestedCapability(userText) !== undefined
}

const MUSIC_REQUEST_RE =
  /(?:ولّد|ولد|اعمل|ألّف|ألف|لحّن|لحن|توليد)[^\n]{0,12}(?:[أا]غني|[أا]غاني|موسيق|لحن|مقطوعة)|\b(?:generate|create|compose|make)\b[^\n]{0,25}\b(?:song|music|melody|jingle|soundtrack)\b/i
// A player, a playlist or a page about songs is ordinary coding work.
const MUSIC_SOFTWARE_RE = /مشغ|تطبيق|برنامج|قائمة|صفحة|\b(?:player|app|playlist|page|website|library)\b/i

const VIDEO_WORD_RE = /فيديو|مقطع|video|\.(?:mp4|mov|webm|mkv)\b/i

/** Which of Alto's own capabilities the request asks for, if any. */
export function requestedCapability(userText: string): Capability | undefined {
  const text = userText.trim()
  if (isImageGenerationRequest(text)) return 'image'
  const music = MUSIC_REQUEST_RE.exec(text)
  if (music && !/فيديو|\bvideo\b/i.test(music[0]) && !MUSIC_SOFTWARE_RE.test(text) && !CODE_TALK_RE.test(text)) return 'music'
  const generated = MEDIA_TOOL_EXTRA_RE.exec(text)
  if (generated) return VIDEO_WORD_RE.test(generated[0]) ? 'video' : 'speech'
  const analyzed = AV_ANALYSIS_RE.exec(text)
  if (analyzed) return VIDEO_WORD_RE.test(analyzed[0]) ? 'vision' : 'audio'
  const tool = NATIVE_TOOL_NAME_RE.exec(text)?.[0].toLowerCase()
  if (tool) return TOOL_CAPABILITY[tool] ?? 'image'
  return DOCUMENT_REQUEST_RE.test(text) && !CODE_TALK_RE.test(text) ? 'documents' : undefined
}

const TOOL_CAPABILITY: Record<string, Capability> = {
  doc_write: 'documents',
  media_analyze: 'vision',
  media_generate_audio: 'speech',
  media_generate_video: 'video',
  media_generate_music: 'music'
}

export function isVisionRequest(userText: string, hasAttachments: boolean = false): boolean {
  if (hasAttachments) return true
  return VISION_REF_RE.test(userText)
}

export function visionBonusForModel(modelId: string, preset: ProviderPreset, isVision: boolean): number {
  if (!isVision) return 0
  const id = modelId.toLowerCase()
  if (VISION_CAPABLE_MODEL_RE.test(id) || preset === 'gemini' || preset === 'cli_claude' || preset === 'cli_codex') {
    return 65
  }
  if (TEXT_ONLY_MODEL_RE.test(id)) {
    return -50
  }
  return 0
}

export function classifyTask(userText: string, hasAttachments: boolean = false): TaskClassification {
  const text = userText.trim()
  if (
    PLANNING_RE.test(text) ||
    (text.length > 650 && /\n\s*(1\.|-|\*)/.test(text) && !CODING_RE.test(text.slice(0, 140)))
  ) {
    return { intent: 'planning', labelAr: 'تخطيط وتفكير', reason: 'طلب تخطيط أو تحليل معقّد' }
  }
  if (isVisionRequest(text, hasAttachments) && !/\b(npm|node|git|server|script|refactor|debug|api)\b/i.test(text)) {
    return { intent: 'fast', labelAr: 'تحليل بصري / مرفق', reason: 'طلب تحليل صورة أو تصميم مرفق' }
  }
  if (CODING_RE.test(text) || text.includes('```') || CODE_EXT_RE.test(text)) {
    return { intent: 'coding', labelAr: 'برمجة وأدوات', reason: 'مهمة كود أو تنفيذ أدوات' }
  }
  if (hasAttachments && text.length > 40) {
    return { intent: 'coding', labelAr: 'برمجة وأدوات', reason: 'تحليل مرفق مع طلب تفصيلي' }
  }
  return { intent: 'fast', labelAr: 'سريع / دردشة', reason: 'سؤال مباشر أو محادثة سريعة' }
}

export function classifyTaskWithContext(
  userText: string,
  hasAttachments: boolean = false,
  previousIntent?: TaskIntentKind
): TaskClassification {
  const text = userText.trim()
  if (previousIntent && CONTINUATION_RE.test(text)) {
    return {
      intent: previousIntent,
      labelAr: intentLabelAr(previousIntent),
      reason: 'متابعة المهمة السابقة'
    }
  }
  return classifyTask(text, hasAttachments)
}

export const BAD_MODEL_RE =
  /gemini-2\.5-flash-lite|gemma-3-(1|4|12)b|computer-use|transcribe|imagen|veo|aqa|bison|gecko|learnlm|deep-research|native-audio|live-preview|robotics|-exp\b|experimental|embed|guard|rerank|whisper|tts|diffusion/i

const CODING_STRONG_RE =
  /coder|claude-sonnet|claude-opus|gpt-5|gpt-4\.1|qwen-?3\.8-max|qwen3-coder|qwen4|deepseek-v4|deepseek-v3|deepseek-chat|kimi-k3|kimi-k2|gemini-3\.5-flash(?!-lite)|gemini-3\.5-pro|gemini-2\.5-pro|glm-5|mistral-large|llama-3\.3-70b/i

const PLANNING_STRONG_RE =
  /opus|sonnet|pro|max|ultra|reasoner|\br1\b|thinking|480b|550b|120b|kimi-k3|qwen-?3\.8-max|gpt-5|\bo3\b/i

const FAST_STRONG_RE = /(?:flash-lite|flash|\bmini\b|haiku|35b|8b|fast|lightning|openrouter\/free)/i

const SMALL_MODEL_RE = /(?:^|[-_/])(?:lite|mini|3b|4b)(?=$|[-_/])/i

export function scoreModelForIntent(
  modelId: string,
  preset: ProviderPreset,
  intent: TaskIntentKind,
  supportsTools?: boolean
): number {
  const id = modelId.toLowerCase()
  let score = 0

  if (BAD_MODEL_RE.test(id)) return -100
  if (supportsTools === false && intent !== 'fast') score -= 80
  if (supportsTools === true && intent !== 'fast') score += 10

  if (intent === 'coding') {
    if (CODING_STRONG_RE.test(id)) score += 45
    if (/-coder|coder-/i.test(id)) score += 10
    if (SMALL_MODEL_RE.test(id)) score -= 10
    if (preset === 'cli_claude' || preset === 'cli_codex') score += 35
  } else if (intent === 'planning') {
    if (PLANNING_STRONG_RE.test(id)) score += 50
    if (SMALL_MODEL_RE.test(id)) score -= 12
    if (preset === 'cli_claude' || preset === 'cli_codex') score += 40
  } else {
    if (FAST_STRONG_RE.test(id)) score += 42
    if (preset === 'ollama') score += 20
    if (/480b|550b|opus/i.test(id)) score -= 8
  }

  return score
}

export type ModelListFetcher = (
  profile: ConfiguredProviderProfile
) => Promise<{ ok: boolean; entries?: ProviderModelEntry[]; models: string[] }>

interface CacheRecord {
  profileId: string
  entries: ProviderModelEntry[]
  updatedAt: number
}

export class ModelPoolCache {
  private readonly ttlMs: number
  private readonly fetcher: ModelListFetcher
  private readonly now: () => number
  private readonly cache = new Map<string, CacheRecord>()

  constructor(
    opts: {
      ttlMs?: number
      fetcher?: ModelListFetcher
      now?: () => number
    } = {}
  ) {
    this.ttlMs = opts.ttlMs ?? 4 * 60 * 60 * 1000
    this.fetcher = opts.fetcher ?? ((p) => listProviderModels(p))
    this.now = opts.now ?? Date.now
  }

  private keyOf(p: ConfiguredProviderProfile): string {
    return `${p.id}:${p.baseURL.trim().replace(/\/+$/, '')}:${p.preset}`
  }

  getCachedEntries(profile: ConfiguredProviderProfile): ProviderModelEntry[] | null {
    const cached = this.cache.get(this.keyOf(profile))
    if (!cached) return null
    if (this.now() - cached.updatedAt >= this.ttlMs) return null
    return cached.entries
  }

  async getEntries(profile: ConfiguredProviderProfile, forceRefresh: boolean = false): Promise<ProviderModelEntry[]> {
    const key = this.keyOf(profile)
    const cached = this.cache.get(key)
    const currentNow = this.now()
    if (!forceRefresh && cached && currentNow - cached.updatedAt < this.ttlMs) {
      return cached.entries
    }

    try {
      const res = await this.fetcher(profile)
      if (res.ok) {
        const entries: ProviderModelEntry[] =
          res.entries && res.entries.length > 0
            ? res.entries
            : res.models.map((id) => ({
                id,
                isFree:
                  profile.preset === 'nvidia' ||
                  profile.preset === 'ollama' ||
                  /:free$|^free\//i.test(id) ||
                  id === 'openrouter/free'
              }))
        this.cache.set(key, { profileId: profile.id, entries, updatedAt: currentNow })
        return entries
      }
    } catch {
      /* fall through to stale cache */
    }
    return cached?.entries ?? []
  }

  clear(): void {
    this.cache.clear()
  }

  getStatus(): Array<{ profileId: string; count: number; freeCount: number; updatedAt: number }> {
    return [...this.cache.values()].map((rec) => ({
      profileId: rec.profileId,
      count: rec.entries.length,
      freeCount: rec.entries.filter((e) => e.isFree).length,
      updatedAt: rec.updatedAt
    }))
  }
}

function isUsableProfile(p: ConfiguredProviderProfile): boolean {
  if (!p.enabled) return false
  if (!p.model.trim() && !p.autoPool) return false
  const presetInfo = PROVIDER_PRESETS[p.preset]
  if (presetInfo?.needsKey && !p.apiKey.trim()) return false
  return true
}

function intentLabelAr(intent: TaskIntentKind): string {
  if (intent === 'planning') return 'تخطيط وتفكير'
  if (intent === 'coding') return 'برمجة وأدوات'
  return 'سريع / دردشة'
}

export async function resolveOrchestratedRoute(opts: {
  profiles: ConfiguredProviderProfile[]
  activeId?: string
  preferredProviderId?: string
  preferredModelId?: string
  orchestratorProviderId?: string
  orchestratorModelId?: string
  stickyWinnerKey?: string
  mode: RoutingMode
  userText: string
  hasAttachments?: boolean
  poolCache: ModelPoolCache
  router: ProviderRouter
  intentOverride?: TaskIntentKind
  previousIntent?: TaskIntentKind
  now?: () => number
}): Promise<RoutingDecision> {
  const usable = opts.profiles.filter(isUsableProfile)
  if (usable.length === 0) {
    return {
      mode: opts.mode,
      intent: opts.intentOverride ?? 'fast',
      intentLabel: intentLabelAr(opts.intentOverride ?? 'fast'),
      provider: '',
      providerLabel: '',
      model: '',
      poolSize: 0,
      reason: 'لا يوجد مزوّد مفعّل',
      candidates: []
    }
  }

  const now = (opts.now ?? Date.now)()
  const healthMap = new Map(opts.router.getHealth().map((h) => [h.key, h]))
  const isHealthy = (providerId: string, model: string): boolean => {
    const h = healthMap.get(`${providerId}:${model}`)
    return !(h?.blockedUntil && h.blockedUntil > now)
  }

  if (opts.mode === 'manual') {
    const explicitMatched = opts.preferredProviderId
      ? usable.find((p) => p.id === opts.preferredProviderId)
      : undefined
    const targetId = opts.preferredProviderId ?? opts.activeId
    const manualUsable = explicitMatched
      ? [explicitMatched]
      : usable.filter((p) => p.id === targetId || !p.preset.startsWith('cli_'))
    const sortedProfiles = explicitMatched
      ? [explicitMatched]
      : targetId
        ? [
            ...manualUsable.filter((p) => p.id === targetId),
            ...manualUsable.filter((p) => p.id !== targetId)
          ]
        : manualUsable
    const candidates: ProviderCandidate[] = []
    const seen = new Set<string>()

    for (const p of sortedProfiles) {
      const adapter = createAdapterForProfile(p)
      if (
        opts.preferredProviderId &&
        p.id === opts.preferredProviderId &&
        opts.preferredModelId &&
        opts.preferredModelId.trim()
      ) {
        const pinnedModel = opts.preferredModelId.trim()
        const key = `${p.id}:${pinnedModel}`
        if (!seen.has(key)) {
          seen.add(key)
          candidates.push({ providerId: p.id, providerLabel: p.label, model: pinnedModel, adapter })
        }
      }
      const primaryModel = p.model.trim()
      if (primaryModel && !seen.has(`${p.id}:${primaryModel}`)) {
        seen.add(`${p.id}:${primaryModel}`)
        candidates.push({ providerId: p.id, providerLabel: p.label, model: primaryModel, adapter })
      }
      if (p.autoPool) {
        const entries = await opts.poolCache.getEntries(p)
        const free = entries.filter((e) => e.isFree)
        const pool = free.length > 0 ? free : entries
        const ranked = [...pool]
          .filter((e) => e.id !== primaryModel && e.supportsTools !== false && !BAD_MODEL_RE.test(e.id))
          .sort(
            (a, b) =>
              scoreModelForIntent(b.id, p.preset, 'coding', b.supportsTools) -
              scoreModelForIntent(a.id, p.preset, 'coding', a.supportsTools)
          )
          .slice(0, 3)
        for (const e of ranked) {
          if (seen.has(`${p.id}:${e.id}`)) continue
          seen.add(`${p.id}:${e.id}`)
          candidates.push({ providerId: p.id, providerLabel: p.label, model: e.id, adapter })
        }
      }
    }

    const capped = candidates.slice(0, 12)
    const top = capped[0]
    return {
      mode: 'manual',
      intent: opts.intentOverride ?? 'coding',
      intentLabel: 'يدوي',
      provider: top?.providerId ?? '',
      providerLabel: top?.providerLabel ?? '',
      model: top?.model ?? '',
      poolSize: capped.length,
      reason: 'اختيار يدوي للموديل',
      candidates: capped
    }
  }

  const classification: TaskClassification = opts.intentOverride
    ? {
        intent: opts.intentOverride,
        labelAr: intentLabelAr(opts.intentOverride),
        reason: opts.intentOverride === 'planning' ? 'مرحلة التخطيط' : 'مرحلة التنفيذ'
      }
    : classifyTaskWithContext(opts.userText, Boolean(opts.hasAttachments), opts.previousIntent)

  const intent = classification.intent
  interface RankedCandidate {
    candidate: ProviderCandidate
    healthy: boolean
    score: number
    order: number
  }
  const expanded: RankedCandidate[] = []
  const seen = new Set<string>()
  let orderCounter = 0

  const healthBonusOf = (providerId: string, model: string): number => {
    const key = `${providerId}:${model}`
    const h = healthMap.get(key)
    let bonus = 0
    if (h?.lastOkAt && now - h.lastOkAt < 10 * 60_000) {
      bonus += 12
      if (h.lastLatencyMs !== undefined) {
        if (h.lastLatencyMs < 8_000) bonus += 6
        else if (h.lastLatencyMs > 20_000) bonus -= 10
      }
    }
    if (opts.stickyWinnerKey && key === opts.stickyWinnerKey && isHealthy(providerId, model)) {
      bonus += 35
    }
    return bonus
  }

  // Exclude CLI profiles from automatic routing unless explicitly chosen — or when no API profiles exist (#33).
  const nonCliOrSelected = usable.filter((p) => !p.preset.startsWith('cli_') || p.id === opts.orchestratorProviderId)
  const autoProfiles = nonCliOrSelected.length > 0 ? nonCliOrSelected : usable
  const poolCandidates = autoProfiles.filter((p) => p.autoPool)
  const entriesByProfileId = new Map<string, ProviderModelEntry[]>()
  const coldProfiles: ConfiguredProviderProfile[] = []
  for (const p of poolCandidates) {
    const cached = opts.poolCache.getCachedEntries(p)
    if (cached) entriesByProfileId.set(p.id, cached)
    else coldProfiles.push(p)
  }
  if (coldProfiles.length > 0) {
    const fetchAll = Promise.all(
      coldProfiles.map(async (p) => {
        const res = await opts.poolCache.getEntries(p).catch(() => [])
        entriesByProfileId.set(p.id, res)
      })
    )
    let timeoutId: ReturnType<typeof setTimeout> | undefined
    const cap = new Promise<void>((resolve) => {
      timeoutId = setTimeout(resolve, 2_500)
      timeoutId.unref?.()
    })
    await Promise.race([fetchAll, cap])
    if (timeoutId) clearTimeout(timeoutId)
  }

  const visionTask = isVisionRequest(opts.userText, Boolean(opts.hasAttachments))

  for (let pIdx = 0; pIdx < autoProfiles.length; pIdx++) {
    const p = autoProfiles[pIdx]
    const adapter = createAdapterForProfile(p)
    const roleBonus =
      p.role === intent ? 40 : !p.role || p.role === 'auto' ? 0 : -35

    const explicitMatch =
      opts.orchestratorProviderId &&
      p.id === opts.orchestratorProviderId &&
      opts.orchestratorModelId &&
      opts.orchestratorModelId.trim()
        ? opts.orchestratorModelId.trim()
        : undefined
    if (explicitMatch && !seen.has(`${p.id}:${explicitMatch}`)) {
      seen.add(`${p.id}:${explicitMatch}`)
      const baseScore = scoreModelForIntent(explicitMatch, p.preset, intent) + visionBonusForModel(explicitMatch, p.preset, visionTask)
      const orchBonus = intent === 'planning' ? 80 : intent === 'coding' ? 35 : 15
      expanded.push({
        candidate: { providerId: p.id, providerLabel: p.label, model: explicitMatch, adapter },
        healthy: isHealthy(p.id, explicitMatch),
        score: roleBonus + baseScore + orchBonus + healthBonusOf(p.id, explicitMatch) + 10,
        order: orderCounter++
      })
    }

    const primaryModel = p.model.trim()
    if (primaryModel && !seen.has(`${p.id}:${primaryModel}`)) {
      seen.add(`${p.id}:${primaryModel}`)
      const baseScore = scoreModelForIntent(primaryModel, p.preset, intent) + visionBonusForModel(primaryModel, p.preset, visionTask)
      const orchBonus =
        opts.orchestratorProviderId && p.id === opts.orchestratorProviderId && !explicitMatch
          ? intent === 'planning'
            ? 80
            : intent === 'coding'
              ? 35
              : 15
          : 0
      expanded.push({
        candidate: { providerId: p.id, providerLabel: p.label, model: primaryModel, adapter },
        healthy: isHealthy(p.id, primaryModel),
        score: roleBonus + baseScore + orchBonus + healthBonusOf(p.id, primaryModel) + 18,
        order: orderCounter++
      })
    }

    if (p.autoPool) {
      const entries = entriesByProfileId.get(p.id) ?? []
      const freeOnly = entries.filter((e) => e.isFree)
      const pool = freeOnly.length > 0 ? freeOnly : entries
      const filtered = pool.filter((e) => {
        if (e.id === primaryModel) return false
        if (BAD_MODEL_RE.test(e.id)) return false
        if (intent !== 'fast' && e.supportsTools === false) return false
        return true
      })
      const rankedPool = filtered
        .sort(
          (a, b) =>
            (scoreModelForIntent(b.id, p.preset, intent, b.supportsTools) + visionBonusForModel(b.id, p.preset, visionTask)) -
            (scoreModelForIntent(a.id, p.preset, intent, a.supportsTools) + visionBonusForModel(a.id, p.preset, visionTask))
        )
        .slice(0, 4)

      for (const entry of rankedPool) {
        const key = `${p.id}:${entry.id}`
        if (seen.has(key)) continue
        seen.add(key)
        expanded.push({
          candidate: { providerId: p.id, providerLabel: p.label, model: entry.id, adapter },
          healthy: isHealthy(p.id, entry.id),
          score: roleBonus + scoreModelForIntent(entry.id, p.preset, intent, entry.supportsTools) + visionBonusForModel(entry.id, p.preset, visionTask) + healthBonusOf(p.id, entry.id),
          order: orderCounter++
        })
      }
    }
  }

  expanded.sort((a, b) => {
    if (a.healthy !== b.healthy) return a.healthy ? -1 : 1
    if (b.score !== a.score) return b.score - a.score
    return a.order - b.order
  })

  const candidates = expanded.slice(0, 12).map((r) => r.candidate)
  const top = candidates[0]
  return {
    mode: opts.mode,
    intent,
    intentLabel: classification.labelAr,
    provider: top?.providerId ?? '',
    providerLabel: top?.providerLabel ?? '',
    model: top?.model ?? '',
    poolSize: candidates.length,
    reason: classification.reason,
    candidates
  }
}
