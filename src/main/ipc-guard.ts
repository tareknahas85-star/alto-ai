import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { ipcMain, type IpcMainEvent, type IpcMainInvokeEvent } from 'electron'

export interface TrustOptions {
  devUrl?: string
  rendererDir: string
}

export function isTrustedSenderUrl(rawUrl: string | undefined, opts: TrustOptions): boolean {
  if (!rawUrl || typeof rawUrl !== 'string') return false
  if (opts.devUrl) {
    try {
      const target = new URL(rawUrl)
      const dev = new URL(opts.devUrl)
      if (target.origin === dev.origin) return true
    } catch {
      return false
    }
  }
  try {
    const filePath = path.resolve(fileURLToPath(rawUrl))
    const allowedRoot = path.resolve(opts.rendererDir)
    const rel = path.relative(allowedRoot, filePath)
    return !rel.startsWith('..') && !path.isAbsolute(rel)
  } catch {
    return false
  }
}

let installed = false

export function installIpcSenderGuard(opts: TrustOptions): void {
  if (installed) return
  installed = true

  const rawHandle = ipcMain.handle.bind(ipcMain)
  const rawOn = ipcMain.on.bind(ipcMain)

  const check = (e: IpcMainEvent | IpcMainInvokeEvent): boolean => {
    const frame = e.senderFrame
    if (!frame || frame !== e.sender?.mainFrame) return false
    const url = frame.url || e.sender?.getURL()
    return isTrustedSenderUrl(url, opts)
  }

  ipcMain.handle = ((channel: string, listener: (e: IpcMainInvokeEvent, ...args: unknown[]) => unknown) =>
    rawHandle(channel, (e: IpcMainInvokeEvent, ...args: unknown[]) => {
      if (!check(e)) {
        console.warn('[ipc-guard] blocked untrusted invoke:', channel, e.senderFrame?.url)
        throw new Error('IPC sender not trusted')
      }
      return listener(e, ...args)
    })) as typeof ipcMain.handle

  ipcMain.on = ((channel: string, listener: (e: IpcMainEvent, ...args: unknown[]) => void) =>
    rawOn(channel, (e: IpcMainEvent, ...args: unknown[]) => {
      if (!check(e)) {
        console.warn('[ipc-guard] dropped untrusted message:', channel, e.senderFrame?.url)
        return
      }
      listener(e, ...args)
    })) as typeof ipcMain.on
}
