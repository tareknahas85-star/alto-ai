import fs from 'node:fs'
import { app, clipboard, dialog, ipcMain, shell, type BrowserWindow } from 'electron'
import { createBackup, openBackup, restoreBackup } from './backup'
import { getPublicProviders, loadRuntimeProviders, readBackupSecrets, saveProviders, sealBackupSecrets, type SaveProfileInput } from './secret-store'
import type { HarnessSupervisor } from './supervisor'

let registered = false

export function registerDesktopIpc(supervisor: HarnessSupervisor, getMainWin: () => BrowserWindow | null): void {
  if (registered) return
  registered = true

  ipcMain.handle('alto-clean:runtime-info', () => supervisor.getRuntimeInfo())

  ipcMain.handle('alto-clean:restart-harness', async () => {
    const status = await supervisor.restart()
    await supervisor.syncProviders(loadRuntimeProviders())
    return status
  })

  ipcMain.handle('alto-clean:pick-folder', async () => {
    const win = getMainWin()
    const res = win
      ? await dialog.showOpenDialog(win, { properties: ['openDirectory', 'createDirectory'], title: 'اختر مجلد المشروع' })
      : await dialog.showOpenDialog({ properties: ['openDirectory', 'createDirectory'], title: 'اختر مجلد المشروع' })
    if (res.canceled || res.filePaths.length === 0) return null
    return res.filePaths[0]
  })

  ipcMain.handle('alto-clean:providers-get', () => getPublicProviders())

  ipcMain.handle('alto-clean:providers-save', async (_e, rawPayload: unknown) => {
    const payload = (rawPayload ?? {}) as { activeId?: string; profiles?: SaveProfileInput[] }
    const saved = saveProviders({
      activeId: typeof payload.activeId === 'string' ? payload.activeId : undefined,
      profiles: Array.isArray(payload.profiles) ? payload.profiles : []
    })
    await supervisor.syncProviders(loadRuntimeProviders())
    return saved
  })

  const backupFilter = [{ name: 'Alto backup', extensions: ['altobackup'] }]

  ipcMain.handle('alto-clean:backup-export', async (_e, password: unknown) => {
    const data = createBackup(app.getPath('userData'), readBackupSecrets(), String(password ?? ''))
    const picked = await dialog.showSaveDialog({
      defaultPath: `alto-${new Date().toISOString().slice(0, 10)}.altobackup`,
      filters: backupFilter
    })
    if (picked.canceled || !picked.filePath) return null
    fs.writeFileSync(picked.filePath, data, { mode: 0o600 })
    return { path: picked.filePath }
  })

  ipcMain.handle('alto-clean:backup-import', async (_e, password: unknown) => {
    const picked = await dialog.showOpenDialog({ properties: ['openFile'], filters: backupFilter })
    if (picked.canceled || !picked.filePaths[0]) return null
    // Opened before anything stops, so a wrong password changes nothing.
    const content = openBackup(fs.readFileSync(picked.filePaths[0]), String(password ?? ''))
    await supervisor.stop()
    try {
      return { path: restoreBackup(app.getPath('userData'), content, sealBackupSecrets) }
    } finally {
      await supervisor.start()
      await supervisor.syncProviders(loadRuntimeProviders())
    }
  })

  ipcMain.handle('alto-clean:open-external', async (_e, rawUrl: unknown) => {
    if (typeof rawUrl !== 'string') return false
    try {
      const u = new URL(rawUrl.trim())
      if (u.protocol !== 'https:' && u.protocol !== 'http:' && u.protocol !== 'mailto:') return false
      await shell.openExternal(u.toString())
      return true
    } catch {
      return false
    }
  })

  ipcMain.handle('alto-clean:app-info', () => ({
    name: app.getName(),
    version: app.getVersion(),
    platform: process.platform,
    arch: process.arch,
    electronVersion: process.versions.electron
  }))

  ipcMain.handle('alto-clean:recovery-state', () => ({
    status: supervisor.getStatus(),
    diagnostics: supervisor.buildDiagnostics()
  }))

  ipcMain.handle('alto-clean:recovery-restart', async () => {
    const status = await supervisor.restart()
    await supervisor.syncProviders(loadRuntimeProviders())
    return status
  })

  ipcMain.handle('alto-clean:recovery-copy-diagnostics', () => {
    const text = supervisor.buildDiagnostics()
    clipboard.writeText(text)
    return { ok: true, length: text.length }
  })
}
