import { app } from 'electron'
import { mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'

export interface Prefs {
  trayEnabled: boolean
  /** Electron accelerator; null disables the global shortcut. */
  quickAskShortcut: string | null
  quickAskModelId: string | null
}

export const DEFAULT_PREFS: Prefs = {
  trayEnabled: true,
  quickAskShortcut: 'Alt+Space',
  quickAskModelId: null
}

function prefsPath(): string {
  return join(app.getPath('userData'), 'prefs.json')
}

export function loadPrefs(): Prefs {
  try {
    const raw = JSON.parse(readFileSync(prefsPath(), 'utf8')) as unknown
    const { prefs } = mergePrefs(DEFAULT_PREFS, raw)
    return prefs
  } catch {
    return { ...DEFAULT_PREFS }
  }
}

export function savePrefs(prefs: Prefs): void {
  const path = prefsPath()
  mkdirSync(app.getPath('userData'), { recursive: true })
  const tmp = `${path}.tmp`
  writeFileSync(tmp, JSON.stringify(prefs, null, 2))
  renameSync(tmp, path)
}

/** Apply a partial update, ignoring unknown keys; returns an error for values of the wrong type. */
export function mergePrefs(base: Prefs, patch: unknown): { prefs: Prefs; error: string | null } {
  const prefs = { ...base }
  if (!patch || typeof patch !== 'object') return { prefs, error: 'Invalid preferences.' }
  const p = patch as Record<string, unknown>
  if ('trayEnabled' in p) {
    if (typeof p.trayEnabled !== 'boolean') return { prefs: base, error: 'trayEnabled must be a boolean.' }
    prefs.trayEnabled = p.trayEnabled
  }
  if ('quickAskShortcut' in p) {
    const v = p.quickAskShortcut
    if (v !== null && typeof v !== 'string') return { prefs: base, error: 'Shortcut must be a string.' }
    prefs.quickAskShortcut = v ? v.trim() || null : null
  }
  if ('quickAskModelId' in p) {
    const v = p.quickAskModelId
    if (v !== null && typeof v !== 'string') return { prefs: base, error: 'Model id must be a string.' }
    prefs.quickAskModelId = v || null
  }
  return { prefs, error: null }
}
