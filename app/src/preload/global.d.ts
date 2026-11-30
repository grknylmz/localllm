export interface LocalLLMBridge {
  getDaemonInfo(): Promise<{ baseUrl: string; token: string }>
  pickFiles(): Promise<string[]>
  /** Directory picker (multi-select). */
  pickFolder(): Promise<string[]>
  /** Filesystem path of a dropped `File` (files and folders); '' when it has none. */
  pathForFile(file: File): string
  /** Shows the file in Finder. */
  revealPath(path: string): Promise<void>
  /** macOS notification; clicking it shows `route` in the main window. */
  agentNotify(title: string, body: string, route: string): Promise<void>
  /** Dock badge count; 0 clears it. */
  setBadge(count: number): Promise<void>
  getPrefs(): Promise<PrefsResult>
  /** Partial update; `error` is set when validation or shortcut registration failed (the old shortcut is kept). */
  setPrefs(patch: Partial<ShellPrefs>): Promise<PrefsResult>
  quickAskOpenChat(chatId: string): Promise<void>
  quickAskHide(): Promise<void>
  quickAskResize(height: number): Promise<void>
  /** Fires each time the Quick Ask window is shown; returns an unsubscribe function. */
  onQuickAskShown(cb: () => void): () => void
  /** Main-process request to show a renderer route (e.g. `/chat/<id>`). */
  onNavigate(cb: (route: string) => void): () => void
}

/** Mirrors app/src/main/prefs.ts. */
export interface ShellPrefs {
  trayEnabled: boolean
  /** Electron accelerator, e.g. "Alt+Space"; null = disabled. */
  quickAskShortcut: string | null
  quickAskModelId: string | null
}

export interface PrefsResult {
  prefs: ShellPrefs
  error: string | null
}

declare global {
  interface Window {
    localllm: LocalLLMBridge
  }
}
