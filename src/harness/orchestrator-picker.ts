import type { ModelCard } from './model-registry'
import type { QuotaLedger } from './quota-ledger'

export type StepGrade = 1 | 2 | 3 | 4

export interface OrchestratorSettings {
  minOrchestratorContext: number
  orchestratorOrder: string[]
  confidential?: boolean
}

export const DEFAULT_ORCHESTRATOR_SETTINGS: OrchestratorSettings = {
  minOrchestratorContext: 200_000,
  orchestratorOrder: ['claude', 'gemini', 'openai'],
  confidential: false
}

export type OrchestratorPick =
  | { kind: 'use'; card: ModelCard }
  | { kind: 'ask_owner'; resetsAt?: number; freeOption?: ModelCard; reason?: string }

export function isCardExpired(card: Pick<ModelCard, 'expiresAt'>, now: number = Date.now()): boolean {
  if (!card.expiresAt) return false
  const ts = Date.parse(card.expiresAt)
  return Number.isFinite(ts) && ts <= now
}

export function extractModelVersion(modelId: string): number {
  const m = modelId.match(/(?:^|[-_/\s])(\d+)(?:[.-](\d+))?(?=$|[-_/\s])/i)
  if (!m) {
    const any = modelId.match(/(\d+)[.-](\d+)/)
    if (any) return Number(`${any[1]}.${any[2]}`)
    const single = modelId.match(/(\d+)/)
    return single ? Number(single[1]) : 0
  }
  return Number(`${m[1]}.${m[2] ?? '0'}`)
}

type Intent = 'orchestrator' | 'coding' | 'general'

/**
 * The public score, or for an unscored model the lowest one in its own class (same vendor and size),
 * so a new strong model does not fall behind an old light one just because nobody measured it yet.
 */
function scorer(cards: ModelCard[], intent: Intent): (card: ModelCard) => number {
  const measured = (c: ModelCard): number | undefined => (intent === 'coding' ? c.scores.coding : c.scores.intelligence)
  const classOf = (c: ModelCard): string => `${c.provider}:${modelWeight(c.modelId)}`
  const lowest = new Map<string, number>()
  for (const card of cards) {
    const score = measured(card)
    if (score !== undefined) lowest.set(classOf(card), Math.min(score, lowest.get(classOf(card)) ?? score))
  }
  return (card) => measured(card) ?? lowest.get(classOf(card)) ?? -1
}

function rankStrength(a: ModelCard, b: ModelCard, intent: Intent, scoreOf: (card: ModelCard) => number): number {
  // Latest Opus always leads for Claude orchestrators
  if (intent === 'orchestrator') {
    const aOpus = a.provider === 'claude' && /opus/i.test(a.modelId) ? 1 : 0
    const bOpus = b.provider === 'claude' && /opus/i.test(b.modelId) ? 1 : 0
    if (aOpus !== bOpus) return bOpus - aOpus
    if (aOpus === 1 && bOpus === 1) {
      const va = extractModelVersion(a.modelId)
      const vb = extractModelVersion(b.modelId)
      if (va !== vb) return vb - va
    }
  }

  if (scoreOf(a) !== scoreOf(b)) return scoreOf(b) - scoreOf(a)
  const isMeasured = (c: ModelCard): number => Number((intent === 'coding' ? c.scores.coding : c.scores.intelligence) !== undefined)
  if (isMeasured(a) !== isMeasured(b)) return isMeasured(b) - isMeasured(a)

  const secondaryA = a.scores.agentic ?? -1
  const secondaryB = b.scores.agentic ?? -1
  if (secondaryA !== secondaryB) return secondaryB - secondaryA

  const examA = a.exam?.passed ? a.exam.score : -1
  const examB = b.exam?.passed ? b.exam.score : -1
  if (examA !== examB) return examB - examA

  // Unscored models: a light one never outranks a stronger class just for a newer number.
  const weight = modelWeight(b.modelId) - modelWeight(a.modelId)
  if (weight !== 0) return weight

  const relA = a.releasedAt ? Date.parse(a.releasedAt) : 0
  const relB = b.releasedAt ? Date.parse(b.releasedAt) : 0
  if (relA !== relB) return relB - relA

  const va = extractModelVersion(a.modelId)
  const vb = extractModelVersion(b.modelId)
  if (va !== vb) return vb - va

  // Slight tie-breaker for known high-tier reasoning models
  const tierHint = (m: ModelCard): number => {
    const id = m.modelId.toLowerCase()
    if (/opus/.test(id)) return 5
    if (/sonnet|pro|gpt-5/.test(id)) return 4
    if (/flash|gpt-4\.1/.test(id)) return 3
    if (/haiku|mini/.test(id)) return 2
    return 1
  }
  return tierHint(b) - tierHint(a)
}

function strongest(cards: ModelCard[], intent: Intent = 'orchestrator'): ModelCard | undefined {
  if (cards.length === 0) return undefined
  const scoreOf = scorer(cards, intent)
  return [...cards].sort((a, b) => rankStrength(a, b, intent, scoreOf))[0]
}

/** Every paid model, in the order to try them: provider order first, strongest first inside it. */
export function rankPaidFallbacks(cards: ModelCard[], providerOrder: string[]): ModelCard[] {
  const place = (c: ModelCard): number => {
    const i = providerOrder.indexOf(c.provider)
    return i >= 0 ? i : providerOrder.length
  }
  const paid = cards.filter((c) => c.cost !== 'free' && !MEDIA_MODEL_RE.test(c.modelId))
  const scoreOf = scorer(paid, 'orchestrator')
  return paid.sort((a, b) => place(a) - place(b) || rankStrength(a, b, 'orchestrator', scoreOf))
}

export function pickOrchestrator(
  cards: ModelCard[],
  quota: QuotaLedger,
  settings: OrchestratorSettings = DEFAULT_ORCHESTRATOR_SETTINGS,
  now: number = Date.now()
): OrchestratorPick {
  const able = cards.filter((c) => {
    if (c.tools !== 'yes' || c.structured !== 'yes') return false
    if (!c.input.includes('image')) return false
    if ((c.contextTokens ?? 0) < settings.minOrchestratorContext) return false
    if (c.exam !== undefined && !c.exam.passed) return false
    if (isCardExpired(c, now)) return false
    if (!quota.isOpen(c, now)) return false
    if (settings.confidential && (!c.confidentialOk || c.cost === 'free')) return false
    if (MEDIA_MODEL_RE.test(c.modelId)) return false
    return true
  })

  for (const provider of settings.orchestratorOrder) {
    const paidForProvider = able.filter((c) => c.cost !== 'free' && c.provider === provider)
    const best = strongest(paidForProvider, 'orchestrator')
    if (best) return { kind: 'use', card: best }
  }

  // Fallback to any other open paid/account orchestrator before asking owner
  const anyOtherPaid = able.filter(
    (c) => c.cost !== 'free' && !settings.orchestratorOrder.includes(c.provider)
  )
  const bestOtherPaid = strongest(anyOtherPaid, 'orchestrator')
  if (bestOtherPaid) return { kind: 'use', card: bestOtherPaid }

  // NEVER silently fall back to free — always ask the owner!
  return {
    kind: 'ask_owner',
    resetsAt: quota.nextPaidReset(cards, now),
    freeOption: settings.confidential ? undefined : strongest(able.filter((c) => c.cost === 'free'), 'orchestrator')
  }
}

/** The model the owner picked by hand, if it can be used right now; otherwise the automatic pick. */
export function chooseOrchestrator(
  cards: ModelCard[],
  quota: QuotaLedger,
  settings: OrchestratorSettings = DEFAULT_ORCHESTRATOR_SETTINGS,
  chosen?: { providerId?: string; modelId?: string },
  now: number = Date.now()
): OrchestratorPick {
  if (chosen?.providerId) {
    const card = cards.find(
      (c) =>
        c.accountId === chosen.providerId &&
        (!chosen.modelId || c.modelId === chosen.modelId) &&
        !isCardExpired(c, now) &&
        quota.isOpen(c, now) &&
        (!settings.confidential || (c.confidentialOk && c.cost !== 'free'))
    )
    // Naming a free model is itself the consent that the automatic pick would ask for.
    if (card) return { kind: 'use', card }
  }
  return pickOrchestrator(cards, quota, settings, now)
}

/** 1 = light (haiku, flash-lite, mini), 2 = middle (sonnet, flash), 3 = strongest. */
function modelWeight(modelId: string): 1 | 2 | 3 {
  if (/haiku|flash-lite|[-_]mini\b|\bnano\b/i.test(modelId)) return 1
  if (/sonnet|flash/i.test(modelId)) return 2
  return 3
}

const MEDIA_MODEL_RE = /omni|image|tts|audio|lyria|veo|embedding/i

/** The lightest paid model that still meets the grade, so easy work does not burn the big quota. */
function lightestFor(grade: 1 | 2, paid: ModelCard[], intent: 'coding' | 'general'): ModelCard | undefined {
  const order = (c: ModelCard): number => {
    const i = DEFAULT_ORCHESTRATOR_SETTINGS.orchestratorOrder.indexOf(c.provider)
    return i >= 0 ? i : 99
  }
  for (let weight = grade; weight <= 3; weight++) {
    const bucket = paid.filter((c) => modelWeight(c.modelId) === weight && !MEDIA_MODEL_RE.test(c.modelId))
    if (bucket.length === 0) continue
    const first = Math.min(...bucket.map(order))
    return strongest(
      bucket.filter((c) => order(c) === first),
      intent
    )
  }
  return strongest(paid, intent)
}

export function pickStepExecutor(opts: {
  grade: StepGrade
  kind: string
  cards: ModelCard[]
  quota: QuotaLedger
  confidential?: boolean
  excludeProviders?: string[]
  excludeKeys?: string[]
  minGrade?: StepGrade
  now?: number
  /** Free models are used only after the owner said yes. */
  allowFree?: boolean
}): ModelCard | undefined {
  const now = opts.now ?? Date.now()
  const effectiveGrade = Math.max(opts.grade, opts.minGrade ?? 1) as StepGrade
  const excludedProviders = new Set((opts.excludeProviders ?? []).map((p) => p.toLowerCase()))
  const excludedKeys = new Set(opts.excludeKeys ?? [])

  const open = opts.cards.filter((c) => {
    if (isCardExpired(c, now)) return false
    if (!opts.quota.isOpen(c, now)) return false
    if (excludedProviders.has(c.provider.toLowerCase())) return false
    if (excludedKeys.has(c.key)) return false
    if (opts.confidential && (!c.confidentialOk || c.cost === 'free')) return false
    if (opts.kind === 'code' || opts.kind === 'ui') {
      if (c.tools === 'no') return false
    }
    return true
  })

  const intent: 'orchestrator' | 'coding' | 'general' =
    opts.kind === 'code' || opts.kind === 'ui' ? 'coding' : 'general'

  const freeCards = opts.allowFree ? open.filter((c) => c.cost === 'free') : []
  const paidCards = open.filter((c) => c.cost !== 'free')

  if (effectiveGrade <= 2) {
    if (!opts.confidential && freeCards.length > 0) {
      return strongest(freeCards, intent)
    }
    return lightestFor(effectiveGrade <= 1 ? 1 : 2, paidCards, intent === 'coding' ? 'coding' : 'general')
  }

  if (effectiveGrade === 3) {
    return strongest(paidCards, intent)
  }

  // Grade 4: strictly orchestrator-capable paid models (never downgrade!)
  const orchGrade = paidCards.filter(
    (c) => c.tools === 'yes' && c.structured === 'yes' && (c.contextTokens ?? 0) >= 128_000
  )
  return strongest(orchGrade, 'orchestrator') ?? strongest(paidCards, 'orchestrator')
}

export function pickCrossVendorReviewer(
  executorProvider: string,
  cards: ModelCard[],
  quota: QuotaLedger,
  confidential: boolean = false,
  now: number = Date.now()
): ModelCard | undefined {
  const execVendor = executorProvider.toLowerCase()
  const candidates = cards.filter((c) => {
    if (c.provider.toLowerCase() === execVendor) return false
    if (isCardExpired(c, now)) return false
    if (!quota.isOpen(c, now)) return false
    if (confidential && (!c.confidentialOk || c.cost === 'free')) return false
    return true
  })
  return strongest(candidates.filter((c) => c.cost !== 'free'), 'orchestrator') ?? strongest(candidates, 'orchestrator')
}

/** Moves (or inserts) the chosen candidate to the front of a fallback list. */
export function putFirst<T extends { providerId: string; model: string }>(list: T[], first: T): T[] {
  return [first, ...list.filter((c) => c.providerId !== first.providerId || c.model !== first.model)]
}
