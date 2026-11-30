import { useState } from 'react'
import { api, errorMessage } from '../api'
import { formatBytes } from '../lib/format'
import { useModels } from '../lib/hooks'
import { usePreflight } from '../lib/preflight'
import { killProcess, pressureLabel } from '../lib/system'
import type { AppUsage, Preflight } from '../types'
import { Button, ErrorText, KvRow, Modal } from './ui'

const VERDICT_CLASS: Record<Preflight['verdict'], string> = {
  ok: 'text-live',
  tight: 'text-warn',
  swap: 'text-fault',
  too_large: 'text-fault'
}

/** Confirms a manual load that would leave little memory free (opened by `loadModel`). */
export function PreflightModal() {
  const { model, result, error } = usePreflight()
  const models = useModels()
  const [busy, setBusy] = useState<string | null>(null)
  if (!model || !result) return null

  const close = () => usePreflight.setState({ model: null, result: null, error: null })
  const evictName = result.evicts ? (models.data?.find((m) => m.id === result.evicts)?.display_name ?? result.evicts) : null
  const pressure = pressureLabel(result.pressure)

  async function loadAnyway() {
    if (!model) return
    setBusy('load')
    try {
      await api.post(`/api/models/${model.id}/load`)
      close()
    } catch (e) {
      usePreflight.setState({ error: errorMessage(e) })
    } finally {
      setBusy(null)
    }
  }

  async function quit(app: AppUsage) {
    if (!model) return
    setBusy(`app-${app.pid}`)
    try {
      await killProcess(app.pid, false)
      const next = await api.get<Preflight>(`/api/models/${model.id}/preflight`)
      usePreflight.setState({ result: next, error: null })
    } catch (e) {
      usePreflight.setState({ error: errorMessage(e) })
    } finally {
      setBusy(null)
    }
  }

  return (
    <Modal title={`Load ${model.display_name}?`} onClose={close}>
      <div className="flex flex-col gap-3">
        <p className={`text-[13px] ${VERDICT_CLASS[result.verdict]}`}>{result.message}</p>
        <div className="divide-y divide-dashed divide-[#22251f]">
          <KvRow k="NEEDS">{formatBytes(result.need_bytes)}</KvRow>
          <KvRow k="FREE NOW">{formatBytes(result.available_bytes)}</KvRow>
          {evictName && <KvRow k={`FREED BY EVICTING ${evictName.toUpperCase()}`}>{formatBytes(result.freed_bytes)}</KvRow>}
          <KvRow k="SWAP USED">{formatBytes(result.swap_used_bytes)}</KvRow>
          <KvRow k="PRESSURE">
            <span className={pressure.className}>{pressure.label}</span>
          </KvRow>
        </div>
        {result.heavy_apps.length > 0 && (
          <div>
            <div className="hud-label mb-1">Quit apps to free memory</div>
            {result.heavy_apps.map((a) => (
              <div key={a.pid} className="flex items-center gap-2 border-t border-dashed border-[#22251f] py-1.5 text-[13px]">
                <span className="min-w-0 flex-1 truncate">
                  {a.name}{' '}
                  <span className="font-mono text-[11px] text-mute">
                    · {formatBytes(a.mem_bytes)} · {a.process_count} process{a.process_count === 1 ? '' : 'es'}
                  </span>
                </span>
                <Button
                  size="sm"
                  disabled={busy !== null}
                  onClick={() => {
                    if (window.confirm(`Quit ${a.name} (PID ${a.pid})? Unsaved work in it may be lost.`)) void quit(a)
                  }}
                >
                  {busy === `app-${a.pid}` ? 'Quitting…' : 'Quit'}
                </Button>
              </div>
            ))}
          </div>
        )}
        {result.verdict === 'too_large' && (
          <p className="text-[13px] text-mute">Lower the context in Library → model settings.</p>
        )}
        <ErrorText>{error}</ErrorText>
        <div className="flex justify-end gap-2">
          <Button variant="ghost" onClick={close}>
            Cancel
          </Button>
          {result.verdict !== 'too_large' && (
            <Button
              variant={result.verdict === 'swap' ? 'danger' : result.verdict === 'tight' ? 'accent' : 'primary'}
              disabled={busy !== null}
              onClick={() => void loadAnyway()}
            >
              {busy === 'load' ? 'Loading…' : result.verdict === 'ok' ? 'Load' : 'Load anyway'}
            </Button>
          )}
        </div>
      </div>
    </Modal>
  )
}
