// Shell + icons for the model-control concepts. An option page calls `page({...})`: the URL picks
// the view: none = chat, `?menu` = model menu open, `?states` = the control in every load state.
const VIEW = new URLSearchParams(location.search).has('menu') ? 'menu' : new URLSearchParams(location.search).has('states') ? 'states' : 'chat'
const MENU = VIEW === 'menu'

const ICONS = {
  home: '<rect x="3" y="3" width="8" height="8" rx="2"/><rect x="13" y="3" width="8" height="5" rx="2"/><rect x="13" y="10" width="8" height="11" rx="2"/><rect x="3" y="13" width="8" height="8" rx="2"/>',
  search: '<circle cx="11" cy="11" r="7"/><path d="m20 20-3.5-3.5"/>',
  library: '<path d="m12 3 9 4.5-9 4.5-9-4.5z"/><path d="m3 12 9 4.5 9-4.5"/><path d="m3 16.5 9 4.5 9-4.5"/>',
  chat: '<path d="M20 14.5a2 2 0 0 1-2 2H8l-4 4V5.5a2 2 0 0 1 2-2h12a2 2 0 0 1 2 2z"/>',
  compare: '<rect x="3" y="4" width="18" height="16" rx="2"/><path d="M12 4v16"/>',
  book: '<path d="M4 5a2 2 0 0 1 2-2h13v15H6a2 2 0 0 0-2 2z"/><path d="M4 20a2 2 0 0 0 2 2h13v-4"/>',
  cpu: '<rect x="6" y="6" width="12" height="12" rx="2"/><rect x="9.5" y="9.5" width="5" height="5"/><path d="M9 3v3M15 3v3M9 18v3M15 18v3M3 9h3M3 15h3M18 9h3M18 15h3"/>',
  settings: '<path d="M4 6h10M18 6h2M4 12h4M12 12h8M4 18h12"/><circle cx="16" cy="6" r="2"/><circle cx="10" cy="12" r="2"/><circle cx="18" cy="18" r="2"/>',
  edit: '<path d="M4 20h4L19 9l-4-4L4 16z"/><path d="m13.5 6.5 4 4"/>',
  folder: '<path d="M3 7a2 2 0 0 1 2-2h4l2 2h8a2 2 0 0 1 2 2v8a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2z"/>',
  plus: '<path d="M12 5v14M5 12h14"/>',
  up: '<path d="M12 19V5"/><path d="m6 11 6-6 6 6"/>',
  chevd: '<path d="m6 9 6 6 6-6"/>',
  chevu: '<path d="m6 15 6-6 6 6"/>',
  chev: '<path d="m9 6 6 6-6 6"/>',
  x: '<path d="M6 6l12 12M18 6 6 18"/>',
  check: '<path d="m5 12 5 5 9-10"/>',
  globe: '<circle cx="12" cy="12" r="9"/><path d="M3 12h18"/><path d="M12 3a14 14 0 0 1 0 18M12 3a14 14 0 0 0 0 18"/>',
  code: '<path d="m8 7-5 5 5 5"/><path d="m16 7 5 5-5 5"/>',
  shield: '<path d="M12 3 5 6v5c0 4.5 3 8.3 7 10 4-1.7 7-5.5 7-10V6z"/><path d="m9 12 2 2 4-4"/>',
  eject: '<path d="M12 5 5 13h14z"/><path d="M5 18h14"/>',
  power: '<path d="M12 3v8"/><path d="M6.3 6.8a8 8 0 1 0 11.4 0"/>',
  play: '<path d="M7 5v14l11-7z"/>',
  bolt: '<path d="M13 3 5 14h6l-1 7 8-11h-6z"/>',
  star: '<path d="m12 3.5 2.6 5.3 5.9.9-4.3 4.1 1 5.8L12 16.9l-5.2 2.7 1-5.8-4.3-4.1 5.9-.9z"/>',
  download: '<path d="M12 3v12"/><path d="m7 10 5 5 5-5"/><path d="M5 21h14"/>',
  copy: '<rect x="8" y="8" width="12" height="12" rx="2"/><path d="M16 8V6a2 2 0 0 0-2-2H6a2 2 0 0 0-2 2v8a2 2 0 0 0 2 2h2"/>',
  refresh: '<path d="M20 12a8 8 0 1 1-2.3-5.7"/><path d="M20 4v5h-5"/>',
  branch: '<circle cx="6" cy="5" r="2"/><circle cx="6" cy="19" r="2"/><circle cx="18" cy="8" r="2"/><path d="M6 7v10"/><path d="M18 10c0 4-6 3-12 7"/>',
  trash: '<path d="M4 7h16"/><path d="M10 11v6M14 11v6"/><path d="M6 7l1 13h10l1-13"/><path d="M9 7V4h6v3"/>',
  sparkle: '<path d="M12 3v4M12 17v4M3 12h4M17 12h4M6 6l2.5 2.5M15.5 15.5 18 18M6 18l2.5-2.5M15.5 8.5 18 6"/>',
  eye: '<path d="M2 12s3.5-7 10-7 10 7 10 7-3.5 7-10 7S2 12 2 12z"/><circle cx="12" cy="12" r="3"/>',
  brain: '<path d="M9 4a3 3 0 0 0-3 3 3 3 0 0 0-2 5 3 3 0 0 0 2 5 3 3 0 0 0 6 1V5a2 2 0 0 0-3-1z"/><path d="M15 4a3 3 0 0 1 3 3 3 3 0 0 1 2 5 3 3 0 0 1-2 5 3 3 0 0 1-6 1"/>',
  gauge: '<path d="M4 16a8 8 0 1 1 16 0"/><path d="m12 16 4-5"/>',
  layers: '<path d="m12 3 9 4.5-9 4.5-9-4.5z"/><path d="m3 12 9 4.5 9-4.5"/>',
  pin: '<path d="M9 4h6l-1 5 3 3v2H7v-2l3-3z"/><path d="M12 14v6"/>',
  cmd: '<path d="M9 6a3 3 0 1 0-3 3h12a3 3 0 1 0-3-3v12a3 3 0 1 0 3-3H6a3 3 0 1 0 3 3z"/>',
  clock: '<circle cx="12" cy="12" r="9"/><path d="M12 7v5l3 2"/>'
}

/** Inline icon: `ic('eject', 15, 'extra-class', 1.8)`. */
function ic(name, size = 16, cls = '', sw = 1.6, fill = false) {
  return `<svg class="ic ${cls}" style="width:${size}px;height:${size}px" viewBox="0 0 24 24" fill="${fill ? 'currentColor' : 'none'}" stroke="currentColor" stroke-width="${sw}" stroke-linecap="round" stroke-linejoin="round">${ICONS[name]}</svg>`
}

/** The library used by every concept (the user's real models). */
const MODELS = [
  { name: 'Ternary-Bonsai-2.5-27B', pub: 'prism-ml', q: 'Q2_0', size: '7.9 GB', mem: '14.2 GB', ctx: '256K', state: 'off', color: '#30a46c', fit: 'fits' },
  { name: 'Qwen3-4B', pub: 'unsloth', q: 'Q4_K_M', size: '2.5 GB', mem: '5.1 GB', ctx: '32K', state: 'ready', color: '#3e63dd', tps: '84 tok/s', idle: 'in use' },
  { name: 'gemma-3-1b-it-qat', pub: 'google', q: 'Q4_0', size: '957 MB', mem: '1.9 GB', ctx: '32K', state: 'ready', color: '#8e4ec6', tps: '161 tok/s', idle: 'idle 4m' },
  { name: 'llama3.2:1b', pub: 'ollama', q: 'Q8_0', size: '1.2 GB', mem: '—', ctx: '8K', state: 'loading', color: '#d6409f' },
  { name: 'SmolVLM2-2.2B-Instruct', pub: 'ggml-org', q: 'Q4_K_M', size: '1.8 GB', mem: '3.4 GB', ctx: '16K', state: 'off', color: '#f76b15', vision: true },
  { name: 'Qwen3-0.6B', pub: 'unsloth', q: 'Q4_K_M', size: '378 MB', mem: '0.9 GB', ctx: '32K', state: 'off', color: '#3e63dd' }
]
const CURRENT = MODELS[1]

function shell({ title = 'Lighthouse keeping basics', headerRight = '', above = '', composer, below = '', overlay = '', label }) {
  const nav = [['home', 'Home'], ['search', 'Discover'], ['library', 'Library'], ['chat', 'Chat', 1], ['compare', 'Compare'], ['book', 'Knowledge'], ['cpu', 'System']]
  document.body.innerHTML = `
  <div class="frame">
    <div class="status">
      <span><b>LOCALLLM</b></span><span>M5 MAX · 128GB</span>
      <span>GPU <span class="seg">${'<i class="on"></i>'.repeat(3)}${'<i></i>'.repeat(9)}</span> 7.0/107.5G</span>
      <span>MEM <b style="color:var(--live)">31.4/128.0G</b></span><span>HOT <b>2</b></span>
      <span class="right"><span class="led live"></span>&nbsp;<b style="color:var(--live)">Daemon connected</b></span>
    </div>
    <div class="body">
      <nav class="rail">${nav.map(([i, l, on]) => `<a class="${on ? 'on' : ''}">${ic(i, 17)}${l}</a>`).join('')}
        <a style="margin-top:auto;margin-bottom:12px">${ic('settings', 17)}Settings</a></nav>
      <div class="wrap">
        <aside class="side">
          <div class="btn">${ic('edit', 17)}New chat</div>
          <div class="btn mute">${ic('folder', 17)}New folder</div>
          <div class="search">${ic('search', 15)}Search chats…</div>
          <div class="sec">Today</div>
          <div class="row on">${title}</div>
          <div class="row">Rust ownership in 3 bullets</div>
          <div class="row">Secret code word and lead engineer</div>
          <div class="sec">Earlier</div>
          <div class="row">Python code and table example</div>
          <div class="row">Blue circle on white background</div>
          <div class="row">Latest stable Rust version</div>
          <div class="row">BLUEFIN project deadline</div>
        </aside>
        <section class="chat">
          <header><h1>${title}</h1>${headerRight}<div class="iconbtn">${ic('settings', 16)}</div></header>
          <div class="scroll"><div class="col">
            <div class="user"><div>How do lighthouse keepers stop the lens from overheating? Keep it short.</div></div>
            <div class="asst">
              <div class="meta"><span class="av">${ic('sparkle', 14, '', 2)}</span><b>Qwen3-4B</b><span>11:52</span></div>
              <div class="trace"><div>${ic('globe', 13)}<b>web_search</b>4 results for “lighthouse lens overheating”<span class="r"><span class="led ok" style="box-shadow:none"></span></span></div></div>
              <div class="md">
                <p>Mostly by managing the <strong>sun</strong>, not the lamp:</p>
                <ul><li>Daytime <strong>lens curtains</strong> stop sunlight from being focused back onto the lamp [1].</li>
                <li>The lantern room is <strong>ventilated</strong> through vents in the gallery and roof cowl [2].</li>
                <li>Modern LED beacons run cool, so most of this is now heritage practice [3].</li></ul>
              </div>
              <div class="acts">${['copy', 'refresh', 'branch', 'trash'].map((i) => ic(i, 15)).join('')}<span class="st">84.1 tok/s · 212 tokens · TTFT 0.18s</span></div>
            </div>
          </div></div>
          <div class="dock"><div class="inner">${above}${composer}${below}${overlay}</div></div>
        </section>
      </div>
    </div>
    ${label ? `<div class="tag">${label}</div>` : ''}
  </div>`
}

/** The composer's left-side controls, shared by all concepts. */
const LEFT = `<span class="chip" style="width:32px;justify-content:center;padding:0">${ic('plus', 18)}</span>
  <span class="chip">${ic('shield', 15)}Ask for risky tools${ic('chevd', 13)}</span>
  <span class="chip on">${ic('globe', 15)}Search</span>
  <span class="chip">${ic('code', 15)}Tools</span>`

const STATES = [
  ['ready', 'Loaded', 'Green light. Eject frees its memory.'],
  ['loading', 'Loading', 'Amber, with progress. Sending waits for it.'],
  ['off', 'Not loaded', 'Hollow light. Loads on first message, or now with Load.'],
  ['error', 'Failed to load', 'Red. Retry, or open the log.']
]

/** Model shown for each state on the boards. */
const BY_STATE = { ready: MODELS[1], loading: MODELS[3], off: MODELS[0], error: MODELS[0] }
const LED_CLASS = { ready: 'ok', loading: 'warn', off: 'off', error: 'err' }
const led = (state) => `<span class="led ${LED_CLASS[state]}"></span>`
const STATE_WORD = { ready: 'Loaded', loading: 'Loading 62%', off: 'Not loaded', error: 'Failed to load' }

/** Board of the composer in each load state; `render(state)` returns the dock markup. */
function board(render, name) {
  document.body.innerHTML = `<div class="frame" style="padding:40px 60px;gap:22px;justify-content:center">
    <div style="font-size:22px;font-weight:600;letter-spacing:-.02em">${name}: load states</div>
    ${STATES.map(([s, l, hint]) => `<div style="display:grid;grid-template-columns:200px 820px;gap:28px;align-items:center">
      <div><div style="font-size:15px;font-weight:600">${l}</div><div style="color:var(--mute);font-size:12.5px;margin-top:4px;line-height:1.45">${hint}</div></div>
      <div class="dock" style="padding:0"><div class="inner" style="max-width:none">${render(s)}</div></div></div>`).join('')}
  </div>`
}

/** Renders the URL's view: `chat(state)` returns shell options; `control(state)` the dock for the states board. */
function page({ name, label, chat, control }) {
  if (VIEW === 'states') return board(control, name)
  shell({ ...chat(CURRENT.state), label: `<b>${name}</b>${label}` })
}
