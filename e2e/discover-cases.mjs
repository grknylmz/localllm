#!/usr/bin/env node
// Live suite for the Discover page against the real Electron app, daemon and model sources
// (Hugging Face, Ollama): fit filtering, MoE speed estimates, variant lists, paging, deep links.
// Needs network access; downloads nothing.
//
//   node e2e/discover-cases.mjs [--profile <dir>] [--out <dir>] [--only 1,3,5-8] [--cdp-port 9334]
import { mkdirSync, rmSync, writeFileSync } from 'node:fs'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { App, Session, sleep } from './harness.mjs'

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..')
const arg = (name, dflt) => {
  const i = process.argv.indexOf(name)
  return i > 0 ? process.argv[i + 1] : dflt
}
const OUT = resolve(arg('--out', join(ROOT, 'e2e-results', 'discover')))
const PROFILE = resolve(arg('--profile', join(OUT, 'profile')))
const SCREENS = join(OUT, 'screens')
const CDP_PORT = Number(arg('--cdp-port', '9334'))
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
mkdirSync(PROFILE, { recursive: true })

const app = new App({ appDir: join(ROOT, 'app'), profile: PROFILE, port: CDP_PORT })
const S = new Session()
const rows = []

const searchBox = `document.querySelector('input[placeholder^="Search"]')`
const QFN = { name: 'Qwen3.8-Flash-Next-GGUF', author: 'unsloth', id: 'unsloth/Qwen3.8-Flash-Next-GGUF' }

function expect(cond, msg) {
  if (!cond) throw new Error(msg)
}

/** Result rows as `{ name, meta, text }`: title line, the author/task/params line, all text. */
const resultRows = `T.all('ul li > button').map(b => ({ name: T.txt(b).split('\\n')[0].trim(), meta: T.txt([...b.querySelectorAll('div')].find(d => d.className.includes('truncate') && d.className.includes('font-mono'))), text: T.txt(b) }))`
const noSearch = `!T.body().includes('Searching')`

async function discover(source) {
  await S.go('#/discover', 'Hugging Face')
  await S.ev(`(document.querySelector('aside button[aria-label="Close"]')?.click(), 1)`)
  await S.ev(`T.click(${JSON.stringify(source)})`)
}

/** Clicks Reset when any filter is set, so each case starts from Any. */
async function resetFilters() {
  await S.ev(`(() => { const b = document.querySelector('[data-reset-filters]'); if (b && /Reset \\d/.test(T.txt(b))) b.click(); return 1 })()`)
}

async function waitRow(name, author) {
  return S.waitFor(
    `${noSearch} && (${resultRows}).find(r => r.name === ${JSON.stringify(name)} && r.meta.startsWith(${JSON.stringify(author)}))`,
    60_000,
    `result ${author}/${name}`
  )
}

async function openRow(name, author) {
  await S.ev(`(() => { const b = T.all('ul li > button').find(b => { const l = T.txt(b).split('\\n').map(s => s.trim()); return l[0] === ${JSON.stringify(name)} && l.some(x => x.startsWith(${JSON.stringify(author)})) }); if (!b) throw new Error('row not found'); b.click(); return 1 })()`)
  await S.waitFor(`!!document.querySelector('aside') && T.txt(document.querySelector('aside')).includes('Variants')`, 90_000, 'variants')
}

const tps = (text) => Number(/≈(\d+(?:\.\d+)?) tok\/s/.exec(text)?.[1] ?? NaN)
/** Draft heads and importance matrices that must never be offered as variants. */
const AUX = /(^|\/)(mtp|eagle\d*|dspark|dflash|draft(er)?)([-_./]|$)|imatrix/i
/** The app's parameter slider stops (`lib/catalog.ts`). */
const STOPS = [1, 3, 6, 9, 12, 24, 32, 64, 128, 256, 500]
const near = (n, want, tol) => n != null && Math.abs(n - want) <= tol
/** No model decodes faster than the daemon's 1.5 ms fixed per-token cost allows. */
const MAX_TPS = 700
/** Size in a model name (`27B`, `270m`), as the daemon reads it; `17B-16E` names give none. */
function nameSize(id) {
  if (/(?:^|[^a-z0-9.])\d+(?:\.\d+)?b-\d+e(?:$|[^a-z0-9])/i.test(id)) return null
  const m = /(?:^|[^a-z0-9.])(\d+(?:\.\d+)?)([bm])(?:$|[^a-z0-9])/i.exec(id)
  return m ? Number(m[1]) * (m[2].toLowerCase() === 'b' ? 1e9 : 1e6) : null
}
/** Same as the app's `formatParams` / `formatCtx` (`lib/format.ts`). */
function formatParams(n) {
  if (n == null || n <= 0) return '—'
  const trim = (v, d) => v.toFixed(d).replace(/\.0$/, '')
  return n >= 1e9 ? `${trim(n / 1e9, n / 1e9 < 10 ? 1 : 0)}B` : `${trim(n / 1e6, 0)}M`
}
function formatCtx(n) {
  if (n < 1000) return String(n)
  const k = n % 1000 === 0 ? 1000 : 1024
  return n >= k * k ? `${Math.round((n / (k * k)) * 10) / 10}M` : `${Math.round((n / k) * 10) / 10}k`
}

// ---------- runner ----------
async function kase(n, name, fn, { timeout = 180_000 } = {}) {
  if (ONLY && !ONLY.has(n)) return
  const slug = `${String(n).padStart(2, '0')}-${name.toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-|-+$/g, '').slice(0, 60)}`
  const t0 = Date.now()
  let status = 'PASS'
  let notes = ''
  let timer
  // Hugging Face allows 500 API requests per 5 minutes per IP; this suite makes about that many.
  // A case that hit the limit waits out the reported delay and runs again (twice at most).
  for (let attempt = 0; ; attempt++) {
    try {
      const deadline = new Promise((_, rej) => {
        timer = setTimeout(() => rej(new Error(`timeout after ${timeout / 1000}s`)), timeout)
      })
      notes = (await Promise.race([fn(), deadline])) ?? ''
      status = 'PASS'
      if (attempt) notes = `${notes} (after ${attempt} rate-limit wait${attempt > 1 ? 's' : ''})`
      break
    } catch (e) {
      status = 'FAIL'
      notes = 'FAIL: ' + e.message
      const page = await S.body().catch(() => '')
      const limited = /rate-limit|429/i.test(`${e.message}\n${page}`)
      if (!limited || attempt === 2) break
      const secs = Number(/try again in (\d+)s|"retryAfter":(\d+)/.exec(`${e.message}\n${page}`)?.slice(1).find(Boolean) ?? 120)
      console.log(`  #${n}: Hugging Face rate limit, waiting ${secs + 5}s`)
      await sleep((secs + 5) * 1000)
    } finally {
      clearTimeout(timer)
    }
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
    `# LocalLLM Discover live run — ${new Date().toISOString()}`,
    '',
    'Driver: Chrome DevTools Protocol against the real Electron app (`electron-vite dev`) with an isolated profile; real daemon, Hugging Face and Ollama.',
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
  await S.connect(CDP_PORT)
  await S.send('Page.bringToFront')

  /** Hugging Face GGUF search for Qwen3.8-Flash-Next with "Fits my Mac" on. */
  async function fitsSearch() {
    await discover('Hugging Face')
    await resetFilters()
    await S.ev(`T.click('GGUF')`)
    await S.ev(`T.type(${searchBox}, 'qwen3.8-flash-next')`)
    await S.ev(`T.click('Fits my Mac')`)
    return waitRow(QFN.name, QFN.author)
  }

  await kase(1, '"Fits my Mac" keeps an MoE whose quants fit, with its active-parameter speed', async () => {
    const row = await fitsSearch()
    const active = Number(/· A(\d+(?:\.\d+)?)B/.exec(row.meta)?.[1])
    // Same count the detail view reports (7.9B by config), not one derived from the GGUF's own total.
    expect(active >= 6.5 && active <= 9.5, `active count in "${row.meta}"`)
    const speed = tps(row.text)
    expect(speed >= 25 && speed <= 90, `list speed ${speed} tok/s (M5 Max measured 46–60)`)
    const reset = await S.ev(`T.txt(document.querySelector('[data-reset-filters]'))`)
    expect(/Reset 2/.test(reset), `Reset badge "${reset}" should count runtime + fits`)
    // Fits is a filter of its own: the size slider stays at Any.
    expect(await S.ev(`T.body().includes('Any size')`), 'slider moved by Fits my Mac')
    return `${row.meta}; ${speed} tok/s; ${reset}`
  })

  await kase(2, 'Variants list real quants only, recommend one that fits, and agree with the fit check', async () => {
    if (!(await S.ev(`(${resultRows}).some(r => r.name === ${JSON.stringify(QFN.name)})`))) await fitsSearch()
    await openRow(QFN.name, QFN.author)
    const table = await S.ev(`T.all('aside tbody tr').map(r => ({ text: T.txt(r), key: T.txt(r.querySelector('td div + div')) }))`)
    const drafts = table.filter((r) => /(^|\/)(mtp|eagle|dspark)|imatrix/i.test(r.key))
    expect(!drafts.length, `draft files listed: ${drafts.map((r) => r.key).join(', ')}`)
    const rec = table.find((r) => r.text.includes('Recommended'))
    expect(rec && /Fits/.test(rec.text), `recommended row: ${rec?.text}`)
    const d = (await S.api('GET', `/api/catalog/detail?source=hf&id=${QFN.id}`)).json
    const recV = d.variants.find((v) => v.key === d.recommended)
    expect(recV.size_bytes > 100e9 && recV.required_bytes < recV.size_bytes, `recommended ${recV.key} ${recV.size_bytes} / ${recV.required_bytes}`)
    expect(recV.est_tps > 25, `recommended speed ${recV.est_tps}`)
    const check = await S.ev(`T.txt(T.all('aside div').filter(d => /^fit check/i.test(T.txt(d))).at(-1))`)
    expect(/· (OK|Tight)/i.test(check), `fit check: ${check}`)
    return `${table.length} variants; recommended ${d.recommended} (${(recV.size_bytes / 1e9).toFixed(0)} GB file, ${(recV.required_bytes / 1e9).toFixed(0)} GB GPU, ≈${recV.est_tps} tok/s); ${check.split('\n')[0]}`
  })

  await kase(3, "Google's any-to-any Gemma GGUFs are listed with no task picked", async () => {
    await discover('Hugging Face')
    await resetFilters()
    await S.ev(`T.click('GGUF')`)
    await S.ev(`T.type(${searchBox}, 'gemma-4-E4B-it-qat')`)
    const row = await waitRow('gemma-4-E4B-it-qat-q4_0-gguf', 'google')
    return row.meta
  })

  await kase(4, 'Ollama Load more brings the next page, not page 1 again', async () => {
    await discover('Ollama')
    await S.ev(`T.type(${searchBox}, '')`)
    await S.waitFor(`${noSearch} && T.all('ul li > button').length >= 20`, 60_000, 'first page')
    const before = await S.ev(`(${resultRows}).map(r => r.name)`)
    await S.ev(`T.click('Load more')`)
    await S.waitFor(`T.all('ul li > button').length > ${before.length}`, 60_000, 'second page')
    const after = await S.ev(`(${resultRows}).map(r => r.name)`)
    expect(new Set(after).size === after.length, `repeated rows: ${after.filter((n, i) => after.indexOf(n) !== i).join(', ')}`)
    return `${before.length} → ${after.length} distinct models; page 2 starts with ${after[before.length]}`
  })

  await kase(5, 'Ollama detail lists every tag once and shows the context window', async () => {
    await discover('Ollama')
    await S.ev(`T.type(${searchBox}, 'qwen3')`)
    await waitRow('qwen3', 'library')
    await openRow('qwen3', 'library')
    await S.waitFor(`T.txt(document.querySelector('aside')).includes('ctx 256k')`, 30_000, 'ctx badge')
    const d = (await S.api('GET', '/api/catalog/detail?source=ollama&id=qwen3')).json
    expect(d.variants.length > 40, `${d.variants.length} tags (was capped at 40)`)
    expect(!d.variants.some((v) => v.key === 'latest'), '`latest` alias listed next to the tag it points at')
    return `${d.variants.length} tags; ctx ${d.ctx_max}`
  })

  await kase(6, 'Deep links show the query with every filter at Any, and re-apply on the same link', async () => {
    await discover('Hugging Face')
    await S.ev(`T.click('Fits my Mac')`)
    await S.ev(`T.click('MLX')`)
    await S.waitFor(`/Reset \\d/.test(T.txt(document.querySelector('[data-reset-filters]')))`, 5000, 'filters set')
    await S.ev(`location.hash = '#/discover?source=hf&q=gemma'`)
    await S.waitFor(`${searchBox}.value === 'gemma' && T.txt(document.querySelector('[data-reset-filters]')) === 'Reset'`, 10_000, 'link applied')
    await S.ev(`T.type(${searchBox}, 'edited')`)
    // The ⌘K palette navigates to the same URL again: a new history entry with a new key.
    await S.ev(`(history.pushState({ usr: null, key: 'again' + Date.now(), idx: history.length }, '', '#/discover?source=hf&q=gemma'), window.dispatchEvent(new PopStateEvent('popstate', { state: history.state })), 1)`)
    await S.waitFor(`${searchBox}.value === 'gemma'`, 10_000, 'same link re-applied')
    return 'filters cleared by link; same link re-applied after editing the query'
  })

  await kase(7, 'Leaderboard with "Fits my Mac" hides models that do not fit and has sane speeds', async () => {
    await discover('Hugging Face')
    await resetFilters()
    await S.ev(`T.select(document.querySelector('select[aria-label="Benchmark"]'), 'swe-bench-verified')`)
    await S.ev(`T.click('Rank by score')`)
    await S.ev(`T.click('Fits my Mac')`)
    await S.waitFor(`/Leaderboard ·/i.test(T.body()) && T.all('ul li > button').length > 0`, 60_000, 'leaderboard rows')
    const lines = await S.ev(`T.all('ul li > button').map(b => T.txt(b))`)
    expect(!lines.some((l) => /Too large/i.test(l)), 'a too-large model is listed')
    const speeds = lines.map(tps).filter(Number.isFinite)
    expect(speeds.every((t) => t < 2000), `implausible speed ${Math.max(...speeds)} tok/s`)
    await S.ev(`T.click('Rank by score')`)
    return `${lines.length} entries fit; speeds ${Math.min(...speeds)}–${Math.max(...speeds)} tok/s`
  })

  // ---------- data-driven cases (8–100) ----------
  const BUDGET = (await S.api('GET', '/api/system')).json.gpu_budget_bytes
  const GIB = 2 ** 30
  let n = 7

  await kase(++n, 'Model detail: Qwen3-0.6B small dense model fits with every quant', () =>
    detailCase('hf', 'GGUF', 'unsloth/Qwen3-0.6B-GGUF', (d) => {
      expect(d.variants.every((v) => v.fit === 'fits'), 'a 0.6B quant does not fit')
      expect(d.item.active_params == null, 'dense model got an active count')
    })
  )
  const HF_GGUF = [
    ['unsloth/Qwen3.8-Flash-Next-GGUF', (d) => near(d.item.active_params, 7.9e9, 1e9) && d.item.aux_params > 5e10],
    ['unsloth/Qwen3.8-27B-GGUF', (d) => d.item.active_params == null && d.variants.some((v) => v.quant === 'Q8_0' && v.fit === 'fits')],
    ['ggml-org/gpt-oss-120b-GGUF', (d) => near(d.item.active_params, 5.7e9, 1e9) && d.variants.length === 1],
    ['unsloth/gpt-oss-120b-GGUF', (d) => near(d.item.active_params, 5.7e9, 1e9)],
    ['unsloth/Inkling-2-Mini-GGUF', (d) => near(d.item.active_params, 3.5e9, 0.6e9)],
    ['ggml-org/Inkling-2-Mini-GGUF', (d) => near(d.item.active_params, 3.5e9, 0.6e9)],
    ['lmstudio-community/Inkling-2-Mini-GGUF', (d) => near(d.item.active_params, 3.5e9, 0.6e9)],
    ['bartowski/Nanbeige_Nanbeige4.3-33B-GGUF', (d) => d.item.active_params == null],
    ['bartowski/Ling-3.2-air-GGUF', (d) => d.item.active_params != null && d.recommended != null],
    ['unsloth/NVIDIA-Nemotron-3.5-Super-VL-120B-A12B-GGUF', (d) => near(d.item.active_params, 12e9, 0.5e9)],
    ['ggml-org/NVIDIA-Nemotron-3.5-Super-VL-120B-A12B-GGUF', (d) => near(d.item.active_params, 12e9, 0.5e9)],
    ['unsloth/Mistral-Small-4-119B-2603-GGUF', (d) => d.item.active_params != null],
    ['unsloth/Mistral-Medium-3.5-128B-GGUF', (d) => d.item.active_params == null],
    ['unsloth/gemma-4-31B-it-GGUF', (d) => d.item.active_params == null],
    ['unsloth/gemma-4-26B-A4B-it-GGUF', (d) => near(d.item.active_params, 4e9, 0.5e9)],
    ['unsloth/gemma-4-E4B-it-GGUF', (d) => d.item.aux_params > 1e9],
    ['unsloth/gemma-4-12b-it-GGUF', (d) => d.item.active_params == null],
    ['unsloth/Qwen3.6-35B-A3B-MTP-GGUF', (d) => near(d.item.active_params, 3e9, 0.1e9)],
    ['unsloth/Qwen3.5-9B-GGUF', (d) => d.variants.every((v) => v.fit !== 'toolarge' || v.size_bytes > 60e9)],
    ['ISTA-DASLab/Qwen3.8-Flash-Next-GSQ-RCO-GGUF', (d) => near(d.item.active_params, 7.9e9, 1e9)],
    ['huihui-ai/Huihui-Qwen3.8-Flash-Next-abliterated-v2-GGUF', (d) => d.item.params > 1e11],
    ['agentionai/Qwen3.8-Flash-Next-Gyro-GGUF', (d) => d.item.params > 1e11 && d.item.params < 1.5e11],
    ['unsloth/GLM-5.3-Flash-GGUF', (d) => d.variants.at(-1).fit === 'toolarge'],
    ['ggml-org/SmolVLM-256M-Instruct-GGUF', (d) => d.has_vision && d.variants.every((v) => v.mmproj)]
  ]
  for (const [id, extra] of HF_GGUF)
    await kase(++n, `Model detail: ${id}`, () => detailCase('hf', 'GGUF', id, (d) => expect(extra(d), `model-specific check failed: ${summary(d)}`)))

  const HF_MLX = [
    'lmstudio-community/Qwen3.8-27B-MLX-4bit',
    'lmstudio-community/Qwen3.8-27B-MLX-8bit',
    'lmstudio-community/Inkling-2-Mini-MLX-4bit',
    'lmstudio-community/Inkling-2-Mini-MLX-8bit',
    'mlx-community/Qwen3.8-Flash-Next-4bit',
    'TensorFold/Qwen3.8-Flash-Next-MLX-4bit',
    'nace-ai/Qwen3.8-Flash-Next-MLX-4bit'
  ]
  for (const id of HF_MLX)
    await kase(++n, `MLX detail: ${id}`, () =>
      detailCase('hf', 'MLX', id, (d) => {
        expect(d.format === 'mlx' && d.variants.length === 1, `format ${d.format}, ${d.variants.length} variants`)
        if (/Flash-Next/.test(id)) expect(near(d.item.active_params, 7.9e9, 1e9), `active ${d.item.active_params}`)
      })
    )

  const SEARCHES = ['qwen3.8', 'gemma-4', 'inkling', 'nanbeige', 'ling-3.2', 'nemotron-3.5', 'mistral-small-4', 'gpt-oss', 'deepseek-v4', 'glm-5.3', 'mimo-v2.6', 'smollm']
  for (const q of SEARCHES) await kase(++n, `HF search "${q}": counts, speeds, no repeats`, () => searchCase({ q }))

  const FITS = ['qwen3.8', 'gemma-4', 'deepseek', 'glm-5.3', 'mistral', 'nemotron', 'kimi', 'minimax']
  for (const q of FITS) await kase(++n, `HF search "${q}" with Fits my Mac: everything listed fits`, () => searchCase({ q, fits: true }))

  const RANGES = [
    [2, 4, 'qwen'], // 6–12B
    [5, 6, 'qwen'], // 24–32B
    [7, 8, 'qwen'], // 64–128B
    [8, 9, 'deepseek'], // 128–256B
    [0, 1, 'gemma'] // <1B–3B
  ]
  for (const [lo, hi, q] of RANGES)
    await kase(++n, `HF parameter range ${STOPS[lo]}–${STOPS[hi]}B on "${q}": counts inside the range`, () => searchCase({ q, range: [lo, hi] }))

  for (const q of ['qwen3', 'gemma', 'llama', 'deepseek']) await kase(++n, `Ollama search "${q}"`, () => searchCase({ q, source: 'ollama' }))

  for (const id of ['qwen3', 'gemma3', 'llama3.2', 'deepseek-r1', 'gpt-oss', 'mistral'])
    await kase(++n, `Ollama detail: ${id}`, () =>
      detailCase('ollama', null, id, (d) => {
        expect(d.ctx_max > 0, 'no context window')
        expect(new Set(d.variants.map((v) => v.key)).size === d.variants.length, 'repeated tags')
        expect(d.variants.length === 1 || !d.variants.some((v) => v.key === 'latest'), '`latest` listed next to its target')
      })
    )

  for (const q of ['qwen3', 'gemma', 'deepseek']) await kase(++n, `ModelScope search "${q}"`, () => searchCase({ q, source: 'modelscope' }))
  for (const id of ['unsloth/Qwen3-0.6B-GGUF', 'unsloth/Qwen3-30B-A3B-GGUF', 'unsloth/Qwen3.5-9B-GGUF'])
    await kase(
      ++n,
      `ModelScope detail: ${id} (context from the GGUF header)`,
      () => detailCase('modelscope', 'GGUF', id, (d) => expect(d.ctx_max > 0, 'no context window')),
      { timeout: 240_000 }
    )

  const BENCHES = (await S.api('GET', '/api/catalog/filters')).json.benchmarks.map((b) => b.id)
  for (const bench of BENCHES)
    for (const [format, fits] of [
      ['gguf', false],
      ['mlx', true]
    ])
      await kase(++n, `Leaderboard ${bench} (${format}${fits ? ', fits only' : ''})`, () => leaderboardCase(bench, format, fits))

  const sorts = (await S.api('GET', '/api/catalog/sorts')).json
  for (const s of sorts.hf) await kase(++n, `HF sort: ${s.label}`, () => sortCase('hf', 'Hugging Face', 'qwen', s.id))
  await kase(++n, 'Ollama sort: Newest', () => sortCase('ollama', 'Ollama', '', 'newest'))

  // ---------- case bodies ----------
  function summary(d) {
    return `${formatParams(d.item.params)}${d.item.active_params ? ` A${formatParams(d.item.active_params)}` : ''}${d.item.aux_params ? ` aux ${formatParams(d.item.aux_params)}` : ''}; ${d.variants.length} variants; rec ${d.recommended}; ctx ${d.ctx_max}`
  }

  /** Fit, size, speed and recommendation invariants of a detail response. */
  function checkDetail(d) {
    expect(d.variants.length > 0, 'no variants')
    const drafts = d.variants.filter((v) => AUX.test(v.key))
    expect(!drafts.length, `draft/imatrix files listed: ${drafts.map((v) => v.key).join(', ')}`)
    for (const v of d.variants) {
      const want = v.required_bytes <= BUDGET * 0.9 ? 'fits' : v.required_bytes <= BUDGET ? 'tight' : 'toolarge'
      expect(v.fit === want, `${v.key}: fit ${v.fit} but needs ${(v.required_bytes / 1e9).toFixed(1)} of ${(BUDGET / 1e9).toFixed(1)} GB`)
      expect(v.required_bytes > 0 && v.required_bytes <= v.size_bytes * 1.1 + 1.1 * GIB, `${v.key}: required ${v.required_bytes} vs size ${v.size_bytes}`)
      if (v.size_bytes > 0) expect(v.est_tps > 0 && v.est_tps < MAX_TPS, `${v.key}: ${v.est_tps} tok/s`)
    }
    if (d.format === 'gguf') expect(d.variants.every((v, i) => i === 0 || v.size_bytes >= d.variants[i - 1].size_bytes), 'variants not sorted by size')
    const fitting = d.variants.filter((v) => v.fit === 'fits')
    if (fitting.length) expect(fitting.some((v) => v.key === d.recommended), `recommended ${d.recommended} is not a fitting variant`)
    else expect(d.recommended == null, `recommended ${d.recommended} though nothing fits`)
    if (d.item.active_params != null && d.item.params != null) expect(d.item.active_params < d.item.params, 'active ≥ total')
  }

  async function detailCase(source, chip, id, extra) {
    const query = source === 'modelscope' ? id.split('/')[1] : id
    const r = await S.api('GET', `/api/catalog/detail?source=${source}&id=${encodeURIComponent(id)}${chip === 'MLX' ? '&format=mlx' : ''}`)
    expect(r.status === 200, `detail ${r.status}: ${JSON.stringify(r.json).slice(0, 200)}`)
    const d = r.json
    checkDetail(d)
    extra(d)
    const [author, name] = source === 'ollama' ? ['library', id] : id.split('/')
    await discover({ hf: 'Hugging Face', ollama: 'Ollama', modelscope: 'ModelScope' }[source])
    await resetFilters()
    if (chip && source !== 'ollama') await S.ev(`T.click(${JSON.stringify(chip)})`)
    await S.ev(`T.type(${searchBox}, ${JSON.stringify(query)})`)
    await waitRow(name, author)
    await openRow(name, author)
    const aside = await S.waitFor(`(() => { const t = T.txt(document.querySelector('aside')); return /Variants\\s*\\d+/i.test(t) && t })()`, 60_000, 'drawer')
    expect(new RegExp(`Variants\\s*${d.variants.length}\\b`, 'i').test(aside), `drawer variant count differs from API ${d.variants.length}`)
    if (d.ctx_max) expect(aside.includes(`ctx ${formatCtx(d.ctx_max)}`), `no "ctx ${formatCtx(d.ctx_max)}" badge`)
    const fits = d.variants.filter((v) => v.fit === 'fits').length
    expect(aside.includes(`${fits}/${d.variants.length}`), `Fit here should read ${fits}/${d.variants.length}`)
    await S.ev(`(T.all('aside tbody tr').find(r => T.txt(r).includes('Recommended')) ?? document.querySelector('aside table'))?.scrollIntoView({ block: 'center' }) ?? 1`)
    return summary(d)
  }

  /** Searches in the UI and through the API with the same filters, then checks the API results. */
  async function searchCase({ q, source = 'hf', fits = false, range = null }) {
    const params = new URLSearchParams({ source, q, page: '0' })
    if (fits) params.set('fits', 'true')
    if (range) {
      if (range[0] > 0) params.set('params_min', String(STOPS[range[0]]))
      if (range[1] < STOPS.length - 1) params.set('params_max', String(STOPS[range[1]]))
    }
    const r = await S.api('GET', `/api/catalog/search?${params}`)
    expect(r.status === 200, `search ${r.status}: ${JSON.stringify(r.json).slice(0, 200)}`)
    const items = r.json.items
    const ids = items.map((i) => `${i.format}:${i.id}`)
    expect(new Set(ids).size === ids.length, 'repeated results')
    for (const i of items) {
      if (i.est_tps != null) expect(i.est_tps > 0 && i.est_tps < MAX_TPS, `${i.id}: ${i.est_tps} tok/s`)
      if (i.active_params != null && i.params != null) expect(i.active_params < i.params, `${i.id}: active ≥ total`)
      const named = nameSize(i.id)
      if (named && i.params) expect(i.params * 3 >= named && named * 3 >= i.params, `${i.id}: ${formatParams(i.params)} contradicts its name`)
      if (fits && i.params) {
        const needs = (i.params - i.aux_params) * (3.8 / 8) * 1.1 + GIB
        expect(needs <= BUDGET, `${i.id} (${formatParams(i.params)}) cannot fit ${(BUDGET / 1e9).toFixed(0)} GB`)
      }
      if (range && i.params) {
        const [lo, hi] = [range[0] > 0 ? STOPS[range[0]] * 1e9 : 0, range[1] < STOPS.length - 1 ? STOPS[range[1]] * 1e9 : Infinity]
        expect(i.params >= lo && i.params <= hi, `${i.id}: ${formatParams(i.params)} outside the range`)
      }
    }
    await discover({ hf: 'Hugging Face', ollama: 'Ollama', modelscope: 'ModelScope' }[source])
    await resetFilters()
    if (source === 'hf') await S.ev(`T.click('GGUF')`)
    if (fits) await S.ev(`T.click('Fits my Mac')`)
    if (range) {
      await S.ev(`T.range(document.querySelector('input[aria-label="Parameters maximum"]'), ${range[1]})`)
      await S.ev(`T.range(document.querySelector('input[aria-label="Parameters minimum"]'), ${range[0]})`)
    }
    await S.ev(`T.type(${searchBox}, ${JSON.stringify(q)})`)
    if (items.length) {
      await S.waitFor(`${noSearch} && (${resultRows})[0]?.name === ${JSON.stringify(items[0].name)}`, 60_000, `first row ${items[0].name}`)
    } else {
      await S.waitFor(`${noSearch} && /No models found|No matches/.test(T.body())`, 60_000, 'empty state')
    }
    const speeds = items.map((i) => i.est_tps).filter((t) => t != null)
    return `${items.length} results${r.json.next_page != null ? '+' : ''}${speeds.length ? `; ${Math.min(...speeds)}–${Math.max(...speeds)} tok/s` : ''}; first ${items[0]?.id ?? '—'}`
  }

  async function leaderboardCase(bench, format, fits) {
    const r = await S.api('GET', `/api/catalog/leaderboard?bench=${bench}&format=${format}`)
    expect(r.status === 200, `leaderboard ${r.status}: ${JSON.stringify(r.json).slice(0, 200)}`)
    const all = r.json
    expect(all.length > 0, 'no entries')
    expect(all.every((e, i) => e.rank === i + 1 && typeof e.value === 'number'), 'ranks or values malformed')
    for (const e of all) {
      if (e.est_tps != null) expect(e.est_tps > 0 && e.est_tps < MAX_TPS, `${e.model_id}: ${e.est_tps} tok/s`)
      const named = nameSize(e.model_id)
      if (named && e.params) expect(e.params * 3 >= named && named * 3 >= e.params, `${e.model_id}: ${formatParams(e.params)} contradicts its name`)
    }
    const shown = fits ? all.filter((e) => e.fit !== 'toolarge') : all
    await discover('Hugging Face')
    await resetFilters()
    await S.ev(`T.click(${JSON.stringify(format.toUpperCase())})`)
    await S.ev(`T.select(document.querySelector('select[aria-label="Benchmark"]'), ${JSON.stringify(bench)})`)
    await S.ev(`T.click('Rank by score')`)
    if (fits) await S.ev(`T.click('Fits my Mac')`)
    await S.waitFor(`/Leaderboard ·/i.test(T.body()) && T.all('ul li > button').length === ${shown.length}`, 60_000, `${shown.length} leaderboard rows`)
    if (fits) expect(!(await S.ev(`T.all('ul li > button').some(b => /Too large/i.test(T.txt(b)))`)), 'a too-large model is listed')
    const fitCount = all.filter((e) => e.fit && e.fit !== 'toolarge').length
    return `${all.length} entries, ${fitCount} fit; #1 ${all[0].model_id} ${all[0].value}; showing ${shown.length}`
  }

  async function sortCase(source, label, q, sort) {
    const params = new URLSearchParams({ source, q, page: '0', sort })
    const r = await S.api('GET', `/api/catalog/search?${params}`)
    expect(r.status === 200 && r.json.items.length, `search ${r.status}`)
    const key = { downloads: (i) => i.downloads, likes: (i) => i.likes, updated: (i) => i.updated }[sort]
    if (key && source === 'hf') {
      const vals = r.json.items.map(key).filter((v) => v != null)
      const bad = vals.findIndex((v, i) => i > 0 && v > vals[i - 1])
      expect(bad < 0, `not descending at #${bad}`)
    }
    await discover(label)
    await resetFilters()
    if (source === 'hf') await S.ev(`T.click('GGUF')`)
    await S.ev(`T.type(${searchBox}, ${JSON.stringify(q)})`)
    await S.ev(`T.select(document.querySelector('select[aria-label="Sort results"]'), ${JSON.stringify(sort)})`)
    await S.waitFor(`${noSearch} && (${resultRows})[0]?.name === ${JSON.stringify(r.json.items[0].name)}`, 60_000, `first row ${r.json.items[0].name}`)
    await S.ev(`T.select(document.querySelector('select[aria-label="Sort results"]'), ${JSON.stringify(sorts[source][0].id)})`)
    return `${r.json.items.length} results; first ${r.json.items[0].id}`
  }
}

let exitCode = 0
try {
  await main()
} catch (e) {
  console.error('suite error:', e)
  exitCode = 2
} finally {
  S.close()
  await app.quit()
  const fails = writeReport()
  const pass = rows.filter((r) => r.status === 'PASS').length
  console.log(`\n${pass}/${rows.length} passed, ${fails} failed; report: ${join(OUT, 'REPORT.md')}`)
  if (fails) exitCode = exitCode || 1
}
process.exit(exitCode)
