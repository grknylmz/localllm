// App launcher + Chrome DevTools Protocol driver for the LocalLLM Electron app.
import { spawn, spawnSync } from 'node:child_process'
import { readFileSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { setTimeout as sleep } from 'node:timers/promises'

export { sleep }

/** Page-side helpers, prepended to every evaluated expression. */
const H = `
const T = {
  txt: e => (e?.innerText ?? e?.textContent ?? '').trim(),
  all: (s, root = document) => [...root.querySelectorAll(s)],
  find(text, sel = '*', exact = true) {
    const els = T.all(sel).filter(e => { const t = T.txt(e); return exact ? t === text : t.includes(text); });
    els.sort((a, b) => a.querySelectorAll('*').length - b.querySelectorAll('*').length);
    return els.find(e => e.getClientRects().length) || els[0] || null;
  },
  click(text, sel = 'button', exact = true) { const e = T.find(text, sel, exact); if (!e) throw new Error('not found: ' + text); e.click(); return true; },
  type(el, v) { if (typeof el === 'string') el = document.querySelector(el); if (!el) throw new Error('no input'); const proto = el.tagName === 'TEXTAREA' ? HTMLTextAreaElement.prototype : HTMLInputElement.prototype; Object.getOwnPropertyDescriptor(proto, 'value').set.call(el, v); el.dispatchEvent(new Event('input', { bubbles: true })); return true; },
  select(el, v) { if (typeof el === 'string') el = document.querySelector(el); Object.getOwnPropertyDescriptor(HTMLSelectElement.prototype, 'value').set.call(el, v); el.dispatchEvent(new Event('change', { bubbles: true })); return true; },
  range(el, v) { Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value').set.call(el, String(v)); el.dispatchEvent(new Event('input', { bubbles: true })); el.dispatchEvent(new Event('change', { bubbles: true })); return el.value; },
  key(el, key) { if (typeof el === 'string') el = document.querySelector(el); el.dispatchEvent(new KeyboardEvent('keydown', { key, bubbles: true })); return true; },
  body: () => document.body.innerText,
  row(name) { return T.all('tr').find(r => T.txt(r.querySelector('td')).split('\\n')[0].trim().startsWith(name)); },
  card(text, button) { return T.all('div').filter(d => T.txt(d).includes(text) && T.all('button', d).some(b => T.txt(b) === button)).sort((a, b) => a.innerText.length - b.innerText.length)[0]; },
};
`

export class App {
  constructor({ appDir, profile, port = 9333, log, env = {} }) {
    Object.assign(this, { appDir, profile, port, log, env })
    this.child = null
  }

  async launch() {
    this.output = ''
    this.child = spawn('npx', ['electron-vite', 'dev', '--remoteDebuggingPort', String(this.port)], {
      cwd: this.appDir,
      env: { ...process.env, ...this.env, LOCALLLM_USER_DATA: this.profile },
      detached: true,
      stdio: ['ignore', 'pipe', 'pipe']
    })
    const onData = (d) => {
      this.output += d.toString()
      if (this.output.length > 200_000) this.output = this.output.slice(-100_000)
    }
    this.child.stdout.on('data', onData)
    this.child.stderr.on('data', onData)
    const t0 = Date.now()
    while (!/daemon ready/.test(this.output)) {
      if (this.child.exitCode !== null) throw new Error('app exited during startup:\n' + this.output.slice(-2000))
      if (Date.now() - t0 > 120_000) throw new Error('app did not start within 120s:\n' + this.output.slice(-2000))
      await sleep(250)
    }
  }

  async quit() {
    if (!this.child) return
    const exited = new Promise((r) => this.child.once('exit', r))
    try {
      process.kill(-this.child.pid, 'SIGTERM')
    } catch {}
    await Promise.race([exited, sleep(15_000)])
    this.child = null
    await sleep(1500)
  }

  /** PIDs of daemon / llama-server processes belonging to this profile. */
  profileProcesses() {
    const ps = spawnSync('ps', ['-axo', 'pid=,command=']).stdout.toString().split('\n')
    // Chromium helpers also carry the profile path (--user-data-dir); only count our own processes.
    return ps
      .filter((l) => l.includes(this.profile) && /localllm-daemon|llama-server/.test(l) && !/--user-data-dir/.test(l))
      .map((l) => l.trim().split(/\s+/)[0])
  }
}

export class Session {
  async connect(port = 9333) {
    let url
    for (let i = 0; i < 120 && !url; i++) {
      try {
        const targets = await (await fetch(`http://127.0.0.1:${port}/json`)).json()
        // Packaged/production builds load index.html; dev builds load Vite on whatever port it took.
        url = targets.find((t) => t.type === 'page' && /index\.html|^http:\/\/localhost:\d+\//.test(t.url))?.webSocketDebuggerUrl
      } catch {}
      if (!url) await sleep(500)
    }
    if (!url) throw new Error('no CDP page target')
    this.ws = new WebSocket(url)
    await new Promise((resolve, reject) => {
      this.ws.onopen = resolve
      this.ws.onerror = reject
    })
    this.id = 0
    this.pending = new Map()
    this.dialogs = []
    this.acceptDialogs = true
    this.ws.onmessage = (e) => {
      const m = JSON.parse(e.data)
      if (m.id && this.pending.has(m.id)) {
        this.pending.get(m.id)(m)
        this.pending.delete(m.id)
      }
      if (m.method === 'Page.javascriptDialogOpening') {
        this.dialogs.push(m.params.message)
        this.ws.send(JSON.stringify({ id: ++this.id, method: 'Page.handleJavaScriptDialog', params: { accept: this.acceptDialogs } }))
      }
    }
    await this.send('Page.enable')
    await this.send('Runtime.enable')
    await this.waitFor('!!window.localllm', 30_000)
    this.info = await this.ev('window.localllm.getDaemonInfo()')
    return this.info
  }

  close() {
    try {
      this.ws?.close()
    } catch {}
  }

  send(method, params = {}) {
    return new Promise((resolve) => {
      const id = ++this.id
      this.pending.set(id, resolve)
      this.ws.send(JSON.stringify({ id, method, params }))
    })
  }

  async ev(expr) {
    const r = await this.send('Runtime.evaluate', {
      expression: `(async () => { ${H}; return (${expr}); })()`,
      awaitPromise: true,
      returnByValue: true
    })
    const ex = r.result?.exceptionDetails
    if (ex) throw new Error('page: ' + (ex.exception?.description || ex.text).split('\n')[0])
    return r.result?.result?.value
  }

  async waitFor(expr, timeout = 30_000, label = expr) {
    const t0 = Date.now()
    let last
    while (Date.now() - t0 < timeout) {
      try {
        last = await this.ev(expr)
        if (last) return last
      } catch (e) {
        last = e.message
      }
      await sleep(300)
    }
    throw new Error(`timeout waiting for ${label} (last=${JSON.stringify(last)?.slice(0, 200)})`)
  }

  async shot(file) {
    const r = await this.send('Page.captureScreenshot', { format: 'png' })
    writeFileSync(file, Buffer.from(r.result.data, 'base64'))
  }

  async api(method, path, body) {
    const r = await fetch(this.info.baseUrl + path, {
      method,
      headers: { Authorization: 'Bearer ' + this.info.token, 'Content-Type': 'application/json' },
      body: body ? JSON.stringify(body) : undefined
    })
    const text = await r.text()
    let json
    try {
      json = JSON.parse(text)
    } catch {
      json = text
    }
    return { status: r.status, json }
  }

  body() {
    return this.ev('T.body()')
  }

  async go(hash, marker) {
    await this.ev(`location.hash = ${JSON.stringify(hash)}`)
    await this.waitFor(
      marker ? `T.body().includes(${JSON.stringify(marker)}) || !!document.querySelector(${JSON.stringify(`[placeholder^="${marker}"]`)})` : `location.hash.startsWith(${JSON.stringify(hash)})`,
      10_000,
      `route ${hash}`
    )
    await sleep(300)
  }

  /** Simulates dropping fixture files onto the chat composer. */
  dropFiles(dir, names) {
    const files = names.map((n) => ({ n, b: readFileSync(join(dir, n)).toString('base64') }))
    return this.ev(`(() => { const dt = new DataTransfer(); for (const f of ${JSON.stringify(files)}) { const bin = Uint8Array.from(atob(f.b), c => c.charCodeAt(0)); dt.items.add(new File([bin], f.n)); }
      const ta = document.querySelector('textarea'); ta.dispatchEvent(new DragEvent('dragover', { dataTransfer: dt, bubbles: true, cancelable: true })); ta.dispatchEvent(new DragEvent('drop', { dataTransfer: dt, bubbles: true, cancelable: true })); return dt.files.length; })()`)
  }
}
