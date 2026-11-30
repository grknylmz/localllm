#!/usr/bin/env node
// Live suite for the agent launcher (~200 cases) against the real Electron app and daemon with an
// isolated profile and agent home:
//   A detection · B omp YAML writer · C pi JSON writer · D opencode writer · F session API validation
//   G terminal sessions (PTY, WebSocket, kill, replay) · E provider resync · H context raise
//   I concurrency · J renderer UI over CDP · K real harnesses (omp, pi and opencode installs and
//   prompts answered by a local model through the OpenAI-compatible server).
// Fake harness binaries are a small shell REPL; real ones run with HOME set to the temp agent home.
//
//   node e2e/agents-live-cases.mjs [--profile <dir>] [--out <dir>] [--only 1,3,5-8] [--skip-live] [--shot-all]
// --shot-all screenshots the app after every case, not only UI, live and failed ones.
import { execFileSync, spawn, spawnSync } from 'node:child_process'
import { chmodSync, existsSync, mkdirSync, readFileSync, realpathSync, renameSync, rmSync, statSync, symlinkSync, writeFileSync } from 'node:fs'
import { createRequire } from 'node:module'
import net from 'node:net'
import { homedir, tmpdir } from 'node:os'
import { basename, dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { App, Session, sleep } from './harness.mjs'

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..')
const yaml = createRequire(join(ROOT, 'app', 'package.json'))('js-yaml')
const arg = (name, dflt) => {
  const i = process.argv.indexOf(name)
  return i > 0 ? process.argv[i + 1] : dflt
}
const OUT = resolve(arg('--out', join(ROOT, 'e2e-results', 'agents-live')))
const PROFILE = resolve(arg('--profile', join(ROOT, 'e2e-results', 'profile')))
const DB = join(PROFILE, 'localllm.db')
const SKIP_LIVE = process.argv.includes('--skip-live')
const SHOT_ALL = process.argv.includes('--shot-all')
const SCREENS = join(OUT, 'screens')
const ONLY = (() => {
  const spec = arg('--only')
  if (!spec) return null
  const set = new Set()
  for (const part of spec.split(',').filter(Boolean)) {
    const [a, b] = part.split('-').map(Number)
    for (let n = a; n <= (Number.isFinite(b) ? b : a); n++) set.add(n)
  }
  return set
})()
rmSync(SCREENS, { recursive: true, force: true })
mkdirSync(SCREENS, { recursive: true })

// ---------- isolated agent world ----------
const BASE = (() => {
  const dir = join(realpathSync(tmpdir()), 'll-agents-live')
  rmSync(dir, { recursive: true, force: true })
  mkdirSync(dir, { recursive: true })
  return dir
})()
const H = join(BASE, 'home')
const B = join(BASE, 'bin')
const PROJ = join(BASE, 'proj')
for (const d of [H, B, PROJ]) mkdirSync(d, { recursive: true })
writeFileSync(join(H, '.zshrc'), '')
writeFileSync(join(H, '.zprofile'), '')
const NODE_DIR = dirname(process.execPath)
const AGENT_PATH = [B, join(H, '.npm-global', 'bin'), join(H, '.opencode', 'bin'), NODE_DIR, '/usr/bin', '/bin', '/usr/sbin', '/sbin'].join(':')
const REAL_OMP = join(homedir(), '.local', 'bin', 'omp')

const FAKE = `#!/bin/sh
printf 'FAKE %s ARGS: %s\\n' "$(basename "$0")" "$*"
printf 'CWD: %s\\n' "$(pwd)"
echo "PID:$$"
printf 'ENV: TERM=%s COLORTERM=%s TERM_PROGRAM=%s SID=%s HOME=%s\\n' "$TERM" "$COLORTERM" "$TERM_PROGRAM" "$LOCALLLM_SESSION_ID" "$HOME"
printf 'PATH: %s\\n' "$PATH"
printf 'OCC: %s\\n' "$OPENCODE_CONFIG_CONTENT"
echo "READY>"
while IFS= read -r line; do
  case "$line" in
    size) stty size ;;
    exit\\ *) exit "\${line#exit }" ;;
    flood\\ *) awk -v n="\${line#flood }" 'BEGIN { for (i = 0; i < n; i++) printf "line-%07d-%s\\n", i, "xxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxx" }'; echo FLOOD-DONE ;;
    bg) sleep 1000 & echo "BGPID:$!" ;;
    hupproof) trap '' HUP; echo HUPPROOF; while :; do sleep 1; done ;;
    utf) printf 'UTF: héllo 日本語 🚀 ✓\\n' ;;
    *) printf 'ECHO:%s\\n' "$line" ;;
  esac
done
echo "EOF-SEEN"
`
function fake(name) {
  const p = join(B, name)
  rmSync(p, { force: true })
  writeFileSync(p, FAKE)
  chmodSync(p, 0o755)
}
fake('omp')
fake('pi')

const CFG = {
  omp: join(H, '.omp/agent/models.yml'),
  pi: join(H, '.pi/agent/models.json'),
  opencode: join(H, '.config/opencode/opencode.json'),
  opencodec: join(H, '.config/opencode/opencode.jsonc')
}

// ---------- fixture model rows (an embedding model and an MLX model) ----------
const sql = (q) => execFileSync('sqlite3', [DB, q]).toString().trim()
const FAKE_EMBED = 'e2e-agents-embed'
const FAKE_MLX = 'e2e-agents-mlx'
const MLX_DIR = join(BASE, 'mlx-model')
mkdirSync(MLX_DIR, { recursive: true })
{
  const q06Path = sql(`SELECT primary_path FROM models WHERE display_name = 'Qwen3-0.6B-GGUF Q4_K_M'`)
  if (!q06Path) throw new Error('Qwen3-0.6B-GGUF Q4_K_M missing from the profile')
  sql(`DELETE FROM models WHERE id IN ('${FAKE_EMBED}', '${FAKE_MLX}')`)
  sql(`DELETE FROM agent_folders WHERE path LIKE '${BASE}/%'`)
  const now = new Date().toISOString()
  sql(`INSERT INTO models (id, source, repo, variant, display_name, primary_path, size_bytes, ctx_max, has_vision, load_ctx, load_ngl, added_at, format, is_embedding)
       VALUES ('${FAKE_EMBED}', 'hf', 'e2e/embed', 'f', 'E2E Embed Fake', '${q06Path}', 1000, 2048, 0, 2048, 999, '${now}', 'gguf', 1),
              ('${FAKE_MLX}', 'hf', 'e2e/mlx', 'f', 'E2E MLX Fake', '${MLX_DIR}', 1000, 32768, 0, 4096, 999, '${now}', 'mlx', 0)`)
}

// `npm run` exports npm_config_* (prefix included) to children; drop them so installers inside agent
// sessions use the isolated prefix below instead of the user's global one.
for (const k of Object.keys(process.env)) if (/^npm_config_/i.test(k)) delete process.env[k]
const NPM_PREFIX = join(H, '.npm-global')
const app = new App({
  appDir: join(ROOT, 'app'),
  profile: PROFILE,
  env: {
    LOCALLLM_AGENT_HOME: H,
    LOCALLLM_AGENT_PATH: AGENT_PATH,
    NPM_CONFIG_PREFIX: NPM_PREFIX,
    npm_config_prefix: NPM_PREFIX,
    ZDOTDIR: H,
    XDG_CONFIG_HOME: join(H, '.config'),
    SHELL: '/bin/zsh'
  }
})
const S = new Session()
const rows = []
const sessions = new Set()
let section = ''

// ---------- generic helpers ----------
const api = (method, path, body) => S.api(method, path, body)
function ok(cond, msg) {
  if (!cond) throw new Error(msg)
}
function eq(a, b, msg) {
  if (JSON.stringify(a) !== JSON.stringify(b)) throw new Error(`${msg}: expected ${JSON.stringify(b)}, got ${JSON.stringify(a)}`.slice(0, 500))
}
const read = (p) => (existsSync(p) ? readFileSync(p, 'utf8') : null)
const count = (s, needle) => s.split(needle).length - 1
async function poll(fn, timeout = 5000, label = 'condition', every = 150) {
  const t0 = Date.now()
  let last
  while (Date.now() - t0 < timeout) {
    try {
      last = await fn()
      if (last) return last
    } catch (e) {
      last = e.message
    }
    await sleep(every)
  }
  throw new Error(`timeout waiting for ${label} (last=${JSON.stringify(last)?.slice(0, 200)})`)
}
const strip = (t) =>
  t
    .replace(/\x1b\][^\x07\x1b]*(\x07|\x1b\\)/g, '')
    .replace(/\x1b\[[0-9;?<>=]*[ -/]*[@-~]/g, '')
    .replace(/\x1b[()][0-9A-Za-z]/g, '')
    .replace(/\x1b[=>78]/g, '')
function dir(name) {
  const d = join(BASE, 'dirs', name)
  rmSync(d, { recursive: true, force: true })
  mkdirSync(d, { recursive: true })
  return realpathSync(d)
}
function pidAlive(pid) {
  try {
    process.kill(pid, 0)
    return true
  } catch {
    return false
  }
}
/** Parses JSON with comments and trailing commas (what the harnesses accept). */
function jsonc(text) {
  let out = ''
  let i = 0
  let str = false
  while (i < text.length) {
    const c = text[i]
    if (str) {
      out += c
      if (c === '\\') out += text[++i]
      else if (c === '"') str = false
      i++
    } else if (c === '"') {
      str = true
      out += c
      i++
    } else if (c === '/' && text[i + 1] === '/') {
      while (i < text.length && text[i] !== '\n') i++
    } else if (c === '/' && text[i + 1] === '*') {
      i = text.indexOf('*/', i + 2) + 2
    } else {
      out += c
      i++
    }
  }
  return JSON.parse(out.replace(/,(\s*[}\]])/g, '$1'))
}
function seed(path, content) {
  mkdirSync(dirname(path), { recursive: true })
  rmSync(`${path}.localllm-backup`, { force: true })
  if (content === null) rmSync(path, { force: true })
  else writeFileSync(path, content)
}
function freePort() {
  return new Promise((res) => {
    const srv = net.createServer().listen(0, '127.0.0.1', () => {
      const { port } = srv.address()
      srv.close(() => res(port))
    })
  })
}

/** The daemon's slug algorithm, over every model in `added_at` order. */
function slugsOf(models) {
  const seen = new Map()
  return models.map((m) => {
    let base = ''
    for (const c of m.display_name.toLowerCase()) {
      if (/^[a-z0-9]$/.test(c)) base += c
      else if (!base.endsWith('-')) base += '-'
    }
    base = base.replace(/^-+|-+$/g, '')
    const n = (seen.get(base) ?? 0) + 1
    seen.set(base, n)
    return { slug: n === 1 ? base : `${base}-${n}`, m }
  })
}
async function models() {
  return (await api('GET', '/api/models')).json
}
async function expectedEntries() {
  return slugsOf(await models()).filter(({ m }) => !m.is_embedding)
}
const modelNamed = async (name) => (await models()).find((m) => m.display_name === name)
let port = 11435
const BASE_URL = () => `http://127.0.0.1:${port}/v1`

// ---------- terminal helpers ----------
class Term {
  constructor(ws) {
    this.ws = ws
    this.text = ''
    this.exits = []
    this.closeCode = null
    const decoder = new TextDecoder()
    ws.onmessage = (e) => {
      if (typeof e.data === 'string') {
        const m = JSON.parse(e.data)
        if (m.t === 'exit') this.exits.push(m.code)
      } else this.text += decoder.decode(new Uint8Array(e.data), { stream: true })
    }
    ws.onclose = (e) => (this.closeCode = e.code)
  }
  send(d) {
    this.ws.send(JSON.stringify({ t: 'in', d }))
  }
  resize(cols, rows) {
    this.ws.send(JSON.stringify({ t: 'resize', cols, rows }))
  }
  has(p) {
    const t = strip(this.text)
    return typeof p === 'string' ? t.includes(p) : typeof p === 'function' ? p(t, this) : p.test(t)
  }
  until(p, timeout = 5000) {
    return poll(() => this.has(p), timeout, `terminal output ${p}: …${JSON.stringify(strip(this.text).slice(-200))}`, 50)
  }
  close() {
    try {
      this.ws.close()
    } catch {}
  }
}
function attachUrl(id, token = S.info.token) {
  return `${S.info.baseUrl.replace(/^http/, 'ws')}/api/agents/sessions/${id}/attach?token=${encodeURIComponent(token)}`
}
function attach(id, token) {
  const ws = new WebSocket(attachUrl(id, token))
  ws.binaryType = 'arraybuffer'
  const t = new Term(ws)
  return new Promise((res, rej) => {
    ws.onopen = () => res(t)
    ws.onerror = () => rej(new Error('websocket error'))
  })
}
let Q06 = null
async function launch(harness = 'omp', cwd = PROJ, extra = {}) {
  const r = await api('POST', '/api/agents/sessions', { harness, model_id: Q06.id, cwd, cols: 120, rows: 32, ...extra })
  if (r.status !== 200) throw new Error(`launch ${harness} in ${cwd}: ${r.status} ${JSON.stringify(r.json)}`)
  sessions.add(r.json.id)
  return r.json
}
async function launchReady(harness = 'omp', cwd = PROJ, extra = {}) {
  const s = await launch(harness, cwd, extra)
  const t = await attach(s.id)
  await t.until('READY>')
  return [s, t]
}
async function sessionView(id) {
  return (await api('GET', '/api/agents/sessions')).json.find((s) => s.id === id)
}
async function del(id) {
  sessions.delete(id)
  return api('DELETE', `/api/agents/sessions/${id}`)
}
async function deleteAllSessions() {
  for (const s of (await api('GET', '/api/agents/sessions')).json) await del(s.id)
}
const pidOf = (t) => Number(/PID:(\d+)/.exec(strip(t.text))?.[1])

// ---------- SSE event log ----------
const events = []
const eventsAbort = new AbortController()
async function startEvents() {
  const res = await fetch(S.info.baseUrl + '/api/events', { headers: { Authorization: 'Bearer ' + S.info.token }, signal: eventsAbort.signal })
  const reader = res.body.getReader()
  const dec = new TextDecoder()
  let buf = ''
  ;(async () => {
    try {
      for (;;) {
        const { value, done } = await reader.read()
        if (done) break
        buf += dec.decode(value, { stream: true })
        let i
        while ((i = buf.indexOf('\n\n')) >= 0) {
          const chunk = buf.slice(0, i)
          buf = buf.slice(i + 2)
          for (const line of chunk.split('\n')) if (line.startsWith('data: ')) events.push(JSON.parse(line.slice(6)))
        }
      }
    } catch {}
  })()
}

// ---------- UI helpers ----------
async function goto(hash, expr, label = hash) {
  await S.ev(`location.hash = ${JSON.stringify(hash)}`)
  if (expr) await S.waitFor(expr, 10_000, label)
  await sleep(250)
}
const XTERM = `T.all('.xterm-rows').map(T.txt).join('\\n')`
const xtermHas = (needle) => `${XTERM}.includes(${JSON.stringify(needle)})`
async function typeXterm(text, enter = true) {
  await S.ev(`(document.querySelector('.xterm-helper-textarea').focus(), true)`)
  await S.send('Input.insertText', { text })
  if (enter) {
    const key = { key: 'Enter', code: 'Enter', windowsVirtualKeyCode: 13, nativeVirtualKeyCode: 13 }
    await S.send('Input.dispatchKeyEvent', { type: 'keyDown', text: '\r', ...key })
    await S.send('Input.dispatchKeyEvent', { type: 'keyUp', ...key })
  }
}
const btnByLabel = (label) => `T.all('button').find(b => b.getAttribute('aria-label') === ${JSON.stringify(label)})`

// ---------- runner ----------
let caseNo = 0
async function kase(name, fn, { timeout = 30_000, ui = false, live = false } = {}) {
  const n = ++caseNo
  if (ONLY && !ONLY.has(n)) return
  if (live && SKIP_LIVE) return
  const slug = `${String(n).padStart(3, '0')}-${name.toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-|-+$/g, '').slice(0, 60)}`
  const t0 = Date.now()
  let status = 'PASS'
  let notes = ''
  let timer
  try {
    const shot = (suffix) => S.shot(join(SCREENS, `${slug}-${suffix}.png`))
    const deadline = new Promise((_, rej) => {
      timer = setTimeout(() => rej(new Error(`timeout after ${timeout / 1000}s`)), timeout)
    })
    notes = (await Promise.race([fn(shot), deadline])) ?? ''
  } catch (e) {
    status = 'FAIL'
    notes = 'FAIL: ' + e.message
  } finally {
    clearTimeout(timer)
  }
  let shotRel = ''
  if (SHOT_ALL || ui || live || status === 'FAIL') {
    await S.shot(join(SCREENS, `${slug}.png`)).catch(() => {})
    shotRel = `screens/${slug}.png`
  }
  const rec = { n, section, name, status, notes: String(notes).replace(/\s+/g, ' ').slice(0, 500), shot: shotRel, secs: ((Date.now() - t0) / 1000).toFixed(1) }
  rows.push(rec)
  console.log(`${status} #${n} [${section}] ${name} (${rec.secs}s) ${rec.notes}`)
}

function writeReport() {
  const c = (s) => rows.filter((r) => r.status === s).length
  const bySection = [...new Set(rows.map((r) => r.section))].map((s) => {
    const rs = rows.filter((r) => r.section === s)
    return `| ${s} | ${rs.length} | ${rs.filter((r) => r.status === 'PASS').length} | ${rs.filter((r) => r.status === 'FAIL').length} |`
  })
  const md = [
    `# LocalLLM agent launcher live run — ${new Date().toISOString()}`,
    '',
    'Driver: daemon HTTP API, terminal WebSockets, the SSE event stream and Chrome DevTools Protocol against the real Electron app (`electron-vite dev`) with an isolated profile, a temporary agent home, fake harness REPLs and real omp / pi / opencode installs answering through the local OpenAI-compatible server.',
    `Result: **${c('PASS')} passed, ${c('FAIL')} failed** of ${rows.length}.`,
    '',
    '| Section | Cases | Pass | Fail |',
    '|---|---|---|---|',
    ...bySection,
    '',
    '| # | Section | Case | Result | Evidence | Screenshot |',
    '|---|---|---|---|---|---|',
    ...rows.map((r) => `| ${r.n} | ${r.section} | ${r.name} | ${r.status} | ${r.notes.replace(/\|/g, '/')} | ${r.shot ? `[png](${r.shot})` : ''} |`)
  ].join('\n')
  mkdirSync(OUT, { recursive: true })
  writeFileSync(join(OUT, 'REPORT.md'), md + '\n')
  return c('FAIL')
}

// ---------- config assertions ----------
async function connect(id) {
  return api('POST', `/api/agents/harnesses/${id}/connect`)
}
async function disconnect(id) {
  return api('POST', `/api/agents/harnesses/${id}/disconnect`)
}
async function harness(id) {
  return (await api('GET', '/api/agents/harnesses')).json.find((h) => h.id === id)
}
function ompProvider(text) {
  const v = yaml.load(text)
  return v?.providers?.localllm
}
async function checkOmpEntries(text) {
  const p = ompProvider(text)
  ok(p, 'no providers.localllm')
  eq(p.baseUrl, BASE_URL(), 'baseUrl')
  eq(p.api, 'openai-completions', 'api')
  eq(p.auth, 'none', 'auth')
  const want = await expectedEntries()
  eq(
    p.models.map((m) => m.id),
    want.map((w) => w.slug),
    'model ids'
  )
  for (const { slug, m } of want) {
    const e = p.models.find((x) => x.id === slug)
    eq(e.name, m.display_name, `${slug} name`)
    eq(e.contextWindow, m.load_ctx, `${slug} contextWindow`)
    eq(e.maxTokens, Math.min(16384, Math.floor(m.load_ctx / 4)), `${slug} maxTokens`)
    eq(e.input, m.has_vision ? ['text', 'image'] : ['text'], `${slug} input`)
  }
  return p
}
async function expect422(id, path, before) {
  const r = await connect(id)
  eq(r.status, 422, 'status')
  eq(r.json.error, 'config_edit_failed', 'error code')
  ok(r.json.message.includes(path), `message names the file: ${r.json.message}`)
  eq(read(path), before, 'file untouched')
  const h = await harness(id)
  ok(h.config_error && h.snippet, 'harness row carries config_error and snippet')
  ok(!existsSync(`${path}.localllm-backup`), 'no backup written for a failed edit')
  return `${r.json.message.slice(0, 120)}`
}

// ---------- cases ----------
async function main() {
  console.log(`profile: ${PROFILE}\nout: ${OUT}\nagent world: ${BASE}`)
  await app.launch()
  await S.connect()
  await S.send('Page.bringToFront')
  await startEvents()
  Q06 = await modelNamed('Qwen3-0.6B-GGUF Q4_K_M')
  const Q4B = await modelNamed('Qwen3-4B-GGUF Q4_K_M')
  ok(Q06 && Q4B, 'profile needs Qwen3-0.6B-GGUF Q4_K_M and Qwen3-4B-GGUF Q4_K_M')
  const original = { models: await models(), settings: (await api('GET', '/api/settings')).json }
  port = original.settings.openai_server_port
  restore = async () => {
    await deleteAllSessions().catch(() => {})
    for (const m of original.models) {
      const now = (await models()).find((x) => x.id === m.id)
      if (now && (now.display_name !== m.display_name || now.load_ctx !== m.load_ctx)) {
        await api('PATCH', `/api/models/${m.id}`, { display_name: m.display_name, load_ctx: m.load_ctx })
      }
    }
    await api('PUT', '/api/settings', { openai_server_port: original.settings.openai_server_port })
    await api('PUT', '/api/settings', { openai_server_enabled: original.settings.openai_server_enabled })
    for (const id of ['omp', 'pi', 'opencode']) await disconnect(id)
  }

  // ===== A. Detection & API surface =====
  section = 'A detection'
  await kase('Harness ids in table order', async () => {
    const r = await api('GET', '/api/agents/harnesses')
    eq(r.status, 200, 'status')
    eq(
      r.json.map((h) => h.id),
      ['omp', 'pi', 'opencode'],
      'ids'
    )
  })
  await kase('Fake omp detected in the agent PATH', async () => {
    const h = await harness('omp')
    eq([h.installed, h.path], [true, join(B, 'omp')], 'omp')
  })
  await kase('Fake pi detected in the agent PATH', async () => {
    const h = await harness('pi')
    eq([h.installed, h.path], [true, join(B, 'pi')], 'pi')
  })
  await kase('opencode reported not installed', async () => {
    const h = await harness('opencode')
    eq([h.installed, h.path], [false, null], 'opencode')
  })
  await kase('Install commands match the harness table', async () => {
    const hs = (await api('GET', '/api/agents/harnesses')).json
    eq(
      hs.map((h) => h.install_command),
      [
        'curl -fsSL https://omp.sh/install | sh',
        'npm install -g --ignore-scripts @earendil-works/pi-coding-agent',
        'curl -fsSL https://opencode.ai/v2/install | bash'
      ],
      'install commands'
    )
  })
  await kase('Config paths resolve under the agent home', async () => {
    const hs = (await api('GET', '/api/agents/harnesses')).json
    eq(
      hs.map((h) => h.config_path),
      [CFG.omp, CFG.pi, CFG.opencode],
      'config paths'
    )
  })
  await kase('Nothing connected and no config errors on a fresh home', async () => {
    const hs = (await api('GET', '/api/agents/harnesses')).json
    eq(
      hs.map((h) => [h.connected, h.config_error, h.snippet]),
      [
        [false, null, null],
        [false, null, null],
        [false, null, null]
      ],
      'state'
    )
  })
  await kase('Rescan returns the same view', async () => {
    const a = (await api('GET', '/api/agents/harnesses')).json
    const r = await api('POST', '/api/agents/harnesses/rescan')
    eq(r.status, 200, 'status')
    eq(r.json, a, 'view')
  })
  await kase('Non-executable opencode file is not detected', async () => {
    writeFileSync(join(B, 'opencode'), FAKE)
    chmodSync(join(B, 'opencode'), 0o644)
    const r = await api('POST', '/api/agents/harnesses/rescan')
    eq(r.json[2].installed, false, 'installed')
  })
  await kase('Executable opencode is detected after rescan', async () => {
    chmodSync(join(B, 'opencode'), 0o755)
    const r = await api('POST', '/api/agents/harnesses/rescan')
    eq([r.json[2].installed, r.json[2].path], [true, join(B, 'opencode')], 'opencode')
  })
  await kase('Rescan emits agent.harnesses', async () => {
    const before = events.length
    await api('POST', '/api/agents/harnesses/rescan')
    await poll(() => events.slice(before).some((e) => e.type === 'agent.harnesses'), 3000, 'agent.harnesses event')
  })
  await kase('opencode config path switches to .jsonc when only that exists', async () => {
    seed(CFG.opencodec, '{}\n')
    eq((await harness('opencode')).config_path, CFG.opencodec, 'config_path')
  })
  await kase('opencode config path prefers .json when both exist', async () => {
    seed(CFG.opencode, '{}\n')
    eq((await harness('opencode')).config_path, CFG.opencode, 'config_path')
    seed(CFG.opencode, null)
    seed(CFG.opencodec, null)
  })
  await kase('Removed opencode disappears after rescan', async () => {
    rmSync(join(B, 'opencode'))
    const r = await api('POST', '/api/agents/harnesses/rescan')
    eq(r.json[2].installed, false, 'installed')
  })
  for (const [verb, method] of [
    ['connect', 'POST'],
    ['disconnect', 'POST'],
    ['install', 'POST']
  ]) {
    await kase(`Unknown harness ${verb} → 404`, async () => {
      const r = await api(method, `/api/agents/harnesses/nope/${verb}`, verb === 'install' ? { cols: 80, rows: 24 } : undefined)
      eq(r.status, 404, 'status')
    })
  }
  await kase('Agents API requires the bearer token', async () => {
    const r = await fetch(S.info.baseUrl + '/api/agents/harnesses')
    eq(r.status, 401, 'status')
  })
  await kase('Sessions and this world’s folders start empty', async () => {
    eq((await api('GET', '/api/agents/sessions')).json, [], 'sessions')
    eq((await api('GET', '/api/agents/folders')).json.filter((f) => f.path.startsWith(BASE)), [], 'folders')
  })

  // ===== B. omp YAML writer =====
  section = 'B omp yaml'
  const ompCase = (name, before, check) =>
    kase(name, async () => {
      seed(CFG.omp, before)
      const r = await connect('omp')
      eq(r.status, 200, `connect ${JSON.stringify(r.json)}`)
      const text = read(CFG.omp)
      eq(count(text, '# >>> localllm'), 1, 'one managed block')
      await checkOmpEntries(text)
      return (await check?.(text)) ?? `${text.length} bytes`
    })
  await ompCase('Missing file gets providers and the block', null, (t) => ok(t.startsWith('providers:\n  # >>> localllm'), t.slice(0, 80)))
  await ompCase('Empty file', '', (t) => ok(t.startsWith('providers:\n'), t.slice(0, 40)))
  await ompCase('Comment-only file keeps its comment', '# my omp models\n', (t) => ok(t.startsWith('# my omp models\n\nproviders:\n'), t.slice(0, 60)))
  await ompCase('Other top-level keys, no providers', 'defaults:\n  thinking: low\n', (t) => {
    ok(t.startsWith('defaults:\n  thinking: low\n'), 'prefix kept')
    eq(yaml.load(t).defaults.thinking, 'low', 'defaults.thinking')
  })
  const sibling = (u) => `providers:\n${u}anthropic:\n${u}${u}apiKey: sk-test # inline\n${u}${u}baseUrl: https://api.anthropic.com\n`
  for (const [label, u] of [
    ['2-space', '  '],
    ['3-space', '   '],
    ['4-space', '    ']
  ]) {
    await ompCase(`Sibling indent ${label} is reused`, sibling(u), (t) => {
      ok(t.includes(`\n${u}localllm:\n${u}${u}baseUrl:`), 'block uses sibling indent')
      ok(t.endsWith(sibling(u).slice('providers:\n'.length)), 'sibling provider bytes kept')
      eq(yaml.load(t).providers.anthropic.apiKey, 'sk-test', 'sibling parsed')
    })
  }
  await ompCase('Commented providers header', 'providers: # all of them\n  a:\n    baseUrl: x\n', (t) => ok(t.startsWith('providers: # all of them\n  # >>> localllm'), t.slice(0, 60)))
  await ompCase('Comments before the first provider set no indent', 'providers:\n# top note\n    # inner note\n    a:\n      baseUrl: x\n', (t) => ok(t.includes('\n    localllm:\n'), 'indent from first non-comment line'))
  await ompCase('Empty providers followed by another key', 'providers:\nother: 1\n', (t) => {
    eq(yaml.load(t).other, 1, 'other key')
  })
  await kase('Flow-style providers {} fails cleanly', async () => {
    const before = 'providers: {}\n'
    seed(CFG.omp, before)
    return expect422('omp', CFG.omp, before)
  })
  await kase('Unmanaged localllm provider is refused', async () => {
    const before = 'providers:\n  localllm:\n    baseUrl: http://mine/v1\n'
    seed(CFG.omp, before)
    return expect422('omp', CFG.omp, before)
  })
  await kase('Quoted unmanaged "localllm" key is refused', async () => {
    const before = 'providers:\n  "localllm":\n    baseUrl: http://mine/v1\n'
    seed(CFG.omp, before)
    return expect422('omp', CFG.omp, before)
  })
  await kase('Invalid YAML elsewhere fails without writing', async () => {
    const before = 'providers:\n  a:\n    baseUrl: x\nbroken: [unclosed\n'
    seed(CFG.omp, before)
    return expect422('omp', CFG.omp, before)
  })
  await kase('Successful write clears the previous config_error', async () => {
    seed(CFG.omp, null)
    eq((await connect('omp')).status, 200, 'connect')
    const h = await harness('omp')
    eq([h.config_error, h.snippet], [null, null], 'cleared')
  })
  await ompCase('CRLF file stays parseable', 'providers:\r\n  a:\r\n    baseUrl: x\r\n', (t) => {
    ok(t.includes('  a:\r\n    baseUrl: x\r\n'), 'CRLF sibling kept')
    eq(yaml.load(t).providers.a.baseUrl, 'x', 'sibling')
  })
  await ompCase('providers: as the last line without newline', 'x: 1\nproviders:', (t) => eq(yaml.load(t).x, 1, 'x'))
  await ompCase('Nested providers key is not mistaken for the top level', 'tools:\n  providers:\n    a: 1\n', (t) => {
    const v = yaml.load(t)
    eq(v.tools.providers.a, 1, 'nested kept')
    ok(v.providers.localllm, 'top-level providers added')
  })
  await ompCase('Stale managed block is replaced in place', 'providers:\n  # >>> localllm (managed by LocalLLM; edits inside are overwritten)\n  localllm:\n    baseUrl: "http://127.0.0.1:1/v1"\n  # <<< localllm\n  other:\n    baseUrl: y\n', (t) => {
    ok(!t.includes('127.0.0.1:1/'), 'old url gone')
    ok(t.endsWith('  other:\n    baseUrl: y\n'), 'following provider kept')
  })
  await kase('Second connect is byte-identical', async () => {
    seed(CFG.omp, sibling('  '))
    await connect('omp')
    const a = read(CFG.omp)
    await connect('omp')
    eq(read(CFG.omp), a, 'bytes')
  })
  await kase('Disconnect restores the original bytes', async () => {
    const before = '# keep me\nproviders:\n   anthropic:\n      apiKey: x # inline\nother: 1\n'
    seed(CFG.omp, before)
    await connect('omp')
    const r = await disconnect('omp')
    eq([r.status, r.json.connected], [200, false], 'disconnect')
    eq(read(CFG.omp), before, 'bytes')
  })
  await kase('Disconnect without a block leaves the file alone', async () => {
    const before = 'providers:\n  a:\n    baseUrl: x\n'
    seed(CFG.omp, before)
    eq((await disconnect('omp')).status, 200, 'status')
    eq(read(CFG.omp), before, 'bytes')
  })
  await kase('Backup holds the pre-LocalLLM file and is written once', async () => {
    const before = sibling('  ')
    seed(CFG.omp, before)
    await connect('omp')
    await api('PATCH', `/api/models/${Q06.id}`, { load_ctx: Q06.load_ctx - 512 })
    await poll(() => read(CFG.omp).includes(`contextWindow: ${Q06.load_ctx - 512}`), 3000, 'resync')
    await api('PATCH', `/api/models/${Q06.id}`, { load_ctx: Q06.load_ctx })
    await poll(() => read(CFG.omp).includes(`contextWindow: ${Q06.load_ctx}\n`), 3000, 'resync back')
    eq(read(`${CFG.omp}.localllm-backup`), before, 'backup')
  })
  await kase('No temp file left behind', async () => ok(!existsSync(`${CFG.omp}.localllm-tmp`), 'tmp exists'))
  await kase('Vision models get [text, image]', async () => {
    const p = ompProvider(read(CFG.omp))
    const vision = (await expectedEntries()).filter(({ m }) => m.has_vision)
    ok(vision.length > 0, 'profile has a vision model')
    for (const { slug } of vision) eq(p.models.find((x) => x.id === slug).input, ['text', 'image'], slug)
    return vision.map((v) => v.slug).join(', ')
  })
  await kase('Embedding models are excluded', async () => {
    const p = ompProvider(read(CFG.omp))
    ok(!p.models.some((x) => x.name === 'E2E Embed Fake'), 'embedding listed')
  })
  await kase('MLX models are included', async () => {
    const p = ompProvider(read(CFG.omp))
    ok(p.models.some((x) => x.id === 'e2e-mlx-fake' && x.contextWindow === 4096), 'mlx missing')
  })
  await kase('Repeated connects keep exactly one block', async () => {
    for (let i = 0; i < 5; i++) await connect('omp')
    eq(count(read(CFG.omp), '# >>> localllm'), 1, 'blocks')
    eq(count(read(CFG.omp), '# <<< localllm'), 1, 'end markers')
  })
  await kase('Connect marks the harness connected and starts the server', async () => {
    const h = await harness('omp')
    const s = (await api('GET', '/api/settings')).json
    eq([h.connected, s.openai_server_enabled, s.openai_server_running], [true, true, true], 'state')
  })
  await kase('Connect from an unreadable directory path fails with 422', async () => {
    seed(CFG.omp, null)
    mkdirSync(CFG.omp, { recursive: true })
    const r = await connect('omp')
    rmSync(CFG.omp, { recursive: true })
    eq([r.status, r.json.error], [422, 'config_edit_failed'], 'error')
  })

  // ===== C. pi JSON writer =====
  section = 'C pi json'
  const piCase = (name, before, check) =>
    kase(name, async () => {
      seed(CFG.pi, before)
      const r = await connect('pi')
      eq(r.status, 200, `connect ${JSON.stringify(r.json)}`)
      const text = read(CFG.pi)
      const v = jsonc(text)
      const p = v.providers.localllm
      eq([p.name, p.baseUrl, p.api, p.apiKey], ['LocalLLM', BASE_URL(), 'openai-completions', 'localllm'], 'provider')
      const want = await expectedEntries()
      eq(
        p.models.map((m) => m.id),
        want.map((w) => w.slug),
        'ids'
      )
      for (const { slug, m } of want) {
        const e = p.models.find((x) => x.id === slug)
        eq([e.name, e.contextWindow, e.maxTokens], [m.display_name, m.load_ctx, Math.min(16384, Math.floor(m.load_ctx / 4))], slug)
      }
      return (await check?.(text, v)) ?? `${text.length} bytes`
    })
  await piCase('Missing file is created as strict JSON', null, (t) => JSON.parse(t))
  await piCase('Empty object', '{}\n', (t) => JSON.parse(t))
  await piCase('Empty file', '', (t) => JSON.parse(t))
  await piCase('Other providers are kept verbatim', '{\n  "providers": {\n    "ollama": { "baseUrl": "http://localhost:11434/v1", "api": "openai-completions" }\n  }\n}\n', (t, v) => {
    ok(t.includes('"ollama": { "baseUrl": "http://localhost:11434/v1", "api": "openai-completions" }'), 'ollama text kept')
    eq(v.providers.ollama.api, 'openai-completions', 'ollama')
  })
  await piCase('Line and block comments survive', '{\n  // line comment\n  /* block */\n  "providers": {}\n}\n', (t) => ok(t.includes('// line comment') && t.includes('/* block */'), 'comments'))
  await piCase('Trailing commas are tolerated', '{\n  "providers": {\n    "a": { "baseUrl": "x" },\n  },\n}\n', (t, v) => eq(v.providers.a.baseUrl, 'x', 'a'))
  await piCase('A user-made localllm provider is replaced', '{\n  "providers": {\n    "localllm": { "baseUrl": "http://old/v1" }\n  }\n}\n', (t) => ok(!t.includes('http://old/v1'), 'old url gone'))
  await piCase('4-space indentation is kept', '{\n    "providers": {\n        "a": {}\n    }\n}\n', (t) => ok(t.includes('\n        "localllm": {\n            "name"'), t.slice(0, 200)))
  await piCase('Unrelated top-level keys stay', '{\n  "defaultModel": "x",\n  "providers": {}\n}\n', (t, v) => eq(v.defaultModel, 'x', 'defaultModel'))
  for (const [name, before] of [
    ['Root array fails cleanly', '[1, 2]\n'],
    ['providers as a string fails cleanly', '{ "providers": "nope" }\n'],
    ['Invalid JSON fails cleanly', '{ "providers": { \n']
  ]) {
    await kase(name, async () => {
      seed(CFG.pi, before)
      return expect422('pi', CFG.pi, before)
    })
  }
  await kase('Disconnect removes only localllm', async () => {
    seed(CFG.pi, '{\n  "providers": {\n    "ollama": { "baseUrl": "http://localhost:11434/v1" }\n  }\n}\n')
    await connect('pi')
    await disconnect('pi')
    const v = jsonc(read(CFG.pi))
    eq(Object.keys(v.providers), ['ollama'], 'providers')
  })
  await kase('pi second connect is byte-identical', async () => {
    await connect('pi')
    const a = read(CFG.pi)
    await connect('pi')
    eq(read(CFG.pi), a, 'bytes')
  })
  await kase('pi backup is written once', async () => {
    const before = '{ "providers": {} }\n'
    seed(CFG.pi, before)
    await connect('pi')
    await connect('pi')
    eq(read(`${CFG.pi}.localllm-backup`), before, 'backup')
  })
  await kase('pi vision entries list image input', async () => {
    const v = jsonc(read(CFG.pi))
    const vision = (await expectedEntries()).filter(({ m }) => m.has_vision)
    for (const { slug } of vision) eq(v.providers.localllm.models.find((x) => x.id === slug).input, ['text', 'image'], slug)
  })

  // ===== D. opencode writer =====
  section = 'D opencode'
  const ocCheckV1 = async (v) => {
    const p = v.provider.localllm
    eq([p.name, p.npm, p.options.baseURL, p.options.apiKey], ['LocalLLM', '@ai-sdk/openai-compatible', BASE_URL(), 'localllm'], 'v1 provider')
    const want = await expectedEntries()
    eq(Object.keys(p.models), want.map((w) => w.slug), 'model keys')
    for (const { slug, m } of want) eq([p.models[slug].name, p.models[slug].limit], [m.display_name, { context: m.load_ctx, output: Math.min(16384, Math.floor(m.load_ctx / 4)) }], slug)
  }
  const ocCheckV2 = async (v) => {
    const p = v.providers.localllm
    eq([p.name, p.package, p.settings.baseURL, p.settings.apiKey], ['LocalLLM', '@opencode/ai/providers/openai-compatible', BASE_URL(), 'localllm'], 'v2 provider')
    const want = await expectedEntries()
    for (const { slug, m } of want) eq([p.models[slug].modelID, p.models[slug].limit.context], [slug, m.load_ctx], slug)
  }
  const ocCase = (name, before, check, path = CFG.opencode) =>
    kase(name, async () => {
      seed(CFG.opencode, null)
      seed(CFG.opencodec, null)
      if (before !== null) seed(path, before)
      const r = await connect('opencode')
      eq(r.status, 200, `connect ${JSON.stringify(r.json)}`)
      const text = read(path)
      ok(text, `${path} written`)
      return (await check(text, jsonc(text))) ?? `${text.length} bytes`
    })
  await ocCase('Missing file gets the V1 provider shape', null, async (t, v) => {
    await ocCheckV1(v)
    JSON.parse(t)
  })
  await ocCase('V1 file keeps $schema and other providers', '{\n  "$schema": "https://opencode.ai/config.json",\n  "provider": {\n    "ollama": { "npm": "@ai-sdk/openai-compatible" }\n  }\n}\n', async (t, v) => {
    await ocCheckV1(v)
    eq([v.$schema, v.provider.ollama.npm], ['https://opencode.ai/config.json', '@ai-sdk/openai-compatible'], 'kept')
  })
  await ocCase('V2 file gets the package/settings shape', '{\n  "providers": {}\n}\n', async (t, v) => {
    await ocCheckV2(v)
    ok(!v.provider, 'no V1 key added')
  })
  await ocCase(
    '.jsonc only: comments kept, no .json created',
    '{\n  // theme\n  "theme": "dark",\n}\n',
    async (t, v) => {
      ok(t.includes('// theme'), 'comment')
      ok(!existsSync(CFG.opencode), '.json created')
      await ocCheckV1(v)
    },
    CFG.opencodec
  )
  await kase('Both .json and .jsonc: .json is written', async () => {
    seed(CFG.opencode, '{}\n')
    seed(CFG.opencodec, '{}\n')
    await connect('opencode')
    ok(read(CFG.opencode).includes('localllm'), '.json written')
    eq(read(CFG.opencodec), '{}\n', '.jsonc untouched')
    seed(CFG.opencodec, null)
  })
  await kase('Disconnect removes the V1 entry', async () => {
    seed(CFG.opencode, '{\n  "provider": {\n    "ollama": {}\n  }\n}\n')
    await connect('opencode')
    await disconnect('opencode')
    eq(Object.keys(jsonc(read(CFG.opencode)).provider), ['ollama'], 'providers')
  })
  await kase('Disconnect removes the V2 entry', async () => {
    seed(CFG.opencode, '{\n  "providers": {\n    "x": {}\n  }\n}\n')
    await connect('opencode')
    await disconnect('opencode')
    eq(Object.keys(jsonc(read(CFG.opencode)).providers), ['x'], 'providers')
  })
  await ocCase('File with both keys is treated as V2', '{\n  "provider": { "a": {} },\n  "providers": { "b": {} }\n}\n', async (t, v) => {
    await ocCheckV2(v)
    ok(!v.provider.localllm, 'V1 untouched')
  })
  await kase('Disconnect removes both shapes', async () => {
    seed(CFG.opencode, '{\n  "provider": { "localllm": {} },\n  "providers": { "localllm": {} }\n}\n')
    await disconnect('opencode')
    const v = jsonc(read(CFG.opencode))
    eq([v.provider, v.providers], [{}, {}], 'both removed')
  })
  for (const [name, before] of [
    ['Invalid opencode config fails cleanly', '{ "provider": \n'],
    ['Root array opencode config fails cleanly', '[]\n'],
    ['provider as an array fails cleanly', '{ "provider": [] }\n']
  ]) {
    await kase(name, async () => {
      seed(CFG.opencode, before)
      return expect422('opencode', CFG.opencode, before)
    })
  }
  await kase('opencode second connect is byte-identical', async () => {
    seed(CFG.opencode, null)
    await connect('opencode')
    const a = read(CFG.opencode)
    await connect('opencode')
    eq(read(CFG.opencode), a, 'bytes')
  })
  await kase('opencode backup is written once', async () => {
    const before = '{ "theme": "x" }\n'
    seed(CFG.opencode, before)
    await connect('opencode')
    await connect('opencode')
    eq(read(`${CFG.opencode}.localllm-backup`), before, 'backup')
  })

  // ===== F. Session API validation =====
  section = 'F session api'
  const launchErr = async (body, status, code) => {
    const r = await api('POST', '/api/agents/sessions', { harness: 'omp', model_id: Q06.id, cwd: PROJ, ...body })
    eq(r.status, status, `status ${JSON.stringify(r.json)}`)
    if (code) eq(r.json.error, code, 'error')
    return `${r.status} ${r.json?.error ?? ''}`
  }
  await kase('Unknown harness → 404', () => launchErr({ harness: 'nope' }, 404))
  await kase('Not-installed harness → harness_not_installed', () => launchErr({ harness: 'opencode' }, 400, 'harness_not_installed'))
  await kase('Missing folder → invalid_folder', () => launchErr({ cwd: join(BASE, 'does-not-exist') }, 400, 'invalid_folder'))
  await kase('File instead of folder → invalid_folder', async () => {
    writeFileSync(join(BASE, 'a-file'), 'x')
    return launchErr({ cwd: join(BASE, 'a-file') }, 400, 'invalid_folder')
  })
  await kase('Empty folder path → invalid_folder', () => launchErr({ cwd: '' }, 400, 'invalid_folder'))
  await kase('Relative folder path → invalid_folder', () => launchErr({ cwd: '.' }, 400, 'invalid_folder'))
  await kase('Tilde path is not expanded → invalid_folder', () => launchErr({ cwd: '~/proj' }, 400, 'invalid_folder'))
  await kase('Unknown model → 404', () => launchErr({ model_id: 'nope' }, 404))
  await kase('Embedding model → not_chat_model', () => launchErr({ model_id: FAKE_EMBED }, 400, 'not_chat_model'))
  await kase('Missing fields are rejected', async () => {
    const r = await api('POST', '/api/agents/sessions', { harness: 'omp' })
    ok(r.status >= 400 && r.status < 500, `status ${r.status}`)
  })
  await kase('Malformed JSON is rejected', async () => {
    const r = await fetch(S.info.baseUrl + '/api/agents/sessions', { method: 'POST', headers: { Authorization: 'Bearer ' + S.info.token, 'Content-Type': 'application/json' }, body: '{nope' })
    ok(r.status >= 400 && r.status < 500, `status ${r.status}`)
  })
  await kase('Failed launches create no session', async () => eq((await api('GET', '/api/agents/sessions')).json, [], 'sessions'))
  await kase('Delete unknown session → 404', async () => eq((await api('DELETE', '/api/agents/sessions/nope')).status, 404, 'status'))
  await kase('Attach to unknown session fails', async () => {
    let failed = false
    await attach('nope').catch(() => (failed = true))
    ok(failed, 'socket opened')
  })
  await kase('Attach without a token → 401', async () => {
    const r = await fetch(`${S.info.baseUrl}/api/agents/sessions/x/attach`)
    eq(r.status, 401, 'status')
  })
  await kase('Attach with a wrong token → 401', async () => {
    const r = await fetch(`${S.info.baseUrl}/api/agents/sessions/x/attach?token=${'0'.repeat(64)}`)
    eq(r.status, 401, 'status')
  })
  await kase('Query token is refused outside /attach', async () => {
    const r = await fetch(`${S.info.baseUrl}/api/agents/sessions?token=${S.info.token}`)
    eq(r.status, 401, 'status')
  })
  await kase('Forgetting an unknown folder is a no-op', async () => eq((await api('DELETE', '/api/agents/folders?path=%2Fnope')).status, 200, 'status'))
  await kase('Forgetting a folder needs a path', async () => {
    const r = await api('DELETE', '/api/agents/folders')
    ok(r.status >= 400 && r.status < 500, `status ${r.status}`)
  })
  await kase('Symlinked folder is launched at its real path', async () => {
    const real = dir('real-target')
    const link = join(BASE, 'dirs', 'link-to-real')
    rmSync(link, { force: true })
    symlinkSync(real, link)
    const [s, t] = await launchReady('omp', link)
    eq(s.cwd, real, 'session cwd')
    await t.until(`CWD: ${real}`)
    t.close()
    await del(s.id)
  })

  // ===== G. Terminal sessions =====
  section = 'G terminal'
  let main1, t1
  await kase('Launch runs the harness with --model localllm/<slug>', async () => {
    ;[main1, t1] = await launchReady('omp', PROJ)
    await t1.until('FAKE omp ARGS: --model localllm/qwen3-0-6b-gguf-q4-k-m')
    return main1.id.slice(0, 8)
  })
  await kase('Session starts in the chosen folder', () => t1.until(`CWD: ${PROJ}`))
  await kase('TERM is xterm-256color', () => t1.until('TERM=xterm-256color '))
  await kase('COLORTERM is truecolor', () => t1.until('COLORTERM=truecolor '))
  await kase('TERM_PROGRAM is LocalLLM', () => t1.until('TERM_PROGRAM=LocalLLM '))
  await kase('LOCALLLM_SESSION_ID is the session id', () => t1.until(`SID=${main1.id} `))
  await kase('HOME is the agent home', () => t1.until(`HOME=${H}\r\n`))
  await kase('PATH carries the detected tool dirs', () => t1.until((t) => t.includes(`PATH: ${B}:`) || t.includes(`${B}:`)))
  await kase('Session view fields', async () => {
    const v = await sessionView(main1.id)
    eq([v.kind, v.harness, v.model_id, v.model_name, v.cwd, v.title, v.status, v.exit_code, v.ended_at], ['agent', 'omp', Q06.id, Q06.display_name, PROJ, 'omp · proj', 'running', null, null], 'view')
  })
  await kase('Input reaches the program', async () => {
    t1.send('hello\r')
    await t1.until('ECHO:hello')
  })
  await kase('Multi-line paste arrives line by line', async () => {
    t1.send('l1\rl2\rl3\r')
    await t1.until((t) => /ECHO:l1[\s\S]*ECHO:l2[\s\S]*ECHO:l3/.test(t))
  })
  await kase('UTF-8 output is intact', async () => {
    t1.send('utf\r')
    await t1.until('UTF: héllo 日本語 🚀 ✓')
  })
  await kase('UTF-8 input round-trips', async () => {
    t1.send('ğüş日本🚀\r')
    await t1.until('ECHO:ğüş日本🚀')
  })
  await kase('Launch size is applied to the PTY', async () => {
    t1.send('size\r')
    await t1.until('32 120')
  })
  for (const [c, r] of [
    [80, 24],
    [200, 50],
    [1, 1]
  ]) {
    await kase(`Resize to ${c}x${r}`, async () => {
      t1.resize(c, r)
      await sleep(100)
      t1.send('size\r')
      await t1.until(`${r} ${c}`)
    })
  }
  await kase('Second attach replays earlier output', async () => {
    t1.resize(120, 32)
    const t = await attach(main1.id)
    await t.until('ECHO:hello')
    await t.until('FAKE omp ARGS')
    t.close()
  })
  await kase('Two attachments both get live output', async () => {
    const t = await attach(main1.id)
    t1.send('both-see-this\r')
    await Promise.all([t.until('ECHO:both-see-this'), t1.until('ECHO:both-see-this')])
    t.close()
  })
  await kase('Input from a second attachment reaches the first', async () => {
    const t = await attach(main1.id)
    t.send('from-second\r')
    await t1.until('ECHO:from-second')
    t.close()
  })
  await kase('Twenty simultaneous attachments all replay', async () => {
    const ts = await Promise.all(Array.from({ length: 20 }, () => attach(main1.id)))
    await Promise.all(ts.map((t) => t.until('ECHO:from-second')))
    ts.forEach((t) => t.close())
  })
  await kase('Abrupt client disconnect leaves the session running', async () => {
    const t = await attach(main1.id)
    t.ws.close()
    await sleep(300)
    t1.send('still-alive\r')
    await t1.until('ECHO:still-alive')
    eq((await sessionView(main1.id)).status, 'running', 'status')
  })
  await kase('Launch emitted agent.session running', async () => {
    ok(events.some((e) => e.type === 'agent.session' && e.id === main1.id && e.status === 'running'), 'event')
  })
  await kase('exit 3 → exit frame and status exited(3)', async () => {
    const [s, t] = await launchReady()
    t.send('exit 3\r')
    await poll(() => t.exits.length, 5000, 'exit frame')
    eq(t.exits, [3], 'exit frames')
    const v = await poll(async () => {
      const v = await sessionView(s.id)
      return v.status === 'exited' && v
    }, 3000, 'exited view')
    eq(v.exit_code, 3, 'exit_code')
    ok(v.ended_at, 'ended_at')
    t.close()
    globalThis.exited3 = s
  })
  await kase('Exit emitted agent.session exited with the code', () =>
    poll(() => events.some((e) => e.type === 'agent.session' && e.id === globalThis.exited3.id && e.status === 'exited' && e.exit_code === 3), 3000, 'event')
  )
  await kase('Attach after exit replays output and sends the exit frame', async () => {
    const t = await attach(globalThis.exited3.id)
    await t.until('READY>')
    await poll(() => t.exits.length === 1, 3000, 'exit frame')
    eq(t.exits, [3], 'exit frames')
    t.close()
  })
  await kase('exit 0 → code 0', async () => {
    const [s, t] = await launchReady()
    t.send('exit 0\r')
    await poll(() => t.exits.length, 5000, 'exit frame')
    eq(t.exits, [0], 'code')
    t.close()
    await del(s.id)
  })
  await kase('Ctrl-D ends the program cleanly', async () => {
    const [s, t] = await launchReady()
    t.send('\x04')
    await t.until('EOF-SEEN')
    await poll(() => t.exits.length, 5000, 'exit frame')
    eq(t.exits, [0], 'code')
    t.close()
    await del(s.id)
  })
  await kase('Ctrl-C interrupts the program', async () => {
    const [s, t] = await launchReady()
    t.send('\x03')
    await poll(() => t.exits.length, 5000, 'exit frame')
    ok(t.exits[0] === null || t.exits[0] === 130, `code ${t.exits[0]}`)
    t.close()
    await del(s.id)
    return `exit ${t.exits[0]}`
  })
  await kase('Delete kills the running process', async () => {
    const [s, t] = await launchReady()
    const pid = pidOf(t)
    ok(pidAlive(pid), 'alive before')
    eq((await del(s.id)).status, 200, 'delete')
    await poll(() => !pidAlive(pid), 4000, 'process gone')
    t.close()
    return `pid ${pid}`
  })
  await kase('Delete kills background children (process group)', async () => {
    const [s, t] = await launchReady()
    t.send('bg\r')
    await t.until(/BGPID:\d+/)
    const bg = Number(/BGPID:(\d+)/.exec(strip(t.text))[1])
    ok(pidAlive(bg), 'bg alive')
    await del(s.id)
    await poll(() => !pidAlive(bg), 4000, 'bg gone')
    t.close()
    return `bg pid ${bg}`
  })
  await kase('SIGHUP-immune program is SIGKILLed after 2 s', async () => {
    const [s, t] = await launchReady()
    const pid = pidOf(t)
    t.send('hupproof\r')
    await t.until('HUPPROOF')
    const t0 = Date.now()
    await del(s.id)
    await sleep(800)
    ok(pidAlive(pid), 'died on SIGHUP')
    await poll(() => !pidAlive(pid), 5000, 'killed')
    const ms = Date.now() - t0
    ok(ms >= 1800, `killed too early (${ms} ms)`)
    t.close()
    return `killed after ${ms} ms`
  })
  await kase('Deleted session disappears from the list', async () => {
    const [s, t] = await launchReady()
    await del(s.id)
    ok(!(await sessionView(s.id)), 'still listed')
    t.close()
  })
  await kase('Deleting an exited session works', async () => {
    eq((await del(globalThis.exited3.id)).status, 200, 'status')
  })
  await kase('Session list is newest first', async () => {
    const a = await launch()
    await sleep(20)
    const b = await launch()
    const list = (await api('GET', '/api/agents/sessions')).json.map((s) => s.id)
    ok(list.indexOf(b.id) < list.indexOf(a.id), 'order')
    await del(a.id)
    await del(b.id)
  })
  await kase('Flood: replay is capped at 2 MiB and holds the tail', async () => {
    const [s, t] = await launchReady()
    t.send('flood 40000\r')
    await t.until('FLOOD-DONE', 20_000)
    const r = await attach(s.id)
    await r.until('FLOOD-DONE', 5000)
    const bytes = Buffer.byteLength(r.text)
    ok(bytes <= 2 * 1024 * 1024, `replay ${bytes} bytes`)
    ok(!r.text.includes('line-0000000-'), 'head kept')
    ok(r.text.includes('line-0039999-'), 'tail missing')
    r.close()
    t.close()
    globalThis.flood = s
    return `replay ${bytes} bytes`
  })
  await kase('Flood: a live client gets ordered output or a lag close (4000)', async () => {
    const t = await attach(globalThis.flood.id)
    await t.until('FLOOD-DONE')
    t.send('flood 60000\r')
    await poll(() => t.has('ECHO:never') || t.closeCode === 4000 || (t.text.match(/FLOOD-DONE/g) ?? []).length >= 2, 30_000, 'flood end or lag close')
    const nums = [...t.text.slice(t.text.lastIndexOf('flood 60000')).matchAll(/line-(\d{7})-/g)].map((m) => Number(m[1]))
    for (let i = 1; i < nums.length; i++) ok(nums[i] === nums[i - 1] + 1, `gap at ${nums[i - 1]} → ${nums[i]}`)
    t.close()
    await del(globalThis.flood.id)
    return t.closeCode === 4000 ? `lagged close after ${nums.length} lines` : `all ${nums.length} lines in order`
  })
  const special = [
    ['Folder with spaces', 'with spaces here'],
    ["Folder with a single quote", "it's quoted"],
    ['Folder with unicode and emoji', 'ünï 日本 🚀'],
    ['Folder with shell metacharacters', 'x;$(touch PWNED)`touch PWNED2`&&|'],
    ['Folder with double quotes and backslash', 'a "b" \\c']
  ]
  for (const [name, folder] of special) {
    await kase(name, async () => {
      const d = dir(folder)
      const [s, t] = await launchReady('omp', d)
      await t.until(`CWD: ${d}`)
      ok(!existsSync(join(d, 'PWNED')) && !existsSync(join(d, 'PWNED2')) && !existsSync(join(BASE, 'dirs', 'PWNED')), 'injection ran')
      eq(s.title, `omp · ${basename(d)}`, 'title')
      t.close()
      await del(s.id)
    })
  }
  await kase('Ten parallel launches all start', async () => {
    const ss = await Promise.all(Array.from({ length: 10 }, () => launch()))
    eq(new Set(ss.map((s) => s.id)).size, 10, 'distinct ids')
    const ts = await Promise.all(ss.map((s) => attach(s.id)))
    await Promise.all(ts.map((t) => t.until('READY>', 10_000)))
    ts.forEach((t) => t.close())
    for (const s of ss) await del(s.id)
  })
  await kase('pi gets its own --model argv', async () => {
    const [s, t] = await launchReady('pi')
    await t.until('FAKE pi ARGS: --model localllm/qwen3-0-6b-gguf-q4-k-m')
    eq(s.title, 'pi · proj', 'title')
    t.close()
    await del(s.id)
  })
  await kase('opencode launches standalone with the local model in its inline config', async () => {
    fake('opencode')
    await api('POST', '/api/agents/harnesses/rescan')
    const [s, t] = await launchReady('opencode')
    await t.until('FAKE opencode ARGS: --standalone\r\n')
    await t.until('OCC: {"model":"localllm/qwen3-0-6b-gguf-q4-k-m"}\r\n')
    t.close()
    await del(s.id)
    rmSync(join(B, 'opencode'))
    await api('POST', '/api/agents/harnesses/rescan')
  })
  await kase('Login shell sources the agent home rc files first', async () => {
    writeFileSync(join(H, '.zshrc'), 'echo RCFILE-LOADED\n')
    try {
      const [s, t] = await launchReady()
      await t.until((x) => /RCFILE-LOADED[\s\S]*FAKE omp ARGS/.test(x))
      t.close()
      await del(s.id)
    } finally {
      writeFileSync(join(H, '.zshrc'), '')
    }
  })
  await kase('Launch upserts the folder with the latest harness and model', async () => {
    const f = (await api('GET', '/api/agents/folders')).json.find((x) => x.path === PROJ)
    // The last launch in PROJ was the rc-file case (omp).
    eq([f.harness, f.model_id, f.exists], ['omp', Q06.id, true], 'folder')
  })
  await kase('Relaunching updates last_used_at and harness', async () => {
    const before = (await api('GET', '/api/agents/folders')).json.find((x) => x.path === PROJ)
    await sleep(20)
    const s = await launch('omp')
    const after = (await api('GET', '/api/agents/folders')).json.find((x) => x.path === PROJ)
    ok(after.last_used_at > before.last_used_at, 'timestamp')
    eq(after.harness, 'omp', 'harness')
    await del(s.id)
  })
  await kase('Folder list is capped at 12, newest first', async () => {
    for (let i = 0; i < 14; i++) {
      const s = await launch('omp', dir(`many-${String(i).padStart(2, '0')}`))
      await del(s.id)
    }
    const list = (await api('GET', '/api/agents/folders')).json
    eq(list.length, 12, 'length')
    eq(basename(list[0].path), 'many-13', 'newest first')
    const ts = list.map((f) => f.last_used_at)
    eq(ts, [...ts].sort().reverse(), 'sorted')
  })
  await kase('Removed folder is reported exists:false', async () => {
    rmSync(join(BASE, 'dirs', 'many-13'), { recursive: true })
    const f = (await api('GET', '/api/agents/folders')).json.find((x) => basename(x.path) === 'many-13')
    eq(f.exists, false, 'exists')
  })
  await kase('Forgetting a folder removes it', async () => {
    const p = join(BASE, 'dirs', 'many-13')
    eq((await api('DELETE', `/api/agents/folders?path=${encodeURIComponent(p)}`)).status, 200, 'status')
    ok(!(await api('GET', '/api/agents/folders')).json.some((x) => x.path === p), 'still listed')
  })
  await kase('Install session for an unknown-on-disk harness runs its installer in the agent home', async () => {
    const r = await api('POST', '/api/agents/harnesses/omp/install', { cols: 100, rows: 30 })
    eq(r.status, 200, 'status')
    eq([r.json.kind, r.json.title, r.json.cwd, r.json.model_id], ['install', 'Install omp', H, null], 'view')
    // Stop the real installer right away; only the session wiring is under test here.
    await del(r.json.id)
  })

  // ===== E. Provider resync =====
  section = 'E resync'
  const all3 = () => [read(CFG.omp) ?? '', read(CFG.pi) ?? '', read(CFG.opencode) ?? '']
  await kase('Connect all three harnesses on clean files', async () => {
    for (const id of ['omp', 'pi', 'opencode']) {
      seed(CFG[id], null)
      eq((await connect(id)).status, 200, id)
    }
    seed(CFG.opencodec, null)
  })
  await kase('Rename resyncs all connected configs', async () => {
    await api('PATCH', `/api/models/${Q06.id}`, { display_name: 'Agent Rename One' })
    await poll(() => all3().every((t) => t.includes('agent-rename-one')), 3000, 'all three')
  })
  await kase('Unicode and quotes in names round-trip in YAML and JSON', async () => {
    const name = 'Ağent "Q" ✓ \\ tab'
    await api('PATCH', `/api/models/${Q06.id}`, { display_name: name })
    await poll(() => all3().every((t) => t.includes('a-ent-q')), 3000, 'resync')
    const slug = slugsOf(await models()).find(({ m }) => m.id === Q06.id).slug
    eq(ompProvider(read(CFG.omp)).models.find((m) => m.id === slug).name, name, 'yaml name')
    eq(jsonc(read(CFG.pi)).providers.localllm.models.find((m) => m.id === slug).name, name, 'pi name')
    eq(jsonc(read(CFG.opencode)).provider.localllm.models[slug].name, name, 'opencode name')
    return slug
  })
  await kase('Restoring the name restores the slug', async () => {
    await api('PATCH', `/api/models/${Q06.id}`, { display_name: Q06.display_name })
    await poll(() => all3().every((t) => t.includes('qwen3-0-6b-gguf-q4-k-m') && !t.includes('a-ent-q')), 3000, 'resync')
  })
  await kase('Duplicate display names get -2 slugs everywhere', async () => {
    const other = await modelNamed('Qwen3-0.6B-GGUF IQ1_S')
    await api('PATCH', `/api/models/${other.id}`, { display_name: Q06.display_name })
    try {
      await poll(() => all3().every((t) => t.includes('qwen3-0-6b-gguf-q4-k-m-2')), 3000, 'resync')
      const ids = ompProvider(read(CFG.omp)).models.map((m) => m.id)
      eq(new Set(ids).size, ids.length, 'unique ids')
    } finally {
      await api('PATCH', `/api/models/${other.id}`, { display_name: 'Qwen3-0.6B-GGUF IQ1_S' })
    }
    await poll(() => !read(CFG.omp).includes('q4-k-m-2'), 3000, 'resync back')
  })
  await kase('Context change resyncs contextWindow and maxTokens', async () => {
    await api('PATCH', `/api/models/${Q06.id}`, { load_ctx: 8192 })
    await poll(() => {
      const e = ompProvider(read(CFG.omp)).models.find((m) => m.id === 'qwen3-0-6b-gguf-q4-k-m')
      return e.contextWindow === 8192 && e.maxTokens === 2048
    }, 3000, 'omp')
    const p = jsonc(read(CFG.pi)).providers.localllm.models.find((m) => m.id === 'qwen3-0-6b-gguf-q4-k-m')
    eq([p.contextWindow, p.maxTokens], [8192, 2048], 'pi')
    eq(jsonc(read(CFG.opencode)).provider.localllm.models['qwen3-0-6b-gguf-q4-k-m'].limit, { context: 8192, output: 2048 }, 'opencode')
  })
  await kase('maxTokens caps at 16384 for long contexts', async () => {
    await api('PATCH', `/api/models/${Q06.id}`, { load_ctx: 40960 })
    await poll(() => ompProvider(read(CFG.omp)).models.find((m) => m.id === 'qwen3-0-6b-gguf-q4-k-m').maxTokens === 10240, 3000, '40960/4')
    const llama = await modelNamed('llama3.2:1b Q8_0')
    await api('PATCH', `/api/models/${llama.id}`, { load_ctx: 131072 })
    try {
      await poll(() => ompProvider(read(CFG.omp)).models.find((m) => m.id === 'llama3-2-1b-q8-0').maxTokens === 16384, 3000, 'cap')
    } finally {
      await api('PATCH', `/api/models/${llama.id}`, { load_ctx: llama.load_ctx })
    }
    await api('PATCH', `/api/models/${Q06.id}`, { load_ctx: Q06.load_ctx })
  })
  await kase('Port change rewrites every baseUrl', async () => {
    const p = await freePort()
    eq((await api('PUT', '/api/settings', { openai_server_port: p })).status, 200, 'put')
    await poll(() => all3().every((t) => t.includes(`127.0.0.1:${p}/v1`)), 3000, 'resync')
    const s = (await api('GET', '/api/settings')).json
    eq([s.openai_server_port, s.openai_server_running], [p, true], 'running on new port')
    const models = await (await fetch(`http://127.0.0.1:${p}/v1/models`)).json()
    ok(models.data.some((m) => m.id === 'qwen3-0-6b-gguf-q4-k-m'), 'proxy lists the slug')
    return `port ${p}`
  })
  await kase('Restoring the port rewrites baseUrl back', async () => {
    eq((await api('PUT', '/api/settings', { openai_server_port: port })).status, 200, 'put')
    await poll(() => all3().every((t) => t.includes(`127.0.0.1:${port}/v1`)), 3000, 'resync')
  })
  await kase('Disconnected harness is not resynced', async () => {
    await disconnect('pi')
    const before = read(CFG.pi)
    await api('PATCH', `/api/models/${Q06.id}`, { display_name: 'Agent Rename Two' })
    await poll(() => read(CFG.omp).includes('agent-rename-two'), 3000, 'omp resync')
    await sleep(500)
    eq(read(CFG.pi), before, 'pi touched')
    await api('PATCH', `/api/models/${Q06.id}`, { display_name: Q06.display_name })
    await poll(() => !read(CFG.omp).includes('agent-rename-two'), 3000, 'back')
    await connect('pi')
  })
  await kase('Resync after fixing a broken file clears config_error', async () => {
    seed(CFG.pi, '[1]\n')
    eq((await connect('pi')).status, 422, 'broken')
    ok((await harness('pi')).config_error, 'error shown')
    seed(CFG.pi, '{}\n')
    await api('PATCH', `/api/models/${Q06.id}`, { display_name: 'Agent Fix' })
    await poll(async () => (await harness('pi')).config_error === null, 3000, 'error cleared')
    await api('PATCH', `/api/models/${Q06.id}`, { display_name: Q06.display_name })
  })
  await kase('Failed connect still lists the harness as connected', async () => eq((await harness('pi')).connected, true, 'connected'))
  await kase('Launch re-enables a disabled server', async () => {
    await api('PUT', '/api/settings', { openai_server_enabled: false })
    eq((await api('GET', '/api/settings')).json.openai_server_running, false, 'stopped')
    const s = await launch()
    const st = (await api('GET', '/api/settings')).json
    eq([st.openai_server_enabled, st.openai_server_running], [true, true], 'server')
    await del(s.id)
  })
  await kase('Launch with the port taken fails with port_in_use and no session', async () => {
    const sessionsBefore = (await api('GET', '/api/agents/sessions')).json.length
    const srv = net.createServer().listen(0, '127.0.0.1')
    await new Promise((r) => srv.once('listening', r))
    const busy = srv.address().port
    try {
      const put = await api('PUT', '/api/settings', { openai_server_port: busy })
      eq([put.status, put.json.error], [409, 'port_in_use'], 'put')
      const r = await api('POST', '/api/agents/sessions', { harness: 'omp', model_id: Q06.id, cwd: PROJ })
      eq([r.status, r.json.error], [409, 'port_in_use'], 'launch')
      eq((await api('GET', '/api/agents/sessions')).json.length, sessionsBefore, 'no new session')
    } finally {
      srv.close()
      await api('PUT', '/api/settings', { openai_server_port: port })
    }
    eq((await api('GET', '/api/settings')).json.openai_server_running, true, 'recovered')
    return `busy port ${busy}`
  })
  await kase('Rescan does not change connections', async () => {
    const before = (await api('GET', '/api/agents/harnesses')).json.map((h) => h.connected)
    const after = (await api('POST', '/api/agents/harnesses/rescan')).json.map((h) => h.connected)
    eq(after, before, 'connected flags')
  })

  // ===== H. Context raise =====
  section = 'H context'
  await kase('Launch raises a low GGUF context to the max that fits', async () => {
    await api('PATCH', `/api/models/${Q06.id}`, { load_ctx: 4096 })
    const fit = (await modelNamed(Q06.display_name)).max_ctx_fit
    const s = await launch()
    const after = await modelNamed(Q06.display_name)
    eq(after.load_ctx, fit, 'load_ctx')
    await del(s.id)
    return `4096 → ${fit}`
  })
  await kase('Raised context is what the configs advertise', async () => {
    const m = await modelNamed(Q06.display_name)
    eq(ompProvider(read(CFG.omp)).models.find((x) => x.id === 'qwen3-0-6b-gguf-q4-k-m').contextWindow, m.load_ctx, 'contextWindow')
  })
  await kase('Launch at the fit leaves the context alone', async () => {
    const before = (await modelNamed(Q06.display_name)).load_ctx
    const s = await launch()
    eq((await modelNamed(Q06.display_name)).load_ctx, before, 'load_ctx')
    await del(s.id)
  })
  await kase('Raising unloads a loaded instance', async () => {
    await api('PATCH', `/api/models/${Q06.id}`, { load_ctx: 4096 })
    eq((await api('POST', `/api/models/${Q06.id}/load`)).status, 200, 'load')
    await poll(async () => (await api('GET', '/api/runtime')).json.some((r) => r.model_id === Q06.id && r.state === 'ready'), 60_000, 'ready')
    const s = await launch()
    await poll(async () => !(await api('GET', '/api/runtime')).json.some((r) => r.model_id === Q06.id), 10_000, 'unloaded')
    await del(s.id)
  }, { timeout: 90_000 })
  await kase('MLX models keep their context', async () => {
    const s = await launch('omp', PROJ, { model_id: FAKE_MLX })
    eq((await models()).find((m) => m.id === FAKE_MLX).load_ctx, 4096, 'load_ctx')
    eq(s.model_name, 'E2E MLX Fake', 'model_name')
    await del(s.id)
  })
  await kase('MLX launch uses its slug', async () => {
    const [s, t] = await launchReady('omp', PROJ, { model_id: FAKE_MLX })
    await t.until('FAKE omp ARGS: --model localllm/e2e-mlx-fake')
    t.close()
    await del(s.id)
    await api('PATCH', `/api/models/${Q06.id}`, { load_ctx: Q06.load_ctx })
  })

  // ===== I. Concurrency =====
  section = 'I concurrency'
  await kase('20 concurrent connects leave one valid block', async () => {
    seed(CFG.omp, sibling('  '))
    const rs = await Promise.all(Array.from({ length: 20 }, () => connect('omp')))
    ok(rs.every((r) => r.status === 200), 'statuses')
    eq(count(read(CFG.omp), '# >>> localllm'), 1, 'blocks')
    await checkOmpEntries(read(CFG.omp))
  })
  await kase('Interleaved connect/disconnect ends consistent', async () => {
    await Promise.all(Array.from({ length: 20 }, (_, i) => (i % 2 ? disconnect('pi') : connect('pi'))))
    const connected = (await harness('pi')).connected
    const has = read(CFG.pi).includes('"localllm"')
    jsonc(read(CFG.pi))
    // The setting and the file are written by different requests; the last write wins on each.
    await connect('pi')
    ok(read(CFG.pi).includes('"localllm"') && (await harness('pi')).connected, 'final connect applies')
    return `mid-state connected=${connected} block=${has}`
  })
  await kase('Concurrent renames settle on the final name', async () => {
    await Promise.all(['A1', 'A2', 'A3', 'A4', 'A5'].map((n) => api('PATCH', `/api/models/${Q06.id}`, { display_name: `Race ${n}` })))
    const final = (await modelNamed(Q06.display_name)) ? Q06.display_name : (await models()).find((m) => m.id === Q06.id).display_name
    const slug = slugsOf(await models()).find(({ m }) => m.id === Q06.id).slug
    await poll(() => all3().every((t) => t.includes(slug)), 4000, 'final slug')
    await sleep(800)
    const others = ['race-a1', 'race-a2', 'race-a3', 'race-a4', 'race-a5'].filter((x) => x !== slug)
    ok(all3().every((t) => others.every((o) => !t.includes(o))), 'stale slug left')
    await api('PATCH', `/api/models/${Q06.id}`, { display_name: Q06.display_name })
    await poll(() => all3().every((t) => t.includes('qwen3-0-6b-gguf-q4-k-m')), 3000, 'restore')
    return `final ${final} (${slug})`
  })
  await kase('30 concurrent rescans agree', async () => {
    const rs = await Promise.all(Array.from({ length: 30 }, () => api('POST', '/api/agents/harnesses/rescan')))
    ok(rs.every((r) => r.status === 200 && JSON.stringify(r.json) === JSON.stringify(rs[0].json)), 'results differ')
  })
  await kase('Reads during parallel launches stay consistent', async () => {
    const reads = Array.from({ length: 50 }, () => api('GET', '/api/agents/sessions'))
    const ls = Array.from({ length: 5 }, () => launch())
    const [rs, ss] = await Promise.all([Promise.all(reads), Promise.all(ls)])
    ok(rs.every((r) => r.status === 200 && Array.isArray(r.json)), 'reads')
    for (const s of ss) await del(s.id)
  })
  await kase('Launch during a rename still starts', async () => {
    const [r, s] = await Promise.all([api('PATCH', `/api/models/${Q06.id}`, { display_name: 'Mid Launch' }), launch()])
    eq(r.status, 200, 'rename')
    const t = await attach(s.id)
    await t.until(/FAKE omp ARGS: --model localllm\/(mid-launch|qwen3-0-6b-gguf-q4-k-m)/)
    t.close()
    await del(s.id)
    await api('PATCH', `/api/models/${Q06.id}`, { display_name: Q06.display_name })
  })
  await kase('Twenty sessions at once, then all deleted', async () => {
    const ss = await Promise.all(Array.from({ length: 20 }, () => launch()))
    eq((await api('GET', '/api/agents/sessions')).json.filter((s) => s.status === 'running').length >= 20, true, 'running')
    await Promise.all(ss.map((s) => del(s.id)))
  })
  await kase('No sessions left after cleanup', async () => {
    await deleteAllSessions()
    await sleep(2500)
    eq((await api('GET', '/api/agents/sessions')).json, [], 'sessions')
  })

  // ===== J. Renderer UI =====
  section = 'J ui'
  await kase('Rail has an Agents link that opens the page', async () => {
    await goto('#/home', `!!T.all('a').find(a => T.txt(a) === 'Agents')`)
    await S.ev(`T.all('a').find(a => T.txt(a) === 'Agents').click()`)
    await S.waitFor(`location.hash.startsWith('#/agents') && !!T.all('h1').find(h => T.txt(h) === 'Agents')`, 5000, 'agents page')
  }, { ui: true })
  await kase('Empty state shows the launcher', () => S.waitFor(`T.body().includes('Or start an Arena')`, 5000, 'empty state'), { ui: true })
  await kase('Launcher lists installed harnesses as buttons', async () => {
    eq(await S.ev(`['omp','pi'].map(n => !!T.find(n, 'button'))`), [true, true], 'buttons')
  }, { ui: true })
  await kase('Missing harness shows Not installed with Install', async () => {
    ok(await S.ev(`T.body().includes('opencode · Not installed')`), 'not installed')
    ok(await S.ev(`T.all('button').filter(b => T.txt(b) === 'Install').length >= 1`), 'install button')
  }, { ui: true })
  await kase('Harnesses panel shows paths and config paths', async () => {
    await S.ev(`T.find('Harnesses', 'button').click()`)
    await S.waitFor(`T.all('h2').some(h => T.txt(h) === 'Harnesses')`, 3000, 'panel')
    const body = await S.body()
    await S.ev(`${btnByLabel('Close')}.click()`)
    ok(body.includes(join(B, 'omp')) && body.includes(CFG.omp) && body.includes(CFG.pi), 'paths')
  }, { ui: true })
  await kase('Launch is disabled without a folder', async () => {
    eq(await S.ev(`T.find('Launch', 'button').disabled`), true, 'disabled')
  }, { ui: true })
  await kase('Model picker hides embedding models', async () => {
    const opts = await S.ev(`T.all('option').map(o => o.textContent)`)
    ok(!opts.some((o) => o.includes('E2E Embed Fake')), 'embed listed')
    ok(opts.some((o) => o.includes('E2E MLX Fake')), 'mlx missing')
  }, { ui: true })
  await kase('Library offers Agent… for chat models only', async () => {
    await goto('#/library', `!!T.row('E2E Embed Fake')`)
    eq(await S.ev(`!!T.all('button', T.row('E2E Embed Fake')).find(b => T.txt(b) === 'Agent…')`), false, 'embed')
    eq(await S.ev(`!!T.all('button', T.row(${JSON.stringify(Q06.display_name)})).find(b => T.txt(b) === 'Agent…')`), true, 'chat model')
  }, { ui: true })
  await kase('Agent… opens Agents with the model preselected', async () => {
    await S.ev(`T.all('button', T.row(${JSON.stringify(Q4B.display_name)})).find(b => T.txt(b) === 'Agent…').click()`)
    await S.waitFor(`location.hash.startsWith('#/agents')`, 5000, 'navigated')
    await S.waitFor(`T.all('h2').some(h => T.txt(h) === 'New agent') && T.all('select').some(s => s.value === ${JSON.stringify(Q4B.id)})`, 5000, 'preselected')
    await S.ev(`${btnByLabel('Close')}.click()`)
  }, { ui: true })
  await kase('Recent folder click fills folder, harness and model', async () => {
    await api('POST', '/api/agents/sessions', { harness: 'pi', model_id: Q06.id, cwd: PROJ }).then((r) => del(r.json.id))
    // Wait for the row to reflect the pi launch (folder data refreshes on the agent.session event).
    await S.waitFor(`T.txt(T.all('button').find(b => b.title === ${JSON.stringify(PROJ)})).includes('pi ·')`, 5000, 'recent row')
    await S.ev(`T.all('button').find(b => b.title === ${JSON.stringify(PROJ)}).click()`)
    await S.waitFor(`T.all('span').some(s => s.title === ${JSON.stringify(PROJ)})`, 3000, 'folder shown')
    eq(await S.ev(`document.querySelector('select').value`), Q06.id, 'model')
    eq(await S.ev(`T.find('pi', 'button').getAttribute('aria-pressed')`), 'true', 'harness')
    eq(await S.ev(`T.find('Launch', 'button').disabled`), false, 'launch enabled')
  }, { ui: true })
  let uiSession
  await kase('Launch from the UI opens a terminal tab', async (shot) => {
    await S.ev(`T.find('omp', 'button').click()`)
    await S.ev(`T.find('Launch', 'button').click()`)
    uiSession = await poll(async () => (await api('GET', '/api/agents/sessions')).json[0], 5000, 'session')
    await S.waitFor(xtermHas('FAKE omp ARGS: --model localllm/qwen3-0-6b-gguf-q4-k-m'), 8000, 'terminal')
    ok(await S.ev(`T.all('button').some(b => T.txt(b) === 'omp · proj')`), 'rail row')
    await shot('tab')
  }, { ui: true })
  await kase('Typing in xterm reaches the program', async () => {
    await typeXterm('hello-ui')
    await S.waitFor(xtermHas('ECHO:hello-ui'), 5000, 'echo')
  }, { ui: true })
  await kase('Window resize resizes the PTY', async () => {
    await typeXterm('size')
    await S.waitFor(`/\\d+ \\d+/.test(${XTERM}.split('size').pop())`, 5000, 'size 1')
    const first = await S.ev(`${XTERM}.split('size').pop().match(/(\\d+) (\\d+)/)[0]`)
    await S.send('Emulation.setDeviceMetricsOverride', { width: 1000, height: 700, deviceScaleFactor: 1, mobile: false })
    await sleep(600)
    await typeXterm('size')
    await sleep(500)
    const second = await S.ev(`${XTERM}.split('size').pop().match(/(\\d+) (\\d+)/)?.[0]`)
    await S.send('Emulation.clearDeviceMetricsOverride')
    ok(second && second !== first, `size ${first} → ${second}`)
    return `${first} → ${second}`
  }, { ui: true })
  let uiSession2
  await kase('Second tab and switching between tabs', async () => {
    uiSession2 = await launch('pi')
    await S.waitFor(`!!${btnByLabel('Close pi · proj')}`, 5000, 'second tab')
    await S.ev(`T.all('button').find(b => T.txt(b) === 'pi · proj').click()`)
    await S.waitFor(xtermHas('FAKE pi ARGS'), 5000, 'pi terminal')
    await S.ev(`T.all('button').find(b => T.txt(b) === 'omp · proj').click()`)
    await S.waitFor(xtermHas('ECHO:hello-ui'), 5000, 'omp terminal back')
  }, { ui: true })
  await kase('Leaving and returning replays scrollback', async () => {
    await goto('#/home', `T.body().includes('Mission control')`)
    await goto(`#/agents?session=${uiSession.id}`, xtermHas('ECHO:hello-ui'), 'replayed')
  }, { ui: true })
  await kase('Page reload replays scrollback', async () => {
    await S.send('Page.reload')
    await sleep(1500)
    await S.waitFor('!!window.localllm', 20_000, 'reloaded')
    await goto(`#/agents?session=${uiSession.id}`, xtermHas('ECHO:hello-ui'), 'replayed')
  }, { ui: true })
  await kase('Exited session shows the exit marker', async () => {
    const [s, t] = await launchReady()
    t.send('exit 3\r')
    t.close()
    await goto(`#/agents?session=${s.id}`, xtermHas('[process exited with code 3]'), 'marker')
    globalThis.uiExited = s
  }, { ui: true })
  await kase('Closing an exited tab needs no confirmation', async () => {
    const before = S.dialogs.length
    await S.ev(`${btnByLabel('Close omp · proj')}`) // ensure present
    await S.ev(`T.all('button').filter(b => b.getAttribute('aria-label') === 'Close omp · proj').at(-1).click()`)
    await poll(async () => !(await sessionView(globalThis.uiExited.id)), 3000, 'deleted')
    eq(S.dialogs.length, before, 'dialogs')
  }, { ui: true })
  await kase('Cancelling the stop dialog keeps the session', async () => {
    S.acceptDialogs = false
    const before = S.dialogs.length
    try {
      await goto(`#/agents?session=${uiSession2.id}`, `!!${btnByLabel('Close pi · proj')}`)
      await S.ev(`${btnByLabel('Close pi · proj')}.click()`)
      await poll(() => S.dialogs.length > before, 3000, 'dialog')
      ok(S.dialogs.at(-1).startsWith('Stop pi · proj'), S.dialogs.at(-1))
      await sleep(500)
      eq((await sessionView(uiSession2.id))?.status, 'running', 'still running')
    } finally {
      S.acceptDialogs = true
    }
  }, { ui: true })
  await kase('Confirming the stop dialog stops the session', async () => {
    const before = S.dialogs.length
    await S.ev(`${btnByLabel('Close pi · proj')}.click()`)
    await poll(() => S.dialogs.length > before, 3000, 'dialog')
    await poll(async () => !(await sessionView(uiSession2.id)), 3000, 'deleted')
    sessions.delete(uiSession2.id)
  }, { ui: true })
  await kase('Switch connects and disconnects a harness', async () => {
    seed(CFG.omp, null)
    await disconnect('omp')
    await goto('#/agents', `!!T.find('Harnesses', 'button')`)
    await S.ev(`T.find('Harnesses', 'button').click()`)
    await S.waitFor(`!!document.querySelector('[aria-label="Connect omp to LocalLLM"]')`, 3000, 'harnesses panel')
    await S.waitFor(`document.querySelector('[aria-label="Connect omp to LocalLLM"]').getAttribute('aria-checked') === 'false'`, 3000, 'off')
    await S.ev(`document.querySelector('[aria-label="Connect omp to LocalLLM"]').click()`)
    await poll(() => (read(CFG.omp) ?? '').includes('# >>> localllm'), 3000, 'block written')
    await S.waitFor(`document.querySelector('[aria-label="Connect omp to LocalLLM"]').getAttribute('aria-checked') === 'true'`, 3000, 'on')
    await S.ev(`document.querySelector('[aria-label="Connect omp to LocalLLM"]').click()`)
    await poll(() => !(read(CFG.omp) ?? '').includes('# >>> localllm'), 3000, 'block removed')
  }, { ui: true })
  await kase('Config error shows with a Copy snippet button', async (shot) => {
    seed(CFG.omp, 'providers:\n  localllm:\n    baseUrl: http://mine/v1\n')
    await S.ev(`document.querySelector('[aria-label="Connect omp to LocalLLM"]').click()`)
    await S.waitFor(`T.body().includes('not managed by LocalLLM') && !!T.find('Copy snippet', 'button')`, 5000, 'error row')
    await shot('error')
    seed(CFG.omp, null)
    await connect('omp')
    await S.waitFor(`!T.body().includes('not managed by LocalLLM')`, 5000, 'error cleared')
  }, { ui: true })
  await kase('Rescan button picks up a new harness', async () => {
    fake('opencode')
    await S.ev(`T.find('Rescan', 'button').click()`)
    await S.waitFor(`T.body().includes(${JSON.stringify(join(B, 'opencode'))})`, 5000, 'opencode path')
    rmSync(join(B, 'opencode'))
    await S.ev(`T.find('Rescan', 'button').click()`)
    await S.waitFor(`!T.body().includes(${JSON.stringify(join(B, 'opencode'))})`, 5000, 'gone again')
    await S.ev(`${btnByLabel('Close')}.click()`)
  }, { ui: true })
  await kase('Missing recent folder is dimmed and disabled', async () => {
    await S.ev(`T.all('button').find(b => T.txt(b).startsWith('New agent')).click()`)
    const gone = dir('gone-soon')
    const s = await launch('omp', gone)
    await del(s.id)
    rmSync(gone, { recursive: true })
    await S.waitFor(`T.all('button').find(b => b.title === ${JSON.stringify(gone)})?.disabled === true`, 5000, 'disabled')
    globalThis.gone = gone
  }, { ui: true })
  await kase('× forgets a recent folder', async () => {
    await S.ev(`${btnByLabel(`Forget ${globalThis.gone}`)}.click()`)
    await S.waitFor(`!T.all('button').find(b => b.title === ${JSON.stringify(globalThis.gone)})`, 5000, 'removed')
    await S.ev(`${btnByLabel('Close')}.click()`)
  }, { ui: true })
  await kase('Home Agents tile counts running sessions', async () => {
    await goto('#/home', `T.body().includes('1 running session')`, 'tile count')
  }, { ui: true })
  await kase('Home tile Launch opens the new session', async () => {
    const before = (await api('GET', '/api/agents/sessions')).json.length
    await S.ev(`T.all('button', T.card('running session', 'Launch')).find(b => T.txt(b) === 'Launch').click()`)
    await S.waitFor(`location.hash.startsWith('#/agents') && T.all('.xterm-rows').length > 0`, 8000, 'navigated')
    eq((await api('GET', '/api/agents/sessions')).json.length, before + 1, 'sessions')
    await S.waitFor(`T.all('.xterm-rows').length > 0`, 5000, 'terminal')
  }, { ui: true })
  await kase('Home event log shows agent sessions', async () => {
    await goto('#/home', `T.body().includes('agent running')`, 'log line')
  }, { ui: true })
  await kase('⌘K lists Agents and folder launches', async () => {
    await S.ev(`window.dispatchEvent(new KeyboardEvent('keydown', { key: 'k', metaKey: true, bubbles: true }))`)
    await S.waitFor(`!!document.querySelector('input[placeholder^="Jump to"]')`, 3000, 'palette')
    await S.ev(`T.type('input[placeholder^="Jump to"]', 'proj')`)
    await S.waitFor(`T.all('button').some(b => T.txt(b).startsWith('Launch omp in proj') || T.txt(b).startsWith('Launch pi in proj'))`, 3000, 'launch item')
  }, { ui: true })
  await kase('⌘K folder launch starts and opens the session', async () => {
    const before = (await api('GET', '/api/agents/sessions')).json.length
    await S.ev(`T.all('button').find(b => /^Launch (omp|pi) in proj/.test(T.txt(b))).click()`)
    await S.waitFor(`location.hash.startsWith('#/agents') && !document.querySelector('input[placeholder^="Jump to"]')`, 8000, 'navigated, palette closed')
    eq((await api('GET', '/api/agents/sessions')).json.length, before + 1, 'sessions')
  }, { ui: true })
  await kase('⌘K Agents page entry navigates', async () => {
    await goto('#/home', `T.body().includes('Mission control')`)
    await S.ev(`window.dispatchEvent(new KeyboardEvent('keydown', { key: 'k', metaKey: true, bubbles: true }))`)
    await S.ev(`T.type('input[placeholder^="Jump to"]', 'agents')`)
    await S.waitFor(`!!T.all('button').find(b => T.txt(b) === 'Agents')`, 3000, 'page item')
    await S.ev(`T.all('button').find(b => T.txt(b) === 'Agents').click()`)
    await S.waitFor(`location.hash.startsWith('#/agents')`, 3000, 'navigated')
  }, { ui: true })
  await kase('Settings warns which agents use the server', async () => {
    await goto('#/settings', `T.body().includes('Used by connected agents:')`, 'note')
    const line = await S.ev(`T.all('div').map(T.txt).find(t => t.startsWith('Used by connected agents:'))`)
    ok(line.includes('omp'), line)
    return line
  }, { ui: true })
  await kase('Session rail lists many sessions', async (shot) => {
    const extra = await Promise.all(Array.from({ length: 6 }, () => launch()))
    await goto('#/agents', `T.all('button').filter(b => (b.getAttribute('aria-label') ?? '').startsWith('Close ')).length >= 8`, 'tabs')
    await shot('many-tabs')
    for (const s of extra) await del(s.id)
  }, { ui: true })
  await kase('UI reflects sessions deleted elsewhere', async () => {
    await deleteAllSessions()
    await S.waitFor(`T.body().includes('Or start an Arena')`, 5000, 'empty state')
  }, { ui: true })

  // ===== K. Real harnesses =====
  section = 'K live'
  const ZQ = 'Reply with the word ZEBRA and the word QUILT joined by a hyphen, in uppercase, and nothing else.'
  // The final answer on a row of its own; the model's visible thinking also quotes "ZEBRA-QUILT" mid-sentence.
  const answerRow = `T.all('.xterm-rows > div').some(r => T.txt(r).replace(/^[\\s│┃|>●⏺•─]+/, '').trim() === 'ZEBRA-QUILT')`
  const slug4b = 'qwen3-4b-gguf-q4-k-m'
  const realEnv = { ...process.env, HOME: H, ZDOTDIR: H, XDG_CONFIG_HOME: join(H, '.config'), PATH: AGENT_PATH, NPM_CONFIG_PREFIX: NPM_PREFIX, npm_config_prefix: NPM_PREFIX }
  const run = (cmd, args, timeout) =>
    new Promise((res) => {
      const p = spawn(cmd, args, { cwd: PROJ, env: realEnv, stdio: ['ignore', 'pipe', 'pipe'] })
      let out = ''
      p.stdout.on('data', (d) => (out += d))
      p.stderr.on('data', (d) => (out += d))
      const timer = setTimeout(() => p.kill('SIGKILL'), timeout)
      p.on('error', (e) => {
        clearTimeout(timer)
        res({ code: -1, out: `spawn failed: ${e.message}` })
      })
      p.on('exit', (code) => {
        clearTimeout(timer)
        res({ code, out })
      })
    })
  const live = { live: true, timeout: 420_000 }
  await kase('Real omp is detected after swapping in the binary', async () => {
    ok(existsSync(REAL_OMP), `${REAL_OMP} missing`)
    renameSync(join(B, 'omp'), join(B, 'omp.fake'))
    symlinkSync(REAL_OMP, join(B, 'omp'))
    mkdirSync(join(H, '.omp/agent'), { recursive: true })
    // An existing omp user has finished omp's own first-run setup.
    writeFileSync(join(H, '.omp/agent/config.yml'), 'setupVersion: 3\n')
    const h = (await api('POST', '/api/agents/harnesses/rescan')).json[0]
    eq([h.installed, h.path], [true, join(B, 'omp')], 'omp')
    await connect('omp')
  }, live)
  await kase('Real omp print mode answers through the local model', async () => {
    const r = await run(join(B, 'omp'), ['-p', ZQ, '--model', `localllm/${slug4b}`, '--no-session', '--no-tools', '--no-lsp'], 300_000)
    ok(/ZEBRA-QUILT/.test(r.out), `omp output: ${r.out.slice(-400)}`)
    return r.out.trim().split('\n').at(-1)
  }, live)
  let ompLive
  await kase('Real omp TUI answers a typed prompt in the app terminal', async (shot) => {
    ompLive = await launch('omp', PROJ, { model_id: Q4B.id })
    await goto(`#/agents?session=${ompLive.id}`, `T.all('.xterm-rows').length > 0`)
    await S.waitFor(`${XTERM}.includes('${slug4b}') || ${XTERM}.includes('Qwen3-4B')`, 30_000, 'omp TUI with the model')
    await shot('ready')
    await typeXterm(ZQ)
    await S.waitFor(answerRow, 300_000, 'final answer row in the terminal')
    await shot('answered')
  }, live)
  await kase('Real omp scrollback survives navigation', async () => {
    await goto('#/home', `T.body().includes('Mission control')`)
    await goto(`#/agents?session=${ompLive.id}`, `${XTERM}.includes('ZEBRA-QUILT')`, 'replay')
  }, live)
  await kase('Real omp stops cleanly from the API', async () => {
    const t = await attach(ompLive.id)
    await del(ompLive.id)
    await poll(() => t.exits.length, 6000, 'exit frame')
    t.close()
    return `exit ${t.exits[0]}`
  }, live)
  let piPath = join(H, '.npm-global', 'bin', 'pi')
  await kase('pi installs through an install session (npm, isolated prefix)', async (shot) => {
    const globalPi = join(NODE_DIR, 'pi')
    const globalPkg = join(dirname(NODE_DIR), 'lib/node_modules/@earendil-works/pi-coding-agent/package.json')
    // The user may have pi installed globally; the isolated install must leave it untouched.
    const globalBefore = existsSync(globalPkg) ? statSync(globalPkg).mtimeMs : null
    renameSync(join(B, 'pi'), join(B, 'pi.fake'))
    const h0 = (await api('POST', '/api/agents/harnesses/rescan')).json[1]
    ok(h0.path !== join(B, 'pi.fake') && h0.path !== piPath, `pi before install: ${h0.path}`)
    const r = await api('POST', '/api/agents/harnesses/pi/install', { cols: 120, rows: 32 })
    eq(r.status, 200, 'install')
    const t = await attach(r.json.id)
    try {
      await goto(`#/agents?session=${r.json.id}`, `T.all('.xterm-rows').length > 0`)
      await poll(() => t.exits.length, 300_000, 'installer exit', 500)
      await shot('installed')
      eq(t.exits, [0], `installer exit: ${strip(t.text).slice(-400)}`)
      const h = await poll(async () => {
        const h = await harness('pi')
        return h.installed && h
      }, 10_000, 'redetect')
      eq(h.path, piPath, 'path')
    } finally {
      t.close()
      await del(r.json.id)
      // Never leave a stray global install behind, nor touch an existing one.
      if (globalBefore === null && existsSync(globalPi)) {
        execFileSync(join(NODE_DIR, 'npm'), ['uninstall', '-g', '@earendil-works/pi-coding-agent'], { env: { ...process.env, npm_config_prefix: dirname(NODE_DIR) } })
        throw new Error('the installer wrote to the global npm prefix (reverted)')
      }
      if (globalBefore !== null) eq(statSync(globalPkg).mtimeMs, globalBefore, 'global pi untouched')
    }
  }, live)
  await kase('Real pi print mode answers through the local model', async () => {
    await connect('pi')
    const r = await run(piPath, ['-p', '--model', `localllm/${slug4b}`, '--no-session', ZQ], 300_000)
    ok(/ZEBRA-QUILT/.test(r.out), `pi output: ${r.out.slice(-400)}`)
    return r.out.trim().split('\n').at(-1)
  }, live)
  await kase('Real pi TUI answers a typed prompt', async (shot) => {
    const s = await launch('pi', PROJ, { model_id: Q4B.id })
    await goto(`#/agents?session=${s.id}`, `T.all('.xterm-rows').length > 0`)
    await S.waitFor(`${XTERM}.length > 200`, 30_000, 'pi TUI')
    await sleep(2000)
    await shot('ready')
    await typeXterm(ZQ)
    await S.waitFor(answerRow, 300_000, 'final answer row in the terminal')
    await shot('answered')
    await del(s.id)
  }, live)
  const ocPath = join(H, '.opencode', 'bin', 'opencode')
  await kase('opencode installs through an install session (official script)', async (shot) => {
    const r = await api('POST', '/api/agents/harnesses/opencode/install', { cols: 120, rows: 32 })
    eq(r.status, 200, 'install')
    const t = await attach(r.json.id)
    await goto(`#/agents?session=${r.json.id}`, `T.all('.xterm-rows').length > 0`)
    await poll(() => t.exits.length, 300_000, 'installer exit', 500)
    await shot('installed')
    eq(t.exits, [0], `installer exit: ${strip(t.text).slice(-400)}`)
    const h = await poll(async () => {
      const h = await harness('opencode')
      return h.installed && h
    }, 10_000, 'redetect')
    eq(h.path, ocPath, 'path')
    t.close()
    await del(r.json.id)
  }, live)
  await kase('Real opencode TUI starts on the local model and answers', async (shot) => {
    const s = await launch('opencode', PROJ, { model_id: Q4B.id })
    await goto(`#/agents?session=${s.id}`, `T.all('.xterm-rows').length > 0`)
    await S.waitFor(`${XTERM}.includes(${JSON.stringify(Q4B.display_name)})`, 30_000, 'opencode TUI showing the local model')
    await shot('tui')
    await typeXterm(ZQ)
    await S.waitFor(answerRow, 300_000, 'final answer row in the terminal')
    await shot('answered')
    await del(s.id)
  }, live)
  await kase('Real opencode run answers through the local model', async () => {
    const r = await run(ocPath, ['run', '-m', `localllm/${slug4b}`, ZQ], 360_000)
    ok(/ZEBRA-QUILT/.test(r.out), `opencode output: ${strip(r.out).slice(-400)}`)
    return strip(r.out).trim().split('\n').at(-1)
  }, live)
  await kase('No harness processes outlive their sessions', async () => {
    await deleteAllSessions()
    await sleep(3000)
    // Match by command line or by working directory: harness daemons such as omp's
    // `__omp_worker_daemon` run from inside the agent home without naming it on their command line.
    const cwdPids = new Set()
    let pid = null
    // lsof exits non-zero when some processes are unreadable; its output is still complete for ours.
    for (const l of spawnSync('lsof', ['-d', 'cwd', '-Fpn']).stdout.toString().split('\n')) {
      if (l.startsWith('p')) pid = l.slice(1)
      else if (l.startsWith('n') && l.slice(1).startsWith(BASE)) cwdPids.add(pid)
    }
    const ps = execFileSync('ps', ['-axo', 'pid=,ppid=,command=']).toString().split('\n')
    const ours = ps.filter((l) => (l.includes(BASE) || cwdPids.has(l.trim().split(/\s+/)[0])) && !l.includes('agents-live-cases'))
    // Both harnesses start a detached background daemon (opencode `serve --service`, omp
    // `__omp_worker_daemon`), reparented to launchd and outside the session's process group by
    // design; they belong to the harness, not to a session.
    const daemons = ours.filter((l) => /opencode serve --service|__omp_worker_daemon/.test(l))
    const left = ours.filter((l) => !daemons.includes(l))
    for (const l of daemons) process.kill(Number(l.trim().split(/\s+/)[0]))
    eq(left, [], 'processes')
    return daemons.length ? `detached harness daemons stopped by the suite: ${daemons.map((l) => l.trim().split(/\s+/).slice(2).join(' ')).join('; ')}` : 'none'
  }, live)
}

let restore = async () => {}
let exitCode = 0
try {
  await main()
} catch (e) {
  console.error('suite aborted:', e)
  exitCode = 2
} finally {
  eventsAbort.abort()
  await restore().catch((e) => console.error('restore failed:', e))
  S.close()
  await app.quit()
  try {
    sql(`DELETE FROM models WHERE id IN ('${FAKE_EMBED}', '${FAKE_MLX}')`)
    sql(`DELETE FROM agent_folders WHERE path LIKE '${BASE}/%'`)
  } catch (e) {
    console.error('fixture cleanup failed:', e.message)
  }
  const leftover = app.profileProcesses()
  const fails = writeReport()
  const pass = rows.filter((r) => r.status === 'PASS').length
  console.log(`\n${pass}/${rows.length} passed, ${fails} failed; report: ${join(OUT, 'REPORT.md')}; leftover processes: ${leftover.length}`)
  if (fails || leftover.length) exitCode = exitCode || 1
}
process.exit(exitCode)
