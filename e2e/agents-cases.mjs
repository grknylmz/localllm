#!/usr/bin/env node
// Live suite for the agent launcher: harness detection, provider config writes, PTY sessions and the
// terminal WebSocket, against the real Electron app and daemon. Fake `omp` / `pi` binaries echo their
// arguments, and the harness configs live in a temporary agent home.
//
//   node e2e/agents-cases.mjs [--profile <dir>] [--out <dir>] [--only 1,3,5-7]
import { execFileSync } from 'node:child_process'
import { appendFileSync, chmodSync, existsSync, mkdirSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { App, Session, sleep } from './harness.mjs'

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..')
const arg = (name, dflt) => {
  const i = process.argv.indexOf(name)
  return i > 0 ? process.argv[i + 1] : dflt
}
const OUT = resolve(arg('--out', join(ROOT, 'e2e-results', 'agents')))
const PROFILE = resolve(arg('--profile', join(ROOT, 'e2e-results', 'profile')))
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

const Q06 = 'Qwen3-0.6B-GGUF Q4_K_M'
const SLUG = 'qwen3-0-6b-gguf-q4-k-m'

/** Fresh folder under the temp dir; returns its canonical path (what the daemon reports). */
function freshDir(name) {
  const dir = join(tmpdir(), name)
  rmSync(dir, { recursive: true, force: true })
  mkdirSync(dir, { recursive: true })
  return realpathSync(dir)
}

// Agent home with quiet shell startup files, and a bin dir with fake harnesses.
const HOME = freshDir('ll-agents-home')
writeFileSync(join(HOME, '.zshrc'), '')
writeFileSync(join(HOME, '.zprofile'), '')
const BIN = freshDir('ll-agents-bin')
for (const name of ['omp', 'pi']) {
  const p = join(BIN, name)
  // Enables bracketed paste like pi and omp, echoes each line as GOT:<line> (paste markers
  // stripped), and prints for 5 s on a line containing "work".
  writeFileSync(
    p,
    String.raw`#!/bin/sh
echo "FAKE $(basename "$0") ARGS: $*"
printf '\033[?2004h'
while IFS= read -r line; do
  case "$line" in
    *work*) i=0; while [ $i -lt 50 ]; do echo "working-xxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxx"; sleep 0.1; i=$((i+1)); done; echo done ;;
    *) echo "GOT:$(printf '%s' "$line" | tr -d '\033' | sed 's/\[20[01]~//g')" ;;
  esac
done
`
  )
  chmodSync(p, 0o755)
}
const PROJECT = freshDir('ll-agents-project')
const REPO = freshDir('ll-agents-repo')
const git = (cwd, ...args) => execFileSync('git', args, { cwd, encoding: 'utf8' })
const OMP_CFG = join(HOME, '.omp/agent/models.yml')
const PI_CFG = join(HOME, '.pi/agent/models.json')

const app = new App({
  appDir: join(ROOT, 'app'),
  profile: PROFILE,
  env: { LOCALLLM_AGENT_HOME: HOME, LOCALLLM_AGENT_PATH: `${BIN}:/usr/bin:/bin` }
})
const S = new Session()
const rows = []

const api = (method, path, body) => S.api(method, path, body)
const M = async (name) => (await api('GET', '/api/models')).json.find((m) => m.display_name === name)
const read = (p) => (existsSync(p) ? readFileSync(p, 'utf8') : null)
function expect(cond, msg) {
  if (!cond) throw new Error(msg)
}
async function poll(fn, timeout, label) {
  const t0 = Date.now()
  let last
  while (Date.now() - t0 < timeout) {
    last = await fn()
    if (last) return last
    await sleep(200)
  }
  throw new Error(`timeout waiting for ${label}`)
}

/** Collects a session's terminal output over the attach WebSocket until `needle` shows up. */
function attachUntil(id, needle, { send, timeout = 5000 } = {}) {
  const url = `${S.info.baseUrl.replace(/^http/, 'ws')}/api/agents/sessions/${id}/attach?token=${encodeURIComponent(S.info.token)}`
  return new Promise((resolve, reject) => {
    const ws = new WebSocket(url)
    ws.binaryType = 'arraybuffer'
    let text = ''
    const timer = setTimeout(() => {
      ws.close()
      reject(new Error(`no ${JSON.stringify(needle)} in output: ${JSON.stringify(text.slice(-300))}`))
    }, timeout)
    ws.onopen = () => send && ws.send(JSON.stringify(send))
    ws.onerror = () => {
      clearTimeout(timer)
      reject(new Error('websocket error'))
    }
    ws.onmessage = (e) => {
      if (typeof e.data === 'string') return
      text += Buffer.from(e.data).toString('utf8')
      if (text.includes(needle)) {
        clearTimeout(timer)
        ws.close()
        resolve(text)
      }
    }
  })
}

async function kase(n, name, fn, { timeout = 60_000 } = {}) {
  if (ONLY && !ONLY.has(n)) return
  const slug = `${String(n).padStart(2, '0')}-${name.toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-|-+$/g, '').slice(0, 60)}`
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
  await sleep(300)
  await S.shot(join(SCREENS, `${slug}.png`)).catch(() => {})
  const rec = { n, name, status, notes: String(notes).replace(/\s+/g, ' ').slice(0, 600), shot: `screens/${slug}.png`, secs: ((Date.now() - t0) / 1000).toFixed(1) }
  rows.push(rec)
  console.log(`${status} #${n} ${name} (${rec.secs}s) ${rec.notes}`)
}

function writeReport() {
  const count = (s) => rows.filter((r) => r.status === s).length
  const md = [
    `# LocalLLM agent launcher live run — ${new Date().toISOString()}`,
    '',
    'Driver: daemon HTTP API, the terminal WebSocket and Chrome DevTools Protocol against the real Electron app (`electron-vite dev`) with an isolated profile, a temporary agent home and fake `omp` / `pi` binaries.',
    `Result: **${count('PASS')} passed, ${count('FAIL')} failed** of ${rows.length}.`,
    '',
    '| # | Case | Result | Evidence | Screenshot |',
    '|---|---|---|---|---|',
    ...rows.map((r) => `| ${r.n} | ${r.name} | ${r.status} | ${r.notes.replace(/\|/g, '/')} | [png](${r.shot}) |`)
  ].join('\n')
  mkdirSync(OUT, { recursive: true })
  writeFileSync(join(OUT, 'REPORT.md'), md + '\n')
  return count('FAIL')
}

let restore = async () => {}

async function main() {
  console.log(`profile: ${PROFILE}\nout: ${OUT}\nagent home: ${HOME}`)
  await app.launch()
  await S.connect()
  await S.send('Page.bringToFront')
  const model = await M(Q06)
  if (!model) throw new Error(`model not installed in the profile: ${Q06}`)
  const prevSettings = (await api('GET', '/api/settings')).json
  restore = async () => {
    await api('PATCH', `/api/models/${model.id}`, { display_name: Q06, load_ctx: model.load_ctx })
    await api('PUT', '/api/settings', { openai_server_enabled: prevSettings.openai_server_enabled })
    for (const s of (await api('GET', '/api/agents/sessions')).json) await api('DELETE', `/api/agents/sessions/${s.id}`)
    for (const id of ['omp', 'pi', 'opencode']) await api('POST', `/api/agents/harnesses/${id}/disconnect`)
  }
  const sessions = []

  await kase(1, 'Detection finds the fake harnesses', async () => {
    const r = await api('GET', '/api/agents/harnesses')
    expect(r.status === 200, `status ${r.status}`)
    const ids = r.json.map((h) => h.id)
    expect(JSON.stringify(ids) === JSON.stringify(['omp', 'pi', 'opencode']), `ids ${ids}`)
    const by = Object.fromEntries(r.json.map((h) => [h.id, h]))
    expect(by.omp.installed && by.omp.path === join(BIN, 'omp'), `omp ${JSON.stringify(by.omp)}`)
    expect(by.pi.installed && by.pi.path === join(BIN, 'pi'), `pi ${JSON.stringify(by.pi)}`)
    expect(!by.opencode.installed, `opencode ${JSON.stringify(by.opencode)}`)
    return `omp=${by.omp.path} pi=${by.pi.path} opencode installed=${by.opencode.installed}`
  })

  let ompId = null
  await kase(2, 'omp launch writes config and shows the TUI', async (shot) => {
    const r = await api('POST', '/api/agents/sessions', { harness: 'omp', model_id: model.id, cwd: PROJECT, cols: 120, rows: 32 })
    expect(r.status === 200, `launch ${r.status} ${JSON.stringify(r.json)}`)
    ompId = r.json.id
    sessions.push(ompId)
    const settings = (await api('GET', '/api/settings')).json
    expect(settings.openai_server_running, 'openai server not running')
    const yml = read(OMP_CFG) ?? ''
    expect(yml.includes('# >>> localllm') && yml.includes(SLUG), `models.yml: ${yml.slice(0, 300)}`)
    const after = await M(Q06)
    expect(after.load_ctx >= model.load_ctx, `load_ctx ${after.load_ctx} < ${model.load_ctx}`)
    await S.ev(`location.hash = ${JSON.stringify(`#/agents?session=${ompId}`)}`)
    const needle = `FAKE omp ARGS: --model localllm/${SLUG}`
    await S.waitFor(`T.all('.xterm-rows').some(e => T.txt(e).includes(${JSON.stringify(needle)}))`, 5000, 'omp output in terminal')
    await shot('terminal')
    return `session ${ompId.slice(0, 8)}; load_ctx ${model.load_ctx}→${after.load_ctx}; port ${settings.openai_server_port}`
  })

  await kase(3, 'Typing reaches the session over the WebSocket', async () => {
    expect(ompId, 'no omp session')
    await attachUntil(ompId, 'ping-123', { send: { t: 'in', d: 'ping-123\r' } })
    return 'echoed ping-123'
  })

  await kase(4, 'pi launch writes models.json', async () => {
    const r = await api('POST', '/api/agents/sessions', { harness: 'pi', model_id: model.id, cwd: PROJECT, cols: 120, rows: 32 })
    expect(r.status === 200, `launch ${r.status} ${JSON.stringify(r.json)}`)
    sessions.push(r.json.id)
    const port = (await api('GET', '/api/settings')).json.openai_server_port
    const cfg = JSON.parse(read(PI_CFG) ?? 'null')
    expect(cfg?.providers?.localllm?.baseUrl === `http://127.0.0.1:${port}/v1`, `baseUrl ${cfg?.providers?.localllm?.baseUrl}`)
    expect(cfg.providers.localllm.models.some((m) => m.id === SLUG), 'slug missing from models')
    await attachUntil(r.json.id, `FAKE pi ARGS: --model localllm/${SLUG}`)
    const folder = (await api('GET', '/api/agents/folders')).json.find((f) => f.path === PROJECT)
    expect(folder?.harness === 'pi', `folder ${JSON.stringify(folder)}`)
    return `baseUrl ${cfg.providers.localllm.baseUrl}; folder harness ${folder.harness}`
  })

  await kase(5, 'Renaming a model resyncs both configs', async () => {
    const r = await api('PATCH', `/api/models/${model.id}`, { display_name: 'Agent Test Model' })
    expect(r.status === 200, `rename ${r.status}`)
    try {
      await poll(() => (read(OMP_CFG) ?? '').includes('agent-test-model') && (read(PI_CFG) ?? '').includes('agent-test-model'), 3000, 'configs to resync')
    } finally {
      await api('PATCH', `/api/models/${model.id}`, { display_name: Q06 })
    }
    return 'models.yml and models.json list agent-test-model'
  })

  await kase(6, 'Deleting sessions keeps the recent folder', async () => {
    for (const id of sessions) {
      const r = await api('DELETE', `/api/agents/sessions/${id}`)
      expect(r.status === 200, `delete ${id}: ${r.status}`)
    }
    const list = (await api('GET', '/api/agents/sessions')).json
    expect(list.length === 0, `sessions left: ${list.length}`)
    const folders = (await api('GET', '/api/agents/folders')).json
    expect(folders.some((f) => f.path === PROJECT), 'project folder missing')
    return `${sessions.length} sessions deleted; folders: ${folders.length}`
  })

  await kase(7, 'Disconnect removes the omp block', async () => {
    const r = await api('POST', '/api/agents/harnesses/omp/disconnect')
    expect(r.status === 200 && r.json.connected === false, `disconnect ${r.status} ${JSON.stringify(r.json)}`)
    const yml = read(OMP_CFG) ?? ''
    expect(!yml.includes('# >>> localllm') && !yml.includes('localllm:'), `models.yml still has the block: ${yml}`)
    return `models.yml now ${JSON.stringify(yml)}`
  })

  let promptId = null
  await kase(8, 'Starting prompt is typed in', async () => {
    const r = await api('POST', '/api/agents/sessions', { harness: 'omp', model_id: model.id, cwd: PROJECT, prompt: 'hello-prompt', cols: 120, rows: 32 })
    expect(r.status === 200, `launch ${r.status} ${JSON.stringify(r.json)}`)
    promptId = r.json.id
    await attachUntil(promptId, 'GOT:hello-prompt', { timeout: 20000 })
    return `session ${promptId.slice(0, 8)} got the prompt`
  })

  const activityOf = async (id) => (await api('GET', '/api/agents/sessions')).json.find((s) => s.id === id)?.activity
  await kase(9, 'Attention after work', async () => {
    expect(promptId, 'no session from case 8')
    const r = await api('POST', `/api/agents/sessions/${promptId}/input`, { text: 'work' })
    expect(r.status === 200, `input ${r.status} ${JSON.stringify(r.json)}`)
    await poll(async () => (await activityOf(promptId)) === 'working', 4000, 'working')
    await poll(async () => (await activityOf(promptId)) === 'attention', 12000, 'attention')
    const seen = await api('POST', `/api/agents/sessions/${promptId}/seen`)
    expect(seen.status === 200, `seen ${seen.status}`)
    await poll(async () => (await activityOf(promptId)) === 'idle', 3000, 'idle')
    return 'working → attention → idle'
  })

  await kase(10, 'Changes panel data', async () => {
    git(REPO, 'init', '-q')
    writeFileSync(join(REPO, 'a.txt'), 'one\n')
    git(REPO, 'add', '.')
    git(REPO, '-c', 'user.name=t', '-c', 'user.email=t@t', '-c', 'commit.gpgsign=false', 'commit', '-qm', 'init')
    const r = await api('POST', '/api/agents/sessions', { harness: 'pi', model_id: model.id, cwd: REPO, cols: 120, rows: 32 })
    expect(r.status === 200 && r.json.base_sha, `launch ${r.status} ${JSON.stringify(r.json)}`)
    writeFileSync(join(REPO, 'b.txt'), 'x\n')
    appendFileSync(join(REPO, 'a.txt'), 'two\n')
    const c = await api('GET', `/api/agents/sessions/${r.json.id}/changes`)
    expect(c.status === 200 && c.json.git, `changes ${c.status} ${JSON.stringify(c.json)}`)
    const by = Object.fromEntries(c.json.files.map((f) => [f.path, f]))
    expect(by['a.txt']?.status === 'M' && by['a.txt'].added === 1, `a.txt ${JSON.stringify(by['a.txt'])}`)
    expect(by['b.txt']?.status === '?' && by['b.txt'].added === 1, `b.txt ${JSON.stringify(by['b.txt'])}`)
    const d = await api('GET', `/api/agents/sessions/${r.json.id}/diff?path=b.txt`)
    expect(d.status === 200 && d.json.diff.includes('+x'), `diff ${d.status} ${JSON.stringify(d.json)}`)
    return `${c.json.files.length} files, +${c.json.added} −${c.json.removed}, base ${c.json.base}`
  })

  const lanes = (...harnesses) => harnesses.map((harness) => ({ harness, model_id: model.id }))
  const arenaBranches = () => git(REPO, 'branch', '--list', 'localllm/*').trim()
  await kase(11, 'Arena keep', async () => {
    git(REPO, 'checkout', '--', '.')
    git(REPO, 'clean', '-fdq')
    const r = await api('POST', '/api/agents/arenas', { cwd: REPO, prompt: 'hello-arena', lanes: lanes('omp', 'pi') })
    expect(r.status === 200, `create ${r.status} ${JSON.stringify(r.json)}`)
    const arena = r.json
    const ids = arena.lanes.map((l) => l.session_id)
    expect(ids.length === 2 && ids.every(Boolean), `lanes ${JSON.stringify(arena.lanes)}`)
    const live = (await api('GET', '/api/agents/sessions')).json.filter((s) => s.arena_id === arena.id)
    expect(live.length === 2, `arena sessions ${live.length}`)
    await Promise.all(ids.map((id) => attachUntil(id, 'GOT:hello-arena', { timeout: 20000 })))
    writeFileSync(join(arena.lanes[1].worktree, 'c.txt'), 'c\n')
    const stats = (await api('GET', '/api/agents/arenas')).json.find((a) => a.id === arena.id)?.lanes[1].stats
    expect(stats?.files === 1, `lane 2 stats ${JSON.stringify(stats)}`)
    const k = await api('POST', `/api/agents/arenas/${arena.id}/keep`, { lane: 2 })
    expect(k.status === 200, `keep ${k.status} ${JSON.stringify(k.json)}`)
    const status = git(REPO, 'status', '--porcelain')
    expect(status.includes('A  c.txt'), `status ${JSON.stringify(status)}`)
    expect(arena.lanes.every((l) => !existsSync(l.worktree)), 'worktrees left')
    expect(arenaBranches() === '', `branches ${arenaBranches()}`)
    const left = (await api('GET', '/api/agents/sessions')).json.filter((s) => s.arena_id === arena.id)
    expect(left.length === 0, `arena sessions left: ${left.length}`)
    return `kept lane 2: ${status.trim()}`
  })

  await kase(12, 'Arena validation and discard', async () => {
    const bad = await api('POST', '/api/agents/arenas', { cwd: REPO, prompt: 'p', lanes: lanes('opencode', 'omp') })
    expect(bad.status === 400 && bad.json.error === 'harness_not_pinnable', `opencode ${bad.status} ${JSON.stringify(bad.json)}`)
    const norepo = await api('POST', '/api/agents/arenas', { cwd: PROJECT, prompt: 'p', lanes: lanes('omp', 'pi') })
    expect(norepo.status === 400 && norepo.json.error === 'not_git_repo', `no repo ${norepo.status} ${JSON.stringify(norepo.json)}`)
    const r = await api('POST', '/api/agents/arenas', { cwd: REPO, prompt: 'p', lanes: lanes('omp', 'omp') })
    expect(r.status === 200, `create ${r.status} ${JSON.stringify(r.json)}`)
    const d = await api('DELETE', `/api/agents/arenas/${r.json.id}`)
    expect(d.status === 200, `delete ${d.status}`)
    expect(r.json.lanes.every((l) => !existsSync(l.worktree)), 'worktrees left')
    expect(arenaBranches() === '', `branches ${arenaBranches()}`)
    const arenas = (await api('GET', '/api/agents/arenas')).json
    expect(!arenas.some((a) => a.id === r.json.id), 'arena still listed')
    return 'opencode rejected, non-repo rejected, discard cleaned up'
  })

  await kase(13, 'Fit verdict for one model', async () => {
    const r = await api('POST', '/api/agents/fit', { model_ids: [model.id, model.id] })
    expect(r.status === 200 && r.json.verdict === 'ok', `fit ${r.status} ${JSON.stringify(r.json)}`)
    return r.json.message
  })

  await kase(14, 'Mission Control UI', async (shot) => {
    await S.ev(`location.hash = '#/agents'`)
    await S.waitFor(`T.body().includes('omp · ll-agents-project') && !!document.querySelector('.xterm-rows')`, 8000, 'rail and terminal')
    await S.ev(`T.all('button').find(b => T.txt(b) === '2').click()`)
    await S.waitFor(`document.querySelectorAll('.xterm').length === 2`, 5000, 'two panes')
    await shot('mission-control')
    return 'rail + 2 panes'
  })
}

let exitCode = 0
try {
  await main()
} catch (e) {
  console.error('suite aborted:', e)
  exitCode = 2
} finally {
  await restore().catch((e) => console.error('restore failed:', e))
  S.close()
  await app.quit()
  const leftover = app.profileProcesses()
  const fails = writeReport()
  const pass = rows.filter((r) => r.status === 'PASS').length
  console.log(`\n${pass}/${rows.length} passed, ${fails} failed; report: ${join(OUT, 'REPORT.md')}; leftover processes: ${leftover.length}`)
  if (fails || leftover.length) exitCode = exitCode || 1
}
process.exit(exitCode)
