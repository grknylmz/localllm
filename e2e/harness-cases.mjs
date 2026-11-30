#!/usr/bin/env node
// Live suite for the chat harness (web search, page fetch, rly browser, session notes): 54 numbered cases
// against the real Electron app, daemon, llama-server, network and (optionally) an rly session. Most cases
// drive the daemon HTTP API directly (streaming SSE); cases 41-50, 53 and 54 drive the UI through the
// Chrome DevTools Protocol.
//
//   node e2e/harness-cases.mjs [--profile <dir>] [--out <dir>] [--only 1,3,18-32]
//
// Env: RLY_SESSION=<rly session link> enables the live browser cases (34-39 and the connected parts of
// 45/46); without it those cases are reported as SKIP.
import { mkdirSync, rmSync, writeFileSync } from 'node:fs'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { deflateSync } from 'node:zlib'
import { App, Session, sleep } from './harness.mjs'

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..')
const arg = (name, dflt) => {
  const i = process.argv.indexOf(name)
  return i > 0 ? process.argv[i + 1] : dflt
}
const OUT = resolve(arg('--out', join(ROOT, 'e2e-results', 'harness')))
const PROFILE = resolve(arg('--profile', join(ROOT, 'e2e-results', 'harness-profile')))
const SCREENS = join(OUT, 'screens')
const FIX = join(OUT, 'fixtures')
const RLY = process.env.RLY_SESSION?.trim() || ''

/** `--only 1,3,5-8` → Set of case numbers (null = all). */
function parseOnly(spec) {
  if (!spec) return null
  const set = new Set()
  for (const part of spec.split(',').map((s) => s.trim()).filter(Boolean)) {
    const [a, b] = part.split('-').map(Number)
    for (let n = a; n <= (Number.isFinite(b) ? b : a); n++) set.add(n)
  }
  return set
}
const ONLY = parseOnly(arg('--only'))

rmSync(SCREENS, { recursive: true, force: true })
mkdirSync(SCREENS, { recursive: true })
mkdirSync(PROFILE, { recursive: true })
mkdirSync(FIX, { recursive: true })

const app = new App({ appDir: join(ROOT, 'app'), profile: PROFILE })
const S = new Session()
const rows = []

// ---------- models and sampling ----------
const Q06 = 'Qwen3-0.6B-GGUF Q4_K_M'
const Q4B = 'Qwen3-4B-GGUF Q4_K_M'
const VLM = 'SmolVLM-256M-Instruct-GGUF Q8_0'
const SAMPLING = { temperature: 0.2, top_k: 20, top_p: 0.9, min_p: 0, repeat_penalty: 1.0 }
const WEB = { web_search: true, browser: false }
const RUST_Q = 'What is the latest stable Rust version? Search the web and cite your sources. /no_think'

// ---------- fixtures ----------
function crc32(buf) {
  let crc = 0xffffffff
  for (const b of buf) {
    crc ^= b
    for (let k = 0; k < 8; k++) crc = crc & 1 ? (crc >>> 1) ^ 0xedb88320 : crc >>> 1
  }
  return (crc ^ 0xffffffff) >>> 0
}
function pngChunk(type, data) {
  const len = Buffer.alloc(4)
  len.writeUInt32BE(data.length)
  const td = Buffer.concat([Buffer.from(type, 'ascii'), data])
  const crc = Buffer.alloc(4)
  crc.writeUInt32BE(crc32(td))
  return Buffer.concat([len, td, crc])
}
function solidPng(w, h, [r, g, b]) {
  const ihdr = Buffer.alloc(13)
  ihdr.writeUInt32BE(w, 0)
  ihdr.writeUInt32BE(h, 4)
  ihdr[8] = 8 // bit depth
  ihdr[9] = 2 // RGB
  const row = Buffer.alloc(1 + w * 3)
  for (let x = 0; x < w; x++) row.set([r, g, b], 1 + x * 3)
  const raw = Buffer.concat(Array.from({ length: h }, () => row))
  return Buffer.concat([Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]), pngChunk('IHDR', ihdr), pngChunk('IDAT', deflateSync(raw)), pngChunk('IEND', Buffer.alloc(0))])
}
const F = {
  notes: join(FIX, 'harness-notes.md'),
  csv: join(FIX, 'harness-sales.csv'),
  huge: join(FIX, 'harness-huge.txt'),
  red: join(FIX, 'harness-red.png')
}
writeFileSync(F.notes, '# Project Kestrel notes\n\n- Kickoff: March 3\n- The secret code word is PERIWINKLE.\n- Lead engineer: Amara Okafor\n- Budget: 1.2M EUR\n')
writeFileSync(F.csv, 'region,q1,q2\nnorth,120,150\nsouth,90,110\neast,200,210\nwest,80,95\n')
writeFileSync(F.huge, 'The quick brown fox jumps over the lazy dog. '.repeat(2700)) // ~121k chars
writeFileSync(F.red, solidPng(64, 64, [255, 0, 0]))

// ---------- API helpers ----------
class Skip extends Error {}
const needRly = () => {
  if (!RLY) throw new Skip('RLY_SESSION not set')
}
let CASE_AC = new AbortController()
let lastChat = null

const api = (method, path, body) => S.api(method, path, body)
const models = async () => (await api('GET', '/api/models')).json
const M = async (name) => (await models()).find((m) => m.display_name === name)
const chats = async () => (await api('GET', '/api/chats')).json
const chatOf = async (id) => (await chats()).find((c) => c.id === id)
const msgs = async (id) => (await api('GET', `/api/chats/${id}/messages`)).json
const lastReply = async (id) => (await msgs(id)).filter((m) => m.role === 'assistant').at(-1)

/**
 * Chat title once its model-written title (async `chat.updated` after the first reply) has landed, or
 * the first-message placeholder after `timeout`.
 */
async function settledTitle(id, timeout = 15_000) {
  const first = (await msgs(id)).find((m) => m.role === 'user')
  const placeholder = [...(first?.content ?? '').trim()].slice(0, 60).join('').trim()
  const t0 = Date.now()
  let title = (await chatOf(id)).title
  while (title === placeholder && Date.now() - t0 < timeout) {
    await sleep(500)
    title = (await chatOf(id)).title
  }
  return title
}
const rlyStatus = async () => (await api('GET', '/api/integrations/rly')).json

async function waitDl(variant, source, timeout = 900_000) {
  const t0 = Date.now()
  while (Date.now() - t0 < timeout) {
    const d = (await api('GET', '/api/downloads')).json.find((d) => d.variant === variant && d.source === source)
    if (d && ['completed', 'failed'].includes(d.status)) return d
    await sleep(1000)
  }
  throw new Error(`timeout downloading ${variant}`)
}

/** Downloads through the API unless already in the library. */
async function ensureModel(source, repo, variant, name) {
  if (await M(name)) return
  console.log(`downloading ${name}…`)
  const r = await api('POST', '/api/downloads', { source, id: repo, variant_key: variant })
  if (r.status >= 400 && r.json.error !== 'already_exists') throw new Error(`download ${name}: ${JSON.stringify(r.json)}`)
  const d = await waitDl(variant, source)
  if (d.status !== 'completed') throw new Error(`download ${name}: ${d.error}`)
  if (!(await M(name))) throw new Error(`${name} not in library after download`)
}

async function preload(name, timeout = 240_000) {
  const m = await M(name)
  await api('POST', `/api/models/${m.id}/load`)
  const t0 = Date.now()
  while (Date.now() - t0 < timeout) {
    const rt = (await api('GET', '/api/runtime')).json
    if (rt.some((x) => x.model_id === m.id && x.state === 'ready')) return
    await sleep(1000)
  }
  throw new Error(`${name} did not become ready`)
}

/** Creates a chat for `modelName` with the robust sampling plus `params`; returns its id. */
async function newChat(modelName, params = {}, system) {
  const m = await M(modelName)
  if (!m) throw new Error(`model not installed: ${modelName}`)
  const c = (await api('POST', '/api/chats', { model_id: m.id })).json
  const body = { params: { ...c.params, ...SAMPLING, ...params } }
  if (system) body.system_prompt = system
  const r = await api('PATCH', `/api/chats/${c.id}`, body)
  if (r.status !== 200) throw new Error(`PATCH chat → ${r.status} ${JSON.stringify(r.json)}`)
  lastChat = c.id
  return c.id
}

/** POSTs and parses the SSE `data:` lines into events. `stopWhen(ev, events)` aborts the request. */
async function stream(path, body, { stopWhen } = {}) {
  const ac = new AbortController()
  const r = await fetch(S.info.baseUrl + path, {
    method: 'POST',
    headers: { Authorization: 'Bearer ' + S.info.token, 'Content-Type': 'application/json' },
    body: JSON.stringify(body ?? {}),
    signal: AbortSignal.any([ac.signal, CASE_AC.signal])
  })
  if (!r.ok || !(r.headers.get('content-type') || '').includes('text/event-stream')) {
    const text = await r.text()
    let json
    try {
      json = JSON.parse(text)
    } catch {
      json = text
    }
    return { status: r.status, json, events: [] }
  }
  const events = []
  const dec = new TextDecoder()
  let buf = ''
  let aborted = false
  try {
    for await (const chunk of r.body) {
      buf += dec.decode(chunk, { stream: true })
      let i
      while ((i = buf.indexOf('\n')) >= 0) {
        const line = buf.slice(0, i).replace(/\r$/, '')
        buf = buf.slice(i + 1)
        if (!line.startsWith('data:')) continue
        const data = line.slice(5).trim()
        if (!data) continue
        let ev
        try {
          ev = JSON.parse(data)
        } catch {
          continue
        }
        events.push(ev)
        if (!aborted && stopWhen?.(ev, events)) {
          aborted = true
          ac.abort()
          break
        }
      }
      if (aborted) break
    }
  } catch (e) {
    if (!aborted) throw e
  }
  return { status: r.status, events, aborted }
}

async function send(chatId, content, attachment_ids = [], opts) {
  const r = await stream(`/api/chats/${chatId}/messages`, { content, attachment_ids }, opts)
  if (r.status !== 200) throw new Error(`send → ${r.status} ${JSON.stringify(r.json)}`)
  return r
}

/** Fresh chat + one message → `{events, reply (last persisted assistant message), chatId}`. */
async function chatWith(modelName, params, text, { system, attachments = [] } = {}) {
  const chatId = await newChat(modelName, params, system)
  const { events } = await send(chatId, text, attachments)
  return { events, reply: await lastReply(chatId), chatId }
}

// ---------- evidence helpers ----------
const ofType = (evs, t) => evs.filter((e) => e.type === t)
const toolCalls = (evs) => ofType(evs, 'tool_call')
const toolResults = (evs) => ofType(evs, 'tool_result').map((e) => e.tool)
const sourcesOf = (evs) => toolResults(evs).flatMap((t) => t.sources ?? [])
const host = (u) => {
  try {
    return new URL(u).hostname.replace(/^www\./, '')
  } catch {
    return '?'
  }
}
const brief = (s, n = 100) => `"${String(s ?? '').replace(/\s+/g, ' ').trim().slice(0, n)}"`
const argText = (a) => String(a?.query ?? a?.url ?? JSON.stringify(a ?? {})).slice(0, 60)
const callsText = (evs) => toolCalls(evs).map((c) => `${c.name}(${argText(c.arguments)})`).join(', ') || 'no tools'
const hostsText = (evs) => [...new Set(sourcesOf(evs).map((s) => host(s.url)))].slice(0, 5).join(', ')
const tokText = (st) => (st ? `${st.tokens} tok @ ${Number(st.tokens_per_sec).toFixed(1)} tok/s, prompt ${st.prompt_tokens ?? '?'}` : 'no stats')

/** Throws on an `error` event or a missing `done`. */
function ok(evs) {
  const err = ofType(evs, 'error')[0]
  if (err) throw new Error('error event: ' + err.message)
  const done = ofType(evs, 'done').at(-1)
  if (!done) throw new Error('stream ended without done')
  return done
}
function expect(cond, msg) {
  if (!cond) throw new Error(msg)
}

/** Resolves a value once per run; a failed attempt is retried by the next caller. */
function once(fn) {
  let p = null
  const get = () => {
    if (!p) p = fn().catch((e) => ((p = null), Promise.reject(e)))
    return p
  }
  get.reset = () => (p = null)
  return get
}

// Shared runs reused by dependent cases (each still runs its own if invoked alone via --only).
const rustRun = once(async () => {
  const r = await chatWith(Q4B, WEB, RUST_Q)
  ok(r.events)
  return r
})
const memoryChat = once(async () => {
  const id = await newChat(Q06)
  ok((await send(id, 'My name is Zeynep and my favorite number is 42. Just say OK. /no_think')).events)
  ok((await send(id, 'What is my name and my favorite number? /no_think')).events)
  return id
})
async function rlyUp() {
  needRly()
  const st = await rlyStatus()
  if (st.connected) return st
  const r = await api('PUT', '/api/integrations/rly', { link: RLY })
  if (r.status !== 200 || !r.json.connected) throw new Error(`rly connect → ${r.status} ${JSON.stringify(r.json)}`)
  return r.json
}
const browserRun = once(async () => {
  await rlyUp()
  const r = await chatWith(Q4B, { web_search: false, browser: true }, 'Open https://example.com in my browser and tell me the main heading on the page. /no_think')
  ok(r.events)
  return r
})

// ---------- UI helpers ----------
const composer = `document.querySelector('textarea[placeholder^="Message"]')`
const cbWeb = `document.querySelector('input[type=checkbox][name="web_search"]')`
const cbBrowser = `document.querySelector('input[type=checkbox][name="browser"]')`

async function openChatUI(id) {
  await S.ev(`location.hash = ${JSON.stringify('#/chat/' + id)}`)
  // Reload so the chat list query includes chats created through the API.
  await S.send('Page.reload')
  await sleep(2000)
  await S.waitFor(`location.hash.endsWith(${JSON.stringify(id)}) && !!${composer}`, 20_000, 'chat composer')
  await sleep(500)
}
async function sendMsg(text) {
  await S.waitFor(`!!${composer} && !${composer}.disabled`, 15_000, 'composer')
  await S.ev(`T.type(${composer}, ${JSON.stringify(text)})`)
  await S.ev(`T.key(${composer}, 'Enter')`)
  await S.waitFor(`T.all('button').some(b => T.txt(b).includes('Stop'))`, 10_000).catch(() => {})
}
async function waitIdle(timeout = 110_000) {
  await S.waitFor(`!T.all('button').some(b => T.txt(b).includes('Stop'))`, timeout, 'stream end')
  await sleep(700)
}
async function waitParam(id, key, value, timeout = 6000) {
  const t0 = Date.now()
  let p
  while (Date.now() - t0 < timeout) {
    p = (await chatOf(id))?.params ?? {}
    if (p[key] === value) return p
    await sleep(300)
  }
  throw new Error(`params.${key} != ${value} (params=${JSON.stringify(p)})`)
}

let uiChatId = null
async function uiChat() {
  if (!uiChatId || !(await chatOf(uiChatId))) uiChatId = await newChat(Q4B, { web_search: false, browser: false })
  const here = await S.ev(`location.hash.endsWith(${JSON.stringify(uiChatId)}) && !!${composer}`)
  if (!here) await openChatUI(uiChatId)
  return uiChatId
}
async function uiWebOn() {
  const id = await uiChat()
  if (!(await chatOf(id)).params.web_search) {
    await S.waitFor(`!!${cbWeb}`, 5000, 'web_search checkbox')
    await S.ev(`${cbWeb}.click()`)
    await waitParam(id, 'web_search', true)
  }
  return id
}
const SRC_LINKS = '[data-sources] a[data-source][href^="http"]'
/** Waits for source links, expanding collapsed tool-trace rows if the sources live inside them. */
async function waitSources(timeout = 10_000) {
  const t0 = Date.now()
  while (Date.now() - t0 < timeout) {
    const n = await S.ev(`T.all(${JSON.stringify(SRC_LINKS)}).length`)
    if (n) return n
    await S.ev(`(T.all('[data-tools] button[aria-expanded="false"]').forEach(b => b.click()), 1)`)
    await sleep(400)
  }
  throw new Error(`timeout waiting for ${SRC_LINKS}`)
}
const uiTurn = once(async () => {
  const id = await uiWebOn()
  await sendMsg(RUST_Q)
  await waitIdle()
  await S.waitFor(`!!document.querySelector('[data-tool="web_search"][data-state="ok"]')`, 10_000, 'ok web_search tool row')
  await waitSources()
  return id
})

// ---------- runner ----------
async function kase(n, name, fn, { timeout = 120_000, ui = false } = {}) {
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
    if (e instanceof Skip) {
      status = 'SKIP'
      notes = 'SKIP: ' + e.message
    } else {
      status = 'FAIL'
      notes = 'FAIL: ' + e.message
    }
  } finally {
    clearTimeout(timer)
    CASE_AC.abort()
  }
  // API cases: show the chat they created in the app for the screenshot.
  if (!ui && lastChat && status !== 'SKIP') await openChatUI(lastChat).catch(() => {})
  await sleep(300)
  try {
    await S.shot(join(SCREENS, `${slug}.png`))
  } catch (e) {
    notes += ` (screenshot failed: ${e.message})`
  }
  const rec = { n, name, status, notes: String(notes).replace(/\s+/g, ' ').slice(0, 500), shot: `screens/${slug}.png`, secs: ((Date.now() - t0) / 1000).toFixed(1) }
  rows.push(rec)
  console.log(`${status} #${n} ${name} (${rec.secs}s) ${rec.notes}`)
}

function writeReport() {
  const count = (s) => rows.filter((r) => r.status === s).length
  const md = [
    `# LocalLLM chat-harness live run — ${new Date().toISOString()}`,
    '',
    'Driver: daemon HTTP API (SSE) plus Chrome DevTools Protocol against the real Electron app (`electron-vite dev`) with an isolated profile; real daemon, llama-server, network' +
      (RLY ? ' and rly session.' : '; no RLY_SESSION, so live browser cases are skipped.'),
    `Result: **${count('PASS')} passed, ${count('FAIL')} failed, ${count('SKIP')} skipped** of ${rows.length}.`,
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
  console.log(`profile: ${PROFILE}\nout: ${OUT}\nrly: ${RLY ? 'set' : 'not set'}`)
  await app.launch()
  await S.connect()
  await S.send('Page.bringToFront')

  await ensureModel('hf', 'unsloth/Qwen3-0.6B-GGUF', 'Qwen3-0.6B-Q4_K_M', Q06)
  await ensureModel('hf', 'unsloth/Qwen3-4B-GGUF', 'Qwen3-4B-Q4_K_M', Q4B)
  await ensureModel('hf', 'ggml-org/SmolVLM-256M-Instruct-GGUF', 'SmolVLM-256M-Instruct-Q8_0', VLM)
  const q4 = await M(Q4B)
  if (q4.load_ctx !== 16384) {
    const r = await api('PATCH', `/api/models/${q4.id}`, { load_ctx: 16384 })
    if (r.status !== 200) throw new Error(`load_ctx PATCH → ${r.status} ${JSON.stringify(r.json)}`)
  }
  await preload(Q4B)
  await api('DELETE', '/api/integrations/rly')
  if (RLY) {
    const r = await api('PUT', '/api/integrations/rly', { link: RLY })
    console.log(`rly setup → ${r.status} ${JSON.stringify(r.json).slice(0, 200)}`)
  }

  // ----- core chat (1-12) -----
  await kase(1, 'Plain reply streams delta+done and persists stats', async () => {
    const r = await chatWith(Q06, {}, 'Say hello in one short sentence. /no_think')
    const done = ok(r.events)
    expect(ofType(r.events, 'delta').length > 0, 'no delta events')
    const st = r.reply?.stats
    expect(r.reply?.content.trim(), 'empty persisted reply')
    expect(st?.tokens > 0 && st?.prompt_tokens > 0, 'stats missing tokens/prompt_tokens: ' + JSON.stringify(st))
    expect(done.message_id === r.reply.id, 'done.message_id != persisted id')
    return `${ofType(r.events, 'delta').length} deltas; ${tokText(st)}, TTFT ${st.ttft_ms} ms; ${brief(r.reply.content)}`
  })

  await kase(2, 'Multi-turn memory recalls name and number', async () => {
    const id = await memoryChat()
    lastChat = id
    const r = await lastReply(id)
    expect(/Zeynep/i.test(r.content) && /42/.test(r.content), 'not recalled: ' + brief(r.content))
    return `turn 2: ${brief(r.content)}`
  })

  await kase(3, 'System prompt obeyed (pirate)', async () => {
    const r = await chatWith(Q4B, {}, 'What is the capital of Japan? /no_think', { system: 'You are a pirate. Always answer in pirate speak and start every reply with "Arr!".' })
    ok(r.events)
    expect(/arr/i.test(r.reply.content), 'no "Arr": ' + brief(r.reply.content))
    return brief(r.reply.content)
  })

  await kase(4, 'max_tokens caps the reply', async () => {
    const r = await chatWith(Q06, { max_tokens: 12 }, 'Count from 1 to 100 separated by commas. /no_think')
    const done = ok(r.events)
    expect(done.stats.tokens <= 14, `tokens ${done.stats.tokens} > 14`)
    return `max_tokens 12 → ${done.stats.tokens} tokens; ${brief(r.reply.content)}`
  })

  await kase(5, 'Stop mid-stream keeps partial reply with null stats', async () => {
    const id = await newChat(Q06)
    const r = await send(id, 'Write a very long, detailed 1500-word story about a lighthouse keeper. /no_think', [], {
      stopWhen: (_, evs) => ofType(evs, 'delta').length >= 25
    })
    expect(r.aborted, 'stream finished before abort')
    let last
    for (let i = 0; i < 30; i++) {
      last = (await msgs(id)).at(-1)
      if (last?.role === 'assistant') break
      await sleep(500)
    }
    expect(last?.role === 'assistant', 'no partial assistant message saved')
    expect(last.stats === null, 'partial has stats: ' + JSON.stringify(last.stats))
    expect(last.content.length > 0, 'partial is empty')
    return `aborted after ${ofType(r.events, 'delta').length} deltas; partial ${last.content.length} chars, stats=null; ${brief(last.content, 60)}`
  })

  await kase(6, 'Regenerate replaces the last reply', async () => {
    const r = await chatWith(Q06, { max_tokens: 32 }, 'Name one color. /no_think')
    ok(r.events)
    const before = r.reply
    const g = await stream(`/api/chats/${r.chatId}/regenerate`, {})
    expect(g.status === 200, `regenerate → ${g.status} ${JSON.stringify(g.json)}`)
    ok(g.events)
    const all = await msgs(r.chatId)
    const replies = all.filter((m) => m.role === 'assistant')
    expect(replies.length === 1, `${replies.length} assistant messages`)
    expect(replies[0].id !== before.id, 'same id after regenerate')
    return `${before.id.slice(0, 8)} → ${replies[0].id.slice(0, 8)}; ${all.length} messages; ${brief(replies[0].content, 60)}`
  })

  await kase(7, 'Branch copies messages up to the chosen one', async () => {
    const id = await memoryChat()
    const src = await msgs(id)
    const firstReply = src.find((m) => m.role === 'assistant')
    const title = await settledTitle(id)
    const r = await api('POST', `/api/chats/${id}/branch`, { message_id: firstReply.id })
    expect(r.status === 200, `branch → ${r.status} ${JSON.stringify(r.json)}`)
    lastChat = r.json.id
    const copied = await msgs(r.json.id)
    expect(copied.length === 2, `branch has ${copied.length} messages (want 2)`)
    expect(r.json.title === `${title} (branch)`, `title "${r.json.title}"`)
    expect(copied[1].content === firstReply.content, 'copied content differs')
    return `source ${src.length} msgs → branch ${copied.length}; title "${r.json.title.slice(0, 60)}"`
  })

  await kase(8, 'Unicode/emoji user message persisted exactly', async () => {
    const text = 'Échos — 日本語テスト 🚀👩‍💻 ñ ü ß Ω ≈ ∑ «quotes» 🇳🇱 /no_think'
    const r = await chatWith(Q06, { max_tokens: 32 }, text)
    ok(r.events)
    const user = (await msgs(r.chatId)).find((m) => m.role === 'user')
    expect(user.content === text, 'mismatch: ' + JSON.stringify(user.content))
    // The placeholder title comes from the message; the model may then rename it (`chat.updated`).
    const title = await settledTitle(r.chatId)
    const retitled = (await api('GET', '/api/events/recent')).json.some((e) => e.type === 'chat.updated' && e.id === r.chatId && e.title === title)
    expect(title.startsWith('Échos') || retitled, `title "${title}" neither derived from the message nor model-written`)
    return `persisted ${[...text].length} code points exactly; reply ${brief(r.reply.content, 60)}`
  })

  await kase(9, '~8k-char user message handled', async () => {
    const filler = 'Background paragraph: the committee reviewed many proposals about harbour maintenance, budgets and schedules. '
    const text = 'The codeword is MARIGOLD. ' + filler.repeat(Math.ceil(8000 / filler.length)) + '\nWhat is the codeword? Answer with one word. /no_think'
    const r = await chatWith(Q06, { max_tokens: 64 }, text)
    const done = ok(r.events)
    expect(/marigold/i.test(r.reply.content), `codeword not recalled: ${brief(r.reply.content, 60)}`)
    // English prose tokenizes at roughly 5-7 characters per token, so 8k chars is ~1.2-1.6k tokens.
    expect(done.stats.prompt_tokens > 1000, `prompt_tokens ${done.stats.prompt_tokens}`)
    return `${text.length} chars → prompt ${done.stats.prompt_tokens} tok; ${brief(r.reply.content, 60)}`
  })

  await kase(10, 'Empty message → 400 empty_message', async () => {
    const id = await newChat(Q06)
    const r = await api('POST', `/api/chats/${id}/messages`, { content: '   ' })
    expect(r.status === 400 && r.json.error === 'empty_message', `${r.status} ${JSON.stringify(r.json)}`)
    return `${r.status} ${r.json.error}: ${r.json.message}`
  })

  await kase(11, 'Chat without model → 400 no_model', async () => {
    const c = (await api('POST', '/api/chats', {})).json
    lastChat = c.id
    expect(c.model_id === null, 'model_id not null')
    const r = await api('POST', `/api/chats/${c.id}/messages`, { content: 'hi' })
    expect(r.status === 400 && r.json.error === 'no_model', `${r.status} ${JSON.stringify(r.json)}`)
    return `${r.status} ${r.json.error}: ${r.json.message}`
  })

  await kase(12, 'Messages of deleted chat → 404', async () => {
    const id = await newChat(Q06)
    lastChat = null
    const d = await api('DELETE', `/api/chats/${id}`)
    const r = await api('GET', `/api/chats/${id}/messages`)
    expect(d.status === 200, `DELETE → ${d.status}`)
    expect(r.status === 404, `messages → ${r.status}`)
    return `DELETE → ${d.status}; GET messages → ${r.status} ${r.json.error ?? ''}`
  })

  // ----- attachments (13-17) -----
  const attach = async (path) => {
    const a = await api('POST', '/api/attachments/from-path', { path })
    if (a.status !== 200) throw new Error(`from-path → ${a.status} ${JSON.stringify(a.json)}`)
    return a.json
  }

  await kase(13, 'Markdown note fact retrieval', async () => {
    const a = await attach(F.notes)
    const r = await chatWith(Q4B, {}, 'According to the attached notes, what is the secret code word and who is the lead engineer? /no_think', { attachments: [a.id] })
    ok(r.events)
    expect(/PERIWINKLE/i.test(r.reply.content), 'code word missing: ' + brief(r.reply.content))
    expect((await msgs(r.chatId)).find((m) => m.role === 'user').attachments[0]?.id === a.id, 'attachment not persisted on user message')
    return `${a.kind} ${a.chars} chars; ${brief(r.reply.content)}`
  })

  await kase(14, 'CSV numeric answer', async () => {
    const a = await attach(F.csv)
    const r = await chatWith(Q4B, {}, 'Using the attached CSV, which region has the highest q2 value? Answer with the region name and the number. /no_think', { attachments: [a.id] })
    ok(r.events)
    expect(/east/i.test(r.reply.content) && /210/.test(r.reply.content), brief(r.reply.content))
    return brief(r.reply.content)
  })

  await kase(15, '>100k-char text attachment truncated', async () => {
    const a = await attach(F.huge)
    expect(a.truncated === true, 'truncated flag false')
    expect(a.chars === 100_000, `chars ${a.chars}`)
    return `${a.name}: kind=${a.kind} chars=${a.chars} truncated=${a.truncated}`
  })

  await kase(16, 'Image on non-vision model → 400 model_lacks_vision', async () => {
    const a = await attach(F.red)
    const id = await newChat(Q06)
    const r = await api('POST', `/api/chats/${id}/messages`, { content: 'what is this', attachment_ids: [a.id] })
    expect(r.status === 400 && r.json.error === 'model_lacks_vision', `${r.status} ${JSON.stringify(r.json)}`)
    expect((await msgs(id)).length === 0, 'message persisted despite rejection')
    return `${r.status} ${r.json.error}: ${r.json.message}`
  })

  await kase(17, 'Vision model names the color of a solid PNG', async () => {
    const a = await attach(F.red)
    expect(a.kind === 'image', `kind ${a.kind}`)
    const r = await chatWith(VLM, { max_tokens: 64 }, 'What color is this image? Answer in one word.', { attachments: [a.id] })
    ok(r.events)
    expect(/red/i.test(r.reply.content), brief(r.reply.content))
    return `64×64 red PNG → ${brief(r.reply.content)}; ${tokText(r.reply.stats)}`
  })

  // ----- web search via API (18-32) -----
  await kase(18, 'Params persist web_search:true', async () => {
    const id = await newChat(Q4B, WEB)
    let p = (await chatOf(id)).params
    expect(p.web_search === true && p.browser === false, JSON.stringify(p))
    expect(p.temperature === 0.2 && p.top_k === 20, 'sampling not kept: ' + JSON.stringify(p))
    await api('PATCH', `/api/chats/${id}`, { params: { ...p, browser: true } })
    p = (await chatOf(id)).params
    expect(p.web_search === true && p.browser === true, 'after second PATCH: ' + JSON.stringify(p))
    return `params ${JSON.stringify(p)}`
  })

  await kase(19, 'Current-info question triggers web_search', async () => {
    const r = await rustRun()
    lastChat = r.chatId
    const calls = toolCalls(r.events).filter((c) => c.name === 'web_search')
    expect(calls.length >= 1, 'no web_search call: ' + callsText(r.events))
    expect(calls.every((c) => String(c.arguments?.query ?? '').trim()), 'empty query')
    const res = toolResults(r.events).filter((t) => t.name === 'web_search' && t.ok)
    expect(res.length >= 1 && res.some((t) => t.sources.length >= 1), 'no ok web_search result with sources')
    return `${callsText(r.events)}; ${sourcesOf(r.events).length} sources (${hostsText(r.events)}); ${tokText(r.reply.stats)}; ${brief(r.reply.content)}`
  })

  await kase(20, 'Answer cites [n] among returned sources', async () => {
    const r = await rustRun()
    lastChat = r.chatId
    const ns = new Set(sourcesOf(r.events).map((s) => s.n))
    const cited = [...r.reply.content.matchAll(/\[(\d+(?:\s*,\s*\d+)*)\]/g)].flatMap((m) => m[1].split(',').map((x) => Number(x.trim())))
    const valid = cited.filter((n) => ns.has(n))
    expect(valid.length >= 1, `no valid citation; cited [${cited}] sources [${[...ns]}]: ${brief(r.reply.content)}`)
    return `cited [${[...new Set(cited)]}] of sources [${[...ns]}]${cited.length > valid.length ? ' (some out of range)' : ''}; ${brief(r.reply.content)}`
  })

  await kase(21, 'Persisted message.tools mirrors streamed tool_results', async () => {
    const r = await rustRun()
    lastChat = r.chatId
    const streamed = toolResults(r.events)
    const saved = r.reply.tools
    expect(Array.isArray(saved), 'tools not an array')
    expect(saved.length === streamed.length, `saved ${saved.length} vs streamed ${streamed.length}`)
    saved.forEach((t, i) => {
      const s = streamed[i]
      expect(t.id === s.id && t.name === s.name && t.ok === s.ok, `trace ${i} differs`)
      expect(JSON.stringify(t.sources.map((x) => [x.n, x.url])) === JSON.stringify(s.sources.map((x) => [x.n, x.url])), `trace ${i} sources differ`)
    })
    return `${saved.length} traces match: ${saved.map((t) => `${t.name}:${t.ok ? 'ok' : 'fail'}:${t.sources.length} src`).join(', ')}`
  })

  await kase(22, 'web_fetch used for a user-given URL', async () => {
    const r = await chatWith(Q4B, WEB, 'Summarize https://example.com in two sentences. /no_think')
    ok(r.events)
    const fetches = toolCalls(r.events).filter((c) => c.name === 'web_fetch')
    expect(fetches.some((c) => /example\.com/.test(JSON.stringify(c.arguments))), 'no web_fetch of example.com: ' + callsText(r.events))
    expect(/documentation|example/i.test(r.reply.content), brief(r.reply.content))
    const res = toolResults(r.events).find((t) => t.name === 'web_fetch')
    return `${callsText(r.events)}; result ok=${res?.ok} "${res?.summary?.slice(0, 50)}"; ${brief(r.reply.content)}`
  })

  await kase(23, 'web_search off → no tool events', async () => {
    const r = await chatWith(Q4B, { web_search: false, browser: false, notes: false }, RUST_Q)
    ok(r.events)
    const tools = r.events.filter((e) => e.type === 'tool_call' || e.type === 'tool_result')
    expect(tools.length === 0, `${tools.length} tool events`)
    expect(r.reply.tools.length === 0, 'persisted tools not empty')
    return `0 tool events; ${brief(r.reply.content)}`
  })

  await kase(24, 'Regenerate with web on uses tools again', async () => {
    const base = await rustRun()
    lastChat = base.chatId
    const g = await stream(`/api/chats/${base.chatId}/regenerate`, {})
    expect(g.status === 200, `regenerate → ${g.status} ${JSON.stringify(g.json)}`)
    ok(g.events)
    expect(toolResults(g.events).length >= 1, 'no tool_result on regenerate: ' + callsText(g.events))
    const reply = await lastReply(base.chatId)
    expect(reply.id !== base.reply.id && reply.tools.length >= 1, 'regenerated reply missing tools')
    return `${callsText(g.events)}; ${brief(reply.content)}`
  })

  await kase(25, 'Follow-up turn works (may search again)', async () => {
    const base = await rustRun()
    lastChat = base.chatId
    const r = await send(base.chatId, 'And what was the previous stable version before that one? /no_think')
    ok(r.events)
    const reply = await lastReply(base.chatId)
    expect(reply.content.trim(), 'empty follow-up reply')
    expect(/1\.\d+/.test(reply.content), 'no version number: ' + brief(reply.content))
    return `${toolCalls(r.events).length ? callsText(r.events) : 'answered without searching'}; ${brief(reply.content)}`
  })

  await kase(26, 'Two-topic question yields ≥2 source hosts', async () => {
    const r = await chatWith(Q4B, WEB, 'Search the web: what is the current population of Tokyo, and who is the current CEO of Microsoft? Cite your sources. /no_think')
    ok(r.events)
    const hosts = new Set(sourcesOf(r.events).map((s) => host(s.url)))
    expect(hosts.size >= 2, `hosts: ${[...hosts]}`)
    return `${toolCalls(r.events).length} calls: ${callsText(r.events)}; ${hosts.size} hosts (${[...hosts].slice(0, 5).join(', ')}); ${brief(r.reply.content)}`
  })

  await kase(27, 'Sources have absolute http(s) URLs and titles', async () => {
    const r = await rustRun()
    lastChat = r.chatId
    const src = sourcesOf(r.events)
    expect(src.length >= 1, 'no sources')
    const bad = src.filter((s) => !/^https?:\/\/[^/\s]+/.test(s.url) || !String(s.title ?? '').trim() || !(s.n >= 1))
    expect(!bad.length, 'bad sources: ' + JSON.stringify(bad).slice(0, 200))
    expect(new Set(src.map((s) => s.n)).size === src.length, 'duplicate source numbers')
    return `${src.length} sources ok: ${src.slice(0, 3).map((s) => `[${s.n}] ${host(s.url)} "${s.title.slice(0, 30)}"`).join('; ')}`
  })

  await kase(28, 'Non-tool model with web on gets a presearch', async () => {
    const r = await chatWith(VLM, { ...WEB, max_tokens: 128 }, 'What is the latest stable version of the Rust programming language?')
    ok(r.events)
    const pre = toolCalls(r.events).find((c) => c.id === 'presearch')
    expect(pre && pre.name === 'web_search', 'no presearch call: ' + callsText(r.events))
    const res = toolResults(r.events).find((t) => t.id === 'presearch')
    expect(res, 'no presearch result')
    expect(r.reply.content.trim(), 'empty reply')
    return `presearch "${argText(pre.arguments)}" ok=${res.ok} ${res.sources.length} src; ${brief(r.reply.content)}`
  })

  await kase(29, 'Unreachable URL fetch → ok:false, model still answers', async () => {
    const r = await chatWith(Q4B, WEB, 'Use the web_fetch tool to fetch https://nonexistent.invalid/ and tell me what it says. If it fails, say so. /no_think')
    ok(r.events)
    const failed = toolResults(r.events).filter((t) => t.name === 'web_fetch' && t.ok === false)
    expect(failed.length >= 1, 'no failed web_fetch: ' + callsText(r.events))
    expect(r.reply.content.trim(), 'empty reply')
    return `web_fetch ok=false "${failed[0].summary.slice(0, 60)}"; no error event; ${brief(r.reply.content)}`
  })

  await kase(30, 'Tool reply stats cover all rounds', async () => {
    const r = await rustRun()
    lastChat = r.chatId
    const st = ok(r.events).stats
    const streamed = ofType(r.events, 'delta').length + ofType(r.events, 'reasoning').length
    expect(st.tokens > 0 && st.tokens_per_sec > 0, 'stats: ' + JSON.stringify(st))
    expect(st.tokens >= Math.floor(streamed * 0.8), `tokens ${st.tokens} < streamed chunks ${streamed}`)
    expect(toolCalls(r.events).length >= 1, 'not a tool reply')
    return `${toolCalls(r.events).length + 1} rounds; ${tokText(st)}; ${streamed} streamed chunks; TTFT ${st.ttft_ms} ms`
  })

  await kase(31, '/api/complete honours params.web_search', async () => {
    const m = await M(Q4B)
    const r = await stream('/api/complete', { model_id: m.id, messages: [{ role: 'user', content: RUST_Q }], params: { ...SAMPLING, web_search: true } })
    expect(r.status === 200, `complete → ${r.status} ${JSON.stringify(r.json)}`)
    const done = ok(r.events)
    expect(toolCalls(r.events).length >= 1 && toolResults(r.events).length >= 1, 'no tool events')
    expect(done.message_id == null, 'stateless completion returned a message id')
    const text = ofType(r.events, 'delta').map((e) => e.content).join('')
    return `${callsText(r.events)}; ${sourcesOf(r.events).length} sources; ${tokText(done.stats)}; ${brief(text)}`
  })

  await kase(32, 'chat.completed event and stats/recent grow after tool reply', async () => {
    const before = (await api('GET', '/api/stats/recent')).json
    const t0 = Date.now()
    const r = await chatWith(Q4B, WEB, 'Search the web: what is the current version of Node.js? /no_think')
    ok(r.events)
    const after = (await api('GET', '/api/stats/recent')).json
    const m = await M(Q4B)
    const evs = (await api('GET', '/api/events/recent')).json
    const ev = evs.find((e) => e.type === 'chat.completed' && e.model_id === m.id && Date.parse(e.ts) >= t0 - 1000)
    expect(ev, 'no chat.completed event since case start')
    expect(after.today_replies > before.today_replies, `today_replies ${before.today_replies} → ${after.today_replies}`)
    expect(after.samples.length >= before.samples.length && after.samples[0]?.tokens === r.reply.stats.tokens, 'newest sample is not this reply')
    return `chat.completed ${ev.tokens} tok @ ${Number(ev.tokens_per_sec).toFixed(1)}; samples ${before.samples.length} → ${after.samples.length}; today_replies ${before.today_replies} → ${after.today_replies}; ${callsText(r.events)}`
  })

  // ----- browser / rly (33-40) -----
  await kase(33, 'PUT bad rly link → 400 invalid_rly_link', async () => {
    const r = await api('PUT', '/api/integrations/rly', { link: 'not a session link' })
    expect(r.status === 400 && r.json.error === 'invalid_rly_link', `${r.status} ${JSON.stringify(r.json)}`)
    return `${r.status} ${r.json.error}: ${r.json.message}`
  })

  await kase(34, 'PUT valid rly link → connected with browser tool', async () => {
    needRly()
    const r = await api('PUT', '/api/integrations/rly', { link: RLY })
    expect(r.status === 200, `${r.status} ${JSON.stringify(r.json)}`)
    expect(r.json.connected === true && r.json.tools.includes('browser'), JSON.stringify(r.json))
    const g = await rlyStatus()
    expect(g.connected && g.session, 'GET status not connected')
    return `connected session ${r.json.session}; tools ${r.json.tools.join(', ')}`
  })

  await kase(35, 'Browser off with rly connected → no browser tool', async () => {
    const st = await rlyUp()
    const r = await chatWith(Q4B, { web_search: false, browser: false }, 'Open https://example.com in my browser and tell me the heading. /no_think')
    ok(r.events)
    const used = toolCalls(r.events).filter((c) => st.tools.includes(c.name))
    expect(used.length === 0, 'browser used: ' + callsText(r.events))
    return `${callsText(r.events)}; ${brief(r.reply.content)}`
  })

  await kase(
    36,
    'Browser opens example.com and reads the heading',
    async () => {
      const r = await browserRun()
      lastChat = r.chatId
      const calls = toolCalls(r.events).filter((c) => c.name === 'browser')
      expect(calls.length >= 1, 'no browser call: ' + callsText(r.events))
      expect(calls.some((c) => (c.arguments?.steps ?? []).some((s) => /open|goto|navigate/i.test(JSON.stringify(s)))), 'no open step: ' + JSON.stringify(calls[0].arguments).slice(0, 150))
      expect(/Example Domain/i.test(r.reply.content), brief(r.reply.content))
      return `${calls.length} browser call(s), steps ${JSON.stringify(calls[0].arguments.steps).slice(0, 100)}; ${brief(r.reply.content)}`
    },
    { timeout: 240_000 }
  )

  await kase(
    37,
    'Multi-step browser task (Breda province)',
    async () => {
      await rlyUp()
      const r = await chatWith(Q4B, { web_search: false, browser: true }, 'Open https://en.wikipedia.org/wiki/Breda in my browser and tell me which province Breda is in. /no_think')
      ok(r.events)
      const calls = toolCalls(r.events).filter((c) => c.name === 'browser')
      expect(calls.length >= 1, 'no browser call: ' + callsText(r.events))
      expect(/North Brabant|Noord-Brabant/i.test(r.reply.content), brief(r.reply.content))
      const res = toolResults(r.events).filter((t) => t.name === 'browser')
      return `${calls.length} browser call(s): ${res.map((t) => `${t.ok ? 'ok' : 'fail'} "${t.summary.slice(0, 50)}"`).join('; ')}; ${brief(r.reply.content)}`
    },
    { timeout: 240_000 }
  )

  await kase(
    38,
    'Browser trace summary describes steps',
    async () => {
      const r = await browserRun()
      lastChat = r.chatId
      const traces = toolResults(r.events).filter((t) => t.name === 'browser')
      expect(traces.length >= 1, 'no browser trace')
      expect(traces.every((t) => /step/.test(t.summary)), 'summaries: ' + traces.map((t) => t.summary).join(' / '))
      expect(r.reply.tools.some((t) => t.name === 'browser' && /step/.test(t.summary)), 'persisted trace lacks summary')
      return traces.map((t) => `"${t.summary.slice(0, 80)}" preview ${t.preview.length} chars`).join('; ')
    },
    { timeout: 240_000 }
  )

  await kase(39, 'Browser on with non-tool model → "cannot call tools" notice', async () => {
    await rlyUp()
    const r = await chatWith(VLM, { web_search: false, browser: true, max_tokens: 32 }, 'Say hi.')
    ok(r.events)
    const n = ofType(r.events, 'notice').find((e) => /cannot call tools/i.test(e.message))
    expect(n, 'notices: ' + JSON.stringify(ofType(r.events, 'notice')))
    expect(!toolCalls(r.events).length, 'tool calls on a non-tool model without web: ' + callsText(r.events))
    return `notice "${n.message.slice(0, 100)}"`
  })

  await kase(40, 'Disconnected rly + browser on → "no rly session" notice', async () => {
    const d = await api('DELETE', '/api/integrations/rly')
    expect(d.status < 300, `DELETE → ${d.status}`)
    expect(!(await rlyStatus()).connected, 'still connected after DELETE')
    const r = await chatWith(Q4B, { web_search: false, browser: true, max_tokens: 48 }, 'Say hi. /no_think')
    ok(r.events)
    const n = ofType(r.events, 'notice').find((e) => /no rly session/i.test(e.message))
    expect(n, 'notices: ' + JSON.stringify(ofType(r.events, 'notice')))
    let again = 'RLY_SESSION not set, not reconnected'
    if (RLY) {
      const p = await api('PUT', '/api/integrations/rly', { link: RLY })
      expect(p.status === 200 && p.json.connected, `re-PUT → ${p.status} ${JSON.stringify(p.json)}`)
      again = 'reconnected'
    }
    return `notice "${n.message}"; ${again}`
  })

  // ----- UI (41-50) -----
  await kase(
    41,
    'Composer shows Web search and Browser checkboxes',
    async () => {
      await uiChat()
      const info = await S.waitFor(`${cbWeb} && ${cbBrowser} && { web: ${cbWeb}.checked, browser: ${cbBrowser}.checked, browserDisabled: ${cbBrowser}.disabled }`, 10_000, 'tool checkboxes')
      return `web_search checked=${info.web}; browser checked=${info.browser} disabled=${info.browserDisabled}`
    },
    { ui: true }
  )

  await kase(
    42,
    'Toggling Web search in the UI persists params.web_search',
    async () => {
      const id = await uiChat()
      await S.waitFor(`!!${cbWeb}`, 10_000, 'web_search checkbox')
      const seen = []
      for (let i = 0; i < 2; i++) {
        const want = !(await S.ev(`${cbWeb}.checked`))
        await S.ev(`${cbWeb}.click()`)
        await waitParam(id, 'web_search', want)
        seen.push(want)
      }
      if (!(await S.ev(`${cbWeb}.checked`))) {
        await S.ev(`${cbWeb}.click()`)
        await waitParam(id, 'web_search', true)
        seen.push(true)
      }
      const p = (await chatOf(id)).params
      expect(p.temperature === 0.2, 'other params lost: ' + JSON.stringify(p))
      return `persisted web_search ${seen.join(' → ')}; other params kept (temperature ${p.temperature})`
    },
    { ui: true }
  )

  await kase(
    43,
    'UI search renders tool row and source links',
    async (shot) => {
      const id = await uiTurn()
      await shot('reply')
      const info = await S.ev(`({ rows: T.all('[data-tool="web_search"]').map(r => r.dataset.state), links: T.all(${JSON.stringify(SRC_LINKS)}).map(a => a.href) })`)
      const reply = await lastReply(id)
      return `${info.rows.length} web_search row(s) [${info.rows.join(', ')}]; ${info.links.length} source links (${[...new Set(info.links.map((u) => new URL(u).hostname))].slice(0, 3).join(', ')}); ${brief(reply.content)}`
    },
    { ui: true, timeout: 180_000 }
  )

  await kase(
    44,
    'Citation links render inside the answer',
    async () => {
      const id = await uiTurn()
      if (!(await S.ev(`location.hash.endsWith(${JSON.stringify(id)})`))) await openChatUI(id)
      const cites = await S.waitFor(
        `(() => { const a = T.all('.markdown a[data-cite]').filter(a => /^\\d+$/.test(T.txt(a))); return a.length ? a.map(a => '[' + a.dataset.cite + ']→' + a.getAttribute('href')) : null; })()`,
        10_000,
        'citation anchors (.markdown a[data-cite])'
      )
      return `${cites.length} citation link(s): ${cites.slice(0, 4).join(', ').slice(0, 200)}`
    },
    { ui: true, timeout: 180_000 }
  )

  await kase(
    45,
    'Browser checkbox disabled without rly, enabled with it',
    async () => {
      await api('DELETE', '/api/integrations/rly')
      const id = await uiChat()
      await openChatUI(id)
      const off = await S.waitFor(`${cbBrowser} && { disabled: ${cbBrowser}.disabled, title: ${cbBrowser}.title || ${cbBrowser}.closest('[title]')?.title || '' }`, 10_000, 'browser checkbox')
      expect(off.disabled, 'browser checkbox enabled while disconnected')
      expect(/settings/i.test(off.title), `title "${off.title}"`)
      if (!RLY) return `disconnected: disabled, title "${off.title}"; connected part SKIP (RLY_SESSION not set)`
      await rlyUp()
      await openChatUI(id)
      const on = await S.waitFor(`${cbBrowser} && !${cbBrowser}.disabled`, 15_000, 'browser checkbox enabled')
      return `disconnected: disabled, title "${off.title}"; connected: enabled=${on}`
    },
    { ui: true }
  )

  await kase(
    46,
    'Settings Browser tile: bad link error, connect and disconnect',
    async (shot) => {
      const input = `document.querySelector('input[placeholder^="Paste the rly session link"]')`
      await api('DELETE', '/api/integrations/rly')
      await S.ev(`location.hash = '#/settings'`)
      await S.send('Page.reload')
      await sleep(2000)
      await S.waitFor(`!!${input}`, 15_000, 'rly link input')
      await S.ev(`${input}.scrollIntoView({ block: 'center' })`)
      const before = new Set((await S.body()).split('\n').map((l) => l.trim()))
      await S.ev(`T.type(${input}, 'https://example.com/not-a-session')`)
      await S.ev(`T.click('Connect browser')`)
      const err = await S.waitFor(
        `T.body().split('\\n').map(l => l.trim()).find(l => !${JSON.stringify([...before])}.includes(l) && /invalid|session link|reach|error|rly/i.test(l)) || ''`,
        15_000,
        'error line'
      )
      await shot('bad-link')
      if (!RLY) return `bad link → "${err.slice(0, 100)}"; connect part SKIP (RLY_SESSION not set)`
      await S.ev(`T.type(${input}, ${JSON.stringify(RLY)})`)
      await S.ev(`T.click('Connect browser')`)
      await S.waitFor(`T.body().includes('Connected') && !!T.find('Disconnect', 'button')`, 30_000, 'Connected badge + Disconnect')
      const badge = await S.ev(`T.all('*').some(e => e.children.length === 0 && T.txt(e) === 'browser')`)
      expect((await rlyStatus()).connected, 'API not connected after form connect')
      await shot('connected')
      await S.ev(`T.click('Disconnect')`)
      await S.waitFor(`!!${input}`, 15_000, 'form back after Disconnect')
      expect(!(await rlyStatus()).connected, 'still connected after Disconnect')
      return `bad link → "${err.slice(0, 80)}"; form connect → Connected (browser tool badge=${badge}); Disconnect → API connected=false`
    },
    { ui: true }
  )

  await kase(
    47,
    'Notice renders when browser is on but disconnected',
    async () => {
      await api('DELETE', '/api/integrations/rly')
      const id = await newChat(Q4B, { web_search: false, browser: true, max_tokens: 48 })
      await openChatUI(id)
      await sendMsg('Say hi. /no_think')
      const text = await S.waitFor(`T.txt(document.querySelector('[data-notice]'))`, 60_000, '[data-notice]')
      await waitIdle()
      expect(/rly|browser/i.test(text), `notice "${text}"`)
      return `[data-notice] "${text.slice(0, 120)}"`
    },
    { ui: true }
  )

  await kase(
    48,
    'Saved message still shows tool trace and sources after reload',
    async () => {
      const id = await uiTurn()
      await openChatUI(id)
      await S.waitFor(`!!document.querySelector('[data-tool="web_search"]')`, 10_000, 'tool row after reload')
      const links = await waitSources()
      const saved = await lastReply(id)
      expect(saved.tools.length >= 1, 'persisted tools empty')
      return `after reload: tool row + ${links} source links; persisted ${saved.tools.length} trace(s)`
    },
    { ui: true, timeout: 180_000 }
  )

  await kase(
    49,
    'Compare with Web search shows tool rows in both channels',
    async (shot) => {
      await S.go('#/compare', 'Compare')
      const [a, b] = [await M(Q4B), await M(VLM)]
      await S.ev(`(() => { const s = T.all('select'); T.select(s[0], ${JSON.stringify(a.id)}); T.select(s[1], ${JSON.stringify(b.id)}); return s.length; })()`)
      await S.waitFor(`!!document.querySelector('input[type=checkbox][name="web_search"]')`, 5000, 'compare web_search checkbox')
      await S.ev(`(() => { const cb = document.querySelector('input[type=checkbox][name="web_search"]'); if (!cb.checked) cb.click(); return cb.checked; })()`)
      await S.waitFor(`document.querySelector('input[type=checkbox][name="web_search"]').checked`, 3000, 'checkbox checked')
      const ta = `document.querySelector('textarea[placeholder^="Send to both"]')`
      await S.waitFor(`!!${ta}`, 5000)
      await S.ev(`T.type(${ta}, ${JSON.stringify(RUST_Q)})`)
      await S.ev(`T.key(${ta}, 'Enter')`)
      await S.waitFor(`T.all('[data-tool="web_search"]').length >= 2`, 180_000, 'tool rows in both channels')
      await S.waitFor(`(T.body().match(/tok\\/s/g) || []).length >= 2`, 180_000, 'both channels done')
      await shot('results')
      const rowsN = await S.ev(`T.all('[data-tool]').length`)
      const stats = await S.ev(`T.body().split('\\n').filter(l => /tok\\/s/.test(l)).join(' | ').slice(0, 160)`)
      return `${Q4B} + ${VLM}: ${rowsN} tool rows; ${stats}`
    },
    { ui: true, timeout: 240_000 }
  )

  await kase(
    50,
    'Existing chat hooks still present',
    async () => {
      const id = await uiChat()
      await openChatUI(id)
      const hooks = await S.ev(`({
        composer: !!document.querySelector('textarea[placeholder^="Message"]'),
        settings: !!document.querySelector('button[title="Chat settings"]'),
        modelPicker: !!document.querySelector('button[data-model-picker]'),
        newChat: !!document.querySelector('button[title="New chat"]')
      })`)
      const missing = Object.entries(hooks).filter(([, v]) => !v).map(([k]) => k)
      expect(!missing.length, 'missing: ' + missing.join(', '))
      if (!(await S.ev(`!!T.find('System prompt', 'div')`))) await S.ev(`document.querySelector('button[title="Chat settings"]').click()`)
      const temp = await S.waitFor(`T.all('aside input[type=range]')[0]?.value`, 5000, 'temperature slider')
      const p = (await chatOf(id)).params
      expect(Number(temp) === p.temperature, `first range ${temp} != temperature ${p.temperature}`)
      return `composer, Chat settings, composer model picker, New chat present; first aside range = temperature ${temp}`
    },
    { ui: true }
  )

  const notesOf = async (id) => (await api('GET', `/api/chats/${id}/notes`)).json

  await kase(51, 'Session notes: model saves a stated fact with note_add', async () => {
    const id = await newChat(Q4B, { web_search: false, browser: false })
    const r = await send(id, 'Remember for this chat: the project codename is BLUEFIN and the deadline is Friday. Save that in your notes. /no_think')
    ok(r.events)
    expect(toolCalls(r.events).some((c) => c.name === 'note_add'), 'no note_add call: ' + callsText(r.events))
    const notes = await notesOf(id)
    const saved = notes.find((n) => /BLUEFIN/i.test(n.text) && n.author === 'model')
    expect(saved, 'no model note mentioning BLUEFIN: ' + JSON.stringify(notes))
    return `${callsText(r.events)}; ${notes.length} note(s), #${saved.n} [${saved.kind}] ${brief(saved.text, 80)}`
  })

  await kase(
    52,
    'Session notes: user note reaches the model; off hides it',
    async () => {
      const Q = 'What is my favorite color? Answer in one word. /no_think'
      const NOTE = { kind: 'fact', text: "The user's favorite color is teal." }
      const on = await newChat(Q4B, { web_search: false, browser: false })
      const p = await api('POST', `/api/chats/${on}/notes`, NOTE)
      expect(p.status === 200 && p.json.n === 1 && p.json.author === 'user', `POST note → ${p.status} ${JSON.stringify(p.json)}`)
      const long = await api('POST', `/api/chats/${on}/notes`, { kind: 'fact', text: 'x'.repeat(281) })
      expect(long.status === 400 && long.json.error === 'invalid_note', `281-char note → ${long.status} ${JSON.stringify(long.json)}`)
      ok((await send(on, Q)).events)
      const onReply = (await lastReply(on)).content
      expect(/teal/i.test(onReply), 'notes on, reply ' + brief(onReply))

      const off = await newChat(Q4B, { web_search: false, browser: false, notes: false })
      expect((await api('POST', `/api/chats/${off}/notes`, NOTE)).status === 200, 'POST note to notes-off chat')
      const r = await send(off, Q)
      ok(r.events)
      const offReply = (await lastReply(off)).content
      expect(!/teal/i.test(offReply), 'notes off, reply still ' + brief(offReply))
      expect(!toolCalls(r.events).some((c) => c.name.startsWith('note_')), 'note tool called with notes off: ' + callsText(r.events))
      return `on → ${brief(onReply, 40)}; off → ${brief(offReply, 40)}; 281 chars → 400 invalid_note`
    },
    { timeout: 180_000 }
  )

  await kase(
    53,
    'Notes tile: shows, adds, checks off and deletes notes',
    async (shot) => {
      const id = await newChat(Q4B)
      const p = await api('POST', `/api/chats/${id}/notes`, { kind: 'todo', text: 'Write the release notes' })
      expect(p.status === 200, `POST note → ${p.status} ${JSON.stringify(p.json)}`)
      await openChatUI(id)
      if (!(await S.ev(`!!document.querySelector('[data-notes-tile]')`))) await S.ev(`document.querySelector('button[title="Chat settings"]').click()`)
      await S.waitFor(`!!document.querySelector('[data-note="1"][data-kind="todo"]')`, 10_000, 'todo note row')
      const until = async (cond, what) => {
        const t0 = Date.now()
        let notes
        while (Date.now() - t0 < 8000) {
          notes = await notesOf(id)
          if (cond(notes)) return notes
          await sleep(300)
        }
        throw new Error(`${what} (notes=${JSON.stringify(notes)})`)
      }
      await S.ev(`document.querySelector('[data-note="1"] input[type=checkbox]').click()`)
      await until((ns) => ns.find((n) => n.n === 1)?.kind === 'done', 'note 1 not done after checkbox')
      const input = `document.querySelector('[data-notes-tile] input[name="note-text"]')`
      await S.ev(`T.type(${input}, 'Prefers metric units')`)
      await S.ev(`T.key(${input}, 'Enter')`)
      await until((ns) => ns.length === 2 && ns.find((n) => n.n === 2)?.author === 'user', 'user note 2 not added')
      await S.waitFor(`!!document.querySelector('[data-note="2"] button[title="Delete note"]')`, 5000, 'note 2 row')
      await S.ev(`document.querySelector('[data-note="2"] button[title="Delete note"]').click()`)
      await until((ns) => ns.length === 1, 'note 2 not deleted')
      await S.waitFor(`!document.querySelector('[data-note="2"]')`, 5000, 'note 2 row gone')
      await shot('tile')
      return 'checkbox → done; Enter adds user note #2; delete → 1 note left'
    },
    { ui: true }
  )

  await kase(
    54,
    'Notes tile updates live while the model writes; branch copies notes',
    async (shot) => {
      const id = await newChat(Q4B, { web_search: false, browser: false })
      await openChatUI(id)
      if (!(await S.ev(`!!document.querySelector('[data-notes-tile]')`))) await S.ev(`document.querySelector('button[title="Chat settings"]').click()`)
      await S.waitFor(`!!document.querySelector('[data-notes-tile]')`, 5000, 'notes tile')
      // Records whether the first note row appeared while the reply was still streaming (Stop shown).
      await S.ev(`(() => {
        window.__notesLive = null
        const streaming = () => [...document.querySelectorAll('button')].some((b) => (b.textContent || '').includes('Stop'))
        const obs = new MutationObserver(() => {
          if (window.__notesLive === null && document.querySelector('[data-notes-tile] [data-note]')) {
            window.__notesLive = { streaming: streaming() }
            obs.disconnect()
          }
        })
        obs.observe(document.body, { childList: true, subtree: true })
        return true
      })()`)
      await sendMsg('Remember for this chat: my dog is called Pixel and I live in Lisbon. Save that in your notes. /no_think')
      await S.waitFor(`!!document.querySelector('[data-tool^="note_"][data-state="ok"]')`, 90_000, 'ok note_* trace row')
      const pin = await S.ev(`!!document.querySelector('[data-tool^="note_"] path[d^="M9 4h6"]')`)
      await waitIdle()
      const live = await S.ev(`window.__notesLive`)
      const rows = await S.ev(`T.all('[data-notes-tile] [data-note]').map((r) => T.txt(r)).join(' | ')`)
      await shot('live')
      expect(pin, 'note trace row has no pin icon')
      expect(live?.streaming === true, `note row did not appear during the stream (${JSON.stringify(live)})`)
      expect(/Pixel|Lisbon/i.test(rows), 'tile rows: ' + rows)

      const notes = await notesOf(id)
      const reply = await lastReply(id)
      const b = await api('POST', `/api/chats/${id}/branch`, { message_id: reply.id })
      expect(b.status === 200, `branch → ${b.status} ${JSON.stringify(b.json)}`)
      const copied = await notesOf(b.json.id)
      const sig = (ns) => JSON.stringify(ns.map((n) => [n.n, n.kind, n.text, n.author]))
      expect(sig(copied) === sig(notes), `branch notes ${sig(copied)} != ${sig(notes)}`)
      return `pin icon on trace row; tile showed a note mid-stream; tile: ${brief(rows, 120)}; branch copied ${copied.length} note(s)`
    },
    { ui: true, timeout: 180_000 }
  )
}

let exitCode = 0
try {
  await main()
} catch (e) {
  console.error('suite aborted:', e)
  exitCode = 2
} finally {
  try {
    await S.api('DELETE', '/api/integrations/rly')
  } catch {}
  S.close()
  await app.quit()
  const leftover = app.profileProcesses()
  const fails = writeReport()
  const pass = rows.filter((r) => r.status === 'PASS').length
  console.log(`\n${pass}/${rows.length} passed, ${fails} failed; report: ${join(OUT, 'REPORT.md')}; leftover processes: ${leftover.length}`)
  if (fails || leftover.length) exitCode = exitCode || 1
}
process.exit(exitCode)
