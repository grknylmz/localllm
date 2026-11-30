import { app, BrowserWindow, clipboard, dialog, globalShortcut, ipcMain, Menu, nativeImage, Notification, powerMonitor, screen, shell, Tray } from 'electron'
import { spawn, type ChildProcess } from 'node:child_process'
import { existsSync, mkdirSync } from 'node:fs'
import { join } from 'node:path'
import { loadPrefs, mergePrefs, savePrefs, type Prefs } from './prefs'

// Must run before anything reads userData so it resolves to
// ~/Library/Application Support/LocalLLM.
app.setName('LocalLLM')
// Isolated profile (database, models, Electron storage) for automated end-to-end runs.
if (process.env.LOCALLLM_USER_DATA) app.setPath('userData', process.env.LOCALLLM_USER_DATA)

const READY_RE = /^LOCALLLM_READY port=(\d+) token=([0-9a-fA-F]+)\s*$/
const READY_TIMEOUT_MS = 15_000
const STDERR_TAIL_LINES = 40

interface DaemonInfo {
  baseUrl: string
  token: string
}

let daemon: ChildProcess | null = null
let daemonInfo: DaemonInfo | null = null
let mainWindow: BrowserWindow | null = null
let quitting = false
/** The user confirmed quitting (running agent sessions are stopped with the daemon). */
let quitConfirmed = false
let quickWindow: BrowserWindow | null = null
let tray: Tray | null = null
let prefs: Prefs = loadPrefs()
/** Accelerator currently registered with the OS, if any. */
let registeredShortcut: string | null = null

function repoRoot(): string {
  // In dev, app.getAppPath() is <repo>/app.
  return join(app.getAppPath(), '..')
}

function daemonBinary(): string {
  return app.isPackaged
    ? join(process.resourcesPath, 'bin', 'localllm-daemon')
    : join(repoRoot(), 'daemon', 'target', 'debug', 'localllm-daemon')
}

function llamaDir(): string {
  return app.isPackaged
    ? join(process.resourcesPath, 'llama')
    : join(app.getAppPath(), 'resources', 'llama')
}

function startDaemon(): Promise<DaemonInfo> {
  const { promise, resolve, reject } = Promise.withResolvers<DaemonInfo>()
  const bin = daemonBinary()
  if (!existsSync(bin)) {
    reject(new Error(`Daemon binary not found at ${bin}`))
    return promise
  }
  const dataDir = app.getPath('userData')
  mkdirSync(dataDir, { recursive: true })

  // stdin stays open as a pipe: if this process dies, the daemon sees EOF and shuts down
  // (killing its llama-server children) instead of being orphaned.
  const child = spawn(
    bin,
    ['--data-dir', dataDir, '--llama-server', join(llamaDir(), 'llama-server'), '--exit-on-stdin-eof'],
    { stdio: ['pipe', 'pipe', 'pipe'] }
  )
  daemon = child

  const stderrTail: string[] = []
  let stderrPartial = ''
  let stdoutBuf = ''
  let settled = false

  const fail = (msg: string): void => {
    if (settled) return
    settled = true
    clearTimeout(timer)
    if (stderrPartial) stderrTail.push(stderrPartial)
    const tail = stderrTail.slice(-STDERR_TAIL_LINES).join('\n')
    reject(new Error(tail ? `${msg}\n\n${tail}` : msg))
  }

  const timer = setTimeout(
    () => fail(`Daemon did not report ready within ${READY_TIMEOUT_MS / 1000}s.`),
    READY_TIMEOUT_MS
  )

  child.stderr!.setEncoding('utf8')
  child.stderr!.on('data', (chunk: string) => {
    process.stderr.write(chunk)
    const lines = (stderrPartial + chunk).split('\n')
    stderrPartial = lines.pop() ?? ''
    stderrTail.push(...lines)
    if (stderrTail.length > 200) stderrTail.splice(0, stderrTail.length - 200)
  })

  child.stdout!.setEncoding('utf8')
  child.stdout!.on('data', (chunk: string) => {
    if (settled) return
    stdoutBuf += chunk
    const lines = stdoutBuf.split('\n')
    stdoutBuf = lines.pop() ?? ''
    for (const line of lines) {
      const m = READY_RE.exec(line.trim())
      if (m) {
        settled = true
        clearTimeout(timer)
        resolve({ baseUrl: `http://127.0.0.1:${m[1]}`, token: m[2] })
        return
      }
    }
  })

  child.on('error', (err) => fail(`Failed to start daemon: ${err.message}`))
  child.on('exit', (code, signal) => {
    daemon = null
    if (!settled) {
      fail(`Daemon exited before becoming ready (code ${code ?? 'null'}, signal ${signal ?? 'none'}).`)
    } else if (!quitting) {
      dialog.showErrorBox(
        'LocalLLM daemon stopped',
        `The background service exited unexpectedly (code ${code ?? 'null'}, signal ${signal ?? 'none'}).\n\n${stderrTail.slice(-STDERR_TAIL_LINES).join('\n')}`
      )
      app.quit()
    }
  })
  return promise
}

function stopDaemon(): Promise<void> {
  const child = daemon
  if (!child || child.exitCode !== null || child.signalCode !== null) return Promise.resolve()
  const { promise, resolve } = Promise.withResolvers<void>()
  const killTimer = setTimeout(() => child.kill('SIGKILL'), 3_000)
  child.once('exit', () => {
    clearTimeout(killTimer)
    resolve()
  })
  child.kill('SIGTERM')
  return promise
}

function loadRenderer(win: BrowserWindow, hash: string): void {
  const devUrl = process.env['ELECTRON_RENDERER_URL']
  if (!app.isPackaged && devUrl) {
    void win.loadURL(`${devUrl}#${hash}`)
  } else {
    void win.loadFile(join(__dirname, '../renderer/index.html'), { hash })
  }
}

function createWindow(hash = '/home'): void {
  mainWindow = new BrowserWindow({
    width: 1360,
    height: 880,
    minWidth: 960,
    minHeight: 600,
    show: false,
    title: 'LocalLLM',
    backgroundColor: '#090a09',
    titleBarStyle: 'hiddenInset',
    // Centered in the 34px status bar.
    trafficLightPosition: { x: 14, y: 11 },
    webPreferences: {
      preload: join(__dirname, '../preload/index.js'),
      sandbox: false,
      contextIsolation: true,
      nodeIntegration: false,
      // Keep the renderer "visible" when the window is behind others: streaming, event handling
      // and query retries must continue while the user works in another app.
      backgroundThrottling: false
    }
  })

  mainWindow.on('ready-to-show', () => mainWindow?.show())
  mainWindow.on('closed', () => {
    mainWindow = null
  })

  mainWindow.webContents.setWindowOpenHandler(({ url }) => {
    if (/^https?:\/\//.test(url)) void shell.openExternal(url)
    return { action: 'deny' }
  })

  loadRenderer(mainWindow, hash)
}

/** Show (recreating if closed) the main window, optionally at a renderer route such as `/chat/<id>`. */
function showMain(route?: string): void {
  if (!mainWindow) {
    createWindow(route)
    return
  }
  if (route) mainWindow.webContents.send('navigate', route)
  if (mainWindow.isMinimized()) mainWindow.restore()
  mainWindow.show()
  mainWindow.focus()
}

const QUICK_WIDTH = 680
const QUICK_MIN_HEIGHT = 76
const QUICK_MAX_HEIGHT = 640

function createQuickWindow(): BrowserWindow {
  const win = new BrowserWindow({
    width: QUICK_WIDTH,
    height: QUICK_MIN_HEIGHT,
    show: false,
    frame: false,
    type: 'panel',
    resizable: false,
    minimizable: false,
    maximizable: false,
    fullscreenable: false,
    skipTaskbar: true,
    alwaysOnTop: true,
    hasShadow: true,
    roundedCorners: true,
    transparent: true,
    backgroundColor: '#00000000',
    vibrancy: 'hud',
    visualEffectState: 'active',
    webPreferences: {
      preload: join(__dirname, '../preload/index.js'),
      sandbox: false,
      contextIsolation: true,
      nodeIntegration: false,
      backgroundThrottling: false
    }
  })
  win.setAlwaysOnTop(true, 'floating')
  win.setVisibleOnAllWorkspaces(true, { visibleOnFullScreen: true })
  win.on('blur', () => {
    if (!win.webContents.isDevToolsOpened()) hideQuick()
  })
  win.on('closed', () => {
    quickWindow = null
  })
  win.webContents.setWindowOpenHandler(({ url }) => {
    if (/^https?:\/\//.test(url)) void shell.openExternal(url)
    return { action: 'deny' }
  })
  loadRenderer(win, '/quick')
  return win
}

function showQuick(): void {
  quickWindow ??= createQuickWindow()
  const win = quickWindow
  // Centered horizontally, near the top of the display under the cursor.
  const { workArea } = screen.getDisplayNearestPoint(screen.getCursorScreenPoint())
  win.setBounds({
    x: Math.round(workArea.x + (workArea.width - QUICK_WIDTH) / 2),
    y: Math.round(workArea.y + workArea.height * 0.18),
    width: QUICK_WIDTH,
    height: win.getSize()[1]
  })
  win.show()
  win.focus()
  win.webContents.send('quick-ask-shown')
}

function hideQuick(): void {
  const win = quickWindow
  if (!win?.isVisible()) return
  win.hide()
  // Hand focus back to the previous app unless the main window is in use.
  if (!mainWindow?.isVisible() || mainWindow.isMinimized()) app.hide()
}

function toggleQuick(): void {
  if (quickWindow?.isVisible() && quickWindow.isFocused()) hideQuick()
  else showQuick()
}

/** Register `accel` as the Quick Ask shortcut, replacing the current one. Returns an error message on failure. */
function applyShortcut(accel: string | null): string | null {
  if (registeredShortcut === accel) return null
  if (registeredShortcut) globalShortcut.unregister(registeredShortcut)
  registeredShortcut = null
  if (!accel) return null
  let ok: boolean
  try {
    ok = globalShortcut.register(accel, toggleQuick)
  } catch {
    return `"${accel}" is not a valid shortcut.`
  }
  if (!ok) return `${accel} is already used by another app or by macOS.`
  registeredShortcut = accel
  return null
}

/** 16pt menu-bar template glyph (rendered at 2x): an anti-aliased ring with a centre dot. */
function trayImage(): Electron.NativeImage {
  const size = 32
  const buf = Buffer.alloc(size * size * 4)
  const c = (size - 1) / 2
  for (let y = 0; y < size; y++) {
    for (let x = 0; x < size; x++) {
      const d = Math.hypot(x - c, y - c)
      const ring = Math.min(1, Math.max(0, 1.5 - Math.abs(d - 12)))
      const dot = Math.min(1, Math.max(0, 4.5 - d))
      buf[(y * size + x) * 4 + 3] = Math.round(Math.max(ring, dot) * 255)
    }
  }
  const img = nativeImage.createFromBitmap(buf, { width: size, height: size, scaleFactor: 2 })
  img.setTemplateImage(true)
  return img
}

const symbolCache = new Map<string, Electron.NativeImage>()

/** SF Symbol sized for a menu row. */
function symbol(name: string): Electron.NativeImage {
  let img = symbolCache.get(name)
  if (!img) {
    img = nativeImage.createMenuSymbol(name)
    symbolCache.set(name, img)
  }
  return img
}

const STATE_COLOR = { ready: 0x30d158, loading: 0xffd60a, error: 0xff453a } as const
const dotCache = new Map<number, Electron.NativeImage>()

/** 16pt menu icon (rendered at 2x): an anti-aliased dot in `rgb`. Not a template image, so it keeps its colour. */
function dotImage(rgb: number): Electron.NativeImage {
  let img = dotCache.get(rgb)
  if (img) return img
  const size = 32
  const buf = Buffer.alloc(size * size * 4)
  const c = (size - 1) / 2
  for (let y = 0; y < size; y++) {
    for (let x = 0; x < size; x++) {
      const a = Math.min(1, Math.max(0, 7.5 - Math.hypot(x - c, y - c)))
      const i = (y * size + x) * 4
      // Premultiplied BGRA.
      buf[i] = Math.round((rgb & 0xff) * a)
      buf[i + 1] = Math.round(((rgb >> 8) & 0xff) * a)
      buf[i + 2] = Math.round(((rgb >> 16) & 0xff) * a)
      buf[i + 3] = Math.round(a * 255)
    }
  }
  img = nativeImage.createFromBitmap(buf, { width: size, height: size, scaleFactor: 2 })
  dotCache.set(rgb, img)
  return img
}

const MAC_MAJOR = Number(process.getSystemVersion().split('.')[0])

/** Section title; a disabled row before macOS 14, which lacks menu section headers. */
function menuHeader(label: string): Electron.MenuItemConstructorOptions {
  return MAC_MAJOR >= 14 ? { type: 'header', label } : { label, enabled: false }
}

function formatGB(bytes: number): string {
  return `${(bytes / 1024 ** 3).toFixed(1)} GB`
}

function formatIdle(secs: number): string {
  if (secs < 3600) return `idle ${Math.floor(secs / 60)}m`
  return `idle ${Math.floor(secs / 3600)}h`
}

const THERMAL_LABEL: Record<string, string> = { nominal: 'OK', fair: 'Warm', serious: 'Hot', critical: 'Critical' }

async function daemonFetch(path: string, method: 'GET' | 'POST' | 'PUT' = 'GET', body: unknown = {}): Promise<Response> {
  if (!daemonInfo) throw new Error('daemon not ready')
  const res = await fetch(daemonInfo.baseUrl + path, {
    method,
    headers: { Authorization: `Bearer ${daemonInfo.token}`, 'Content-Type': 'application/json' },
    body: method === 'GET' ? undefined : JSON.stringify(body),
    signal: AbortSignal.timeout(method === 'GET' ? 2_000 : 15_000)
  })
  if (!res.ok) throw new Error(`HTTP ${res.status}: ${await res.text()}`)
  return res
}

/** Forwards macOS's thermal state to the daemon, which has no API for it. */
function reportThermal(state: string): void {
  daemonFetch('/api/system/thermal', 'PUT', { state }).catch((err: unknown) => console.error('thermal report failed', err))
}

function errorText(err: unknown): string {
  return err instanceof Error ? err.message : String(err)
}

/** Loads a model from the tray, asking first when the daemon's memory preflight is not `ok`. */
async function loadFromTray(model: { id: string; display_name: string }): Promise<void> {
  const id = encodeURIComponent(model.id)
  try {
    const pre = await daemonFetch(`/api/models/${id}/preflight`)
      .then((r) => r.json() as Promise<{ verdict: string; message: string }>)
      .catch(() => null) // advisory: a failed check does not block the load
    if (pre?.verdict === 'too_large') {
      await dialog.showMessageBox({ type: 'warning', message: `${model.display_name} does not fit`, detail: pre.message })
      return
    }
    if (pre && pre.verdict !== 'ok') {
      const { response } = await dialog.showMessageBox({
        type: 'warning',
        message: `Load ${model.display_name}?`,
        detail: pre.message,
        buttons: ['Load Anyway', 'Cancel'],
        defaultId: 1,
        cancelId: 1
      })
      if (response !== 0) return
    }
    await daemonFetch(`/api/models/${id}/load`, 'POST')
  } catch (err) {
    dialog.showErrorBox('Load failed', errorText(err))
  }
}

async function newChatFromTray(modelId: string): Promise<void> {
  try {
    const res = await daemonFetch('/api/chats', 'POST', { model_id: modelId })
    const chat = (await res.json()) as { id: string }
    showMain(`/chat/${chat.id}`)
  } catch (err) {
    dialog.showErrorBox('New chat failed', errorText(err))
  }
}

interface TrayData {
  runtime: { model_id: string; state: 'loading' | 'ready' | 'error'; error: string | null; idle_seconds: number; leases: number }[]
  models: { id: string; display_name: string; quant: string | null; size_bytes: number; is_embedding: boolean; state: string | null }[]
  live: {
    samples: { mem_used_bytes: number; mem_total_bytes: number; thermal: string; models: { model_id: string; rss_bytes: number }[] }[]
  }
  settings: { openai_server_running: boolean; openai_server_port: number }
  sessions: { id: string; title: string; harness: string; status: string }[]
  folders: { path: string; harness: string; model_id: string | null; exists: boolean }[]
}

async function fetchTrayData(): Promise<TrayData> {
  const json = <T>(path: string): Promise<T> => daemonFetch(path).then((r) => r.json() as Promise<T>)
  const [runtime, models, live, settings, sessions, folders] = await Promise.all([
    json<TrayData['runtime']>('/api/runtime'),
    json<TrayData['models']>('/api/models'),
    json<TrayData['live']>('/api/system/live?last=1'),
    json<TrayData['settings']>('/api/settings'),
    json<TrayData['sessions']>('/api/agents/sessions'),
    json<TrayData['folders']>('/api/agents/folders')
  ])
  return { runtime, models, live, settings, sessions, folders }
}

function modelItems(data: TrayData): Electron.MenuItemConstructorOptions[] {
  const names = new Map(data.models.map((m) => [m.id, m.display_name]))
  const sample = data.live.samples.at(-1)
  const rss = new Map(sample?.models.map((m) => [m.model_id, m.rss_bytes]))
  const endpoint = data.settings.openai_server_running ? `http://127.0.0.1:${data.settings.openai_server_port}/v1` : null
  const items: Electron.MenuItemConstructorOptions[] = [menuHeader(data.runtime.length ? 'Loaded Models' : 'No Models Loaded')]
  for (const r of data.runtime) {
    const bytes = rss.get(r.model_id)
    const sublabel =
      r.state === 'loading'
        ? 'Loading…'
        : r.state === 'error'
          ? `Error${r.error ? ` · ${r.error}` : ''}`
          : ['Ready', bytes ? formatGB(bytes) : null, r.leases ? 'in use' : r.idle_seconds >= 60 ? formatIdle(r.idle_seconds) : null]
              .filter(Boolean)
              .join(' · ')
    const unload = (): void => {
      daemonFetch(`/api/models/${encodeURIComponent(r.model_id)}/unload`, 'POST').catch((err: unknown) =>
        dialog.showErrorBox('Unload failed', errorText(err))
      )
    }
    const submenu: Electron.MenuItemConstructorOptions[] = [
      { label: 'New Chat', icon: symbol('square.and.pencil'), click: () => void newChatFromTray(r.model_id) }
    ]
    if (endpoint) submenu.push({ label: 'Copy Endpoint', icon: symbol('link'), toolTip: endpoint, click: () => clipboard.writeText(endpoint) })
    submenu.push({ type: 'separator' }, { label: 'Unload', icon: symbol('eject'), click: unload })
    items.push({ label: names.get(r.model_id) ?? r.model_id, sublabel, icon: dotImage(STATE_COLOR[r.state]), submenu })
  }
  const loadable = data.models.filter((m) => !m.is_embedding && !m.state)
  const loadItems: Electron.MenuItemConstructorOptions[] = loadable.map((m) => ({
    label: m.display_name,
    sublabel: [m.quant, formatGB(m.size_bytes)].filter(Boolean).join(' · '),
    click: () => void loadFromTray(m)
  }))
  if (!loadItems.length) loadItems.push({ label: 'No Other Models Installed', enabled: false })
  loadItems.push({ type: 'separator' }, { label: 'Browse Models…', click: () => showMain('/discover') })
  items.push({ label: 'Load Model', icon: symbol('plus.circle'), submenu: loadItems })
  return items
}

function agentItems(data: TrayData): Electron.MenuItemConstructorOptions[] {
  const names = new Set(data.models.map((m) => m.id))
  const running = data.sessions.filter((s) => s.status === 'running')
  const recent = data.folders.filter((f) => f.exists && f.model_id && names.has(f.model_id)).slice(0, 5)
  if (!running.length && !recent.length) return []
  const items: Electron.MenuItemConstructorOptions[] = [{ type: 'separator' }, menuHeader('Agents')]
  for (const s of running) {
    items.push({
      label: s.title,
      sublabel: `${s.harness} · running`,
      icon: symbol('apple.terminal'),
      click: () => showMain(`/agents?session=${s.id}`)
    })
  }
  if (recent.length) {
    const folderItems = recent.map((f): Electron.MenuItemConstructorOptions => {
      const launch = async (): Promise<void> => {
        try {
          const res = await daemonFetch('/api/agents/sessions', 'POST', {
            harness: f.harness,
            model_id: f.model_id,
            cwd: f.path,
            cols: 120,
            rows: 32
          })
          const session = (await res.json()) as { id: string }
          showMain(`/agents?session=${session.id}`)
        } catch (err) {
          dialog.showErrorBox('Launch failed', errorText(err))
        }
      }
      return {
        label: f.path.split('/').filter(Boolean).pop() ?? f.path,
        sublabel: f.harness,
        icon: symbol('folder'),
        toolTip: f.path,
        click: () => void launch()
      }
    })
    items.push({ label: 'Recent Folders', icon: symbol('clock'), submenu: folderItems })
  }
  return items
}

async function buildTrayMenu(): Promise<Menu> {
  const items: Electron.MenuItemConstructorOptions[] = [
    { label: 'Quick Ask', icon: symbol('sparkles'), accelerator: registeredShortcut ?? undefined, registerAccelerator: false, click: showQuick },
    { label: 'Open LocalLLM', icon: symbol('macwindow'), accelerator: 'Command+O', click: () => showMain() },
    { type: 'separator' }
  ]
  try {
    const data = await fetchTrayData()
    items.push(...modelItems(data), ...agentItems(data))
    const sample = data.live.samples.at(-1)
    if (sample) {
      const thermal = THERMAL_LABEL[sample.thermal]
      const used = (sample.mem_used_bytes / 1024 ** 3).toFixed(1)
      const total = Math.round(sample.mem_total_bytes / 1024 ** 3)
      items.push(
        { type: 'separator' },
        {
          label: `Memory ${used} / ${total} GB${thermal ? ` · Thermal ${thermal}` : ''}`,
          icon: symbol('memorychip'),
          enabled: false
        }
      )
    }
  } catch {
    items.push({ label: 'Daemon Unavailable', icon: symbol('exclamationmark.triangle'), enabled: false })
  }
  items.push(
    { type: 'separator' },
    { label: 'Settings…', icon: symbol('gearshape'), accelerator: 'Command+,', click: () => showMain('/settings') },
    { label: 'Quit LocalLLM', icon: symbol('power'), accelerator: 'Command+Q', click: () => app.quit() }
  )
  return Menu.buildFromTemplate(items)
}

function applyTray(): void {
  if (!prefs.trayEnabled) {
    tray?.destroy()
    tray = null
    return
  }
  if (tray) return
  tray = new Tray(trayImage())
  tray.setToolTip('LocalLLM')
  // Built on every open so the loaded-model list is current.
  const open = (): void => {
    void buildTrayMenu().then((menu) => tray?.popUpContextMenu(menu))
  }
  tray.on('click', open)
  tray.on('right-click', open)
}

ipcMain.handle('prefs-get', () => ({ prefs, error: null }))

ipcMain.handle('prefs-set', (_e, patch: unknown) => {
  const merged = mergePrefs(prefs, patch)
  if (merged.error) return { prefs, error: merged.error }
  const error = applyShortcut(merged.prefs.quickAskShortcut)
  if (error) {
    // Keep the previous, working shortcut.
    applyShortcut(prefs.quickAskShortcut)
    merged.prefs.quickAskShortcut = prefs.quickAskShortcut
  }
  prefs = merged.prefs
  savePrefs(prefs)
  applyTray()
  return { prefs, error }
})

ipcMain.handle('quick-ask-open-chat', (_e, chatId: unknown) => {
  if (typeof chatId !== 'string' || !/^[\w-]+$/.test(chatId)) throw new Error('invalid chat id')
  quickWindow?.hide()
  showMain(`/chat/${chatId}`)
})

ipcMain.handle('quick-ask-hide', () => hideQuick())

ipcMain.handle('quick-ask-resize', (_e, height: unknown) => {
  const win = quickWindow
  if (!win || typeof height !== 'number' || !Number.isFinite(height)) return
  const [x, y] = win.getPosition()
  win.setBounds({ x, y, width: QUICK_WIDTH, height: Math.round(Math.min(QUICK_MAX_HEIGHT, Math.max(QUICK_MIN_HEIGHT, height))) })
})

ipcMain.handle('daemon-info', () => {
  if (!daemonInfo) throw new Error('daemon not ready')
  return daemonInfo
})

ipcMain.handle('pick-files', async () => {
  const win = BrowserWindow.getFocusedWindow() ?? mainWindow
  const opts: Electron.OpenDialogOptions = {
    properties: ['openFile', 'multiSelections']
  }
  const res = win ? await dialog.showOpenDialog(win, opts) : await dialog.showOpenDialog(opts)
  return res.canceled ? [] : res.filePaths
})

ipcMain.handle('pick-folder', async () => {
  const win = BrowserWindow.getFocusedWindow() ?? mainWindow
  const opts: Electron.OpenDialogOptions = {
    properties: ['openDirectory', 'multiSelections']
  }
  const res = win ? await dialog.showOpenDialog(win, opts) : await dialog.showOpenDialog(opts)
  return res.canceled ? [] : res.filePaths
})

ipcMain.handle('reveal-path', (_e, path: unknown) => {
  if (typeof path === 'string' && path) shell.showItemInFolder(path)
})

/** Shown agent notifications; a collected `Notification` no longer fires `click`. */
const notifications = new Set<Notification>()

ipcMain.handle('agent-notify', (_e, title: unknown, body: unknown, route: unknown) => {
  if (typeof title !== 'string' || typeof body !== 'string' || typeof route !== 'string') return
  const n = new Notification({ title, body })
  notifications.add(n)
  n.on('click', () => {
    notifications.delete(n)
    showMain(route)
  })
  n.on('close', () => notifications.delete(n))
  n.show()
})

ipcMain.handle('set-badge', (_e, count: unknown) => {
  app.dock?.setBadge(typeof count === 'number' && count > 0 ? String(count) : '')
})

app.whenReady().then(async () => {
  try {
    daemonInfo = await startDaemon()
  } catch (err) {
    await stopDaemon()
    dialog.showErrorBox(
      'LocalLLM failed to start',
      err instanceof Error ? err.message : String(err)
    )
    quitting = true
    app.quit()
    return
  }
  reportThermal(powerMonitor.getCurrentThermalState())
  powerMonitor.on('thermal-state-change', (d) => reportThermal(d.state))

  createWindow()
  applyTray()
  const shortcutError = applyShortcut(prefs.quickAskShortcut)
  if (shortcutError) console.error(`Quick Ask shortcut: ${shortcutError}`)

  app.on('activate', () => showMain())
})

app.on('window-all-closed', () => {
  if (process.platform !== 'darwin') app.quit()
})

/** Asks before quitting while agent sessions run; quitting stops them with the daemon. */
async function confirmQuit(): Promise<void> {
  let running = 0
  try {
    const sessions = (await (await daemonFetch('/api/agents/sessions')).json()) as { status: string }[]
    running = sessions.filter((s) => s.status === 'running').length
  } catch {
    // Daemon unreachable: no sessions to confirm.
  }
  if (running > 0) {
    const { response } = await dialog.showMessageBox({
      type: 'warning',
      message: `${running} agent session${running === 1 ? ' is' : 's are'} still running. Quit and stop them?`,
      buttons: ['Quit', 'Cancel'],
      defaultId: 0,
      cancelId: 1
    })
    if (response !== 0) return
  }
  quitConfirmed = true
  app.quit()
}

app.on('before-quit', (event) => {
  if (!quitConfirmed && daemonInfo) {
    event.preventDefault()
    void confirmQuit()
    return
  }
  quitting = true
  if (daemon && daemon.exitCode === null && daemon.signalCode === null) {
    event.preventDefault()
    void stopDaemon().then(() => app.quit())
  }
})

app.on('will-quit', () => globalShortcut.unregisterAll())
