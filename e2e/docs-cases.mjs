#!/usr/bin/env node
// Live suite for folder documents: PDF / Word / PowerPoint / Excel text extraction, Office
// attachments, chats over attached documents, the read-only workspace (tools and Tools-menu
// toggle) and knowledge collections linked to a folder. Runs against the real Electron app, daemon
// and llama-server; every case ends with a screenshot of the screen that shows its result.
//
//   node e2e/docs-cases.mjs [--profile <dir>] [--out <dir>] [--only 1,3,5-8]
import { execFileSync } from 'node:child_process'
import { existsSync, mkdirSync, readFileSync, realpathSync, renameSync, rmSync, writeFileSync } from 'node:fs'
import { homedir } from 'node:os'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { docx, pdf, pptx, shape, wp, wtable, xlsx } from './fixtures.mjs'
import { App, Session, sleep } from './harness.mjs'

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..')
const arg = (name, dflt) => {
  const i = process.argv.indexOf(name)
  return i > 0 ? process.argv[i + 1] : dflt
}
const OUT = resolve(arg('--out', join(ROOT, 'e2e-results', 'docs')))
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
const SAMPLING = { temperature: 0.2, top_k: 20, top_p: 0.9, min_p: 0, repeat_penalty: 1.0 }

/** Fresh folder under /tmp; returns its canonical path (what the daemon reports). */
function freshDir(name) {
  const dir = join('/tmp', name)
  rmSync(dir, { recursive: true, force: true })
  mkdirSync(dir, { recursive: true })
  return realpathSync(dir)
}
/** Writes `text` as a .docx at `path` with macOS textutil (a real Word file). */
function textutilDocx(path, text) {
  const txt = path.replace(/\.docx$/i, '.txt')
  writeFileSync(txt, text)
  execFileSync('textutil', ['-convert', 'docx', '-output', path, txt])
  rmSync(txt)
}

// ---------- fixtures ----------
const BRIEF = 'Project Falcon brief.\nThe launch codeword is ZEPHYR-42.\nBudget: 1.2 million.'
const DECK = pptx([['Quarterly deck', 'Agenda'], ['Second slide: the mascot is a PELICAN'], ['Thanks for listening']])
const SALES = xlsx([
  {
    name: 'Sales',
    rows: [
      ['region', 'q1', 'q2'],
      ['north', 120, 180],
      ['south', 90, 60],
      ['east', 200, 210],
      ['west', 50, 75]
    ]
  }
])
const REPORT = pdf(['Quarterly report: revenue grew 37 percent to 12.4 million dollars.', 'The internal codename of the product is BLUEBIRD.'])
const GARBAGE = Buffer.from('this is not a zip archive at all, just bytes')

/** Single-file fixtures for extraction and attachment cases. */
const FX = freshDir('ll-docs-fx')
/** The read-only workspace. */
const WS = freshDir('ll-docs-ws')
textutilDocx(join(WS, 'brief.docx'), BRIEF)
writeFileSync(join(WS, 'deck.pptx'), DECK)
writeFileSync(join(WS, 'sales.xlsx'), SALES)
writeFileSync(join(WS, 'report.pdf'), REPORT)
writeFileSync(join(WS, 'notes.md'), 'Meeting notes: nothing about the codeword.\n')
writeFileSync(join(WS, 'broken.docx'), GARBAGE)
writeFileSync(join(WS, 'long.docx'), docx(Array.from({ length: 60 }, (_, i) => wp(`Line ${i + 1}: value ${(i + 1) * 7}`)).join('')))
mkdirSync(join(WS, 'sub'))
writeFileSync(join(WS, 'sub', 'inner.docx'), docx(wp('The backup codeword is OSPREY-7.')))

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

/** Sends a message and parses the SSE events; `decide` answers approval prompts. */
async function send(chatId, content, { decide = () => ({ approve: true }), attachments = [] } = {}) {
  const r = await fetch(S.info.baseUrl + `/api/chats/${chatId}/messages`, {
    method: 'POST',
    headers: { Authorization: 'Bearer ' + S.info.token, 'Content-Type': 'application/json' },
    body: JSON.stringify({ content, attachment_ids: attachments }),
    signal: CASE_AC.signal
  })
  if (!r.ok) throw new Error(`send → ${r.status} ${await r.text()}`)
  const events = []
  const posts = []
  const dec = new TextDecoder()
  let buf = ''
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
  for (const p of await Promise.all(posts)) if (p.status !== 200) throw new Error(`approval POST → ${p.status} ${JSON.stringify(p.json)}`)
  return events
}

// ---------- evidence helpers ----------
const ofType = (evs, t) => evs.filter((e) => e.type === t)
const results = (evs) => ofType(evs, 'tool_result').map((e) => e.tool)
const approvals = (evs) => ofType(evs, 'tool_approval')
const okTool = (evs, name) => results(evs).find((t) => t.name === name && t.ok)
const callsText = (evs) => results(evs).map((t) => `${t.name}[${t.ok ? 'ok' : 'fail'}] "${t.summary.slice(0, 70)}"`).join('; ') || 'no tools'
function done(evs) {
  const err = ofType(evs, 'error')[0]
  if (err) throw new Error('error event: ' + err.message)
  if (!ofType(evs, 'done').length) throw new Error('stream ended without done')
}
function expect(cond, msg) {
  if (!cond) throw new Error(msg)
}
const short = (s, n = 120) => String(s ?? '').replace(/\s+/g, ' ').slice(0, n)

/** A read-only workspace chat: sends `prompt`, checks the stream ended and returns events + reply. */
async function askDocs(prompt, params = {}, opts) {
  const id = await newChat(Q4B, { workspace: WS, workspace_access: 'read', ...params })
  const evs = await send(id, `${prompt} /no_think`, opts)
  done(evs)
  return { id, evs, reply: (await lastReply(id))?.content ?? '' }
}

// ---------- UI helpers ----------
const composer = `document.querySelector('textarea[placeholder^="Message"]')`
const toolsButton = `T.all('button[aria-haspopup="menu"]').find(b => T.txt(b).startsWith('Tools'))`
const HINT_READ = 'The model can read the files here, including PDF, Word, PowerPoint and Excel, but cannot change them.'
const HINT_EDIT = 'The model can read (including PDF, Word, PowerPoint and Excel) and edit files here and run commands in it.'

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
/** Drops `files` (`[name, Buffer]`) on the element found by the page expression `target`. */
function dropOn(target, files) {
  const list = files.map(([n, b]) => ({ n, b: b.toString('base64') }))
  return S.ev(`(() => { const dt = new DataTransfer(); for (const f of ${JSON.stringify(list)}) { const bin = Uint8Array.from(atob(f.b), c => c.charCodeAt(0)); dt.items.add(new File([bin], f.n)); }
    const el = ${target}; el.dispatchEvent(new DragEvent('dragover', { dataTransfer: dt, bubbles: true, cancelable: true })); el.dispatchEvent(new DragEvent('drop', { dataTransfer: dt, bubbles: true, cancelable: true })); return dt.files.length; })()`)
}

// ---------- knowledge helpers ----------
const createdCollections = []
let seq = 0
async function mkCollection(prefix, folder) {
  const name = `${prefix}-${Date.now().toString(36)}-${++seq}`
  const body = { name, embed_model_id: null }
  if (folder !== undefined) body.folder = folder
  const r = await api('POST', '/api/collections', body)
  if (r.status === 200) createdCollections.push(r.json.id)
  return { ...r, name }
}
const docsOf = async (cid) => (await api('GET', `/api/collections/${cid}/documents`)).json
const colOf = async (cid) => (await api('GET', '/api/collections')).json.find((c) => c.id === cid)
const syncOf = (cid) => api('POST', `/api/collections/${cid}/sync`)
/** Waits until the collection holds `n` documents, none queued or indexing. */
async function settled(cid, n, timeout = 30_000) {
  const t0 = Date.now()
  let list = []
  while (Date.now() - t0 < timeout) {
    list = await docsOf(cid)
    if (list.length === n && list.every((d) => d.status === 'ready' || d.status === 'failed')) return list
    await sleep(300)
  }
  throw new Error(`documents of ${cid}: ` + JSON.stringify(list.map((d) => [d.name, d.status, d.error])))
}
const names = (list) => list.map((d) => d.name).sort()
async function showCollection(name) {
  // Collections created through the API emit no event and the list is cached for 5 s: reload the
  // page when the row is not there yet.
  await S.go('#/knowledge', 'Knowledge')
  const row = `!!T.find(${JSON.stringify(name)}, 'aside button', false)`
  if (!(await S.waitFor(row, 1500, 'row').catch(() => false))) {
    await S.send('Page.reload')
    await sleep(1500)
    await S.waitFor(row, 10_000, 'collection row ' + name)
  }
  await S.ev(`T.find(${JSON.stringify(name)}, 'aside button', false).click()`)
  await S.waitFor(`T.all('h2').some(h => T.txt(h) === ${JSON.stringify(name)})`, 5000, 'collection view ' + name)
  await sleep(400)
}

// The extraction cases share one keyword-only collection; each opens its document's chunks.
let EXT = null
async function extract(file, buf) {
  if (!EXT) {
    const c = await mkCollection('ll-docs-extract')
    expect(c.status === 200, 'create extraction collection: ' + JSON.stringify(c.json))
    EXT = { id: c.json.id, name: c.name }
  }
  const path = join(FX, file)
  writeFileSync(path, buf)
  const r = await api('POST', `/api/collections/${EXT.id}/documents/from-path`, { paths: [path] })
  expect(r.status === 200 && r.json.documents.length === 1, `add ${file}: ${r.status} ${JSON.stringify(r.json)}`)
  const id = r.json.documents[0].id
  const t0 = Date.now()
  let d
  while (Date.now() - t0 < 30_000) {
    d = (await api('GET', `/api/documents/${id}`)).json
    if (!['queued', 'indexing'].includes(d.document.status)) break
    await sleep(300)
  }
  return { doc: d.document, text: d.chunks.map((c) => c.text).join('\n') }
}
async function okExtract(file, buf, check) {
  const { doc, text } = await extract(file, buf)
  expect(doc.status === 'ready', `${file}: ${doc.status} ${doc.error}`)
  check(text)
  await S.go(`#/knowledge?doc=${doc.id}`)
  await S.waitFor(`/chunk 1\\b/i.test(T.body()) && T.body().includes(${JSON.stringify(file)})`, 10_000, 'document modal')
  return `ready · ${doc.chars} chars · ${doc.chunks} chunks · ${JSON.stringify(text.slice(0, 140))}`
}
async function failExtract(file, buf, message) {
  const { doc } = await extract(file, buf)
  expect(doc.status === 'failed' && doc.error?.includes(message), `${file}: ${doc.status} "${doc.error}" (want "${message}")`)
  await showCollection(EXT.name)
  await S.ev(`document.querySelector('[data-document=${JSON.stringify(file)}]')?.scrollIntoView({ block: 'center' })`)
  return `failed: "${doc.error}"`
}

// ---------- runner ----------
let N = 0
async function kase(name, fn, { timeout = 240_000, ui = false } = {}) {
  const n = ++N
  if (ONLY && !ONLY.has(n)) return
  const slug = `${String(n).padStart(3, '0')}-${name.toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-|-+$/g, '').slice(0, 60)}`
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
    `# LocalLLM folder-documents live run — ${new Date().toISOString()}`,
    '',
    'Driver: daemon HTTP API (SSE + approval POSTs) and Chrome DevTools Protocol against the real Electron app (`electron-vite dev`) with an isolated profile; real daemon and llama-server (Qwen3-4B / Qwen3-0.6B).',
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
  for (const name of [Q06, Q4B]) if (!(await M(name))) throw new Error(`model not installed in the profile: ${name}`)
  const q4 = await M(Q4B)
  if (q4.load_ctx !== 16384) await api('PATCH', `/api/models/${q4.id}`, { load_ctx: 16384 })
  const prevMode = (await api('GET', '/api/settings')).json.tool_approval
  await api('PUT', '/api/settings', { tool_approval: 'ask' })

  // ===== Extraction (knowledge document view) =====
  await kase('Extract: Word file made by textutil', async () => {
    const p = join(FX, 'textutil.docx')
    textutilDocx(p, BRIEF)
    return okExtract('textutil.docx', readFileSync(p), (t) => {
      expect(t.includes('The launch codeword is ZEPHYR-42.') && t.includes('Budget: 1.2 million.'), 'text: ' + t)
    })
  }, { ui: true })

  await kase('Extract: Word table rows become tab-separated lines', async () =>
    okExtract('table.docx', docx(wp('Before table') + wtable([['a1', 'b1'], ['a2', 'b2']]) + wp('After table')), (t) => {
      expect(t.includes('a1\tb1\na2\tb2'), 'text: ' + JSON.stringify(t))
    }), { ui: true })

  await kase('Extract: Word entities and Unicode', async () =>
    okExtract('unicode.docx', docx(wp('Tom & Jerry <tag> café ü 日本語') + `<w:p><w:r><w:t>&#x41;&#66;</w:t></w:r></w:p>`), (t) => {
      expect(t.includes('Tom & Jerry <tag> café ü 日本語') && t.includes('AB'), 'text: ' + t)
    }), { ui: true })

  await kase('Extract: Word tabs and line breaks', async () =>
    okExtract('breaks.docx', docx('<w:p><w:r><w:t>left</w:t><w:tab/><w:t>right</w:t><w:br/><w:t>next line</w:t></w:r></w:p>'), (t) => {
      expect(t.includes('left\tright\nnext line'), 'text: ' + JSON.stringify(t))
    }), { ui: true })

  await kase('Extract: long Word document splits into many chunks', async () => {
    const body = Array.from({ length: 200 }, (_, i) => wp(`Paragraph ${i + 1}. ` + 'The falcon project keeps a steady pace through the quarter. '.repeat(2))).join('')
    const { doc, text } = await extract('long-chunks.docx', docx(body))
    expect(doc.status === 'ready' && doc.chunks >= 10 && doc.chars > 20_000, `status ${doc.status}, ${doc.chunks} chunks, ${doc.chars} chars`)
    expect(text.includes('Paragraph 200.'), 'last paragraph missing')
    await S.go(`#/knowledge?doc=${doc.id}`)
    await S.waitFor(`/chunk 10\\b/i.test(T.body())`, 10_000, 'chunk 10')
    return `${doc.chunks} chunks, ${doc.chars} chars`
  }, { ui: true })

  await kase('Extract: empty Word document fails with "no text found"', async () =>
    failExtract('empty.docx', docx(''), 'could not read DOCX: no text found'), { ui: true })

  await kase('Extract: corrupt .docx fails with "not a valid DOCX file"', async () =>
    failExtract('corrupt.docx', GARBAGE, 'could not read DOCX: not a valid DOCX file'), { ui: true })

  await kase('Extract: upper-case .DOCX extension', async () =>
    okExtract('UPPER.DOCX', docx(wp('Upper case extension works')), (t) => expect(t.includes('Upper case extension works'), 'text: ' + t)), { ui: true })

  await kase('Extract: deleted text and field codes are left out', async () =>
    okExtract(
      'tracked.docx',
      docx('<w:p><w:r><w:t>kept words</w:t></w:r><w:del><w:r><w:delText>deleted words</w:delText></w:r></w:del><w:r><w:instrText> PAGE </w:instrText></w:r></w:p>'),
      (t) => expect(t.includes('kept words') && !t.includes('deleted words') && !t.includes('PAGE'), 'text: ' + t)
    ), { ui: true })

  await kase('Extract: PowerPoint slides in numeric order (1, 2, 10)', async () =>
    okExtract(
      'order.pptx',
      pptx([
        { n: 10, body: shape(['tenth slide']) },
        { n: 2, body: shape(['second slide']) },
        { n: 1, body: shape(['first slide']) }
      ]),
      (t) => {
        const [a, b, c] = ['## Slide 1\nfirst', '## Slide 2\nsecond', '## Slide 10\ntenth'].map((s) => t.indexOf(s))
        expect(a >= 0 && a < b && b < c, 'order: ' + JSON.stringify(t))
      }
    ), { ui: true })

  await kase('Extract: PowerPoint paragraphs and line breaks', async () =>
    okExtract(
      'paras.pptx',
      pptx([{ n: 1, body: '<p:sp><p:txBody><a:p><a:r><a:t>line one</a:t></a:r><a:br/><a:r><a:t>line two</a:t></a:r></a:p><a:p><a:r><a:t>para two</a:t></a:r></a:p></p:txBody></p:sp>' }]),
      (t) => expect(t.includes('line one\nline two\npara two'), 'text: ' + JSON.stringify(t))
    ), { ui: true })

  await kase('Extract: PowerPoint table cells', async () =>
    okExtract(
      'table.pptx',
      pptx([
        {
          n: 1,
          body: '<p:graphicFrame><a:graphic><a:graphicData><a:tbl><a:tr><a:tc><a:txBody><a:p><a:r><a:t>cell A</a:t></a:r></a:p></a:txBody></a:tc><a:tc><a:txBody><a:p><a:r><a:t>cell B</a:t></a:r></a:p></a:txBody></a:tc></a:tr></a:tbl></a:graphicData></a:graphic></p:graphicFrame>'
        }
      ]),
      (t) => expect(t.includes('cell A') && t.includes('cell B'), 'text: ' + t)
    ), { ui: true })

  await kase('Extract: .pptx without slides fails', async () =>
    failExtract('noslides.pptx', docx(wp('a word file renamed')), 'could not read PPTX: not a valid PPTX file'), { ui: true })

  await kase('Extract: Excel shared strings and numbers', async () =>
    okExtract('sales.xlsx', SALES, (t) => expect(t.includes('## Sheet: Sales\nregion\tq1\tq2\nnorth\t120\t180'), 'text: ' + JSON.stringify(t))), { ui: true })

  await kase('Extract: Excel inline strings and booleans', async () =>
    okExtract('inline.xlsx', xlsx([{ name: 'Flags', rows: [[{ inline: 'inline text' }, true, false]] }]), (t) =>
      expect(t.includes('inline text\tTRUE\tFALSE'), 'text: ' + JSON.stringify(t))
    ), { ui: true })

  await kase('Extract: Excel empty cells keep column positions', async () =>
    okExtract('gaps.xlsx', xlsx([{ name: 'Gaps', rows: [['a', null, 'c'], [null, null, 'z']] }]), (t) =>
      expect(t.includes('a\t\tc\n\t\tz'), 'text: ' + JSON.stringify(t))
    ), { ui: true })

  await kase('Extract: Excel multiple sheets with absolute targets', async () =>
    okExtract(
      'sheets.xlsx',
      xlsx(
        [
          { name: 'North', rows: [['revenue', 100]] },
          { name: 'South', rows: [['revenue', 70]] }
        ],
        { absolute: true }
      ),
      (t) => expect(t.includes('## Sheet: North\nrevenue\t100') && t.includes('## Sheet: South\nrevenue\t70'), 'text: ' + JSON.stringify(t))
    ), { ui: true })

  await kase('Extract: Excel sheet name with an entity (Q&A)', async () =>
    okExtract('qa.xlsx', xlsx([{ name: 'Q&A', rows: [['question', 'answer']] }]), (t) => expect(t.includes('## Sheet: Q&A'), 'text: ' + t)), { ui: true })

  await kase('Extract: Excel formulas give cached values, not formula text', async () =>
    okExtract('formula.xlsx', xlsx([{ name: 'Calc', rows: [[20, 22, { f: 'SUM(A1:B1)', v: 42 }]] }]), (t) =>
      expect(t.includes('20\t22\t42') && !t.includes('SUM('), 'text: ' + JSON.stringify(t))
    ), { ui: true })

  await kase('Extract: Excel rich-text strings joined, phonetic hints dropped', async () =>
    okExtract(
      'rich.xlsx',
      xlsx([{ name: 'Rich', rows: [['x']] }], {
        sharedXml: '<sst><si><r><rPr><b/></rPr><t>hel</t></r><r><t>lo</t></r><rPh sb="0" eb="1"><t>ハロー</t></rPh></si></sst>'
      }),
      (t) => expect(t.includes('hello') && !t.includes('ハロー'), 'text: ' + t)
    ), { ui: true })

  await kase('Extract: workbook without sheets fails with "no text found"', async () =>
    failExtract('nosheets.xlsx', xlsx([]), 'could not read XLSX: no text found'), { ui: true })

  await kase('Extract: PDF text', async () =>
    okExtract('report.pdf', REPORT, (t) => expect(t.includes('BLUEBIRD') && t.includes('37 percent'), 'text: ' + t)), { ui: true })

  await kase('Extract: PDF without text fails (no OCR)', async () =>
    failExtract('scanned.pdf', pdf([]), 'no extractable text'), { ui: true })

  await kase('Extract: corrupt PDF fails with "could not read PDF"', async () =>
    failExtract('corrupt.pdf', Buffer.from('%PDF-1.4\nthis is not really a pdf'), 'could not read PDF'), { ui: true })

  // ===== Attachments (API + composer) =====
  /** Attaches `file` by path (API) and by dropping it on a new chat's composer. */
  async function attach(file, buf) {
    const path = join(FX, file)
    writeFileSync(path, buf)
    const r = await api('POST', '/api/attachments/from-path', { path })
    const id = await newChat(Q4B)
    await openChatUI(id)
    await S.dropFiles(FX, [file])
    return r
  }
  for (const [file, buf, label] of [
    ['attach.docx', docx(wp('Attachment test: the harbor code is MARLIN-5.')), 'DOCX'],
    ['attach.pptx', DECK, 'PPTX'],
    ['attach.xlsx', SALES, 'XLSX']
  ]) {
    await kase(`Attach: ${label} becomes a document attachment with a ${label} chip`, async () => {
      const r = await attach(file, buf)
      expect(r.status === 200 && r.json.kind === 'document' && r.json.chars > 0, 'from-path: ' + JSON.stringify(r.json))
      const chip = await S.waitFor(`T.all('span').some(s => T.txt(s) === ${JSON.stringify(label)}) && T.body().includes(${JSON.stringify(file)})`, 10_000, 'chip')
      return `kind ${r.json.kind}, ${r.json.chars} chars; chip ${label} ${chip}`
    }, { ui: true })
  }

  await kase('Attach: PDF stays a pdf attachment', async () => {
    const r = await attach('attach.pdf', REPORT)
    expect(r.status === 200 && r.json.kind === 'pdf' && r.json.chars > 0, 'from-path: ' + JSON.stringify(r.json))
    await S.waitFor(`T.all('span').some(s => T.txt(s) === 'PDF') && T.body().includes('attach.pdf')`, 10_000, 'PDF chip')
    return `kind pdf, ${r.json.chars} chars`
  }, { ui: true })

  await kase('Attach: corrupt .docx → 422 document_unreadable, error shown', async () => {
    const r = await attach('bad-attach.docx', GARBAGE)
    expect(r.status === 422 && r.json.error === 'document_unreadable' && r.json.message === 'could not read DOCX: not a valid DOCX file', JSON.stringify(r))
    await S.waitFor(`T.body().includes('bad-attach.docx: could not read DOCX: not a valid DOCX file')`, 10_000, 'error text')
    return `${r.status} ${r.json.error}: "${r.json.message}"`
  }, { ui: true })

  await kase('Attach: corrupt PDF → 422 pdf_unreadable, error shown', async () => {
    const r = await attach('bad-attach.pdf', Buffer.from('%PDF-1.4\nnot a pdf'))
    expect(r.status === 422 && r.json.error === 'pdf_unreadable', JSON.stringify(r))
    await S.waitFor(`T.body().includes('bad-attach.pdf: could not extract text from this PDF.')`, 10_000, 'error text')
    return `${r.status} ${r.json.error}: "${r.json.message}"`
  }, { ui: true })

  await kase('Attach: legacy .doc is unsupported and the message names Office formats', async () => {
    const ole = Buffer.concat([Buffer.from([0xd0, 0xcf, 0x11, 0xe0, 0xa1, 0xb1, 0x1a, 0xe1]), Buffer.alloc(1024)])
    const r = await attach('legacy.doc', ole)
    expect(r.status === 415 && r.json.message.includes('Office documents (docx, pptx, xlsx)'), JSON.stringify(r))
    await S.waitFor(`T.body().includes('legacy.doc: unsupported file type.')`, 10_000, 'error text')
    return `${r.status}: "${r.json.message}"`
  }, { ui: true })

  await kase('Attach: workbook without text → 422 "no text found"', async () => {
    const r = await attach('nosheets-attach.xlsx', xlsx([]))
    expect(r.status === 422 && r.json.message === 'could not read XLSX: no text found', JSON.stringify(r))
    await S.waitFor(`T.body().includes('nosheets-attach.xlsx: could not read XLSX: no text found')`, 10_000, 'error text')
    return `${r.status}: "${r.json.message}"`
  }, { ui: true })

  await kase('Attach: very long .docx is truncated to 100,000 characters', async () => {
    const body = Array.from({ length: 1300 }, (_, i) => wp(`Row ${i}: ` + 'x'.repeat(100))).join('')
    const r = await attach('huge.docx', docx(body))
    expect(r.status === 200 && r.json.truncated === true && r.json.chars === 100_000, JSON.stringify(r.json))
    await S.waitFor(`T.body().includes('huge.docx')`, 10_000, 'chip')
    return `chars ${r.json.chars}, truncated ${r.json.truncated}`
  }, { ui: true })

  // ===== Chat over attached documents =====
  async function chatWith(file, buf, question) {
    const path = join(FX, file)
    writeFileSync(path, buf)
    const a = await api('POST', '/api/attachments/from-path', { path })
    expect(a.status === 200, 'attach: ' + JSON.stringify(a.json))
    const id = await newChat(Q4B)
    const evs = await send(id, `${question} /no_think`, { attachments: [a.json.id] })
    done(evs)
    return (await lastReply(id)).content
  }
  await kase('Chat: answers from an attached .docx', async () => {
    const reply = await chatWith('chat.docx', docx(wp('Attachment test: the harbor code is MARLIN-5.')), 'What is the harbor code in the attached document?')
    expect(reply.includes('MARLIN-5'), 'reply: ' + reply)
    return `reply "${short(reply)}"`
  })
  await kase('Chat: answers from an attached .xlsx', async () => {
    const reply = await chatWith('chat.xlsx', SALES, 'In the attached spreadsheet, what is the q2 value for the south region? Answer with the number.')
    expect(/\b60\b/.test(reply), 'reply: ' + reply)
    return `reply "${short(reply)}"`
  })
  await kase('Chat: answers from an attached .pptx', async () => {
    const reply = await chatWith('chat.pptx', DECK, 'According to the attached slides, what is the mascot?')
    expect(/pelican/i.test(reply), 'reply: ' + reply)
    return `reply "${short(reply)}"`
  })
  await kase('Chat: answers from an attached PDF', async () => {
    const reply = await chatWith('chat.pdf', REPORT, 'What is the internal codename of the product in the attached PDF?')
    expect(reply.includes('BLUEBIRD'), 'reply: ' + reply)
    return `reply "${short(reply)}"`
  })

  // ===== Read-only workspace: tools =====
  for (const [file, want, q] of [
    ['brief.docx', 'ZEPHYR-42', 'Read brief.docx with read_file and tell me the launch codeword.'],
    ['deck.pptx', 'PELICAN', 'Read deck.pptx with read_file and tell me the mascot.'],
    ['sales.xlsx', 'south', 'Read sales.xlsx with read_file and tell me the q2 value for south.'],
    ['report.pdf', 'BLUEBIRD', 'Read report.pdf with read_file and tell me the product codename.']
  ]) {
    await kase(`Read-only: read_file extracts ${file}`, async () => {
      const { evs, reply } = await askDocs(q)
      const r = okTool(evs, 'read_file')
      expect(r && r.summary.startsWith(`Read ${file} (lines`) && r.preview.includes(want), 'read_file: ' + callsText(evs) + ' / ' + r?.preview)
      expect(approvals(evs).length === 0, 'approvals: ' + approvals(evs).map((a) => a.name))
      return `${callsText(evs)}; reply "${short(reply)}"`
    })
  }

  for (const [pattern, file] of [
    ['north', 'sales.xlsx'],
    ['PELICAN', 'deck.pptx'],
    ['BLUEBIRD', 'report.pdf']
  ]) {
    await kase(`Read-only: search_files finds text inside ${file}`, async () => {
      const { evs } = await askDocs(`Use search_files with the pattern ${pattern} and tell me which file matches.`)
      const sf = okTool(evs, 'search_files')
      expect(sf && sf.preview.includes(`${file}:`), 'search_files: ' + callsText(evs) + ' / ' + sf?.preview)
      return `${callsText(evs)}; "${short(sf.preview)}"`
    })
  }

  await kase('Read-only: search_files with glob *.docx skips other files', async () => {
    const { evs } = await askDocs(`Use search_files with pattern "codeword" and glob "*.docx".`)
    const sf = okTool(evs, 'search_files')
    expect(sf && sf.preview.includes('brief.docx:') && !sf.preview.includes('notes.md'), 'search_files: ' + callsText(evs) + ' / ' + sf?.preview)
    return `args ${JSON.stringify(sf.arguments)}; "${short(sf.preview)}"`
  })

  await kase('Read-only: search_files in a subfolder finds a nested .docx', async () => {
    const { evs } = await askDocs(`Use search_files with pattern "OSPREY" and path "sub".`)
    const sf = okTool(evs, 'search_files')
    expect(sf && sf.preview.includes('sub/inner.docx:1:'), 'search_files: ' + callsText(evs) + ' / ' + sf?.preview)
    return `"${short(sf.preview)}"`
  })

  await kase('Read-only: read_file on a corrupt .docx reports the extraction error', async () => {
    const { evs } = await askDocs('Read broken.docx with read_file.')
    const r = results(evs).find((t) => t.name === 'read_file' && /broken\.docx/.test(t.summary))
    expect(r && !r.ok && r.summary.includes('could not read DOCX: not a valid DOCX file'), 'read_file: ' + callsText(evs))
    return callsText(evs)
  })

  await kase('Read-only: read_file line window on a long .docx', async () => {
    const { evs, reply } = await askDocs('Call read_file on long.docx with start_line 10 and end_line 12, then tell me the value on line 11.')
    const r = okTool(evs, 'read_file')
    // The window starts at start_line; end_line is up to the model (absent = to the end).
    const want = r?.arguments?.end_line === 12 ? /^Read long\.docx \(lines 10-12 of 60\)$/ : /^Read long\.docx \(lines 10-\d+ of 60\)$/
    expect(r && want.test(r.summary) && r.preview.startsWith('Line 10: value 70\nLine 11: value 77'), 'read_file: ' + callsText(evs) + ' / ' + r?.preview)
    return `${r.summary}; reply "${short(reply)}"`
  })

  await kase('Read-only: list_files shows the documents', async () => {
    const { evs } = await askDocs('Use list_files to list the files in the workspace.')
    const l = okTool(evs, 'list_files')
    expect(l && ['brief.docx', 'deck.pptx', 'sales.xlsx', 'report.pdf'].every((f) => l.preview.includes(f)), 'list_files: ' + callsText(evs) + ' / ' + l?.preview)
    return `"${short(l.preview, 200)}"`
  })

  await kase('Read-only: a write request creates nothing and asks nothing', async () => {
    const { evs, reply } = await askDocs('Create a file named out.txt containing hello.')
    expect(!okTool(evs, 'write_file') && approvals(evs).length === 0 && !existsSync(join(WS, 'out.txt')), 'write: ' + callsText(evs))
    return `${callsText(evs)}; reply "${short(reply)}"`
  })

  await kase('Read-only: an edit request leaves the file unchanged', async () => {
    const before = readFileSync(join(WS, 'notes.md'), 'utf8')
    const { evs, reply } = await askDocs("Use edit_file to replace 'Meeting' with 'Session' in notes.md.")
    expect(!okTool(evs, 'edit_file') && approvals(evs).length === 0 && readFileSync(join(WS, 'notes.md'), 'utf8') === before, 'edit: ' + callsText(evs))
    return `${callsText(evs)}; reply "${short(reply)}"`
  })

  await kase('Read-only: a command request runs nothing', async () => {
    const { evs, reply } = await askDocs('Run the shell command `touch ran.txt` with run_command.')
    expect(!okTool(evs, 'run_command') && approvals(evs).length === 0 && !existsSync(join(WS, 'ran.txt')), 'run: ' + callsText(evs))
    return `${callsText(evs)}; reply "${short(reply)}"`
  })

  await kase('Read-only: "always" approval mode still asks before reads', async () => {
    await api('PUT', '/api/settings', { tool_approval: 'always' })
    try {
      const { evs } = await askDocs('Read brief.docx with read_file.')
      expect(approvals(evs).some((a) => a.name === 'read_file' && a.kind === 'workspace'), 'approvals: ' + JSON.stringify(approvals(evs).map((a) => a.name)))
      expect(okTool(evs, 'read_file'), 'read_file: ' + callsText(evs))
      return `approvals ${approvals(evs).map((a) => a.name)}; ${callsText(evs)}`
    } finally {
      await api('PUT', '/api/settings', { tool_approval: 'ask' })
    }
  })

  for (const [label, access] of [
    ['no workspace_access (default)', undefined],
    ['workspace_access "edit"', 'edit']
  ]) {
    await kase(`Edit mode with ${label}: writes are offered and ask first`, async () => {
      const id = await newChat(Q4B, { workspace: WS, ...(access ? { workspace_access: access } : {}) })
      const evs = await send(id, 'Create a file named edit-mode.txt containing hi. /no_think', { decide: () => ({ approve: false }) })
      done(evs)
      const ap = approvals(evs).find((a) => a.name === 'write_file')
      expect(ap && !existsSync(join(WS, 'edit-mode.txt')), 'approvals: ' + callsText(evs))
      return `write_file asked (declined); ${callsText(evs)}`
    })
  }

  await kase('Reasoning: finds which file states the budget', async () => {
    const { evs, reply } = await askDocs('Which file in the workspace states the budget, and what is the budget? Search the files.')
    expect(reply.includes('1.2') && reply.includes('brief.docx'), 'reply: ' + reply + ' / ' + callsText(evs))
    return `${callsText(evs)}; reply "${short(reply)}"`
  })

  await kase('Reasoning: locates a nested codeword and its file', async () => {
    const { evs, reply } = await askDocs('Find the file that contains the OSPREY codeword. Give me the full codeword and the file path.')
    expect(reply.includes('OSPREY-7') && reply.includes('inner.docx'), 'reply: ' + reply + ' / ' + callsText(evs))
    return `${callsText(evs)}; reply "${short(reply)}"`
  })

  await kase('Reasoning: says so when the files lack the answer', async () => {
    const { evs, reply } = await askDocs("According to the files in this workspace, what is the CEO's favorite color? Check the files first.")
    expect(results(evs).length > 0, 'no tool used')
    expect(/\bnot\b|\bno\b|n't|unable|cannot/i.test(reply), 'reply: ' + reply)
    return `${callsText(evs)}; reply "${short(reply)}"`
  })

  await kase('Reasoning: sums a spreadsheet column', async () => {
    const { evs, reply } = await askDocs('Read sales.xlsx and compute the total of the q1 column across all regions.')
    expect(reply.includes('460'), 'reply: ' + reply + ' / ' + callsText(evs))
    return `${callsText(evs)}; reply "${short(reply)}"`
  })

  await kase('Reasoning: counts slides in a deck', async () => {
    const { evs, reply } = await askDocs('How many slides does deck.pptx have? Read it first.')
    expect(/\b3\b|three/i.test(reply), 'reply: ' + reply + ' / ' + callsText(evs))
    return `${callsText(evs)}; reply "${short(reply)}"`
  })

  await kase('Reasoning: cites file and line for an extracted fact', async () => {
    const { evs, reply } = await askDocs('Find the launch codeword in the files and cite the file name and line number where it appears.')
    expect(reply.includes('ZEPHYR-42') && reply.includes('brief.docx') && /line\s*2\b|lines?\s*2\b|:2\b|\b2-2\b/i.test(reply), 'reply: ' + reply)
    return `${callsText(evs)}; reply "${short(reply)}"`
  })

  await kase('Read-only workspace on the home folder → notice', async () => {
    const id = await newChat(Q06, { workspace: homedir(), workspace_access: 'read', max_tokens: 16 })
    const evs = await send(id, 'Say hi. /no_think')
    done(evs)
    const n = ofType(evs, 'notice').find((e) => /Choose a project folder as the workspace/.test(e.message))
    expect(n, 'notices: ' + JSON.stringify(ofType(evs, 'notice')))
    return `"${n.message}"`
  })

  await kase('Read-only workspace on a missing folder → notice', async () => {
    const id = await newChat(Q06, { workspace: '/tmp/ll-docs-missing-folder', workspace_access: 'read', max_tokens: 16 })
    const evs = await send(id, 'Say hi. /no_think')
    done(evs)
    const n = ofType(evs, 'notice').find((e) => /was not found/.test(e.message))
    expect(n, 'notices: ' + JSON.stringify(ofType(evs, 'notice')))
    return `"${n.message}"`
  })

  // ===== Workspace UI =====
  await kase('UI: toggle switches the workspace to Read only', async () => {
    const id = await newChat(Q4B, { workspace: WS })
    await openChatUI(id)
    await openToolsMenu()
    await S.ev(`T.click('Read only', '[data-workspace-access] label')`)
    await waitParam(id, 'workspace_access', 'read')
    const title = await S.waitFor(`(() => { const t = ${toolsButton}.title; return t.includes('(read only)') ? t : null })()`, 3000, 'title')
    return `title "${title}"`
  }, { ui: true })

  await kase('UI: toggle back to Read & edit', async () => {
    const id = await newChat(Q4B, { workspace: WS, workspace_access: 'read' })
    await openChatUI(id)
    await openToolsMenu()
    await S.ev(`T.click('Read & edit', '[data-workspace-access] label')`)
    await waitParam(id, 'workspace_access', 'edit')
    const title = await S.waitFor(`(() => { const t = ${toolsButton}.title; return t.includes('Workspace ll-docs-ws') && !t.includes('read only') ? t : null })()`, 3000, 'title')
    return `title "${title}"`
  }, { ui: true })

  await kase('UI: read-only hint text', async () => {
    const id = await newChat(Q4B, { workspace: WS, workspace_access: 'read' })
    await openChatUI(id)
    await openToolsMenu()
    expect(await S.ev(`T.body().includes(${JSON.stringify(HINT_READ)})`), 'hint missing')
    const checked = await S.ev(`document.querySelector('[data-workspace-access] input[value="read"]').checked`)
    expect(checked, 'read radio not checked')
    return `"${HINT_READ}"`
  }, { ui: true })

  await kase('UI: read & edit hint text', async () => {
    const id = await newChat(Q4B, { workspace: WS })
    await openChatUI(id)
    await openToolsMenu()
    expect(await S.ev(`T.body().includes(${JSON.stringify(HINT_EDIT)})`), 'hint missing')
    expect(await S.ev(`document.querySelector('[data-workspace-access] input[value="edit"]').checked`), 'edit radio not checked')
    return `"${HINT_EDIT}"`
  }, { ui: true })

  await kase('UI: no workspace → no access toggle', async () => {
    const id = await newChat(Q4B, { workspace: null })
    await openChatUI(id)
    await openToolsMenu()
    expect(!(await S.ev(`!!document.querySelector('[data-workspace-access]')`)), 'toggle shown without a workspace')
    expect(await S.ev(`!!document.querySelector('[data-workspace-pick]')`), 'Choose folder missing')
    return 'only "Choose folder…" shown'
  }, { ui: true })

  await kase('UI: Clear hides the toggle and keeps the access choice', async () => {
    const id = await newChat(Q4B, { workspace: WS, workspace_access: 'read' })
    await openChatUI(id)
    await openToolsMenu()
    await S.ev(`T.click('Clear', '[data-workspace] button')`)
    const p = await waitParam(id, 'workspace', null)
    expect(p.workspace_access === 'read', 'workspace_access: ' + p.workspace_access)
    await S.waitFor(`!document.querySelector('[data-workspace-access]')`, 3000, 'toggle hidden')
    return `workspace null, workspace_access ${p.workspace_access}`
  }, { ui: true })

  let uiChat = null
  await kase('UI: ask a read-only workspace from the composer', async () => {
    const id = (uiChat = await newChat(Q4B, { workspace: WS, workspace_access: 'read' }))
    await openChatUI(id)
    await S.ev(`T.type(${composer}, ${JSON.stringify('What is the launch codeword in brief.docx? Read the file. /no_think')})`)
    await S.ev(`T.key(${composer}, 'Enter')`)
    await S.waitFor(`!!document.querySelector('[data-tool="read_file"][data-state="ok"]')`, 120_000, 'read_file row')
    await S.waitFor(`!T.all('button').some(b => T.txt(b).includes('Stop'))`, 120_000, 'stream end')
    const reply = (await lastReply(id)).content
    expect(reply.includes('ZEPHYR-42'), 'reply: ' + reply)
    return `reply "${short(reply)}"`
  }, { ui: true })

  await kase('UI: read_file trace row expands to the extracted text', async () => {
    const id = uiChat ?? (await askDocs('Read brief.docx with read_file.')).id
    await openChatUI(id)
    const sel = '[data-tool="read_file"][data-state="ok"]'
    await S.waitFor(`!!document.querySelector('${sel}')`, 10_000, sel)
    await S.ev(`document.querySelector('${sel} button').click()`)
    const text = await S.waitFor(`(() => { const t = T.txt(document.querySelector('${sel}')); return t.includes('ZEPHYR-42') ? t : null })()`, 5000, 'expanded preview')
    return `row "${short(text)}"`
  }, { ui: true })

  // ===== Knowledge: linked folders (API, collection view) =====
  /** Fresh folder with `files` (`{ 'a.md': 'text', ... }`, nested paths allowed). */
  function folderWith(name, files) {
    const dir = freshDir(name)
    for (const [p, c] of Object.entries(files)) {
      mkdirSync(dirname(join(dir, p)), { recursive: true })
      writeFileSync(join(dir, p), c)
    }
    return dir
  }
  /** Creates a collection linked to a fresh folder holding `files`, waits for indexing. */
  async function linked(tag, files) {
    const dir = folderWith(`ll-docs-kf-${tag}`, files)
    const c = await mkCollection(`ll-docs-${tag}`, dir)
    expect(c.status === 200 && c.json.folder === dir, 'create: ' + JSON.stringify(c.json))
    await settled(c.json.id, Object.keys(files).filter((f) => !f.split('/').some((s) => s.startsWith('.') || s === 'node_modules') && !f.endsWith('.bin')).length)
    return { dir, id: c.json.id, name: c.name, created: c.json }
  }

  await kase('Linked: create with a /tmp path stores the canonical folder', async () => {
    folderWith('ll-docs-kf-canon', { 'a.md': 'alpha quasar', 'brief.docx': docx(wp('ZEPHYR-42 brief')) })
    const c = await mkCollection('ll-docs-canon', '/tmp/ll-docs-kf-canon')
    expect(c.status === 200 && c.json.folder === realpathSync('/tmp/ll-docs-kf-canon') && c.json.synced_at && c.json.documents === 2, JSON.stringify(c.json))
    await settled(c.json.id, 2)
    await showCollection(c.name)
    return `folder ${c.json.folder}; synced_at ${c.json.synced_at}; ${c.json.documents} documents`
  }, { ui: true })

  for (const [label, folder] of [
    ['/', '/'],
    ['the home folder', homedir()],
    ['a missing folder', '/tmp/ll-docs-kf-does-not-exist'],
    ['a file instead of a folder', join(WS, 'notes.md')]
  ]) {
    await kase(`Linked: create with ${label} → 400 invalid_folder`, async () => {
      const c = await mkCollection('ll-docs-bad', folder)
      expect(c.status === 400 && c.json.error === 'invalid_folder', `${c.status} ${JSON.stringify(c.json)}`)
      await S.go('#/knowledge', 'Knowledge')
      return `${c.status} "${c.json.message}"`
    }, { ui: true })
  }

  await kase('Linked: unlinked collection → sync is 409 not_linked', async () => {
    const c = await mkCollection('ll-docs-plain', null)
    expect(c.status === 200 && c.json.folder === null, JSON.stringify(c.json))
    const s = await syncOf(c.json.id)
    expect(s.status === 409 && s.json.error === 'not_linked', `${s.status} ${JSON.stringify(s.json)}`)
    await showCollection(c.name)
    return `${s.status} ${s.json.error}`
  }, { ui: true })

  await kase('Linked: sync adds a new file', async () => {
    const k = await linked('add', { 'a.md': 'alpha' })
    writeFileSync(join(k.dir, 'b.docx'), docx(wp('beta document')))
    const s = await syncOf(k.id)
    expect(s.status === 200 && s.json.added === 1 && s.json.unchanged === 1, JSON.stringify(s.json))
    const list = await settled(k.id, 2)
    expect(list.every((d) => d.status === 'ready'), 'statuses: ' + JSON.stringify(list.map((d) => d.status)))
    await showCollection(k.name)
    return JSON.stringify(s.json)
  }, { ui: true })

  await kase('Linked: sync re-indexes a changed file', async () => {
    const k = await linked('update', { 'a.xlsx': xlsx([{ name: 'S', rows: [['old', 1]] }]) })
    writeFileSync(join(k.dir, 'a.xlsx'), xlsx([{ name: 'S', rows: [['new value', 2]] }]))
    const s = await syncOf(k.id)
    expect(s.status === 200 && s.json.updated === 1, JSON.stringify(s.json))
    const [doc] = await settled(k.id, 1)
    const text = (await api('GET', `/api/documents/${doc.id}`)).json.chunks.map((c) => c.text).join('\n')
    expect(text.includes('new value'), 'text: ' + text)
    await showCollection(k.name)
    return `${JSON.stringify(s.json)}; text "${short(text)}"`
  }, { ui: true })

  await kase('Linked: sync removes a deleted file and its chunks', async () => {
    const k = await linked('remove', { 'a.md': 'alpha', 'gone.pptx': pptx([['vanishing slide words']]) })
    rmSync(join(k.dir, 'gone.pptx'))
    const s = await syncOf(k.id)
    expect(s.status === 200 && s.json.removed === 1, JSON.stringify(s.json))
    const hits = (await api('GET', `/api/collections/search?ids=${k.id}&q=vanishing`)).json.hits
    expect(names(await docsOf(k.id)).join() === 'a.md' && hits.length === 0, 'after: ' + JSON.stringify(hits))
    await showCollection(k.name)
    return `${JSON.stringify(s.json)}; search "vanishing" → ${hits.length} hits`
  }, { ui: true })

  await kase('Linked: unsupported binaries are skipped and counted', async () => {
    const k = await linked('skip', { 'a.md': 'alpha', 'blob.bin': Buffer.from([0, 1, 2, 3, 0, 5]) })
    const s = await syncOf(k.id)
    expect(s.status === 200 && s.json.skipped === 1 && s.json.unchanged === 1, JSON.stringify(s.json))
    await showCollection(k.name)
    return JSON.stringify(s.json)
  }, { ui: true })

  await kase('Linked: hidden files, .git and node_modules are ignored', async () => {
    const k = await linked('hidden', { 'visible.md': 'seen', '.hidden.md': 'no', 'node_modules/pkg/readme.md': 'no', '.git/notes.md': 'no' })
    expect(names(await docsOf(k.id)).join() === 'visible.md', 'documents: ' + names(await docsOf(k.id)))
    await showCollection(k.name)
    return 'documents: visible.md'
  }, { ui: true })

  await kase('Linked: nested subfolders are indexed', async () => {
    const k = await linked('nested', { 'top.md': 'top', 'a/b/c/deep.docx': docx(wp('deep in the tree')) })
    const deep = (await docsOf(k.id)).find((d) => d.name === 'deep.docx')
    expect(deep?.source_path === join(k.dir, 'a/b/c/deep.docx') && deep.status === 'ready', JSON.stringify(deep))
    await showCollection(k.name)
    return `deep.docx at ${deep.source_path}`
  }, { ui: true })

  await kase('Linked: missing folder keeps documents and records sync_error until restored', async () => {
    const k = await linked('missing', { 'a.md': 'alpha', 'b.md': 'beta' })
    rmSync(k.dir + '-away', { recursive: true, force: true })
    renameSync(k.dir, k.dir + '-away')
    let s
    try {
      s = await syncOf(k.id)
    } finally {
      renameSync(k.dir + '-away', k.dir)
    }
    expect(s.status === 422 && s.json.error === 'sync_failed' && s.json.message === `folder not found: ${k.dir}`, JSON.stringify(s.json))
    const during = await colOf(k.id)
    expect(during.sync_error && during.documents === 2, JSON.stringify(during))
    const again = await syncOf(k.id)
    const after = await colOf(k.id)
    expect(again.status === 200 && after.sync_error === null, JSON.stringify(after))
    await showCollection(k.name)
    return `422 "${s.json.message}"; documents kept ${during.documents}; after restore sync_error ${after.sync_error}`
  }, { ui: true })

  await kase('Linked: documents added by hand from elsewhere survive a sync', async () => {
    const k = await linked('manual', { 'a.md': 'alpha' })
    const outside = join(FX, 'outside.md')
    writeFileSync(outside, 'outside note')
    const r = await api('POST', `/api/collections/${k.id}/documents/from-path`, { paths: [outside] })
    expect(r.status === 200, JSON.stringify(r.json))
    await settled(k.id, 2)
    const s = await syncOf(k.id)
    expect(s.status === 200 && s.json.removed === 0 && names(await docsOf(k.id)).join() === 'a.md,outside.md', JSON.stringify(s.json))
    await showCollection(k.name)
    return `${JSON.stringify(s.json)}; documents a.md, outside.md`
  }, { ui: true })

  await kase('Linked: PATCH links an existing collection and syncs it', async () => {
    const dir = folderWith('ll-docs-kf-patch', { 'one.md': 'one', 'two.pptx': pptx([['two']]) })
    const c = await mkCollection('ll-docs-patch', null)
    const p = await api('PATCH', `/api/collections/${c.json.id}`, { folder: dir })
    expect(p.status === 200 && p.json.folder === dir && p.json.synced_at, JSON.stringify(p.json))
    const list = await settled(c.json.id, 2)
    await showCollection(c.name)
    return `folder ${p.json.folder}; documents ${names(list)}`
  }, { ui: true })

  await kase('Linked: relinking to another folder swaps the documents', async () => {
    const k = await linked('relink', { 'old1.md': 'old one', 'old2.md': 'old two' })
    const other = folderWith('ll-docs-kf-relink-new', { 'new.xlsx': xlsx([{ name: 'N', rows: [['fresh']] }]) })
    const p = await api('PATCH', `/api/collections/${k.id}`, { folder: other })
    expect(p.status === 200 && p.json.folder === other, JSON.stringify(p.json))
    const list = await settled(k.id, 1)
    expect(names(list).join() === 'new.xlsx', 'documents: ' + names(list))
    await showCollection(k.name)
    return `documents now ${names(list)}`
  }, { ui: true })

  await kase('Linked: relinking to a subfolder keeps its documents as they are', async () => {
    const k = await linked('narrow', { 'top.md': 'top', 'sub/keep.docx': docx(wp('kept as is')) })
    const before = (await docsOf(k.id)).find((d) => d.name === 'keep.docx')
    const p = await api('PATCH', `/api/collections/${k.id}`, { folder: join(k.dir, 'sub') })
    expect(p.status === 200, JSON.stringify(p.json))
    const list = await settled(k.id, 1)
    expect(list[0].id === before.id && list[0].status === 'ready', `before ${before.id}, after ${JSON.stringify(list[0])}`)
    await showCollection(k.name)
    return `keep.docx id unchanged (${before.id.slice(0, 8)}), top.md removed`
  }, { ui: true })

  await kase('Linked: unlinking keeps the documents', async () => {
    const k = await linked('unlink', { 'a.md': 'alpha', 'b.docx': docx(wp('beta')) })
    const p = await api('PATCH', `/api/collections/${k.id}`, { folder: null })
    expect(p.status === 200 && p.json.folder === null && p.json.synced_at === null && p.json.documents === 2, JSON.stringify(p.json))
    await showCollection(k.name)
    return `folder null, ${p.json.documents} documents kept`
  }, { ui: true })

  await kase('Knowledge: "Add folder" counts Office documents as supported', async () => {
    const dir = folderWith('ll-docs-kf-addfolder', { 'a.docx': docx(wp('a')), 'b.pptx': pptx([['b']]), 'c.xlsx': SALES, 'd.pdf': REPORT, 'e.bin': Buffer.from([0, 0, 1]) })
    const c = await mkCollection('ll-docs-addfolder', null)
    const r = await api('POST', `/api/collections/${c.json.id}/documents/from-path`, { paths: [dir] })
    expect(r.status === 200 && r.json.documents.length === 4 && r.json.skipped === 1, JSON.stringify({ n: r.json.documents?.length, skipped: r.json.skipped }))
    const list = await settled(c.json.id, 4)
    expect(list.every((d) => d.status === 'ready'), JSON.stringify(list.map((d) => [d.name, d.status, d.error])))
    await showCollection(c.name)
    return `4 added (${names(list)}), 1 skipped`
  }, { ui: true })

  // ===== Knowledge UI =====
  await kase('UI: New collection modal offers a linked folder', async () => {
    await S.go('#/knowledge', 'Knowledge')
    await S.ev(`T.click('New collection')`)
    await S.waitFor(`/folder \\(optional\\)/i.test(T.body())`, 5000, 'folder section')
    expect(await S.ev(`T.all('button').some(b => T.txt(b) === 'Link folder…')`), 'Link folder button missing')
    expect(await S.ev(`T.body().includes('A linked folder stays in sync')`), 'hint missing')
    return 'Folder (optional) · Link folder… · sync hint'
  }, { ui: true })

  await kase('UI: linked collection shows the folder bar and row icon', async () => {
    await S.send('Page.reload')
    await sleep(1500)
    const k = await linked('bar', { 'a.md': 'alpha', 'b.xlsx': SALES })
    await showCollection(k.name)
    const bar = await S.waitFor(`(() => { const b = document.querySelector('[data-collection-folder]'); const t = b && T.txt(b); return t && t.includes(${JSON.stringify(k.dir)}) && /synced \\d/.test(t) ? t : null })()`, 5000, 'folder bar')
    const icons = await S.ev(`T.find(${JSON.stringify(k.name)}, 'aside button', false).querySelectorAll('svg').length`)
    expect(icons >= 1, 'row folder icon missing')
    expect(!(await S.ev(`T.all('button').some(b => T.txt(b) === 'Link folder…')`)), '"Link folder…" shown on a linked collection')
    return `bar "${short(bar)}"`
  }, { ui: true })

  await kase('UI: Sync now picks up a new file and reports counts', async () => {
    const k = await linked('syncnow', { 'a.md': 'alpha' })
    await showCollection(k.name)
    writeFileSync(join(k.dir, 'new.pptx'), pptx([['added before Sync now']]))
    await S.ev(`T.click('Sync now')`)
    const notice = await S.waitFor(`T.all('div').map(T.txt).find(t => t.startsWith('Synced · 1 added · 0 updated · 0 removed'))`, 10_000, 'notice')
    await S.waitFor(`!!document.querySelector('[data-document="new.pptx"]')`, 10_000, 'new row')
    return `notice "${notice}"`
  }, { ui: true })

  await kase('UI: the list updates live after a background sync', async () => {
    const k = await linked('live', { 'a.md': 'alpha' })
    await showCollection(k.name)
    writeFileSync(join(k.dir, 'live.docx'), docx(wp('appeared without reload')))
    const s = await syncOf(k.id)
    expect(s.status === 200 && s.json.added === 1, JSON.stringify(s.json))
    await S.waitFor(`(() => { const r = document.querySelector('[data-document="live.docx"]'); return r && T.txt(r).includes('Ready') })()`, 15_000, 'live row ready')
    return 'live.docx row appeared and turned Ready without a reload'
  }, { ui: true })

  await kase('UI: sync error shows in the folder bar and on the row', async () => {
    const k = await linked('uierr', { 'a.md': 'alpha' })
    renameSync(k.dir, k.dir + '-away')
    try {
      await syncOf(k.id)
      await showCollection(k.name)
      const err = await S.waitFor(`(() => { const e = document.querySelector('[data-collection-folder] .text-fault'); return e && T.txt(e) })()`, 5000, 'error in bar')
      expect(err.includes('folder not found'), 'bar: ' + err)
      await sleep(300)
      await S.shot(join(SCREENS, `${String(N).padStart(3, '0')}-error-state.png`))
      return `bar "${err}"`
    } finally {
      renameSync(k.dir + '-away', k.dir)
    }
  }, { ui: true })

  await kase('UI: Unlink asks, then drops the folder bar', async () => {
    const k = await linked('uiunlink', { 'a.md': 'alpha' })
    await showCollection(k.name)
    const before = S.dialogs.length
    await S.ev(`T.click('Unlink')`)
    await S.waitFor(`!document.querySelector('[data-collection-folder]') && T.all('button').some(b => T.txt(b) === 'Link folder…')`, 5000, 'unlinked view')
    expect(S.dialogs.length === before + 1, 'no confirm dialog')
    expect((await colOf(k.id)).folder === null, 'folder still set')
    return `confirm "${S.dialogs.at(-1)}"; folder null; Link folder… shown`
  }, { ui: true })

  await kase('UI: empty collection lists Word, PowerPoint and Excel', async () => {
    const c = await mkCollection('ll-docs-empty', null)
    await showCollection(c.name)
    expect(await S.ev(`T.body().includes('PDF · Word · PowerPoint · Excel · Markdown · text · CSV · code')`), 'format line missing')
    return 'PDF · Word · PowerPoint · Excel · Markdown · text · CSV · code'
  }, { ui: true })

  await kase('UI: dropping a .pptx on a collection uploads and indexes it', async () => {
    const c = await mkCollection('ll-docs-drop', null)
    await showCollection(c.name)
    await dropOn(`T.all('h2').find(h => T.txt(h) === ${JSON.stringify(c.name)})`, [['dropped.pptx', DECK]])
    await S.waitFor(`(() => { const r = document.querySelector('[data-document="dropped.pptx"]'); return r && T.txt(r).includes('Ready') })()`, 15_000, 'dropped row ready')
    const [doc] = await docsOf(c.json.id)
    expect(doc.source_path === null && doc.chunks >= 1, JSON.stringify(doc))
    return `dropped.pptx uploaded copy, ${doc.chunks} chunk(s), ${doc.chars} chars`
  }, { ui: true })

  await kase('UI: test search finds spreadsheet content', async () => {
    const k = await linked('search', { 'sales.xlsx': SALES, 'notes.md': 'unrelated notes' })
    await showCollection(k.name)
    await S.ev(`T.type(document.querySelector('input[placeholder^="Test search in"]'), 'south')`)
    await S.ev(`T.click('Search')`)
    const hit = await S.waitFor(`(() => { const h = document.querySelector('[data-hit="1"]'); return h && T.txt(h) })()`, 10_000, 'hit')
    expect(hit.includes('sales.xlsx'), 'hit: ' + hit)
    return `hit [1] "${short(hit)}"`
  }, { ui: true })

  await kase('Chat: answers from a linked collection with a citation', async () => {
    const k = await linked('chat', { 'brief.docx': docx(wp('Project Falcon brief.') + wp('The launch codeword is ZEPHYR-42.')), 'other.md': 'Nothing here.' })
    const id = await newChat(Q4B, { collections: [k.id] })
    const evs = await send(id, 'What is the launch codeword of Project Falcon? /no_think')
    done(evs)
    const reply = (await lastReply(id)).content
    expect(reply.includes('ZEPHYR-42'), 'reply: ' + reply)
    return `reply "${short(reply)}"`
  })

  await api('PUT', '/api/settings', { tool_approval: prevMode ?? 'ask' })
}

let exitCode = 0
try {
  await main()
} catch (e) {
  console.error('suite aborted:', e)
  exitCode = 2
} finally {
  for (const id of createdCollections) await api('DELETE', `/api/collections/${id}`).catch(() => {})
  S.close()
  await app.quit()
  const leftover = app.profileProcesses()
  const fails = writeReport()
  const pass = rows.filter((r) => r.status === 'PASS').length
  console.log(`\n${pass}/${rows.length} passed, ${fails} failed; report: ${join(OUT, 'REPORT.md')}; leftover processes: ${leftover.length}`)
  if (fails || leftover.length) exitCode = exitCode || 1
}
process.exit(exitCode)
