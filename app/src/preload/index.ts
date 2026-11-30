import { contextBridge, ipcRenderer, webUtils } from 'electron'
import type { PrefsResult, ShellPrefs } from './global'

const api = {
  getDaemonInfo: (): Promise<{ baseUrl: string; token: string }> =>
    ipcRenderer.invoke('daemon-info'),
  pickFiles: (): Promise<string[]> => ipcRenderer.invoke('pick-files'),
  pickFolder: (): Promise<string[]> => ipcRenderer.invoke('pick-folder'),
  pathForFile: (file: File): string => webUtils.getPathForFile(file),
  revealPath: (path: string): Promise<void> => ipcRenderer.invoke('reveal-path', path),
  agentNotify: (title: string, body: string, route: string): Promise<void> => ipcRenderer.invoke('agent-notify', title, body, route),
  setBadge: (count: number): Promise<void> => ipcRenderer.invoke('set-badge', count),
  getPrefs: (): Promise<PrefsResult> => ipcRenderer.invoke('prefs-get'),
  setPrefs: (patch: Partial<ShellPrefs>): Promise<PrefsResult> => ipcRenderer.invoke('prefs-set', patch),
  quickAskOpenChat: (chatId: string): Promise<void> => ipcRenderer.invoke('quick-ask-open-chat', chatId),
  quickAskHide: (): Promise<void> => ipcRenderer.invoke('quick-ask-hide'),
  quickAskResize: (height: number): Promise<void> => ipcRenderer.invoke('quick-ask-resize', height),
  onQuickAskShown: (cb: () => void): (() => void) => {
    const listener = (): void => cb()
    ipcRenderer.on('quick-ask-shown', listener)
    return () => ipcRenderer.removeListener('quick-ask-shown', listener)
  },
  onNavigate: (cb: (route: string) => void): (() => void) => {
    const listener = (_e: unknown, route: string): void => cb(route)
    ipcRenderer.on('navigate', listener)
    return () => ipcRenderer.removeListener('navigate', listener)
  }
}

contextBridge.exposeInMainWorld('localllm', api)
