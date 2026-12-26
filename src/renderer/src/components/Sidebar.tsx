import { Brain, Folder, FolderPlus, Info, Layers, MessageSquare, MessageSquarePlus, Moon, Plug, Search, Settings, Sparkles, Sun, Trash2 } from 'lucide-react'
import type { ReactElement } from 'react'
import altoIcon from '../assets/icon.png'
import { getUiStrings, type UiLang } from '../lib/i18n'
import { Notes } from './Notes'
import type { ProjectRecord, SessionMeta, ThemeMode } from '../types'

interface SidebarProps {
  sessions: SessionMeta[]
  activeId: string | null
  runningSessionIds: string[]
  pendingApprovalSessionIds?: string[]
  projects: ProjectRecord[]
  activeProjectId: string | null
  searchQuery: string
  theme: ThemeMode
  lang: UiLang
  version: string
  skillsCount: number
  mcpCount: number
  updateAvailableVersion?: string | null
  onToggleTheme: () => void
  onToggleLang: () => void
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
  onOpenAbout: () => void
}

export function Sidebar({
  sessions,
  activeId,
  runningSessionIds,
  pendingApprovalSessionIds = [],
  projects,
  activeProjectId,
  searchQuery,
  theme,
  lang,
  version,
  skillsCount,
  mcpCount,
  updateAvailableVersion,
  onToggleTheme,
  onToggleLang,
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
  onOpenSettings,
  onOpenAbout
}: SidebarProps): ReactElement {
  const s = getUiStrings(lang)
  return (
    <aside className="sidebar">
      <div className="brand">
        <span className="brand-left">
          <img src={altoIcon} alt="Alto" className="brand-logo" />
          <span>Alto</span>
          <span className="brand-sub">{version ? `v${version}` : ''}</span>
        </span>
        <span style={{ display: 'inline-flex', alignItems: 'center', gap: 4 }}>
          <button
            type="button"
            className="lang-toggle-btn"
            onClick={onToggleLang}
            title={s.toggleLangTitle}
          >
            {s.otherLangShort}
          </button>
          <button
            type="button"
            className="btn-icon"
            onClick={onToggleTheme}
            title={theme === 'dark' ? s.themeToLight : s.themeToDark}
          >
            {theme === 'dark' ? <Sun size={15} style={{ color: 'var(--gold)' }} /> : <Moon size={15} style={{ color: 'var(--teal)' }} />}
          </button>
        </span>
      </div>

      <div className="projects-section">
        <div className="section-head">
          <span>{s.projects}</span>
          <button
            type="button"
            className="btn-icon"
            style={{ padding: 2 }}
            onClick={onAddProject}
            title={s.addProject}
          >
            <FolderPlus size={14} style={{ color: 'var(--primary)' }} />
          </button>
        </div>
        <div className="projects-list">
          <div
            className={`project-item ${activeProjectId === '__general__' ? 'active' : ''}`}
            onClick={() => onSelectProject('__general__')}
            title={s.generalChats}
          >
            <MessageSquare size={13} style={{ flexShrink: 0, color: 'var(--gold)' }} />
            <span className="project-name">{s.generalChats}</span>
          </div>
          <div
            className={`project-item ${activeProjectId === null ? 'active' : ''}`}
            onClick={() => onSelectProject(null)}
            title={s.allChats}
          >
            <Layers size={13} style={{ flexShrink: 0 }} />
            <span className="project-name">{s.allChats}</span>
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
                className="btn-icon item-delete-btn"
                style={{ padding: 2 }}
                title={s.removeProject}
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
        {s.newChat}
      </button>

      <div className="sidebar-search">
        <Search size={13} />
        <input
          value={searchQuery}
          onChange={(e) => onSearchChange(e.target.value)}
          placeholder={s.searchChats}
        />
      </div>

      <div className="sessions-list">
        {sessions.length === 0 ? (
          <div style={{ fontSize: 12, color: 'var(--muted)', padding: '12px 6px', textAlign: 'center' }}>
            {searchQuery.trim() ? s.noMatchingSessions : s.noSessions}
          </div>
        ) : (
          sessions.map((sess) => (
            <div
              key={sess.id}
              className={`session-item ${sess.id === activeId ? 'active' : ''}`}
              onClick={() => onSelect(sess.id)}
              title={sess.title}
            >
              <span className="session-title" dir="auto">{sess.title}</span>
              {pendingApprovalSessionIds.includes(sess.id) && (
                <span
                  title={s.waitingApprovalHint}
                  style={{
                    width: 7,
                    height: 7,
                    borderRadius: '50%',
                    background: 'var(--orange)',
                    flexShrink: 0
                  }}
                />
              )}
              {runningSessionIds.includes(sess.id) && (
                <span className="session-running-dot" title={s.runningInBg} />
              )}
              <button
                className="btn-icon item-delete-btn"
                title={s.deleteSessionTitle}
                onClick={(e) => {
                  e.stopPropagation()
                  onDelete(sess.id)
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
          <button type="button" className="sidebar-action-btn" onClick={onOpenMemory} title={s.memoryTitle}>
            <Brain size={16} />
            <span>{s.memory}</span>
          </button>
          <button type="button" className="sidebar-action-btn" onClick={onOpenSkills} title={s.skillsTitle}>
            <Sparkles size={16} />
            <span>{s.skills}{skillsCount > 0 ? ` (${skillsCount})` : ''}</span>
          </button>
          <button type="button" className="sidebar-action-btn" onClick={onOpenMcp} title={s.connectors}>
            <Plug size={16} />
            <span>{s.connectors}{mcpCount > 0 ? ` (${mcpCount})` : ''}</span>
          </button>
          <button type="button" className="sidebar-action-btn" onClick={onOpenSettings} title={s.settingsTitle}>
            <Settings size={16} />
            <span>{s.providers}</span>
          </button>
        </div>
        <Notes lang={lang} />
        <button
          type="button"
          className={`sidebar-about-btn ${updateAvailableVersion ? 'has-update' : ''}`}
          onClick={onOpenAbout}
          title={updateAvailableVersion ? `${s.aboutBtn} — ${s.updateAvailableBadge}` : s.aboutBtn}
        >
          <span className="sidebar-about-left">
            <Info size={14} />
            <span>{s.aboutBtn}</span>
          </span>
          {updateAvailableVersion ? (
            <span className="sidebar-update-pill ltr">v{updateAvailableVersion}</span>
          ) : (
            <span className="sidebar-about-ver ltr">{version ? `v${version}` : ''}</span>
          )}
        </button>
      </div>
    </aside>
  )
}
