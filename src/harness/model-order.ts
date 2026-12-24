/** `claude-opus-5-5` -> family `claude-opus-#`, version 5.5. */
function parse(id: string): { family: string; version: number } {
  const m = id.match(/(\d+)(?:[.-](\d{1,2}))?(?!\d)/)
  if (!m) return { family: id, version: 0 }
  return { family: id.replace(m[0], '#').toLowerCase(), version: Number(m[1]) * 100 + Number(m[2] ?? 0) }
}

/** Keeps the list's order, except that siblings of one family are gathered newest first. */
export function newestFirstWithinFamily<T extends { id: string }>(models: T[]): T[] {
  const families = new Map<string, T[]>()
  for (const model of models) {
    const { family } = parse(model.id)
    families.set(family, [...(families.get(family) ?? []), model])
  }
  return [...families.values()].flatMap((list) => list.sort((a, b) => parse(b.id).version - parse(a.id).version))
}
