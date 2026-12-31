import type { ModelListRow } from '../types'

export type { ModelListRow }
export type ModelSort = 'strength' | 'coding' | 'price'
export type ModelFilter = 'all' | 'account' | 'paid_key' | 'free'

export interface ArrangedModels {
  ranked: Array<{ rank: number; row: ModelListRow }>
  /** Chat models with nothing to rank them by. */
  unrated: ModelListRow[]
  /** Models that make pictures, voice or video; no general score covers them. */
  makers: ModelListRow[]
}

const hasOnlyPaidKeys = (row: ModelListRow): boolean => row.accounts.every((a) => a.cost === 'paid_key')

/** Lower is better. A chat reads about three times what it writes. */
function costOf(row: ModelListRow): number | undefined {
  if (!hasOnlyPaidKeys(row)) return 0
  return row.pricePerM && (row.pricePerM.input * 3 + row.pricePerM.output) / 4
}

function sortKey(row: ModelListRow, sort: ModelSort): number | undefined {
  if (sort === 'price') return costOf(row)
  const score = sort === 'coding' ? row.coding : row.strength
  return score === undefined ? undefined : -score
}

export function arrangeModels(rows: ModelListRow[], sort: ModelSort, filter: ModelFilter): ArrangedModels {
  const shown = rows.filter((row) => filter === 'all' || row.accounts.some((a) => a.cost === filter))
  const chat = shown.filter((row) => row.makes.length === 0)
  const keyed = chat
    .flatMap((row) => {
      const key = sortKey(row, sort)
      return key === undefined ? [] : [{ key, row }]
    })
    .sort((a, b) => a.key - b.key || (b.row.strength ?? -1) - (a.row.strength ?? -1))
  return {
    ranked: keyed.map(({ key, row }) => ({ rank: keyed.findIndex((k) => k.key === key) + 1, row })),
    unrated: chat.filter((row) => sortKey(row, sort) === undefined),
    makers: shown.filter((row) => row.makes.length > 0)
  }
}
