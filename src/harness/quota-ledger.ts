import fs from 'node:fs'
import { quarantineCorruptFile, writeJsonAtomic } from './atomic-write'

export type QuotaLimitKind = 'minute' | 'day' | 'week' | 'credits' | 'region' | 'auth'

export interface QuotaRecord {
  key: string
  accountId: string
  modelId?: string
  kind: QuotaLimitKind
  resetsAt: number
  source: 'provider' | 'estimate'
  reason: string
  updatedAt: number
}

export interface RecordLimitInput {
  key: string
  accountId: string
  modelId?: string
  kind: QuotaLimitKind
  resetsAt?: number
  source?: 'provider' | 'estimate'
  reason?: string
}

export function defaultResetMsForKind(kind: QuotaLimitKind): number {
  switch (kind) {
    case 'minute':
      return 60_000
    case 'day':
      return 24 * 60 * 60_000
    case 'week':
      return 7 * 24 * 60 * 60_000
    case 'credits':
      return 6 * 60 * 60_000
    case 'region':
      return 30 * 24 * 60 * 60_000
    case 'auth':
      return 5 * 60_000
  }
}

export class QuotaLedger {
  readonly filePath: string
  private readonly records = new Map<string, QuotaRecord>()
  private readonly now: () => number

  constructor(filePath: string, opts?: { now?: () => number }) {
    this.filePath = filePath
    this.now = opts?.now ?? Date.now
    this.load()
  }

  private load(): void {
    try {
      if (!fs.existsSync(this.filePath)) return
      const parsed = JSON.parse(fs.readFileSync(this.filePath, 'utf8')) as unknown
      if (!Array.isArray(parsed)) return
      for (const item of parsed) {
        if (
          item &&
          typeof item === 'object' &&
          typeof (item as QuotaRecord).key === 'string' &&
          typeof (item as QuotaRecord).resetsAt === 'number'
        ) {
          const rec = item as QuotaRecord
          this.records.set(rec.key, rec)
        }
      }
    } catch {
      quarantineCorruptFile(this.filePath)
      this.records.clear()
    }
  }

  private persist(): void {
    writeJsonAtomic(this.filePath, [...this.records.values()])
  }

  recordLimit(input: RecordLimitInput): QuotaRecord {
    const now = this.now()
    const resetsAt =
      typeof input.resetsAt === 'number' && Number.isFinite(input.resetsAt) && input.resetsAt > now
        ? input.resetsAt
        : now + defaultResetMsForKind(input.kind)
    const rec: QuotaRecord = {
      key: input.key,
      accountId: input.accountId,
      ...(input.modelId ? { modelId: input.modelId } : {}),
      kind: input.kind,
      resetsAt,
      source: input.source ?? 'estimate',
      reason: (input.reason ?? input.kind).slice(0, 240),
      updatedAt: now
    }
    this.records.set(rec.key, rec)
    this.persist()
    return rec
  }

  isOpen(target: { key: string; accountId: string }, now?: number): boolean {
    const t = now ?? this.now()
    const modelRec = this.records.get(target.key)
    if (modelRec && modelRec.resetsAt > t) return false
    const acctRec = this.records.get(target.accountId)
    if (acctRec && acctRec.resetsAt > t) return false
    return true
  }

  getActiveRecord(target: { key: string; accountId: string }, now?: number): QuotaRecord | undefined {
    const t = now ?? this.now()
    const modelRec = this.records.get(target.key)
    if (modelRec && modelRec.resetsAt > t) return modelRec
    const acctRec = this.records.get(target.accountId)
    if (acctRec && acctRec.resetsAt > t) return acctRec
    return undefined
  }

  nextPaidReset(
    cards: Array<{ key: string; accountId: string; cost: 'free' | 'account' | 'paid_key' }>,
    now?: number
  ): number | undefined {
    const t = now ?? this.now()
    let earliest: number | undefined
    for (const c of cards) {
      if (c.cost === 'free') continue
      const rec = this.getActiveRecord(c, t)
      if (rec && (earliest === undefined || rec.resetsAt < earliest)) {
        earliest = rec.resetsAt
      }
    }
    return earliest
  }

  listActive(now?: number): QuotaRecord[] {
    const t = now ?? this.now()
    return [...this.records.values()]
      .filter((r) => r.resetsAt > t)
      .sort((a, b) => a.resetsAt - b.resetsAt)
  }

  clear(key: string): boolean {
    const removed = this.records.delete(key)
    if (removed) this.persist()
    return removed
  }

  /** Forgets everything recorded against one account, e.g. after its API key was replaced. */
  clearAccount(accountId: string): void {
    let removed = false
    for (const [k, rec] of this.records.entries()) {
      if (rec.accountId === accountId && this.records.delete(k)) removed = true
    }
    if (removed) this.persist()
  }

  pruneExpired(now?: number): number {
    const t = now ?? this.now()
    let pruned = 0
    for (const [k, rec] of this.records.entries()) {
      if (rec.resetsAt <= t) {
        this.records.delete(k)
        pruned += 1
      }
    }
    if (pruned > 0) this.persist()
    return pruned
  }
}
