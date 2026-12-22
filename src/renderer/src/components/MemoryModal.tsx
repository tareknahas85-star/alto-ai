import { Brain, Globe, Folder, Plus, Sparkles, Trash2, X } from 'lucide-react'
import { useCallback, useEffect, useState, type ReactElement } from 'react'
import { harnessClient } from '../lib/harness-client'
import { getUiStrings, type UiLang } from '../lib/i18n'
import type { MemoryContextView } from '../types'

interface MemoryModalProps {
  workspace: string | null
  lang: UiLang
  onClose: () => void
}

export function MemoryModal({ workspace, lang, onClose }: MemoryModalProps): ReactElement {
  const s = getUiStrings(lang)
  const [tab, setTab] = useState<'project' | 'global'>(workspace ? 'project' : 'global')
  const [view, setView] = useState<MemoryContextView>({ global: [], project: [], autoLearnEnabled: true })
  const [newText, setNewText] = useState('')
  const [busy, setBusy] = useState(false)
  const [msg, setMsg] = useState('')

  const reload = useCallback(async () => {
    try {
      const next = await harnessClient.listMemory(workspace ?? undefined)
      setView(next)
    } catch (err) {
      setMsg(err instanceof Error ? err.message : String(err))
    }
  }, [workspace])

  useEffect(() => {
    void reload()
  }, [reload])

  const handleAdd = async (): Promise<void> => {
    const content = newText.trim()
    if (!content) return
    if (tab === 'project' && !workspace) {
      setMsg('اختر مجلد مشروع أولاً لحفظ ذاكرة خاصة به.')
      return
    }
    setBusy(true)
    setMsg('')
    try {
      await harnessClient.addMemory({
        scope: tab,
        cwd: tab === 'project' ? workspace ?? undefined : undefined,
        content
      })
      setNewText('')
      await reload()
    } catch (err) {
      setMsg(err instanceof Error ? err.message : String(err))
    } finally {
      setBusy(false)
    }
  }

  const handleDelete = async (id: string): Promise<void> => {
    setBusy(true)
    try {
      await harnessClient.deleteMemory(id)
      await reload()
    } finally {
      setBusy(false)
    }
  }

  const handleToggleAutoLearn = async (): Promise<void> => {
    const nextVal = !(view.autoLearnEnabled !== false)
    setView((prev) => ({ ...prev, autoLearnEnabled: nextVal }))
    try {
      const saved = await harnessClient.setMemoryAutoLearn(nextVal)
      setView((prev) => ({ ...prev, autoLearnEnabled: saved.autoLearnEnabled }))
    } catch (err) {
      setMsg(err instanceof Error ? err.message : String(err))
      void reload()
    }
  }

  const items = tab === 'project' ? view.project : view.global

  return (
    <div className="modal-backdrop" onClick={onClose}>
      <div className="modal" onClick={(e) => e.stopPropagation()} style={{ width: 'min(640px, 100%)' }}>
        <div className="modal-head">
          <h3 style={{ display: 'inline-flex', alignItems: 'center', gap: 8 }}>
            <Brain size={18} style={{ color: 'var(--teal)' }} />
            {s.memoryTitle}
          </h3>
          <button className="btn-icon" onClick={onClose}>
            <X size={18} />
          </button>
        </div>

        <div className="modal-body">
          <div className="auto-learn-bar">
            <div style={{ minWidth: 0, flex: 1 }}>
              <div style={{ display: 'flex', alignItems: 'center', gap: 6, fontSize: 12.5, fontWeight: 700 }}>
                <Sparkles size={13} style={{ color: 'var(--teal)' }} />
                <span>{s.memoryAutoLearnTitle}</span>
              </div>
              <div style={{ fontSize: 11.5, color: 'var(--muted)', marginTop: 2 }}>
                {s.memoryAutoLearnDesc}
              </div>
            </div>
            <label className="orch-check" style={{ flexShrink: 0, cursor: 'pointer' }}>
              <input
                type="checkbox"
                checked={view.autoLearnEnabled !== false}
                onChange={() => void handleToggleAutoLearn()}
              />
              <span>{view.autoLearnEnabled !== false ? (lang === 'en' ? 'ON' : 'مفعّل') : (lang === 'en' ? 'OFF' : 'موقوف')}</span>
            </label>
          </div>

          <div className="tab-row">
            <button
              type="button"
              className={`tab-btn ${tab === 'project' ? 'active' : ''}`}
              onClick={() => setTab('project')}
            >
              <Folder size={13} style={{ verticalAlign: 'middle', marginInlineEnd: 5 }} />
              {s.memoryProjectTab} ({view.project.length})
            </button>
            <button
              type="button"
              className={`tab-btn ${tab === 'global' ? 'active' : ''}`}
              onClick={() => setTab('global')}
            >
              <Globe size={13} style={{ verticalAlign: 'middle', marginInlineEnd: 5 }} />
              {s.memoryGlobalTab} ({view.global.length})
            </button>
          </div>

          {tab === 'project' && !workspace ? (
            <div style={{ fontSize: 13, color: 'var(--gold)', padding: 12, borderRadius: 10, border: '1px solid rgba(244, 162, 97, 0.35)', background: 'rgba(244, 162, 97, 0.08)' }}>
              لم تقم باختيار مشروع حالياً. اختر مجلد مشروع من القائمة الجانبية لعرض أو إضافة ذاكرة معزولة خاصة به.
            </div>
          ) : (
            <>
              {tab === 'project' && workspace && (
                <div style={{ fontSize: 11.5, color: 'var(--teal)', direction: 'ltr', textAlign: 'left' }}>
                  {workspace}
                </div>
              )}

              <div className="field">
                <textarea
                  rows={2}
                  value={newText}
                  onChange={(e) => setNewText(e.target.value)}
                  placeholder={
                    tab === 'project'
                      ? 'مثال: هذا المشروع يستخدم PostgreSQL مع Prisma ويجب تشغيل npm test قبل الحفظ...'
                      : 'مثال: جاوب دائماً باللهجة الشامية المختصرة واستخدم TypeScript صارم...'
                  }
                />
                <div style={{ display: 'flex', justifyContent: 'flex-end', marginTop: 4 }}>
                  <button className="btn btn-primary btn-sm" disabled={busy || !newText.trim()} onClick={() => void handleAdd()}>
                    <Plus size={13} />
                    حفظ في {tab === 'project' ? 'ذاكرة المشروع' : 'الذاكرة العامة'}
                  </button>
                </div>
              </div>

              <div style={{ display: 'flex', flexDirection: 'column', gap: 8 }}>
                {items.length === 0 ? (
                  <div style={{ textAlign: 'center', color: 'var(--muted)', fontSize: 12.5, padding: 16 }}>
                    لا توجد عناصر محفوظة في هذا القسم بعد.
                  </div>
                ) : (
                  items.map((item) => (
                    <div key={item.id} className="memory-item">
                      <span style={{ flex: 1 }}>{item.content}</span>
                      {item.source === 'auto' && (
                        <span className="badge-auto-mem">{s.memoryAutoBadge}</span>
                      )}
                      <button
                        type="button"
                        className="btn-icon"
                        disabled={busy}
                        onClick={() => void handleDelete(item.id)}
                        title="حذف"
                      >
                        <Trash2 size={14} />
                      </button>
                    </div>
                  ))
                )}
              </div>
            </>
          )}

          {msg && <div style={{ fontSize: 12, color: 'var(--danger)' }}>{msg}</div>}
        </div>

        <div className="modal-foot">
          <span style={{ fontSize: 11, color: 'var(--muted)' }}>
            الموديل يستطيع أيضاً استخدام أدوات memory_save / memory_list / memory_delete تلقائياً.
          </span>
          <button className="btn btn-sm" onClick={onClose}>
            إغلاق
          </button>
        </div>
      </div>
    </div>
  )
}
