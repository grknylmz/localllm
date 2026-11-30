#!/usr/bin/env node
// Live end-to-end suite: drives the real Electron app (real daemon, llama-server and model sources)
// through the Chrome DevTools Protocol, takes a screenshot per scenario and writes a report.
//
//   node e2e/run.mjs [--fresh] [--profile <dir>] [--out <dir>]
//
// Runs against an isolated profile (LOCALLLM_USER_DATA), never the user's real data. The profile
// is kept between runs so models are downloaded once; --fresh wipes it first (~7 GB of downloads).
import { spawn } from 'node:child_process'
import { existsSync, mkdirSync, rmSync, writeFileSync } from 'node:fs'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { writeFixtures } from './fixtures.mjs'
import { App, Session, sleep } from './harness.mjs'

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..')
const arg = (name, dflt) => {
  const i = process.argv.indexOf(name)
  return i > 0 ? process.argv[i + 1] : dflt
}
const OUT = resolve(arg('--out', join(ROOT, 'e2e-results')))
const PROFILE = resolve(arg('--profile', join(OUT, 'profile')))
const SCREENS = join(OUT, 'screens')
const FIX = join(OUT, 'fixtures')

if (process.argv.includes('--fresh')) rmSync(PROFILE, { recursive: true, force: true })
rmSync(SCREENS, { recursive: true, force: true })
mkdirSync(SCREENS, { recursive: true })
mkdirSync(PROFILE, { recursive: true })
writeFixtures(FIX)

// --cdp-port lets a second suite run while another instance holds the default 9333.
const CDP_PORT = Number(arg('--cdp-port', '9333'))
const app = new App({ appDir: join(ROOT, 'app'), profile: PROFILE, port: CDP_PORT })
const S = new Session()
const results = []

// ---------- helpers ----------
const searchBox = `document.querySelector('input[placeholder^="Search"]')`
const composer = `document.querySelector('textarea[placeholder^="Message"]')`
const Q06 = 'Qwen3-0.6B-GGUF Q4_K_M'
const VLM = 'SmolVLM-256M-Instruct-GGUF Q8_0'
const VLM2 = 'SmolVLM2-2.2B-Instruct-GGUF Q4_K_M'
const OL = 'llama3.2:1b Q8_0'
const Q4B = 'Qwen3-4B-GGUF Q4_K_M'

const models = async () => (await S.api('GET', '/api/models')).json
const M = async (name) => (await models()).find((m) => m.display_name === name)
const runtime = async () => (await S.api('GET', '/api/runtime')).json
const downloads = async () => (await S.api('GET', '/api/downloads')).json
const dl = async (variant, source) => (await downloads()).find((d) => d.variant === variant && (!source || d.source === source))

async function waitDl(variant, statuses, timeout = 600_000, source) {
  const t0 = Date.now()
  while (Date.now() - t0 < timeout) {
    const d = await dl(variant, source)
    if (d && statuses.includes(d.status)) return d
    await sleep(1000)
  }
  throw new Error(`timeout: ${variant} not in ${statuses}`)
}

/** Removes a model (and finished download rows) so a scenario can download it from scratch. */
async function ensureAbsent(source, repo, variant) {
  for (const m of (await models()).filter((m) => m.source === source && m.repo === repo && m.variant === variant)) {
    await S.api('DELETE', `/api/models/${m.id}`)
  }
  for (const d of (await downloads()).filter((d) => d.source === source && d.repo === repo && d.variant === variant)) {
    if (!['completed', 'failed', 'cancelled'].includes(d.status)) await S.api('POST', `/api/downloads/${d.id}/cancel`)
    await S.api('DELETE', `/api/downloads/${d.id}`)
  }
}

/** Downloads through the API unless already in the library (setup for scenarios that need a model). */
async function ensureModel(source, repo, variant, name) {
  if (await M(name)) return
  const r = await S.api('POST', '/api/downloads', { source, id: repo, variant_key: variant })
  if (r.status >= 400 && r.json.error !== 'already_exists') throw new Error(`download ${name}: ${JSON.stringify(r.json)}`)
  const d = await waitDl(variant, ['completed', 'failed'], 900_000, source)
  if (d.status !== 'completed') throw new Error(`download ${name}: ${d.error}`)
}

/** Opens a search result (closing any open drawer first so it remounts with fresh state). */
async function openResult(name, author) {
  await S.ev(`(document.querySelector('aside button[aria-label="Close"]')?.click(), 1)`)
  await sleep(250)
  await S.ev(`(() => { const b = T.all('li button').find(b => { const l = T.txt(b).split('\\n').map(s => s.trim()); return l[0] === ${JSON.stringify(name)} && (${JSON.stringify(author ?? '')} === '' || l.some(x => x.startsWith(${JSON.stringify(author ?? '')}))); }); if (!b) throw new Error('result not found: ${name}'); b.click(); return true; })()`)
}

async function searchFor(source, chip, query, resultName) {
  await S.go('#/discover', 'Hugging Face')
  await S.ev(`T.click(${JSON.stringify(source)})`)
  if (chip) await S.ev(`T.click(${JSON.stringify(chip)})`)
  await S.ev(`T.type(${searchBox}, ${JSON.stringify(query)})`)
  await S.waitFor(
    `!T.body().includes('Searching') && T.all('li button').some(b => T.txt(b).split('\\n')[0].trim() === ${JSON.stringify(resultName)})`,
    40_000,
    'result ' + resultName
  )
}

async function uiDownload(source, chip, query, resultName, variantKey, resultAuthor) {
  await searchFor(source, chip, query, resultName)
  await openResult(resultName, resultAuthor)
  await S.waitFor(`T.all('tr').some(r => T.txt(r).includes(${JSON.stringify(variantKey)}))`, 90_000, 'variant ' + variantKey)
  await S.ev(`(() => { const row = T.all('tr').find(r => T.all('div', r).some(d => T.txt(d).split(' · ')[0] === ${JSON.stringify(variantKey)})) || T.all('tr').find(r => T.txt(r).includes(${JSON.stringify(variantKey)})); row.scrollIntoView({ block: 'center' }); T.all('button', row).find(b => T.txt(b) === 'Download').click(); return 1; })()`)
  await sleep(1200)
}

const rowBtn = (name, label) =>
  S.ev(`(() => { const row = T.row(${JSON.stringify(name)}); if (!row) throw new Error('row ${name}'); row.scrollIntoView({ block: 'center' }); const b = T.all('button', row).find(b => T.txt(b) === ${JSON.stringify(label)} || b.getAttribute('aria-label') === ${JSON.stringify(label)}); if (!b) throw new Error('button ${label}'); b.click(); return 1; })()`)
const rowText = (name) => S.ev(`T.txt(T.row(${JSON.stringify(name)}))`)
const waitRow = (name, re, timeout = 90_000) => S.waitFor(`${re}.test(T.txt(T.row(${JSON.stringify(name)})))`, timeout, `${name} ${re}`)

async function sendMsg(text) {
  await S.waitFor(`!!${composer} && !${composer}.disabled`, 15_000, 'composer')
  await S.ev(`T.type(${composer}, ${JSON.stringify(text)})`)
  await S.ev(`T.key(${composer}, 'Enter')`)
  await S.waitFor(`T.all('button').some(b => T.txt(b).includes('Stop'))`, 10_000).catch(() => {})
}
async function waitIdle(timeout = 180_000) {
  await S.waitFor(`!T.all('button').some(b => T.txt(b).includes('Stop'))`, timeout, 'stream end')
  await sleep(700)
}
const chatId = async () => (await S.ev('location.hash')).split('/')[2]
const msgs = async (id) => (await S.api('GET', `/api/chats/${id || (await chatId())}/messages`)).json
const lastReply = async () => (await msgs()).filter((m) => m.role === 'assistant').at(-1)
async function chatFromLibrary(name) {
  await S.go('#/library', 'Library')
  await S.waitFor(`!!T.row(${JSON.stringify(name)})`, 10_000, 'library row ' + name)
  await rowBtn(name, 'Chat')
  await S.waitFor(`location.hash.startsWith('#/chat/') && !!${composer}`, 10_000)
}
async function openChatSettings() {
  if (!(await S.ev(`!!T.find('System prompt', 'div')`))) await S.ev(`document.querySelector('button[title="Chat settings"]').click()`)
  await S.waitFor(`!!T.find('System prompt', 'div')`, 5000)
}
const chatRow = (title) => `T.all('aside div').find(d => d.classList.contains('group') && T.txt(d).startsWith(${JSON.stringify(title)}))`
/** Title `send` derives from a first message (kept until the model-written title lands). */
const placeholderTitle = (text) => [...text.trim()].slice(0, 60).join('').trim()
/** Chat title once the model-written title (async `chat.updated` after the first reply) has landed, or the placeholder after `timeout`. */
async function settledTitle(id, timeout = 15_000) {
  const first = (await msgs(id)).find((m) => m.role === 'user')
  const placeholder = placeholderTitle(first?.content ?? '')
  const t0 = Date.now()
  let title = (await S.api('GET', '/api/chats')).json.find((c) => c.id === id).title
  while (title === placeholder && Date.now() - t0 < timeout) {
    await sleep(500)
    title = (await S.api('GET', '/api/chats')).json.find((c) => c.id === id).title
  }
  return title
}
/** The chat whose first user message starts with `prefix` (titles change once the model names a chat). */
async function chatByFirstMessage(prefix) {
  for (const c of (await S.api('GET', '/api/chats')).json) {
    if ((await msgs(c.id)).find((m) => m.role === 'user')?.content.startsWith(prefix)) return c
  }
  throw new Error('no chat whose first message starts with ' + prefix)
}
const drop = (names) => S.dropFiles(FIX, names)

async function connect() {
  await S.connect(CDP_PORT)
  await S.send('Page.bringToFront')
}

async function scenario(name, fn) {
  const n = results.length + 1
  const slug = `${String(n).padStart(2, '0')}-${name.toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/-+$/, '').slice(0, 60)}`
  const t0 = Date.now()
  let pass = true
  let notes = ''
  try {
    notes = (await fn((suffix) => S.shot(join(SCREENS, `${slug}-${suffix}.png`)))) ?? ''
  } catch (e) {
    pass = false
    notes = 'FAIL: ' + e.message
  }
  await sleep(300)
  try {
    await S.shot(join(SCREENS, `${slug}.png`))
  } catch (e) {
    notes += ` (screenshot failed: ${e.message})`
  }
  const rec = { n, name, pass, notes: String(notes).replace(/\s+/g, ' ').slice(0, 500), shot: `screens/${slug}.png`, secs: ((Date.now() - t0) / 1000).toFixed(1) }
  results.push(rec)
  console.log(`${pass ? 'PASS' : 'FAIL'} #${n} ${name} (${rec.secs}s) ${rec.notes}`)
}

function writeReport() {
  const pass = results.filter((r) => r.pass).length
  const md = [
    `# LocalLLM live E2E run — ${new Date().toISOString()}`,
    '',
    'Driver: Chrome DevTools Protocol against the real Electron app (`electron-vite dev`) with an isolated profile; real daemon, llama-server and network sources.',
    `Result: **${pass}/${results.length} passed**.`,
    '',
    '| # | Scenario | Result | Evidence | Screenshot |',
    '|---|---|---|---|---|',
    ...results.map((r) => `| ${r.n} | ${r.name} | ${r.pass ? 'PASS' : 'FAIL'} | ${r.notes.replace(/\|/g, '/')} | [png](${r.shot}) |`)
  ].join('\n')
  writeFileSync(join(OUT, 'REPORT.md'), md + '\n')
  return pass
}

// ---------- scenarios ----------
async function main() {
  console.log(`profile: ${PROFILE}`)
  await app.launch()
  await connect()

  await scenario('App launches and daemon connects', async () => {
    await S.go('#/discover', 'Hugging Face')
    await S.waitFor(`T.body().includes('Daemon connected')`, 15_000)
    const health = await S.api('GET', '/api/health')
    const unauth = await fetch(S.info.baseUrl + '/api/health')
    if (!health.json.ok || unauth.status !== 401) throw new Error('health/auth check failed')
    return `health ok; unauthenticated request → ${unauth.status}`
  })

  await scenario('Left nav reaches every route', async () => {
    const routes = [
      ['Library', '#/library', 'Library'],
      ['Chat', '#/chat', 'Search chats'],
      ['Compare', '#/compare', 'Compare'],
      ['Settings', '#/settings', 'Hugging Face token'],
      ['Discover', '#/discover', 'Discover']
    ]
    for (const [label, hash, marker] of routes) {
      await S.ev(`T.click(${JSON.stringify(label)}, 'a, button', false)`)
      await S.waitFor(`location.hash.startsWith(${JSON.stringify(hash)}) && (T.body().includes(${JSON.stringify(marker)}) || !!document.querySelector('[placeholder^="${marker}"]'))`, 5000, label)
    }
    return 'visited ' + routes.map((r) => r[0]).join(', ')
  })

  await scenario('HF search with debounce', async () => {
    await S.ev(`T.click('Hugging Face')`)
    // Runtime defaults to Any; the GGUF choice persists for later scenarios. Author stays Any.
    await S.ev(`T.click('GGUF')`)
    for (const part of ['m', 'mi', 'mis', 'mistral']) {
      await S.ev(`T.type(${searchBox}, ${JSON.stringify(part)})`)
      await sleep(80)
    }
    await S.waitFor(`!T.body().includes('Searching') && T.all('li button').filter(b => /mistral/i.test(T.txt(b))).length >= 5`, 30_000, 'mistral results')
    const names = await S.ev(`T.all('li button').map(b => T.txt(b).split('\\n')[0])`)
    return `${names.length} results, ${names.filter((n) => /mistral/i.test(n)).length} contain "mistral"; first: ${names[0]}`
  })

  /** Selects an author chip, waits for the list to settle, and checks every result's author via the API. */
  async function checkAuthor(author) {
    await S.ev(`T.click(${JSON.stringify(author)})`)
    const r = await S.api('GET', `/api/catalog/search?source=hf&q=qwen3&author=${author}&page=0`)
    const first = r.json.items[0]?.name
    await S.waitFor(`!T.body().includes('Searching') && T.txt(T.all('li button')[0]).split('\\n')[0].trim() === ${JSON.stringify(first)}`, 30_000, `${author} results`)
    const foreign = r.json.items.filter((i) => i.author !== author).length
    if (!r.json.items.length || foreign) throw new Error(`${author}: ${r.json.items.length} results, ${foreign} by other authors`)
    return `${author}: ${r.json.items.length} results, all by ${author}`
  }

  await scenario('Author chip unsloth filters results', async () => {
    await S.ev(`T.type(${searchBox}, 'qwen3')`)
    return checkAuthor('unsloth')
  })

  await scenario('Author chips bartowski and lmstudio-community', async () => {
    return [await checkAuthor('bartowski'), await checkAuthor('lmstudio-community')].join('; ')
  })

  await scenario('ggml-org SmolVLM detail shows vision and mmproj', async () => {
    await searchFor('Hugging Face', 'ggml-org', 'SmolVLM-256M', 'SmolVLM-256M-Instruct-GGUF')
    await openResult('SmolVLM-256M-Instruct-GGUF')
    await S.waitFor(`T.body().includes('Variants') && T.body().includes('+mmproj')`, 30_000)
    const vision = await S.ev(`T.all('aside span').some(s => T.txt(s) === 'Vision')`)
    if (!vision) throw new Error('no vision badge')
    const d = await S.api('GET', '/api/catalog/detail?source=hf&id=ggml-org/SmolVLM-256M-Instruct-GGUF')
    return `vision badge; mmproj=${d.json.variants[0].mmproj.path}; variants=${d.json.variants.map((v) => v.quant).join(',')}`
  })

  await scenario('Qwen3-0.6B detail: recommended, fit, ctx, license', async () => {
    await searchFor('Hugging Face', 'unsloth', 'Qwen3-0.6B', 'Qwen3-0.6B-GGUF')
    await openResult('Qwen3-0.6B-GGUF')
    await S.waitFor(`T.body().includes('Recommended') && T.body().includes('ctx 40k') && T.body().includes('apache-2.0')`, 30_000)
    await S.ev(`T.find('Recommended', 'span').scrollIntoView({ block: 'center' })`)
    const fits = await S.ev(`(T.body().match(/\\bFits\\b/g) || []).length`)
    const d = await S.api('GET', '/api/catalog/detail?source=hf&id=unsloth/Qwen3-0.6B-GGUF')
    return `recommended=${d.json.recommended}; ${fits} Fits badges; ctx 40k + license badges`
  })

  await scenario('Too-large model asks before downloading', async () => {
    await searchFor('Hugging Face', 'unsloth', 'DeepSeek-V3', 'DeepSeek-V3-GGUF')
    await openResult('DeepSeek-V3-GGUF')
    await S.waitFor(`T.body().includes('Variants') && /Too large/i.test(T.body())`, 40_000, 'too large badge')
    S.dialogs = []
    S.acceptDialogs = false
    const before = (await downloads()).length
    await S.ev(`(() => { const row = T.all('tr').find(r => /Too large/i.test(T.txt(r))); row.scrollIntoView({ block: 'center' }); T.all('button', row).find(b => T.txt(b) === 'Download').click(); return 1; })()`)
    await sleep(1000)
    S.acceptDialogs = true
    if (!S.dialogs.length) throw new Error('no confirm dialog')
    if ((await downloads()).length !== before) throw new Error('download created despite dismiss')
    return `confirm: "${S.dialogs[0].slice(0, 80)}…"; dismissed → no download`
  })

  await scenario('HF Load more pagination', async () => {
    await searchFor('Hugging Face', null, 'llama', (await S.api('GET', '/api/catalog/search?source=hf&q=llama&page=0')).json.items[0].name)
    const before = await S.ev(`T.all('li button').length`)
    await S.ev(`T.click('Load more')`)
    await S.waitFor(`T.all('li button').length > ${before}`, 30_000, 'more items')
    const after = await S.ev(`T.all('li button').length`)
    await S.ev(`T.all('li button')[${before}].scrollIntoView({ block: 'center' })`)
    return `items ${before} → ${after}`
  })

  await scenario('Ollama search shows description and sizes', async () => {
    await searchFor('Ollama', null, 'llama3.2', 'llama3.2')
    const b = await S.body()
    if (!b.includes('Llama 3.2 goes small')) throw new Error('no description')
    return `description shown; sizes 1b/3b=${b.includes('1b') && b.includes('3b')}; llama3.2-vision listed=${b.includes('llama3.2-vision')}`
  })

  await scenario('Ollama detail lists tags with quants', async () => {
    await openResult('llama3.2')
    await S.waitFor(`T.body().includes('Variants') && T.body().includes('Q4_K_M')`, 60_000, 'ollama variants')
    const d = await S.api('GET', '/api/catalog/detail?source=ollama&id=llama3.2')
    return `${d.json.variants.length} tags; quants=${[...new Set(d.json.variants.map((v) => v.quant))].join(',')}; recommended=${d.json.recommended}`
  })

  await scenario('ModelScope search', async () => {
    await searchFor('ModelScope', null, 'qwen3', (await S.api('GET', '/api/catalog/search?source=modelscope&q=qwen3&page=0')).json.items[0].name)
    const chips = await S.ev(`T.body().includes('bartowski')`)
    return `${await S.ev(`T.all('li button').length`)} results; HF author chips hidden=${!chips}`
  })

  await scenario('Sort results on every provider', async (shot) => {
    const sorts = (await S.api('GET', '/api/catalog/sorts')).json
    // Fields that must be non-increasing for a given sort (when the provider returns them).
    const monotone = { downloads: (i) => i.downloads, likes: (i) => i.likes, updated: (i) => i.updated }
    const notes = []
    for (const [label, source, q] of [['Hugging Face', 'hf', 'qwen'], ['Ollama', 'ollama', ''], ['ModelScope', 'modelscope', 'qwen']]) {
      await S.go('#/discover', 'Hugging Face')
      await S.ev(`T.click(${JSON.stringify(label)})`)
      await S.ev(`T.type(${searchBox}, ${JSON.stringify(q)})`)
      const checked = []
      for (const opt of sorts[source]) {
        const r = await S.api('GET', `/api/catalog/search?source=${source}&q=${q}&sort=${opt.id}&page=0`)
        if (r.status !== 200 || !r.json.items?.length) throw new Error(`${source}/${opt.id}: ${r.status} ${JSON.stringify(r.json).slice(0, 120)}`)
        const key = monotone[opt.id]
        // Popularity on Ollama is not strictly by download count; only check fields the sort is defined on.
        if (key && !(source === 'ollama' && opt.id === 'downloads')) {
          const vals = r.json.items.map(key).filter((v) => v != null)
          const bad = vals.findIndex((v, i) => i > 0 && v > vals[i - 1])
          if (bad > 0) throw new Error(`${source}/${opt.id} not descending at #${bad}: ${vals[bad - 1]} < ${vals[bad]}`)
        }
        await S.ev(`T.select(document.querySelector('select[aria-label="Sort results"]'), ${JSON.stringify(opt.id)})`)
        await S.waitFor(
          `!T.body().includes('Searching') && T.txt(T.all('li button')[0]).split('\\n')[0].trim() === ${JSON.stringify(r.json.items[0].name)}`,
          40_000,
          `${source} ${opt.id} results`
        )
        checked.push(opt.label)
      }
      await shot(source)
      // Restore the default ordering so later scenarios see the usual first results.
      await S.ev(`T.select(document.querySelector('select[aria-label="Sort results"]'), ${JSON.stringify(sorts[source][0].id)})`)
      notes.push(`${label}: ${checked.join(', ')}`)
    }
    const bad = await S.api('GET', '/api/catalog/search?source=ollama&sort=likes')
    if (bad.status !== 400 || bad.json.error !== 'bad_sort') throw new Error('invalid sort accepted')
    return `${notes.join('; ')}; ordering verified; unsupported sort → 400 bad_sort`
  })

  await scenario('Filters: runtime, task, parameters, leaderboard', async (shot) => {
    const notes = []
    const vlm = await S.api('GET', '/api/catalog/search?source=hf&format=mlx&task=image-text-to-text&page=0')
    if (vlm.status !== 200 || !vlm.json.items?.length) throw new Error(`hf mlx vlm: ${vlm.status} ${JSON.stringify(vlm.json).slice(0, 120)}`)
    const offTask = vlm.json.items.filter((i) => i.format !== 'mlx' || i.task !== 'image-text-to-text')
    if (offTask.length) throw new Error(`hf mlx vlm: ${offTask.length} items off format/task, e.g. ${offTask[0].id} ${offTask[0].format} ${offTask[0].task}`)
    notes.push(`HF MLX image-text-to-text: ${vlm.json.items.length}`)

    const small = await S.api('GET', '/api/catalog/search?source=ollama&params_max=3&page=0')
    if (small.status !== 200) throw new Error(`ollama params_max: ${small.status}`)
    const sizeOf = (t) => parseFloat(t) * (t.endsWith('b') ? 1e9 : 1e6)
    for (const i of small.json.items) {
      const sizes = i.tags.slice(1).filter((t) => /^\d+(\.\d+)?[bm]$/.test(t))
      if (!sizes.length || sizes.some((t) => sizeOf(t) > 3e9)) throw new Error(`ollama ${i.id}: sizes ${sizes.join(',') || 'none'}`)
    }
    notes.push(`Ollama ≤3B: ${small.json.items.length} (next_page=${small.json.next_page})`)

    const ms = await S.api('GET', '/api/catalog/search?source=modelscope&format=mlx&q=qwen&page=0')
    if (ms.status !== 200 || !ms.json.items?.length) throw new Error(`modelscope mlx: ${ms.status} ${JSON.stringify(ms.json).slice(0, 120)}`)
    if (ms.json.items.some((i) => i.format !== 'mlx')) throw new Error('modelscope mlx: non-MLX item')
    const first = ms.json.items[0]
    const d = await S.api('GET', `/api/catalog/detail?source=modelscope&id=${encodeURIComponent(first.id)}&format=mlx`)
    if (d.status !== 200 || d.json.format !== 'mlx' || !(d.json.variants.length === 1 || d.json.unsupported != null))
      throw new Error(`modelscope mlx detail ${first.id}: ${d.status} format=${d.json.format} variants=${d.json.variants?.length} unsupported=${d.json.unsupported}`)
    notes.push(`ModelScope MLX: ${ms.json.items.length}, ${first.id} → ${d.json.variants.length} variant`)

    const bad = await S.api('GET', '/api/catalog/search?source=ollama&format=mlx')
    if (bad.status !== 400 || bad.json.error !== 'bad_format') throw new Error(`ollama mlx: ${bad.status} ${bad.json.error}`)

    const lb = await S.api('GET', '/api/catalog/leaderboard?bench=swe-bench-verified')
    if (lb.status !== 200 || lb.json.length <= 10) throw new Error(`leaderboard: ${lb.status} ${lb.json.length} entries`)
    if (lb.json.some((e, i) => e.rank !== i + 1 || typeof e.value !== 'number')) throw new Error('leaderboard: ranks or values malformed')
    notes.push(`SWE-bench Verified: ${lb.json.length} entries, #1 ${lb.json[0].model_id} ${lb.json[0].value}`)

    await S.go('#/discover', 'Hugging Face')
    await S.ev(`T.click('Hugging Face')`)
    await S.ev(`T.click('MLX')`)
    await S.waitFor(`!T.body().includes('Searching') && T.all('li button').some(b => T.txt(b).includes('MLX'))`, 40_000, 'MLX results')
    await S.ev(`T.select(document.querySelector('select[aria-label="Benchmark"]'), 'swe-bench-verified')`)
    await S.ev(`T.click('Rank by score')`)
    // Tile labels are uppercased by CSS, and innerText follows text-transform.
    await S.waitFor(`/Leaderboard ·/i.test(T.body()) && T.all('li button').length > 0`, 30_000, 'leaderboard rows')
    await shot('leaderboard')
    const picked = await S.ev(`(() => { const b = T.all('li button')[0]; const name = T.txt(b).split('\\n')[0].trim(); b.click(); return name; })()`)
    await S.waitFor(`!/Leaderboard ·/i.test(T.body()) && !T.body().includes('Searching') && /Results ·/i.test(T.body())`, 40_000, 'search after pick')
    notes.push(`picked ${picked} → ${await S.ev(`T.all('li button').length`)} MLX results`)
    await S.ev(`T.click('GGUF')`)
    return notes.join('; ')
  })

  await scenario('ModelScope detail lists variants (git listing)', async () => {
    await searchFor('ModelScope', null, 'Qwen3-0.6B-GGUF', 'Qwen3-0.6B-GGUF')
    await openResult('Qwen3-0.6B-GGUF', 'unsloth')
    await S.waitFor(`T.body().includes('Variants') && /Q4_K_M/.test(T.txt(document.querySelector('aside')))`, 60_000, 'modelscope variants')
    const d = await S.api('GET', '/api/catalog/detail?source=modelscope&id=unsloth/Qwen3-0.6B-GGUF')
    const withSha = d.json.variants.filter((v) => v.files.every((f) => f.sha256)).length
    return `${d.json.variants.length} variants, ${withSha} with sha256 for every file; license=${d.json.license}; arch=${d.json.arch}; recommended=${d.json.recommended}`
  })

  await scenario('Gated HF repo without token routes to Settings', async () => {
    if ((await S.api('GET', '/api/secrets/hf-token')).json.set) return 'skipped check: a Hugging Face token is set in the Keychain'
    await searchFor('Hugging Face', null, 'gemma-3-1b-it-qat-q4_0-gguf', 'gemma-3-1b-it-qat-q4_0-gguf')
    const lock = await S.ev(`!!document.querySelector('[title^="Gated"]')`)
    await openResult('gemma-3-1b-it-qat-q4_0-gguf')
    await S.waitFor(`T.body().includes('Variants')`, 30_000)
    await S.ev(`T.click('Download')`)
    await S.waitFor(`location.hash.startsWith('#/settings')`, 5000, 'settings route')
    return `lock icon=${lock}; Download → ${await S.ev('location.hash')}`
  })

  await scenario('Download Qwen3-0.6B from Hugging Face', async () => {
    await ensureAbsent('hf', 'unsloth/Qwen3-0.6B-GGUF', 'Qwen3-0.6B-Q4_K_M')
    await uiDownload('Hugging Face', 'unsloth', 'Qwen3-0.6B', 'Qwen3-0.6B-GGUF', 'Qwen3-0.6B-Q4_K_M')
    await S.waitFor(`T.body().includes('Downloading')`, 10_000).catch(() => {})
    const d = await waitDl('Qwen3-0.6B-Q4_K_M', ['completed', 'failed'], 600_000, 'hf')
    if (d.status !== 'completed') throw new Error(d.error)
    const m = await M(Q06)
    return `completed ${(d.total_bytes / 1e6).toFixed(0)} MB (sha256 verified); library arch=${m.arch}, ctx_max=${m.ctx_max}`
  })

  await scenario('Downloaded variant marked; duplicate download rejected', async () => {
    await searchFor('Hugging Face', 'unsloth', 'Qwen3-0.6B', 'Qwen3-0.6B-GGUF')
    await S.waitFor(`T.all('li button').some(b => T.txt(b).split('\\n')[0].trim() === 'Qwen3-0.6B-GGUF' && T.txt(b).includes('Downloaded'))`, 10_000, 'Downloaded badge')
    await openResult('Qwen3-0.6B-GGUF')
    await S.waitFor(`T.all('tr').some(r => T.txt(r).includes('Qwen3-0.6B-Q4_K_M'))`, 30_000)
    await S.waitFor(`(() => { const r = T.all('tr').find(r => T.txt(r).includes('Qwen3-0.6B-Q4_K_M')); return T.txt(r).includes('In library') && !T.all('button', r).some(b => T.txt(b) === 'Download'); })()`, 10_000, 'In library row')
    const r = await S.api('POST', '/api/downloads', { source: 'hf', id: 'unsloth/Qwen3-0.6B-GGUF', variant_key: 'Qwen3-0.6B-Q4_K_M' })
    if (r.status !== 409 || r.json.error !== 'already_exists') throw new Error(`duplicate POST → ${r.status} ${JSON.stringify(r.json)}`)
    return `results row has "Downloaded" badge; Q4_K_M row shows "In library" instead of Download; API duplicate → ${r.status} ${r.json.error}`
  })

  await scenario('Download vision model with live progress', async (shot) => {
    await ensureAbsent('hf', 'ggml-org/SmolVLM-256M-Instruct-GGUF', 'SmolVLM-256M-Instruct-Q8_0')
    await uiDownload('Hugging Face', 'ggml-org', 'SmolVLM-256M', 'SmolVLM-256M-Instruct-GGUF', 'SmolVLM-256M-Instruct-Q8_0')
    await S.go('#/library', 'Library')
    await S.waitFor(`/MB\\/s|ETA/.test(T.body())`, 20_000, 'progress line')
    const line = await S.ev(`T.body().split('\\n').filter(l => /MB\\/s|ETA/.test(l)).slice(0, 2).join(' | ')`)
    await shot('progress')
    const d = await waitDl('SmolVLM-256M-Instruct-Q8_0', ['completed', 'failed'])
    if (d.status !== 'completed') throw new Error(d.error)
    return `progress "${line}"; completed ${(d.total_bytes / 1e6).toFixed(0)} MB (model + mmproj, sha256 verified)`
  })

  await scenario('Pause and resume Ollama download', async (shot) => {
    await ensureAbsent('ollama', 'llama3.2', '1b')
    await uiDownload('Ollama', null, 'llama3.2', 'llama3.2', '1b')
    await S.go('#/library', 'Library')
    await S.waitFor(`!!T.card('llama3.2', 'Pause')`, 20_000)
    await sleep(2500)
    await S.ev(`T.all('button', T.card('llama3.2', 'Pause')).find(b => T.txt(b) === 'Pause').click()`)
    const p = await waitDl('1b', ['paused'], 15_000)
    await S.waitFor(`T.body().includes('paused')`, 5000)
    await shot('paused')
    await sleep(1500)
    const still = (await dl('1b')).done_bytes
    await S.ev(`T.click('Resume')`)
    const d = await waitDl('1b', ['completed', 'failed'])
    if (d.status !== 'completed') throw new Error(d.error)
    return `paused at ${(p.done_bytes / 1e6).toFixed(0)} MB (no growth while paused: ${still === p.done_bytes}); resumed → completed ${(d.total_bytes / 1e9).toFixed(2)} GB, sha256 match`
  })

  await scenario('Max two concurrent downloads, rest queued', async () => {
    const vs = ['Qwen3-0.6B-UD-IQ1_S', 'Qwen3-0.6B-UD-IQ1_M', 'Qwen3-0.6B-UD-IQ2_XXS']
    for (const v of vs) await ensureAbsent('hf', 'unsloth/Qwen3-0.6B-GGUF', v)
    for (const v of vs) await S.api('POST', '/api/downloads', { source: 'hf', id: 'unsloth/Qwen3-0.6B-GGUF', variant_key: v })
    await S.go('#/library', 'Library')
    await sleep(1000)
    const st = (await downloads()).filter((d) => vs.includes(d.variant)).map((d) => d.status)
    const downloading = st.filter((s) => s === 'downloading').length
    const queued = st.filter((s) => s === 'queued').length
    if (downloading > 2 || queued < 1) throw new Error('statuses: ' + st)
    await waitDl('Qwen3-0.6B-UD-IQ1_S', ['completed'])
    await waitDl('Qwen3-0.6B-UD-IQ1_M', ['completed'])
    await waitDl('Qwen3-0.6B-UD-IQ2_XXS', ['completed'])
    return `initial statuses ${st.join(', ')} (downloading=${downloading}, queued=${queued}); queued job started when a slot freed; all completed`
  })

  await scenario('Cancel active download deletes partial file', async () => {
    await ensureAbsent('hf', 'unsloth/Qwen3-1.7B-GGUF', 'Qwen3-1.7B-Q8_0')
    await S.api('POST', '/api/downloads', { source: 'hf', id: 'unsloth/Qwen3-1.7B-GGUF', variant_key: 'Qwen3-1.7B-Q8_0' })
    await S.go('#/library', 'Library')
    const t0 = Date.now()
    let d
    while (Date.now() - t0 < 60_000) {
      d = await dl('Qwen3-1.7B-Q8_0')
      if (d?.status === 'downloading' && d.done_bytes > 80e6) break
      await sleep(500)
    }
    const part = join(PROFILE, 'models/hf/unsloth__Qwen3-1.7B-GGUF/Qwen3-1.7B-Q8_0/Qwen3-1.7B-Q8_0.gguf.part')
    const hadPart = existsSync(part)
    await S.ev(`T.all('button', T.card('Qwen3-1.7B-Q8_0', 'Cancel')).find(b => T.txt(b) === 'Cancel').click()`)
    await waitDl('Qwen3-1.7B-Q8_0', ['cancelled'], 15_000)
    await sleep(500)
    if (!hadPart || existsSync(part)) throw new Error(`part before=${hadPart} after=${existsSync(part)}`)
    await S.waitFor(`/download history/i.test(T.body())`, 5000, 'history tile')
    await S.ev(`T.click('Show')`)
    await S.waitFor(`T.body().includes('cancelled')`, 5000)
    return `cancelled at ${(d.done_bytes / 1e6).toFixed(0)} MB; confirm "${S.dialogs.at(-1)}"; .part removed`
  })

  await scenario('Clear download history', async () => {
    const before = (await downloads()).length
    await S.ev(`T.click('Clear')`)
    await S.waitFor(`!/download history/i.test(T.body())`, 10_000)
    const after = await downloads()
    return `rows ${before} → ${after.length}`
  })

  await scenario('Download from ModelScope', async () => {
    const detail = (await S.api('GET', '/api/catalog/detail?source=modelscope&id=unsloth/Qwen3-0.6B-GGUF')).json
    const v = detail.variants.find((x) => x.quant === 'Q3_K_S') || detail.variants[0]
    await ensureAbsent('modelscope', 'unsloth/Qwen3-0.6B-GGUF', v.key)
    await uiDownload('ModelScope', null, 'Qwen3-0.6B-GGUF', 'Qwen3-0.6B-GGUF', v.key, 'unsloth')
    const d = await waitDl(v.key, ['completed', 'failed'], 600_000, 'modelscope')
    if (d.status !== 'completed') throw new Error(d.error)
    const m = (await models()).find((m) => m.source === 'modelscope' && m.variant === v.key)
    return `${v.key} ${(d.total_bytes / 1e6).toFixed(0)} MB from modelscope.cn, sha256 verified; library arch=${m.arch}, ctx_max=${m.ctx_max}`
  })

  await scenario('Download resumes automatically after app restart', async (shot) => {
    await ensureAbsent('hf', 'unsloth/Qwen3-4B-GGUF', 'Qwen3-4B-Q4_K_M')
    await S.api('POST', '/api/downloads', { source: 'hf', id: 'unsloth/Qwen3-4B-GGUF', variant_key: 'Qwen3-4B-Q4_K_M' })
    let d
    const t0 = Date.now()
    while (Date.now() - t0 < 60_000) {
      d = await dl('Qwen3-4B-Q4_K_M')
      if (d?.done_bytes > 300e6) break
      await sleep(500)
    }
    S.close()
    await app.quit()
    const leftover = app.profileProcesses().length
    await app.launch()
    await connect()
    const first = await dl('Qwen3-4B-Q4_K_M')
    await S.go('#/library', 'Library')
    await S.waitFor(`T.body().includes('Qwen3-4B-Q4_K_M') && /MB\\/s|ETA/.test(T.body())`, 30_000, 'resumed progress')
    await shot('resumed')
    const done = await waitDl('Qwen3-4B-Q4_K_M', ['completed', 'failed'], 900_000)
    if (done.status !== 'completed') throw new Error(done.error)
    return `quit at ${(d.done_bytes / 1e6).toFixed(0)} MB (${leftover} leftover processes); relaunch status=${first.status} at ${(first.done_bytes / 1e6).toFixed(0)} MB; completed ${(done.total_bytes / 1e9).toFixed(2)} GB, sha256 verified`
  })

  await scenario('Library lists models with metadata', async () => {
    await S.go('#/library', 'Library')
    const ms = await models()
    await S.waitFor(`T.all('tr').length > ${ms.length}`, 10_000)
    if (!(await rowText(VLM)).includes('Vision')) throw new Error('no vision badge')
    const footer = await S.ev(`T.body().split('\\n').find(l => /on disk/.test(l))`)
    return `${ms.length} models (${[...new Set(ms.map((m) => m.source))].join(', ')}); SmolVLM row has Vision badge; footer "${footer}"`
  })

  await scenario('Load then unload from Library', async (shot) => {
    for (const m of await models()) if (m.loaded) await S.api('POST', `/api/models/${m.id}/unload`)
    await rowBtn(Q06, 'Load')
    await waitRow(Q06, '/Ready/')
    await shot('ready')
    const port = (await runtime())[0]?.port
    await rowBtn(Q06, 'Unload')
    await waitRow(Q06, '/Not loaded/', 15_000)
    return `ready on port ${port}; after unload runtime=${(await runtime()).length} instances`
  })

  await scenario('Model load settings persist (ctx 4096)', async (shot) => {
    await rowBtn(Q06, 'Settings')
    await S.waitFor(`T.body().includes('load settings')`, 5000)
    await S.ev(`T.range(T.all('input[type=range]')[0], 4096)`)
    await S.waitFor(`T.body().includes('4,096 tokens')`, 3000)
    await shot('modal')
    await S.ev(`T.click('Apply')`)
    await S.waitFor(`!T.body().includes('load settings')`, 5000)
    await waitRow(Q06, '/4k \\/ 40k/', 5000)
    return `load_ctx=${(await M(Q06)).load_ctx}; row shows 4k / 40k`
  })

  await scenario('Changing ctx on a loaded model reloads it', async () => {
    const m = await M(Q06)
    await rowBtn(Q06, 'Load')
    await waitRow(Q06, '/Ready/')
    const port1 = (await runtime()).find((r) => r.model_id === m.id).port
    await rowBtn(Q06, 'Settings')
    await S.ev(`T.range(T.all('input[type=range]')[0], 8192)`)
    await S.waitFor(`T.body().includes('Applying will reload the model')`, 3000)
    await S.ev(`T.click('Apply')`)
    await sleep(1500)
    await waitRow(Q06, '/Ready/')
    const r2 = (await runtime()).find((r) => r.model_id === m.id)
    if (r2.port === port1) throw new Error('not reloaded')
    return `reload warning shown; port ${port1} → ${r2.port}; load_ctx=${(await M(Q06)).load_ctx}`
  })

  await scenario('Third load evicts least-recently-used model', async () => {
    for (const n of [VLM, OL]) {
      await rowBtn(n, 'Load')
      await waitRow(n, '/Ready/')
    }
    await waitRow(Q06, '/Not loaded/', 10_000)
    await sleep(6000) // evicted process gets SIGTERM and up to 5s to exit
    const rt = await runtime()
    const ms = await models()
    const names = rt.map((r) => ms.find((m) => m.id === r.model_id)?.display_name)
    const procs = app.profileProcesses().length - 1 // minus the daemon
    if (rt.length !== 2 || names.includes(Q06) || procs !== 2) throw new Error(`runtime=${names} procs=${procs}`)
    return `loaded: ${names.join(' + ')}; ${Q06} evicted; llama-server processes=${procs}`
  })

  await scenario('Delete model removes files and row', async () => {
    const name = 'Qwen3-0.6B-GGUF IQ1_M'
    const m = await M(name)
    const dir = dirname(m.primary_path)
    await rowBtn(name, 'Delete')
    await S.waitFor(`!T.row(${JSON.stringify(name)})`, 10_000)
    if (existsSync(dir) || (await M(name))) throw new Error('not removed')
    return `confirm "${S.dialogs.at(-1).slice(0, 60)}…"; row gone; directory deleted`
  })

  await scenario('Chat streams reply with Thinking block and stats', async (shot) => {
    await chatFromLibrary(Q06)
    await sendMsg('Explain Rust ownership in 3 bullets')
    await S.waitFor(`T.body().includes('Thinking')`, 90_000, 'thinking block')
    await shot('streaming')
    await waitIdle()
    const r = await lastReply()
    if (!r.reasoning || !r.content) throw new Error('missing reasoning/content')
    return `${r.content.length} chars + ${r.reasoning.length} reasoning chars; ${r.stats.tokens} tokens @ ${r.stats.tokens_per_sec} tok/s, TTFT ${r.stats.ttft_ms} ms`
  })

  await scenario('Change context length from the chat model line', async (shot) => {
    const before = await M(Q06)
    const target = before.load_ctx === 16384 ? 8192 : 16384
    const label = `${target / 1024}k`
    await S.ev(`document.querySelector('button[title="Context length"]').click()`)
    await S.waitFor(`!!document.querySelector('[role=menu]')`, 5000, 'context menu')
    const fitLabel = await S.ev(`T.txt(T.all('[role=menu] button').find(b => T.txt(b).startsWith('Max that fits')) || null)`)
    await shot('menu')
    await S.ev(`T.all('[role=menu] button[role=menuitemradio]').find(b => T.txt(b).split(/\\s+/).includes(${JSON.stringify(label)})).click()`)
    await S.waitFor(`!document.querySelector('[role=menu]')`, 15_000, 'menu closes after apply')
    const after = await M(Q06)
    if (after.load_ctx !== target) throw new Error(`load_ctx ${after.load_ctx} != ${target}`)
    await S.waitFor(`T.txt(document.querySelector('button[title="Context length"]')).includes(${JSON.stringify(`CTX ${label.toUpperCase()}`)})`, 5000, 'chip label')
    const tooBig = await S.api('PATCH', `/api/models/${before.id}`, { load_ctx: after.ctx_max * 4 })
    return `context ${before.load_ctx} → ${after.load_ctx} via header menu ("${(fitLabel || '').replace(/\n/g, ' ')}"); max_ctx_fit=${after.max_ctx_fit}, measured=${after.memory_measured}; oversize request → ${tooBig.status} (clamped to ctx_max ${tooBig.json.load_ctx})`
  })

  await scenario('Stop mid-reply keeps partial message', async () => {
    await sendMsg('Write a very long, detailed 1500-word story about a lighthouse keeper. /no_think')
    await S.waitFor(`/lighthouse/i.test(T.all('p').map(T.txt).join(' '))`, 60_000).catch(() => {})
    await sleep(1500)
    await S.ev(`T.click('Stop')`)
    await waitIdle(15_000)
    const id = await chatId()
    const partial = (await msgs(id)).at(-1)
    await S.ev(`document.querySelector('button[title="New chat"]').click()`)
    await S.waitFor(`location.hash !== '#/chat/${id}'`, 5000)
    await S.go('#/chat/' + id)
    // Compare alphanumerics only, so markdown rendering (emphasis, headings, dashes) doesn't matter.
    const probe = partial.content.toLowerCase().replace(/[^a-z0-9]/g, '').slice(-60)
    await S.waitFor(`T.body().toLowerCase().replace(/[^a-z0-9]/g, '').includes(${JSON.stringify(probe)})`, 10_000, 'partial reply rendered')
    if (partial.role !== 'assistant' || partial.stats) throw new Error('no partial saved')
    return `stopped after ${partial.content.length} chars; partial persisted and shown after switching chats`
  })

  await scenario('Regenerate replaces the last reply', async () => {
    const before = await lastReply()
    await S.waitFor(`T.all('button').some(b => T.txt(b).includes('Regenerate'))`, 10_000, 'regenerate button')
    await S.ev(`T.all('button').find(b => T.txt(b).includes('Regenerate')).click()`)
    await S.waitFor(`T.all('button').some(b => T.txt(b).includes('Stop'))`, 10_000).catch(() => {})
    await waitIdle()
    const after = await lastReply()
    if (after.id === before.id) throw new Error('not regenerated')
    return `partial (${before.content.length} chars) replaced by a complete reply (${after.content.length} chars, ${after.stats?.tokens} tokens)`
  })

  await scenario('Multi-turn context retention', async () => {
    await chatFromLibrary(Q06)
    await sendMsg('My name is Zeynep and my favorite number is 42. Just say OK. /no_think')
    await waitIdle()
    await sendMsg('What is my name and favorite number? /no_think')
    await waitIdle()
    const r = await lastReply()
    if (!/Zeynep/i.test(r.content) || !/42/.test(r.content)) throw new Error(r.content.slice(0, 150))
    return `reply: "${r.content.trim().slice(0, 100)}"`
  })

  await scenario('Markdown: code highlight, copy button, GFM table', async () => {
    await ensureModel('hf', 'unsloth/Qwen3-4B-GGUF', 'Qwen3-4B-Q4_K_M', Q4B)
    await chatFromLibrary(Q4B)
    await sendMsg('Repeat exactly the following markdown and nothing else:\n\n```python\ndef add(a, b):\n    return a + b\n```\n\n| Name | Age |\n|------|-----|\n| Ada | 36 |\n| Linus | 28 |\n\n/no_think')
    await waitIdle()
    const info = await S.ev(`(() => { const tbl = T.all('table').filter(t => !t.closest('aside')); tbl.at(-1)?.scrollIntoView({ block: 'center' }); return { pre: T.all('pre code').length, hl: T.all('pre span[class^="hljs-"]').length, tables: tbl.length, cells: tbl.at(-1) ? T.all('td', tbl.at(-1)).length : 0, copy: T.all('button').filter(b => /copy/i.test(T.txt(b) + (b.title || ''))).length }; })()`)
    if (!info.pre || !info.hl || !info.tables || !info.copy) throw new Error(JSON.stringify(info))
    await S.ev(`T.all('button').filter(b => /copy/i.test(T.txt(b) + (b.title || ''))).at(-1).click()`)
    const copied = await S.waitFor(`T.all('button').some(b => /copied/i.test(T.txt(b)))`, 3000).catch(() => false)
    return `code blocks=${info.pre} (${info.hl} hljs spans), tables=${info.tables} (${info.cells} cells), copy buttons=${info.copy}, "Copied" feedback=${!!copied}`
  })

  await scenario('System prompt changes model behaviour', async () => {
    await chatFromLibrary(Q4B)
    await openChatSettings()
    const ta = `T.find('System prompt', 'div').parentElement.querySelector('textarea')`
    await S.ev(`T.type(${ta}, 'You are a pirate. Always answer in pirate speak and start every reply with "Arr!".')`)
    await S.ev(`${ta}.dispatchEvent(new FocusEvent('focusout', { bubbles: true }))`)
    await sleep(800)
    const id = await chatId()
    if (!(await S.api('GET', '/api/chats')).json.find((c) => c.id === id).system_prompt.includes('pirate')) throw new Error('not saved')
    await sendMsg('What is the capital of Japan? /no_think')
    await waitIdle()
    const r = await lastReply()
    if (!/arr/i.test(r.content) || !/tokyo/i.test(r.content)) throw new Error(r.content.slice(0, 150))
    return `reply: "${r.content.trim().slice(0, 100)}"`
  })

  await scenario('Sampling params persist across reload and apply', async () => {
    await openChatSettings()
    await S.ev(`T.range(T.all('aside input[type=range]')[0], 0.2)`)
    await S.ev(`(() => { const cb = T.all('aside input[type=checkbox]')[0]; if (cb.checked) cb.click(); return 1; })()`)
    await S.waitFor(`!!document.querySelector('aside input[type=number]')`, 3000)
    await S.ev(`T.type(document.querySelector('aside input[type=number]'), '12')`)
    await sleep(1200)
    const id = await chatId()
    const p = (await S.api('GET', '/api/chats')).json.find((c) => c.id === id).params
    if (p.temperature !== 0.2 || p.max_tokens !== 12) throw new Error(JSON.stringify(p))
    await S.send('Page.reload')
    await sleep(2500)
    await S.waitFor(`!!${composer}`, 15_000)
    await openChatSettings()
    const ui = await S.ev(`({ temp: T.all('aside input[type=range]')[0].value, max: document.querySelector('aside input[type=number]')?.value })`)
    await sendMsg('Count from 1 to 100 separated by commas. /no_think')
    await waitIdle()
    const r = await lastReply()
    if (r.stats.tokens > 14) throw new Error('max_tokens not applied: ' + r.stats.tokens)
    return `saved {temperature:0.2,max_tokens:12}; after reload UI temp=${ui.temp} max=${ui.max}; reply capped at ${r.stats.tokens} tokens`
  })

  await scenario('Rename chat', async () => {
    const id = await chatId()
    const title = await settledTitle(id)
    await S.waitFor(`!!${chatRow(title)}`, 5000, 'sidebar row ' + title)
    await S.ev(`${chatRow(title)}.querySelector('button[title="Rename"]').click()`)
    await S.ev(`(() => { const inp = T.all('aside input').find(i => i.value === ${JSON.stringify(title)}); T.type(inp, 'Pirate geography quiz'); T.key(inp, 'Enter'); return 1; })()`)
    await S.waitFor(`T.body().includes('Pirate geography quiz')`, 5000)
    return `"${title.slice(0, 40)}" → "${(await S.api('GET', '/api/chats')).json.find((c) => c.id === id).title}"`
  })

  await scenario('Full-text search across chat history', async () => {
    await S.ev(`T.type(document.querySelector('input[placeholder^="Search chats"]'), 'lighthouse')`)
    await S.waitFor(`T.all('aside button').some(b => /lighthouse/i.test(T.txt(b)))`, 10_000, 'search hit')
    const hit = await S.ev(`T.txt(T.all('aside button').find(b => /lighthouse/i.test(T.txt(b)))).replace(/\\n/g, ' / ').slice(0, 100)`)
    const api = (await S.api('GET', '/api/chats/search?q=ownership')).json
    return `UI hit: ${hit}; API "ownership" → ${api.length} chats`
  })

  await scenario('Switch model mid-chat via composer picker', async () => {
    await S.ev(`T.type(document.querySelector('input[placeholder^="Search chats"]'), '')`)
    const id = await chatId()
    const ol = await M(OL)
    await S.ev(`document.querySelector('button[data-model-picker]').click()`)
    await S.waitFor(`!!document.querySelector(${JSON.stringify(`[data-model-option="${ol.id}"]`)})`, 5000, 'model picker option')
    await S.ev(`document.querySelector(${JSON.stringify(`[data-model-option="${ol.id}"]`)}).click()`)
    await sleep(800)
    if ((await S.api('GET', '/api/chats')).json.find((c) => c.id === id).model_id !== ol.id) throw new Error('not switched')
    await openChatSettings()
    await S.ev(`(() => { const cb = T.all('aside input[type=checkbox]')[0]; if (!cb.checked) cb.click(); return 1; })()`)
    await sleep(900)
    await sendMsg('In one sentence, who are you?')
    await waitIdle()
    const r = await lastReply()
    if (!(await runtime()).some((x) => x.model_id === ol.id && x.state === 'ready')) throw new Error('llama3.2 not running')
    return `chat.model_id → ${OL}; reply (${r.stats.tokens} tok): "${r.content.trim().slice(0, 80)}"`
  })

  await scenario('Markdown file attachment via drag-and-drop', async (shot) => {
    await chatFromLibrary(Q4B)
    await drop(['project-notes.md'])
    await S.waitFor(`T.body().includes('project-notes.md')`, 10_000, 'chip')
    await shot('chip')
    await sendMsg('According to the attached notes, what is the secret code word and who is the lead engineer? /no_think')
    await waitIdle()
    const r = await lastReply()
    if (!/TANGERINE/i.test(r.content) || !/Okafor/i.test(r.content)) throw new Error(r.content.slice(0, 150))
    return `reply: "${r.content.trim().slice(0, 110)}"`
  })

  await scenario('CSV attachment analysed', async () => {
    await drop(['sales.csv'])
    await S.waitFor(`T.body().includes('sales.csv')`, 10_000)
    await sendMsg('Using the attached CSV, which region has the highest q2 value? Answer with the region name and number. /no_think')
    await waitIdle()
    const r = await lastReply()
    if (!/east/i.test(r.content) || !/210/.test(r.content)) throw new Error(r.content.slice(0, 150))
    return `reply: "${r.content.trim().slice(0, 100)}"`
  })

  await scenario('PDF attachment text extraction', async () => {
    await drop(['report.pdf'])
    await S.waitFor(`T.body().includes('report.pdf')`, 10_000)
    await sendMsg('Summarize the attached PDF in one sentence and state the product codename. /no_think')
    await waitIdle()
    const r = await lastReply()
    if (!/BLUEBIRD/i.test(r.content) || !/37/.test(r.content)) throw new Error(r.content.slice(0, 150))
    return `reply: "${r.content.trim().slice(0, 120)}"`
  })

  await scenario('Huge text file truncated at 100k chars', async () => {
    await drop(['huge.txt'])
    await S.waitFor(`T.body().includes('huge.txt') && /truncated/i.test(T.body())`, 10_000)
    return `chip note "${await S.ev(`T.body().split('\\n').find(l => /truncated/i.test(l))`)}"`
  })

  await scenario('Remove attachment chip before sending', async () => {
    await S.ev(`document.querySelector('button[aria-label="Remove attachment"]').click()`)
    await S.waitFor(`!T.body().includes('huge.txt')`, 3000)
    return 'chip removed'
  })

  await scenario('Unsupported binary file rejected', async () => {
    await drop(['blob.bin'])
    return `error: "${await S.waitFor(`T.body().split('\\n').find(l => /unsupported/i.test(l)) || ''`, 10_000, 'error')}"`
  })

  await scenario('Image blocked on non-vision model', async () => {
    await drop(['red.png'])
    const msg = await S.waitFor(`T.body().split('\\n').find(l => /vision model/i.test(l) && /red\\.png/.test(l)) || ''`, 10_000, 'error')
    const att = await S.api('POST', '/api/attachments/from-path', { path: join(FIX, 'red.png') })
    const r = await S.api('POST', `/api/chats/${await chatId()}/messages`, { content: 'what is this', attachment_ids: [att.json.id] })
    return `UI: "${msg}"; API → ${r.status} ${r.json.error}`
  })

  await scenario('Vision model describes attached image', async () => {
    await ensureModel('hf', 'ggml-org/SmolVLM2-2.2B-Instruct-GGUF', 'SmolVLM2-2.2B-Instruct-Q4_K_M', VLM2)
    await chatFromLibrary(VLM2)
    await drop(['blue-circle.png'])
    await S.waitFor(`T.all('img').length > 0`, 10_000, 'thumbnail')
    await sendMsg('Describe this image in one sentence: what shape and what color is shown?')
    await waitIdle()
    const r = await lastReply()
    if (!/blue/i.test(r.content) || !/circle|round|disc|sphere|oval/i.test(r.content)) throw new Error(r.content.slice(0, 150))
    return `reply: "${r.content.trim().slice(0, 100)}"`
  })

  await scenario('Delete chat with confirmation', async () => {
    await S.go('#/chat', 'Search chats')
    await S.waitFor(`T.body().includes('Pirate geography quiz')`, 5000)
    const chats = (await S.api('GET', '/api/chats')).json
    const target = chats.find((c) => c.title === 'Pirate geography quiz')
    await S.ev(`${chatRow('Pirate geography quiz')}.querySelector('button[title="Delete"]').click()`)
    await S.waitFor(`!T.body().includes('Pirate geography quiz')`, 5000)
    const m = await S.api('GET', `/api/chats/${target.id}/messages`)
    return `confirm "${S.dialogs.at(-1)}"; chats ${chats.length} → ${(await S.api('GET', '/api/chats')).json.length}; messages → ${m.status}`
  })

  await scenario('Compare two models side by side, then Clear', async (shot) => {
    await S.go('#/compare', 'Compare')
    const [a, b] = [await M(Q06), await M(OL)]
    await S.ev(`(() => { const s = T.all('select'); T.select(s[0], ${JSON.stringify(a.id)}); T.select(s[1], ${JSON.stringify(b.id)}); return s.length; })()`)
    await S.ev(`T.type(document.querySelector('textarea[placeholder^="Shared system"]'), 'Answer in at most two sentences.')`)
    const ta = `document.querySelector('textarea[placeholder^="Send to both"]')`
    await S.waitFor(`!!${ta}`, 5000)
    await S.ev(`T.type(${ta}, 'Why is the sky blue? /no_think')`)
    await S.ev(`T.key(${ta}, 'Enter')`)
    await S.waitFor(`(T.body().match(/tok\\/s/g) || []).length >= 2`, 180_000, 'two stats lines')
    const stats = await S.ev(`T.body().split('\\n').filter(l => /tok\\/s|TTFT/.test(l)).join(' | ')`)
    const ready = (await runtime()).filter((r) => r.state === 'ready').length
    await shot('results')
    await S.ev(`T.click('Clear')`)
    await S.waitFor(`!/tok\\/s/.test(T.body())`, 5000, 'cleared')
    return `stats ${stats}; ready instances=${ready}; Clear reset both columns`
  })

  await scenario('OpenAI-compatible server toggle and API', async () => {
    await S.go('#/settings', 'OpenAI-compatible server')
    if ((await S.ev(`document.querySelector('[role=switch]').getAttribute('aria-checked')`)) !== 'true') {
      await S.ev(`document.querySelector('[role=switch]').click()`)
    }
    await S.waitFor(`T.body().includes('Running')`, 10_000, 'Running badge')
    const port = (await S.api('GET', '/api/settings')).json.openai_server_port
    const list = await (await fetch(`http://127.0.0.1:${port}/v1/models`)).json()
    const slug = list.data.find((m) => m.id.startsWith('qwen3-0-6b-gguf-q4-k-m'))?.id
    const resp = await fetch(`http://127.0.0.1:${port}/v1/chat/completions`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ model: slug, stream: true, max_tokens: 30, messages: [{ role: 'user', content: 'Say hi /no_think' }] })
    })
    const chunks = (await resp.text()).split('\n').filter((l) => l.startsWith('data: {')).map((l) => JSON.parse(l.slice(6)))
    const plain = await (
      await fetch(`http://127.0.0.1:${port}/v1/chat/completions`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ model: slug, max_tokens: 10, messages: [{ role: 'user', content: 'hi /no_think' }] })
      })
    ).json()
    const bad = await fetch(`http://127.0.0.1:${port}/v1/chat/completions`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ model: 'nope', messages: [] }) })
    if (!chunks.length || chunks.some((c) => c.model !== slug) || plain.model !== slug) throw new Error('model field not rewritten')
    return `/v1/models → ${list.data.length} models; ${chunks.length} SSE chunks and non-stream reply all report model="${slug}"; unknown model → ${bad.status}`
  })

  await scenario('Settings validation: busy port and invalid HF token', async (shot) => {
    const net = await import('node:net')
    const blocker = net.createServer().listen(11999, '127.0.0.1')
    await new Promise((r) => blocker.once('listening', r))
    try {
      await S.ev(`T.type(T.find('Port', 'span').parentElement.querySelector('input'), '11999')`)
      await S.ev(`T.click('Save port')`)
      const perr = await S.waitFor(`T.body().split('\\n').find(l => /in use/i.test(l)) || ''`, 8000, 'port error')
      await S.ev(`(() => { const i = document.querySelector('input[placeholder="hf_…"], input[placeholder^="Replace token"]'); T.type(i, 'hf_thisIsNotARealToken123'); i.form.requestSubmit(); return 1; })()`)
      const terr = await S.waitFor(`T.body().split('\\n').find(l => /invalid|rejected/i.test(l)) || ''`, 15_000, 'token error')
      await shot('errors')
      return `port: "${perr}"; token: "${terr}"; token stored=${(await S.api('GET', '/api/secrets/hf-token')).json.set}`
    } finally {
      blocker.close()
      await S.api('PUT', '/api/settings', { openai_server_port: 11435 })
    }
  })

  await scenario('History and library persist across restart; clean quit', async () => {
    await S.api('PUT', '/api/settings', { openai_server_enabled: false })
    S.close()
    await app.quit()
    const leftover = app.profileProcesses().length
    await app.launch()
    await connect()
    const chats = (await S.api('GET', '/api/chats')).json
    const rust = await chatByFirstMessage('Explain Rust ownership')
    await S.go('#/chat/' + rust.id)
    await S.waitFor(`T.body().includes('Explain Rust ownership') && /lighthouse/i.test(T.body()) && T.body().includes('Thinking')`, 15_000, 'history rendered')
    if (leftover) throw new Error(`${leftover} processes survived quit`)
    return `quit left 0 processes; after relaunch ${chats.length} chats, Rust chat shows ${(await msgs(rust.id)).length} messages; ${(await models()).length} library models`
  })

  await scenario('Model-written chat title arrives via chat.updated', async () => {
    await chatFromLibrary(Q06)
    const id = await chatId()
    const first = 'Explain how lighthouse lenses focus light, in two sentences. /no_think'
    await sendMsg(first)
    await waitIdle()
    const placeholder = placeholderTitle(first)
    const title = await settledTitle(id, 30_000)
    if (title === placeholder) throw new Error('title is still the first-message placeholder')
    const ev = (await S.api('GET', '/api/events/recent')).json.find((e) => e.type === 'chat.updated' && e.id === id)
    if (ev?.title !== title) throw new Error('no matching chat.updated event: ' + JSON.stringify(ev))
    await S.waitFor(`!!${chatRow(title)} && document.querySelector('header h1')?.textContent === ${JSON.stringify(title)}`, 5000, 'sidebar + header title')
    return `"${placeholder}" → "${title}" via chat.updated; sidebar and header updated without reload`
  })

  await scenario('Edit a middle message and resend', async () => {
    const id = await chatId()
    await sendMsg('What is a foghorn? Answer in one sentence. /no_think')
    await waitIdle()
    const before = await msgs(id)
    const title = (await S.api('GET', '/api/chats')).json.find((c) => c.id === id).title
    if (before.length !== 4) throw new Error(`${before.length} messages before the edit (want 4)`)
    const editBtn = `T.all('button').filter(b => b.title === 'Edit message')[0]`
    const editor = `document.querySelector('textarea[aria-label="Edit message"]')`
    await S.ev(`${editBtn}.click()`)
    await S.waitFor(`!!${editor}`, 3000, 'inline editor')
    await S.ev(`T.key(${editor}, 'Escape')`)
    await S.waitFor(`!${editor}`, 3000, 'editor closed by Esc')
    await S.ev(`${editBtn}.click()`)
    await S.waitFor(`!!${editor}`, 3000, 'inline editor')
    const edited = 'Name one famous lighthouse. Answer in one sentence. /no_think'
    await S.ev(`T.type(${editor}, ${JSON.stringify(edited)})`)
    await S.ev(`T.click('Save & resend')`)
    await S.waitFor(`T.all('button').some(b => T.txt(b).includes('Stop'))`, 10_000).catch(() => {})
    await waitIdle()
    const after = await msgs(id)
    const shape = JSON.stringify(after.map((m) => [m.role, m.content.slice(0, 30)]))
    if (after.length !== 2 || after[0].id !== before[0].id || after[0].content !== edited) throw new Error('edited history ' + shape)
    if (after[1].role !== 'assistant' || after[1].id === before[1].id || !after[1].content.trim()) throw new Error('no fresh reply ' + shape)
    if (await S.ev(`T.body().includes('What is a foghorn?')`)) throw new Error('later message still shown')
    const titleAfter = (await S.api('GET', '/api/chats')).json.find((c) => c.id === id).title
    if (titleAfter !== title) throw new Error(`title changed: "${title}" → "${titleAfter}"`)
    return `Esc cancelled; 4 → ${after.length} messages; fresh reply "${after[1].content.trim().slice(0, 60)}"; title kept "${title}"`
  })

  await scenario('Continue extends a cut-off reply in place', async () => {
    const id = await chatId()
    const unlimited = (on) => S.ev(`(() => { const cb = T.all('aside input[type=checkbox]')[0]; if (cb.checked !== ${on}) cb.click(); return 1; })()`)
    await openChatSettings()
    await unlimited(false)
    await S.waitFor(`!!document.querySelector('aside input[type=number]')`, 3000)
    await S.ev(`T.type(document.querySelector('aside input[type=number]'), '16')`)
    await sleep(1200)
    await sendMsg('List the eight planets of the solar system in order, one per line. /no_think')
    await waitIdle()
    const cut = await lastReply()
    const count = (await msgs(id)).length
    await unlimited(true)
    await sleep(1200)
    await S.waitFor(`T.all('button').some(b => b.title === 'Continue reply')`, 5000, 'Continue button')
    await S.ev(`T.all('button').find(b => b.title === 'Continue reply').click()`)
    await S.waitFor(`T.all('button').some(b => T.txt(b).includes('Stop'))`, 10_000).catch(() => {})
    await waitIdle()
    const all = await msgs(id)
    const r = all.at(-1)
    if (all.length !== count || r.id !== cut.id) throw new Error(`continuation saved as a new message (${count} → ${all.length})`)
    if (!r.content.startsWith(cut.content) || r.content.length <= cut.content.length) throw new Error('reply not extended: ' + r.content.slice(-80))
    // Letters only: rendered <ol> markers ("1.") are not part of innerText.
    const probe = r.content.toLowerCase().replace(/[^a-z]/g, '').slice(-40)
    await S.waitFor(`T.body().toLowerCase().replace(/[^a-z]/g, '').includes(${JSON.stringify(probe)})`, 10_000, 'continued reply rendered')
    return `${cut.content.length} chars (${cut.stats?.tokens} tok) → ${r.content.length} chars (${r.stats?.tokens} tok) in the same message`
  })

  await scenario('Delete a message with confirmation', async () => {
    const id = await chatId()
    const before = await msgs(id)
    const target = before.at(-1)
    const probe = target.content.toLowerCase().replace(/[^a-z]/g, '').slice(-40)
    await S.ev(`T.all('button').filter(b => b.title === 'Delete message').at(-1).click()`)
    await S.waitFor(`!T.body().toLowerCase().replace(/[^a-z]/g, '').includes(${JSON.stringify(probe)})`, 10_000, 'reply removed from view')
    const after = await msgs(id)
    if (after.length !== before.length - 1 || after.some((m) => m.id === target.id)) throw new Error(`${before.length} → ${after.length} messages`)
    return `confirm "${S.dialogs.at(-1)}"; ${before.length} → ${after.length} messages; ${target.role} ${target.id.slice(0, 8)} gone`
  })

  // ---------- System resources ----------
  const live = async () => (await S.api('GET', '/api/system/live')).json
  const killApi = (pid, force = false) => S.api('POST', `/api/system/processes/${pid}/kill`, { force })
  const statusCell = (tab) => `T.txt(document.querySelector('.drag a[href="#/system?tab=${tab}"]'))`
  const gib = (n) => (n / 2 ** 30).toFixed(1)
  async function until(fn, timeout, label) {
    const t0 = Date.now()
    while (Date.now() - t0 < timeout) {
      const v = await fn()
      if (v) return v
      await sleep(500)
    }
    throw new Error('timeout: ' + label)
  }
  const exited = (child, ms) =>
    Promise.race([
      new Promise((r) => (child.exitCode !== null || child.signalCode ? r(true) : child.once('exit', () => r(true)))),
      sleep(ms).then(() => false)
    ])

  await scenario('Status bar shows live whole-Mac metrics', async () => {
    await S.go('#/home', 'Mission control')
    await S.waitFor(
      `/CPU\\s*\\d+%/.test(${statusCell('cpu')}) && /MEM\\s*[\\d.]+\\/[\\d.]+G/.test(${statusCell('memory')}) && /FREE/.test(${statusCell('disk')})`,
      15_000,
      'status cells'
    )
    const t1 = (await live()).samples.at(-1).ts
    await sleep(4500)
    const l = await live()
    const s = l.samples.at(-1)
    if (s.ts <= t1) throw new Error('no new sample in 4.5 s')
    if (s.gpu_pct == null || s.pressure === 0 || s.cores.length === 0 || s.mem_wired_bytes === 0) throw new Error(JSON.stringify(s).slice(0, 300))
    const topo = l.topology.map((t) => `${t.name}×${t.cores.length}`).join(' + ')
    return `${l.samples.length} live samples, newest ${s.ts - t1} ms after the first read; ${s.cores.length} cores (${topo}); CPU ${s.cpu_pct.toFixed(0)}%, GPU ${s.gpu_pct}%, mem ${gib(s.mem_used_bytes)}/${gib(s.mem_total_bytes)} GB (wired ${gib(s.mem_wired_bytes)}), pressure ${s.pressure}, disk free ${gib(s.disk_free_bytes)} GB, thermal ${s.thermal}; bar: "${(await S.ev(statusCell('memory'))).replace(/\s+/g, ' ')}"`
  })

  await scenario('Status bar cells open System tabs; CPU tab groups cores', async () => {
    for (const [tab, marker] of [
      ['memory', 'swap'],
      ['disk', 'clean up'],
      ['gpu', 'gpu utilization'],
      ['cpu', 'cores · avg']
    ]) {
      await S.ev(`(document.querySelector('.drag a[href="#/system?tab=${tab}"]').click(), 1)`)
      await S.waitFor(`location.hash === '#/system?tab=${tab}' && T.body().toLowerCase().includes(${JSON.stringify(marker)})`, 15_000, tab)
    }
    const groups = await S.ev(`T.all('.hud-label').map(T.txt).filter(t => /cores · avg/i.test(t))`)
    const bars = await S.ev(`document.querySelectorAll('[title$="%"] > div.relative').length`)
    const n = (await live()).samples.at(-1).cores.length
    if (bars !== n || groups.length === 0) throw new Error(`bars=${bars} cores=${n} groups=${groups}`)
    return `memory, disk, gpu, cpu tabs opened from the status bar; ${bars} core bars in ${groups.join(' | ')}`
  })

  await scenario('Resource history persists in 10 s buckets', async () => {
    const h = (await S.api('GET', '/api/system/history?range=1h')).json
    const day = (await S.api('GET', '/api/system/history?range=24h')).json
    const bad = await S.api('GET', '/api/system/history?range=2h')
    if (h.points.length < 2 || bad.status !== 400 || bad.json.error !== 'invalid_range') throw new Error(`points=${h.points.length} bad=${bad.status}`)
    await S.go('#/system?tab=overview&range=1h')
    await S.waitFor(`document.querySelectorAll('main svg polyline').length >= 2`, 10_000, '1h charts')
    const first = new Date(h.points[0].ts * 1000).toISOString()
    return `1h: ${h.points.length} points of ${h.bucket_secs} s since ${first}; 24h: ${day.points.length} points of ${day.bucket_secs} s; 2h → 400 invalid_range; 1H overview charts rendered`
  })

  await scenario('Thermal alert surfaces in status bar, rail and event log', async (shot) => {
    await S.go('#/home', 'Mission control')
    await S.api('PUT', '/api/system/thermal', { state: 'serious' })
    await S.waitFor(`/THERMAL\\s*SERIOUS/.test(T.txt(document.querySelector('.drag')))`, 10_000, 'thermal cell')
    const dot = await S.ev(`!!document.querySelector('nav a[href="#/system"] span.bg-warn')`)
    await S.waitFor(`/thermal\\s+The Mac is running hot/i.test(T.body())`, 5000, 'event log line')
    await shot('hot')
    const bad = await S.api('PUT', '/api/system/thermal', { state: 'lava' })
    await S.api('PUT', '/api/system/thermal', { state: 'nominal' })
    await S.waitFor(`!/THERMAL/.test(T.txt(document.querySelector('.drag')))`, 10_000, 'thermal cleared')
    const levels = (await S.api('GET', '/api/events/recent')).json.filter((e) => e.type === 'system.alert' && e.kind === 'thermal').map((e) => e.level)
    if (!dot || bad.status !== 400 || levels.slice(-2).join() !== 'serious,ok') throw new Error(`dot=${dot} bad=${bad.status} levels=${levels}`)
    return `PUT serious → status bar THERMAL SERIOUS, System rail dot, event log "thermal The Mac is running hot…"; back to nominal clears it; alerts ${levels.slice(-2).join(' → ')}; "lava" → 400`
  })

  await scenario('Quit and force-quit user processes from the Processes tab', async (shot) => {
    const soft = spawn('sleep', ['600'], { stdio: 'ignore' })
    const stubborn = spawn('perl', ['-e', '$SIG{TERM} = "IGNORE"; sleep 600'], { stdio: 'ignore' })
    try {
      await S.go('#/system?tab=processes', 'every 2 s')
      const search = `document.querySelector('input[placeholder^="Search name"]')`
      const row = (pid) => `T.all('tr').find(r => T.all('td', r)[1] && T.txt(T.all('td', r)[1]) === '${pid}')`
      const press = async (pid, label) => {
        await S.ev(`T.type(${search}, '${pid}')`)
        // Buttons stay disabled while another row's stop request is in flight.
        await S.waitFor(`!!${row(pid)} && T.all('button', ${row(pid)}).some(b => T.txt(b) === '${label}' && !b.disabled)`, 15_000, `${label} ${pid}`)
        await S.ev(`(T.all('button', ${row(pid)}).find(b => T.txt(b) === '${label}' && !b.disabled).click(), 1)`)
      }
      await press(soft.pid, 'Quit')
      if (!(await exited(soft, 8000))) throw new Error('sleep survived Quit')
      const quitConfirm = S.dialogs.at(-1)
      await press(stubborn.pid, 'Quit')
      await S.waitFor(`!!${row(stubborn.pid)} && T.all('button', ${row(stubborn.pid)}).some(b => T.txt(b) === 'Force quit')`, 15_000, 'Force quit button')
      if (stubborn.exitCode !== null || stubborn.signalCode) throw new Error('SIGTERM-ignoring process exited on Quit')
      await shot('force')
      await press(stubborn.pid, 'Force quit')
      if (!(await exited(stubborn, 8000))) throw new Error('perl survived Force quit')
      return `sleep ${soft.pid}: confirm "${quitConfirm}" → ${soft.signalCode}; perl ${stubborn.pid} ignoring SIGTERM stayed up → row offered Force quit → confirm "${S.dialogs.at(-1)}" → ${stubborn.signalCode}`
    } finally {
      soft.kill('SIGKILL')
      stubborn.kill('SIGKILL')
    }
  })

  await scenario("LocalLLM's own and other users' processes cannot be stopped", async () => {
    const list = (await S.api('GET', '/api/system/processes')).json.processes
    const daemon = list.find((p) => p.tag === 'daemon')
    const electron = list.find((p) => p.pid === daemon?.ppid)
    const appProcs = list.filter((p) => p.tag === 'app')
    if (!daemon?.protected || electron?.tag !== 'app' || !electron.protected) throw new Error(`daemon=${JSON.stringify(daemon)} electron=${JSON.stringify(electron)}`)
    const r1 = await killApi(1)
    const r2 = await killApi(daemon.pid)
    const r3 = await killApi(electron.pid)
    const r4 = await killApi(999_999)
    if (r1.status !== 403 || r2.status !== 409 || r3.status !== 409 || r4.status !== 404) throw new Error(`${r1.status} ${r2.status} ${r3.status} ${r4.status}`)
    await S.go('#/system?tab=processes', 'every 2 s')
    await S.ev(`T.type(document.querySelector('input[placeholder^="Search name"]'), '${daemon.pid}')`)
    await S.waitFor(`T.all('tr').some(r => T.txt(r).includes('localllm-daemon'))`, 10_000, 'daemon row')
    const buttons = await S.ev(`T.all('button', T.all('tr').find(r => T.txt(r).includes('localllm-daemon'))).length`)
    if (buttons !== 0) throw new Error('daemon row has an action')
    return `daemon ${daemon.pid} and Electron ${electron.pid} (+${appProcs.length - 1} helpers) tagged and protected, no action in the table; kill pid 1 → 403 ${r1.json.error}, daemon → 409 ${r2.json.error}, Electron → 409, missing pid → 404`
  })

  await scenario('Preflight predicts eviction; Library load goes through without prompt', async () => {
    for (const m of await models()) if (m.loaded) await S.api('POST', `/api/models/${m.id}/unload`)
    const [q, v, o] = [await M(Q06), await M(VLM), await M(OL)]
    for (const m of [q, v]) {
      await S.api('POST', `/api/models/${m.id}/load`)
      await until(async () => (await runtime()).find((r) => r.model_id === m.id && r.state === 'ready'), 120_000, `${m.display_name} ready`)
    }
    await until(async () => (await live()).samples.at(-1).models.length === 2, 10_000, 'usage of both models')
    const pf = (await S.api('GET', `/api/models/${o.id}/preflight`)).json
    const already = (await S.api('GET', `/api/models/${q.id}/preflight`)).json
    if (pf.verdict !== 'ok' || pf.evicts !== q.id || !(pf.freed_bytes > 0) || !(pf.need_bytes > 0)) throw new Error(JSON.stringify(pf))
    if (already.message !== 'Already loaded.') throw new Error(JSON.stringify(already))
    await S.go('#/library', 'Library')
    await rowBtn(OL, 'Load')
    await waitRow(OL, '/Ready/')
    await waitRow(Q06, '/Not loaded/', 10_000)
    const modal = await S.ev(`T.body().includes('Load anyway')`)
    const usedAt = (await M(OL)).last_used_at
    if (modal || !usedAt || Date.now() - Date.parse(usedAt) > 120_000) throw new Error(`modal=${modal} last_used_at=${usedAt}`)
    return `preflight ${OL}: ${pf.verdict} "${pf.message}", needs ${gib(pf.need_bytes)} GB, free ${gib(pf.available_bytes)} GB, evicts ${Q06} freeing ${gib(pf.freed_bytes)} GB RSS; Library Load → Ready with no dialog, ${Q06} evicted as predicted; last_used_at=${usedAt}`
  })

  await scenario('Loaded models show process CPU and RSS; Unload from Processes', async (shot) => {
    const rt = await runtime()
    const s = await until(async () => {
      const s = (await live()).samples.at(-1)
      return rt.every((r) => s.models.some((m) => m.model_id === r.model_id && m.pid === r.pid && m.rss_bytes > 0)) && s
    }, 10_000, 'model usage matches runtime pids')
    await S.go('#/home', 'Mission control')
    await S.waitFor(`/CPU \\d+% · RSS/.test(T.body())`, 10_000, 'hot model CPU/RSS line')
    const o = await M(OL)
    const pid = rt.find((r) => r.model_id === o.id).pid
    await S.go('#/system?tab=processes', 'every 2 s')
    await S.ev(`T.type(document.querySelector('input[placeholder^="Search name"]'), '${pid}')`)
    await S.waitFor(`T.all('tr').some(r => T.txt(r).includes('MODEL ${OL}') && T.all('button', r).some(b => T.txt(b) === 'Unload'))`, 10_000, 'model row')
    await shot('model-row')
    await S.ev(`(T.all('button', T.all('tr').find(r => T.txt(r).includes('MODEL ${OL}'))).find(b => T.txt(b) === 'Unload').click(), 1)`)
    await until(async () => !(await runtime()).some((r) => r.model_id === o.id), 10_000, 'unloaded')
    const v = await M(VLM)
    const vPid = (await runtime()).find((r) => r.model_id === v.id).pid
    const k = (await killApi(vPid)).json
    const reason = (await S.api('GET', '/api/events/recent')).json.filter((e) => e.type === 'runtime.status' && e.model_id === v.id).at(-1)
    if (k.result !== 'unloaded' || k.model_id !== v.id || reason.reason !== 'user') throw new Error(JSON.stringify({ k, reason }))
    const usage = s.models.map((m) => `${m.pid}: CPU ${m.cpu_pct.toFixed(0)}% RSS ${gib(m.rss_bytes)} GB`).join(', ')
    return `sample usage matches runtime pids (${usage}); Home hot-model line shows CPU/RSS; Processes row "MODEL ${OL}" → Unload; kill API on ${VLM} pid → unloaded (reason user, not crash)`
  })

  await scenario('Disk tab: storage breakdown and cleanup of LocalLLM leftovers', async (shot) => {
    const q = await M(Q06)
    const orphanParent = join(PROFILE, 'models', 'hf', 'e2e__orphan')
    const orphan = join(orphanParent, 'Q1')
    const part = join(dirname(q.primary_path), 'e2e-stale.gguf.part')
    mkdirSync(orphan, { recursive: true })
    writeFileSync(join(orphan, 'stale.gguf'), Buffer.alloc(3_000_000, 1))
    writeFileSync(part, Buffer.alloc(1_000_000, 1))
    const storage = (await S.api('GET', '/api/system/storage')).json
    const sizes = Object.fromEntries(storage.localllm.map((p) => [p.key, p.bytes]))
    if (!(sizes.models > 0 && sizes.database > 0)) throw new Error(JSON.stringify(sizes))
    await S.go('#/system?tab=disk', 'Deletion is permanent')
    await S.ev(`T.click('Rescan', 'button', false)`)
    const label = (text) => `T.all('label').find(l => T.txt(l).includes(${JSON.stringify(text)}))`
    await S.waitFor(`!!${label('hf/e2e__orphan/Q1')} && !!${label('e2e-stale.gguf.part')}`, 120_000, 'leftovers listed')
    const scan = (await S.api('GET', '/api/system/cleanup')).json.groups
    const counts = scan.map((g) => `${g.key} ${g.items.length}`).join(', ')
    const libModels = scan.find((g) => g.key === 'models').items
    if (libModels.length !== (await models()).length) throw new Error('models group does not list the library')
    for (const t of ['hf/e2e__orphan/Q1', 'e2e-stale.gguf.part']) await S.ev(`(${label(t)}.click(), 1)`)
    const selectedText = await S.waitFor(`T.all('button').map(T.txt).find(t => /^Delete selected \\([34]\\.\\d MB\\)/.test(t))`, 5000, 'selection total')
    await shot('selected')
    await S.ev(`T.click('Delete selected', 'button', false)`)
    await until(async () => !existsSync(orphan) && !existsSync(part), 15_000, 'files deleted')
    await S.waitFor(`!${label('hf/e2e__orphan/Q1')} && T.body().includes('last run freed')`, 30_000, 'list refreshed')
    const freed = await S.ev(`T.body().split('\\n').find(l => l.includes('last run freed'))`)
    const dup = scan.flatMap((g) => g.items).filter((i) => i.duplicate_of).length
    return `storage: models ${gib(sizes.models)} GB, engine cache ${(sizes.cache / 1e6).toFixed(1)} MB, db ${(sizes.database / 1e3).toFixed(0)} KB; scan groups ${counts} (${dup} also in library); planted orphan dir + .part listed and ticked ("${selectedText}"), confirm "${S.dialogs.at(-1)}" → both gone, empty parent removed=${!existsSync(orphanParent)}; footer "${freed}"`
  })

  await scenario('Largest folders: sizes, protection and delete', async () => {
    const root = join(OUT, 'largest-fixture')
    rmSync(root, { recursive: true, force: true })
    mkdirSync(join(root, 'big'), { recursive: true })
    writeFileSync(join(root, 'big', 'blob.bin'), Buffer.alloc(8_000_000, 1))
    writeFileSync(join(root, 'small.bin'), Buffer.alloc(1_000_000, 1))
    try {
      const r = (await S.api('GET', `/api/system/largest?path=${encodeURIComponent(root)}`)).json
      const [big, small] = r.entries
      if (big?.name !== 'big' || !big.deletable || small?.name !== 'small.bin' || !r.parent) throw new Error(JSON.stringify(r).slice(0, 300))
      const data = (await S.api('GET', `/api/system/largest?path=${encodeURIComponent(PROFILE)}`)).json
      if (data.entries.some((e) => e.deletable)) throw new Error('data-dir entries offered for deletion')
      const outside = await S.api('GET', '/api/system/largest?path=/etc')
      if (outside.status !== 400 || outside.json.error !== 'outside_home') throw new Error(`/etc → ${outside.status}`)
      const del = (await S.api('POST', '/api/system/cleanup/delete', { ids: [big.id] })).json
      const stale = (await S.api('POST', '/api/system/cleanup/delete', { ids: ['0000'] })).json
      if (!del.results[0].ok || existsSync(join(root, 'big')) || stale.results[0].ok) throw new Error(JSON.stringify({ del, stale }))
      return `fixture: big ${(big.bytes / 1e6).toFixed(1)} MB > small.bin ${(small.bytes / 1e6).toFixed(1)} MB, parent ${r.parent}; ${data.entries.length} data-dir entries all protected; /etc → 400 outside_home; delete big freed ${(del.freed_bytes / 1e6).toFixed(1)} MB; unknown id → "${stale.results[0].error}"`
    } finally {
      rmSync(root, { recursive: true, force: true })
    }
  })

  await scenario('Command palette offers System actions', async () => {
    await S.go('#/home', 'Mission control')
    await S.ev(`(window.dispatchEvent(new KeyboardEvent('keydown', { key: 'k', metaKey: true })), 1)`)
    await S.waitFor(`!!document.querySelector('input[placeholder^="Jump to"]')`, 5000, 'palette')
    await S.ev(`T.type('input[placeholder^="Jump to"]', 'clean')`)
    await S.waitFor(`T.all('button[data-idx]').some(b => T.txt(b).includes('Clean up disk'))`, 5000, 'action listed')
    await S.ev(`(T.all('button[data-idx]').find(b => T.txt(b).includes('Clean up disk')).click(), 1)`)
    await S.waitFor(`location.hash === '#/system?tab=disk'`, 5000, 'disk tab')
    return 'Cmd+K → "clean" → Clean up disk → #/system?tab=disk'
  })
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
  const pass = writeReport()
  console.log(`\n${pass}/${results.length} passed; report: ${join(OUT, 'REPORT.md')}; leftover processes: ${leftover.length}`)
  if (pass !== results.length || leftover.length) exitCode = exitCode || 1
}
process.exit(exitCode)
