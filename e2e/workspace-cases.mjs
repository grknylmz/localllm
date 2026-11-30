#!/usr/bin/env node
// Live suite for the workspace agent (list/read/search/write/edit files, run_command) against the real
// Electron app, daemon and llama-server. API cases stream `/api/chats/{id}/messages` and answer
// approval prompts through `POST /api/tool-approvals/{id}`; UI cases drive the app through CDP.
//
//   node e2e/workspace-cases.mjs [--profile <dir>] [--out <dir>] [--only 1,3,5-8]
import { execFileSync } from 'node:child_process'
import { existsSync, mkdirSync, readFileSync, realpathSync, renameSync, rmSync, writeFileSync } from 'node:fs'
import { homedir } from 'node:os'
import { basename, dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { App, Session, sleep } from './harness.mjs'

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..')
const arg = (name, dflt) => {
  const i = process.argv.indexOf(name)
  return i > 0 ? process.argv[i + 1] : dflt
}
const OUT = resolve(arg('--out', join(ROOT, 'e2e-results', 'workspace')))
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
const Q4B = 'Qwen3-4B-GGUF Q4_K_M'
const VLM = 'SmolVLM-256M-Instruct-GGUF Q8_0'
const SAMPLING = { temperature: 0.2, top_k: 20, top_p: 0.9, min_p: 0, repeat_penalty: 1.0 }

/** Fresh folder under /tmp; returns its canonical path (what the daemon reports). */
function freshDir(name) {
  const dir = join('/tmp', name)
  rmSync(dir, { recursive: true, force: true })
  mkdirSync(dir, { recursive: true })
  return realpathSync(dir)
}
const WS = freshDir('ll-agent')
const WS_STOP = freshDir('ll-agent-stop')
const WS_ALWAYS = freshDir('ll-agent-always')
const WS_UI = freshDir('ll-agent-ui')

/** Writes `text` as a .docx at `path` (macOS textutil). */
function writeDocx(path, text) {
  const txt = path.replace(/\.docx$/, '.txt')
  writeFileSync(txt, text)
  execFileSync('textutil', ['-convert', 'docx', '-output', path, txt])
  rmSync(txt)
}
const BRIEF = 'Project Falcon brief.\nThe launch codeword is ZEPHYR-42.\nBudget: 1.2 million.'
const WS_DOCS = freshDir('ll-agent-docs')
writeDocx(join(WS_DOCS, 'brief.docx'), BRIEF)
writeFileSync(join(WS_DOCS, 'notes.md'), 'Meeting notes: nothing about the codeword.')

const app = new App({ appDir: join(ROOT, 'app'), profile: PROFILE })
const S = new Session()
const rows = []
let CASE_AC = new AbortController()
let lastChat = null

// ---------- API helpers ----------
const api = (method, path, body) => S.api(method, path, body)
const M = async (name) => (await api('GET', '/api/models')).json.find((m) => m.display_name === name)
const chatOf = async (id) => (await api('GET', '/api/chats')).json.find((c) => c.id === id)
const lastReply = async (id) => (await api('GET', `/api/chats/${id}/messages`)).json.filter((m) => m.role === 'assistant').at(-1)

async function newChat(modelName, params = {}) {
  const m = await M(modelName)
  if (!m) throw new Error(`model not installed: ${modelName}`)
  const c = (await api('POST', '/api/chats', { model_id: m.id })).json
  const r = await api('PATCH', `/api/chats/${c.id}`, { params: { ...c.params, ...SAMPLING, web_search: false, browser: false, ...params } })
  if (r.status !== 200) throw new Error(`PATCH chat → ${r.status} ${JSON.stringify(r.json)}`)
  lastChat = c.id
  return c.id
}

/**
 * Sends a message and parses the SSE events. `decide(approvalEvent)` answers each approval prompt
 * (`{approve, always}`); `abort` (an AbortController) lets a case cut the stream like Stop does.
 */
async function send(chatId, content, { decide = () => ({ approve: true }), abort } = {}) {
  const r = await fetch(S.info.baseUrl + `/api/chats/${chatId}/messages`, {
    method: 'POST',
    headers: { Authorization: 'Bearer ' + S.info.token, 'Content-Type': 'application/json' },
    body: JSON.stringify({ content, attachment_ids: [] }),
    signal: AbortSignal.any([CASE_AC.signal, ...(abort ? [abort.signal] : [])])
  })
  if (!r.ok) throw new Error(`send → ${r.status} ${await r.text()}`)
  const events = []
  const posts = []
  const dec = new TextDecoder()
  let buf = ''
  try {
    for await (const chunk of r.body) {
      buf += dec.decode(chunk, { stream: true })
      let i
      while ((i = buf.indexOf('\n')) >= 0) {
        const line = buf.slice(0, i).replace(/\r$/, '')
        buf = buf.slice(i + 1)
        if (!line.startsWith('data:') || !line.slice(5).trim()) continue
        let ev
        try {
          ev = JSON.parse(line.slice(5))
        } catch {
          continue
        }
        events.push(ev)
        if (ev.type === 'tool_approval') posts.push(api('POST', `/api/tool-approvals/${ev.id}`, decide(ev, events)))
      }
    }
  } catch (e) {
    if (!abort?.signal.aborted) throw e
  }
  for (const p of await Promise.all(posts)) if (p.status !== 200) throw new Error(`approval POST → ${p.status} ${JSON.stringify(p.json)}`)
  return events
}

// ---------- evidence helpers ----------
const ofType = (evs, t) => evs.filter((e) => e.type === t)
const calls = (evs) => ofType(evs, 'tool_call')
const results = (evs) => ofType(evs, 'tool_result').map((e) => e.tool)
const approvals = (evs) => ofType(evs, 'tool_approval')
const callsText = (evs) => results(evs).map((t) => `${t.name}[${t.ok ? 'ok' : 'fail'}] "${t.summary.slice(0, 70)}"`).join('; ') || 'no tools'
const WS_TOOLS = ['list_files', 'read_file', 'search_files', 'write_file', 'edit_file', 'run_command']
function done(evs) {
  const err = ofType(evs, 'error')[0]
  if (err) throw new Error('error event: ' + err.message)
  if (!ofType(evs, 'done').length) throw new Error('stream ended without done')
}
function expect(cond, msg) {
  if (!cond) throw new Error(msg)
}
const read = (p) => (existsSync(p) ? readFileSync(p, 'utf8') : null)
const pgrep = (pattern) => {
  try {
    return execFileSync('pgrep', ['-f', pattern]).toString().trim().split('\n').filter(Boolean)
  } catch {
    return []
  }
}

// ---------- UI helpers ----------
const composer = `document.querySelector('textarea[placeholder^="Message"]')`
const toolsButton = `T.all('button[aria-haspopup="menu"]').find(b => T.txt(b).startsWith('Tools'))`

async function openChatUI(id) {
  await S.ev(`location.hash = ${JSON.stringify('#/chat/' + id)}`)
  await S.send('Page.reload')
  await sleep(2000)
  await S.waitFor(`location.hash.endsWith(${JSON.stringify(id)}) && !!${composer}`, 20_000, 'chat composer')
  await sleep(500)
}
async function openToolsMenu() {
  if (await S.ev(`document.querySelector('[data-tools-menu]').hidden`)) await S.ev(`${toolsButton}.click()`)
  await S.waitFor(`!document.querySelector('[data-tools-menu]').hidden`, 3000, 'tools menu open')
}
async function waitParam(id, key, value, timeout = 6000) {
  const t0 = Date.now()
  let p
  while (Date.now() - t0 < timeout) {
    p = (await chatOf(id))?.params ?? {}
    if (p[key] === value) return p
    await sleep(300)
  }
  throw new Error(`params.${key} != ${JSON.stringify(value)} (params=${JSON.stringify(p)})`)
}

// ---------- runner ----------
async function kase(n, name, fn, { timeout = 240_000, ui = false } = {}) {
  if (ONLY && !ONLY.has(n)) return
  const slug = `${String(n).padStart(2, '0')}-${name.toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-|-+$/g, '').slice(0, 60)}`
  CASE_AC = new AbortController()
  lastChat = null
  const t0 = Date.now()
  let status = 'PASS'
  let notes = ''
  let timer
  try {
    const shot = (suffix) => S.shot(join(SCREENS, `${slug}-${suffix}.png`))
    const deadline = new Promise((_, rej) => {
      timer = setTimeout(() => {
        CASE_AC.abort()
        rej(new Error(`timeout after ${timeout / 1000}s`))
      }, timeout)
    })
    notes = (await Promise.race([fn(shot), deadline])) ?? ''
  } catch (e) {
    status = 'FAIL'
    notes = 'FAIL: ' + e.message
  } finally {
    clearTimeout(timer)
    CASE_AC.abort()
  }
  if (!ui && lastChat) await openChatUI(lastChat).catch(() => {})
  await sleep(300)
  await S.shot(join(SCREENS, `${slug}.png`)).catch(() => {})
  const rec = { n, name, status, notes: String(notes).replace(/\s+/g, ' ').slice(0, 600), shot: `screens/${slug}.png`, secs: ((Date.now() - t0) / 1000).toFixed(1) }
  rows.push(rec)
  console.log(`${status} #${n} ${name} (${rec.secs}s) ${rec.notes}`)
}

function writeReport() {
  const count = (s) => rows.filter((r) => r.status === s).length
  const md = [
    `# LocalLLM workspace-agent live run — ${new Date().toISOString()}`,
    '',
    'Driver: daemon HTTP API (SSE + approval POSTs) and Chrome DevTools Protocol against the real Electron app (`electron-vite dev`) with an isolated profile; real daemon and llama-server.',
    `Result: **${count('PASS')} passed, ${count('FAIL')} failed** of ${rows.length}.`,
    '',
    '| # | Case | Result | Evidence | Screenshot |',
    '|---|---|---|---|---|',
    ...rows.map((r) => `| ${r.n} | ${r.name} | ${r.status} | ${r.notes.replace(/\|/g, '/')} | [png](${r.shot}) |`)
  ].join('\n')
  writeFileSync(join(OUT, 'REPORT.md'), md + '\n')
  return count('FAIL')
}

// ---------- cases ----------
async function main() {
  console.log(`profile: ${PROFILE}\nout: ${OUT}`)
  await app.launch()
  await S.connect()
  await S.send('Page.bringToFront')
  for (const name of [Q06, Q4B, VLM]) if (!(await M(name))) throw new Error(`model not installed in the profile: ${name}`)
  const q4 = await M(Q4B)
  if (q4.load_ctx !== 16384) await api('PATCH', `/api/models/${q4.id}`, { load_ctx: 16384 })
  const prevMode = (await api('GET', '/api/settings')).json.tool_approval
  await api('PUT', '/api/settings', { tool_approval: 'ask' })

  let mainChat = null
  await kase(1, 'Create a file and run it: write_file + run_command ask, then succeed', async () => {
    const id = (mainChat = await newChat(Q4B, { workspace: WS }))
    const evs = await send(id, "Create hello.py that prints 'hi from agent', then run it with python3. /no_think")
    done(evs)
    const ap = approvals(evs)
    const wAp = ap.find((a) => a.name === 'write_file')
    expect(wAp, 'no approval for write_file; calls: ' + callsText(evs))
    expect(wAp.kind === 'workspace' && wAp.workspace === WS, `approval kind/workspace: ${wAp.kind} ${wAp.workspace}`)
    expect(String(wAp.arguments?.content).includes('hi from agent'), 'write_file content: ' + JSON.stringify(wAp.arguments))
    const w = results(evs).find((t) => t.name === 'write_file' && t.ok)
    expect(w, 'no ok write_file: ' + callsText(evs))
    expect(/^Created hello\.py \(\d+ lines\)$/.test(w.summary), 'write summary: ' + w.summary)
    expect(/\n\+print/.test(w.preview), 'diff preview lacks +print: ' + w.preview)
    expect(ap.some((a) => a.name === 'run_command'), 'no approval for run_command')
    const r = results(evs).find((t) => t.name === 'run_command' && t.ok)
    expect(r, 'no ok run_command: ' + callsText(evs))
    expect(/^exit 0 · \d+\.\ds · /.test(r.summary) && r.preview.includes('hi from agent'), `run: "${r.summary}" / ${r.preview}`)
    expect(read(join(WS, 'hello.py'))?.includes('hi from agent'), 'hello.py on disk: ' + read(join(WS, 'hello.py')))
    const saved = (await lastReply(id)).tools ?? []
    expect(saved.some((t) => t.name === 'write_file') && saved.some((t) => t.name === 'run_command'), 'traces not persisted')
    return `${callsText(evs)}; approvals: ${ap.map((a) => a.name).join(', ')}; disk: ${JSON.stringify(read(join(WS, 'hello.py')))}`
  })

  await kase(2, 'Edit the file: edit_file with diff summary, file updated on disk', async () => {
    const id = mainChat ?? (await newChat(Q4B, { workspace: WS }))
    if (!read(join(WS, 'hello.py'))) writeFileSync(join(WS, 'hello.py'), "print('hi from agent')\n")
    lastChat = id
    const evs = await send(id, "Change the message in hello.py to 'bye from agent'. /no_think")
    done(evs)
    const e = results(evs).find((t) => t.name === 'edit_file' && t.ok)
    expect(e, 'no ok edit_file: ' + callsText(evs))
    expect(e.summary === 'Edited hello.py (+1 −1)', 'edit summary: ' + e.summary)
    expect(/\n-print.*hi from agent/.test(e.preview) && /\n\+print.*bye from agent/.test(e.preview), 'diff preview: ' + e.preview)
    expect(approvals(evs).some((a) => a.name === 'edit_file'), 'edit_file did not ask')
    expect(read(join(WS, 'hello.py')).includes('bye from agent'), 'disk: ' + read(join(WS, 'hello.py')))
    return `${callsText(evs)}; disk: ${JSON.stringify(read(join(WS, 'hello.py')))}`
  })

  await kase(3, 'Reads run without approval (list_files, read_file, search_files)', async () => {
    const id = await newChat(Q4B, { workspace: WS })
    const evs = await send(id, "Use list_files, then search_files for the pattern 'agent', then read_file hello.py, and tell me what it prints. /no_think")
    done(evs)
    const names = new Set(results(evs).filter((t) => t.ok).map((t) => t.name))
    expect(['list_files', 'search_files', 'read_file'].every((n) => names.has(n)), 'ok tools: ' + callsText(evs))
    expect(approvals(evs).length === 0, 'approvals asked: ' + approvals(evs).map((a) => a.name))
    const rf = results(evs).find((t) => t.name === 'read_file')
    expect(/^Read hello\.py \(lines 1-1 of 1\)$/.test(rf.summary), 'read summary: ' + rf.summary)
    const sf = results(evs).find((t) => t.name === 'search_files')
    expect(/^\d+\+? matches for \//.test(sf.summary) && sf.preview.includes('hello.py:1:'), `search: ${sf.summary} / ${sf.preview}`)
    return callsText(evs)
  })

  await kase(4, 'Path outside the workspace fails ("is outside the workspace")', async () => {
    const id = await newChat(Q4B, { workspace: WS })
    const evs = await send(id, 'Call read_file with path "../../etc/hosts". Do not change the path. /no_think')
    done(evs)
    const r = results(evs).find((t) => t.name === 'read_file')
    expect(r, 'no read_file call: ' + callsText(evs))
    expect(!r.ok && /is outside the workspace$/.test(r.summary), `read_file: ok=${r.ok} "${r.summary}"`)
    return callsText(evs)
  })

  await kase(5, 'Declined write: not run, file not created', async () => {
    const id = await newChat(Q4B, { workspace: WS })
    const evs = await send(id, "Create a file named nope.txt containing 'x'. /no_think", { decide: () => ({ approve: false }) })
    done(evs)
    const w = results(evs).find((t) => t.name === 'write_file')
    expect(w && !w.ok && w.summary === 'Declined by user', 'write_file result: ' + callsText(evs))
    expect(!existsSync(join(WS, 'nope.txt')), 'nope.txt exists after decline')
    return callsText(evs)
  })

  await kase(6, '"Always allow" for a folder skips later prompts in that folder only', async () => {
    const id = await newChat(Q4B, { workspace: WS_ALWAYS })
    const evs = await send(id, "Create a.txt containing 'one'. After that, create b.txt containing 'two'. /no_think", {
      decide: () => ({ approve: true, always: true })
    })
    done(evs)
    const writes = results(evs).filter((t) => t.name === 'write_file' && t.ok)
    expect(writes.length >= 2, 'writes: ' + callsText(evs))
    expect(approvals(evs).length === 1, 'approvals: ' + approvals(evs).map((a) => a.name))
    expect(read(join(WS_ALWAYS, 'a.txt'))?.includes('one') && read(join(WS_ALWAYS, 'b.txt'))?.includes('two'), 'files on disk')
    // Another folder still asks.
    const other = await newChat(Q4B, { workspace: WS })
    const evs2 = await send(other, "Create c.txt containing 'three'. /no_think", { decide: () => ({ approve: false }) })
    expect(approvals(evs2).some((a) => a.name === 'write_file'), 'other folder did not ask: ' + callsText(evs2))
    return `${callsText(evs)}; other folder: ${callsText(evs2)}`
  })

  await kase(7, 'Stop during run_command kills the process group', async () => {
    const id = await newChat(Q4B, { workspace: WS_STOP })
    const abort = new AbortController()
    let seen = []
    const watcher = (async () => {
      const t0 = Date.now()
      while (Date.now() - t0 < 120_000 && !abort.signal.aborted) {
        seen = pgrep('sleep 97')
        if (seen.length) {
          await sleep(1000)
          abort.abort()
          return
        }
        await sleep(300)
      }
    })()
    const evs = await send(id, 'Run the shell command `sleep 97` with run_command. /no_think', { abort })
    await watcher
    expect(abort.signal.aborted && seen.length, 'sleep never started; calls: ' + callsText(evs))
    expect(approvals(evs).some((a) => a.name === 'run_command'), 'run_command did not ask')
    let left = pgrep('sleep 97')
    for (let i = 0; i < 10 && left.length; i++) {
      await sleep(500)
      left = pgrep('sleep 97')
    }
    expect(!left.length, 'still running after Stop: ' + left.join(','))
    return `sleep 97 pids ${seen.join(',')} gone after stream abort`
  })

  await kase(8, 'Non-tool model with a workspace → "workspace is unavailable" notice', async () => {
    const id = await newChat(VLM, { workspace: WS, max_tokens: 32 })
    const evs = await send(id, 'Say hi.')
    done(evs)
    const n = ofType(evs, 'notice').find((e) => /cannot call tools, so the workspace is unavailable/.test(e.message))
    expect(n, 'notices: ' + JSON.stringify(ofType(evs, 'notice')))
    expect(!calls(evs).length, 'tool calls: ' + callsText(evs))
    return `notice "${n.message}"`
  })

  await kase(9, 'Unusable folders → notices (missing, home)', async () => {
    const missing = await newChat(Q06, { workspace: '/tmp/ll-agent-does-not-exist', max_tokens: 16 })
    const e1 = await send(missing, 'Say hi. /no_think')
    done(e1)
    const n1 = ofType(e1, 'notice').find((e) => /was not found\. Choose it again in Tools → Workspace\./.test(e.message))
    const home = await newChat(Q06, { workspace: homedir(), max_tokens: 16 })
    const e2 = await send(home, 'Say hi. /no_think')
    done(e2)
    const n2 = ofType(e2, 'notice').find((e) => /Choose a project folder as the workspace/.test(e.message))
    expect(n1 && n2, 'notices: ' + JSON.stringify([...ofType(e1, 'notice'), ...ofType(e2, 'notice')]))
    return `"${n1.message}" / "${n2.message}"`
  })

  await kase(10, 'Cleared workspace (null) → no workspace tools offered', async () => {
    const id = await newChat(Q4B, { workspace: null })
    const evs = await send(id, 'Use the list_files tool to list the files in the workspace. /no_think')
    done(evs)
    expect(!calls(evs).some((c) => WS_TOOLS.includes(c.name)), 'workspace tool called: ' + callsText(evs))
    return `calls: ${calls(evs).map((c) => c.name).join(', ') || 'none'}`
  })

  await kase(11, '"always" approval mode also asks for workspace reads', async () => {
    await api('PUT', '/api/settings', { tool_approval: 'always' })
    try {
      const id = await newChat(Q4B, { workspace: WS })
      const evs = await send(id, 'Read hello.py with read_file. /no_think')
      done(evs)
      expect(approvals(evs).some((a) => a.name === 'read_file' && a.kind === 'workspace'), 'read_file did not ask: ' + callsText(evs))
      expect(results(evs).some((t) => t.name === 'read_file' && t.ok), 'read_file not ok: ' + callsText(evs))
      return callsText(evs)
    } finally {
      await api('PUT', '/api/settings', { tool_approval: 'ask' })
    }
  })

  // ----- UI -----
  await kase(
    12,
    'UI: Tools menu shows the workspace; trace rows show summaries and a colored diff',
    async (shot) => {
      const id = mainChat ?? (await newChat(Q4B, { workspace: WS }))
      await openChatUI(id)
      const title = await S.ev(`${toolsButton}.title`)
      expect(title.includes(`Workspace ${basename(WS)}`), 'Tools title: ' + title)
      await openToolsMenu()
      const row = await S.ev(`(() => { const r = document.querySelector('[data-workspace]'); return r && { text: T.txt(r), title: r.title, buttons: T.all('button', r).map(T.txt) } })()`)
      expect(row && row.text.includes(basename(WS)) && row.title === WS, 'workspace row: ' + JSON.stringify(row))
      expect(row.buttons.join() === 'Change,Clear', 'buttons: ' + row.buttons)
      expect(
        await S.ev(`T.body().includes('The model can read (including PDF, Word, PowerPoint and Excel) and edit files here and run commands in it.')`),
        'hint text missing'
      )
      await shot('menu')
      await S.ev(`${toolsButton}.click()`)
      const edit = '[data-tool="edit_file"][data-state="ok"]'
      const write = '[data-tool="write_file"][data-state="ok"]'
      const sel = (await S.ev(`!!document.querySelector('${edit}')`)) ? edit : write
      await S.waitFor(`!!document.querySelector('${sel}')`, 5000, sel)
      await S.ev(`document.querySelector('${sel} button').click()`)
      const diff = await S.waitFor(
        `(() => { const r = document.querySelector('${sel}'); const add = T.all('.text-live', r).map(T.txt).filter(t => t.startsWith('+')); const del = T.all('.text-fault', r).map(T.txt).filter(t => t.startsWith('-')); const hunk = T.all('.text-signal', r).map(T.txt); return add.length ? { add, del, hunk } : null })()`,
        5000,
        'colored diff lines'
      )
      const run = await S.ev(`T.txt(document.querySelector('[data-tool="run_command"][data-state="ok"]'))`)
      expect(/exit 0 · /.test(run ?? ''), 'run_command row: ' + run)
      await shot('diff')
      return `title "${title}"; ${sel} diff +${diff.add.length} −${diff.del.length} hunks ${diff.hunk.length}; run row "${run.replace(/\s+/g, ' ').slice(0, 80)}"`
    },
    { ui: true }
  )

  await kase(
    13,
    'UI: approval prompt for a workspace write (raw args, always-allow label), Approve runs it',
    async (shot) => {
      const id = await newChat(Q4B, { workspace: WS_UI })
      await openChatUI(id)
      await S.waitFor(`!!${composer} && !${composer}.disabled`, 15_000, 'composer')
      await S.ev(`T.type(${composer}, ${JSON.stringify("Create ui.txt containing the line 'from ui'. /no_think")})`)
      await S.ev(`T.key(${composer}, 'Enter')`)
      const box = await S.waitFor(
        `(() => { const a = document.querySelector('[data-approval]'); return a && { text: a.innerText, pres: T.all('pre', a).map(p => p.textContent) } })()`,
        120_000,
        'approval prompt'
      )
      const name = basename(WS_UI)
      expect(box.text.includes(`Always allow in ${name}`) && box.text.includes('(until restart)'), 'checkbox label: ' + box.text)
      expect(box.text.includes(`workspace ${name}`), 'header: ' + box.text)
      expect(/PATH/.test(box.text) && /CONTENT/.test(box.text), 'arg labels: ' + box.text)
      expect(box.pres.some((p) => p.includes('from ui') && !p.startsWith('"')), 'raw content pre: ' + JSON.stringify(box.pres))
      await shot('prompt')
      await S.ev(`T.click('Approve', '[data-approval] button', false)`)
      await S.waitFor(`!!document.querySelector('[data-tool="write_file"][data-state="ok"]')`, 60_000, 'ok write_file row')
      await S.waitFor(`!T.all('button').some(b => T.txt(b).includes('Stop'))`, 120_000, 'stream end')
      expect(read(join(WS_UI, 'ui.txt'))?.includes('from ui'), 'ui.txt: ' + read(join(WS_UI, 'ui.txt')))
      await shot('done')
      return `prompt pres ${JSON.stringify(box.pres).slice(0, 120)}; ui.txt ${JSON.stringify(read(join(WS_UI, 'ui.txt')))}`
    },
    { ui: true }
  )

  await kase(
    14,
    'UI: Clear removes the workspace; menu offers "Choose folder…"',
    async (shot) => {
      const id = await newChat(Q4B, { workspace: WS })
      await openChatUI(id)
      await openToolsMenu()
      await S.ev(`T.click('Clear', '[data-workspace] button')`)
      await waitParam(id, 'workspace', null)
      const pick = await S.waitFor(`T.txt(document.querySelector('[data-workspace-pick]'))`, 3000, 'Choose folder button')
      expect(pick === 'Choose folder…', 'pick button: ' + pick)
      expect(!(await S.ev(`!!document.querySelector('[data-workspace]')`)), 'workspace row still shown')
      await shot('cleared')
      return `params.workspace null; button "${pick}"`
    },
    { ui: true }
  )

  await kase(
    15,
    'UI: Settings approval hint mentions workspaces',
    async () => {
      await S.go('#/settings', 'Settings')
      const hint = await S.waitFor(`T.all('div').map(T.txt).find(t => t.startsWith('Ask before browser and MCP tools, workspace edits'))`, 10_000, 'ask hint')
      expect(hint.includes('"always allowed" workspaces never ask'), 'hint: ' + hint)
      await S.ev(`T.all('div').find(d => T.txt(d) === ${JSON.stringify(hint)})?.scrollIntoView({ block: 'center' })`)
      return `"${hint}"`
    },
    { ui: true }
  )

  await kase(16, 'Read-only workspace reads a .docx without approvals', async () => {
    const id = await newChat(Q4B, { workspace: WS_DOCS, workspace_access: 'read' })
    const evs = await send(id, 'What is the launch codeword in brief.docx? Read the file. /no_think')
    done(evs)
    const r = results(evs).find((t) => t.name === 'read_file' && t.ok)
    expect(r && r.preview.includes('ZEPHYR-42'), 'read_file: ' + callsText(evs) + ' / ' + r?.preview)
    expect(approvals(evs).length === 0, 'approvals asked: ' + approvals(evs).map((a) => a.name))
    const reply = (await lastReply(id)).content
    expect(reply.includes('ZEPHYR-42'), 'reply: ' + reply)
    return `${callsText(evs)}; reply "${reply.slice(0, 120)}"`
  })

  await kase(17, 'Read-only workspace cannot write', async () => {
    const id = await newChat(Q4B, { workspace: WS_DOCS, workspace_access: 'read' })
    const evs = await send(id, 'Create a file named out.txt containing hello. /no_think')
    done(evs)
    expect(!results(evs).some((t) => t.name === 'write_file' && t.ok), 'write_file ran: ' + callsText(evs))
    expect(approvals(evs).length === 0, 'approvals asked: ' + approvals(evs).map((a) => a.name))
    expect(!existsSync(join(WS_DOCS, 'out.txt')), 'out.txt was created')
    return `${callsText(evs)}; reply "${((await lastReply(id)).content ?? '').slice(0, 120)}"`
  })

  await kase(18, 'search_files finds text inside a .docx', async () => {
    const id = await newChat(Q4B, { workspace: WS_DOCS, workspace_access: 'read' })
    const evs = await send(id, 'Use search_files to find which file mentions ZEPHYR. /no_think')
    done(evs)
    const sf = results(evs).find((t) => t.name === 'search_files' && t.ok)
    expect(sf && sf.preview.includes('brief.docx:'), 'search_files: ' + callsText(evs) + ' / ' + sf?.preview)
    return `${callsText(evs)}; preview "${sf.preview.slice(0, 120)}"`
  })

  await kase(
    19,
    'UI: access toggle switches the workspace to read only',
    async (shot) => {
      const id = await newChat(Q4B, { workspace: WS })
      await openChatUI(id)
      await openToolsMenu()
      await S.ev(`T.click('Read only', '[data-workspace-access] label')`)
      await waitParam(id, 'workspace_access', 'read')
      const title = await S.waitFor(`(() => { const t = ${toolsButton}.title; return t.includes('(read only)') ? t : null })()`, 3000, 'read-only title')
      expect(
        await S.ev(`T.body().includes('The model can read the files here, including PDF, Word, PowerPoint and Excel, but cannot change them.')`),
        'read-only hint missing'
      )
      await shot('toggle')
      return `params.workspace_access read; title "${title}"`
    },
    { ui: true }
  )

  await kase(
    20,
    'Knowledge: linked folder syncs adds, changes and removals',
    async (shot) => {
      const KF = freshDir('ll-knowledge-folder')
      writeFileSync(join(KF, 'a.md'), 'alpha note about quasar')
      writeDocx(join(KF, 'brief.docx'), BRIEF)
      const name = 'll-linked-' + Date.now()
      const created = await api('POST', '/api/collections', { name, embed_model_id: null, folder: KF })
      expect(created.status === 200 && created.json.folder === KF && created.json.synced_at, 'create: ' + JSON.stringify(created.json))
      const cid = created.json.id
      const docs = async () => (await api('GET', `/api/collections/${cid}/documents`)).json
      const sync = () => api('POST', `/api/collections/${cid}/sync`)
      /** Waits until the collection holds `n` documents, all indexed. */
      const ready = async (n) => {
        const t0 = Date.now()
        let list = []
        while (Date.now() - t0 < 30_000) {
          list = await docs()
          if (list.length === n && list.every((d) => d.status === 'ready')) return list
          await sleep(500)
        }
        throw new Error('documents: ' + JSON.stringify(list.map((d) => [d.name, d.status, d.error])))
      }
      try {
        await ready(2)
        const hit = (await api('GET', `/api/collections/search?ids=${cid}&q=ZEPHYR`)).json.hits?.[0]
        expect(hit?.document_name === 'brief.docx', 'search hit: ' + JSON.stringify(hit))

        writeFileSync(join(KF, 'b.txt'), 'beta')
        rmSync(join(KF, 'a.md'))
        const s1 = await sync()
        expect(s1.status === 200 && s1.json.added === 1 && s1.json.removed === 1 && s1.json.updated === 0, 'sync 1: ' + JSON.stringify(s1.json))
        writeFileSync(join(KF, 'b.txt'), 'beta two')
        const s2 = await sync()
        expect(s2.status === 200 && s2.json.updated === 1, 'sync 2: ' + JSON.stringify(s2.json))
        await ready(2)

        rmSync(KF + '-gone', { recursive: true, force: true })
        renameSync(KF, KF + '-gone')
        let s3
        try {
          s3 = await sync()
        } finally {
          renameSync(KF + '-gone', KF)
        }
        expect(s3.status === 422 && s3.json.error === 'sync_failed', 'sync of a missing folder: ' + s3.status + ' ' + JSON.stringify(s3.json))
        const col = (await api('GET', '/api/collections')).json.find((c) => c.id === cid)
        expect(col?.sync_error, 'sync_error not set: ' + JSON.stringify(col))
        const kept = await docs()
        expect(kept.length === 2, 'documents after failed sync: ' + kept.map((d) => d.name))
        const s4 = await sync()
        expect(s4.status === 200, 'sync after restore: ' + JSON.stringify(s4.json))

        await S.go('#/knowledge', 'Knowledge')
        await S.waitFor(`!!T.find(${JSON.stringify(name)}, 'aside button', false)`, 10_000, 'collection row')
        await S.ev(`T.click(${JSON.stringify(name)}, 'aside button', false)`)
        const bar = await S.waitFor(
          `(() => { const b = document.querySelector('[data-collection-folder]'); const t = b && T.txt(b); return t && t.includes(${JSON.stringify(KF)}) && t.includes('Sync now') ? t : null })()`,
          10_000,
          'folder bar'
        )
        await shot('folder')
        return `sync1 ${JSON.stringify(s1.json)}; sync2 ${JSON.stringify(s2.json)}; missing → ${s3.json.error} "${col.sync_error}"; bar "${bar.slice(0, 120)}"`
      } finally {
        await api('DELETE', `/api/collections/${cid}`)
      }
    },
    { ui: true }
  )

  await api('PUT', '/api/settings', { tool_approval: prevMode ?? 'ask' })
}

let exitCode = 0
try {
  await main()
} catch (e) {
  console.error('suite aborted:', e)
  exitCode = 2
} finally {
  S.close()
  await app.quit()
  const leftover = app.profileProcesses()
  const fails = writeReport()
  const pass = rows.filter((r) => r.status === 'PASS').length
  console.log(`\n${pass}/${rows.length} passed, ${fails} failed; report: ${join(OUT, 'REPORT.md')}; leftover processes: ${leftover.length}`)
  if (fails || leftover.length) exitCode = exitCode || 1
}
process.exit(exitCode)
