import { contextBridge, ipcRenderer } from 'electron'

const altoClean = Object.freeze({
  getRuntimeInfo: () => ipcRenderer.invoke('alto-clean:runtime-info'),
  restartHarness: () => ipcRenderer.invoke('alto-clean:restart-harness'),
  pickFolder: (): Promise<string | null> => ipcRenderer.invoke('alto-clean:pick-folder'),
  getProviders: () => ipcRenderer.invoke('alto-clean:providers-get'),
  saveProviders: (payload: unknown) => ipcRenderer.invoke('alto-clean:providers-save', payload),
  exportBackup: (password: string): Promise<{ path: string } | null> => ipcRenderer.invoke('alto-clean:backup-export', password),
  importBackup: (password: string): Promise<{ path: string } | null> => ipcRenderer.invoke('alto-clean:backup-import', password),
  openExternal: (url: string): Promise<boolean> => ipcRenderer.invoke('alto-clean:open-external', url),
  getAppInfo: () => ipcRenderer.invoke('alto-clean:app-info')
})

contextBridge.exposeInMainWorld('altoClean', altoClean)
