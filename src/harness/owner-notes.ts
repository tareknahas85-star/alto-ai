import fs from 'node:fs'
import { quarantineCorruptFile, writeJsonAtomic } from './atomic-write'

export interface OwnerNote {
  id: string
  text: string
}

/** Drops anything that is not a note with an id and some text; undefined when the list itself is wrong. */
export function parseNotes(value: unknown): OwnerNote[] | undefined {
  if (!Array.isArray(value)) return undefined
  return (value as Array<Partial<OwnerNote> | null>).flatMap((note) =>
    typeof note?.id === 'string' && typeof note.text === 'string' && note.text.trim() ? [{ id: note.id, text: note.text.trim() }] : []
  )
}

export function loadNotes(filePath: string): OwnerNote[] {
  if (!fs.existsSync(filePath)) return []
  try {
    const notes = parseNotes(JSON.parse(fs.readFileSync(filePath, 'utf8')))
    if (notes) return notes
  } catch {
    /* set aside below, so the next save cannot wipe it */
  }
  quarantineCorruptFile(filePath)
  return []
}

export function saveNotes(filePath: string, notes: OwnerNote[]): void {
  writeJsonAtomic(filePath, notes)
}
