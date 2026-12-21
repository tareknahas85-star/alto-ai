import { FolderOpen, MessageSquarePlus, Plug, Settings, Trash2 } from 'lucide-react'
import type { ReactElement } from 'react'
import type { SessionMeta } from '../types'

interface SidebarProps {
  sessions: SessionMeta[]
  activeId: string | null
  workspace: string | null
  onSelect: (id: string) => void
  onNew: () => void
  onDelete: (id: string) => void
  onPickFolder: () => void
  onClearFolder: () => void
  mcpCount: number
  onOpenMcp: () => void
  onOpenSettings: () => void
}

export function Sidebar({
  sessions,
  activeId,
  workspace,
  onSelect,
  onNew,
  onDelete,
  onPickFolder,
  onClearFolder,
  mcpCount,
  onOpenMcp,
  onOpenSettings
}: SidebarProps): ReactElement {
  return (
    <aside className="sidebar">
      <div className="brand">
        <span>Alto Clean</span>
        <span className="brand-sub">v0.5.0</span>
      </div>

      <button className="btn btn-primary" onClick={onNew}>
        <MessageSquarePlus size={16} />
        محادثة جديدة
      </button>

      <div className="sessions-list">
        {sessions.length === 0 ? (
          <div style={{ fontSize: 12, color: 'var(--muted)', padding: '12px 6px', textAlign: 'center' }}>
            لا توجد جلسات بعد
          </div>
        ) : (
          sessions.map((s) => (
            <div
              key={s.id}
              className={`session-item ${s.id === activeId ? 'active' : ''}`}
              onClick={() => onSelect(s.id)}
              title={s.title}
            >
              <span className="session-title">{s.title}</span>
              <button
                className="btn-icon"
                title="حذف الجلسة"
                onClick={(e) => {
                  e.stopPropagation()
                  onDelete(s.id)
                }}
              >
                <Trash2 size={13} />
              </button>
            </div>
          ))
        )}
      </div>

      <div className="sidebar-footer">
        <div className="workspace-box">
          <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center' }}>
            <span>مجلد المشروع</span>
            {workspace && (
              <button className="btn-icon" style={{ fontSize: 11 }} onClick={onClearFolder} title="إلغاء تحديد المجلد">
                ✕
              </button>
            )}
          </div>
          <div className="workspace-path" title={workspace ?? 'مجلد افتراضي آمن لكل جلسة'}>
            {workspace ?? '(افتراضي داخل بيانات الجلسة)'}
          </div>
          <button className="btn btn-sm" onClick={onPickFolder}>
            <FolderOpen size={14} />
            اختيار مجلد مشروع
          </button>
        </div>

        <button className="btn" onClick={onOpenMcp}>
          <Plug size={15} />
          خوادم MCP{mcpCount > 0 ? ` (${mcpCount})` : ''}
        </button>

        <button className="btn" onClick={onOpenSettings}>
          <Settings size={15} />
          إعدادات المزوّدين
        </button>
      </div>
    </aside>
  )
}
