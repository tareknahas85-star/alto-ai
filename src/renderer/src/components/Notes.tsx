import { StickyNote, X } from 'lucide-react'
import { useEffect, useState, type FormEvent, type ReactElement } from 'react'
import { harnessClient } from '../lib/harness-client'
import { getUiStrings, type UiLang } from '../lib/i18n'
import type { OwnerNote } from '../types'

/** The owner's own list of ideas: ticking one removes it, and the last one can be brought back. */
export function Notes({ lang }: { lang: UiLang }): ReactElement {
  const s = getUiStrings(lang)
  const [open, setOpen] = useState(false)
  // null until read, so an unread list can never be saved over.
  const [notes, setNotes] = useState<OwnerNote[] | null>(null)
  const [draft, setDraft] = useState('')
  const [beforeTick, setBeforeTick] = useState<OwnerNote[] | null>(null)
  const [error, setError] = useState('')

  const show = (err: unknown): void => setError(err instanceof Error ? err.message : String(err))
  const load = (): Promise<void> => harnessClient.getNotes().then(setNotes).catch(show)
  useEffect(() => void load(), [])

  const save = async (next: OwnerNote[]): Promise<boolean> => {
    try {
      setNotes(await harnessClient.saveNotes(next))
      setError('')
      return true
    } catch (err) {
      show(err)
      return false
    }
  }
  const add = async (e: FormEvent): Promise<void> => {
    e.preventDefault()
    if (!notes || !draft.trim()) return
    if (await save([{ id: crypto.randomUUID(), text: draft }, ...notes])) setDraft('')
  }
  const tick = async (id: string): Promise<void> => {
    if (notes && (await save(notes.filter((n) => n.id !== id)))) setBeforeTick(notes)
  }
  const undo = async (): Promise<void> => {
    if (beforeTick && (await save(beforeTick))) setBeforeTick(null)
  }

  return (
    <>
      <button
        type="button"
        className="sidebar-about-btn"
        onClick={() => {
          setOpen(true)
          setError('')
          if (!notes) void load()
        }}
      >
        <span className="sidebar-about-left">
          <StickyNote size={14} />
          <span>{s.notes}</span>
        </span>
        {notes && notes.length > 0 && <span className="sidebar-about-ver">{notes.length}</span>}
      </button>
      {open && (
        <div className="modal-backdrop" onClick={() => setOpen(false)}>
          <div className="modal" onClick={(e) => e.stopPropagation()} onKeyDown={(e) => e.key === 'Escape' && setOpen(false)}>
            <div className="modal-head">
              <h3>{s.notes}</h3>
              <button type="button" className="btn-icon" onClick={() => setOpen(false)} aria-label={s.close}>
                <X size={16} />
              </button>
            </div>
            <div className="modal-body">
              <form className="notes-add" onSubmit={(e) => void add(e)}>
                <input autoFocus value={draft} onChange={(e) => setDraft(e.target.value)} placeholder={s.notesPlaceholder} />
                <button type="submit" className="btn btn-primary" disabled={!notes || !draft.trim()}>
                  {s.notesAdd}
                </button>
              </form>
              {error && <div className="test-err">{error}</div>}
              {notes?.length === 0 && <div className="cap-note">{s.notesEmpty}</div>}
              {notes?.map((note) => (
                <label key={note.id} className="notes-row">
                  <input type="checkbox" checked={false} onChange={() => void tick(note.id)} />
                  <span dir="auto">{note.text}</span>
                </label>
              ))}
              {beforeTick && (
                <button type="button" className="btn btn-sm" onClick={() => void undo()}>
                  {s.notesUndo}
                </button>
              )}
            </div>
          </div>
        </div>
      )}
    </>
  )
}
