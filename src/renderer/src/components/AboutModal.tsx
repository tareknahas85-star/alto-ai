import { Check, CheckCircle2, Copy, Download, ExternalLink, Mail, RefreshCw, Sparkles, X } from 'lucide-react'
import { useEffect, useRef, useState, type ReactElement } from 'react'
import altoIcon from '../assets/icon.png'
import { harnessClient } from '../lib/harness-client'
import { getUiStrings, type UiLang } from '../lib/i18n'
import type { UpdateCheckResult, UpdateInstallStatus } from '../types'
import { copyTextToClipboard } from './MarkdownView'

const GITHUB_PROFILE_URL = 'https://github.com/tareknahas85-star'
const GITHUB_RELEASES_URL = 'https://github.com/tareknahas85-star/alto-ai/releases'
const DEVELOPER_NAME = 'Tarek Nahas'
const DEVELOPER_EMAIL = 'tareknahas@live.com'

interface AboutModalProps {
  version: string
  lang: UiLang
  initialUpdate: UpdateCheckResult | null
  onUpdateChecked: (res: UpdateCheckResult) => void
  onClose: () => void
}

function formatBytes(bytes: number): string {
  if (!bytes || !Number.isFinite(bytes)) return '0 MB'
  return `${(bytes / (1024 * 1024)).toFixed(1)} MB`
}

export function AboutModal({
  version,
  lang,
  initialUpdate,
  onUpdateChecked,
  onClose
}: AboutModalProps): ReactElement {
  const ui = getUiStrings(lang)
  const [updateInfo, setUpdateInfo] = useState<UpdateCheckResult | null>(initialUpdate)
  const [checking, setChecking] = useState(false)
  const [installStatus, setInstallStatus] = useState<UpdateInstallStatus>({
    phase: 'idle',
    downloadedBytes: 0,
    totalBytes: 0,
    percent: 0
  })
  const [copiedEmail, setCopiedEmail] = useState(false)
  const pollRef = useRef<ReturnType<typeof setInterval> | null>(null)
  const didAutoCheckRef = useRef(false)

  const clearPoll = (): void => {
    if (pollRef.current) {
      clearInterval(pollRef.current)
      pollRef.current = null
    }
  }

  useEffect(() => {
    const onKeyDown = (e: KeyboardEvent): void => {
      if (e.key === 'Escape') onClose()
    }
    window.addEventListener('keydown', onKeyDown)
    return () => {
      window.removeEventListener('keydown', onKeyDown)
      clearPoll()
    }
  }, [onClose])

  const runCheck = async (): Promise<void> => {
    if (checking) return
    setChecking(true)
    try {
      const res = await harnessClient.checkForUpdates()
      setUpdateInfo(res)
      onUpdateChecked(res)
    } catch (err) {
      const fallback: UpdateCheckResult = {
        ok: false,
        currentVersion: version || 'unknown',
        updateAvailable: false,
        repoUrl: GITHUB_RELEASES_URL,
        error: err instanceof Error ? err.message : String(err)
      }
      setUpdateInfo(fallback)
    } finally {
      setChecking(false)
    }
  }

  useEffect(() => {
    if (initialUpdate === null && !didAutoCheckRef.current) {
      didAutoCheckRef.current = true
      void runCheck()
    }
  }, [initialUpdate]) // eslint-disable-line react-hooks/exhaustive-deps

  const startInstall = async (): Promise<void> => {
    if (!updateInfo?.assetUrl || !updateInfo.assetName) return
    clearPoll()
    const started = await harnessClient.startUpdateInstall({
      assetUrl: updateInfo.assetUrl,
      assetName: updateInfo.assetName,
      version: updateInfo.latestVersion
    })
    setInstallStatus(started.status)
    if (!started.ok) {
      setInstallStatus({
        ...started.status,
        phase: 'error',
        error: started.error ?? started.status.error ?? 'Failed to start update'
      })
      return
    }
    pollRef.current = setInterval(() => {
      void harnessClient
        .getUpdateStatus()
        .then((st) => {
          setInstallStatus(st)
          if (st.phase === 'launched') {
            clearPoll()
            setTimeout(() => {
              window.close()
            }, 700)
          } else if (st.phase === 'error') {
            clearPoll()
          }
        })
        .catch(() => {})
    }, 400)
  }

  const copyEmail = (): void => {
    void copyTextToClipboard(DEVELOPER_EMAIL).then(() => {
      setCopiedEmail(true)
      setTimeout(() => setCopiedEmail(false), 2000)
    })
  }

  const isBusyInstalling =
    installStatus.phase === 'downloading' ||
    installStatus.phase === 'verifying' ||
    installStatus.phase === 'launching' ||
    installStatus.phase === 'launched'

  const displayVersion = updateInfo?.currentVersion && updateInfo.currentVersion !== 'unknown'
    ? updateInfo.currentVersion
    : version || '—'

  return (
    <div className="modal-backdrop" onClick={onClose}>
      <div className="modal about-modal" onClick={(e) => e.stopPropagation()}>
        <div className="modal-head">
          <h3>{ui.aboutTitle}</h3>
          <button type="button" className="btn-icon" onClick={onClose} aria-label={ui.close}>
            <X size={16} />
          </button>
        </div>

        <div className="modal-body about-modal-body">
          <div className="about-hero">
            <img src={altoIcon} alt="Alto" className="about-hero-logo" />
            <div className="about-hero-meta">
              <div className="about-hero-name">Alto</div>
              <div className="about-version-pill ltr">
                {ui.aboutVersion}: <strong>v{displayVersion}</strong>
              </div>
            </div>
          </div>

          <div className="about-card">
            <div className="about-card-label">{ui.aboutDeveloper}</div>
            <div className="about-dev-name">{DEVELOPER_NAME}</div>

            <div className="about-links-list">
              <button
                type="button"
                className="about-link-row"
                onClick={() => void window.altoClean.openExternal(GITHUB_PROFILE_URL)}
              >
                <span className="about-link-left">
                  <svg width="15" height="15" viewBox="0 0 24 24" fill="currentColor" aria-hidden="true">
                    <path d="M12 2C6.477 2 2 6.484 2 12.017c0 4.425 2.865 8.18 6.839 9.504.5.092.682-.217.682-.483 0-.237-.008-.868-.013-1.703-2.782.605-3.369-1.343-3.369-1.343-.454-1.158-1.11-1.466-1.11-1.466-.908-.62.069-.608.069-.608 1.003.07 1.53 1.032 1.53 1.032.892 1.53 2.341 1.088 2.91.832.092-.647.35-1.088.636-1.338-2.22-.253-4.555-1.113-4.555-4.951 0-1.093.39-1.988 1.029-2.688-.103-.253-.446-1.272.098-2.65 0 0 .84-.27 2.75 1.026A9.564 9.564 0 0 1 12 6.844a9.59 9.59 0 0 1 2.504.337c1.909-1.296 2.747-1.027 2.747-1.027.546 1.379.202 2.398.1 2.651.64.7 1.028 1.595 1.028 2.688 0 3.848-2.339 4.695-4.566 4.943.359.309.678.92.678 1.855 0 1.338-.012 2.419-.012 2.747 0 .268.18.58.688.482A10.02 10.02 0 0 0 22 12.017C22 6.484 17.522 2 12 2Z" />
                  </svg>
                  <span>{ui.aboutGithubLabel}</span>
                </span>
                <span className="about-link-val ltr">
                  github.com/tareknahas85-star <ExternalLink size={12} />
                </span>
              </button>

              <div className="about-link-row">
                <button
                  type="button"
                  className="about-email-btn"
                  onClick={() => void window.altoClean.openExternal(`mailto:${DEVELOPER_EMAIL}`)}
                >
                  <span className="about-link-left">
                    <Mail size={15} />
                    <span>{ui.aboutEmailLabel}</span>
                  </span>
                  <span className="about-link-val ltr">{DEVELOPER_EMAIL}</span>
                </button>
                <button
                  type="button"
                  className="btn-icon"
                  onClick={copyEmail}
                  title={copiedEmail ? ui.copiedMsg : ui.copyMsg}
                >
                  {copiedEmail ? <Check size={14} style={{ color: 'var(--ok)' }} /> : <Copy size={14} />}
                </button>
              </div>
            </div>
          </div>

          <div className="about-card">
            <div className="about-updates-head">
              <span className="about-card-label" style={{ marginBottom: 0 }}>
                {ui.aboutUpdatesTitle}
              </span>
              <button
                type="button"
                className="btn btn-sm"
                disabled={checking || isBusyInstalling}
                onClick={() => void runCheck()}
              >
                <RefreshCw size={12} className={checking ? 'spin' : undefined} />
                <span>{checking ? ui.aboutChecking : ui.aboutCheckUpdates}</span>
              </button>
            </div>

            {updateInfo && (
              <div className="about-update-status">
                {!updateInfo.ok ? (
                  <div className="about-status-text status-err">
                    {ui.aboutCheckFailed(updateInfo.error ?? 'Unknown error')}
                  </div>
                ) : updateInfo.noReleasesYet ? (
                  <div className="about-status-text status-muted">{ui.aboutNoReleases}</div>
                ) : updateInfo.updateAvailable && updateInfo.latestVersion ? (
                  <div className="about-status-text status-update">
                    <Sparkles size={14} />
                    <span>{ui.aboutUpdateFound(updateInfo.latestVersion)}</span>
                  </div>
                ) : (
                  <div className="about-status-text status-ok">
                    <CheckCircle2 size={14} />
                    <span>{ui.aboutUpToDate}</span>
                  </div>
                )}

                {updateInfo.updateAvailable && updateInfo.releaseNotes && (
                  <div className="about-release-notes">
                    <div className="about-release-notes-title">{ui.aboutReleaseNotes}</div>
                    <pre className="about-release-notes-body">{updateInfo.releaseNotes}</pre>
                  </div>
                )}
              </div>
            )}

            {installStatus.phase !== 'idle' && (
              <div className="about-progress-wrap">
                {installStatus.phase === 'downloading' && (
                  <>
                    <div className="about-progress-meta">
                      <span>{ui.aboutDownloading(installStatus.percent)}</span>
                      {installStatus.totalBytes > 0 && (
                        <span className="ltr">
                          {formatBytes(installStatus.downloadedBytes)} / {formatBytes(installStatus.totalBytes)}
                        </span>
                      )}
                    </div>
                    <div className="about-progress-bar">
                      <div
                        className="about-progress-fill"
                        style={{ width: `${Math.max(4, installStatus.percent)}%` }}
                      />
                    </div>
                  </>
                )}
                {installStatus.phase === 'verifying' && (
                  <div className="about-status-text status-muted">{ui.aboutVerifying}</div>
                )}
                {installStatus.phase === 'launching' && (
                  <div className="about-status-text status-update">{ui.aboutLaunching}</div>
                )}
                {installStatus.phase === 'launched' && (
                  <div className="about-status-text status-ok">{ui.aboutLaunched}</div>
                )}
                {installStatus.phase === 'error' && (
                  <div className="about-status-text status-err">{installStatus.error}</div>
                )}
              </div>
            )}

            <div className="about-update-actions">
              {updateInfo?.updateAvailable && updateInfo.assetUrl && (
                <button
                  type="button"
                  className="btn btn-primary"
                  disabled={isBusyInstalling}
                  onClick={() => void startInstall()}
                >
                  <Download size={14} />
                  <span>{ui.aboutDownloadInstall}</span>
                </button>
              )}
              <button
                type="button"
                className="btn btn-sm"
                onClick={() =>
                  void window.altoClean.openExternal(updateInfo?.releaseUrl || GITHUB_RELEASES_URL)
                }
              >
                <ExternalLink size={12} />
                <span>{ui.aboutOpenReleases}</span>
              </button>
            </div>
          </div>
        </div>
      </div>
    </div>
  )
}
