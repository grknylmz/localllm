import { useQueryClient } from '@tanstack/react-query'
import { useEffect, useRef, useState } from 'react'
import { api, errorMessage, stream } from '../../api'
import { formatBytes } from '../../lib/format'
import { useLoadedModels, useModels } from '../../lib/hooks'
import { useLatestSample } from '../../lib/system'
import type { OptimizeApplyResult, OptimizeEvent, OptimizeStepKey, PlannedAction } from '../../types'
import { Icon, type IconName } from '../Icon'
import { Button, ErrorText, Modal, ModelSelect, Spinner, Switch } from '../ui'

const MODEL_KEY = 'optimize.model'
const AUTO_KEY = 'optimize.autoApply'

const KIND_ICON: Record<PlannedAction['kind'], IconName> = {
  unload_model: 'eject',
  quit_app: 'x',
  stop_process: 'terminal',
  clean: 'trash'
}

interface Step {
  key: OptimizeStepKey
  label: string
  state: 'running' | 'done' | 'skipped' | 'failed'
}

interface Outcome {
  ok: boolean
  detail: string
  freed: number
}

/**
 * "Optimize system" dialog: the picked model reads a snapshot of the Mac, plans actions from the
 * daemon's fixed catalog (unload models, quit apps, stop processes, delete reclaimable files),
 * then unloads itself. Safe actions can apply on their own; the rest wait for a tick here.
 */
export function OptimizePanel({ onClose }: { onClose: () => void }) {
  const qc = useQueryClient()
  const models = useModels()
  const loaded = useLoadedModels()
  const live = useLatestSample()
  const chatModels = (models.data ?? []).filter((m) => !m.is_embedding)
  // Default: the last pick, else a model already in memory (no load wait), else the smallest.
  const fallback =
    loaded.find((m) => !m.is_embedding)?.id ?? [...chatModels].sort((a, b) => a.size_bytes - b.size_bytes)[0]?.id ?? null
  const remembered = localStorage.getItem(MODEL_KEY)
  const [modelId, setModelId] = useState<string | null>(chatModels.some((m) => m.id === remembered) ? remembered : null)
  const model = modelId ?? fallback
  const [autoApply, setAutoApply] = useState(() => localStorage.getItem(AUTO_KEY) !== '0')

  const [running, setRunning] = useState(false)
  const [steps, setSteps] = useState<Step[]>([])
  const [plan, setPlan] = useState<{ summary: string; actions: PlannedAction[] } | null>(null)
  const [outcomes, setOutcomes] = useState<Record<string, Outcome>>({})
  const [selected, setSelected] = useState<Set<string>>(new Set())
  const [result, setResult] = useState<{ before: number | null; freed: number } | null>(null)
  const [error, setError] = useState<string | null>(null)
  const [applying, setApplying] = useState(false)
  const abort = useRef<AbortController | null>(null)

  useEffect(() => () => abort.current?.abort(), [])

  async function start() {
    if (!model) return
    localStorage.setItem(MODEL_KEY, model)
    localStorage.setItem(AUTO_KEY, autoApply ? '1' : '0')
    const ctrl = new AbortController()
    abort.current = ctrl
    setRunning(true)
    setSteps([])
    setPlan(null)
    setOutcomes({})
    setSelected(new Set())
    setResult(null)
    setError(null)
    try {
      await stream<OptimizeEvent>('/api/system/optimize', {
        method: 'POST',
        body: { model_id: model, auto_apply: autoApply },
        signal: ctrl.signal,
        onEvent: (ev) => {
          switch (ev.type) {
            case 'step':
              setSteps((list) =>
                list.some((s) => s.key === ev.key)
                  ? list.map((s) => (s.key === ev.key ? { key: ev.key, label: ev.label, state: ev.state } : s))
                  : [...list, { key: ev.key, label: ev.label, state: ev.state }]
              )
              break
            case 'plan':
              setPlan({ summary: ev.summary, actions: ev.actions })
              // Pre-tick what will not run on its own when it is safe; risky ones start unticked.
              setSelected(new Set(autoApply ? [] : ev.actions.filter((a) => !a.needs_confirm).map((a) => a.id)))
              break
            case 'applied':
              setOutcomes((o) => ({ ...o, [ev.id]: { ok: ev.ok, detail: ev.detail, freed: ev.freed_bytes } }))
              break
            case 'done':
              setResult({ before: ev.memory_before, freed: ev.freed_bytes })
              break
            case 'error':
              setError(ev.message)
              break
          }
        }
      })
    } catch (e) {
      if (!ctrl.signal.aborted) setError(errorMessage(e))
    } finally {
      setRunning(false)
      if (abort.current === ctrl) abort.current = null
      void qc.invalidateQueries()
    }
  }

  async function applySelected() {
    if (!plan) return
    const chosen = plan.actions.filter((a) => selected.has(a.id) && !outcomes[a.id]?.ok)
    setApplying(true)
    setError(null)
    try {
      const res = await api.post<OptimizeApplyResult[]>('/api/system/optimize/apply', {
        actions: chosen.map((a) => ({ kind: a.kind, target: a.target }))
      })
      setOutcomes((o) => {
        const next = { ...o }
        chosen.forEach((a, i) => {
          const r = res[i]
          if (r) next[a.id] = { ok: r.ok, detail: r.detail, freed: r.freed_bytes }
        })
        return next
      })
      setSelected(new Set())
      setResult((r) => ({ before: r?.before ?? null, freed: (r?.freed ?? 0) + res.reduce((n, x) => n + x.freed_bytes, 0) }))
    } catch (e) {
      setError(errorMessage(e))
    } finally {
      setApplying(false)
      void qc.invalidateQueries()
    }
  }

  function toggle(id: string, on: boolean) {
    setSelected((prev) => {
      const next = new Set(prev)
      if (on) next.add(id)
      else next.delete(id)
      return next
    })
  }

  const pending = plan?.actions.filter((a) => selected.has(a.id) && !outcomes[a.id]?.ok) ?? []
  const started = running || steps.length > 0

  return (
    <Modal title="Optimize system" onClose={onClose} width="max-w-2xl">
      <div className="space-y-4">
        <p className="text-[13px] leading-relaxed text-[#b4b6af]">
          A local model looks at memory, swap, CPU, disk, loaded models, heavy apps and reclaimable files, then picks cleanup
          actions. It can only use LocalLLM&apos;s own actions (unload models, quit apps, stop processes, delete scanned
          caches and leftovers) and unloads itself when done.
        </p>

        <div className="flex flex-wrap items-center gap-3">
          <ModelSelect models={chatModels} value={model} onChange={setModelId} placeholder="Pick a model" className="min-w-[260px] flex-1" />
          <label className="flex items-center gap-2 text-[12.5px] text-[#b4b6af]">
            <Switch on={autoApply} onChange={setAutoApply} label="Apply safe actions automatically" />
            Apply safe actions automatically
          </label>
        </div>

        {started && (
          <ol className="space-y-1.5 rounded-xl border border-white/[0.06] bg-white/[0.02] p-3">
            {steps.map((s) => (
              <li key={s.key} className="flex items-center gap-2.5 text-[13px]">
                {s.state === 'running' ? (
                  <Spinner className="h-3.5 w-3.5" />
                ) : s.state === 'failed' ? (
                  <Icon name="x" className="h-3.5 w-3.5 text-fault" strokeWidth={2.2} />
                ) : (
                  <Icon name="check" className="h-3.5 w-3.5 text-ok" strokeWidth={2.2} />
                )}
                <span className={s.state === 'running' ? 'text-fg' : s.state === 'failed' ? 'text-fault' : 'text-[#b4b6af]'}>{s.label}</span>
              </li>
            ))}
            {running && steps.length === 0 && (
              <li className="flex items-center gap-2.5 text-[13px] text-fg">
                <Spinner className="h-3.5 w-3.5" /> Starting…
              </li>
            )}
          </ol>
        )}

        {plan && (
          <div className="space-y-2.5">
            <p className="text-[14px] leading-relaxed text-fg">{plan.summary}</p>
            {plan.actions.length === 0 ? (
              <div className="flex items-center gap-2 rounded-xl bg-ok/[0.06] px-3 py-2.5 text-[13px] text-ok">
                <Icon name="check" className="h-4 w-4" strokeWidth={2.2} /> Nothing to clean up right now.
              </div>
            ) : (
              <ul className="space-y-1.5" data-optimize-plan>
                {plan.actions.map((a) => (
                  <ActionRow
                    key={a.id}
                    action={a}
                    outcome={outcomes[a.id]}
                    waiting={running && autoApply && !a.needs_confirm && !outcomes[a.id]}
                    locked={running || applying}
                    selected={selected.has(a.id)}
                    onToggle={(on) => toggle(a.id, on)}
                  />
                ))}
              </ul>
            )}
          </div>
        )}

        {result && (
          <div className="flex flex-wrap gap-x-5 gap-y-1 text-[12.5px] text-mute">
            {result.before != null && live && (
              <span>
                Memory in use <b className="font-medium text-[#b4b6af]">{formatBytes(result.before)}</b> →{' '}
                <b className="font-medium text-fg">{formatBytes(live.mem_used_bytes)}</b>
              </span>
            )}
            <span>
              Disk freed <b className="font-medium text-fg">{formatBytes(result.freed)}</b>
            </span>
          </div>
        )}

        {error && <ErrorText>{error}</ErrorText>}

        <div className="flex items-center justify-end gap-2 pt-1">
          {running ? (
            <Button variant="ghost" onClick={() => abort.current?.abort()}>
              Stop
            </Button>
          ) : (
            <Button variant="ghost" onClick={onClose}>
              Close
            </Button>
          )}
          {pending.length > 0 && !running && (
            <Button variant="accent" disabled={applying} onClick={() => void applySelected()}>
              {applying ? <Spinner className="h-3 w-3" /> : <Icon name="check" className="h-3.5 w-3.5" />}
              Apply selected ({pending.length})
            </Button>
          )}
          <Button variant="primary" disabled={!model || running} onClick={() => void start()}>
            {running ? <Spinner className="h-3 w-3" /> : <Icon name="sparkle" className="h-3.5 w-3.5" />}
            {plan ? 'Run again' : 'Optimize now'}
          </Button>
        </div>
      </div>
    </Modal>
  )
}

function ActionRow({
  action: a,
  outcome,
  waiting,
  locked,
  selected,
  onToggle
}: {
  action: PlannedAction
  outcome?: Outcome
  /** About to be applied automatically. */
  waiting: boolean
  /** A run or apply is in progress. */
  locked: boolean
  selected: boolean
  onToggle: (on: boolean) => void
}) {
  const size = a.bytes != null && a.bytes > 0 ? `${formatBytes(a.bytes)} ${a.kind === 'clean' ? 'on disk' : 'memory'}` : null
  return (
    <li data-action={a.kind} className="flex items-start gap-3 rounded-xl bg-white/[0.035] px-3 py-2.5">
      <span className="flex h-5 w-4 shrink-0 items-center justify-center">
        {outcome?.ok ? (
          <Icon name="check" className="h-4 w-4 text-ok" strokeWidth={2.2} />
        ) : waiting ? (
          <Spinner className="h-3.5 w-3.5" />
        ) : (
          <input
            type="checkbox"
            aria-label={a.label}
            className="h-4 w-4 accent-live disabled:opacity-40"
            checked={selected}
            disabled={locked}
            onChange={(e) => onToggle(e.target.checked)}
          />
        )}
      </span>
      <Icon name={KIND_ICON[a.kind]} className="mt-0.5 h-4 w-4 shrink-0 text-mute" />
      <span className="min-w-0 flex-1">
        <span className="flex flex-wrap items-center gap-2 text-[13.5px] text-fg">
          {a.label}
          {a.needs_confirm && !outcome?.ok && (
            <span className="rounded-full bg-warn/10 px-2 py-px text-[10.5px] font-medium text-warn">Needs your OK</span>
          )}
        </span>
        {a.reason && <span className="mt-0.5 block text-[12px] leading-snug text-mute">{a.reason}</span>}
        {outcome && (
          <span className={`mt-0.5 block text-[12px] ${outcome.ok ? 'text-ok' : 'text-fault'}`}>
            {outcome.detail}
            {outcome.freed > 0 && ` · freed ${formatBytes(outcome.freed)}`}
          </span>
        )}
      </span>
      {size && <span className="shrink-0 pt-0.5 text-[12px] tabular-nums text-mute">{size}</span>}
    </li>
  )
}
