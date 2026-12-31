import { AudioLines, FileText, Image, RefreshCw, Video, Wrench } from 'lucide-react'
import { useEffect, useState, type ReactElement } from 'react'
import { harnessClient } from '../lib/harness-client'
import { getUiStrings, type UiLang } from '../lib/i18n'
import { arrangeModels, type ModelFilter, type ModelSort } from '../lib/model-list'
import type { ModelListRow, ModelListState } from '../types'

const SORTS: ModelSort[] = ['strength', 'coding', 'price']
const FILTERS: ModelFilter[] = ['all', 'account', 'paid_key', 'free']
const READ_ICONS = { image: Image, audio: AudioLines, video: Video, file: FileText }

const shortCount = (tokens: number): string => (tokens >= 1_000_000 ? `${Math.floor(tokens / 1_000_000)}M` : `${Math.round(tokens / 1000)}K`)

function Pills<T extends string>(props: { label: string; options: T[]; names: Record<T, string>; value: T; onPick: (value: T) => void }): ReactElement {
  return (
    <div className="model-pills" role="group" aria-label={props.label}>
      <span className="cap-provider">{props.label}</span>
      {props.options.map((option) => (
        <button
          key={option}
          type="button"
          className={`tier-pill ${props.value === option ? 'active' : ''}`}
          aria-pressed={props.value === option}
          onClick={() => props.onPick(option)}
        >
          {props.names[option]}
        </button>
      ))}
    </div>
  )
}

function ModelRow({ row, rank, sort, lang }: { row: ModelListRow; rank?: number; sort: ModelSort; lang: UiLang }): ReactElement {
  const s = getUiStrings(lang)
  const score = sort === 'coding' ? row.coding : row.strength
  const costs = [...new Set(row.accounts.map((a) => a.cost))]
  return (
    <li className="model-row">
      <span className="model-rank">{rank ?? '–'}</span>
      <div className="model-main">
        <div className="model-title">
          <strong className="ltr" title={row.modelId}>
            {row.name}
          </strong>
          {costs.map((cost) => (
            <span key={cost} className={`model-cost ${cost}`} title={row.accounts.filter((a) => a.cost === cost).map((a) => a.label).join(' · ')}>
              {s.modelFilters[cost]}
            </span>
          ))}
        </div>
        <div className="model-features">
          {row.tools === 'yes' && (
            <span>
              <Wrench size={12} /> {s.modelTools}
            </span>
          )}
          {row.reads.map((kind) => {
            const Icon = READ_ICONS[kind]
            return (
              <span key={kind}>
                <Icon size={12} /> {s.modelReads[kind]}
              </span>
            )
          })}
          {row.makes.map((kind) => (
            <span key={kind} className="makes">
              {s.modelMakes[kind]}
            </span>
          ))}
          {row.tools === 'no' && <span>{s.modelNoTools}</span>}
          {row.tools === 'unknown' && row.reads.length + row.makes.length === 0 && <span>{s.modelUnknown}</span>}
        </div>
        <div className="model-details">
          {costs.includes('paid_key') && row.pricePerM && (
            <span>
              {s.modelPriceIn} <bdi>${row.pricePerM.input}</bdi> · {s.modelPriceOut} <bdi>${row.pricePerM.output}</bdi>
            </span>
          )}
          {/* A personal account sets its own limit, so the public one would mislead. */}
          {!costs.every((c) => c === 'account') && row.contextTokens && <span>{s.modelContext(shortCount(row.contextTokens))}</span>}
          {sort === 'price' && row.strength !== undefined && <span>{s.modelStrength(row.strength)}</span>}
        </div>
      </div>
      {sort !== 'price' && score !== undefined && (
        <div className="model-score">
          <strong>{score}</strong>
          <span className="model-bar">
            <span style={{ width: `${Math.min(100, score)}%` }} />
          </span>
        </div>
      )}
    </li>
  )
}

/** The owner's models from strongest to weakest, with what each one can do. */
export function ModelList({ lang }: { lang: UiLang }): ReactElement {
  const s = getUiStrings(lang)
  const [state, setState] = useState<ModelListState | null>(null)
  const [error, setError] = useState('')
  const [loading, setLoading] = useState(false)
  const [sort, setSort] = useState<ModelSort>('strength')
  const [filter, setFilter] = useState<ModelFilter>('all')

  const load = async (refresh: boolean): Promise<void> => {
    setLoading(true)
    setError('')
    try {
      setState(await harnessClient.getModelList(refresh))
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err))
    } finally {
      setLoading(false)
    }
  }

  useEffect(() => {
    void load(false)
  }, [])

  const { ranked, unrated, makers } = arrangeModels(state?.models ?? [], sort, filter)
  const date = state?.updatedAt ? new Date(state.updatedAt).toLocaleDateString(lang === 'ar' ? 'ar-SY' : 'en-GB') : ''
  return (
    <>
      <div className="cap-head">
        <span className="cap-note">{state?.updatedAt === 0 ? s.modelNoScores : s.modelSource(date)}</span>
        <button type="button" className="btn btn-sm" disabled={loading} onClick={() => void load(true)}>
          <RefreshCw size={12} />
          {loading ? s.modelLoading : s.modelRefresh}
        </button>
      </div>
      {error && <div className="test-err">{error}</div>}
      <Pills label={s.modelSortLabel} options={SORTS} names={s.modelSorts} value={sort} onPick={setSort} />
      <Pills label={s.modelFilterLabel} options={FILTERS} names={s.modelFilters} value={filter} onPick={setFilter} />
      {state && ranked.length + unrated.length + makers.length === 0 && <div className="cap-note">{s.modelEmpty}</div>}
      <ol className="model-list">
        {ranked.map(({ rank, row }) => (
          <ModelRow key={row.modelId} row={row} rank={rank} sort={sort} lang={lang} />
        ))}
      </ol>
      {makers.length > 0 && (
        <details open className="model-group">
          <summary>{s.modelMakersTitle(makers.length)}</summary>
          <ul className="model-list">
            {makers.map((row) => (
              <ModelRow key={row.modelId} row={row} sort={sort} lang={lang} />
            ))}
          </ul>
        </details>
      )}
      {unrated.length > 0 && (
        <details className="model-group">
          <summary>{s.modelUnratedTitle(unrated.length)}</summary>
          <ul className="model-list">
            {unrated.map((row) => (
              <ModelRow key={row.modelId} row={row} sort={sort} lang={lang} />
            ))}
          </ul>
        </details>
      )}
    </>
  )
}
