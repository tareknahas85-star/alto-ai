import {
  Download,
  Eye,
  FileUp,
  FolderOpen,
  Plus,
  Rocket,
  Search,
  Sparkles,
  Trash2,
  Wand2,
  X
} from 'lucide-react'
import { useCallback, useEffect, useRef, useState, type ChangeEvent, type ReactElement } from 'react'
import { harnessClient } from '../lib/harness-client'
import { getUiStrings, type UiLang } from '../lib/i18n'
import type { ExternalSkillEntry, SkillDetail, SkillSummary } from '../types'

interface SkillsModalProps {
  workspace: string | null
  lang: UiLang
  initialSkills: SkillSummary[]
  onUpdated: (next: SkillSummary[]) => void
  onClose: () => void
}

export function SkillsModal({ workspace, lang, initialSkills, onUpdated, onClose }: SkillsModalProps): ReactElement {
  const s = getUiStrings(lang)
  const [tab, setTab] = useState<'local' | 'starter' | 'external'>('local')
  const [skills, setSkills] = useState<SkillSummary[]>(initialSkills)
  const [note, setNote] = useState('')
  const [busyId, setBusyId] = useState<string | null>(null)
  const [ghUrl, setGhUrl] = useState('')
  const [ghImporting, setGhImporting] = useState(false)

  // Creator / Editor
  const [editorOpen, setEditorOpen] = useState(false)
  const [aiIdea, setAiIdea] = useState('')
  const [generating, setGenerating] = useState(false)
  const [draftSlug, setDraftSlug] = useState('')
  const [draftName, setDraftName] = useState('')
  const [draftDesc, setDraftDesc] = useState('')
  const [draftBody, setDraftBody] = useState('')
  const [saving, setSaving] = useState(false)

  // Preview
  const [preview, setPreview] = useState<SkillDetail | null>(null)

  // External scan
  const [extQuery, setExtQuery] = useState('')
  const [extTotal, setExtTotal] = useState(0)
  const [extItems, setExtItems] = useState<ExternalSkillEntry[]>([])
  const [extLoading, setExtLoading] = useState(false)

  const fileInputRef = useRef<HTMLInputElement>(null)

  const syncSkills = useCallback(
    (next: SkillSummary[]): void => {
      setSkills(next)
      onUpdated(next)
    },
    [onUpdated]
  )

  const reloadLocal = useCallback(async (): Promise<void> => {
    try {
      const next = await harnessClient.listSkills(workspace ?? undefined)
      syncSkills(next)
    } catch {
      /* ignore */
    }
  }, [workspace, syncSkills])

  const loadExternal = useCallback(async (q: string): Promise<void> => {
    setExtLoading(true)
    try {
      const res = await harnessClient.scanExternalSkills(q, 50)
      setExtTotal(res.total)
      setExtItems(res.items)
    } catch {
      setNote('تعذّر فحص مجلدات السكيلز على جهازك.')
    } finally {
      setExtLoading(false)
    }
  }, [])

  useEffect(() => {
    void reloadLocal()
  }, [reloadLocal])

  useEffect(() => {
    if (tab !== 'external') return
    const timer = setTimeout(() => void loadExternal(extQuery), 180)
    return () => clearTimeout(timer)
  }, [tab, extQuery, loadExternal])

  const localSkills = skills.filter((s) => s.scope === 'project' || s.scope === 'user')
  const starterSkills = skills.filter((s) => s.scope === 'builtin')

  const handleToggle = async (s: SkillSummary): Promise<void> => {
    setBusyId(s.id)
    try {
      const next = await harnessClient.toggleSkill(s.id, !s.enabled, workspace ?? undefined)
      syncSkills(next)
    } finally {
      setBusyId(null)
    }
  }

  const handlePreview = async (s: SkillSummary): Promise<void> => {
    if (preview?.id === s.id) {
      setPreview(null)
      return
    }
    const detail = await harnessClient.getSkill(s.id, workspace ?? undefined).catch(() => null)
    if (detail) setPreview(detail)
  }

  const handleEditUserSkill = async (s: SkillSummary): Promise<void> => {
    const detail = await harnessClient.getSkill(s.id, workspace ?? undefined).catch(() => null)
    if (!detail) return
    setDraftSlug(detail.slug)
    setDraftName(detail.name)
    setDraftDesc(detail.description)
    setDraftBody(detail.body)
    setEditorOpen(true)
    setPreview(null)
  }

  const handleDelete = async (s: SkillSummary): Promise<void> => {
    setBusyId(s.id)
    try {
      const res = await harnessClient.deleteSkill(s.slug, workspace ?? undefined)
      syncSkills(res.skills)
      if (preview?.id === s.id) setPreview(null)
      setNote(`تم حذف السكيل "${s.name}".`)
    } finally {
      setBusyId(null)
    }
  }

  const handleGenerate = async (): Promise<void> => {
    if (!aiIdea.trim()) return
    setGenerating(true)
    setNote('')
    try {
      const draft = await harnessClient.generateSkillDraft(aiIdea.trim())
      setDraftSlug(draft.slug)
      setDraftName(draft.name)
      setDraftDesc(draft.description)
      setDraftBody(draft.body)
      setNote('تم توليد المسودة بالذكاء الاصطناعي — راجعها ثم اضغط حفظ.')
    } catch (err) {
      setNote('فشل التوليد: ' + (err instanceof Error ? err.message : String(err)))
    } finally {
      setGenerating(false)
    }
  }

  const handleSaveDraft = async (): Promise<void> => {
    setSaving(true)
    setNote('')
    try {
      const res = await harnessClient.saveSkill({
        slug: draftSlug.trim() || undefined,
        name: draftName.trim(),
        description: draftDesc.trim(),
        body: draftBody.trim(),
        enable: true,
        cwd: workspace ?? undefined
      })
      syncSkills(res.skills)
      setEditorOpen(false)
      setDraftSlug('')
      setDraftName('')
      setDraftDesc('')
      setDraftBody('')
      setAiIdea('')
      setNote(`تم حفظ وتفعيل السكيل "${res.skill.name}" (استدعه مباشرة بـ /${res.skill.slug}).`)
    } catch (err) {
      setNote('فشل الحفظ: ' + (err instanceof Error ? err.message : String(err)))
    } finally {
      setSaving(false)
    }
  }

  const handleImportFolder = async (): Promise<void> => {
    const dir = await window.altoClean.pickFolder()
    if (!dir) return
    setNote('')
    try {
      const res = await harnessClient.importSkillsFromFolder(dir, true, workspace ?? undefined)
      syncSkills(res.skills)
      if (res.imported.length > 0) {
        setNote(`تم استيراد وتفعيل ${res.imported.length} سكيل${res.skipped > 0 ? ` (تُخطي ${res.skipped})` : ''}.`)
      } else {
        setNote('لم يتم العثور على ملف SKILL.md داخل المجلد المختار.')
      }
    } catch (err) {
      setNote('فشل الاستيراد: ' + (err instanceof Error ? err.message : String(err)))
    }
  }

  const handleFileImport = async (e: ChangeEvent<HTMLInputElement>): Promise<void> => {
    const file = e.target.files?.[0]
    e.target.value = ''
    if (!file) return
    const text = await file.text()
    const base = file.name.replace(/\.md$/i, '')
    const slugHint = base.toLowerCase() === 'skill' ? undefined : base
    try {
      const res = await harnessClient.saveSkill({
        slug: slugHint,
        rawMarkdown: text,
        enable: true,
        cwd: workspace ?? undefined
      })
      syncSkills(res.skills)
      setNote(`تم رفع وتفعيل السكيل "${res.skill.name}" (/${res.skill.slug}).`)
    } catch (err) {
      setNote('فشل رفع الملف: ' + (err instanceof Error ? err.message : String(err)))
    }
  }

  const handleImportExternal = async (item: ExternalSkillEntry): Promise<void> => {
    setBusyId(item.sourcePath)
    try {
      const res = await harnessClient.importSkillsFromFolder(item.sourcePath, true, workspace ?? undefined)
      syncSkills(res.skills)
      setExtItems((prev) =>
        prev.map((x) => (x.slug === item.slug ? { ...x, alreadyImported: true } : x))
      )
      setNote(`تم استيراد وتفعيل "${item.name}" (/${item.slug}).`)
    } catch (err) {
      setNote('فشل الاستيراد: ' + (err instanceof Error ? err.message : String(err)))
    } finally {
      setBusyId(null)
    }
  }

  const handleImportGitHub = async (): Promise<void> => {
    const url = ghUrl.trim()
    if (!url) return
    setGhImporting(true)
    setNote('')
    try {
      const res = await harnessClient.importSkillsFromGitHub(url, true, workspace ?? undefined)
      syncSkills(res.skills)
      setGhUrl('')
      setNote(
        lang === 'en'
          ? `Imported & enabled ${res.imported.length} skill(s) from ${res.repo} (${res.branch})${res.skipped > 0 ? `, skipped ${res.skipped}` : ''}.`
          : `تم تحميل وتفعيل ${res.imported.length} سكيل من ${res.repo} (${res.branch})${res.skipped > 0 ? ` — تُخطي ${res.skipped}` : ''}.`
      )
      setTab('local')
    } catch (err) {
      setNote((lang === 'en' ? 'GitHub import failed: ' : 'فشل التحميل من GitHub: ') + (err instanceof Error ? err.message : String(err)))
    } finally {
      setGhImporting(false)
    }
  }

  const renderSkillCard = (s: SkillSummary): ReactElement => (
    <div key={s.id} className={`skill-card ${s.enabled ? 'skill-enabled' : ''}`}>
      <div className="skill-head">
        <div style={{ minWidth: 0, flex: 1 }}>
          <div style={{ display: 'flex', alignItems: 'center', gap: 6, flexWrap: 'wrap' }}>
            <strong style={{ fontSize: 13.5 }}>{s.name}</strong>
            <span className="mcp-tool-chip" dir="ltr">
              /{s.slug}
            </span>
            <span className={`connector-badge ${s.scope === 'project' ? 'badge-in-chat' : s.scope === 'user' ? 'badge-ready' : 'badge-idle'}`}>
              {s.sourceLabel}
            </span>
            {s.hasReferences && <span className="connector-badge badge-runtime-ok">references/</span>}
          </div>
          <div style={{ fontSize: 12, color: 'var(--muted)', marginTop: 3, lineHeight: 1.45 }}>
            {s.description}
          </div>
        </div>

        <div style={{ display: 'flex', alignItems: 'center', gap: 6, flexShrink: 0 }}>
          <label className="orch-check" style={{ fontSize: 11.5 }}>
            <input
              type="checkbox"
              checked={s.enabled}
              disabled={busyId === s.id}
              onChange={() => void handleToggle(s)}
            />
            {s.enabled ? 'مفعّل' : 'موقوف'}
          </label>
          <button
            type="button"
            className="btn-icon"
            onClick={() => void handlePreview(s)}
            title="معاينة التعليمات"
          >
            <Eye size={14} />
          </button>
          {s.scope === 'user' && (
            <>
              <button
                type="button"
                className="btn btn-sm"
                style={{ padding: '2px 7px', fontSize: 11 }}
                onClick={() => void handleEditUserSkill(s)}
              >
                تعديل
              </button>
              <button
                type="button"
                className="btn-icon"
                disabled={busyId === s.id}
                onClick={() => void handleDelete(s)}
                title="حذف السكيل"
              >
                <Trash2 size={14} />
              </button>
            </>
          )}
        </div>
      </div>

      {preview?.id === s.id && (
        <div className="skill-preview-wrap">
          {preview.referenceFiles.length > 0 && (
            <div style={{ fontSize: 11, color: 'var(--teal)', marginBottom: 4 }} dir="ltr">
              references: {preview.referenceFiles.join(', ')}
            </div>
          )}
          <pre className="skill-preview-pre">{preview.body}</pre>
        </div>
      )}
    </div>
  )

  return (
    <div className="modal-backdrop" onClick={onClose}>
      <div className="modal" onClick={(e) => e.stopPropagation()}>
          <div className="modal-head">
          <h3>{s.skillsTitle}</h3>
          <button className="btn-icon" onClick={onClose}>
            <X size={18} />
          </button>
        </div>

        <div className="modal-body">
          <div className="github-import-row">
            <input
              className="ltr"
              style={{ flex: 1, fontSize: 12 }}
              value={ghUrl}
              onChange={(e) => setGhUrl(e.target.value)}
              placeholder={s.githubImportPlaceholder}
              onKeyDown={(e) => {
                if (e.key === 'Enter' && ghUrl.trim() && !ghImporting) void handleImportGitHub()
              }}
            />
            <button
              type="button"
              className="btn btn-teal btn-sm"
              disabled={ghImporting || !ghUrl.trim()}
              onClick={() => void handleImportGitHub()}
            >
              <Download size={13} />
              {ghImporting ? s.githubImporting : s.githubImportBtn}
            </button>
          </div>

          <div className="tab-row">
            <button
              type="button"
              className={`tab-btn ${tab === 'local' ? 'active' : ''}`}
              onClick={() => setTab('local')}
            >
              <Sparkles size={13} style={{ display: 'inline', verticalAlign: '-2px', marginLeft: 5 }} />
              سكيلزك والمشروع ({localSkills.length})
            </button>
            <button
              type="button"
              className={`tab-btn ${tab === 'starter' ? 'active' : ''}`}
              onClick={() => setTab('starter')}
            >
              <Rocket size={13} style={{ display: 'inline', verticalAlign: '-2px', marginLeft: 5 }} />
              باقة البداية ({starterSkills.length})
            </button>
            <button
              type="button"
              className={`tab-btn ${tab === 'external' ? 'active' : ''}`}
              onClick={() => setTab('external')}
            >
              <Download size={13} style={{ display: 'inline', verticalAlign: '-2px', marginLeft: 5 }} />
              استيراد من جهازك{extTotal > 0 ? ` (${extTotal})` : ''}
            </button>
          </div>

          <div style={{ fontSize: 12, color: 'var(--muted)', lineHeight: 1.55 }}>
            <strong>تحميل كسول (Progressive Disclosure):</strong> يُرسل للنموذج فهرس سطر واحد فقط للسكيلز المفعّلة، ولا يقرأ نص{' '}
            <code>SKILL.md</code> الكامل عبر أداة <code>skill_read</code> إلا عند الحاجة — أو فوراً عند كتابة{' '}
            <code>/اسم-السكيل</code> في الدردشة.
          </div>

          {tab === 'local' && (
            <>
              <div style={{ display: 'flex', flexWrap: 'wrap', gap: 8 }}>
                <button
                  type="button"
                  className="btn btn-primary btn-sm"
                  onClick={() => {
                    setEditorOpen((v) => !v)
                    setDraftSlug('')
                    setDraftName('')
                    setDraftDesc('')
                    setDraftBody('')
                  }}
                >
                  <Plus size={13} />
                  سكيل جديد
                </button>
                <button type="button" className="btn btn-sm" onClick={() => void handleImportFolder()}>
                  <FolderOpen size={13} />
                  استيراد مجلد
                </button>
                <button type="button" className="btn btn-sm" onClick={() => fileInputRef.current?.click()}>
                  <FileUp size={13} />
                  رفع ملف SKILL.md
                </button>
                <input
                  ref={fileInputRef}
                  type="file"
                  accept=".md,.txt"
                  style={{ display: 'none' }}
                  onChange={(e) => void handleFileImport(e)}
                />
              </div>

              {editorOpen && (
                <div className="skill-editor">
                  <div style={{ display: 'flex', gap: 6 }}>
                    <input
                      value={aiIdea}
                      onChange={(e) => setAiIdea(e.target.value)}
                      placeholder="اكتب فكرة السكيل بالعربي أو الإنجليزي ليولّده الذكاء الاصطناعي تلقائياً..."
                      style={{ flex: 1 }}
                    />
                    <button
                      type="button"
                      className="btn btn-sm"
                      disabled={generating || !aiIdea.trim()}
                      onClick={() => void handleGenerate()}
                    >
                      <Wand2 size={13} />
                      {generating ? 'جاري التوليد...' : 'توليد ذكي'}
                    </button>
                  </div>
                  <div className="field-grid">
                    <div className="field">
                      <label>الاسم</label>
                      <input value={draftName} onChange={(e) => setDraftName(e.target.value)} placeholder="مثال: كاتب تقارير المبيعات" />
                    </div>
                    <div className="field">
                      <label>المعرّف (Slash slug)</label>
                      <input
                        className="ltr"
                        value={draftSlug}
                        onChange={(e) => setDraftSlug(e.target.value)}
                        placeholder="sales-report-writer"
                      />
                    </div>
                    <div className="field" style={{ gridColumn: '1 / -1' }}>
                      <label>متى يُستخدم؟ (Description — سطر يظهر في الفهرس للنموذج)</label>
                      <input
                        value={draftDesc}
                        onChange={(e) => setDraftDesc(e.target.value)}
                        placeholder="استخدمه عند طلب إعداد أو تلخيص تقارير المبيعات..."
                      />
                    </div>
                    <div className="field" style={{ gridColumn: '1 / -1' }}>
                      <label>تعليمات السكيل (Markdown Body)</label>
                      <textarea
                        rows={7}
                        value={draftBody}
                        onChange={(e) => setDraftBody(e.target.value)}
                        placeholder={'# Workflow\n1. ...\n2. ...'}
                      />
                    </div>
                  </div>
                  <div style={{ display: 'flex', justifyContent: 'flex-end', gap: 8 }}>
                    <button type="button" className="btn btn-sm" onClick={() => setEditorOpen(false)}>
                      إلغاء
                    </button>
                    <button
                      type="button"
                      className="btn btn-primary btn-sm"
                      disabled={saving || !draftName.trim() || !draftBody.trim()}
                      onClick={() => void handleSaveDraft()}
                    >
                      {saving ? 'جاري الحفظ...' : 'حفظ وتفعيل'}
                    </button>
                  </div>
                </div>
              )}

              {localSkills.length === 0 ? (
                <div style={{ padding: 20, textAlign: 'center', color: 'var(--muted)', fontSize: 13 }}>
                  لا توجد سكيلز خاصة بعد — أنشئ سكيل جديد، أو ارفع <code>SKILL.md</code>، أو استورد من جهازك أو باقة البداية.
                </div>
              ) : (
                localSkills.map(renderSkillCard)
              )}
            </>
          )}

          {tab === 'starter' && starterSkills.map(renderSkillCard)}

          {tab === 'external' && (
            <>
              <div className="sidebar-search">
                <Search size={13} />
                <input
                  value={extQuery}
                  onChange={(e) => setExtQuery(e.target.value)}
                  placeholder="ابحث داخل سكيلز Claude وGemini وAgents على جهازك..."
                />
              </div>
              {extLoading ? (
                <div style={{ padding: 20, textAlign: 'center', color: 'var(--muted)', fontSize: 13 }}>
                  جاري فحص ~/.claude/skills و ~/.gemini/skills و ~/.agents/skills...
                </div>
              ) : extItems.length === 0 ? (
                <div style={{ padding: 20, textAlign: 'center', color: 'var(--muted)', fontSize: 13 }}>
                  لا توجد نتائج مطابقة.
                </div>
              ) : (
                extItems.map((item) => (
                  <div key={item.sourcePath} className="skill-card">
                    <div className="skill-head">
                      <div style={{ minWidth: 0, flex: 1 }}>
                        <div style={{ display: 'flex', alignItems: 'center', gap: 6, flexWrap: 'wrap' }}>
                          <strong style={{ fontSize: 13 }}>{item.name}</strong>
                          <span className="mcp-tool-chip" dir="ltr">
                            /{item.slug}
                          </span>
                          <span className="connector-badge badge-runtime-ok">
                            {item.source === 'claude' ? 'Claude' : item.source === 'gemini' ? 'Gemini' : 'Agents'}
                          </span>
                        </div>
                        <div style={{ fontSize: 11.5, color: 'var(--muted)', marginTop: 2, lineHeight: 1.4 }}>
                          {item.description}
                        </div>
                      </div>
                      <button
                        type="button"
                        className="btn btn-sm"
                        disabled={item.alreadyImported || busyId === item.sourcePath}
                        onClick={() => void handleImportExternal(item)}
                      >
                        <Download size={12} />
                        {item.alreadyImported ? 'مستورد ✓' : busyId === item.sourcePath ? 'جاري...' : 'استيراد وتفعيل'}
                      </button>
                    </div>
                  </div>
                ))
              )}
            </>
          )}
        </div>

        <div className="modal-foot">
          <span style={{ fontSize: 12, color: 'var(--muted)' }}>{note}</span>
          <button className="btn" onClick={onClose}>
            إغلاق
          </button>
        </div>
      </div>
    </div>
  )
}
