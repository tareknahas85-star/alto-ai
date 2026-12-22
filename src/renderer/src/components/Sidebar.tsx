import { Brain, Folder, FolderPlus, Layers, MessageSquare, MessageSquarePlus, Moon, Plug, Search, Settings, Sparkles, Sun, Trash2 } from 'lucide-react'
import type { ReactElement } from 'react'
import type { ProjectRecord, SessionMeta, ThemeMode } from '../types'

interface SidebarProps {
  sessions: SessionMeta[]
  activeId: string | null
  runningSessionIds: string[]
  projects: ProjectRecord[]
  activeProjectId: string | null
  searchQuery: string
  theme: ThemeMode
  version: string
  skillsCount: number
  mcpCount: number
  onToggleTheme: () => void
  onSelectProject: (projectId: string | null) => void
  onAddProject: () => void
  onRemoveProject: (projectId: string) => void
  onSearchChange: (q: string) => void
  onSelect: (id: string) => void
  onNew: () => void
  onDelete: (id: string) => void
  onOpenMemory: () => void
  onOpenSkills: () => void
  onOpenMcp: () => void
  onOpenSettings: () => void
}

export function Sidebar({
  sessions,
  activeId,
  runningSessionIds,
  projects,
  activeProjectId,
  searchQuery,
  theme,
  version,
  skillsCount,
  mcpCount,
  onToggleTheme,
  onSelectProject,
  onAddProject,
  onRemoveProject,
  onSearchChange,
  onSelect,
  onNew,
  onDelete,
  onOpenMemory,
  onOpenSkills,
  onOpenMcp,
  onOpenSettings
}: SidebarProps): ReactElement {
  return (
    <aside className="sidebar">
      <div className="brand">
        <span className="brand-left">
          <span className="brand-dot" />
          <span>Alto Clean</span>
          <span className="brand-sub">v{version}</span>
        </span>
        <button
          type="button"
          className="btn-icon"
          onClick={onToggleTheme}
          title={theme === 'dark' ? 'التبديل إلى الثيم الفاتح' : 'التبديل إلى الثيم الغامق'}
        >
          {theme === 'dark' ? <Sun size={15} style={{ color: 'var(--gold)' }} /> : <Moon size={15} style={{ color: 'var(--teal)' }} />}
        </button>
      </div>

      <div className="projects-section">
        <div className="section-head">
          <span>المشاريع</span>
          <button
            type="button"
            className="btn-icon"
            style={{ padding: 2 }}
            onClick={onAddProject}
            title="إضافة مجلد مشروع"
          >
            <FolderPlus size={14} style={{ color: 'var(--primary)' }} />
          </button>
        </div>
        <div className="projects-list">
          <div
            className={`project-item ${activeProjectId === '__general__' ? 'active' : ''}`}
            onClick={() => onSelectProject('__general__')}
            title="محادثات عادية بدون ربط بمجلد مشروع"
          >
            <MessageSquare size={13} style={{ flexShrink: 0, color: 'var(--gold)' }} />
            <span className="project-name">محادثات عادية (بدون مجلد)</span>
          </div>
          <div
            className={`project-item ${activeProjectId === null ? 'active' : ''}`}
            onClick={() => onSelectProject(null)}
            title="عرض جميع المحادثات"
          >
            <Layers size={13} style={{ flexShrink: 0 }} />
            <span className="project-name">كل المحادثات</span>
          </div>
          {projects.map((p) => (
            <div
              key={p.id}
              className={`project-item ${activeProjectId === p.id ? 'active' : ''}`}
              onClick={() => onSelectProject(p.id)}
              title={p.path}
            >
              <Folder size={13} style={{ color: 'var(--teal)', flexShrink: 0 }} />
              <span className="project-name">{p.name}</span>
              <button
                type="button"
                className="btn-icon"
                style={{ padding: 2 }}
                title="إزالة من القائمة (لا يحذف الملفات)"
                onClick={(e) => {
                  e.stopPropagation()
                  onRemoveProject(p.id)
                }}
              >
                <Trash2 size={11} />
              </button>
            </div>
          ))}
        </div>
      </div>

      <button className="btn btn-primary" onClick={onNew}>
        <MessageSquarePlus size={15} />
        محادثة جديدة
      </button>

      <div className="sidebar-search">
        <Search size={13} />
        <input
          value={searchQuery}
          onChange={(e) => onSearchChange(e.target.value)}
          placeholder="ابحث في المحادثات..."
        />
      </div>

      <div className="sessions-list">
        {sessions.length === 0 ? (
          <div style={{ fontSize: 12, color: 'var(--muted)', padding: '12px 6px', textAlign: 'center' }}>
            {searchQuery.trim() ? 'لا توجد نتائج مطابقة' : 'لا توجد جلسات هنا بعد'}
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
              {runningSessionIds.includes(s.id) && (
                <span className="session-running-dot" title="جاري التنفيذ في الخلفية" />
              )}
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
        <div className="sidebar-actions">
          <button type="button" className="sidebar-action-btn" onClick={onOpenMemory} title="الذاكرة المعزولة">
            <Brain size={16} />
            <span>الذاكرة</span>
          </button>
          <button type="button" className="sidebar-action-btn" onClick={onOpenSkills} title="مكتبة السكيلز (Lazy Skills)">
            <Sparkles size={16} />
            <span>السكيلز{skillsCount > 0 ? ` (${skillsCount})` : ''}</span>
          </button>
          <button type="button" className="sidebar-action-btn" onClick={onOpenMcp} title="الموصلات وخوادم MCP">
            <Plug size={16} />
            <span>الموصلات{mcpCount > 0 ? ` (${mcpCount})` : ''}</span>
          </button>
          <button type="button" className="sidebar-action-btn" onClick={onOpenSettings} title="المزوّدون والحسابات">
            <Settings size={16} />
            <span>المزوّدون</span>
          </button>
        </div>
      </div>
    </aside>
  )
}
